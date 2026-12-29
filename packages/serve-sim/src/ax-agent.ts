/**
 * Per-device agent session over the accessibility tree: snapshot with refs,
 * act on a ref (tap / long-press at the element's center), and wait for the
 * screen to settle, returning what changed.
 *
 * One AxAgent lives on each DeviceSession, so its ref state is bounded by the
 * device's current tree (see ax-refs.ts) and dies with the session. The
 * simulator is reached only through injected deps, so the logic is tested
 * without one. Operations are serialized: an act's tap, settle and ref update
 * never interleave with another request's.
 */
import type { AxSnapshot } from "./ax-shared";
import {
  RESNAPSHOT_HINT,
  agentSnapshot,
  assignRefs,
  describeElement,
  diffSnapshots,
  isVisibleFrame,
  resolveRef,
  staleRefMessage,
  type AgentDiff,
  type AgentSnapshot,
  type RefEntry,
  type RefState,
} from "./ax-refs";
import { clampSettleTimeout, waitForSettle, type SettleResult } from "./ax-settle";
import { detectAxSpaceMismatch, type AxSpaceConfig, type AxSpaceMismatchWarning } from "./ax-space-check";
import { debugAx } from "./debug";

export interface AxAgentDeps {
  /** One normalized snapshot (failures reported in `errors`, as collectAxSnapshot does). */
  collect(): Promise<AxSnapshot>;
  /** Monotonic count of captured frames whose content changed, or null when unknown. */
  contentFrames(): Promise<number | null>;
  /** Touch down at normalized (0..1) display coords, hold `holdMs`, release. */
  tap(point: { x: number; y: number }, holdMs: number): Promise<void>;
  /** The device's /config (pixels, orientation, Duo hinge), for flagging an AX space mismatch. */
  screenConfig?: () => AxSpaceConfig | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class AxAgentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AxAgentError";
  }

  toJSON() {
    return { error: this.code, message: this.message };
  }
}

export type SettleReport = Omit<SettleResult<unknown>, "last" | "lastFrames">;

export interface ActResult {
  ok: true;
  action: "tap" | "longpress";
  ref: string;
  target: { role: string; label?: string; center: { x: number; y: number } };
  settle: SettleReport | null;
  diff: AgentDiff | null;
  /** Present only when the tree read the tap was aimed with looks wrong (see ax-space-check.ts). */
  warnings?: AxSpaceMismatchWarning[];
}

export type AgentSnapshotResult = AgentSnapshot & { warnings?: AxSpaceMismatchWarning[] };

const TAP_HOLD_MS = 40;
const LONG_PRESS_HOLD_MS = 800;

const REF_ERROR_STATUS: Record<string, number> = {
  invalid_ref: 400,
  no_snapshot: 409,
  unknown_ref: 404,
  stale_ref: 409,
};

/**
 * Canonical tree signature. Built field by field: the native bridge emits
 * frame keys in a different order on every read, so serializing the
 * elements as-is never compares equal for an unchanged screen.
 */
function signature(snapshot: AxSnapshot): string {
  return JSON.stringify(snapshot.elements.map((e) => [
    e.id, e.path, e.label, e.value, e.role, e.type, e.enabled,
    e.frame.x, e.frame.y, e.frame.width, e.frame.height,
  ]));
}

function report(result: SettleResult<unknown>): SettleReport {
  const { last: _last, lastFrames: _lastFrames, ...rest } = result;
  return rest;
}

/** Normalized tap point: the center of the element's onscreen part. */
function tapPoint(entry: RefEntry, screen: { width: number; height: number }) {
  const r = entry.rect;
  const left = Math.max(0, r.x);
  const top = Math.max(0, r.y);
  const right = Math.min(screen.width, r.x + r.width);
  const bottom = Math.min(screen.height, r.y + r.height);
  return { x: (left + right) / 2 / screen.width, y: (top + bottom) / 2 / screen.height };
}

/** Operations allowed in flight per device (running + queued); more get 429. */
const MAX_PENDING = 4;

export class AxAgent {
  /** What refs resolve against: the latest tree read, including pre-tap re-reads. */
  private state: RefState | null = null;
  /**
   * The last state actually returned to the agent (a snapshot, or a settle
   * diff's result). Diffs are taken against this, so elements that showed
   * up in a pre-tap read the agent never saw still appear as `added`.
   */
  private baseline: RefState | null = null;
  /**
   * Content-frame count the session snapshot is known to match (null when
   * unknown). While the live counter still equals it, nothing on screen has
   * changed, so `act` can tap from the snapshot without another ~200 ms read.
   */
  private stateFrames: number | null = null;
  /** AX space warning for the tree `state` was built from. */
  private stateWarning: AxSpaceMismatchWarning | null = null;
  private stateConfigKey: string | null = null;
  private stateLastSnapshot: Pick<AxSnapshot, "screen" | "elements"> | null = null;
  private all = false;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: AxAgentDeps) {
    this.now = deps.now ?? (() => performance.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Run one operation at a time. The queue is bounded: a settle can hold it
   * for up to 30 s, so beyond MAX_PENDING callers get a 429 instead of
   * piling up behind it.
   */
  private serialize<T>(run: () => Promise<T>): Promise<T> {
    if (this.pending >= MAX_PENDING) {
      return Promise.reject(new AxAgentError(429, "busy", `${this.pending} accessibility requests are already running or queued on this device; retry when they finish.`));
    }
    this.pending++;
    const next = this.queue.then(run, run).finally(() => { this.pending--; });
    this.queue = next.catch(() => {});
    return next;
  }

  private async fresh(): Promise<AxSnapshot> {
    const snapshot = await this.deps.collect();
    if (snapshot.errors?.length) {
      throw new AxAgentError(503, "ax_unavailable", snapshot.errors.join("; "));
    }
    return snapshot;
  }

  private spaceWarning(snapshot: AxSnapshot): AxSpaceMismatchWarning | null {
    let config: AxSpaceConfig | null = null;
    try {
      config = this.deps.screenConfig?.() ?? null;
    } catch {
      return null;
    }
    return detectAxSpaceMismatch(snapshot, config);
  }

  private configKey(): string | null {
    try {
      const c = this.deps.screenConfig?.() ?? null;
      return c ? `${c.width},${c.height},${c.orientation ?? ""},${c.hingeDegrees ?? ""}` : null;
    } catch {
      return null;
    }
  }

  private frames(): Promise<number | null> {
    return this.deps.contentFrames().catch(() => null);
  }

  /** A fresh read plus the frame count it matches (null if frames moved during it). */
  private async freshWithFrames(): Promise<{ snapshot: AxSnapshot; frames: number | null }> {
    const before = await this.frames();
    const snapshot = await this.fresh();
    const after = before == null ? null : await this.frames();
    return { snapshot, frames: before != null && before === after ? before : null };
  }

  private settleUntilQuiet(timeoutMs: number) {
    return waitForSettle<AxSnapshot>({
      now: this.now,
      sleep: this.sleep,
      timeoutMs,
      frames: () => this.deps.contentFrames(),
      ...(debugAx.enabled ? { trace: (event: string, at: number, detail?: Record<string, unknown>) => debugAx("settle +%dms %s %o", at, event, detail ?? {}) } : {}),
      read: async () => {
        const snapshot = await this.fresh();
        return { signature: signature(snapshot), value: snapshot };
      },
    });
  }

  /** `GET /ax/snapshot`: refs for the current screen; becomes the session snapshot. */
  snapshot(opts: { all?: boolean } = {}): Promise<AgentSnapshotResult> {
    return this.serialize(async () => {
      const { snapshot, frames } = await this.freshWithFrames();
      this.all = opts.all === true;
      this.state = assignRefs(this.state, snapshot, { all: this.all });
      this.baseline = this.state;
      this.stateFrames = frames;
      this.stateWarning = this.spaceWarning(snapshot);
      this.stateConfigKey = this.configKey();
      this.stateLastSnapshot = snapshot;
      const result: AgentSnapshotResult = agentSnapshot(this.state, { all: this.all });
      if (this.stateWarning) result.warnings = [this.stateWarning];
      return result;
    });
  }

  /** `POST /ax/act`: tap a ref from the last snapshot, optionally waiting for the screen to settle. */
  act(body: unknown): Promise<ActResult> {
    return this.serialize(async () => {
      if (!body || typeof body !== "object") {
        throw new AxAgentError(400, "invalid_request", 'Expected a JSON body like {"ref":"@e2"}.');
      }
      const request = body as { ref?: unknown; action?: unknown; settle?: unknown; timeoutMs?: unknown };
      if (typeof request.ref !== "string") {
        throw new AxAgentError(400, "invalid_request", 'Missing "ref" (e.g. "@e2").');
      }
      const action = request.action ?? "tap";
      if (action !== "tap" && action !== "longpress") {
        throw new AxAgentError(400, "invalid_request", `Unsupported action "${String(action)}" (expected tap or longpress).`);
      }
      const timeoutMs = clampSettleTimeout(request.timeoutMs);
      if (timeoutMs == null) throw new AxAgentError(400, "invalid_request", '"timeoutMs" must be a number of milliseconds.');

      const lookup = resolveRef(this.state, request.ref);
      if (!lookup.ok) throw new AxAgentError(REF_ERROR_STATUS[lookup.code] ?? 409, lookup.code, lookup.message);

      // Re-resolve against the live tree: tap where the element is now, or
      // refuse if it is gone. Never tap a guess. An unchanged frame counter
      // proves the screen is the snapshot's, so that read can be skipped.
      const live = this.stateFrames != null && (await this.frames()) === this.stateFrames;
      let before: RefState;
      let warning: AxSpaceMismatchWarning | null;
      let freshSnapshot: AxSnapshot | null = null;
      let freshConfigKey: string | null = null;
      if (live && this.state) {
        before = this.state;
        const ck = this.configKey();
        if (ck !== this.stateConfigKey && this.stateLastSnapshot) {
          warning = this.spaceWarning(this.stateLastSnapshot);
          this.stateWarning = warning;
          this.stateConfigKey = ck;
        } else {
          warning = this.stateWarning;
        }
      } else {
        freshSnapshot = await this.fresh();
        before = assignRefs(this.state, freshSnapshot, { all: this.all });
        warning = this.spaceWarning(freshSnapshot);
        freshConfigKey = this.configKey();
      }
      const warnings = warning ? { warnings: [warning] } : {};
      const entry = before.entries.get(lookup.entry.ref);
      if (!entry) {
        throw new AxAgentError(409, "stale_ref", staleRefMessage(lookup.entry.ref, lookup.entry.node));
      }
      if (!isVisibleFrame(entry.rect, before.screen)) {
        throw new AxAgentError(
          409,
          "offscreen",
          `${entry.ref} (${describeElement(entry.node)}) is offscreen; scroll it into view first. ${RESNAPSHOT_HINT}`,
        );
      }

      await this.deps.tap(tapPoint(entry, before.screen), action === "longpress" ? LONG_PRESS_HOLD_MS : TAP_HOLD_MS);

      const target = {
        role: entry.node.role,
        ...(entry.node.label ? { label: entry.node.label } : {}),
        center: entry.node.center,
      };
      // The tap changes the screen (or may), so the snapshot is no longer proven current.
      this.stateFrames = null;
      if (request.settle !== true) {
        this.state = before;
        this.stateWarning = warning;
        if (freshSnapshot) {
          this.stateLastSnapshot = freshSnapshot;
          this.stateConfigKey = freshConfigKey;
        }
        return { ok: true, action, ref: entry.ref, target, settle: null, diff: null, ...warnings };
      }

      const settled = await this.settleUntilQuiet(timeoutMs);
      const latest = settled.last ?? null;
      const after = latest ? assignRefs(before, latest, { all: this.all }) : before;
      this.state = after;
      this.stateFrames = latest ? (settled.lastFrames ?? null) : null;
      this.stateWarning = latest ? this.spaceWarning(latest) : warning;
      if (latest) {
        this.stateLastSnapshot = latest;
        this.stateConfigKey = this.configKey();
      } else if (freshSnapshot) {
        this.stateLastSnapshot = freshSnapshot;
        this.stateConfigKey = freshConfigKey;
      }
      const diff = latest ? diffSnapshots(this.baseline, after, { all: this.all }) : null;
      if (latest) this.baseline = after;
      return { ok: true, action, ref: entry.ref, target, settle: report(settled), diff, ...warnings };
    });
  }

  /** `GET /ax/settle`: wait for quiet, then diff against the last state returned to the agent. */
  settle(opts: { timeoutMs?: unknown } = {}): Promise<{ settle: SettleReport; diff: AgentDiff }> {
    return this.serialize(async () => {
      const timeoutMs = clampSettleTimeout(opts.timeoutMs);
      if (timeoutMs == null) throw new AxAgentError(400, "invalid_request", '"timeoutMs" must be a number of milliseconds.');
      const settled = await this.settleUntilQuiet(timeoutMs);
      const latest = settled.last ?? null;
      if (!latest) {
        throw new AxAgentError(503, "ax_unavailable", settled.lastError ?? "Accessibility unavailable on this simulator.");
      }
      const after = assignRefs(this.state, latest, { all: this.all });
      const diff = diffSnapshots(this.baseline, after, { all: this.all });
      this.state = after;
      this.stateWarning = this.spaceWarning(latest);
      this.stateLastSnapshot = latest;
      this.stateConfigKey = this.configKey();
      this.baseline = after;
      this.stateFrames = settled.lastFrames ?? null;
      return { settle: report(settled), diff };
    });
  }
}
