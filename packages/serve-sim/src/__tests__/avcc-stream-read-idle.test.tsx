import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAvccStream } from "../client/simulator/use-avcc-stream";
import { STREAM_READ_IDLE_MS } from "../client/utils/stream-retry";

// #103 on the H.264 path: a `/stream.avcc` connection that stays open but
// stops delivering bytes is cancelled after STREAM_READ_IDLE_MS and the hook's
// retry opens a fresh one; a connection that keeps delivering is left alone.

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dom: Window;
let root: Root | undefined;
let previous: Map<string, unknown>;
let realFetch: typeof fetch;
let realSetTimeout: typeof setTimeout;
let requests: Array<{ signal: AbortSignal; cancelled: boolean }>;
let body: (signal: AbortSignal, entry: { cancelled: boolean }) => ReadableStream<Uint8Array>;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/" });
  previous = new Map();
  for (const name of [...GLOBALS, "VideoDecoder", "WebSocket"]) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
  }
  for (const name of GLOBALS) {
    (globalThis as Record<string, unknown>)[name] = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
  }
  // Only presence is checked before fetching; no chunk here decodes.
  (globalThis as Record<string, unknown>).VideoDecoder = class {};
  // These cover the GET fallback: the WebSocket upgrade fails before opening
  // (an older helper), so every attempt reads the fetch body.
  (globalThis as Record<string, unknown>).WebSocket = class {
    binaryType = "";
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() { queueMicrotask(() => this.onerror?.()); }
    close() {}
  };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const entry = { signal: init!.signal!, cancelled: false };
    requests.push(entry);
    return new Response(body(entry.signal, entry), { status: 200 });
  }) as unknown as typeof fetch;
  // Compress the 5 s read-idle window (and the hook's 1 s retry) 50× so the
  // test runs in real time without fake timers.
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

function Probe() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useAvccStream({ url: "http://h.test", enabled: true, canvasRef });
  return null;
}

async function mount() {
  root = createRoot(dom.document.createElement("div") as unknown as HTMLElement);
  await act(async () => root!.render(<Probe />));
}

/** Unknown envelope bytes: the demuxer buffers them, no decoder is touched. */
const junk = () => new Uint8Array([0, 0, 0, 0]);
const idleMs = STREAM_READ_IDLE_MS / 50;
const retryMs = 1000 / 50;

test("a silent-but-open /stream.avcc connection is cancelled and reconnected", async () => {
  body = (signal, entry) => new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(junk());
      signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
    },
    cancel() { entry.cancelled = true; },
  });
  await mount();
  await act(async () => { await wait(idleMs + retryMs + 40); });
  expect(requests.length).toBeGreaterThanOrEqual(2);
  expect(requests[0]!.cancelled).toBe(true);

  await act(async () => root!.unmount());
  root = undefined;
  const total = requests.length;
  await wait(idleMs + retryMs + 40);
  expect(requests.length).toBe(total);
});

test("a /stream.avcc connection that keeps delivering bytes is not reconnected", async () => {
  // Like native capture's ~200 ms idle re-emit: a chunk at a fifth of the window.
  body = (signal, entry) => new ReadableStream<Uint8Array>({
    async pull(c) {
      await new Promise((r) => realSetTimeout(r, idleMs / 5));
      if (!signal.aborted) c.enqueue(junk());
    },
    cancel() { entry.cancelled = true; },
  });
  await mount();
  await act(async () => { await wait(idleMs * 4); });
  expect(requests.length).toBe(1);
  expect(requests[0]!.cancelled).toBe(false);
});
