/**
 * Per-viewer MJPEG pacing for links that can't take the raw frame rate.
 *
 * A full-resolution JPEG is ~200 KB, so the simulator's 60–120 fps motion is
 * 10–25 MB/s. Over `--tunnel` the local socket (to cloudflared) always drains,
 * so `writeAndFlush` backpressure never engages: frames pile up in the tunnel
 * and the picture falls seconds behind input. The H.264 path solves this with
 * an encoder bitrate cap; MJPEG has no encoder knob, so the same cap
 * (`--max-bitrate`, the `--tunnel` default) bounds the bytes the server sends
 * instead: frames that arrive before the budget allows are coalesced into
 * the newest one, sent when the budget refills.
 */
export class ByteRatePacer {
  private nextSendAt = 0;

  /** `bitsPerSecond` undefined/null/≤0 = unpaced (every call says send now). */
  constructor(private readonly bitsPerSecond?: number | null) {}

  get paced(): boolean {
    return this.bitsPerSecond != null && this.bitsPerSecond > 0;
  }

  /** Milliseconds until the next frame may be sent (0 = now). */
  delayMs(now: number): number {
    return this.paced ? Math.max(0, this.nextSendAt - now) : 0;
  }

  /**
   * Account for `bytes` sent at `now`. No burst credit: an idle stretch does
   * not let the next frames exceed the rate.
   */
  sent(bytes: number, now: number): void {
    if (!this.paced) return;
    this.nextSendAt = Math.max(now, this.nextSendAt) + (bytes * 8 * 1000) / this.bitsPerSecond!;
  }
}
