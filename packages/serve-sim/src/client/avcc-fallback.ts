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
 * How long a Cloudflare quick tunnel can hold back the start of a long GET
 * response (cloudflared#1449). A remote viewer whose WebSocket attempt failed
 * lands on the GET and may see nothing for this long.
 */
export const TUNNEL_GET_HOLD_MS = 30_000;

/**
 * Safety-net startup window for a non-loopback page (tunnel, LAN, Tailscale).
 * The first frames can legitimately arrive late there, so this outlasts the
 * slowest healthy H.264 start through a tunnel: the remote WebSocket handshake
 * timeout (5 s), a socket that opens and stays silent for the read-idle window
 * (5 s), then the GET held for {@link TUNNEL_GET_HOLD_MS} (~30 s), plus margin.
 * Falling back to MJPEG sooner gains nothing there (MJPEG is a long GET through
 * the same tunnel). It only drops a viewer that has painted nothing at all
 * (e.g. a helper that 404s `/stream.avcc`); once a frame lands the reducer
 * ignores it, so a working stream never falls back.
 */
export const AVCC_REMOTE_FRAME_TIMEOUT_MS = 45_000;

/**
 * Whether the page is served from loopback, where a missing frame means the
 * helper can't serve H.264. Picks the short loopback startup window
 * (handshake + {@link AVCC_FRAME_TIMEOUT_MS}) over the remote
 * {@link AVCC_REMOTE_FRAME_TIMEOUT_MS} safety net (see `avccStartupWindowMs`),
 * and the WebSocket handshake timeout. A remote page still falls back on a
 * fatal decoder `error` or when the user/server forces MJPEG.
 */
export function avccStartupFallbackAllowed(pageHostname: string): boolean {
  // `localhost.` (fully qualified) is the same loopback name.
  const host = pageHostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost"
    || host.endsWith(".localhost")
    || host === "[::1]"
    || host === "::1"
    || /^127(?:\.\d{1,3}){3}$/.test(host);
}
