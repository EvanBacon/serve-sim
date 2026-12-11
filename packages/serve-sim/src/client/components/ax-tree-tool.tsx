import { memo, useEffect, useRef, type ReactNode } from "react";
import type { AxElement } from "../../ax-shared";
import {
  useAxSelectionContext,
  useAxSnapshotContext,
} from "../hooks/use-ax-snapshot";
import {
  axElementKey,
  axElementsEqual,
  axNodeForElement,
  AX_COLORS,
  isAxeUnavailable,
  revealScrollTop,
} from "../utils/ax";
import { SettingSwitch } from "./setting-switch";

const SECTION = "bg-panel rounded-[10px]";
const SECTION_TITLE = "text-[11px] font-semibold text-ink-50 uppercase tracking-[0.08em] m-0";

export function AxTreeTool({
  overlayEnabled,
  onToggleOverlay,
}: {
  overlayEnabled: boolean;
  onToggleOverlay: () => void;
}) {
  const { snapshot } = useAxSnapshotContext();
  const { highlightedKey, selectedKey, setHighlightedKey } = useAxSelectionContext();
  const elements = snapshot?.elements ?? [];
  const axeUnavailable = isAxeUnavailable(snapshot);
  const error = snapshot?.errors?.[0] ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  // Clicking a highlight on the stream selects it; reveal it in the list. Only
  // on a selection change (not on mount, e.g. reopening Tools), and only by
  // scrolling the list itself so the Tools panel never jumps.
  const revealedKey = useRef(selectedKey);
  useEffect(() => {
    if (selectedKey === revealedKey.current) return;
    revealedKey.current = selectedKey;
    const list = listRef.current;
    if (!list || selectedKey == null) return;
    const item = Array.from(list.children).find(
      (child) => (child as HTMLElement).dataset.axKey === selectedKey,
    );
    if (!item) return;
    const view = list.getBoundingClientRect();
    list.scrollTop = revealScrollTop(list.scrollTop, view, item.getBoundingClientRect());
  }, [selectedKey]);
  return (
    <div className={`${SECTION} px-3 py-2`}>
      <div className="flex items-center justify-between gap-2">
        <span className={SECTION_TITLE}>AX Tree</span>
        <SettingSwitch
          label="Enable overlay"
          checked={overlayEnabled}
          onChange={onToggleOverlay}
        />
      </div>
      {!overlayEnabled ? (
        null
      ) : axeUnavailable ? (
        <AxTreeStatus>AX unavailable on this simulator.</AxTreeStatus>
      ) : elements.length === 0 ? (
        <AxTreeStatus spinner={!error}>
          {error ?? "Waiting for accessibility data…"}
        </AxTreeStatus>
      ) : (
        <div
          ref={listRef}
          className="flex flex-col gap-1 mt-2 py-2 max-h-[260px] overflow-y-auto [scrollbar-width:thin]"
          role="list"
        >
          {elements.map((element, index) => {
            const key = axElementKey(element);
            return (
              <AxTreeItem
                key={key}
                element={element}
                index={index}
                active={key === highlightedKey}
                selected={key === selectedKey}
                onHighlight={setHighlightedKey}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function AxTreeStatus({
  children,
  spinner = false,
}: {
  children: ReactNode;
  spinner?: boolean;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-2 flex items-center justify-center gap-2 py-4 text-[12px] text-ink-45"
    >
      {spinner ? (
        <span
          aria-hidden="true"
          className="size-3.5 shrink-0 rounded-full border-2 border-ink/20 border-t-ink/60 animate-[grid-spin_0.8s_linear_infinite]"
        />
      ) : null}
      <span>{children}</span>
    </div>
  );
}

const AxTreeItem = memo(function AxTreeItem({
  element,
  index,
  active,
  selected,
  onHighlight,
}: {
  element: AxElement;
  index: number;
  active: boolean;
  selected: boolean;
  onHighlight: (key: string | null) => void;
}) {
  const key = axElementKey(element);
  const axNode = axNodeForElement(element, index);
  const size = `${Math.round(element.frame.width)}x${Math.round(element.frame.height)}`;
  const itemTitle = [
    axNode.label,
    axNode.role || axNode.type || "element",
    size,
  ].filter(Boolean).join(" · ");

  return (
    <div
      role="listitem"
      aria-current={selected ? "true" : undefined}
      tabIndex={0}
      data-ax-key={key}
      title={itemTitle}
      onMouseEnter={() => onHighlight(key)}
      onMouseLeave={() => onHighlight(null)}
      onFocus={() => onHighlight(key)}
      onBlur={() => onHighlight(null)}
      className={`flex items-center justify-between gap-2 rounded-md py-1 px-0.5 min-w-0 ${!selected && active ? "bg-ink/[0.06]" : ""}`}
      style={selected ? { background: AX_COLORS.selectedRow } : undefined}
    >
      <span className="flex flex-col gap-0.5 flex-1 min-w-0">
        <span className="overflow-hidden text-ellipsis whitespace-nowrap text-ink-90 text-[12px] font-medium">{element.label || element.role || "Unlabeled"}</span>
        <span className="overflow-hidden text-ellipsis whitespace-nowrap text-ink-45 font-mono text-[10px]">{element.role || element.type || "element"}</span>
      </span>
      <code className="shrink-0 bg-ink/[0.04] border border-ink/8 rounded-md text-ink-55 font-mono text-[10px] px-1.5 py-[3px]">{size}</code>
    </div>
  );
}, (prev, next) =>
  prev.index === next.index &&
  prev.active === next.active &&
  prev.selected === next.selected &&
  prev.onHighlight === next.onHighlight &&
  axElementsEqual(prev.element, next.element));
