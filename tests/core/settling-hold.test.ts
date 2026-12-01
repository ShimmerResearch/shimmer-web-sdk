import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettlingHold } from '../../src/core/SettlingHold.js';
import { ESTIMATE_WINDOW_MS, StreamTimeline, TICKS_PER_MS } from '../../src/core/StreamTimeline.js';

/**
 * The hold a client puts between a Shimmer3's estimated timeline and its
 * frame handler (DEV-1646): nothing given out until the stream is placed, then
 * everything at once, moved and in order.
 */

const U0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MID = 1_000_020;
const C0 = 5000;
const PERIOD_TICKS = 640;
const PERIOD_MS = PERIOD_TICKS / TICKS_PER_MS;
const sampled = (n: number): number => 1_000_100 + n * PERIOD_MS;
const truth = (n: number): number => U0 + (sampled(n) - MID);

interface Frame {
  n: number;
  unixMs: number;
}

/** A timeline anchored by a Shimmer3 clock read, a hold, and what it gave out. */
function rig(give?: (f: Frame, shiftMs: number) => boolean) {
  const timeline = new StreamTimeline();
  timeline.anchorToRwc(BigInt(Math.round(U0 * TICKS_PER_MS)), MID, {
    rttMs: 40,
    aligned: false,
  });
  const out: Frame[] = [];
  const errors: unknown[] = [];
  let now = 0;
  const hold = new SettlingHold<Frame>(
    timeline,
    give ??
      ((f, shiftMs) => {
        out.push({ n: f.n, unixMs: f.unixMs + shiftMs });
        return true;
      }),
    { now: () => now, onError: (e) => errors.push(e) },
  );
  /** Sample n arriving `delay` ms after it was taken. */
  const arrive = (n: number, delay: number): boolean => {
    now = sampled(n) + delay;
    const s = timeline.stamp(C0 + n * PERIOD_TICKS, now);
    return hold.offer({ n, unixMs: s.unixMs! }, s);
  };
  return { timeline, hold, out, errors, arrive };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SettlingHold', () => {
  it('gives nothing out until the window closes, then all of it, moved and in order', () => {
    const { hold, out, arrive } = rig();
    [60, 45, 45, 5, 20].forEach((delay, n) => arrive(n, delay));
    expect(out).toEqual([]);
    expect(hold.size).toBe(5);

    // The sample that closes the window goes out last of the held ones.
    arrive(30, 30);
    expect(hold.size).toBe(0);
    expect(out.map((f) => f.n)).toEqual([0, 1, 2, 3, 4, 30]);
    for (const f of out) expect(f.unixMs).toBeCloseTo(truth(f.n) + 5, 3);

    // Placed, the rest pass straight through.
    arrive(31, 70);
    expect(out.at(-1)!.n).toBe(31);
    expect(out.at(-1)!.unixMs).toBeCloseTo(truth(31) + 5, 3);
  });

  it('gives them out when the window falls due with no sample to close it', () => {
    vi.useFakeTimers();
    const { hold, out, arrive, timeline } = rig();
    arrive(0, 50);
    arrive(1, 10);
    // A slow stream, or one that stopped arriving: nothing comes to close it.
    vi.advanceTimersByTime(ESTIMATE_WINDOW_MS - 20);
    expect(out).toEqual([]);
    vi.advanceTimersByTime(ESTIMATE_WINDOW_MS);
    expect(hold.size).toBe(0);
    expect(timeline.settling).toBe(false);
    expect(out.map((f) => f.n)).toEqual([0, 1]);
    for (const f of out) expect(f.unixMs).toBeCloseTo(truth(f.n) + 10, 3);
  });

  it('gives them out early on release - a stop, a lost link, or a reply in the stream', () => {
    vi.useFakeTimers();
    const { hold, out, arrive, timeline } = rig();
    arrive(0, 50);
    arrive(1, 10);
    arrive(2, 30);
    expect(hold.release()).toBe(true);
    expect(timeline.settling).toBe(false);
    expect(out.map((f) => f.n)).toEqual([0, 1, 2]);
    for (const f of out) expect(f.unixMs).toBeCloseTo(truth(f.n) + 10, 3);
    // And the timer it had set does nothing more.
    vi.advanceTimersByTime(2 * ESTIMATE_WINDOW_MS);
    expect(out).toHaveLength(3);
  });

  it('does nothing on release when nothing is held, and leaves a window open', () => {
    const { hold, timeline, arrive, out } = rig();
    expect(hold.release()).toBe(true);
    expect(timeline.settling).toBe(false);
    arrive(0, 50);
    expect(timeline.settling).toBe(true);
    expect(out).toEqual([]);
  });

  it('passes every frame straight through when the timeline does not settle', () => {
    const timeline = new StreamTimeline();
    timeline.anchorToRwc(BigInt(Math.round(U0 * TICKS_PER_MS)), MID, { aligned: true });
    const out: number[] = [];
    const hold = new SettlingHold<number>(timeline, (n) => {
      out.push(n);
      return true;
    });
    for (let n = 0; n < 3; n++) {
      hold.offer(n, timeline.stamp(C0 + n * PERIOD_TICKS, sampled(n) + 60));
    }
    expect(out).toEqual([0, 1, 2]);
    expect(hold.size).toBe(0);
  });

  it('stops giving out when a handler ends the link, and drops the rest', () => {
    const seen: number[] = [];
    // The handler for frame 1 ends the link.
    const { hold, arrive } = rig((f) => {
      seen.push(f.n);
      return f.n !== 1;
    });
    arrive(0, 50);
    arrive(1, 10);
    arrive(2, 30);
    expect(hold.release()).toBe(false);
    expect(seen).toEqual([0, 1]);
    expect(hold.size).toBe(0);
  });

  it('is not reordered or repeated by a release from inside a handler', () => {
    // A frame handler that stops the stream, which releases the hold again.
    const ref: { hold?: SettlingHold<Frame> } = {};
    const seen: number[] = [];
    const r = rig((f) => {
      seen.push(f.n);
      if (f.n === 0) ref.hold!.release();
      return true;
    });
    ref.hold = r.hold;
    r.arrive(0, 50);
    r.arrive(1, 10);
    r.arrive(2, 30);
    r.hold.release();
    expect(seen).toEqual([0, 1, 2]);
  });

  it('reports a handler that throws from the timer, and keeps the rest correct', () => {
    vi.useFakeTimers();
    const seen: Frame[] = [];
    let throwOnce = true;
    const r = rig((f, shiftMs) => {
      if (f.n === 1 && throwOnce) {
        throwOnce = false;
        throw new Error('handler failed');
      }
      seen.push({ n: f.n, unixMs: f.unixMs + shiftMs });
      return true;
    });
    r.arrive(0, 50);
    r.arrive(1, 10);
    r.arrive(2, 30);
    vi.advanceTimersByTime(2 * ESTIMATE_WINDOW_MS);
    expect(r.errors).toHaveLength(1);
    expect(seen.map((f) => f.n)).toEqual([0]);
    // What was left goes out with the next release, moved as the first was.
    r.hold.release();
    expect(seen.map((f) => f.n)).toEqual([0, 2]);
    for (const f of seen) expect(f.unixMs).toBeCloseTo(truth(f.n) + 10, 3);
  });

  it('keeps order when the timeline is re-anchored mid-window', () => {
    // A clock write while streaming places the window first; the next frame
    // is not provisional, and goes out behind the held ones.
    const { hold, out, arrive, timeline } = rig();
    arrive(0, 50);
    arrive(1, 10);
    timeline.clearAnchor();
    arrive(2, 10);
    expect(out.map((f) => f.n)).toEqual([0, 1, 2]);
    expect(out[0].unixMs).toBeCloseTo(truth(0) + 10, 3);
    expect(out[1].unixMs).toBeCloseTo(truth(1) + 10, 3);
    expect(hold.size).toBe(0);
  });
});
