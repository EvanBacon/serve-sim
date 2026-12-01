import { useEffect, useRef } from "react";
import { avccStartupFallbackAllowed } from "../avcc-fallback.js";
import {
  AvccDemuxer,
  avcCodecString,
  isAvccSupported,
  type AvccChunkType,
} from "../avcc-codec.js";
import { readIdleCanceller, STREAM_READ_IDLE_MS } from "../utils/stream-retry";
import { noteStreamChunk, type StreamReadStats } from "../utils/stream-stale-diagnostics";

export interface UseAvccStreamOptions {
  /** Base server URL, e.g. "http://localhost:3100". */
  url: string;
  /** When false, the hook tears down any active decode and does nothing. */
  enabled: boolean;
  /** Target canvas the decoded frames are painted into. */
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  /** Called the first time any frame (seed or decoded) is painted. */
  onFirstFrame?: () => void;
  /** Called on every painted frame — drives the FPS counter / staleness check. */
  onFrame?: () => void;
  /** Called with a human-readable message when the decode pipeline fails. */
  onError?: (message: string) => void;
  /**
   * Called when the WebCodecs decoder itself fails fatally (a `VideoDecoder`
   * `error` event or a `configure()` throw) — as opposed to a network/stream
   * hiccup. A hardware decoder that fails before producing any frame (no
   * hardware H.264 decoder on the machine) is first retried once in software;
   * only if that fails too, or a decoder fails after it was already decoding,
   * is this called. When provided it *replaces* {@link onError} for these failures: the
   * consumer is expected to downgrade to MJPEG (H.264 decode is no longer
   * viable — e.g. a screen recorder starving VideoToolbox mid-stream), so the
   * failure is recovered from rather than surfaced as a user-facing error.
   * Note a hardware decoder starved *before* its first frame (recorder already
   * running when the viewer opens) looks the same as having no hardware
   * decoder, so it gets the software retry rather than going straight to MJPEG.
   */
  onDecoderError?: () => void;
  /** Read-side counters for the stale-stream warning; updated in place. */
  stats?: StreamReadStats;
}

const RETRY_DELAY_MS = 1000;

/**
 * How long the `/stream.avcc` WebSocket upgrade may take to open on a loopback
 * page before that attempt falls back to the GET. Separate from (and much
 * shorter than) the read-idle window so a host whose upgrade hangs — e.g. an
 * embedded mount whose server has its own `upgrade` listener — still gets the
 * GET's seed well inside the 4 s AVCC startup window (`AVCC_FRAME_TIMEOUT_MS`),
 * which only applies on loopback pages.
 */
export const AVCC_WS_HANDSHAKE_TIMEOUT_MS = 1500;

/**
 * Handshake timeout on a non-loopback page (tunnel, LAN, Tailscale). The
 * upgrade needs its own TCP + TLS connection (it can't reuse the page's
 * HTTP/2 one) and there is no MJPEG startup window to beat, so a slow link
 * gets more time before the attempt falls back to the GET.
 */
export const AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS = 5000;

/** The handshake timeout for a page served from `pageHostname`. */
export function avccWsHandshakeTimeoutMs(pageHostname: string): number {
  return avccStartupFallbackAllowed(pageHostname)
    ? AVCC_WS_HANDSHAKE_TIMEOUT_MS
    : AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS;
}

/**
 * Consecutive WebSocket attempts that fail before opening *while the GET then
 * answers* (the host is up but has no working WebSocket route) after which the
 * hook stops trying the WebSocket and uses the GET for the rest of its life.
 * An attempt where the GET fails too is an outage and doesn't count.
 */
export const AVCC_WS_MAX_PREOPEN_FAILURES = 2;

/**
 * `ws(s)://…/stream.avcc` for the same base the fetch uses, so the page's
 * auth cookie applies. Relative bases resolve against the page. Null when the
 * base isn't an http(s) URL.
 */
export function avccWebSocketUrl(base: string, pageHref = globalThis.location?.href): string | null {
  let parsed: URL;
  try {
    parsed = new URL(`${base}/stream.avcc`, pageHref);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else return null;
  return parsed.toString();
}
/** ~60fps monotonic tick. Never displayed — WebCodecs just needs increasing PTS. */
const FRAME_DURATION_US = 16_667;

/**
 * Decode an H.264 `/stream.avcc` feed into `canvasRef` via WebCodecs.
 *
 * The decode pipeline is keyed only on `url` and `enabled`; the callbacks are
 * read through a ref so passing fresh closures every render does not restart the
 * stream. A no-op when AVCC is unsupported, `enabled` is false, or `url` is
 * empty (a device-less preview config would otherwise fetch a relative
 * `undefined/stream.avcc` from the page origin).
 */
export function useAvccStream({
  url,
  enabled,
  canvasRef,
  onFirstFrame,
  onFrame,
  onError,
  onDecoderError,
  stats,
}: UseAvccStreamOptions): void {
  const statsRef = useRef(stats);
  statsRef.current = stats;
  // Latest-callback ref: keeps the decode effect off the callback identities.
  const callbacks = useRef({ onFirstFrame, onFrame, onError, onDecoderError });
  callbacks.current = { onFirstFrame, onFrame, onError, onDecoderError };

  useEffect(() => {
    if (!enabled || !url || !isAvccSupported()) return;

    const controller = new AbortController();
    const demuxer = new AvccDemuxer();
    let stopped = false;
    let painted = false;
    let timestamp = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let decoder: VideoDecoder | null = null;
    // Consecutive WS attempts that never opened while the GET answered; at the
    // cap, GET only.
    let wsPreopenFailures = 0;
    // Hardware first; a machine with no hardware H.264 decoder (e.g. Chrome
    // on Linux) rejects that at configure time, so retry once in software.
    let acceleration: HardwareAcceleration = "prefer-hardware";
    let hardwareDecoded = false;
    // Ends the current connection (WS or GET) so the retry starts fresh.
    let dropConnection: (() => void) | null = null;
    let retryNow = false;

    const isLive = () => !stopped && !controller.signal.aborted;

    // A fatal decode failure routes to onDecoderError (downgrade to MJPEG) when
    // a handler is wired, else surfaces as a user-facing error. Routing to both
    // would flash a red overlay over the stream the parent is about to recover.
    const reportDecodeFailure = (message: string) => {
      if (callbacks.current.onDecoderError) callbacks.current.onDecoderError();
      else callbacks.current.onError?.(message);
    };

    const paint = (source: CanvasImageSource, width: number, height: number) => {
      if (!isLive()) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(source, 0, 0, width, height);
      callbacks.current.onFrame?.();
      if (!painted) {
        painted = true;
        callbacks.current.onFirstFrame?.();
      }
    };

    const closeDecoder = () => {
      if (decoder && decoder.state !== "closed") {
        try {
          decoder.close();
        } catch {
          /* already closed */
        }
      }
      decoder = null;
    };

    // A hardware decoder that has never produced a frame failed at
    // configure/first decode — most likely there is no hardware H.264 decoder.
    // One that already decoded and then errors is the screen-recorder
    // starvation case, which stays fatal (→ MJPEG).
    const canRetryInSoftware = () => acceleration === "prefer-hardware" && !hardwareDecoded;

    const makeDecoder = () => {
      const created: VideoDecoder = new VideoDecoder({
        output: (frame) => {
          try {
            if (created === decoder && acceleration === "prefer-hardware") hardwareDecoded = true;
            if (isLive()) paint(frame, frame.displayWidth, frame.displayHeight);
          } finally {
            frame.close();
          }
        },
        error: (err) => {
          // A decoder we already replaced or closed is not this stream's failure.
          if (created !== decoder || !isLive()) return;
          if (canRetryInSoftware()) {
            acceleration = "no-preference";
            closeDecoder();
            // The failed decoder took the keyframe with it; a fresh connection
            // opens with its own description + keyframe.
            retryNow = true;
            dropConnection?.();
            return;
          }
          reportDecodeFailure(`decoder: ${err.message}`);
        },
      });
      return created;
    };

    const paintSeed = async (jpeg: Uint8Array) => {
      // JPEG seed — paint immediately for an instant first frame.
      const bitmap = await createImageBitmap(
        new Blob([jpeg as BlobPart], { type: "image/jpeg" }),
      );
      try {
        if (isLive()) paint(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close();
      }
    };

    const configureDecoder = (description: Uint8Array) => {
      for (;;) {
        if (!decoder || decoder.state === "closed") decoder = makeDecoder();
        try {
          decoder.configure({
            codec: avcCodecString(description),
            description,
            // `optimizeFor` is a valid runtime hint not yet in lib.dom's types.
            optimizeFor: "latency",
            hardwareAcceleration: acceleration,
          } as VideoDecoderConfig & { optimizeFor: "latency" });
          return;
        } catch (err) {
          // Nothing was decoded yet, so retry inline on a fresh decoder.
          if (canRetryInSoftware()) {
            acceleration = "no-preference";
            closeDecoder();
            continue;
          }
          reportDecodeFailure(`config: ${(err as Error).message}`);
          return;
        }
      }
    };

    const decodeFrame = (type: "keyframe" | "delta", data: Uint8Array) => {
      if (decoder?.state !== "configured") return;
      try {
        decoder.decode(
          new EncodedVideoChunk({
            type: type === "keyframe" ? "key" : "delta",
            timestamp,
            data,
          }),
        );
        timestamp += FRAME_DURATION_US;
      } catch {
        /* drop undecodable frame */
      }
    };

    const handleChunk = (type: AvccChunkType, payload: Uint8Array) => {
      switch (type) {
        case "seed":
          void paintSeed(payload).catch(() => {});
          return;
        case "description":
          configureDecoder(payload);
          return;
        case "keyframe":
        case "delta":
          decodeFrame(type, payload);
          return;
      }
    };

    const scheduleRetry = () => {
      if (!isLive() || retryTimer) return;
      const delay = retryNow ? 0 : RETRY_DELAY_MS;
      retryNow = false;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void read();
      }, delay);
    };

    // WebSocket first: a long GET is buffered by Cloudflare quick tunnels for
    // its first ~30 s (cloudflared#1449); a WebSocket is not. A WS that fails
    // or doesn't open within the handshake timeout (older helper
    // without the WS route, a host whose upgrade hangs) falls back to the GET
    // for that attempt; after AVCC_WS_MAX_PREOPEN_FAILURES in a row where the
    // GET did answer the hook stays on the GET.
    const readWebSocket = (wsUrl: string): Promise<"opened" | "failed"> =>
      new Promise((resolve) => {
        let opened = false;
        let settled = false;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
        let ws: WebSocket;
        try {
          ws = new WebSocket(wsUrl);
        } catch {
          resolve("failed");
          return;
        }
        ws.binaryType = "arraybuffer";
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(idleTimer);
          clearTimeout(handshakeTimer);
          controller.signal.removeEventListener("abort", finish);
          if (dropConnection === finish) dropConnection = null;
          try { ws.close(); } catch { /* already closed */ }
          resolve(opened ? "opened" : "failed");
        };
        // Same #103 guard as the fetch path: an open socket that goes silent
        // (native capture re-emits a static screen every ~200 ms) is closed
        // and retried.
        const armIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, STREAM_READ_IDLE_MS);
        };
        controller.signal.addEventListener("abort", finish, { once: true });
        dropConnection = finish;
        handshakeTimer = setTimeout(
          finish,
          avccWsHandshakeTimeoutMs(globalThis.location?.hostname ?? ""),
        );
        // `readPending` stays false on this path: it tracks an outstanding
        // `reader.read()`, and a WebSocket has none (messages are pushed).
        ws.onopen = () => {
          if (settled) return;
          opened = true;
          clearTimeout(handshakeTimer);
          armIdle();
          if (statsRef.current) statsRef.current.connections++;
        };
        ws.onmessage = (event) => {
          if (settled || !(event.data instanceof ArrayBuffer)) return;
          const value = new Uint8Array(event.data);
          if (!value.length) return;
          armIdle();
          noteStreamChunk(statsRef.current, value.length);
          // One envelope per message; the demuxer still validates framing.
          for (const chunk of demuxer.push(value)) handleChunk(chunk.type, chunk.payload);
          if (statsRef.current) statsRef.current.bufferedBytes = demuxer.buffered;
        };
        ws.onerror = finish;
        ws.onclose = finish;
      });

    /** Resolves true when the host answered the GET with a 2xx. */
    const readFetch = async (): Promise<boolean> => {
      let idle: ReturnType<typeof readIdleCanceller> | undefined;
      // Per-connection abort so a software-decoder retry can drop just this one.
      const attempt = new AbortController();
      const abortAttempt = () => attempt.abort();
      controller.signal.addEventListener("abort", abortAttempt, { once: true });
      dropConnection = abortAttempt;
      let answered = false;
      try {
        const res = await fetch(`${url}/stream.avcc`, {
          signal: attempt.signal,
        });
        answered = res.ok;
        const reader = res.body?.getReader();
        if (!reader) return answered;
        if (statsRef.current) statsRef.current.connections++;
        // A connection that stays open without bytes (#103) is cancelled
        // and retried like a dropped one.
        idle = readIdleCanceller(reader, STREAM_READ_IDLE_MS);
        for (;;) {
          if (statsRef.current) statsRef.current.readPending = true;
          const { done, value } = await reader.read().finally(() => { if (statsRef.current) statsRef.current.readPending = false; });
          if (done) break;
          if (!value?.length) continue;
          idle.arm();
          noteStreamChunk(statsRef.current, value.length);
          for (const chunk of demuxer.push(value)) {
            if (attempt.signal.aborted) break;
            handleChunk(chunk.type, chunk.payload);
          }
          if (statsRef.current) statsRef.current.bufferedBytes = demuxer.buffered;
        }
      } catch {
        /* aborted or network error — falls through to retry */
      } finally {
        idle?.clear();
        controller.signal.removeEventListener("abort", abortAttempt);
        if (dropConnection === abortAttempt) dropConnection = null;
      }
      return answered;
    };

    const read = async () => {
      // Each connection is a self-contained stream that opens with its own
      // description — drop any partial bytes left over from a dropped one.
      demuxer.reset();
      // Any pending "retry immediately" was for the connection being replaced.
      retryNow = false;
      try {
        const wsUrl = wsPreopenFailures < AVCC_WS_MAX_PREOPEN_FAILURES ? avccWebSocketUrl(url) : null;
        if (wsUrl && typeof WebSocket === "function") {
          const result = await readWebSocket(wsUrl);
          if (result === "opened") {
            wsPreopenFailures = 0;
            return;
          }
          if (!isLive()) return;
          demuxer.reset();
          // Only a host that answers the GET but not the upgrade counts toward
          // the latch; both failing is an outage, and the WS is retried after.
          if (await readFetch()) wsPreopenFailures++;
          return;
        }
        await readFetch();
      } finally {
        if (isLive()) scheduleRetry();
      }
    };
    void read();

    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      controller.abort();
      demuxer.reset();
      closeDecoder();
    };
  }, [url, enabled, canvasRef]);
}
