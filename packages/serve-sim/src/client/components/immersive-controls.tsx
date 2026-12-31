import type { Ref } from "react";
import { Keyboard, Minimize2 } from "lucide-react";
import type { PhoneKeyboard } from "./phone-keyboard";

const BUTTON_CLASS =
  "flex size-11 cursor-pointer items-center justify-center border-none bg-transparent p-0 text-[#c7c7cc]";

/** The only controls in fullscreen. They sit beside or below the device, never on it. */
export function ImmersiveControls({ placement, keyboard, onExit, containerRef }: {
  placement: "side" | "below";
  /** Only on touch screens. */
  keyboard?: PhoneKeyboard;
  onExit: () => void;
  containerRef?: Ref<HTMLDivElement>;
}) {
  const position = placement === "side" ? "top-0 right-0 flex-col" : "bottom-0 left-1/2 -translate-x-1/2";
  const keyboardLabel = keyboard?.open ? "Hide keyboard" : "Show keyboard";
  return (
    <div
      ref={containerRef}
      className={`fixed ${position} z-50 flex`}
      // The page keeps its height under the phone's keyboard, so "bottom" is behind it.
      style={placement === "below" && keyboard?.height != null ? { bottom: "auto", top: keyboard.height - 44 } : undefined}
    >
      <button type="button" onClick={onExit} className={BUTTON_CLASS} aria-label="Exit fullscreen" title="Exit fullscreen">
        <Minimize2 size={18} strokeWidth={2} />
      </button>
      {keyboard && (
        <button
          type="button"
          // Keeps the focus where it is until the click, so a second tap closes the keyboard.
          onMouseDown={(e) => e.preventDefault()}
          onClick={keyboard.toggle}
          className={BUTTON_CLASS}
          aria-label={keyboardLabel}
          aria-pressed={keyboard.open}
          title={keyboardLabel}
        >
          <Keyboard size={18} strokeWidth={2} color={keyboard.open ? "#fff" : undefined} />
        </button>
      )}
    </div>
  );
}
