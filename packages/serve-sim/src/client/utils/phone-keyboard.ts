import { textToKeyEvents, US_KEYBOARD_MAP } from "../../us-keyboard";
import type { SimKeyEvent } from "./sim-keyboard";

/**
 * Turns what a phone's on-screen keyboard does to a hidden text field into
 * simulator input.
 *
 * On-screen keyboards rarely send usable key events (Android reports
 * "Unidentified", iOS no `code`), and autocorrect, swipe typing, dictation and
 * IMEs rewrite text already typed. What they all do is edit the field, so each
 * edit is replayed in the simulator as backspaces followed by the new text.
 */

/**
 * Kept in front of the typed text: in an empty field Backspace changes nothing,
 * so it would go unnoticed. Line breaks, because to the keyboard they start a
 * new sentence instead of being part of the first word.
 */
export const FIELD_PADDING = "\n".repeat(8);

const HID_BACKSPACE = 0x2a;

export interface TextEdit {
  /** Characters to delete before the caret, then `insert` is typed. */
  deletes: number;
  insert: string;
}

/** What iOS "smart punctuation" typed, as the keys the user pressed. */
const PLAIN: Record<string, string> = {
  "‘": "'", "’": "'", "“": '"', "”": '"',
  "–": "-", "—": "--", "…": "...", " ": " ", "\r": "",
};
const plain = (text: string) => text.replace(/[‘’“”–—… \r]/g, (char) => PLAIN[char]!);

const isTypeable = (text: string) => [...text].every((char) => char in US_KEYBOARD_MAP);

/** What one Backspace deletes: an emoji or accented letter counts once. */
function characters(text: string): string[] {
  if (isTypeable(text) || typeof Intl.Segmenter !== "function") return [...text];
  return Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment);
}

/** @lintignore Exported for tests. The simulator's caret is after `before`; the edit that leaves `after` there. */
export function editBetween(before: string, after: string): TextEdit {
  const [from, to] = [characters(before), characters(after)];
  let same = 0;
  while (same < from.length && from[same] === to[same]) same++;
  return { deletes: from.length - same, insert: to.slice(same).join("") };
}

/** Follows the hidden field and reports each change to it as an edit. */
export class FieldMirror {
  private typed = "";

  constructor(private readonly onEdit: (edit: TextEdit) => void) {}

  /** Forget the typed text, e.g. once the simulator's caret has moved. Returns the field's new value. */
  reset(): string {
    this.typed = "";
    return FIELD_PADDING;
  }

  /** The field changed to `value`. Returns what it should hold now, usually the same. */
  update(value: string, composing = false): string {
    const intact = value.startsWith(FIELD_PADDING);
    const typed = plain(intact ? value.slice(FIELD_PADDING.length) : value.replace(/^\n+/, ""));
    // Letters that compose into others (Japanese, Chinese) are not input yet.
    if (composing && !isTypeable(typed)) return value;
    const edit = editBetween(this.typed, typed);
    // Backspace with nothing typed here still deletes what the simulator's field holds.
    if (!intact && this.typed === "") edit.deletes = 1;
    this.typed = typed;
    if (edit.deletes > 0 || edit.insert) this.onEdit(edit);
    if (composing) return value;
    // Return may submit or move to another field, so corrections stop there.
    if (typed.endsWith("\n")) return this.reset();
    return intact ? value : FIELD_PADDING + typed;
  }
}

/**
 * Sends edits in the order they were made. Keys go out at once; text the US
 * keyboard cannot type is pasted, and later edits wait for that to finish.
 */
export function createEditSender({ sendKey, paste }: {
  sendKey: (type: SimKeyEvent["type"], usage: number) => void;
  paste: (text: string) => Promise<void>;
}): { edit: (edit: TextEdit) => void; paste: (text: string) => void } {
  let pastes = 0;
  let queue: Promise<void> = Promise.resolve();
  const run = (job: () => Promise<void> | void) => {
    if (pastes === 0) return void job();
    queue = queue.then(job).catch(() => {});
  };
  const enqueuePaste = (text: string) => {
    pastes++;
    queue = queue.then(() => paste(text)).catch(() => {}).finally(() => { pastes--; });
  };
  const keys = (events: SimKeyEvent[]) => { for (const { type, usage } of events) sendKey(type, usage); };
  return {
    edit({ deletes, insert }) {
      run(() => {
        for (let i = 0; i < deletes; i++) keys([{ type: "down", usage: HID_BACKSPACE }, { type: "up", usage: HID_BACKSPACE }]);
        if (isTypeable(insert)) keys(textToKeyEvents(insert));
      });
      if (!isTypeable(insert)) enqueuePaste(insert);
    },
    paste: enqueuePaste,
  };
}
