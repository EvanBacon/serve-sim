import { PanelLeft } from "lucide-react";
import { ServeSimBrandLink } from "./serve-sim-brand-link";

export function DeviceSidebarToggle({ open, phone, onClick }: { open: boolean; phone: boolean; onClick: () => void }) {
  // On a phone the simulator reaches the top edge; the button sits beside the actions.
  const position = phone ? "bottom-3 left-1" : "top-3 left-3 pointer-coarse:top-0.5 pointer-coarse:left-1";
  return (
    <div
      className={`fixed ${position} z-30 flex items-center gap-1 p-1 [transition:opacity_0.18s_ease] ${open ? "opacity-0 pointer-events-none" : "opacity-100 pointer-events-auto"}`}
    >
      <button
        onClick={onClick}
        className="w-[30px] h-[30px] pointer-coarse:size-11 flex items-center justify-center bg-transparent border-none rounded-md text-icon cursor-pointer [transition:background_0.15s_ease,color_0.15s_ease] hover:bg-ink/8 hover:text-ink"
        aria-label="Open devices sidebar"
        aria-pressed={open}
        title="Devices"
      >
        <PanelLeft size={18} strokeWidth={1.75} />
      </button>
      <ServeSimBrandLink className="max-[600px]:hidden" />
    </div>
  );
}
