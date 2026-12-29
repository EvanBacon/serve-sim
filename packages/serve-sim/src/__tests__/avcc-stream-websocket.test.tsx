import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AVCC_FRAME_TIMEOUT_MS } from "../client/avcc-fallback";
import {
  AVCC_WS_HANDSHAKE_TIMEOUT_MS,
  AVCC_WS_MAX_PREOPEN_FAILURES,
  AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS,
  avccWebSocketUrl,
  avccWsHandshakeTimeoutMs,
  useAvccStream,
} from "../client/simulator/use-avcc-stream";
import { STREAM_READ_IDLE_MS } from "../client/utils/stream-retry";
import { createStreamReadStats, type StreamReadStats } from "../client/utils/stream-stale-diagnostics";

// The viewer prefers `/stream.avcc` over a WebSocket (Cloudflare quick tunnels
// buffer the long GET, cloudflared#1449) and falls back to the GET only when
// the upgrade fails before opening.

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  /**
   * How each new socket behaves: open it, fail the upgrade (404 → error +
   * close), or hang (the host accepts the upgrade request but never answers).
   */
  static mode: "open" | "fail" | "hang" = "open";
  /** Per-socket modes consumed in order before falling back to `mode`. */
  static plan: Array<"open" | "fail" | "hang"> = [];
  binaryType = "";
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
    const mode = FakeWebSocket.plan.shift() ?? FakeWebSocket.mode;
    queueMicrotask(() => {
      if (mode === "open") this.onopen?.();
      else if (mode === "fail") { this.onerror?.(); this.onclose?.(); }
    });
  }
  sent: number[][] = [];
  send(data: ArrayBuffer) { this.sent.push([...new Uint8Array(data)]); }
  message(bytes: number[]) { this.onmessage?.({ data: new Uint8Array(bytes).buffer }); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

/**
 * WebCodecs stand-in. Accelerations in `reject` fail the way Chrome does on a
 * machine without that decoder: `configure()` returns, then the decoder closes
 * with an async OperationError. Accelerations in `throwOn` throw synchronously.
 */
class FakeDecoder {
  static instances: FakeDecoder[] = [];
  static configured: string[] = [];
  static reject = new Set<string>();
  static throwOn = new Set<string>();
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  decodeQueueSize = 0;
  ondequeue: (() => void) | null = null;
  constructor(private readonly init: { output: (frame: unknown) => void; error: (err: Error) => void }) {
    FakeDecoder.instances.push(this);
  }
  configure(config: { hardwareAcceleration?: string }) {
    const acceleration = config.hardwareAcceleration ?? "no-preference";
    FakeDecoder.configured.push(acceleration);
    if (FakeDecoder.throwOn.has(acceleration)) throw new TypeError("Unsupported configuration");
    this.state = "configured";
    if (FakeDecoder.reject.has(acceleration)) {
      queueMicrotask(() => this.fail("Unsupported configuration", "OperationError"));
    }
  }
  decode() {
    if (this.state !== "configured") throw new DOMException("not configured", "InvalidStateError");
    queueMicrotask(() => {
      if (this.state === "configured") this.init.output({ displayWidth: 2, displayHeight: 2, close() {} });
    });
  }
  /** Close with an error, as a decoder failing mid-stream does. */
  fail(message = "Decoding error", name = "EncodingError") {
    if (this.state === "closed") return;
    this.state = "closed";
    this.init.error(new DOMException(message, name));
  }
  close() { this.state = "closed"; }
}

/** One `/stream.avcc` envelope: u32 BE length (tag + payload), tag, payload. */
const envelope = (tag: number, ...payload: number[]) => {
  const length = payload.length + 1;
  return [length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff, tag, ...payload];
};
// avcC header for High@5.1 — "avc1.640033", what the Linux Chrome viewer saw.
const DESCRIPTION = envelope(0x01, 0x01, 0x64, 0x00, 0x33, 0xff);
const KEYFRAME = envelope(0x02, 0x00, 0x00, 0x00, 0x01, 0x65);

let dom: Window;
let root: Root | undefined;
let previous: Map<string, unknown>;
let realFetch: typeof fetch;
let realSetTimeout: typeof setTimeout;
let fetches: string[];
let stats: StreamReadStats;
let decoderErrors: number;
let painted: number;
/** Bytes the GET body sends; it ends after them when `fetchEnds`. */
let fetchBody: number[];
let fetchEnds: boolean;
/**
 * GET outcome: a 200 stream, a non-2xx status (finite body), a non-2xx whose
 * body never ends, or a network error.
 */
let fetchResult: "ok" | 502 | "502-endless" | "network-error";
/** Error bodies the hook cancelled. */
let cancelledErrorBodies: number;

/** The page the viewer is served from (drives the handshake timeout). */
const setPage = (href: string) => {
  (globalThis as Record<string, unknown>).location = new URL(href);
};

beforeEach(() => {
  dom = new Window({ url: "https://tunnel.example/" });
  previous = new Map();
  for (const name of [...GLOBALS, "VideoDecoder", "EncodedVideoChunk", "WebSocket", "location"]) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
  }
  for (const name of GLOBALS) {
    (globalThis as Record<string, unknown>)[name] = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
  }
  (globalThis as Record<string, unknown>).VideoDecoder = FakeDecoder;
  (globalThis as Record<string, unknown>).EncodedVideoChunk = class { constructor(init: object) { Object.assign(this, init); } };
  FakeDecoder.instances = [];
  FakeDecoder.configured = [];
  FakeDecoder.reject = new Set();
  FakeDecoder.throwOn = new Set();
  decoderErrors = 0;
  painted = 0;
  fetchBody = [0, 0, 0, 0];
  fetchEnds = false;
  fetchResult = "ok";
  cancelledErrorBodies = 0;
  setPage("https://tunnel.example/");
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeWebSocket.instances = [];
  FakeWebSocket.mode = "open";
  FakeWebSocket.plan = [];
  fetches = [];
  stats = createStreamReadStats();
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    fetches.push(url);
    if (fetchResult === "network-error") throw new TypeError("Failed to fetch");
    if (fetchResult === "502-endless") {
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode("Bad Gateway")); },
        cancel() { cancelledErrorBodies++; },
      }), { status: 502 });
    }
    if (fetchResult !== "ok") return new Response("Bad Gateway", { status: fetchResult });
    const signal = init!.signal!;
    return new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(fetchBody));
        if (fetchEnds) { c.close(); return; }
        signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
      },
    }), { status: 200 });
  }) as unknown as typeof fetch;
  // Compress the 5 s read-idle window and 1 s retry 50×.
  realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms && ms >= 1000 ? ms / 50 : ms)) as typeof setTimeout;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
  await dom.happyDOM.close();
});

function Probe({ url }: { url: string }) {
  // A real canvas so decoded frames count as painted.
  const canvasRef = useRef<HTMLCanvasElement | null>({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
  } as unknown as HTMLCanvasElement);
  useAvccStream({
    url,
    enabled: true,
    canvasRef,
    stats,
    onFrame: () => { painted++; },
    onDecoderError: () => { decoderErrors++; },
  });
  return null;
}

async function mount(url = "https://tunnel.example/helper/UDID") {
  root = createRoot(dom.document.createElement("div") as unknown as HTMLElement);
  await act(async () => root!.render(<Probe url={url} />));
}

const idleMs = STREAM_READ_IDLE_MS / 50;
const retryMs = 1000 / 50;
const handshakeMs = AVCC_WS_HANDSHAKE_TIMEOUT_MS / 50;
const remoteHandshakeMs = AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS / 50;
const LOCAL_PAGE = "http://127.0.0.1:3412/";
const LOCAL_URL = "http://127.0.0.1:3412/helper/UDID";

/** Drain pending microtasks (promise chains inside the hook). */
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/**
 * A manual clock for `setTimeout`/`clearTimeout`, so a deadline assertion
 * can't be tripped by a paused worker. Timers fire only from `advance`.
 */
function installManualClock() {
  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as typeof clearTimeout;
  return {
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
    uninstall() {
      globalThis.setTimeout = prevSet;
      globalThis.clearTimeout = prevClear;
    },
  };
}

describe("avccWebSocketUrl", () => {
  test("maps the fetch base onto ws(s) at the same path", () => {
    expect(avccWebSocketUrl("https://t.example/helper/U")).toBe("wss://t.example/helper/U/stream.avcc");
    expect(avccWebSocketUrl("http://127.0.0.1:3412/helper/U")).toBe("ws://127.0.0.1:3412/helper/U/stream.avcc");
    expect(avccWebSocketUrl("/helper/U", "https://t.example/")).toBe("wss://t.example/helper/U/stream.avcc");
    (globalThis as Record<string, unknown>).location = undefined;
    expect(avccWebSocketUrl("/helper/U", undefined)).toBeNull();
  });
});

describe("useAvccStream transport", () => {
  test("prefers the WebSocket and never fetches while it streams", async () => {
    await mount();
    await act(async () => { await wait(5); });
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual(["wss://tunnel.example/helper/UDID/stream.avcc"]);
    expect(FakeWebSocket.instances[0]!.binaryType).toBe("arraybuffer");
    // Keep it alive past several idle windows with periodic messages.
    for (let i = 0; i < 8; i++) {
      await act(async () => { await wait(idleMs / 4); FakeWebSocket.instances[0]!.message([0, 0, 0, 0]); });
    }
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(fetches).toEqual([]);
    expect(stats.connections).toBe(1);
    expect(stats.bytes).toBe(32);
  });

  test("falls back to the GET when the upgrade fails before opening", async () => {
    FakeWebSocket.mode = "fail";
    await mount();
    await act(async () => { await wait(5); });
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(fetches).toEqual(["https://tunnel.example/helper/UDID/stream.avcc"]);
  });

  test("a WebSocket that streamed and then goes silent is closed and reconnected over the WebSocket", async () => {
    await mount();
    await act(async () => { await wait(5); FakeWebSocket.instances[0]!.message([0, 0, 0, 0]); });
    await act(async () => { await wait(idleMs + retryMs + 40); });
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    expect(FakeWebSocket.instances[0]!.closed).toBe(true);
    expect(fetches).toEqual([]);
  });

  test("a WebSocket that opens but never delivers a message falls back to the GET for that attempt", async () => {
    await mount();
    await act(async () => { await wait(idleMs + 10); });
    expect(FakeWebSocket.instances[0]!.closed).toBe(true);
    expect(fetches).toEqual(["https://tunnel.example/helper/UDID/stream.avcc"]);
  });

  test(`${AVCC_WS_MAX_PREOPEN_FAILURES} silent WebSockets while the GET answers latch the hook onto the GET`, async () => {
    fetchEnds = true; // each GET ends at once, forcing a reconnect
    await mount();
    await act(async () => { await wait(AVCC_WS_MAX_PREOPEN_FAILURES * (idleMs + retryMs) + 6 * retryMs); });
    expect(FakeWebSocket.instances.length).toBe(AVCC_WS_MAX_PREOPEN_FAILURES);
    expect(fetches.length).toBeGreaterThan(AVCC_WS_MAX_PREOPEN_FAILURES + 1);
  });

  test("a WebSocket that drops after streaming is retried over the WebSocket", async () => {
    await mount();
    await act(async () => { await wait(5); FakeWebSocket.instances[0]!.message([0, 0, 0, 0]); });
    await act(async () => { FakeWebSocket.instances[0]!.close(); await wait(retryMs + 20); });
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(fetches).toEqual([]);
  });

  test("unmount closes the socket and stops retrying", async () => {
    await mount();
    await act(async () => { await wait(5); });
    await act(async () => root!.unmount());
    root = undefined;
    expect(FakeWebSocket.instances[0]!.closed).toBe(true);
    await wait(idleMs + retryMs + 40);
    expect(FakeWebSocket.instances.length).toBe(1);
  });
});

describe("useAvccStream WebSocket handshake timeout", () => {
  test("an upgrade that never answers falls back to the GET after the handshake timeout, not the idle window", async () => {
    setPage(LOCAL_PAGE);
    FakeWebSocket.mode = "hang";
    const clock = installManualClock();
    try {
      await mount(LOCAL_URL);
      await act(async () => { clock.advance(AVCC_WS_HANDSHAKE_TIMEOUT_MS - 1); await flush(); });
      expect(FakeWebSocket.instances[0]!.closed).toBe(false);
      expect(fetches).toEqual([]);
      await act(async () => { clock.advance(1); await flush(); });
      expect(FakeWebSocket.instances[0]!.closed).toBe(true);
      expect(fetches).toEqual([`${LOCAL_URL}/stream.avcc`]);
      expect(AVCC_WS_HANDSHAKE_TIMEOUT_MS).toBeLessThan(STREAM_READ_IDLE_MS);
    } finally {
      clock.uninstall();
    }
  });

  test("short timeout on loopback pages, longer on remote ones", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(avccWsHandshakeTimeoutMs(host)).toBe(AVCC_WS_HANDSHAKE_TIMEOUT_MS);
    }
    for (const host of ["tunnel.trycloudflare.com", "192.168.1.20", "mac.tailnet.ts.net", ""]) {
      expect(avccWsHandshakeTimeoutMs(host)).toBe(AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS);
    }
    expect(AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS).toBeGreaterThan(AVCC_WS_HANDSHAKE_TIMEOUT_MS);
  });

  test("a slow upgrade on a remote page is not cut off at the loopback timeout", async () => {
    FakeWebSocket.mode = "hang";
    await mount();
    await act(async () => { await wait(handshakeMs + 20); });
    // Past the loopback timeout: a remote page is still waiting on the upgrade.
    expect(FakeWebSocket.instances[0]!.closed).toBe(false);
    expect(fetches).toEqual([]);
    // It opens late (slow TLS through the tunnel) and is used.
    await act(async () => { FakeWebSocket.instances[0]!.onopen?.(); await wait(5); });
    expect(stats.connections).toBe(1);
    expect(fetches).toEqual([]);
  });

  test("a remote upgrade that never answers still falls back to the GET at the remote timeout", async () => {
    FakeWebSocket.mode = "hang";
    await mount();
    await act(async () => { await wait(remoteHandshakeMs + 20); });
    expect(FakeWebSocket.instances[0]!.closed).toBe(true);
    expect(fetches).toEqual(["https://tunnel.example/helper/UDID/stream.avcc"]);
  });

  test("leaves a local viewer time to get its GET seed inside the MJPEG startup window", () => {
    // A healthy helper paints its seed sub-second once the GET starts.
    expect(AVCC_WS_HANDSHAKE_TIMEOUT_MS + 1000).toBeLessThan(AVCC_FRAME_TIMEOUT_MS);
  });

  test(`after ${AVCC_WS_MAX_PREOPEN_FAILURES} upgrades in a row fail before opening while the GET answers, later reconnects use only the GET`, async () => {
    setPage(LOCAL_PAGE);
    FakeWebSocket.mode = "hang";
    fetchEnds = true; // each GET ends at once, forcing a reconnect
    await mount(LOCAL_URL);
    await act(async () => { await wait(AVCC_WS_MAX_PREOPEN_FAILURES * (handshakeMs + retryMs) + 6 * retryMs); });
    expect(FakeWebSocket.instances.length).toBe(AVCC_WS_MAX_PREOPEN_FAILURES);
    expect(fetches.length).toBeGreaterThan(AVCC_WS_MAX_PREOPEN_FAILURES + 1);
  });

  test("a WebSocket that streams resets the failure count", async () => {
    // hang (1 failure) → GET → stream (reset) → hang → GET → hang (2) → GET only.
    setPage(LOCAL_PAGE);
    FakeWebSocket.plan = ["hang", "open"];
    FakeWebSocket.mode = "hang";
    fetchEnds = true;
    await mount(LOCAL_URL);
    await act(async () => { await wait(handshakeMs + retryMs + 10); });
    expect(FakeWebSocket.instances.length).toBe(2);
    await act(async () => { FakeWebSocket.instances[1]!.message([0, 0, 0, 0]); FakeWebSocket.instances[1]!.close(); await wait(2 * (handshakeMs + retryMs) + 6 * retryMs); });
    // Without the reset the second hang would have been the cap: 3 sockets.
    expect(FakeWebSocket.instances.length).toBe(4);
  });

  for (const outage of ["network-error", 502] as const) {
    test(`an outage where the GET fails too (${outage}) doesn't latch: the viewer returns to the WebSocket`, async () => {
      FakeWebSocket.mode = "fail";
      fetchResult = outage;
      await mount();
      const attempts = AVCC_WS_MAX_PREOPEN_FAILURES + 2;
      await act(async () => { await wait(attempts * retryMs + retryMs / 2); });
      // Every attempt still tried the WebSocket first.
      expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(attempts);
      expect(fetches.length).toBe(FakeWebSocket.instances.length);
      // Host recovers.
      FakeWebSocket.mode = "open";
      fetchResult = "ok";
      const before = FakeWebSocket.instances.length;
      const fetchesBefore = fetches.length;
      const connectionsBefore = stats.connections;
      await act(async () => { await wait(retryMs + 10); });
      expect(FakeWebSocket.instances.length).toBe(before + 1);
      expect(stats.connections).toBe(connectionsBefore + 1);
      expect(fetches.length).toBe(fetchesBefore);
    });
  }

  test("a non-2xx GET whose body never ends is cancelled and the WebSocket retried", async () => {
    FakeWebSocket.mode = "fail";
    fetchResult = "502-endless";
    await mount();
    await act(async () => { await wait(retryMs + retryMs / 2); });
    expect(cancelledErrorBodies).toBeGreaterThanOrEqual(1);
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    expect(stats.connections).toBe(0);
  });
});

describe("useAvccStream decoder acceleration fallback", () => {
  const feed = async (ws: FakeWebSocket) => {
    await act(async () => {
      ws.message(DESCRIPTION);
      ws.message(KEYFRAME);
      await wait(5);
    });
  };

  test("a machine without a hardware H.264 decoder retries with no preference instead of dropping to MJPEG", async () => {
    FakeDecoder.reject.add("prefer-hardware");
    await mount();
    await act(async () => { await wait(5); });
    await feed(FakeWebSocket.instances[0]!);
    // The hardware decoder took the keyframe down with it: reconnect at once
    // for a fresh description + keyframe instead of waiting for the next IDR.
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(FakeWebSocket.instances[0]!.closed).toBe(true);
    await feed(FakeWebSocket.instances[1]!);
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference"]);
    expect(painted).toBe(1);
    expect(decoderErrors).toBe(0);
    expect(fetches).toEqual([]);
  });

  test("keeps the relaxed preference across later reconnects", async () => {
    FakeDecoder.reject.add("prefer-hardware");
    await mount();
    await act(async () => { await wait(5); });
    await feed(FakeWebSocket.instances[0]!);
    await feed(FakeWebSocket.instances[1]!);
    await act(async () => { FakeWebSocket.instances[1]!.close(); await wait(retryMs + 10); });
    await feed(FakeWebSocket.instances[2]!);
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference", "no-preference"]);
    expect(decoderErrors).toBe(0);
  });

  test("drops to MJPEG only when the no-preference retry fails too", async () => {
    FakeDecoder.reject.add("prefer-hardware");
    FakeDecoder.reject.add("no-preference");
    await mount();
    await act(async () => { await wait(5); });
    await feed(FakeWebSocket.instances[0]!);
    await feed(FakeWebSocket.instances[1]!);
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference"]);
    expect(painted).toBe(0);
    expect(decoderErrors).toBe(1);
  });

  test("a synchronous configure() rejection retries with no preference on the same connection", async () => {
    FakeDecoder.throwOn.add("prefer-hardware");
    await mount();
    await act(async () => { await wait(5); });
    await feed(FakeWebSocket.instances[0]!);
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference"]);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(painted).toBe(1);
    expect(decoderErrors).toBe(0);
  });

  test("a decoder that fails mid-stream is replaced over a fresh connection, and only a repeat offender drops to MJPEG", async () => {
    await mount();
    await act(async () => { await wait(5); });
    for (let i = 0; i < 3; i++) {
      await feed(FakeWebSocket.instances[i]!);
      expect(painted).toBe(i + 1);
      await act(async () => { FakeDecoder.instances[i]!.fail(); await wait(5); });
      expect(decoderErrors).toBe(0);
      expect(FakeWebSocket.instances.length).toBe(i + 2);
    }
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference", "no-preference"]);
    await feed(FakeWebSocket.instances[3]!);
    await act(async () => { FakeDecoder.instances[3]!.fail(); await wait(5); });
    expect(decoderErrors).toBe(1);
    expect(FakeWebSocket.instances.length).toBe(4);
  });

  test("a decoder error between connections doesn't make a later, unrelated retry immediate", async () => {
    await mount();
    await act(async () => { await wait(5); });
    // Configure (not yet decoding), then lose the connection.
    await act(async () => { FakeWebSocket.instances[0]!.message(DESCRIPTION); await wait(5); });
    await act(async () => { FakeWebSocket.instances[0]!.close(); await wait(2); });
    // The hardware decoder fails while no connection is active.
    await act(async () => { FakeDecoder.instances[0]!.fail("Unsupported configuration", "OperationError"); await wait(retryMs + 10); });
    expect(FakeWebSocket.instances.length).toBe(2);
    // An ordinary drop of the new connection waits the normal retry delay.
    await act(async () => { FakeWebSocket.instances[1]!.message([0, 0, 0, 0]); FakeWebSocket.instances[1]!.close(); await wait(retryMs / 2); });
    expect(FakeWebSocket.instances.length).toBe(2);
    await act(async () => { await wait(retryMs); });
    expect(FakeWebSocket.instances.length).toBe(3);
  });

  test("a late error from the previous connection's decoder doesn't close the next connection", async () => {
    await mount();
    await act(async () => { await wait(5); });
    // Connection A configures a hardware decoder, then drops.
    await act(async () => { FakeWebSocket.instances[0]!.message(DESCRIPTION); await wait(5); });
    FakeWebSocket.mode = "hang";
    await act(async () => { FakeWebSocket.instances[0]!.close(); await wait(retryMs + 10); });
    // Connection B is mid-handshake when A's decoder reports its error.
    expect(FakeWebSocket.instances.length).toBe(2);
    await act(async () => { FakeDecoder.instances[0]!.fail("Unsupported configuration", "OperationError"); await wait(5); });
    expect(FakeWebSocket.instances[1]!.closed).toBe(false);
    expect(fetches).toEqual([]);
    // B opens and streams; its own decoder uses the relaxed preference.
    await act(async () => {
      FakeWebSocket.instances[1]!.onopen?.();
      FakeWebSocket.instances[1]!.message(DESCRIPTION);
      FakeWebSocket.instances[1]!.message(KEYFRAME);
      await wait(5);
    });
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference"]);
    expect(painted).toBe(1);
    expect(decoderErrors).toBe(0);
  });

  test("a late error from a replaced connection's decoder that was already decoding doesn't drop the session to MJPEG", async () => {
    await mount();
    await act(async () => { await wait(5); });
    // Connection A decodes a frame on hardware, then drops.
    await feed(FakeWebSocket.instances[0]!);
    expect(painted).toBe(1);
    FakeWebSocket.mode = "hang";
    await act(async () => { FakeWebSocket.instances[0]!.close(); await wait(retryMs + 10); });
    expect(FakeWebSocket.instances.length).toBe(2);
    // A's decoder errors while B is mid-handshake.
    await act(async () => { FakeDecoder.instances[0]!.fail(); await wait(5); });
    expect(decoderErrors).toBe(0);
    expect(FakeWebSocket.instances[1]!.closed).toBe(false);
    // B opens and streams on a fresh decoder.
    await act(async () => {
      FakeWebSocket.instances[1]!.onopen?.();
      FakeWebSocket.instances[1]!.message(DESCRIPTION);
      FakeWebSocket.instances[1]!.message(KEYFRAME);
      await wait(5);
    });
    expect(FakeDecoder.instances.length).toBe(2);
    expect(painted).toBe(2);
    expect(decoderErrors).toBe(0);
  });

  test("the GET path also reconnects for the no-preference retry", async () => {
    FakeWebSocket.mode = "fail";
    FakeDecoder.reject.add("prefer-hardware");
    fetchBody = [...DESCRIPTION, ...KEYFRAME];
    await mount();
    await act(async () => { await wait(10); });
    // The decoder retry dropped the first GET, which still counts as "answered"
    // (its WS had failed). Second attempt: WS fails again, reaching the cap;
    // from the third on it's GET-only.
    await act(async () => { await wait(10); });
    expect(FakeDecoder.configured).toEqual(["prefer-hardware", "no-preference"]);
    expect(fetches.length).toBe(2);
    expect(painted).toBe(1);
    expect(decoderErrors).toBe(0);
  });
});

describe("useAvccStream acknowledgements", () => {
  const acks = () => FakeWebSocket.instances[0]!.sent.map(([tag, ...count]) => {
    expect(tag).toBe(0x01);
    return new DataView(new Uint8Array(count).buffer).getUint32(0);
  });

  test("announces itself, then counts every message handled", async () => {
    await mount();
    await act(async () => { await wait(5); });
    expect(acks()).toEqual([0]);
    await act(async () => {
      FakeWebSocket.instances[0]!.message(DESCRIPTION);
      FakeWebSocket.instances[0]!.message(KEYFRAME);
    });
    expect(acks()).toEqual([0, 1, 2]);
  });

  test("a decoder that falls behind holds acknowledgements until it catches up", async () => {
    await mount();
    await act(async () => { await wait(5); });
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => { ws.message(DESCRIPTION); ws.message(KEYFRAME); });
    const decoder = FakeDecoder.instances[0]!;
    decoder.decodeQueueSize = 4;
    await act(async () => { ws.message(KEYFRAME); });
    expect(acks().at(-1)).toBe(2);
    decoder.decodeQueueSize = 1;
    decoder.ondequeue?.();
    expect(acks().at(-1)).toBe(3);
  });
});
