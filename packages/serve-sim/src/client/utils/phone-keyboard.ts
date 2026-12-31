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

/** A key that reaches iOS while it still pastes cancels the paste; it took up to 200 ms. */
const PASTE_SETTLE_MS = 300;

/** After punctuation, iOS loses one of several Backspaces sent at once. A wait after the first helps; 15 ms was too short. */
const BACKSPACE_GAP_MS = 80;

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

/** Hebrew to Khmer: here Backspace deletes a vowel sign on its own, not with its letter. */
const MARKS_DELETED_ALONE = /[\u0530-\u194f]/;

/** What one Backspace deletes: an emoji or accented letter counts once. */
function characters(text: string): string[] {
  if (isTypeable(text) || typeof Intl.Segmenter !== "function") return [...text];
  return Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment)
    .flatMap((segment) => MARKS_DELETED_ALONE.test(segment) ? [...segment] : [segment]);
}

/** iOS puts a space between pasted text and what is before it, except after these. */
const PASTE_JOINS = /[\s('"\-/#$[{\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Bopo}]$/u;
/** iOS may have turned these into one "…", so how many Backspaces they take is not known. */
const ELLIPSIS = "...";

/**
 * The simulator's caret is after `before`; the edit that leaves `after` there.
 * An insert that has to be pasted takes along what is before it, back to where
 * iOS adds no space: a space the hidden field does not know about would make
 * every later edit delete one character too few. It never reaches into "...".
 * @lintignore Exported for tests.
 */
export function editBetween(before: string, after: string): TextEdit {
  const [from, to] = [characters(before), characters(after)];
  let same = 0;
  while (same < from.length && from[same] === to[same]) same++;
  if (!isTypeable(to.slice(same).join(""))) {
    while (same > 0 && !PASTE_JOINS.test(to[same - 1]!) && to.slice(Math.max(0, same - 3), same).join("") !== ELLIPSIS) same--;
  }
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
export function createEditSender({ sendKey, paste, onPasteFailed, settleMs = PASTE_SETTLE_MS, backspaceGapMs = BACKSPACE_GAP_MS }: {
  sendKey: (type: SimKeyEvent["type"], usage: number) => void;
  /**
   * Resolves to whether the text was inserted. Must not insert it once `isCurrent()` is false.
   * Awaits `beforeInsert()` right before inserting, and inserts only if that resolves to true.
   */
  paste: (text: string, isCurrent: () => boolean, beforeInsert: () => Promise<boolean>) => Promise<boolean>;
  /** The text and the edits waiting behind it were dropped. */
  onPasteFailed: () => void;
  /** How long later edits wait after a paste. */
  settleMs?: number;
  /** How long to wait after the first of several Backspaces that make room for a paste. */
  backspaceGapMs?: number;
}): {
  edit: (edit: TextEdit) => void;
  paste: (text: string) => void;
  /** Drop what has not been sent yet, e.g. once the simulator's caret has moved. */
  cancel: () => void;
} {
  /** Replaced to drop everything still queued. */
  let batch = { pastes: 0 };
  let queue: Promise<void> = Promise.resolve();
  /** The last edit in the queue, if it is a paste that has not started: the next one can join it. */
  let waiting: TextEdit | null = null;
  /** Cmd+V went out and iOS may still be pasting. */
  let settling = false;
  const cancel = () => {
    const own = batch = { pastes: 0 };
    waiting = null;
    if (!settling) return;
    // Too late to drop that paste, and a key sent now would cancel it: its word is already deleted.
    own.pastes++;
    queue = queue.then(() => { own.pastes--; });
  };
  const run = (job: () => void) => {
    if (batch.pastes === 0) return job();
    const own = batch;
    waiting = null;
    queue = queue.then(() => { if (own === batch) job(); });
  };
  const keys = (events: SimKeyEvent[]) => { for (const { type, usage } of events) sendKey(type, usage); };
  const backspace = (times: number) => {
    for (let i = 0; i < times; i++) keys([{ type: "down", usage: HID_BACKSPACE }, { type: "up", usage: HID_BACKSPACE }]);
  };
  /** `deletes` go out with the paste: one that never happens must not cost the text it replaces. */
  const enqueuePaste = (edit: TextEdit) => {
    const own = batch;
    const isCurrent = () => own === batch;
    /** Resolves to false if the caret moved meanwhile: the other Backspaces would delete elsewhere. */
    const makeRoom = async () => {
      backspace(Math.min(edit.deletes, 1));
      if (edit.deletes <= 1) return true;
      await new Promise((resolve) => setTimeout(resolve, backspaceGapMs));
      if (!isCurrent()) return false;
      backspace(edit.deletes - 1);
      return true;
    };
    own.pastes++;
    queue = queue.then(async () => {
      if (!isCurrent()) return;
      if (waiting === edit) waiting = null;
      // Everything it would have pasted was deleted again while it waited.
      if (!edit.insert) {
        await makeRoom();
        own.pastes--;
        return;
      }
      const inserted = await paste(edit.insert, isCurrent, async () => settling = await makeRoom()).catch(() => false);
      if (inserted) await new Promise((resolve) => setTimeout(resolve, settleMs));
      settling = false;
      own.pastes--;
      if (inserted || !isCurrent()) return;
      cancel();
      onPasteFailed();
    });
  };
  /** Pasting takes longer than typing a letter, so edits that wait become one paste. */
  const pasteEdit = ({ deletes, insert }: TextEdit) => {
    if (!waiting) return enqueuePaste(waiting = { deletes, insert });
    const pending = characters(waiting.insert);
    waiting.deletes += Math.max(0, deletes - pending.length);
    waiting.insert = pending.slice(0, Math.max(0, pending.length - deletes)).join("") + insert;
  };
  return {
    edit({ deletes, insert }) {
      // Some keyboards (Korean) replace a letter with a Backspace and an insert.
      if (!isTypeable(insert) || (waiting && !insert)) return pasteEdit({ deletes, insert });
      run(() => {
        backspace(deletes);
        keys(textToKeyEvents(insert));
      });
    },
    paste(text) {
      waiting = null;
      enqueuePaste({ deletes: 0, insert: text });
    },
    cancel,
  };
}
