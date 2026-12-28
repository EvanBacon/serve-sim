import { Minimize2 } from "lucide-react";

/** The only control in fullscreen. Sits beside or below the device, never on it. */
export function ImmersiveExitButton({ placement, onClick }: { placement: "side" | "below"; onClick: () => void }) {
  const position = placement === "side" ? "top-0 right-0" : "bottom-0 left-1/2 -translate-x-1/2";
  return (
    <button
      type="button"
      onClick={onClick}
      className={`fixed ${position} z-50 flex size-11 cursor-pointer items-center justify-center border-none bg-transparent p-0 text-[#c7c7cc]`}
      aria-label="Exit fullscreen"
      title="Exit fullscreen"
    >
      <Minimize2 size={18} strokeWidth={2} />
    </button>
  );
}
