/**
 * Turns the fingers on a surface into input frames.
 *
 * One finger travels as a single-touch frame. Once a second joins, every
 * frame carries the full set of contacts still down (`touches`) until the last
 * one lifts. A finger that joins or leaves must not lift the others: iOS would
 * see a tap and a new gesture, not a pinch (a hand's fingers never land in the
 * same instant).
 *
 * Browsers can report one hand movement as an event per finger: pointer events
 * always do, and so do iOS Safari's touch events when the fingers do not reach
 * the phone at the very same moment. Sent as they come, the guest sees one
 * finger hold still while the other moves, over and over: Maps then pans or
 * spins on a two-finger tilt. So a move waits for the other moving fingers.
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

/**
 * How long a finger's last move waits when nothing follows it. Only a hand that
 * stops right there sees this: otherwise the next event sends the move.
 */
const MOVE_WAIT_MS = 50;

type Contact = ContactPoint & { id: number; edge?: number };

export class TouchContacts {
  /** By the browser's identifier, in the order they went down. */
  private readonly contacts = new Map<number, Contact>();
  private multi = false;
  private pair = { x1: 0, y1: 0, x2: 0, y2: 0 };
  /** Fingers of a multi-touch whose latest move is not sent yet. */
  private readonly moved = new Set<number>();
  /** Fingers a move was sent without; nothing waits for these until they move. */
  private readonly still = new Set<number>();
  private movedAt?: number;
  private moveTimer?: ReturnType<typeof setTimeout>;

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
    this.flushMoves();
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
    const known = [...moves].filter(([key]) => this.contacts.has(key));
    if (known.length === 0) return;
    // Reported again before the others: they are not moving along.
    const passed = this.multi && known.some(([key]) => this.moved.has(key));
    for (const [key, { x, y }] of known) {
      const contact = Object.assign(this.contacts.get(key)!, { x, y });
      if (!this.multi) this.sendSingle("move", contact, t);
      else {
        this.moved.add(key);
        this.still.delete(key);
      }
    }
    if (!this.multi) return;
    this.movedAt = t;
    if (passed || [...this.contacts.keys()].every((key) => this.moved.has(key) || this.still.has(key))) this.flushMoves();
    else this.moveTimer ??= setTimeout(() => this.flushMoves(), MOVE_WAIT_MS);
  }

  private flushMoves(): void {
    clearTimeout(this.moveTimer);
    this.moveTimer = undefined;
    if (this.moved.size === 0) return;
    for (const key of this.contacts.keys()) if (!this.moved.has(key)) this.still.add(key);
    this.moved.clear();
    this.sendMulti(this.movedAt);
  }

  /** Lift fingers where they last were. */
  lift(keys: Iterable<number>, t?: number): void {
    const leaving = [...keys].filter((key) => this.contacts.has(key));
    if (leaving.length > 0) this.flushMoves();
    let lifted: Contact | undefined;
    for (const key of leaving) {
      lifted = this.contacts.get(key);
      this.contacts.delete(key);
      this.still.delete(key);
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
