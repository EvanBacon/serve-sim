import { describe, expect, test } from "bun:test";
import type { AxElement, AxSnapshot } from "../ax-shared";
import { AxAgent, AxAgentError, type AxAgentDeps } from "../ax-agent";
import { cliInputOrientation, displayTouchToRaw } from "../touch-remap";

const SCREEN = { width: 400, height: 800 };

function el(label: string, y: number, overrides: Partial<AxElement> = {}): AxElement {
  const path = overrides.path ?? `0.${Math.round(y)}`;
  return {
    id: path,
    path,
    label,
    value: "",
    role: "cell",
    type: "Cell",
    enabled: true,
    frame: { x: 0, y, width: 400, height: 50 },
    ...overrides,
  };
}

const HOME: AxSnapshot = { screen: SCREEN, elements: [el("Settings", 50, { type: "Heading", role: "heading" }), el("General", 200), el("Privacy", 300)], errors: [] };
const GENERAL: AxSnapshot = { screen: SCREEN, elements: [el("Back", 50, { type: "Button", role: "button" }), el("About", 200), el("Software Update", 300)], errors: [] };

/** Fake device: `screens` is what each AX read returns (last one repeats); taps are recorded. */
function fakeDevice(screens: AxSnapshot[], opts: { onTap?: () => void; frames?: () => number | null } = {}) {
  let reads = 0;
  let t = 0;
  const taps: Array<{ x: number; y: number; holdMs: number }> = [];
  const deps: AxAgentDeps = {
    collect: async () => structuredClone(screens[Math.min(reads++, screens.length - 1)]!),
    contentFrames: async () => opts.frames?.() ?? null,
    tap: async (point, holdMs) => { taps.push({ ...point, holdMs }); opts.onTap?.(); },
    now: () => t,
    sleep: async (ms) => { t += ms; },
  };
  return { deps, taps, reads: () => reads };
}

async function expectAgentError(promise: Promise<unknown>, status: number, code: string): Promise<AxAgentError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AxAgentError);
    expect(error).toMatchObject({ status, code });
    return error as AxAgentError;
  }
  throw new Error(`expected ${code}`);
}

describe("AxAgent.snapshot", () => {
  test("returns compact nodes with refs and records them for later actions", async () => {
    const { deps } = fakeDevice([HOME]);
    const agent = new AxAgent(deps);
    const snap = await agent.snapshot();
    expect(snap.screen).toEqual(SCREEN);
    expect(snap.nodes.map((n) => `${n.ref} ${n.label}`)).toEqual(["@e1 Settings", "@e2 General", "@e3 Privacy"]);
  });

  test("fails with 503 when accessibility is unavailable", async () => {
    const { deps } = fakeDevice([{ screen: { width: 1, height: 1 }, elements: [], errors: ["Accessibility unavailable on this simulator."] }]);
    const error = await expectAgentError(new AxAgent(deps).snapshot(), 503, "ax_unavailable");
    expect(error.message).toContain("Accessibility unavailable");
  });
});

describe("AxAgent.act", () => {
  test("taps the element's center in normalized screen coords", async () => {
    const { deps, taps } = fakeDevice([HOME]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    const result = await agent.act({ ref: "@e2" });
    expect(taps).toEqual([{ x: 0.5, y: 225 / 800, holdMs: 40 }]);
    expect(result).toMatchObject({ ok: true, action: "tap", ref: "@e2", target: { label: "General", center: { x: 200, y: 225 } }, settle: null, diff: null });
  });

  test("longpress holds the touch", async () => {
    const { deps, taps } = fakeDevice([HOME]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await agent.act({ ref: "e2", action: "longpress" });
    expect(taps[0]!.holdMs).toBeGreaterThanOrEqual(500);
  });

  test("with settle, waits for quiet and returns the diff to the new screen with usable refs", async () => {
    let tapped = false;
    const screens = [HOME];
    const device = fakeDevice(screens, { onTap: () => { tapped = true; } });
    const collect = device.deps.collect;
    device.deps.collect = async () => (tapped ? structuredClone(GENERAL) : collect());
    const agent = new AxAgent(device.deps);
    await agent.snapshot();
    const result = await agent.act({ ref: "@e2", settle: true, timeoutMs: 2000 });
    expect(result.settle).toMatchObject({ settled: true, reason: "ax-quiet" });
    expect(result.diff!.removed.map((n) => n.label)).toEqual(["Settings", "General", "Privacy"]);
    expect(result.diff!.added.map((n) => `${n.ref} ${n.label}`)).toEqual(["@e4 Back", "@e5 About", "@e6 Software Update"]);
    // The settled screen is now the session snapshot: new refs resolve, old ones are stale.
    await agent.act({ ref: "@e5" });
    await expectAgentError(agent.act({ ref: "@e2" }), 409, "stale_ref");
  });

  test("skips the pre-tap AX read when the frame counter proves the screen is the snapshot's", async () => {
    const device = fakeDevice([HOME], { frames: () => 42 });
    const agent = new AxAgent(device.deps);
    await agent.snapshot();
    expect(device.reads()).toBe(1);
    await agent.act({ ref: "@e2" });
    expect(device.reads()).toBe(1);
    expect(device.taps).toHaveLength(1);
    // The tap may have changed the screen: the next act re-reads.
    await agent.act({ ref: "@e2" });
    expect(device.reads()).toBe(2);
  });

  test("re-reads before tapping when frames changed since the snapshot", async () => {
    const moved: AxSnapshot = { ...HOME, elements: [el("Settings", 50, { type: "Heading", role: "heading" }), el("Banner", 100), el("General", 400), el("Privacy", 500)] };
    let frames = 1;
    const device = fakeDevice([HOME, moved], { frames: () => frames });
    const agent = new AxAgent(device.deps);
    await agent.snapshot();
    frames = 2;
    await agent.act({ ref: "@e2" });
    expect(device.reads()).toBe(2);
    expect(device.taps[0]!.y).toBeCloseTo(425 / 800);
  });

  test("a snapshot whose read overlapped a frame is not trusted for the next act", async () => {
    let polls = 0;
    // Counter moves between the before/after polls around the snapshot read.
    const device = fakeDevice([HOME], { frames: () => (polls++ === 0 ? 1 : 2) });
    const agent = new AxAgent(device.deps);
    await agent.snapshot();
    await agent.act({ ref: "@e2" });
    expect(device.reads()).toBe(2);
  });

  test("with settle and a frame counter, a navigation settles frames-quiet on one read", async () => {
    let tapped = false;
    let t0 = 0;
    const device = fakeDevice([HOME], {
      onTap: () => { tapped = true; t0 = device.deps.now!(); },
      // 800 ms of transition frames after the tap, then still.
      frames: () => (tapped ? 100 + Math.floor(Math.min(device.deps.now!() - t0, 800) / 16) : 100),
    });
    const collect = device.deps.collect;
    device.deps.collect = async () => (tapped ? structuredClone(GENERAL) : collect());
    const agent = new AxAgent(device.deps);
    await agent.snapshot();
    const result = await agent.act({ ref: "@e2", settle: true });
    expect(result.settle).toMatchObject({ settled: true, reason: "frames-quiet", samples: 1, signals: { frames: true } });
    expect(result.settle!.waitedMs).toBeLessThan(1500);
    expect(result.diff!.added.map((n) => n.label)).toEqual(["Back", "About", "Software Update"]);
    // Settled frames-quiet: the next act taps from that read without another.
    const reads = device.reads();
    await agent.act({ ref: "@e5" });
    expect(device.reads()).toBe(reads);
  });

  test("an element that persists keeps its ref across act and is re-resolved at its new position", async () => {
    const moved: AxSnapshot = { ...HOME, elements: [el("Settings", 50, { type: "Heading", role: "heading" }), el("Banner", 100), el("General", 400), el("Privacy", 500)] };
    const { deps, taps } = fakeDevice([HOME, moved]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await agent.act({ ref: "@e2" });
    expect(taps[0]!.y).toBeCloseTo(425 / 800);
  });

  test("never taps when the ref is unknown, stale, offscreen, or the element vanished", async () => {
    const { deps, taps } = fakeDevice([HOME, GENERAL]);
    const agent = new AxAgent(deps);
    await expectAgentError(agent.act({ ref: "@e1" }), 409, "no_snapshot");
    await agent.snapshot();
    await expectAgentError(agent.act({ ref: "@e42" }), 404, "unknown_ref");
    // Screen changed under the agent: @e2 (General) no longer exists.
    const vanished = await expectAgentError(agent.act({ ref: "@e2" }), 409, "stale_ref");
    expect(vanished.message).toContain("General");
    expect(vanished.message).toContain("serve-sim ax --refs");
    expect(taps).toEqual([]);
  });

  test("refuses to tap an element that scrolled offscreen", async () => {
    const scrolled: AxSnapshot = { ...HOME, elements: HOME.elements.map((e) => ({ ...e, frame: { ...e.frame, y: e.frame.y + 1000 } })) };
    const { deps, taps } = fakeDevice([HOME, scrolled]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await expectAgentError(agent.act({ ref: "@e2" }), 409, "offscreen");
    expect(taps).toEqual([]);
  });

  test("taps the onscreen part of a partially visible element", async () => {
    const partial: AxSnapshot = { ...HOME, elements: [el("Tall", 700, { frame: { x: 0, y: 700, width: 400, height: 400 } })] };
    const { deps, taps } = fakeDevice([partial]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await agent.act({ ref: "@e1" });
    expect(taps[0]!.y).toBeCloseTo(750 / 800);
  });

  test("landscape: the AX frame's center lands on the matching raw portrait HID point", async () => {
    // A landscape_left app on a 402x874 pt phone: AX reports a landscape
    // screen while the captured buffer stays portrait (1206x2622 px), so
    // DeviceSession.injectTap remaps the normalized point like `serve-sim tap`.
    const landscape: AxSnapshot = {
      screen: { width: 874, height: 402 },
      elements: [el("Play", 0, { type: "Button", role: "button", frame: { x: 700, y: 300, width: 100, height: 50 } })],
      errors: [],
    };
    const { deps, taps } = fakeDevice([landscape]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await agent.act({ ref: "@e1" });
    const display = taps[0]!;
    expect(display.x).toBeCloseTo(750 / 874);
    expect(display.y).toBeCloseTo(325 / 402);
    const orientation = cliInputOrientation({ width: 1206, height: 2622, orientation: "landscape_left" });
    expect(orientation).toBe("landscape_left");
    const raw = displayTouchToRaw({ type: "begin", x: display.x, y: display.y }, orientation);
    // landscape_left: raw x runs along the display's y, raw y against its x.
    expect(raw.x).toBeCloseTo(325 / 402);
    expect(raw.y).toBeCloseTo(1 - 750 / 874);
    // Portrait-shaped buffers with no rotation pass through untouched.
    expect(displayTouchToRaw({ type: "begin", x: 0.3, y: 0.7 }, cliInputOrientation({ width: 1206, height: 2622, orientation: "portrait" })))
      .toMatchObject({ x: 0.3, y: 0.7 });
  });

  test("validates the request body", async () => {
    const { deps } = fakeDevice([HOME]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await expectAgentError(agent.act(null), 400, "invalid_request");
    await expectAgentError(agent.act({}), 400, "invalid_request");
    await expectAgentError(agent.act({ ref: "General" }), 400, "invalid_ref");
    await expectAgentError(agent.act({ ref: "@e1", action: "swipe" }), 400, "invalid_request");
    await expectAgentError(agent.act({ ref: "@e1", timeoutMs: "soon" }), 400, "invalid_request");
  });
});

describe("AxAgent.settle", () => {
  test("waits for quiet and diffs against the last snapshot the agent saw", async () => {
    const { deps } = fakeDevice([HOME, GENERAL]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    const result = await agent.settle({ timeoutMs: 1000 });
    expect(result.settle).toMatchObject({ settled: true });
    expect(result.diff.added.map((n) => n.label)).toEqual(["Back", "About", "Software Update"]);
    // The settled screen becomes the session snapshot.
    const again = await agent.settle({ timeoutMs: 1000 });
    expect(again.diff).toEqual({ added: [], removed: [], changed: [] });
  });

  test("diffs against the last snapshot returned, even after an act re-read the tree", async () => {
    // Between the snapshot and the act, "Banner" appeared; the act's pre-tap
    // read gives it a ref the agent never saw. The next settle must still list it.
    const withBanner: AxSnapshot = { ...HOME, elements: [...HOME.elements, el("Banner", 500)] };
    const { deps } = fakeDevice([HOME, withBanner]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    await agent.act({ ref: "@e2" });
    const result = await agent.settle({ timeoutMs: 1000 });
    expect(result.diff.added.map((n) => n.label)).toEqual(["Banner"]);
  });

  test("an unchanged tree settles even when the bridge reorders frame keys between reads", async () => {
    // The native bridge serializes Swift dictionaries, so {x,y,width,height}
    // arrive in a different key order on each read of the same screen.
    const reordered = (s: AxSnapshot, flip: boolean): AxSnapshot => ({
      ...s,
      elements: s.elements.map((e) => ({
        ...e,
        frame: flip
          ? { height: e.frame.height, width: e.frame.width, y: e.frame.y, x: e.frame.x }
          : { x: e.frame.x, y: e.frame.y, width: e.frame.width, height: e.frame.height },
      })),
    });
    let n = 0;
    const { deps } = fakeDevice([HOME]);
    deps.collect = async () => reordered(HOME, n++ % 2 === 1);
    const result = await new AxAgent(deps).settle({ timeoutMs: 3000 });
    expect(result.settle).toMatchObject({ settled: true, reason: "ax-quiet" });
  });

  test("uses the frame counter when available and reports a timeout when frames keep changing", async () => {
    let f = 0;
    const { deps } = fakeDevice([HOME], { frames: () => f++ });
    const result = await new AxAgent(deps).settle({ timeoutMs: 600 });
    expect(result.settle).toMatchObject({ settled: false, reason: "timeout", busy: ["frames"], signals: { frames: true } });
    // No AX sample was spent waiting, but the diff still reflects the current screen.
    expect(result.diff.added.map((n) => n.label)).toEqual(["Settings", "General", "Privacy"]);
  });

  test("rejects a bad timeout", async () => {
    const { deps } = fakeDevice([HOME]);
    await expectAgentError(new AxAgent(deps).settle({ timeoutMs: "x" }), 400, "invalid_request");
  });
});

describe("AxAgent serialization", () => {
  test("concurrent operations run one at a time", async () => {
    let active = 0;
    let maxActive = 0;
    const { deps } = fakeDevice([HOME]);
    const collect = deps.collect;
    deps.collect = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return collect();
    };
    const agent = new AxAgent(deps);
    await Promise.all([agent.snapshot(), agent.snapshot(), agent.snapshot()]);
    expect(maxActive).toBe(1);
  });

  test("the per-device queue is bounded: extra requests get 429 instead of waiting", async () => {
    const { deps } = fakeDevice([HOME]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const collect = deps.collect;
    deps.collect = async () => { await gate; return collect(); };
    const agent = new AxAgent(deps);
    const inFlight = [agent.snapshot(), agent.snapshot(), agent.snapshot(), agent.snapshot()];
    await expectAgentError(agent.snapshot(), 429, "busy");
    release();
    await Promise.all(inFlight);
    // Once drained, requests are accepted again.
    await agent.snapshot();
  });
});

describe("ax_space_mismatch after a failed act", () => {
  test("a throwing act after a config change does not leave a stale warning for the next act", async () => {
    // @e2 (General) vanishes from the second read so the failed act hits stale_ref.
    const GONE: AxSnapshot = { screen: SCREEN, elements: [el("Settings", 50, { type: "Heading", role: "heading" })], errors: [] };
    let frame = 1;
    const device = fakeDevice([HOME, GONE], { frames: () => frame });
    const agent = new AxAgent(device.deps);

    // Start with no screenConfig — no warning, configKey is null.
    await agent.snapshot(); // stateFrames = 1

    // Switch to an unfolded Duo config whose AX screen (400x800) does not match
    // the inner panel's points (669x951) → triggers screen_vs_panel.
    device.deps.screenConfig = () => ({ width: 2007, height: 2853, hingeDegrees: 180 });
    frame = 2; // force else branch on the next act

    // act enters the else branch, reads GONE, finds @e2 missing → stale_ref.
    // Before the fix, stateConfigKey was committed here but stateWarning was not.
    await expectAgentError(agent.act({ ref: "@e2" }), 409, "stale_ref");

    // Restore frame counter so the next act takes the live path.
    frame = 1;

    // The live-path act must detect the config change and report the warning,
    // not silently return the stale null from before the Duo config was added.
    const result = await agent.act({ ref: "@e1" });
    expect(result.ok).toBe(true);
    expect(result.warnings).toBeDefined();
    expect(result.warnings![0]!.code).toBe("ax_space_mismatch");
  });
});

describe("stale-ref messages", () => {
  test("a ref retired at snapshot time and one that vanished right before the tap read the same", async () => {
    const { deps, reads } = fakeDevice([HOME, GENERAL]);
    const agent = new AxAgent(deps);
    await agent.snapshot();
    // Vanished between snapshot and act (detected by the pre-tap read).
    const atTap = await expectAgentError(agent.act({ ref: "@e2" }), 409, "stale_ref");
    // After a fresh snapshot it is retired in the session state: resolveRef rejects it before any read.
    await agent.snapshot();
    const readsBefore = reads();
    const retired = await expectAgentError(agent.act({ ref: "@e2" }), 409, "stale_ref");
    expect(reads()).toBe(readsBefore);
    expect(atTap.message).toBe(retired.message);
    expect(atTap.message).toBe('@e2 is stale: the element it named (cell "General") is no longer on screen. Run `serve-sim ax --refs` to take a fresh snapshot, then retry with a current ref.');
  });
});
