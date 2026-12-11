import { memo } from "react";
import type { AxElement } from "../../ax-shared";
import {
  axElementKey,
  axElementSummary,
  axElementsEqual,
  axFrameString,
  axNodeForElement,
  AX_COLORS,
  AX_INSPECT_HINT,
  clampAxFrameForScreen,
} from "../utils/ax";

export interface AxTargetProps {
  element: AxElement;
  index: number;
  screen: { width: number; height: number };
  highlighted: boolean;
  selected: boolean;
  onHighlight: (key: string | null) => void;
  onSelect: (key: string | null) => void;
}

export const AxTarget = memo(function AxTarget({
  element,
  index,
  screen,
  highlighted,
  selected,
  onHighlight,
  onSelect,
}: AxTargetProps) {
  const key = axElementKey(element);
  const axNode = axNodeForElement(element, index);
  const visibleFrame = clampAxFrameForScreen(element.frame, screen);
  if (!visibleFrame) return null;

  const summary = axElementSummary(axNode);
  return (
    <button
      type="button"
      data-ax-key={key}
      data-ax-id={axNode.id}
      data-ax-path={axNode.path}
      data-ax-label={axNode.label}
      data-ax-value={axNode.value}
      data-ax-role={axNode.role}
      data-ax-type={axNode.type}
      data-ax-enabled={String(axNode.enabled)}
      data-ax-frame={axFrameString(axNode.frame)}
      data-ax-selected={String(selected)}
      aria-label={element.label || summary}
      title={`${summary}\n${AX_INSPECT_HINT}`}
      onClick={() => onSelect(key)}
      onMouseEnter={() => onHighlight(key)}
      onMouseLeave={() => onHighlight(null)}
      className="absolute box-border min-w-px min-h-px p-0 rounded-[3px] border cursor-crosshair pointer-events-auto"
      style={{
        left: `${(visibleFrame.x / screen.width) * 100}%`,
        top: `${(visibleFrame.y / screen.height) * 100}%`,
        width: `${(visibleFrame.width / screen.width) * 100}%`,
        height: `${(visibleFrame.height / screen.height) * 100}%`,
        borderColor: selected ? AX_COLORS.selected : highlighted ? AX_COLORS.highlighted : AX_COLORS.idle,
        background: selected
          ? AX_COLORS.selectedFill
          : highlighted
          ? AX_COLORS.highlightedFill
          : AX_COLORS.idleFill,
      }}
    />
  );
}, (prev, next) =>
  prev.index === next.index &&
  prev.highlighted === next.highlighted &&
  prev.selected === next.selected &&
  prev.onHighlight === next.onHighlight &&
  prev.onSelect === next.onSelect &&
  prev.screen.width === next.screen.width &&
  prev.screen.height === next.screen.height &&
  axElementsEqual(prev.element, next.element));
