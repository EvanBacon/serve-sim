/**
 * End-to-end backpressure for one H.264 viewer.
 *
 * A socket write only proves the bytes reached the local kernel. Through a
 * tunnel (cloudflared, the edge, a proxy) seconds of video can queue past
 * that point, and the picture falls that far behind the finger. A viewer that
 * acknowledges messages reveals the queue: the age of its oldest unanswered
 * message, less the link's own round trip, is time spent queueing. While that
 * exceeds {@link MAX_QUEUE_MS} the caller holds the native frame callback, so
 * capture drops frames before they are encoded and the H.264 reference chain
 * stays intact.
 *
 * The same signal picks the bitrate: a link that keeps holding frames back
 * gets smaller ones, which keeps motion smooth instead of just fresh.
 *
 * Inert until the first {@link ack}, so viewers that never send one (older
 * clients, `serve-sim` tools) stream as before.
 */

/** Queueing allowed past the round trip. Lower costs frames on a jittery link. */
export const MAX_QUEUE_MS = 80;
/**
 * A silent viewer still gets a frame this often. It keeps the viewer's read-idle
 * watchdog quiet through a stall and revives the window if an ack was lost.
 */
export const HEARTBEAT_MS = 1_000;

/** Assumed until measured. */
const INITIAL_RTT_MS = 150;
/** Messages up to this size measure the link's delay rather than its rate. */
const RTT_SAMPLE_BYTES = 8 * 1024;
/** How far one sample can raise the round trip estimate; a lower one applies at once. */
const RTT_RISE_MS = 50;

const ADAPT_INTERVAL_MS = 500;
/** Share of an interval spent holding frames that counts as congestion. */
const CONGESTED_SHARE = 0.25;
const SCALE_DOWN = 0.7;
const SCALE_UP = 1.1;
const MIN_SCALE = 0.05;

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

export class ViewerAckWindow {
  /** Unacknowledged messages, oldest first. */
  private inFlight: Array<{ at: number; bytes: number; alone: boolean }> = [];
  private acked = 0;
  private armed = false;
  private closed = false;
  private rtt: number | undefined;
  private wake?: () => void;

  private bitrateScale = 1;
  private intervalStart: number;
  private heldMs = 0;

  constructor(private readonly clock: Clock = systemClock) {
    this.intervalStart = clock.now();
  }

  /** Fraction (0–1] of the full bitrate the link has room for. */
  get scale(): number {
    return this.bitrateScale;
  }

  /** Call for every message sent, in order. */
  sent(bytes: number): void {
    this.inFlight.push({ at: this.clock.now(), bytes, alone: this.inFlight.length === 0 });
    // Nothing trims the list for a viewer that never acknowledges.
    if (!this.armed && this.inFlight.length > 1_024) {
      this.inFlight.shift();
      this.acked++;
    }
  }

  /** The viewer has handled `total` messages since it connected. */
  ack(total: number): void {
    if (!Number.isSafeInteger(total) || total < 0) return;
    this.armed = true;
    const now = this.clock.now();
    while (this.acked < total && this.inFlight.length > 0) {
      const message = this.inFlight.shift()!;
      this.acked++;
      this.measure(now - message.at, message);
    }
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  /** Resolves when the link has room for another frame. */
  async ready(): Promise<void> {
    const started = this.clock.now();
    let held = false;
    for (;;) {
      const now = this.clock.now();
      // Room now, or due a heartbeat. Acks and queue age change while waiting.
      if (this.hasRoom(now) || now - started >= HEARTBEAT_MS) {
        // Passing straight through is not a hold, though the clock still moved.
        this.adapt(now, held ? now - started : 0);
        return;
      }
      held = true;
      await new Promise<void>((resolve) => {
        const timer = this.clock.setTimeout(resolve, HEARTBEAT_MS - (now - started));
        this.wake = () => {
          this.clock.clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  private hasRoom(now: number): boolean {
    const oldest = this.inFlight[0];
    if (!this.armed || this.closed || !oldest) return true;
    return now - oldest.at <= (this.rtt ?? INITIAL_RTT_MS) + MAX_QUEUE_MS;
  }

  private measure(sample: number, message: { bytes: number; alone: boolean }): void {
    if (this.rtt === undefined || sample < this.rtt) this.rtt = sample;
    // Only a small message sent into an empty pipe shows that the route itself
    // got slower; any other slow sample may just be our own queue.
    else if (message.alone && message.bytes <= RTT_SAMPLE_BYTES) this.rtt = Math.min(sample, this.rtt + RTT_RISE_MS);
  }

  private adapt(now: number, heldMs: number): void {
    this.heldMs += heldMs;
    const elapsed = now - this.intervalStart;
    if (elapsed < ADAPT_INTERVAL_MS) return;
    const congested = this.heldMs / elapsed > CONGESTED_SHARE;
    // Recover only once nothing is held, so the rate settles below the link's.
    if (congested) this.bitrateScale = Math.max(MIN_SCALE, this.bitrateScale * SCALE_DOWN);
    else if (this.heldMs === 0) this.bitrateScale = Math.min(1, this.bitrateScale * SCALE_UP);
    this.intervalStart = now;
    this.heldMs = 0;
  }
}
