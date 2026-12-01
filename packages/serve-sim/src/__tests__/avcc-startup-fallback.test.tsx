import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { Window } from "happy-dom";
import { join } from "path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AVCC_FRAME_TIMEOUT_MS, type AvccFallbackEvent } from "../client/avcc-fallback";
import { useAvccStartupFallback } from "../client/hooks/use-avcc-startup-fallback";

// The startup window that drops a viewer from H.264 to MJPEG when no frame
// lands. It must only run on a loopback page: through a tunnel the first
// frames can arrive late and MJPEG is the worse path there.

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

const windowMs = AVCC_FRAME_TIMEOUT_MS / SCALE;

describe("useAvccStartupFallback", () => {
  test("a loopback page times out to MJPEG when AVCC paints nothing", async () => {
    await render(true, "localhost");
    await act(async () => { await wait(windowMs + 20); });
    expect(events).toEqual(["timeout"]);
  });

  test("a tunneled page never arms the startup timeout", async () => {
    await render(true, "calm-dog.trycloudflare.com");
    await act(async () => { await wait(windowMs * 2 + 20); });
    expect(events).toEqual([]);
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
