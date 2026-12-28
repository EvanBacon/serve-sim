import type { CSSProperties, ReactNode } from "react";
import { X } from "lucide-react";

export function Panel({
  open,
  width,
  children,
  style,
  side = "right",
}: {
  open: boolean;
  width: number;
  children: ReactNode;
  style?: CSSProperties;
  side?: "left" | "right";
}) {
  // Both sides float 12px off the viewport. The extra 24px (inset + margin)
  // clears that inset so a closed panel doesn't leave a sliver on screen.
  const closedTransform =
    side === "left" ? "translateX(calc(-100% - 24px))" : "translateX(calc(100% + 24px))";
  const edgeClass = side === "left" ? "left-3" : "right-3";
  const chromeClass = `top-3 bottom-3 ${edgeClass} rounded-[14px] border border-ink/10 shadow-panel`;

  return (
    <aside
      className={`fixed z-35 min-w-0 overflow-hidden bg-panel-bg text-ink-90 backdrop-blur-[18px] [font-family:-apple-system,system-ui,sans-serif] [transition:transform_0.25s_ease,opacity_0.2s_ease] flex flex-col ${chromeClass}`}
      style={{
        // On a phone the panel covers the page instead of overflowing it.
        width: `max(${width}px, var(--panel-min-width, 0px))`,
        maxWidth: "calc(100vw - 24px)",
        transform: open ? "translateX(0)" : closedTransform,
        opacity: open ? 1 : 0,
        pointerEvents: open ? "auto" : "none",
        ...style,
      }}
      aria-hidden={!open}
    >
      {children}
    </aside>
  );
}

export function PanelHeader({
  children,
  style,
}: {
  children: ReactNode;
  style?: CSSProperties;
}) {
  return <header className="flex shrink-0 items-center justify-between gap-2.5 px-2.5 py-1.5 pl-3" style={style}>{children}</header>;
}

export function PanelTitle({ children }: { children: ReactNode }) {
  return <span className="text-[11px] font-medium text-ink-55">{children}</span>;
}

export function PanelCloseButton({
  onClick,
  ariaLabel = "Close panel",
  title,
  iconSize = 16,
}: {
  onClick: () => void;
  ariaLabel?: string;
  title?: string;
  iconSize?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-md border-none bg-transparent p-0 text-icon [transition:background_0.15s_ease,color_0.15s_ease] hover:bg-ink/8 hover:text-ink"
      aria-label={ariaLabel}
      title={title}
    >
      <X size={iconSize} strokeWidth={2} />
    </button>
  );
}
