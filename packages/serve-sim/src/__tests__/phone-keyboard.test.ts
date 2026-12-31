import { describe, expect, test } from "bun:test";
import { createEditSender, editBetween, FIELD_PADDING, FieldMirror, type TextEdit } from "../client/utils/phone-keyboard";
import { US_KEYBOARD_MAP } from "../us-keyboard";

const LEFT_SHIFT = 0xe1;
const BACKSPACE = 0x2a;

/** For this long after a paste, iOS would drop it if a key arrived. */
const SETTLE_MS = 5;

/** What iOS was measured to paste after without adding a space (Safari text area, iOS 27). */
const JOINS = /(^|[\s('"\-/#$[{ぁ-ヿ一-鿿가-힣])$/;

/** A hidden field wired to a simulator text field that understands HID keys and spaces pasted words like iOS. */
function phone() {
  let field = FIELD_PADDING;
  let text = "";
  let shift = false;
  let pasteFails = false;
  let failures = 0;
  let pastedAt = -Infinity;
  const pasted: string[] = [];
  const sender = createEditSender({
    sendKey(type, usage) {
      expect(performance.now() - pastedAt).toBeGreaterThan(SETTLE_MS - 2);
      if (usage === LEFT_SHIFT) shift = type === "down";
      else if (type === "up") return;
      else if (usage === BACKSPACE) text = [...text].slice(0, -1).join("");
      else text += Object.entries(US_KEYBOARD_MAP).find(([, key]) => key.usage === usage && key.shift === shift)![0];
    },
    async paste(value, isCurrent, beforeInsert) {
      await Bun.sleep(5);
      if (pasteFails || !isCurrent()) return false;
      if (!(await beforeInsert())) return false;
      pastedAt = performance.now();
      pasted.push(value);
      text += (JOINS.test(text) ? "" : " ") + value;
      return true;
    },
    onPasteFailed() { failures++; field = mirror.reset(); },
    settleMs: SETTLE_MS,
    backspaceGapMs: 1,
  });
  const mirror = new FieldMirror(sender.edit);
  return {
    /** The keyboard changes the typed part of the field. */
    edit(change: (typed: string) => string, composing = false) {
      field = mirror.update(FIELD_PADDING + change(field.slice(FIELD_PADDING.length)), composing);
    },
    /** Backspace in a field where nothing is typed eats the padding. */
    backspaceEmpty(composing = false) { field = mirror.update(field.slice(0, -1), composing); },
    replaceAll(value: string) { field = mirror.update(value); },
    /** Types with the caret at `offset` in the whole field, padding included. */
    insertAt(offset: number, value: string, composing = false) {
      field = mirror.update(field.slice(0, offset) + value + field.slice(offset), composing);
    },
    caretMoved() { sender.cancel(); field = mirror.reset(); },
    failPastes(fails: boolean) { pasteFails = fails; },
    get failures() { return failures; },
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
    await Bun.sleep(40);
    expect(p.pasted).toEqual(["日本"]);
  });

  test("text the keys cannot type is pasted, in order with the rest", async () => {
    const p = phone();
    p.edit(() => "café");
    p.edit((typed) => typed + " ok");
    p.paste("☃");
    p.edit((typed) => typed + "!");
    expect(p.text).toBe("");
    await Bun.sleep(80);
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

  test("typing with the caret inside the padding sends only what was typed", () => {
    for (const offset of [0, 3, FIELD_PADDING.length - 1]) {
      const empty = phone();
      empty.preset("old");
      empty.insertAt(offset, "X");
      expect(empty.text).toBe("oldX");
      expect(empty.field).toBe(FIELD_PADDING + "X");

      const typed = phone();
      typed.preset("old");
      typed.edit(() => "hi");
      typed.insertAt(offset, "X");
      expect(typed.text).toBe("oldXhi");
      expect(typed.field).toBe(FIELD_PADDING + "Xhi");
    }
  });

  test("a word composed inside the padding is sent once it is done", () => {
    const p = phone();
    p.insertAt(3, "h", true);
    p.insertAt(4, "e", true);
    expect(p.text).toBe("");
    p.insertAt(5, "y");
    expect(p.text).toBe("hey");
  });

  test("replacing everything in the field replaces the typed text only", () => {
    const p = phone();
    p.preset("old ");
    p.edit(() => "one");
    p.replaceAll("two");
    expect(p.text).toBe("old two");
    expect(p.field).toBe(FIELD_PADDING + "two");
  });

  test("a composition after backspace in an empty field deletes once", () => {
    const p = phone();
    p.preset("old");
    p.backspaceEmpty(true);
    expect(p.text).toBe("ol");
    p.insertAt(p.field.length, "h", true);
    expect(p.text).toBe("olh");
    p.backspaceEmpty(true);
    p.backspaceEmpty(true);
    expect(p.text).toBe("o");
  });

  test("a word composed after accented text shows as it is typed", async () => {
    const p = phone();
    p.edit(() => "café ");
    await Bun.sleep(40);
    p.edit(() => "café he", true);
    expect(p.text).toBe("café he");
  });

  test("a failed paste drops the edits that build on it, and the next ones work", async () => {
    const p = phone();
    p.edit(() => "old");
    p.failPastes(true);
    p.edit((typed) => typed + "é");
    p.edit((typed) => typed.slice(0, -1));
    p.edit((typed) => typed + "☃");
    await Bun.sleep(30);
    expect(p.text).toBe("old");
    expect(p.field).toBe(FIELD_PADDING);
    expect(p.failures).toBe(1);
    p.failPastes(false);
    p.edit(() => " a");
    p.edit(() => " aü");
    expect(p.text).toBe("old a");
    await Bun.sleep(40);
    expect(p.text).toBe("old aü");
  });

  test("a tap in the simulator drops text still on its way", async () => {
    const p = phone();
    p.edit(() => "one");
    p.edit((typed) => typed + "é");
    p.edit((typed) => typed + " two");
    p.paste("☃");
    // The first paste is being staged by now.
    await Bun.sleep(1);
    p.caretMoved();
    p.edit(() => "new");
    // Not held up by the dropped paste.
    expect(p.text).toBe("onenew");
    p.edit((typed) => typed + "ü");
    p.edit((typed) => typed + "!");
    await Bun.sleep(80);
    // What is before "new" is unknown here, so iOS still separates the pasted word from it.
    expect(p.text).toBe("one newü!");
    expect(p.failures).toBe(0);
  });

  test("after a tap in the simulator, a correction leaves the old text alone", () => {
    const p = phone();
    p.edit(() => "one");
    p.caretMoved();
    p.edit(() => "two");
    expect(p.text).toBe("onetwo");
  });

  test("a letter the keys cannot type joins the word before it", async () => {
    for (const [first, then, pasted] of [
      ["a", "é", "aé"], ["ab", "日本", "ab日本"], ["", "é", "é"], ["go ", "é", "é"], ["x ab", "é", "abé"],
      ["x (ab", "é", "abé"], ["l'", "é", "é"], ["www.caf", "é", "www.café"], ["日本", "語", "語"], ["a日本", "é", "é"],
      ["hi!", "é", "hi!é"], ["go hi.", "é", "hi.é"], ["👍", "👍", "👍👍"], ["ok!", "👍", "ok!👍"], ["(", "é", "é"],
    ] as const) {
      const p = phone();
      if (first) p.edit(() => first);
      await Bun.sleep(20);
      p.edit((typed) => typed + then);
      await Bun.sleep(20);
      expect(p.text).toBe(first + then);
      expect(p.pasted.at(-1)).toBe(pasted);
    }
  });

  test("letter by letter, then backspace and autocorrect", async () => {
    const p = phone();
    for (const char of "un éàü né") p.edit((typed) => typed + char);
    p.edit((typed) => typed.slice(0, -1));
    p.edit((typed) => typed + "on");
    await Bun.sleep(150);
    expect(p.text).toBe("un éàü non");
    p.edit(() => "un éàü noël ");
    p.edit((typed) => typed + "x");
    await Bun.sleep(40);
    expect(p.text).toBe("un éàü noël x");
    p.edit(() => "un éà");
    await Bun.sleep(40);
    expect(p.text).toBe("un éà");
  });

  test("a word whose paste fails or is dropped stays as it was", async () => {
    const p = phone();
    p.edit(() => "one two");
    p.failPastes(true);
    p.edit((typed) => typed + "é");
    await Bun.sleep(40);
    expect(p.text).toBe("one two");
    p.failPastes(false);
    p.edit(() => " cafe");
    p.edit(() => " café");
    await Bun.sleep(1);
    p.caretMoved();
    await Bun.sleep(40);
    expect(p.text).toBe("one two cafe");
    expect(p.pasted).toEqual([]);
  });

  test("text before the typed text is not known, so it is left alone", async () => {
    const p = phone();
    p.edit(() => "ab");
    p.caretMoved();
    p.edit(() => "é");
    await Bun.sleep(40);
    expect(p.text).toBe("ab é");
    p.edit((typed) => typed + "ü");
    await Bun.sleep(40);
    expect(p.text).toBe("ab éü");
  });

  test("a word that goes on after punctuation or an emoji is not duplicated", async () => {
    for (const word of ["hi!été", "«été»", "👍été", "г.Москва", "hola!¿qué", "👍👍👍", "x ok!👍é"]) {
      for (const pause of [0, 3, 25]) {
        const p = phone();
        for (const char of word) {
          p.edit((typed) => typed + char);
          if (pause) await Bun.sleep(pause);
        }
        await Bun.sleep(60);
        expect(p.text).toBe(word);
        // The simulator holds what the field holds, so Backspace stays in step too.
        for (const _ of word) p.edit((typed) => [...typed].slice(0, -1).join(""));
        expect(p.text).toBe("");
      }
    }
  });

  test("what is pasted again reaches back to where iOS adds no space", () => {
    expect(editBetween("go hi!", "go hi!é")).toEqual({ deletes: 3, insert: "hi!é" });
    expect(editBetween("ab ", "ab é")).toEqual({ deletes: 0, insert: "é" });
    // Deletes of the edit itself come first: the word is what is left.
    expect(editBetween("x cafe.", "x café")).toEqual({ deletes: 5, insert: "café" });
    // iOS may hold these as one "…", so they are never deleted to be pasted again.
    expect(editBetween("so wait...", "so wait...é")).toEqual({ deletes: 0, insert: "é" });
    expect(editBetween("so wait...ét", "so wait...été")).toEqual({ deletes: 2, insert: "été" });
    // Text the keys can type is not pasted, so nothing is retyped.
    expect(editBetween("é!", "é!a")).toEqual({ deletes: 0, insert: "a" });
  });

  test("a vowel sign is deleted on its own where iOS does so", () => {
    expect(editBetween("กิ", "ก")).toEqual({ deletes: 1, insert: "" });
    expect(editBetween("नि", "निक")).toEqual({ deletes: 2, insert: "निक" });
    expect(editBetween("e\u0301", "e\u0301ü")).toEqual({ deletes: 1, insert: "e\u0301ü" });
  });

  test("letters typed while a paste is under way are pasted together", async () => {
    const p = phone();
    p.edit(() => "x");
    p.edit((typed) => typed + "п");
    await Bun.sleep(1);
    for (const char of "риве") p.edit((typed) => typed + char);
    p.edit((typed) => typed.slice(0, -1));
    p.edit((typed) => typed + "е");
    p.edit((typed) => typed + "т");
    await Bun.sleep(150);
    expect(p.text).toBe("xпривет");
    expect(p.pasted).toEqual(["xп", "xпривет"]);
  });

  test("letters replaced by Backspace and insert (Korean) are pasted together", async () => {
    const p = phone();
    const steps = ["ㅇ", "아", "안", "안ㄴ", "안녀", "안녕"];
    p.edit(() => steps[0]!);
    await Bun.sleep(1);
    for (const step of steps.slice(1)) {
      p.edit((typed) => step.startsWith(typed) ? typed : typed.slice(0, -1));
      p.edit(() => step);
    }
    await Bun.sleep(60);
    expect(p.text).toBe("안녕");
    expect(p.pasted).toEqual(["ㅇ", "안녕"]);
  });

  test("a waiting paste that is deleted again is not pasted, and what it replaced still goes", async () => {
    const p = phone();
    p.edit(() => "abc é");
    await Bun.sleep(1);
    p.edit((typed) => typed + "ü");
    p.edit((typed) => typed.slice(0, -4));
    p.edit((typed) => typed + "d");
    await Bun.sleep(60);
    expect(p.text).toBe("abd");
    expect(p.pasted).toEqual(["abc é"]);
    expect(p.failures).toBe(0);
    p.edit((typed) => typed + "!");
    expect(p.text).toBe("abd!");
  });

  test("the first of several Backspaces before a paste gets a head start, and a tap then stops the rest", async () => {
    for (const tapped of [false, true]) {
      const log: string[] = [];
      const sender = createEditSender({
        sendKey: (type, usage) => { if (type === "down") log.push(usage === BACKSPACE ? "del" : "key"); },
        async paste(text, _isCurrent, beforeInsert) {
          const go = await beforeInsert();
          if (go) log.push(text);
          return go;
        },
        onPasteFailed: () => log.push("failed"),
        settleMs: 1,
        backspaceGapMs: 20,
      });
      sender.edit({ deletes: 3, insert: "hi!é" });
      await Bun.sleep(5);
      expect(log).toEqual(["del"]);
      if (tapped) {
        sender.cancel();
        sender.edit({ deletes: 0, insert: "x" });
      }
      await Bun.sleep(40);
      expect(log).toEqual(tapped ? ["del", "key"] : ["del", "del", "del", "hi!é"]);
    }
  });

  test("a key right after a tap does not cancel a paste iOS is still doing", async () => {
    const p = phone();
    p.edit(() => "caf");
    p.edit(() => "café");
    while (p.pasted.length === 0) await Bun.sleep(0);
    p.caretMoved();
    p.caretMoved();
    p.edit(() => "x");
    // The simulated field fails the test if a key arrives too early.
    await Bun.sleep(40);
    expect(p.text).toBe("caféx");
    p.edit((typed) => typed + "y");
    expect(p.text).toBe("caféxy");
  });

  test("text pasted on purpose is not joined to the letters before it", async () => {
    const p = phone();
    p.edit(() => "é");
    p.paste("ü");
    p.edit(() => "ö");
    await Bun.sleep(100);
    expect(p.pasted).toEqual(["é", "ü", "ö"]);
  });
});
