import { SimulatorToolbar, type SimulatorToolbarProps } from "../simulator";
import { useMediaQuery } from "../hooks/use-media-query";
import { PHONE_QUERY } from "../utils/phone-layout";
import type { StreamError } from "../utils/stream-retry";
import { StreamStatusPill } from "./stream-status-pill";

/** Device name and stream status above the simulator. A phone gives that row to the simulator. */
export function SimulatorStatusBadge({
  live,
  error,
  sidebarOpen,
  onToggleSidebar,
  ...toolbar
}: Omit<SimulatorToolbarProps, "children" | "style"> & {
  live: boolean;
  error: StreamError | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}) {
  if (useMediaQuery(PHONE_QUERY)) return null;
  return (
    <SimulatorToolbar
      {...toolbar}
      aria-label="Simulator status"
      style={{
        alignSelf: "center",
        width: "auto",
        minWidth: 0,
        maxWidth: "100%",
        flexWrap: "nowrap",
        justifyContent: "center",
        gap: 10,
        padding: "6px 10px",
        borderRadius: 18,
      }}
    >
      <SimulatorToolbar.Title
        onClick={onToggleSidebar}
        aria-label="Toggle simulators sidebar"
        aria-pressed={sidebarOpen}
        title="Simulators"
        hideSubtitle
        hideChevron
        style={{ maxWidth: "min(230px, calc(100vw - 170px))" }}
      />
      <StreamStatusPill streaming={live} error={error} />
    </SimulatorToolbar>
  );
}
