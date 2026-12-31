import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { Keyboard } from "lucide-react";
import { SimulatorToolbar } from "../simulator";
import { FIELD_PADDING, FieldMirror, type TextEdit } from "../utils/phone-keyboard";
import { inkFill, inkText } from "../utils/theme";

/** Height left above the on-screen keyboard while `open`; iOS shrinks only the visual viewport. */
function useHeightAboveKeyboard(open: boolean): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!open || !viewport) return;
    const measure = () => setHeight(viewport.height);
    measure();
    viewport.addEventListener("resize", measure);
    return () => {
      viewport.removeEventListener("resize", measure);
      setHeight(null);
    };
  }, [open]);
  return height;
}

export interface PhoneKeyboard {
  field: RefObject<HTMLTextAreaElement | null>;
  mirror: FieldMirror;
  open: boolean;
  setOpen: (open: boolean) => void;
  height: number | null;
  toggle: () => void;
  /** The simulator's caret may have moved: later corrections must not reach back past here. */
  caretMoved: () => void;
}

export function usePhoneKeyboard(onEdit: (edit: TextEdit) => void): PhoneKeyboard {
  const field = useRef<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(false);
  const mirror = useMemo(() => new FieldMirror(onEdit), [onEdit]);
  const height = useHeightAboveKeyboard(open);
  const caretMoved = useCallback(() => {
    const value = mirror.reset();
    if (field.current && field.current.value !== value) field.current.value = value;
  }, [mirror]);
  // Synchronous on purpose: iOS shows its keyboard only for a focus() made inside the tap.
  const toggle = useCallback(() => {
    const el = field.current;
    if (!el) return;
    if (el.ownerDocument.activeElement === el) return el.blur();
    caretMoved();
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [caretMoved]);
  return { field, mirror, open, setOpen, height, toggle, caretMoved };
}

/** The hidden field that brings up the phone's keyboard and receives its edits. */
export function PhoneKeyboardField({ keyboard }: { keyboard: PhoneKeyboard }) {
  const { field, mirror, setOpen, caretMoved } = keyboard;
  const sync = (el: HTMLTextAreaElement, composing: boolean) => {
    const value = mirror.update(el.value, composing);
    if (value !== el.value) el.value = value;
  };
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
      onBlur={() => { caretMoved(); setOpen(false); }}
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
      aria-pressed={open}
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
