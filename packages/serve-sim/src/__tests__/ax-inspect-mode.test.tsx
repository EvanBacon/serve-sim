import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { DuoProjection } from "../duo-renderer";
import type { AxElement, AxSnapshot } from "../ax-shared";
import { AxDomOverlay } from "../client/components/ax-dom-overlay";
import { AxToolbarButton } from "../client/components/ax-toolbar-button";
import { AxTreeTool } from "../client/components/ax-tree-tool";
import {
  AxSelectionContext,
  AxSnapshotContext,
} from "../client/hooks/use-ax-snapshot";
import { SimulatorToolbar } from "../client/simulator/SimulatorToolbar";
import { AX_INSPECT_HINT, axElementKey, revealScrollTop } from "../client/utils/ax";

// Issue #79: AX highlights are an inspect mode (see the Duo expected-behavior
// checklist: "Inspection clicks do not become guest screen taps"). Clicking a
// highlight selects it instead of tapping the simulator, so the UI must make
// that obvious and show the selection.

const general: AxElement = {
  id: "com.apple.settings.general",
  path: "0.1.2",
  label: "General",
  value: "",
  role: "button",
  type: "Button",
  enabled: true,
  frame: { x: 16, y: 380, width: 370, height: 52 },
};
const camera: AxElement = {
  ...general,
  id: "com.apple.settings.camera",
  path: "0.1.6",
  label: "Camera",
  frame: { x: 16, y: 588, width: 370, height: 52 },
};
const snapshot: AxSnapshot = {
  screen: { width: 402, height: 874 },
  elements: [general, camera],
};

function ax(
  children: React.ReactNode,
  selectedKey: string | null = null,
  value: { snapshot: AxSnapshot | null; status: string } = { snapshot, status: "2 AX elements" },
) {
  return (
    <AxSnapshotContext value={value}>
      <AxSelectionContext
        value={{
          highlightedKey: null,
          selectedKey,
          setHighlightedKey: () => {},
          setSelectedKey: () => {},
        }}
      >
        {children}
      </AxSelectionContext>
    </AxSnapshotContext>
  );
}

function withAx(...args: Parameters<typeof ax>) {
  return renderToStaticMarkup(ax(...args));
}

function toolbar(overlay: React.ReactNode) {
  return (
    <SimulatorToolbar exec={async () => ({ stdout: "", stderr: "", exitCode: 0 })} deviceUdid="booted" streaming>
      {overlay}
    </SimulatorToolbar>
  );
}

function tooltipText(html: string) {
  return html.match(/role="tooltip"[^>]*>([^<]*)<\/span>/)?.[1];
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

describe("AX overlay inspect mode", () => {
  test("flat highlights use an inspect cursor and an inspect-only hint", () => {
    const html = withAx(<AxDomOverlay />);
    const tag = html.match(/<button[^>]*data-ax-label="General"[^>]*>/)?.[0] ?? "";
    expect(tag).toContain("cursor-crosshair");
    expect(tag).not.toContain("cursor-pointer");
    expect(tag).toContain(escapeHtml(AX_INSPECT_HINT));
  });

  test("Duo (projected) highlights use the same inspect cursor and hint", () => {
    const projection = {
      width: 1000, height: 900, panel: "inner", hingeDegrees: 180,
      pieces: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0, 1, 1]]],
    } as DuoProjection;
    const html = withAx(
      <AxDomOverlay projection={projection} screenConfig={{ width: 1206, height: 2622 } as never} />,
    );
    const polygons = [...html.matchAll(/<polygon\b[^>]*>([\s\S]*?)<\/polygon>/g)];
    expect(polygons).toHaveLength(2);
    for (const [, inner] of polygons) expect(inner).toContain(AX_INSPECT_HINT);
    expect(polygons[0]![0]).toContain("<title>General\n");
    for (const [polygon] of polygons) {
      expect(polygon).toContain("cursor-crosshair");
      expect(polygon).not.toContain("cursor-pointer");
    }
  });

  test("toolbar tooltip explains the inspect mode when there are highlights", () => {
    const html = withAx(toolbar(<AxToolbarButton overlayEnabled streaming onToggleOverlay={() => {}} />));
    expect(tooltipText(html)).toBe("2 AX elements · click a highlight to inspect");
  });

  test("toolbar tooltip has no inspect hint without highlights", () => {
    for (const status of ["AX waiting", "AX unavailable", "AX reconnecting", "AX parse error"]) {
      const html = withAx(
        toolbar(<AxToolbarButton overlayEnabled streaming onToggleOverlay={() => {}} />),
        null,
        { snapshot: { screen: { width: 402, height: 874 }, elements: [] }, status },
      );
      expect(tooltipText(html)).toBe(status);
    }
    const noSnapshot = withAx(
      toolbar(<AxToolbarButton overlayEnabled streaming onToggleOverlay={() => {}} />),
      null,
      { snapshot: null, status: "AX waiting" },
    );
    expect(tooltipText(noSnapshot)).toBe("AX waiting");
  });

  test("the AX tree marks the element selected from the overlay", () => {
    const html = withAx(
      <AxTreeTool overlayEnabled onToggleOverlay={() => {}} />,
      axElementKey(camera),
    );
    const item = (element: AxElement) => {
      const key = axElementKey(element).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return html.match(new RegExp(`<div role="listitem"[^>]*data-ax-key="${key}"[^>]*>`))?.[0];
    };
    expect(item(camera)).toContain('aria-current="true"');
    expect(item(general)).not.toContain("aria-current");
    expect(item(general)).not.toContain("aria-selected");
  });
});

describe("revealScrollTop", () => {
  const view = { top: 100, bottom: 300 };
  test("leaves a visible item alone", () => {
    expect(revealScrollTop(40, view, { top: 150, bottom: 200 })).toBe(40);
  });
  test("scrolls up to an item above the view", () => {
    expect(revealScrollTop(40, view, { top: 80, bottom: 120 })).toBe(20);
  });
  test("scrolls down just enough for an item below the view", () => {
    expect(revealScrollTop(40, view, { top: 290, bottom: 330 })).toBe(70);
  });
  test("aligns the top of an item taller than the view", () => {
    expect(revealScrollTop(40, view, { top: 150, bottom: 500 })).toBe(90);
  });
});

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const;

describe("AX tree reveal on selection", () => {
  let dom: Window;
  let root: Root | undefined;
  let previous: Map<string, unknown>;
  let host: HTMLElement;
  let scrollIntoViewCalls: number;

  beforeEach(() => {
    dom = new Window({ url: "http://localhost/" });
    previous = new Map();
    for (const name of GLOBALS) {
      previous.set(name, (globalThis as Record<string, unknown>)[name]);
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? dom : (dom as unknown as Record<string, unknown>)[name];
    }
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    scrollIntoViewCalls = 0;
    // scrollIntoView scrolls every scrollable ancestor (the whole Tools panel).
    (dom.Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
      scrollIntoViewCalls++;
    };
    host = dom.document.createElement("div") as unknown as HTMLElement;
    dom.document.body.appendChild(host as never);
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

  const render = (selectedKey: string | null) =>
    act(async () => {
      root ??= createRoot(host);
      root.render(ax(<AxTreeTool overlayEnabled onToggleOverlay={() => {}} />, selectedKey));
    });

  const rect = (top: number, bottom: number) => () => ({ top, bottom }) as DOMRect;

  test("does not scroll on mount with an existing selection (reopening Tools)", async () => {
    await render(axElementKey(camera));
    const list = host.querySelector('[role="list"]') as HTMLElement;
    expect(list).not.toBeNull();
    expect(list.scrollTop).toBe(0);
    expect(scrollIntoViewCalls).toBe(0);
  });

  test("scrolls only the list when the selection changes", async () => {
    await render(null);
    const list = host.querySelector('[role="list"]') as HTMLElement;
    list.getBoundingClientRect = rect(0, 100);
    const items = list.querySelectorAll('[role="listitem"]');
    (items[0] as HTMLElement).getBoundingClientRect = rect(0, 40);
    (items[1] as HTMLElement).getBoundingClientRect = rect(160, 200);

    await render(axElementKey(camera));
    expect(list.scrollTop).toBe(100);
    expect(scrollIntoViewCalls).toBe(0);

    // Re-rendering with the same selection does not scroll again.
    list.scrollTop = 0;
    await render(axElementKey(camera));
    expect(list.scrollTop).toBe(0);
  });
});
