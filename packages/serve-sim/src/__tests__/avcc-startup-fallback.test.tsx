import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { Window } from "happy-dom";
import { join } from "path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  AVCC_FRAME_TIMEOUT_MS,
  AVCC_REMOTE_FRAME_TIMEOUT_MS,
  avccFallbackReducer,
  TUNNEL_GET_HOLD_MS,
  initialAvccFallback,
  type AvccFallbackEvent,
} from "../client/avcc-fallback";
import { avccStartupWindowMs, useAvccStartupFallback } from "../client/hooks/use-avcc-startup-fallback";
import {
  AVCC_WS_HANDSHAKE_TIMEOUT_MS,
  AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS,
} from "../client/simulator/use-avcc-stream";
import { STREAM_READ_IDLE_MS } from "../client/utils/stream-retry";

// The startup window that drops a viewer from H.264 to MJPEG when no frame
// lands. Short on a loopback page; through a tunnel the first frames can
// arrive late and MJPEG is the worse path, so there it is only a long safety
// net for a helper that never paints anything.

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SCALE = 50;

let dom: Window;
let root: Root | undefined;
let previous: Map<string, unknown>;
let realSetTimeout: typeof setTimeout;
let events: AvccFallbackEvent[];

beforeEach(() => {
  dom = new Window({ url: "http://localhost/" });
  previous = new Map();
  for (const name of GLOBALS) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  events = [];
  realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms && ms >= 1000 ? ms / SCALE : ms)) as typeof setTimeout;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.setTimeout = realSetTimeout;
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
  await dom.happyDOM.close();
});

const dispatch = (event: AvccFallbackEvent) => { events.push(event); };

function Probe({ active, pageHostname }: { active: boolean; pageHostname: string }) {
  useAvccStartupFallback({ active, streamUrl: "/helper/UDID", pageHostname, dispatch });
  return null;
}

async function render(active: boolean, pageHostname: string) {
  root ??= createRoot(dom.document.createElement("div") as unknown as HTMLElement);
  await act(async () => root!.render(<Probe active={active} pageHostname={pageHostname} />));
}

const windowMs = avccStartupWindowMs("localhost") / SCALE;
const remoteWindowMs = AVCC_REMOTE_FRAME_TIMEOUT_MS / SCALE;

describe("avccStartupWindowMs", () => {
  test("a hung loopback handshake doesn't eat into the GET's startup window", () => {
    expect(avccStartupWindowMs("127.0.0.1")).toBe(AVCC_WS_HANDSHAKE_TIMEOUT_MS + AVCC_FRAME_TIMEOUT_MS);
  });

  test("a remote page gets a much longer safety net", () => {
    expect(avccStartupWindowMs("calm-dog.trycloudflare.com")).toBe(AVCC_REMOTE_FRAME_TIMEOUT_MS);
  });

  test("the remote safety net outlasts the slowest healthy tunnel start", () => {
    // Remote handshake timeout, a WebSocket that opens and stays silent for
    // the read-idle window, then the GET held by the tunnel — plus margin.
    const slowestHealthyStart = AVCC_WS_REMOTE_HANDSHAKE_TIMEOUT_MS + STREAM_READ_IDLE_MS + TUNNEL_GET_HOLD_MS;
    expect(AVCC_REMOTE_FRAME_TIMEOUT_MS).toBeGreaterThanOrEqual(slowestHealthyStart + 5_000);
  });
});

describe("useAvccStartupFallback", () => {
  test("a loopback page times out to MJPEG when AVCC paints nothing", async () => {
    await render(true, "localhost");
    await act(async () => { await wait(windowMs + 20); });
    expect(events).toEqual(["timeout"]);
  });

  test("a tunneled page isn't dropped at the loopback window, only at the remote safety net", async () => {
    await render(true, "calm-dog.trycloudflare.com");
    await act(async () => { await wait(windowMs * 2 + 20); });
    expect(events).toEqual([]);
    await act(async () => { await wait(remoteWindowMs - windowMs * 2 + 20); });
    expect(events).toEqual(["timeout"]);
  });

  test("the safety net never drops a tunneled stream that is painting", async () => {
    await render(true, "calm-dog.trycloudflare.com");
    // A frame lands well before the remote deadline.
    await act(async () => { await wait(windowMs); });
    events.push("frame");
    await act(async () => { await wait(remoteWindowMs - windowMs + 20); });
    // The hook still fires its timeout, and the reducer ignores it.
    expect(events).toEqual(["frame", "timeout"]);
    expect(events.reduce(avccFallbackReducer, initialAvccFallback).fellBack).toBe(false);
  });

  test("an inactive AVCC path does not arm it", async () => {
    await render(false, "127.0.0.1");
    await act(async () => { await wait(windowMs + 20); });
    expect(events).toEqual([]);
  });

  test("client.tsx passes the page hostname to the hook", () => {
    const source = readFileSync(join(import.meta.dir, "..", "client", "client.tsx"), "utf-8");
    expect(source).toMatch(/useAvccStartupFallback\(\{[^}]*pageHostname: window\.location\.hostname/);
    // The timeout must not be dispatched anywhere else (that would bypass the rule).
    expect(source).not.toContain('dispatchAvccFallback("timeout")');
  });
});
