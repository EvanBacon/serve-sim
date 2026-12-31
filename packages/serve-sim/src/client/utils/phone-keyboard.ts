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
  /** The field as last reported: what is left of the padding, then the typed text. */
  private field = FIELD_PADDING;
  private padding = FIELD_PADDING.length;

  constructor(private readonly onEdit: (edit: TextEdit) => void) {}

  /** Forget the typed text, e.g. once the simulator's caret has moved. Returns the field's new value. */
  reset(): string {
    this.padding = FIELD_PADDING.length;
    return (this.field = FIELD_PADDING);
  }

  /** The field changed to `value`. Returns what it should hold now, usually the same. */
  update(value: string, composing = false): string {
    const before = this.field.slice(this.padding);
    const shorter = Math.min(value.length, this.field.length);
    let start = 0;
    while (start < shorter && value[start] === this.field[start]) start++;
    let end = 0;
    while (end < shorter - start && value.at(-1 - end) === this.field.at(-1 - end)) end++;
    // Text inserted inside the padding goes in front of the typed text; the line breaks after it are not input.
    const insidePadding = start < this.padding && end > before.length;
    const padding = Math.min(start, this.padding);
    const typed = insidePadding ? value.slice(start, value.length - end) + before : value.slice(padding);

    const edit = editBetween(plain(before), plain(typed));
    // Letters that compose into others (Japanese, Chinese) are not input yet.
    if (composing && (insidePadding || !isTypeable(edit.insert))) return value;
    // Backspace with nothing typed here still deletes what the simulator's field holds.
    if (padding < this.padding && !before && !typed) edit.deletes = 1;
    if (edit.deletes > 0 || edit.insert) this.onEdit(edit);
    // Rewriting the field would end the composition.
    if (composing) {
      this.padding = padding;
      return (this.field = value);
    }
    // Return may submit or move to another field, so corrections stop there.
    if (plain(typed).endsWith("\n")) return this.reset();
    this.padding = FIELD_PADDING.length;
    return (this.field = FIELD_PADDING + typed);
  }
}

/**
 * Sends edits in the order they were made. Keys go out at once; text the US
 * keyboard cannot type is pasted, and later edits wait for that to finish.
 */
export function createEditSender({ sendKey, paste, onPasteFailed }: {
  sendKey: (type: SimKeyEvent["type"], usage: number) => void;
  /** Resolves to whether the text was inserted. Must not insert it once `isCurrent()` is false. */
  paste: (text: string, isCurrent: () => boolean) => Promise<boolean>;
  /** The text and the edits waiting behind it were dropped. */
  onPasteFailed: () => void;
}): {
  edit: (edit: TextEdit) => void;
  paste: (text: string) => void;
  /** Drop what has not been sent yet, e.g. once the simulator's caret has moved. */
  cancel: () => void;
} {
  /** Replaced to drop everything still queued. */
  let batch = { pastes: 0 };
  let queue: Promise<void> = Promise.resolve();
  const cancel = () => { batch = { pastes: 0 }; };
  const run = (job: () => void) => {
    if (batch.pastes === 0) return job();
    const own = batch;
    queue = queue.then(() => { if (own === batch) job(); });
  };
  const enqueuePaste = (text: string) => {
    const own = batch;
    const isCurrent = () => own === batch;
    own.pastes++;
    queue = queue.then(async () => {
      if (!isCurrent()) return;
      const inserted = await paste(text, isCurrent).catch(() => false);
      own.pastes--;
      if (inserted || !isCurrent()) return;
      cancel();
      onPasteFailed();
    });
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
    cancel,
  };
}
