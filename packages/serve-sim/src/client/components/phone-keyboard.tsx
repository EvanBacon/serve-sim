import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { Keyboard } from "lucide-react";
import { SimulatorToolbar } from "../simulator";
import { createEditSender, FIELD_PADDING, FieldMirror } from "../utils/phone-keyboard";
import { inkFill, inkText } from "../utils/theme";

/** More than a browser toolbar, less than an on-screen keyboard. */
const KEYBOARD_MIN_HEIGHT = 100;

/**
 * Height left above the on-screen keyboard while `open`; iOS shrinks only the
 * visual viewport. Android's Back hides the keyboard but keeps the focus, so
 * `onHidden` tells when the height comes back.
 */
function useHeightAboveKeyboard(open: boolean, onHidden: () => void): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!open || !viewport) return;
    let { width, height: lowest } = viewport;
    const measure = () => {
      if (viewport.width !== width) ({ width, height: lowest } = viewport);
      lowest = Math.min(lowest, viewport.height);
      setHeight(viewport.height);
      if (viewport.height - lowest > KEYBOARD_MIN_HEIGHT) onHidden();
    };
    measure();
    viewport.addEventListener("resize", measure);
    return () => {
      viewport.removeEventListener("resize", measure);
      setHeight(null);
    };
  }, [open, onHidden]);
  return height;
}

export interface PhoneKeyboard {
  field: RefObject<HTMLTextAreaElement | null>;
  mirror: FieldMirror;
  open: boolean;
  setOpen: (open: boolean) => void;
  height: number | null;
  toggle: () => void;
  /** Forget the typed text: later corrections must not reach back past here. */
  reset: () => void;
  /** Insert text at the simulator's caret, after what was typed before it. */
  paste: (text: string) => void;
  /** The simulator's caret may have moved: text still on its way belongs to the old place. */
  caretMoved: () => void;
}

/** `sendKey` and `paste` as in `createEditSender`. */
export function usePhoneKeyboard({ sendKey, paste }: Pick<Parameters<typeof createEditSender>[0], "sendKey" | "paste">): PhoneKeyboard {
  const field = useRef<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(false);
  const input = useMemo(() => {
    const sender = createEditSender({ sendKey, paste, onPasteFailed: () => reset() });
    const mirror = new FieldMirror(sender.edit);
    const reset = () => {
      const value = mirror.reset();
      const el = field.current;
      if (!el) return;
      if (el.value !== value) el.value = value;
      // Only while focused: iOS may focus a field whose selection is set.
      if (el.ownerDocument.activeElement === el) el.setSelectionRange(value.length, value.length);
    };
    return {
      mirror,
      reset,
      paste: (text: string) => { reset(); sender.paste(text); },
      caretMoved: () => { sender.cancel(); reset(); },
    };
  }, [sendKey, paste]);
  // Text still on its way must not reach another simulator.
  useEffect(() => input.caretMoved, [input]);
  const height = useHeightAboveKeyboard(open, useCallback(() => field.current?.blur(), []));
  // Synchronous on purpose: iOS shows its keyboard only for a focus() made inside the tap.
  const toggle = useCallback(() => {
    const el = field.current;
    if (!el) return;
    if (el.ownerDocument.activeElement === el) return el.blur();
    el.focus({ preventScroll: true });
    input.reset();
  }, [input]);
  return { field, open, setOpen, height, toggle, ...input };
}

/** The hidden field that brings up the phone's keyboard and receives its edits. */
export function PhoneKeyboardField({ keyboard }: { keyboard: PhoneKeyboard }) {
  const { field, mirror, setOpen, reset } = keyboard;
  const sync = (el: HTMLTextAreaElement, composing: boolean) => {
    const value = mirror.update(el.value, composing);
    if (value !== el.value) el.value = value;
  };
  // Arrow keys and the spacebar trackpad move the caret: keep it out of the padding.
  useEffect(() => {
    const keepCaretInText = () => {
      const el = field.current;
      const min = FIELD_PADDING.length;
      if (!el || document.activeElement !== el || el.selectionStart >= min || el.value.length < min) return;
      el.setSelectionRange(min, Math.max(min, el.selectionEnd));
    };
    document.addEventListener("selectionchange", keepCaretInText);
    return () => document.removeEventListener("selectionchange", keepCaretInText);
  }, [field]);
  return (
    <textarea
      ref={field}
      aria-label="Type into the simulator"
      defaultValue={FIELD_PADDING}
      tabIndex={-1}
      autoCapitalize="none"
      autoComplete="off"
      spellCheck={false}
      onFocus={() => setOpen(true)}
      onBlur={() => { reset(); setOpen(false); }}
      onInput={(e) => sync(e.currentTarget, (e.nativeEvent as InputEvent).isComposing === true)}
      onCompositionEnd={(e) => sync(e.currentTarget, false)}
      style={fieldStyle}
    />
  );
}

/** At the top, where the keyboard never covers it, and 16px: otherwise iOS scrolls or zooms the page. */
const fieldStyle: CSSProperties = {
  position: "fixed",
  top: 0,
  left: 0,
  width: 1,
  height: 1,
  padding: 0,
  border: "none",
  outline: "none",
  resize: "none",
  overflow: "hidden",
  fontSize: 16,
  opacity: 0,
  pointerEvents: "none",
};

export function PhoneKeyboardButton({ keyboard: { open, toggle } }: { keyboard: PhoneKeyboard }) {
  const label = open ? "Hide keyboard" : "Show keyboard";
  return (
    <SimulatorToolbar.Button
      aria-label={label}
      title={label}
      // Keeps the focus where it is until the click, so a second tap closes the keyboard.
      onMouseDown={(e) => e.preventDefault()}
      onClick={toggle}
      style={open ? { background: inkFill(0.08), color: inkText(0.95) } : undefined}
    >
      <Keyboard size={18} strokeWidth={2} />
    </SimulatorToolbar.Button>
  );
}
