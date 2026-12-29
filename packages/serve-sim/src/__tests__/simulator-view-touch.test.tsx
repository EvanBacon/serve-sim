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

const at = (x: number, y: number, identifier = 0) => ({ clientX: x, clientY: y, identifier });
async function fire(type: string, touches: object[], changedTouches: object[] = touches) {
  const event = Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), { touches, changedTouches });
  await act(async () => { layer.dispatchEvent(event as unknown as Event); });
  return event;
}
/** `[type, ids down]` for each frame sent. */
const frames = () => sent.map(({ type, touches }) =>
  [type, touches ? (touches as Array<{ id: number }>).map(({ id }) => id) : "single"]);
const visibleDots = async () => {
  await new Promise((resolve) => setTimeout(resolve, 40));
  return [...layer.parentElement!.querySelectorAll('[data-testid="touch-indicator"]')]
    .filter((el) => (el as HTMLElement).style.display === "block").length;
};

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

  test("the browser never gets to start its own gesture", async () => {
    expect((await fire("touchstart", [at(50, 50)])).defaultPrevented).toBe(true);
    expect((await fire("touchmove", [at(60, 50)])).defaultPrevented).toBe(true);
  });

  test("a pinch whose fingers land one after the other is one gesture, with a dot per finger", async () => {
    await fire("touchstart", [at(40, 50, 1)]);
    expect(await visibleDots()).toBe(1);
    await fire("touchstart", [at(40, 50, 1), at(60, 50, 2)], [at(60, 50, 2)]);
    await fire("touchmove", [at(20, 50, 1), at(80, 50, 2)]);
    expect(await visibleDots()).toBe(2);
    await fire("touchend", [], [at(20, 50, 1), at(80, 50, 2)]);
    expect(await visibleDots()).toBe(0);
    expect(frames()).toEqual([["begin", "single"], ["move", [1, 2]], ["move", [1, 2]], ["end", []]]);
    expect(sent[2]).toMatchObject({ x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5 });
  });

  test("a canceled pinch lifts both fingers", async () => {
    await fire("touchstart", [at(20, 50, 1)]);
    await fire("touchstart", [at(20, 50, 1), at(80, 50, 2)], [at(80, 50, 2)]);
    await fire("touchcancel", []);
    expect(frames().at(-1)).toEqual(["end", []]);
  });

  test("the finger left over from a pinch keeps dragging, as on a device", async () => {
    await fire("touchstart", [at(20, 50, 1)]);
    await fire("touchstart", [at(20, 50, 1), at(80, 50, 2)], [at(80, 50, 2)]);
    await fire("touchend", [at(20, 50, 1)], [at(80, 50, 2)]);
    await fire("touchmove", [at(30, 50, 1)]);
    await fire("touchend", [], [at(30, 50, 1)]);
    expect(frames().slice(2)).toEqual([["end", [1]], ["end", [1]], ["end", []]]);
  });

  test("a second finger does not leave a home-indicator swipe down", async () => {
    await fire("touchstart", [at(50, 99, 1)]);
    await fire("touchstart", [at(50, 99, 1), at(80, 50, 2)], [at(80, 50, 2)]);
    await fire("touchend", [], [at(50, 99, 1), at(80, 50, 2)]);
    expect(sent[0]).toMatchObject({ type: "begin", edge: 3 });
    expect(frames().slice(1)).toEqual([["move", [1, 2]], ["end", []]]);
  });
});
