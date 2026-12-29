/**
 * Turns the fingers on a surface into input frames.
 *
 * One finger travels as a single-touch frame. Once a second joins, every
 * frame carries the full set of contacts still down (`touches`) until the last
 * one lifts. A finger that joins or leaves must not lift the others: iOS would
 * see a tap and a new gesture, not a pinch (a hand's fingers never land in the
 * same instant).
 */

export type ContactPoint = { x: number; y: number };

export type SingleTouch = ContactPoint & {
  type: "begin" | "move" | "end";
  /** Set while a drag belongs to a system edge gesture. */
  edge?: number;
  /** Event time in ms, so the server can restore the gesture's pace. */
  t?: number;
};

export type MultiTouch = {
  /**
   * State of the `x1…y2` pair, for servers that predate `touches`: "end" once
   * fewer than two fingers are down.
   */
  type: "begin" | "move" | "end";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Every contact down after this frame. `id` is stable from down to lift. */
  touches?: Array<ContactPoint & { id: number }>;
  t?: number;
};

/** The simulator's digitizer tracks one hand. */
export const MAX_CONTACTS = 5;

type Contact = ContactPoint & { id: number; edge?: number };

export class TouchContacts {
  /** By the browser's identifier, in the order they went down. */
  private readonly contacts = new Map<number, Contact>();
  private multi = false;
  private pair = { x1: 0, y1: 0, x2: 0, y2: 0 };

  constructor(private readonly send: {
    single: (touch: SingleTouch) => void;
    multi: (touch: MultiTouch) => void;
  }) {}

  get points(): ContactPoint[] {
    return [...this.contacts.values()].map(({ x, y }) => ({ x, y }));
  }

  /** The point `key` was last at, or undefined when it is not down. */
  get(key: number): (ContactPoint & { edge?: number }) | undefined {
    return this.contacts.get(key);
  }

  press(key: number, point: ContactPoint & { edge?: number }, t?: number): void {
    if (this.contacts.has(key) || this.contacts.size >= MAX_CONTACTS) return;
    const used = new Set([...this.contacts.values()].map((contact) => contact.id));
    let id = 1;
    while (used.has(id)) id++;
    const contact: Contact = { ...point, id };
    this.contacts.set(key, contact);
    if (this.contacts.size === 1 && !this.multi) this.sendSingle("begin", contact, t);
    else {
      this.multi = true;
      this.sendMulti(t);
    }
  }

  move(moves: Iterable<readonly [key: number, point: ContactPoint]>, t?: number): void {
    let moved: Contact | undefined;
    for (const [key, { x, y }] of moves) {
      const contact = this.contacts.get(key);
      if (contact) moved = Object.assign(contact, { x, y });
    }
    if (!moved) return;
    if (this.multi) this.sendMulti(t);
    else this.sendSingle("move", moved, t);
  }

  /** Lift fingers where they last were. */
  lift(keys: Iterable<number>, t?: number): void {
    let lifted: Contact | undefined;
    for (const key of [...keys]) {
      lifted = this.contacts.get(key) ?? lifted;
      this.contacts.delete(key);
    }
    if (!lifted) return;
    if (this.multi) this.sendMulti(t);
    else this.sendSingle("end", lifted, t);
    if (this.contacts.size === 0) this.multi = false;
  }

  /** Lift every finger not in `keys`, including any whose lift was never reported. */
  liftOthers(keys: Iterable<number>, t?: number): void {
    const down = new Set(keys);
    this.lift([...this.contacts.keys()].filter((key) => !down.has(key)), t);
  }

  private sendSingle(type: SingleTouch["type"], { id: _id, ...point }: Contact, t?: number): void {
    this.send.single({ type, ...point, ...(t === undefined ? {} : { t }) });
  }

  private sendMulti(t?: number): void {
    const [a, b] = this.contacts.values();
    this.pair = {
      x1: a?.x ?? this.pair.x1,
      y1: a?.y ?? this.pair.y1,
      x2: b?.x ?? this.pair.x2,
      y2: b?.y ?? this.pair.y2,
    };
    this.send.multi({
      // Never "begin": the first finger already began this gesture.
      type: b ? "move" : "end",
      ...this.pair,
      touches: [...this.contacts.values()].map(({ id, x, y }) => ({ id, x, y })),
      ...(t === undefined ? {} : { t }),
    });
  }
}
