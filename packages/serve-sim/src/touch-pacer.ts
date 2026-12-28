/**
 * Replays a viewer's touches at the pace the finger made them.
 *
 * A mobile network or tunnel can hold frames for a few hundred ms and then
 * deliver them together. Injected back to back, a whole swipe collapses into
 * one instant and iOS ignores it. The browser stamps each touch with `t`
 * (ms on its own clock); this queue keeps those intervals, and adds no delay
 * to touches that arrive on time.
 */

/** Longest gap kept before a new gesture, so double-taps stay two taps. */
const GESTURE_GAP_MS = 50;
/** A gesture this far behind the finger replays at double speed to catch up. */
const CATCH_UP_LAG_MS = 100;
/** Bound on one replayed interval, whatever the client claims. */
const MAX_INTERVAL_MS = 5_000;

export interface PacedTouch {
  type: string;
  /** Client event time, ms. Only differences between touches matter. */
  t: number;
}

interface Item {
  touch?: PacedTouch;
  run: () => void;
}

interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export class TouchPacer {
  private queue: Item[] = [];
  private timer: unknown;
  private last?: { t: number; at: number };
  /** Local time minus client time when the current gesture began. */
  private offset = 0;

  constructor(private readonly clock: Clock = systemClock) {}

  /** Run now, or in order behind touches still being replayed. */
  push(run: () => void, touch?: PacedTouch): void {
    this.queue.push({ touch, run });
    if (this.timer === undefined) this.drain();
  }

  /** Drop everything not yet injected. */
  clear(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = [];
  }

  private dueAt(touch: PacedTouch, now: number): number {
    if (!this.last || touch.t < this.last.t) return now;
    let gap = Math.min(touch.t - this.last.t, MAX_INTERVAL_MS);
    if (touch.type === "begin") gap = Math.min(gap, GESTURE_GAP_MS);
    else if (this.last.at + gap - touch.t - this.offset > CATCH_UP_LAG_MS) gap /= 2;
    return Math.max(now, this.last.at + gap);
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const { touch, run } = this.queue[0]!;
      if (touch) {
        const now = this.clock.now();
        const due = this.dueAt(touch, now);
        // Timers can fire a fraction early; under 1 ms is on time.
        if (due - now >= 1) {
          this.timer = this.clock.setTimeout(() => {
            this.timer = undefined;
            this.drain();
          }, due - now);
          return;
        }
        this.last = { t: touch.t, at: due };
        if (touch.type === "begin") this.offset = due - touch.t;
      }
      this.queue.shift();
      run();
    }
  }
}
