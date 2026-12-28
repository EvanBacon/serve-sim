import { encodeWsMessage } from "./ws-send-queue";

/** Client → server liveness probe; the server echoes the frame back. */
export const WS_MSG_PING = 0x10;

const HANDSHAKE_TIMEOUT_MS = 5_000;
const RECONNECT_MS = 1_000;
const HEARTBEAT_MS = 5_000;
const PONG_TIMEOUT_MS = 4_000;
/** Shorter once the user is waiting: a touch started or the page came back. */
const URGENT_PONG_TIMEOUT_MS = 2_000;

export interface InputSocket {
  /** Probe now, e.g. as a touch starts. Reconnects if nothing answers. */
  check(): void;
  close(): void;
}

/**
 * The simulator input WebSocket, kept alive across mobile networks.
 *
 * Through a tunnel, a phone that sleeps or changes networks can leave a socket
 * that never fires `close`: `readyState` stays OPEN (or CONNECTING when the
 * handshake is lost) and every touch vanishes while the video, which has its
 * own watchdog, keeps playing. So bound the handshake and require an answer to
 * a ping; a socket that fails either is abandoned and replaced at once.
 */
export function openInputSocket(opts: {
  url: string;
  /** The socket to send on, or null while there is none. */
  onSocket: (ws: WebSocket | null) => void;
  onOpen: (ws: WebSocket) => void;
  onMessage: (event: MessageEvent) => void;
}): InputSocket {
  let ws: WebSocket | null = null;
  let stopped = false;
  // Servers that predate the ping never answer it; don't hold that against them.
  let answersPings = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let pongDeadline = 0;

  const clearPong = () => {
    if (pongTimer) clearTimeout(pongTimer);
    pongTimer = null;
  };

  const drop = () => {
    const old = ws;
    ws = null;
    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = null;
    clearPong();
    if (!old) return;
    // A dead peer never completes the close, so stop listening first.
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch {}
    opts.onSocket(null);
  };

  const connect = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    drop();
    if (stopped) return;
    const next = new WebSocket(opts.url);
    next.binaryType = "arraybuffer";
    ws = next;
    opts.onSocket(next);
    handshakeTimer = setTimeout(connect, HANDSHAKE_TIMEOUT_MS);
    next.onopen = () => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      opts.onOpen(next);
      probe(PONG_TIMEOUT_MS);
    };
    next.onmessage = (event) => {
      clearPong();
      if (event.data instanceof ArrayBuffer && new Uint8Array(event.data)[0] === WS_MSG_PING) {
        answersPings = true;
        return;
      }
      opts.onMessage(event);
    };
    next.onerror = () => next.close();
    next.onclose = () => {
      drop();
      if (!stopped) reconnectTimer = setTimeout(connect, RECONNECT_MS);
    };
  };

  const probe = (timeoutMs: number) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    const deadline = Date.now() + timeoutMs;
    // One outstanding ping is enough; only ever tighten its deadline.
    if (pongTimer && pongDeadline <= deadline) return;
    if (!pongTimer) ws.send(encodeWsMessage(WS_MSG_PING, {}).buffer);
    clearPong();
    pongDeadline = deadline;
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (answersPings) connect();
    }, timeoutMs);
  };

  const check = () => {
    if (stopped) return;
    if (!ws) connect();
    else probe(URGENT_PONG_TIMEOUT_MS);
  };
  const onVisible = () => { if (!document.hidden) check(); };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", check);
  window.addEventListener("online", check);
  const heartbeat = setInterval(() => {
    if (!document.hidden) probe(PONG_TIMEOUT_MS);
  }, HEARTBEAT_MS);

  connect();

  return {
    check,
    close() {
      stopped = true;
      clearInterval(heartbeat);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", check);
      drop();
    },
  };
}
