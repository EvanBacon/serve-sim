import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { VIEWPORT_META, installBrowserGestureGuard, touchMovesPage } from "../client/utils/browser-gesture-guard";

const GLOBALS = ["window", "document", "Element", "getComputedStyle"] as const;
let dom: Window;
let previous: Map<string, unknown>;
let coarse: boolean;
let uninstall: () => void;

beforeEach(() => {
  dom = new Window();
  previous = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    getComputedStyle: dom.getComputedStyle.bind(dom),
  });
  coarse = true;
  dom.matchMedia = (() => ({ matches: coarse })) as never;
  dom.document.body.innerHTML =
    `<div id="page"></div><div id="list" style="overflow-y:auto"><p id="row"></p></div><input id="field">`;
  const list = dom.document.getElementById("list")!;
  Object.defineProperty(list, "scrollHeight", { value: 500 });
  Object.defineProperty(list, "clientHeight", { value: 100 });
  uninstall = installBrowserGestureGuard();
});

afterEach(async () => {
  uninstall();
  await dom.happyDOM.abort();
  for (const [name, value] of previous) (globalThis as Record<string, unknown>)[name] = value;
});

const el = (id: string) => dom.document.getElementById(id) as unknown as Element;
const prevented = (type: string, id = "page", init: object = {}) => {
  const event = Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), init);
  dom.document.getElementById(id)!.dispatchEvent(event);
  return event.defaultPrevented;
};

describe("browser gesture guard", () => {
  test("blocks page panning and any pinch, but lets lists and fields scroll", () => {
    expect(touchMovesPage(el("page"), 1)).toBe(true);
    expect(touchMovesPage(el("row"), 1)).toBe(false);
    expect(touchMovesPage(el("row"), 2)).toBe(true);
    expect(touchMovesPage(el("field"), 1)).toBe(false);
  });

  test("prevents Safari pinch, page drags and long-press menus on touch screens", () => {
    expect(prevented("gesturestart")).toBe(true);
    expect(prevented("touchmove", "page", { touches: [{}] })).toBe(true);
    expect(prevented("touchmove", "row", { touches: [{}] })).toBe(false);
    expect(prevented("contextmenu")).toBe(true);
    expect(prevented("contextmenu", "field")).toBe(false);
  });

  test("leaves desktop pointers alone", () => {
    coarse = false;
    expect(prevented("gesturestart")).toBe(false);
    expect(prevented("contextmenu")).toBe(false);
  });

  test("the page is built with the locked viewport and touch CSS", () => {
    expect(VIEWPORT_META).toContain("user-scalable=no");
    expect(readFileSync(join(import.meta.dir, "../../build.ts"), "utf8")).toContain('content="${VIEWPORT_META}"');
    const css = readFileSync(join(import.meta.dir, "../client/global.css"), "utf8");
    const touch = css.slice(css.indexOf("@media (pointer: coarse)"));
    for (const rule of ["overscroll-behavior: none", "touch-action: pan-x pan-y", "-webkit-touch-callout: none", "user-select: none"]) {
      expect(touch).toContain(rule);
    }
  });
});
