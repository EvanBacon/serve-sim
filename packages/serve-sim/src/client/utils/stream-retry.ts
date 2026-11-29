/**
 * Fetch loop for the raw MJPEG / Duo 3D streams. Pure (fetch and sleep are
 * injected) so the error and backoff policy is unit-tested without a DOM.
 *
 * Every failure is surfaced with a reason instead of silently retrying:
 * a non-2xx response carries the server's JSON `{error, reason, stage, details}`
 * (the 3D stream's 503), a rejected fetch is the old ERR_EMPTY_RESPONSE, and a
 * body that ends is an interrupted stream. With `readIdleMs`, a connection that
 * stays open but delivers no bytes for that long is cancelled and retried too.
 */
import { noteStreamChunk, type StreamReadStats } from "./stream-stale-diagnostics";

export type StreamError = {
  /** HTTP status, or 0 when there was no response. */
  status: number;
  error: string;
  reason: string;
  stage?: string;
  details?: Record<string, unknown>;
  /** Delay before the next attempt. */
  retryInMs?: number;
};

const STREAM_RETRY_BASE_MS = 500;
const STREAM_RETRY_MAX_MS = 10_000;

/**
 * Read-idle window for the preview's MJPEG and H.264 streams (#103). On a
 * static screen native capture still re-emits the current frame every ~200 ms
 * (`FrameCapture.idleInterval`), and the MJPEG endpoint also replays its last
 * frame after 1 s (`MJPEG_IDLE_REPLAY_MS`), so a healthy stream never goes
 * more than ~2 s without bytes. 5 s is well clear of that plus jitter, and
 * still recovers a silent-but-open connection (half-dead socket, stuck proxy)
 * in seconds. Not for the Duo 3D stream: it renders on change and can
 * legitimately be silent.
 */
export const STREAM_READ_IDLE_MS = 5_000;

/**
 * `StreamError.error` for a connection cancelled by the read-idle window. It is
 * a reconnect already in progress, so the status pill shows "connecting" for
 * it rather than an error.
 */
export const STREAM_IDLE_ERROR = "stream_idle";

/**
 * Cancels `reader` once `ms` pass without `arm()` (call it per non-empty
 * chunk). Cancelling resolves the pending read as done and aborts the
 * underlying fetch, so the caller's retry opens a fresh connection. `clear()`
 * when the read loop exits. A no-op when `ms` is unset or 0.
 */
export function readIdleCanceller(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const state = {
    idle: false,
    arm() {
      if (!ms) return;
      clearTimeout(timer);
      timer = setTimeout(() => { state.idle = true; void reader.cancel().catch(() => {}); }, ms);
    },
    clear() { clearTimeout(timer); },
  };
  state.arm();
  return state;
}

/** 500 ms, 1 s, 2 s, 4 s, 8 s, then 10 s. `attempt` counts consecutive failures from 1. */
export function streamRetryDelay(attempt: number, base = STREAM_RETRY_BASE_MS, max = STREAM_RETRY_MAX_MS): number {
  return Math.min(max, base * 2 ** Math.max(0, attempt - 1));
}

export async function readStreamError(res: Response): Promise<StreamError> {
  let text = "";
  try { text = await res.text(); } catch { /* body unreadable */ }
  try {
    const body = JSON.parse(text) as { error?: unknown; reason?: unknown; message?: unknown; stage?: unknown; details?: unknown };
    return {
      status: res.status,
      error: typeof body.error === "string" ? body.error : `http_${res.status}`,
      reason: typeof body.reason === "string" ? body.reason : typeof body.message === "string" ? body.message : `HTTP ${res.status}`,
      ...(typeof body.stage === "string" ? { stage: body.stage } : {}),
      ...(body.details && typeof body.details === "object" ? { details: body.details as Record<string, unknown> } : {}),
    };
  } catch {
    return { status: res.status, error: `http_${res.status}`, reason: text.trim().slice(0, 200) || `HTTP ${res.status}` };
  }
}

/** Resolves after `ms`, or early on abort. Never rejects; the abort listener is removed when the timer fires so retries don't pile listeners onto the signal. */
export const abortableSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const onAbort = () => { clearTimeout(timer); resolve(); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
});

export async function runStreamWithRetry(options: {
  url: string;
  signal: AbortSignal;
  /** Called per connection; returns the chunk sink (a fresh frame parser). */
  connect: () => (chunk: Uint8Array) => void;
  /** First bytes of a connection: the stream is healthy again. */
  onOpen?: () => void;
  onError: (error: StreamError) => void;
  onClose?: () => void;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Read-side counters for the stale-stream warning; updated in place. */
  stats?: StreamReadStats;
  /** Cancel and retry a connection that delivers no bytes for this long. Off when unset. */
  readIdleMs?: number;
}): Promise<void> {
  const stats = options.stats;
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? abortableSleep;
  let failures = 0;
  while (!options.signal.aborted) {
    let error: StreamError;
    let opened = false;
    try {
      const res = await doFetch(options.url, { signal: options.signal });
      if (!res.ok) {
        error = await readStreamError(res);
      } else if (!res.body) {
        error = { status: res.status, error: "no_body", reason: "Stream response had no body" };
      } else {
        const push = options.connect();
        const reader = res.body.getReader();
        if (stats) stats.connections++;
        let ended = false;
        const idle = readIdleCanceller(reader, options.readIdleMs);
        try {
          while (true) {
            if (stats) stats.readPending = true;
            const { done, value } = await reader.read().finally(() => { if (stats) stats.readPending = false; });
            if (done) { ended = true; break; }
            if (!value?.length) continue;
            idle.arm();
            noteStreamChunk(stats, value.length);
            if (!opened) {
              opened = true;
              failures = 0;
              options.onOpen?.();
            }
            push(value);
          }
        } finally {
          idle.clear();
          // A throwing parser (or read) leaves the body open; release it
          // before retrying so connections don't pile up.
          if (!ended) await reader.cancel().catch(() => {});
        }
        error = idle.idle
          ? { status: 0, error: STREAM_IDLE_ERROR, reason: `No stream data for ${options.readIdleMs} ms` }
          : { status: res.status, error: "stream_ended", reason: "The server closed the stream" };
      }
    } catch (cause) {
      if (options.signal.aborted) break;
      error = opened
        ? { status: 0, error: "stream_interrupted", reason: "The stream was interrupted" }
        : { status: 0, error: "no_response", reason: `No response from the server (${cause instanceof Error ? cause.message : String(cause)})` };
    }
    if (opened) options.onClose?.();
    if (options.signal.aborted) break;
    failures++;
    const retryInMs = streamRetryDelay(failures);
    options.onError({ ...error, retryInMs });
    // Callers fire-and-forget this loop, so a sleep that rejects (e.g. on
    // abort) must not escape; the loop condition decides whether to stop.
    await sleep(retryInMs, options.signal).catch(() => {});
  }
}
