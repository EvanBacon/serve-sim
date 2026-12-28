import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SimulatorView } from "../client/simulator/SimulatorView";

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "requestAnimationFrame", "cancelAnimationFrame"] as const;
let dom: Window;
let root: Root;
let layer: HTMLElement;
let previous: Map<string, unknown>;
let sent: Array<Record<string, unknown>>;

beforeEach(async () => {
  dom = new Window({ url: "http://localhost/" });
  previous = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
  for (const name of GLOBALS) {
    const value = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
    (globalThis as Record<string, unknown>)[name] = name.includes("AnimationFrame") ? (value as () => void).bind(dom) : value;
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  dom.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as never;
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  root = createRoot(container as unknown as HTMLElement);
  sent = [];
  await act(async () => {
    root.render(
      <SimulatorView
        url="http://localhost"
        codec="mjpeg"
        hideControls
        onStreamTouch={({ t: _t, ...touch }) => { sent.push(touch); }}
        onStreamMultiTouch={({ t: _t, ...touch }) => { sent.push(touch); }}
      />,
    );
  });
  layer = container.querySelector('[data-testid="touch-indicator"]')!.previousElementSibling as unknown as HTMLElement;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  await dom.happyDOM.abort();
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
});

const at = (x: number, y: number) => ({ clientX: x, clientY: y });
async function fire(type: string, touches: object[], changedTouches: object[] = touches) {
  const event = Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), { touches, changedTouches });
  await act(async () => { layer.dispatchEvent(event as unknown as Event); });
}

describe("SimulatorView touches", () => {
  test("a touch the browser cancels is lifted where it was", async () => {
    await fire("touchstart", [at(50, 50)]);
    await fire("touchmove", [at(60, 50)]);
    await fire("touchcancel", []);
    expect(sent).toEqual([
      { type: "begin", x: 0.5, y: 0.5 },
      { type: "move", x: 0.6, y: 0.5 },
      { type: "end", x: 0.6, y: 0.5 },
    ]);
  });

  test("a canceled pinch lifts both fingers", async () => {
    await fire("touchstart", [at(20, 50)]);
    await fire("touchstart", [at(20, 50), at(80, 50)]);
    await fire("touchcancel", []);
    expect(sent.map(({ type, x1 }) => [type, x1 !== undefined])).toEqual([
      ["begin", false], ["end", false], ["begin", true], ["end", true],
    ]);
  });

  test("the finger left over from a pinch does not start a phantom drag", async () => {
    await fire("touchstart", [at(20, 50)]);
    await fire("touchstart", [at(20, 50), at(80, 50)]);
    await fire("touchend", [at(20, 50)], [at(80, 50)]);
    const count = sent.length;
    await fire("touchmove", [at(30, 50)]);
    await fire("touchend", [], [at(30, 50)]);
    expect(sent).toHaveLength(count);
  });

  test("a second finger ends a home-indicator swipe instead of leaving it down", async () => {
    await fire("touchstart", [at(50, 99)]);
    await fire("touchstart", [at(50, 99), at(80, 50)]);
    expect(sent.map(({ type, edge }) => [type, edge])).toEqual([["begin", 3], ["end", 3], ["begin", undefined]]);
  });
});
