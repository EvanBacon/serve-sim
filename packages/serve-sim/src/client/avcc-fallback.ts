/**
 * Fallback latch for the AVCC (H.264) video path.
 *
 * The client commits to AVCC whenever the *browser* can decode H.264
 * (WebCodecs). But the *server* may not actually serve `/stream.avcc`: a
 * device started from the UI is spawned via `bunx serve-sim --detach`, which
 * runs the published `serve-sim` — older versions predate H.264 and 404 the
 * endpoint. Cross-origin that 404 is opaque to `fetch`, so the only reliable
 * signal is "no frame ever arrived." This reducer drives a one-shot timeout:
 * if AVCC produces no frame within the window, we fall back to MJPEG (which
 * every helper serves) and stay there for the session. A working helper paints
 * its JPEG seed within ~1s, so it trips the `frame` event long before timeout.
 *
 * Pure and framework-free so the transition logic is unit-testable; the timer
 * and `dispatch` live in the component.
 */
export interface AvccFallbackState {
  /** True once AVCC has yielded a frame for the current stream. */
  streamed: boolean;
  /** True once we've given up on AVCC and switched to MJPEG. */
  fellBack: boolean;
}

export type AvccFallbackEvent =
  /** A frame (seed or decoded) was painted under AVCC. */
  | "frame"
  /** The startup window elapsed; fall back unless a frame already arrived. */
  | "timeout"
  /**
   * The WebCodecs decoder failed fatally mid-stream. Unlike `timeout`, this
   * downgrades even after AVCC was working — hardware H.264 decode is no longer
   * viable (e.g. a screen recorder is starving VideoToolbox), so retrying it
   * just loops.
   */
  | "error"
  /** Target stream changed (device switch / reconnect) — re-arm AVCC. */
  | "reset";

export const initialAvccFallback: AvccFallbackState = {
  streamed: false,
  fellBack: false,
};

export function avccFallbackReducer(
  state: AvccFallbackState,
  event: AvccFallbackEvent,
): AvccFallbackState {
  switch (event) {
    case "frame":
      return state.streamed ? state : { ...state, streamed: true };
    case "timeout":
      // Only fall back if AVCC never produced a frame. A later stall (helper
      // dies mid-session) is handled by the normal reconnect path, not by
      // permanently downgrading a stream that was working.
      return state.streamed || state.fellBack
        ? state
        : { ...state, fellBack: true };
    case "error":
      // A fatal decoder error downgrades unconditionally — even mid-stream
      // after frames were flowing, since hardware decode just failed.
      return state.fellBack ? state : { ...state, fellBack: true };
    case "reset":
      return initialAvccFallback;
  }
}

/**
 * Startup window before giving up on AVCC and falling back to MJPEG. Long
 * enough that a healthy helper's JPEG seed (sub-second) always lands first,
 * short enough that a dead AVCC endpoint doesn't strand the preview on
 * "Connecting…".
 */
export const AVCC_FRAME_TIMEOUT_MS = 4000;

/**
 * Whether the startup {@link AVCC_FRAME_TIMEOUT_MS} may drop to MJPEG. Only for
 * a page served from loopback, where a missing frame means the helper can't
 * serve H.264. Through a tunnel or proxy the first frames can legitimately
 * arrive late (and MJPEG is the worse path there), so a remote page keeps
 * retrying AVCC; it still falls back on a fatal decoder `error` or when the
 * user/server forces MJPEG.
 *
 * Follow-up: this also covers LAN/Tailscale pages, not just tunnels. If a
 * remote helper never sends H.264 and no decoder error fires (e.g. the encoder
 * never produces frames), the viewer stays on "Connecting…". A much longer
 * remote startup timeout (~20–30 s) would restore a safety net there.
 */
export function avccStartupFallbackAllowed(pageHostname: string): boolean {
  const host = pageHostname.toLowerCase();
  return host === "localhost"
    || host.endsWith(".localhost")
    || host === "[::1]"
    || host === "::1"
    || /^127(?:\.\d{1,3}){3}$/.test(host);
}
