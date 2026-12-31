import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DuoThreeDView } from "../client/components/duo-three-d-view";
import { ImmersiveControls } from "../client/components/immersive-controls";
import { PhoneKeyboardButton, PhoneKeyboardField, usePhoneKeyboard } from "../client/components/phone-keyboard";
import type { MultiTouch, SingleTouch } from "../client/utils/touch-contacts";
import type { TextEdit } from "../client/utils/phone-keyboard";

const GLOBALS = ["window", "document", "navigator", "location", "HTMLElement", "Element", "Node"] as const;
const originalFetch = globalThis.fetch;
let dom: Window;
let root: Root;
let previous: Map<string, unknown>;
let container: HTMLElement;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/" });
  previous = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  dom.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as never;
  dom.Element.prototype.setPointerCapture = () => {};
  container = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(container as never);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  await dom.happyDOM.abort();
  globalThis.fetch = originalFetch;
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
});

const render = (node: ReactNode) => act(async () => { root.render(node); });

test("a two-finger drag on the 3D Duo, one pointer event per finger, moves both fingers together", async () => {
  const sent: Array<SingleTouch | MultiTouch> = [];
  const push = (touch: SingleTouch | MultiTouch) => { sent.push(touch); };
  const noop = () => {};
  await render(<DuoThreeDView
    url="http://localhost/stream.3d.mjpeg"
    projection={{ width: 100, height: 100, panel: "cover", hingeDegrees: 0, pieces: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0, 1, 1]]] }}
    screenConfig={{ width: 100, height: 100, orientation: "portrait" }}
    onTouch={push} onMultiTouch={push} onHardwarePress={noop} onStreamingChange={noop}
  />);
  const view = container.querySelector('[aria-label="Interactive 3D iPhone Duo"]')!;
  const fire = (type: string, pointerId: number, clientX: number, clientY: number) => act(async () => {
    view.dispatchEvent(new dom.PointerEvent(type, { pointerId, clientX, clientY, button: 0, bubbles: true, cancelable: true }) as never);
  });
  await fire("pointerdown", 1, 40, 50);
  await fire("pointerdown", 2, 60, 50);
  sent.length = 0;
  for (const y of [40, 30]) {
    await fire("pointermove", 1, 40, y);
    await fire("pointermove", 2, 60, y);
  }
  expect(sent.map((touch) => (touch as MultiTouch).touches?.map(({ y }) => y))).toEqual([[0.4, 0.4], [0.3, 0.3]]);
  // The server needs the event time to replay a drag a tunnel delivered in one burst.
  expect(sent.every(({ t }) => typeof t === "number")).toBe(true);
});

describe("phone keyboard button", () => {
  const edits: TextEdit[] = [];
  const onEdit = (edit: TextEdit) => { edits.push(edit); };
  function Harness() {
    const keyboard = usePhoneKeyboard(onEdit);
    return <><PhoneKeyboardButton keyboard={keyboard} /><PhoneKeyboardField keyboard={keyboard} /></>;
  }
  beforeEach(async () => {
    edits.length = 0;
    await render(<Harness />);
  });
  const button = () => container.querySelector("button")!;
  const field = () => container.querySelector("textarea")!;

  test("focuses the field within the tap, as iOS requires, and a second tap closes the keyboard", async () => {
    await act(async () => {
      button().click();
      expect(document.activeElement === field()).toBe(true);
    });
    expect(button().getAttribute("aria-label")).toBe("Hide keyboard");
    await act(async () => { button().click(); });
    expect(document.activeElement === field()).toBe(false);
    expect(button().getAttribute("aria-label")).toBe("Show keyboard");
  });

  test("the field cannot make iOS zoom or scroll the page", () => {
    expect(parseFloat(field().style.fontSize)).toBeGreaterThanOrEqual(16);
    expect(field().style.position).toBe("fixed");
    expect(parseFloat(field().style.top)).toBe(0);
  });

  test("typing in it reports edits", async () => {
    await act(async () => { button().click(); });
    await act(async () => {
      field().value += "A";
      field().dispatchEvent(new dom.InputEvent("input", { bubbles: true }) as never);
    });
    expect(edits).toEqual([{ deletes: 0, insert: "A" }]);
  });

  test("fullscreen has it too, lifted above the keyboard", async () => {
    function Fullscreen() {
      const keyboard = usePhoneKeyboard(onEdit);
      return <>
        <ImmersiveControls placement="below" keyboard={{ ...keyboard, height: keyboard.open ? 400 : null }} onExit={() => {}} />
        <PhoneKeyboardField keyboard={keyboard} />
      </>;
    }
    await render(<Fullscreen />);
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Show keyboard"]')!;
    await act(async () => { toggle.click(); });
    expect(document.activeElement === field()).toBe(true);
    expect(toggle.parentElement!.style.top).toBe("356px");
    await render(<ImmersiveControls placement="below" onExit={() => {}} />);
    expect([...container.querySelectorAll("button")].map((el) => el.getAttribute("aria-label"))).toEqual(["Exit fullscreen"]);
  });
});
