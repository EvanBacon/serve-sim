import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  SimulatorSettingsTool,
  TEXT_SIZE_CATEGORIES,
  isIosRuntime,
  liveOnlyEventsPath,
} from "../client/components/simulator-settings-tool";
import { CONTENT_SIZE_CATEGORIES } from "../ui-settings";
import type { HostEventStream } from "../client/utils/exec";

describe("text size slider", () => {
  test("covers every size the CLI accepts, accessibility sizes included", () => {
    expect([...TEXT_SIZE_CATEGORIES]).toEqual([...CONTENT_SIZE_CATEGORIES]);
    expect(TEXT_SIZE_CATEGORIES).toHaveLength(12);
  });
});

// The in-sim settings helper is an iOS-simulator Mach-O; spawning it inside a
// watchOS / tvOS / visionOS runtime aborts in dyld. The panel gates on the
// device runtime so non-iOS devices never trigger that spawn.
describe("isIosRuntime", () => {
  test("iOS runtimes are supported", () => {
    expect(isIosRuntime("iOS-26-5")).toBe(true);
    expect(isIosRuntime("iOS-18-0")).toBe(true);
  });

  test("non-iOS runtimes are unsupported", () => {
    expect(isIosRuntime("watchOS-11-2")).toBe(false);
    expect(isIosRuntime("tvOS-18-0")).toBe(false);
    expect(isIosRuntime("xrOS-2-0")).toBe(false);
    expect(isIosRuntime("visionOS-2-0")).toBe(false);
  });

  test("unknown/null runtime falls back to supported so the panel still renders", () => {
    expect(isIosRuntime(null)).toBe(true);
    expect(isIosRuntime("")).toBe(true);
  });
});

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;

describe("SimulatorSettingsTool hardware keyboard switch", () => {
  let dom: Window;
  let root: Root | undefined;
  let previous: Map<string, unknown>;
  let host: HTMLElement;
  let requests: Array<Record<string, unknown>>;
  let status: Record<string, string>;
  let stream: HostEventStream & { path: string; closed: boolean };
  let holdStatus: Promise<void> | null;

  beforeEach(() => {
    dom = new Window({ url: "http://localhost/" });
    previous = new Map();
    for (const name of GLOBALS) {
      previous.set(name, (globalThis as Record<string, unknown>)[name]);
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
    }
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.appendChild(host as never);
    requests = [];
    status = { appearance: "light", "hardware-keyboard": "off" };
    holdStatus = null;
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = undefined;
    await dom.happyDOM.abort();
    for (const name of GLOBALS) {
      const prior = previous.get(name);
      if (prior === undefined) delete (globalThis as Record<string, unknown>)[name];
      else (globalThis as Record<string, unknown>)[name] = prior;
    }
  });

  const uiRequest = async (payload: Record<string, unknown>) => {
    requests.push(payload);
    if (payload.option !== undefined) return null;
    const snapshot = { ...status };
    if (holdStatus) await holdStatus;
    return snapshot;
  };

  const openEventStream = (path: string) => {
    stream = { path, closed: false, onmessage: null, onerror: null, close() { stream.closed = true; } };
    return stream;
  };

  async function render() {
    await act(async () => {
      root ??= createRoot(host);
      root.render(
        <SimulatorSettingsTool
          udid="UDID-1"
          runtime="iOS-27-2"
          eventsEndpoint="/events?device=UDID-1"
          uiRequest={uiRequest as never}
          openEventStream={openEventStream}
        />,
      );
    });
  }

  const keyboardSwitch = () =>
    host.querySelector('[role="switch"][aria-label="Hardware Keyboard"]') as HTMLButtonElement | null;

  const emit = async (data: unknown) => {
    await act(async () => { stream.onmessage?.({ data: JSON.stringify(data) }); });
  };

  test("reflects the connected state from the status read", async () => {
    status["hardware-keyboard"] = "on";
    await render();
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(keyboardSwitch()?.disabled).toBe(false);
  });

  test("shows an accessibility text size on the slider instead of pinning it to a standard one", async () => {
    status["text-size"] = "accessibility-large";
    await render();
    const slider = host.querySelector('input[aria-label="Text Size"]') as HTMLInputElement;
    expect(slider.max).toBe("11");
    expect(slider.value).toBe("8");
  });

  test("toggling sends the explicit value for the current device", async () => {
    await render();
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => { keyboardSwitch()!.click(); });
    expect(requests.at(-1)).toEqual({ device: "UDID-1", option: "hardware-keyboard", value: "on" });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => { keyboardSwitch()!.click(); });
    expect(requests.at(-1)).toEqual({ device: "UDID-1", option: "hardware-keyboard", value: "off" });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("false");
  });

  test("follows live ⌘⇧K connect/disconnect events for this device only", async () => {
    await render();
    expect(stream.path).toBe("/events?device=UDID-1&limit=1");
    await emit({ event: { kind: "hardware-keyboard", action: "connect", device: "UDID-1" } });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
    await emit({ event: { kind: "hardware-keyboard", action: "disconnect", device: "OTHER" } });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
    await emit({ event: { kind: "hardware-keyboard", action: "disconnect", device: "UDID-1" } });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("false");
  });

  test("ignores replayed history, which can predate this boot", async () => {
    await render();
    await emit({ events: [{ kind: "hardware-keyboard", action: "connect", device: "UDID-1" }] });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("false");
  });

  test("hides the row when the server doesn't report the hardware keyboard", async () => {
    delete status["hardware-keyboard"];
    await render();
    expect(keyboardSwitch()).toBeNull();
  });

  test("never shows the row while loading, so a server without it doesn't flicker", async () => {
    delete status["hardware-keyboard"];
    let release!: () => void;
    holdStatus = new Promise((resolve) => { release = resolve; });
    await render();
    expect(keyboardSwitch()).toBeNull();
    await act(async () => { release(); });
    expect(host.textContent).not.toContain("Hardware Keyboard");
    expect(keyboardSwitch()).toBeNull();
  });

  test("a live event during the status read wins over the older reply", async () => {
    let release!: () => void;
    holdStatus = new Promise((resolve) => { release = resolve; });
    await render();
    expect(keyboardSwitch()).toBeNull();
    await emit({ event: { kind: "hardware-keyboard", action: "connect", device: "UDID-1" } });
    await act(async () => { release(); });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  test("a live event during a status read that omits the key still shows the row", async () => {
    // The status read began before a session existed; one opened meanwhile.
    delete status["hardware-keyboard"];
    let release!: () => void;
    holdStatus = new Promise((resolve) => { release = resolve; });
    await render();
    await emit({ event: { kind: "hardware-keyboard", action: "connect", device: "UDID-1" } });
    await act(async () => { release(); });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  test("re-reads the status after the first snapshot, missing nothing before the subscription", async () => {
    await render();
    const reads = () => requests.filter((r) => r.option === undefined).length;
    expect(reads()).toBe(1);
    // Another viewer connected it between the status read and the subscribe;
    // the snapshot's history is still ignored, the re-read picks it up.
    status["hardware-keyboard"] = "on";
    await emit({ events: [{ kind: "hardware-keyboard", action: "disconnect", device: "UDID-1" }] });
    expect(reads()).toBe(2);
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  test("re-reads the status after the stream reconnects", async () => {
    await render();
    const reads = () => requests.filter((r) => r.option === undefined).length;
    await emit({ events: [] });
    expect(reads()).toBe(2);
    status["hardware-keyboard"] = "on";
    await emit({ events: [] });
    expect(reads()).toBe(3);
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  test("an older status reply landing after a newer one is dropped", async () => {
    let release!: () => void;
    holdStatus = new Promise((resolve) => { release = resolve; });
    await render();
    holdStatus = null;
    status["hardware-keyboard"] = "on";
    await emit({ events: [] });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
    await act(async () => { release(); });
    expect(keyboardSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  test("asks the stream for live events only", () => {
    expect(liveOnlyEventsPath("/events?device=UDID-1")).toBe("/events?device=UDID-1&limit=1");
    expect(liveOnlyEventsPath("/events")).toBe("/events?limit=1");
  });

  test("closes the event stream on unmount", async () => {
    await render();
    await act(async () => { root?.unmount(); });
    root = undefined;
    expect(stream.closed).toBe(true);
  });
});
