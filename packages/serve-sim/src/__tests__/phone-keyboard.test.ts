import { describe, expect, test } from "bun:test";
import { createEditSender, editBetween, FIELD_PADDING, FieldMirror, type TextEdit } from "../client/utils/phone-keyboard";
import { US_KEYBOARD_MAP } from "../us-keyboard";

const LEFT_SHIFT = 0xe1;
const BACKSPACE = 0x2a;

/** A hidden field wired to a simulator text field that understands HID keys. */
function phone() {
  let field = FIELD_PADDING;
  let text = "";
  let shift = false;
  const pasted: string[] = [];
  const sender = createEditSender({
    sendKey(type, usage) {
      if (usage === LEFT_SHIFT) shift = type === "down";
      else if (type === "up") return;
      else if (usage === BACKSPACE) text = [...text].slice(0, -1).join("");
      else text += Object.entries(US_KEYBOARD_MAP).find(([, key]) => key.usage === usage && key.shift === shift)![0];
    },
    async paste(value) {
      await Bun.sleep(5);
      pasted.push(value);
      text += value;
    },
  });
  const mirror = new FieldMirror(sender.edit);
  return {
    /** The keyboard changes the typed part of the field. */
    edit(change: (typed: string) => string, composing = false) {
      field = mirror.update(FIELD_PADDING + change(field.slice(FIELD_PADDING.length)), composing);
    },
    /** Backspace in a field where nothing is typed eats the padding. */
    backspaceEmpty() { field = mirror.update(field.slice(0, -1)); },
    caretMoved() { field = mirror.reset(); },
    paste: sender.paste,
    get field() { return field; },
    get text() { return text; },
    pasted,
    preset(value: string) { text = value; },
  };
}

describe("phone keyboard", () => {
  test("letters, capitals and symbols arrive as typed", () => {
    const p = phone();
    for (const char of "Hi, 2 @Bob?!") p.edit((typed) => typed + char);
    expect(p.text).toBe("Hi, 2 @Bob?!");
  });

  test("backspace deletes, also what was in the simulator's field before", () => {
    const p = phone();
    p.preset("old");
    p.edit((typed) => typed + "ab");
    p.edit((typed) => typed.slice(0, -1));
    expect(p.text).toBe("olda");
    p.edit(() => "");
    p.backspaceEmpty();
    p.backspaceEmpty();
    expect(p.text).toBe("o");
    // Refilled, so there is always something left to delete.
    expect(p.field).toBe(FIELD_PADDING);
  });

  test("return is a key press, and corrections cannot reach back past it", () => {
    const p = phone();
    p.edit(() => "go");
    p.edit((typed) => typed + "\n");
    expect(p.text).toBe("go\n");
    expect(p.field).toBe(FIELD_PADDING);
    p.edit((typed) => typed + "x");
    expect(p.text).toBe("go\nx");
  });

  test("autocorrect retypes only what changed", () => {
    expect(editBetween("i dont", "i don't ")).toEqual({ deletes: 1, insert: "'t " });
    const p = phone();
    for (const char of "teh") p.edit((typed) => typed + char);
    p.edit(() => "the ");
    expect(p.text).toBe("the ");
  });

  test("a word being composed (Android) shows as it is typed", () => {
    const p = phone();
    for (const word of ["h", "he", "hel", "help"]) p.edit(() => word, true);
    expect(p.text).toBe("help");
    p.edit(() => "hello ");
    expect(p.text).toBe("hello ");
  });

  test("letters that compose into others wait for the result", async () => {
    const p = phone();
    for (const kana of ["に", "にほ", "にほん"]) p.edit(() => kana, true);
    expect(p.text).toBe("");
    p.edit(() => "日本");
    await Bun.sleep(20);
    expect(p.pasted).toEqual(["日本"]);
  });

  test("text the keys cannot type is pasted, in order with the rest", async () => {
    const p = phone();
    p.edit(() => "café");
    p.edit((typed) => typed + " ok");
    p.paste(" ☃");
    p.edit((typed) => typed + "!");
    expect(p.text).toBe("");
    await Bun.sleep(40);
    expect(p.text).toBe("café ok ☃!");
    // Back to sending at once.
    p.edit((typed) => typed + "?");
    expect(p.text).toEndWith("!?");
  });

  test("an emoji is one backspace", () => {
    expect(editBetween("hi \u{1f469}\u{1f3fd}‍\u{1f4bb}", "hi ")).toEqual({ deletes: 1, insert: "" });
  });

  test("smart punctuation is typed as the keys behind it", () => {
    const edits: TextEdit[] = [];
    new FieldMirror((edit) => edits.push(edit)).update(`${FIELD_PADDING}“it’s” —`);
    expect(edits).toEqual([{ deletes: 0, insert: "\"it's\" --" }]);
  });

  test("after a tap in the simulator, a correction leaves the old text alone", () => {
    const p = phone();
    p.edit(() => "one");
    p.caretMoved();
    p.edit(() => "two");
    expect(p.text).toBe("onetwo");
  });
});
