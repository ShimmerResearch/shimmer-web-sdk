import type { StreamStamp, StreamTimeline } from './StreamTimeline.js';

/** Options for {@link SettlingHold}. */
export interface SettlingHoldOptions {
  /**
   * The host clock, in the same milliseconds the samples were stamped with.
   * Default `Date.now`.
   */
  now?: () => number;
  /**
   * Called with whatever a give-out threw when the window's timer, rather than
   * a caller, gave the held samples out. A caller's own {@link
   * SettlingHold.release} and {@link SettlingHold.offer} let it propagate.
   */
  onError?: (err: unknown) => void;
}

interface Held<T> {
  item: T;
  /** `null` while the anchor is still being placed; then the shift it owes. */
  shiftMs: number | null;
}

/**
 * Holds a stream's samples while its estimated anchor settles, then gives them
 * out together, moved by the difference and in the order they came.
 *
 * A Shimmer3's stream is placed on the wall clock by the packet with the least
 * delay in its first `ESTIMATE_WINDOW_MS` (500 ms) of arrivals, so until that
 * window has closed every sample's time is the first packet's guess, tens of
 * milliseconds late (see {@link StreamTimeline}). Giving those samples out as
 * they come and correcting the rest later would step the stream's wall-clock
 * time backwards at the half-second mark; this holds them instead, as
 * shimmer-host-core does. A host notices only that the first half-second of a
 * Shimmer3 stream after a clock read arrives as one burst, about half a second
 * late. Every other stream passes straight through.
 *
 * Held samples are given out:
 * - when a sample arrives at or past the window's end, that sample last;
 * - when the window's end falls due with no sample to close it (a timer);
 * - when the owner calls {@link release}: before it gives out anything else
 *   that came in the stream, such as a status or an event record, so their
 *   order is kept; and when the stream stops or the link is lost.
 *
 * @typeParam T What is held — a decoded frame, typically.
 */
export class SettlingHold<T> {
  private _held: Held<T>[] = [];
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _releasing = false;
  private readonly _now: () => number;
  private readonly _onError: ((err: unknown) => void) | undefined;

  /**
   * @param _timeline The timeline the samples are stamped by.
   * @param _give Gives one item out, moved by `shiftMs` (0 for an item that
   *   was never provisional). Returns false to give out no more — when what it
   *   called ended the link the items came over — and the rest are dropped,
   *   as the old link's undecoded bytes are.
   */
  constructor(
    private readonly _timeline: StreamTimeline,
    private readonly _give: (item: T, shiftMs: number) => boolean,
    opts: SettlingHoldOptions = {},
  ) {
    // Looked up at each call, not captured: a host (or a test) may replace Date.now later.
    this._now = opts.now ?? (() => Date.now());
    this._onError = opts.onError;
  }

  /** How many items are held. */
  get size(): number {
    return this._held.length;
  }

  /**
   * Pass one stamped item on: given out at once unless its stamp is
   * {@link StreamStamp.provisional}, in which case it is held until the
   * timeline is placed.
   *
   * @returns false when a give-out asked for no more (see the constructor).
   */
  offer(item: T, stamp: Pick<StreamStamp, 'provisional'>): boolean {
    if (stamp.provisional) {
      this._held.push({ item, shiftMs: null });
      // The sample that closes the window is the last one held.
      if (!this._timeline.settling) return this.release();
      this._arm();
      return true;
    }
    /* Never ahead of what is held. Only a timeline the owner re-anchored or
       reset mid-window leaves items held behind a sample that is not
       provisional; they go first. */
    if (this._held.length > 0 || this._releasing) {
      this._held.push({ item, shiftMs: 0 });
      return this.release();
    }
    return this._give(item, 0);
  }

  /**
   * Give out everything held: the timeline is placed now, by the fastest
   * packet so far, if its window is still open.
   *
   * Safe to call at any time, including from inside a give-out and with
   * nothing held — then it does nothing, and leaves an open window open.
   *
   * @returns false when a give-out asked for no more.
   */
  release(): boolean {
    this._disarm();
    if (this._held.length === 0) return true;
    /* Every item held so far takes this shift, so a give-out that throws
       leaves the rest correct for whichever release comes next. */
    const shift = this._timeline.settle();
    for (const h of this._held) if (h.shiftMs === null) h.shiftMs = shift;
    // A release from inside a give-out leaves the giving to the one running.
    if (this._releasing) return true;
    this._releasing = true;
    try {
      while (this._held.length > 0) {
        const h = this._held.shift()!;
        if (!this._give(h.item, h.shiftMs ?? 0)) {
          this._held = [];
          return false;
        }
      }
      return true;
    } finally {
      this._releasing = false;
    }
  }

  /** Drop everything held, unseen, and stop the timer. */
  discard(): void {
    this._disarm();
    this._held = [];
  }

  /** Give the held items out when the window falls due, if nothing does first. */
  private _arm(): void {
    if (this._timer !== null) return;
    const due = this._timeline.settleDeadlineHostMs;
    if (due === null) return;
    this._timer = setTimeout(
      () => {
        this._timer = null;
        try {
          this.release();
        } catch (err) {
          this._onError?.(err);
        }
      },
      Math.max(0, due - this._now()),
    );
  }

  private _disarm(): void {
    if (this._timer === null) return;
    clearTimeout(this._timer);
    this._timer = null;
  }
}
