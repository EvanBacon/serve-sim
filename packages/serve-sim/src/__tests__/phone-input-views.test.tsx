import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DuoThreeDView } from "../client/components/duo-three-d-view";
import { ImmersiveControls } from "../client/components/immersive-controls";
import { PhoneKeyboardButton, PhoneKeyboardField, usePhoneKeyboard } from "../client/components/phone-keyboard";
import type { MultiTouch, SingleTouch } from "../client/utils/touch-contacts";
import { FIELD_PADDING } from "../client/utils/phone-keyboard";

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
  const keysDown: number[] = [];
  const input = {
    sendKey: (type: string, usage: number) => { if (type === "down") keysDown.push(usage); },
    paste: async () => false,
  };
  function Harness() {
    const keyboard = usePhoneKeyboard(input);
    return <><PhoneKeyboardButton keyboard={keyboard} /><PhoneKeyboardField keyboard={keyboard} /></>;
  }
  beforeEach(async () => {
    keysDown.length = 0;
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
    expect(keysDown).toEqual([0xe1, 0x04]);
  });

  test("the caret cannot be moved into the padding", async () => {
    await act(async () => { button().click(); });
    const end = FIELD_PADDING.length;
    expect(field().selectionStart).toBe(end);
    field().setSelectionRange(3, 3);
    document.dispatchEvent(new dom.Event("selectionchange") as never);
    expect([field().selectionStart, field().selectionEnd]).toEqual([end, end]);
    field().value += "hi";
    field().setSelectionRange(0, end + 2);
    document.dispatchEvent(new dom.Event("selectionchange") as never);
    expect([field().selectionStart, field().selectionEnd]).toEqual([end, end + 2]);
  });

  test("a failed paste clears the field", async () => {
    await act(async () => { button().click(); });
    await act(async () => {
      field().value += "é";
      field().dispatchEvent(new dom.InputEvent("input", { bubbles: true }) as never);
      await Bun.sleep(5);
    });
    expect(field().value).toBe(FIELD_PADDING);
    expect(keysDown).toEqual([]);
  });

  test("its state is announced once, by the label", async () => {
    await act(async () => { button().click(); });
    expect(button().getAttribute("aria-label")).toBe("Hide keyboard");
    expect(button().hasAttribute("aria-pressed")).toBe(false);
  });

  test("Android's Back, which hides the keyboard but keeps the focus, closes it here too", async () => {
    const viewport = Object.assign(new dom.EventTarget(), { width: 400, height: 800 });
    Object.defineProperty(dom, "visualViewport", { value: viewport, configurable: true });
    const resize = (width: number, height: number) => act(async () => {
      Object.assign(viewport, { width, height });
      viewport.dispatchEvent(new dom.Event("resize"));
    });
    await act(async () => { button().click(); });
    const label = () => button().getAttribute("aria-label");
    await resize(400, 450);
    // A browser toolbar sliding away, then turning the phone, are not the keyboard closing.
    await resize(400, 506);
    await resize(800, 180);
    await resize(400, 450);
    expect(label()).toBe("Hide keyboard");
    await resize(400, 800);
    expect(label()).toBe("Show keyboard");
    expect(document.activeElement === field()).toBe(false);
  });

  test("fullscreen has it too, lifted above the keyboard", async () => {
    function Fullscreen() {
      const keyboard = usePhoneKeyboard(input);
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
