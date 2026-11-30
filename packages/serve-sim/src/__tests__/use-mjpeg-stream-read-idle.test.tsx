import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useMjpegStream } from "../client/hooks/use-mjpeg-stream";

// #103: the read-idle window reconnects a silent-but-open MJPEG connection.
// Its timer belongs to one connection, so a streamUrl change or unmount must
// not leave it reconnecting to the old URL.

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dom: Window;
let root: Root | undefined;
let previous: Map<string, unknown>;
let realFetch: typeof fetch;
let requests: Array<{ url: string; signal: AbortSignal }>;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/" });
  previous = new Map();
  for (const name of GLOBALS) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  realFetch = globalThis.fetch;
  // Every connection opens, sends two bytes, then goes silent (like a stalled
  // socket); like real fetch, aborting the request errors the body.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const signal = init!.signal!;
    requests.push({ url: String(url), signal });
    return new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0xff, 0xd8]));
        signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
      },
    }), { status: 200 });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = realFetch;
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
  await dom.happyDOM.close();
});

function Probe({ url }: { url: string | null }) {
  useMjpegStream(url, undefined, 40);
  return null;
}

const countFor = (prefix: string) => requests.filter((r) => r.url.startsWith(prefix)).length;

test("a streamUrl change and an unmount stop the old connection's read-idle reconnects", async () => {
  const container = dom.document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root!.render(<Probe url="http://a.test/stream.mjpeg" />));
  // Silent connection: the 40 ms window cancels it and the retry reconnects.
  await act(async () => { await wait(40 + 500 + 80); });
  expect(countFor("http://a.test/")).toBeGreaterThanOrEqual(2);

  await act(async () => root!.render(<Probe url="http://b.test/stream.mjpeg" />));
  const aCount = countFor("http://a.test/");
  expect(requests.filter((r) => r.url.startsWith("http://a.test/")).every((r) => r.signal.aborted)).toBe(true);
  await act(async () => { await wait(40 + 500 + 80); });
  expect(countFor("http://a.test/")).toBe(aCount);
  expect(countFor("http://b.test/")).toBeGreaterThanOrEqual(2);

  await act(async () => root!.unmount());
  root = undefined;
  const total = requests.length;
  expect(requests.every((r) => r.signal.aborted)).toBe(true);
  await wait(40 + 500 + 80);
  expect(requests.length).toBe(total);
});
