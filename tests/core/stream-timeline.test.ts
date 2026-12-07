import { describe, expect, it } from 'vitest';
import {
  ESTIMATE_WINDOW_MS,
  StreamTimeline,
  TICKS_PER_MS,
  TICKS_PER_SECOND,
  reorderWindowTicks,
} from '../../src/core/StreamTimeline.js';

const MOD24 = 2 ** 24;
const MOD16 = 2 ** 16;

describe('constants', () => {
  it('are the firmware’s own', () => {
    expect(TICKS_PER_SECOND).toBe(32768);
    expect(TICKS_PER_MS).toBeCloseTo(32.768, 12);
  });
});

describe('unwrapping', () => {
  it('passes the first sample through unchanged', () => {
    const t = new StreamTimeline();
    expect(t.stamp(1000).unwrappedTicks).toBe(1000);
    // deviceMs is not zeroed at stream start — it begins where the counter is.
    expect(t.stamp(1000).deviceMs).toBeCloseTo(1000 / TICKS_PER_MS, 9);
  });

  it('adds a modulo when the 24-bit counter wraps', () => {
    const t = new StreamTimeline();
    t.stamp(MOD24 - 640);
    const after = t.stamp(0); // 640 ticks later, across the boundary
    expect(after.unwrappedTicks).toBe(MOD24);
    expect(t.state.wraps).toBe(1);
  });

  it('adds a modulo when the 16-bit counter wraps', () => {
    // Older Shimmer3 firmware: the whole modulo is two seconds.
    const t = new StreamTimeline({ timestampBits: 16 });
    t.stamp(MOD16 - 100);
    expect(t.stamp(28).unwrappedTicks).toBe(MOD16 + 28);
  });

  it('treats a small backwards step as a reordered packet, not a wrap', () => {
    // The Java driver's rule adds a whole modulo here, permanently — 512 s of
    // error from one duplicated packet.
    const t = new StreamTimeline();
    t.stamp(100_000);
    const back = t.stamp(99_000);
    expect(back.unwrappedTicks).toBe(99_000);
    expect(t.state.wraps).toBe(0);
    // And the timeline recovers: the next in-order sample is where it should be.
    expect(t.stamp(101_000).unwrappedTicks).toBe(101_000);
  });

  it('stays monotonic across a wrap for a run of samples', () => {
    const t = new StreamTimeline();
    let previous = -1;
    for (let i = 0; i < 40; i++) {
      const raw = (MOD24 - 20 * 640 + i * 640) % MOD24;
      const { unwrappedTicks } = t.stamp(raw);
      expect(unwrappedTicks).toBeGreaterThan(previous);
      previous = unwrappedTicks;
    }
    expect(t.state.wraps).toBe(1);
  });

  it('recovers whole wraps that went by unseen, using the host clock', () => {
    // A 16-bit counter wraps every 2 s, so a 5 s gap hides two whole wraps and
    // the counter alone cannot say how many. The host clock can.
    const t = new StreamTimeline({ timestampBits: 16 });
    t.stamp(1000, 1_000_000);
    const after = t.stamp(1500, 1_005_000);
    // 5 s at 32768 Hz is 163840 ticks; the sample's phase is 1500.
    expect(after.unwrappedTicks).toBe(1500 + 2 * MOD16);
    expect(after.deviceMs).toBeCloseTo(after.unwrappedTicks / TICKS_PER_MS, 9);
  });

  it('does not let host jitter invent a wrap inside one modulo', () => {
    const t = new StreamTimeline({ timestampBits: 16 });
    t.stamp(1000, 1_000_000);
    // Host says 100 ms, the counter says 3277 ticks: agreement, no wrap.
    expect(t.stamp(4277, 1_000_100).unwrappedTicks).toBe(4277);
  });

  it('resets the unwrap when the counter width changes', () => {
    const t = new StreamTimeline({ timestampBits: 24 });
    t.stamp(MOD24 - 10);
    t.setTimestampBits(16);
    expect(t.timestampBits).toBe(16);
    expect(t.state.wraps).toBe(0);
    expect(t.stamp(50).unwrappedTicks).toBe(50);
  });
});

describe('the reorder window', () => {
  it('is eight sample periods once the rate is known', () => {
    const t = new StreamTimeline();
    // The fallback, for a timeline nobody has told the rate to.
    expect(t.reorderWindowTicks).toBe(MOD24 / 8);

    t.setSamplingRateHz(51.2);
    expect(t.reorderWindowTicks).toBe(5120); // 8 x 640 ticks
    t.setSamplingRateHz(32768 / 65); // 504.123 Hz, the customer's rate
    expect(t.reorderWindowTicks).toBe(520);

    // And back, so a client that loses its rate does not keep a stale window.
    t.setSamplingRateHz(null);
    expect(t.reorderWindowTicks).toBe(MOD24 / 8);
  });

  it('is clamped, so a very low rate still leaves wraps detectable', () => {
    /* At 1 Hz eight periods is 262144 ticks — four whole 16-bit modulos. A
       window at or above the modulo leaves no backward step large enough to be
       a wrap, and the unwrap would stop counting them entirely. */
    const t = new StreamTimeline({ timestampBits: 16, samplingRateHz: 1 });
    expect(t.reorderWindowTicks).toBe(MOD16 / 8);
    expect(reorderWindowTicks(1, MOD24)).toBe(262144); // unclamped at 24 bits
  });

  it('is recomputed when the counter width changes', () => {
    // The clamp is against the modulo, so the width moves the answer.
    const t = new StreamTimeline({ samplingRateHz: 1 });
    expect(t.reorderWindowTicks).toBe(262144);
    t.setTimestampBits(16);
    expect(t.reorderWindowTicks).toBe(MOD16 / 8);
    // The rate is not a property of the counter width, and is kept.
    t.setTimestampBits(24);
    expect(t.reorderWindowTicks).toBe(262144);
  });

  it('clamps an explicit window too, so a wrap is always detectable', () => {
    /* A window at or above the modulo leaves no backward step large enough to
       be a wrap: the unwrap stops counting them and the recording quietly runs
       short. The derivation has always been clamped; the explicit setter was
       not, so a caller could express the one thing the clamp exists to make
       impossible. */
    const t = new StreamTimeline({ timestampBits: 16, reorderWindowTicks: 100000 });
    expect(t.reorderWindowTicks).toBe(MOD16 / 8);

    t.stamp(65000);
    expect(t.stamp(100).unwrappedTicks).toBe(MOD16 + 100);
    expect(t.state.wraps).toBe(1);

    // And the clamp follows the modulo, not the moment the setter was called.
    const wide = new StreamTimeline({ reorderWindowTicks: 1_000_000 });
    expect(wide.reorderWindowTicks).toBe(1_000_000); // fits at 24 bits
    wide.setTimestampBits(16);
    expect(wide.reorderWindowTicks).toBe(MOD16 / 8);
  });

  it('can be set outright, overriding the rate', () => {
    const t = new StreamTimeline({ samplingRateHz: 51.2, reorderWindowTicks: 0 });
    expect(t.reorderWindowTicks).toBe(0);
    t.setReorderWindowTicks(null);
    expect(t.reorderWindowTicks).toBe(5120);
  });

  it('reads a 0.3 s backward step as a wrap, which the fallback does not', () => {
    /* The discriminator between sizing the window in sample periods and sizing
       it as a fraction of the modulo. Sixteen samples late is not a reorder —
       reordering swaps packets that are adjacent in time — so the honest
       reading is the other one: the counter rolled over during a long dropout.
       An eighth of the modulo is 64 s wide and calls it a reorder, placing the
       sample 0.3 s back and losing the wrap for the rest of the session. */
    const rated = new StreamTimeline({ samplingRateHz: 51.2 });
    rated.stamp(16700000);
    expect(rated.stamp(16690000).unwrappedTicks).toBe(16700000 + (MOD24 - 10000));
    expect(rated.state.wraps).toBe(1);

    const unrated = new StreamTimeline();
    unrated.stamp(16700000);
    expect(unrated.stamp(16690000).unwrappedTicks).toBe(16690000);
    expect(unrated.state.wraps).toBe(0);
  });

  it('does not misread a 1.8 s dropout across the 16-bit counter', () => {
    /* The same defect where it actually bites: the 16-bit modulo is 2 s, so an
       eighth of it is 0.25 s, and every dropout between 1.75 s and 2.0 s reads
       as a reorder. A 1.75 s Bluetooth gap is an ordinary afternoon. */
    const t = new StreamTimeline({ timestampBits: 16, samplingRateHz: 51.2 });
    const lost = Math.round(1.8 * TICKS_PER_SECOND);
    t.stamp(60000);
    expect(t.stamp((60000 + lost) % MOD16).unwrappedTicks).toBe(60000 + lost);
    expect(t.state.wraps).toBe(1);
  });

  it('still reads a wrap after heavy loss as a wrap', () => {
    // Forward motion is the DEFAULT. However much was lost, the counter still
    // rolled over — a rule that defaults to "corrupt" fails exactly here.
    const t = new StreamTimeline({ samplingRateHz: 51.2 });
    t.stamp(16000000);
    expect(t.stamp(100).unwrappedTicks).toBe(MOD24 + 100);
  });

  it('places a zero inside the window rather than rejecting it, but only a real window', () => {
    /* Order of the two tests: a reorder is judged first, so a zero within a
       window of an origin is placed where it was taken. That is the order
       every Shimmer host API uses, and at 520 ticks the cost of choosing
       wrongly is 16 ms.

       It does not extend to the rate-unknown fallback. At an eighth of the
       modulo the same rule would read an unstamped record up to 64 s past an
       origin as a packet 64 s late, place it 64 s early and call it valid —
       worse than either answer it is choosing between. */
    const rated = new StreamTimeline({ samplingRateHz: 32768 / 65 });
    rated.stamp(300);
    rated.stamp(365);
    const placed = rated.stamp(0);
    expect(placed.invalid).toBe(false);
    expect(placed.unwrappedTicks).toBe(0);

    const unrated = new StreamTimeline();
    unrated.stamp(300);
    unrated.stamp(365);
    const rejected = unrated.stamp(0);
    expect(rejected.invalid).toBe(true);
    expect(rejected.unwrappedTicks).toBe(365);
  });

  it('does not let a packet late from before a wrap boundary cost two modulos', () => {
    /* Why the rule is stated on the MODULAR forward distance and not on a
       comparison of unwrapped values. This packet's candidate is ABOVE its
       predecessor, so a comparison accepts it as forward motion of nearly a
       whole modulo — and then reads the next real sample as a second wrap. */
    const t = new StreamTimeline({ samplingRateHz: 32768 / 65 });
    const got = [MOD24 - 10, 5, MOD24 - 10, 70].map((r) => t.stamp(r).unwrappedTicks);
    expect(got).toEqual([MOD24 - 10, MOD24 + 5, MOD24 - 10, MOD24 + 70]);
    expect(t.state.wraps).toBe(1);
  });
});

describe('unwrapping — cases an adversarial review found', () => {
  it('reads a long forward gap on the 16-bit counter as forward, not backwards', () => {
    /* The 16-bit modulo is 2 s, so a single missed Bluetooth window is a
       forward step of more than half of it. Splitting forward from backwards
       at half the modulo called that a reordered packet and placed the sample
       almost 2 s EARLY, taking the unwrapped value negative. */
    const t = new StreamTimeline({ timestampBits: 16 });
    const host = 1_700_000_000_000;
    t.stamp(1000, host);
    const after = t.stamp(40000, host); // one burst: the same host timestamp
    expect(after.unwrappedTicks).toBe(40000);
    expect(after.deviceMs).toBeGreaterThan(0);
  });

  it('still reads a step of a few sample periods as a reordered packet', () => {
    // What the guard is actually for: at 51.2 Hz a swap of adjacent packets is
    // 640 ticks, and must not add a whole modulo.
    const t = new StreamTimeline({ timestampBits: 16 });
    t.stamp(40640);
    expect(t.stamp(40000).unwrappedTicks).toBe(40000);
    expect(t.state.wraps).toBe(0);
  });

  it('never lets the session wrap count fall', () => {
    /* `wraps` describes the session, not the last sample. Recomputing it from
       each sample let a reordered packet arriving just after a boundary
       un-count a crossing that really happened. */
    const t = new StreamTimeline();
    t.stamp(MOD24 - 10);
    t.stamp(5);
    expect(t.state.wraps).toBe(1);
    t.stamp(MOD24 - 10); // the duplicate that arrives late
    expect(t.state.wraps).toBe(1);
  });

  it('reports a sample behind its predecessor at the position it holds', () => {
    // Not monotonic, on purpose: a late packet is placed when it was taken.
    const t = new StreamTimeline();
    t.stamp(100000);
    expect(t.stamp(99000).unwrappedTicks).toBe(99000);
  });
});

/**
 * A record whose counter field is exactly zero is one the firmware published
 * without stamping — LogAndStream v1.00.x–1.01.003 could do it under SD write
 * back-pressure. Read as a roll-over it costs a clean 512 s, which is how a
 * customer's 9 minute 30 second recording imported as 43 minutes 38.
 *
 * Mirrors API_00009_TimestampUnwrapTest in the Java driver and
 * TimestampUnwrapTest in the C# API. All five host implementations read the
 * same wire format, so they have to agree on it.
 */
describe('invalid zero timestamps', () => {
  it('rejects an exact zero arriving from mid-range', () => {
    const t = new StreamTimeline();
    t.stamp(7406506);
    const bad = t.stamp(0);

    expect(bad.invalid).toBe(true);
    expect(bad.unwrappedTicks).toBe(7406506); // the timeline holds where it was
    expect(t.state.wraps).toBe(0); // and no wrap may be counted for it
  });

  it('accepts a wrap that genuinely lands on zero', () => {
    // The counter simply reached its last tick. What separates this from an
    // invalid record is where it came from.
    const t = new StreamTimeline();
    t.stamp(MOD24 - 100);
    const after = t.stamp(0);

    expect(after.invalid).toBe(false);
    expect(after.unwrappedTicks).toBe(MOD24);
    expect(t.state.wraps).toBe(1);
  });

  it('accepts a zero at the window boundary and rejects one just past it', () => {
    const inside = new StreamTimeline();
    inside.stamp(MOD24 - TICKS_PER_SECOND);
    expect(inside.stamp(0).invalid).toBe(false);

    const outside = new StreamTimeline();
    outside.stamp(MOD24 - TICKS_PER_SECOND - 1);
    expect(outside.stamp(0).invalid).toBe(true);
  });

  it('does not let a rejection cascade', () => {
    const t = new StreamTimeline();
    t.stamp(7406506);
    t.stamp(0);
    const next = t.stamp(7406571); // one sample period on, at 504.123 Hz

    expect(next.invalid).toBe(false);
    expect(next.unwrappedTicks).toBe(7406571);
    expect(t.state.wraps).toBe(0);
  });

  it('spans the customer signature in 455 ticks, not 512 seconds', () => {
    // The exact sequence recovered from their file, either side of one of its
    // four bad records.
    const t = new StreamTimeline();
    const first = t.stamp(7406116).unwrappedTicks;
    let rejected = 0;
    let last = first;
    for (const raw of [7406506, 0, 7406571]) {
      const st = t.stamp(raw);
      if (st.invalid) rejected += 1;
      else last = st.unwrappedTicks;
    }

    expect(rejected).toBe(1);
    expect(last - first).toBe(455);
    expect((last - first) / TICKS_PER_SECOND).toBeCloseTo(0.0139, 4);
  });

  it('leaves a whole recording the length it was recorded at', () => {
    const t = new StreamTimeline();
    const period = 65; // 32768 / 65 = 504.123 Hz
    const start = 1_000_000;
    let ticks = start;
    let samples = 0;
    let last = start;

    for (let i = 0; i < 800; i += 1) {
      if (i > 0 && i % 200 === 0) {
        expect(t.stamp(0).invalid).toBe(true); // a bad record every 200 samples
      }
      last = t.stamp(ticks).unwrappedTicks;
      samples += 1;
      ticks += period;
    }

    expect(t.state.wraps).toBe(0);
    expect(last - start).toBe((samples - 1) * period);
  });

  it('holds the host clock too, so a missed wrap is still recovered', () => {
    // Recovering a wrap that went by unseen means comparing elapsed host time
    // against the counter, and the elapsed time has to run from the last
    // sample the device actually stamped. Were a rejected packet to advance
    // the host reference, the gap would be measured from it instead and this
    // sample would land a whole modulo early.
    const t = new StreamTimeline();
    t.stamp(1_000_000, 0);
    t.stamp(0, 599_000); // rejected, late in a 600 s gap

    // 600 s on: past one whole modulo, so the counter alone cannot say so.
    const after = t.stamp(3_883_584, 600_000);
    expect(after.invalid).toBe(false);
    expect(after.unwrappedTicks).toBe(1_000_000 + 600 * TICKS_PER_SECOND);
    expect(t.state.wraps).toBe(1);
  });

  it('leaves the 16-bit counter alone', () => {
    // Its whole range is 2 s, so a stall really can cross it and a drop to
    // zero from anywhere is a wrap.
    const t = new StreamTimeline({ timestampBits: 16 });
    t.stamp(30000);
    const after = t.stamp(0);

    expect(after.invalid).toBe(false);
    expect(after.unwrappedTicks).toBe(MOD16);
    expect(t.state.wraps).toBe(1);
  });

  it('accepts a zero as the first sample of a stream', () => {
    const t = new StreamTimeline();
    const first = t.stamp(0);

    expect(first.invalid).toBe(false); // nothing precedes it to contradict it
    expect(first.unwrappedTicks).toBe(0);
  });

  it('still reads a non-zero backward step as a reorder or a wrap', () => {
    // Only an exact zero is exempt.
    const t = new StreamTimeline();
    t.stamp(7406506);
    const after = t.stamp(1);

    expect(after.invalid).toBe(false);
    expect(after.unwrappedTicks).toBe(MOD24 + 1);
    expect(t.state.wraps).toBe(1);
  });

  it('will not bind a pending anchor to a packet with no timestamp', () => {
    const t = new StreamTimeline();
    t.stamp(7406506, 1_000_000);
    t.anchorToHost(1_000_002);

    const bad = t.stamp(0, 1_000_002);
    expect(bad.invalid).toBe(true);
    expect(bad.unixMs).toBeNull();
    expect(t.anchored).toBe(false); // still waiting for a sample to bind to

    // The next real sample takes it instead, and the anchor's origin is that
    // sample's tick value rather than the held one.
    const good = t.stamp(7406571, 1_000_004);
    expect(good.invalid).toBe(false);
    expect(t.anchored).toBe(true);
    expect(good.unixMs).toBe(t.state.anchorUnixMs);
    expect(t.state.source).toBe('host');
  });

  it('reports an anchored invalid sample at the held time, not at a new one', () => {
    const t = new StreamTimeline();
    t.anchorToHost(1_000_000);
    const good = t.stamp(7406506, 1_000_000);
    const bad = t.stamp(0, 1_000_002);

    expect(bad.invalid).toBe(true);
    expect(bad.unixMs).toBe(good.unixMs);
    expect(bad.source).toBe('host');
  });
});

describe('rwc-aligned anchoring (Shimmer3R)', () => {
  /** 2026-09-09T12:00:00Z as a tick count, the shape GET_RWC returns. */
  const unixMs = Date.UTC(2026, 8, 9, 12, 0, 0);
  const rwcTicks = BigInt(Math.round(unixMs * TICKS_PER_MS));

  it('places a sample exactly, because the stream carries the clock’s own bits', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { rttMs: 40, aligned: true });
    // The next sample's counter value is the low 24 bits of that same clock.
    const low = Number(rwcTicks % BigInt(MOD24));
    const s = t.stamp(low, 1_000_000);
    expect(s.source).toBe('rwc-aligned');
    expect(s.unixMs).toBeCloseTo(unixMs, 3);
    // Exact: an aligned anchor does not depend on when the reply was composed.
    expect(t.state.anchorUncertaintyMs).toBe(0);
  });

  it('picks the right wrap however stale the anchor is', () => {
    // 700 seconds after the reading — more than one whole 512 s wrap — the
    // counter's phase is ambiguous, and elapsed host time resolves it.
    for (const elapsedSec of [0, 300, 700, 1500]) {
      const t = new StreamTimeline();
      t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
      const laterTicks = rwcTicks + BigInt(Math.round(elapsedSec * TICKS_PER_SECOND));
      const low = Number(laterTicks % BigInt(MOD24));
      const s = t.stamp(low, 1_000_000 + elapsedSec * 1000);
      expect(s.unixMs, `elapsed ${elapsedSec}s`).toBeCloseTo(unixMs + elapsedSec * 1000, 3);
    }
  });

  it('carries later samples forward on the device’s own clock', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
    const low = Number(rwcTicks % BigInt(MOD24));
    t.stamp(low, 1_000_000);
    // 640 ticks on = 19.53 ms, whatever the host clock claims meanwhile.
    const next = t.stamp((low + 640) % MOD24, 1_000_999);
    expect(next.unixMs).toBeCloseTo(unixMs + 640 / TICKS_PER_MS, 3);
  });

  it('reports the device-minus-host skew it found', () => {
    const t = new StreamTimeline();
    // The host is a full second behind the sensor.
    const hostMs = unixMs - 1000;
    t.anchorToRwc(rwcTicks, hostMs, { aligned: true });
    t.stamp(Number(rwcTicks % BigInt(MOD24)), hostMs);
    expect(t.state.skewMs).toBeCloseTo(1000, 0);
  });

  // DEV-1693. The skew is the clock read's offset: the device's clock at the
  // read less the host clock at the read's midpoint. Until 0.5.45 an aligned
  // anchor reported the bound sample's Unix time less its arrival, which a
  // packet's delay on the link made smaller by that delay.
  it('keeps the skew at the read’s offset when the first sample arrives late', () => {
    const hostMs = unixMs - 1000; // host a second behind the sensor
    const low = Number(rwcTicks % BigInt(MOD24));
    for (const delayMs of [0, 15, 40, 250]) {
      // A sample taken at the read, arriving delayMs later.
      const t = new StreamTimeline();
      t.anchorToRwc(rwcTicks, hostMs, { aligned: true });
      const s = t.stamp(low, hostMs + delayMs);
      expect(s.unixMs, `delay ${delayMs}`).toBeCloseTo(unixMs, 3);
      expect(t.state.skewMs, `delay ${delayMs}`).toBeCloseTo(1000, 6);
    }
    // A sample taken 100 ms after the read, arriving 40 ms after that.
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, hostMs, { aligned: true });
    const later = Math.round(100 * TICKS_PER_MS);
    t.stamp((low + later) % MOD24, hostMs + 140);
    expect(t.state.skewMs).toBeCloseTo(1000, 6);
  });

  it('reports the same skew for an aligned and an estimated anchor on the same read', () => {
    const hostMs = unixMs - 1000;
    const low = Number(rwcTicks % BigInt(MOD24));
    const aligned = new StreamTimeline();
    aligned.anchorToRwc(rwcTicks, hostMs, { aligned: true });
    aligned.stamp(low, hostMs + 40);
    // Stamped with no arrival time, so the estimate binds at once rather than
    // settling over its first half-second.
    const estimated = new StreamTimeline();
    estimated.anchorToRwc(rwcTicks, hostMs, { aligned: false });
    estimated.stamp(12345);
    expect(aligned.state.skewMs).toBeCloseTo(1000, 6);
    expect(estimated.state.skewMs).toBeCloseTo(1000, 6);
  });
});

describe('how much to trust an anchor', () => {
  const rwcTicks = (unixMs: number): bigint => BigInt(Math.round(unixMs * TICKS_PER_MS));

  it('says how far the host clock could have been out and still picked this wrap', () => {
    /* An aligned anchor is exact to the tick — once the right wrap is chosen,
       and the host clock is what chooses it. `anchorUncertaintyMs: 0` is true
       of the arithmetic and says nothing about that choice, so the margin is
       reported beside it. */
    const host = 1_700_000_000_000;
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks(host), host, { rttMs: 20, aligned: true });
    t.stamp(Number(rwcTicks(host) % BigInt(MOD24)), host);
    const state = t.state;
    expect(state.anchorUncertaintyMs).toBe(0);
    // Half a modulo of slack when the estimate lands on the value itself.
    expect(state.wrapMarginMs).toBeGreaterThan(200_000);
    expect(state.wrapMarginMs).toBeLessThanOrEqual(256_000);
  });

  it('reports a thin margin when the host clock puts the sample near a boundary', () => {
    const host = 1_700_000_000_000;
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks(host), host, { rttMs: 20, aligned: true });
    // Half a modulo away from where the clock says: the decision is a coin toss.
    const low = Number((rwcTicks(host) + BigInt(MOD24 / 2)) % BigInt(MOD24));
    t.stamp(low, host);
    expect(t.state.wrapMarginMs).toBeLessThan(1000);
  });

  it('grows an estimated anchor’s uncertainty with the age of the reading', () => {
    /* An anchor request survives a stream restart, so the reading can be hours
       old by the time a sample binds it, and the two clocks separate over
       hours. Reporting the round trip alone would call an hour-old reading as
       good as a fresh one. */
    const host = 1_700_000_000_000;
    const fresh = new StreamTimeline();
    fresh.anchorToRwc(rwcTicks(host), host, { rttMs: 20, aligned: false });
    fresh.stamp(1000, host);

    const stale = new StreamTimeline();
    stale.anchorToRwc(rwcTicks(host), host, { rttMs: 20, aligned: false });
    stale.stamp(1000, host + 6 * 3600_000);

    // An estimated anchor reports once it is placed, not while it settles.
    fresh.settle();
    stale.settle();
    expect(fresh.state.anchorUncertaintyMs).toBeCloseTo(10, 3);
    expect(stale.state.anchorUncertaintyMs).toBeGreaterThan(400);
    expect(stale.state.anchorUncertaintyMs).toBeLessThan(500);
  });

  it('leaves an aligned anchor’s uncertainty at zero however old it is', () => {
    // Age costs an aligned anchor wrap margin, not accuracy: the congruence
    // re-derives the value from the sample itself.
    const host = 1_700_000_000_000;
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks(host), host, { rttMs: 20, aligned: true });
    t.stamp(1000, host + 6 * 3600_000);
    expect(t.state.anchorUncertaintyMs).toBe(0);
  });
});

describe('rwc-estimated anchoring (Shimmer3)', () => {
  const unixMs = Date.UTC(2026, 8, 9, 12, 0, 0);
  const rwcTicks = BigInt(Math.round(unixMs * TICKS_PER_MS));

  it('places a sample from the exchange midpoint, and says how well', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { rttMs: 40, aligned: false });
    // The counter value is unrelated to the clock here, so any value will do.
    const s = t.stamp(123_456, 1_000_000);
    expect(s.source).toBe('rwc-estimated');
    expect(s.unixMs).toBeCloseTo(unixMs, 3);
    // With no other packet to compare, the first one's placement stands.
    expect(t.settle()).toBe(0);
    // Half the round trip: the best a single exchange can say.
    expect(t.state.anchorUncertaintyMs).toBe(20);
  });

  it('accounts for host time between the reading and the first sample', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { rttMs: 10, aligned: false });
    const s = t.stamp(1000, 1_000_250);
    expect(s.unixMs).toBeCloseTo(unixMs + 250, 0);
  });

  it('is unaffected by the counter’s own phase', () => {
    // The Shimmer3's counter runs from boot, so its value carries no time
    // information at all — only its DIFFERENCES do.
    const a = new StreamTimeline();
    a.anchorToRwc(rwcTicks, 1_000_000, { aligned: false });
    const b = new StreamTimeline();
    b.anchorToRwc(rwcTicks, 1_000_000, { aligned: false });
    expect(a.stamp(5, 1_000_000).unixMs).toBeCloseTo(b.stamp(9_000_000, 1_000_000).unixMs!, 3);
  });
});

describe('rwc-estimated: placed by the packet with the least delay (DEV-1646)', () => {
  /* The device's clock and this host's are taken to agree, so a sample's true
     wall-clock time is known and every placement can be checked against it.
     The read's midpoint is host time 1_000_020, when the device clock read U0.
     Sample n has counter C0 + 640n and was sampled at host time S(n); it
     arrives `delay` ms later, which is all the host sees. */
  const U0 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const MID = 1_000_020;
  const C0 = 5000;
  const PERIOD_TICKS = 640;
  const PERIOD_MS = PERIOD_TICKS / TICKS_PER_MS; // 19.53125 ms, 51.2 Hz
  const sampled = (n: number): number => 1_000_100 + n * PERIOD_MS;
  const truth = (n: number): number => U0 + (sampled(n) - MID);

  function anchored(): StreamTimeline {
    const t = new StreamTimeline();
    t.anchorToRwc(BigInt(Math.round(U0 * TICKS_PER_MS)), MID, { rttMs: 40, aligned: false });
    return t;
  }
  const stampAt = (t: StreamTimeline, n: number, delayMs: number) =>
    t.stamp(C0 + n * PERIOD_TICKS, sampled(n) + delayMs);

  it('holds the window open for half a second of arrivals', () => {
    expect(ESTIMATE_WINDOW_MS).toBe(500);
  });

  it('places the stream by its fastest packet in the first half-second', () => {
    // The first packet 60 ms late, those behind it 45, then 5, then 20: each
    // later packet gives an earlier offset, and the 5 ms one places the stream.
    const t = anchored();
    const given = [60, 45, 45, 5, 20].map((delay, n) => stampAt(t, n, delay));

    // Until placed, every sample carries the first packet's placement, spaced
    // by the device's own counter, and nothing is reported as anchored.
    given.forEach((s, n) => {
      expect(s.provisional).toBe(true);
      expect(s.source).toBe('rwc-estimated');
      expect(s.unixMs!).toBeCloseTo(truth(n) + 60, 3);
    });
    expect(t.settling).toBe(true);
    expect(t.anchored).toBe(false);
    expect(t.settleDeadlineHostMs).toBeCloseTo(sampled(0) + 60 + ESTIMATE_WINDOW_MS, 9);
    expect(t.state).toMatchObject({
      source: 'rwc-estimated',
      settling: true,
      anchorUnixMs: null,
      anchorHostMs: null,
      skewMs: null,
      anchorUncertaintyMs: 0,
    });

    // A packet past the window places the stream. It still carries the first
    // packet's placement, as the samples before it do.
    const closing = stampAt(t, 30, 30);
    expect(closing.provisional).toBe(true);
    expect(closing.unixMs!).toBeCloseTo(truth(30) + 60, 3);
    expect(t.settling).toBe(false);
    expect(t.anchored).toBe(true);

    // All of them move 55 ms earlier, and the shift is taken once.
    expect(t.settle()).toBeCloseTo(-55, 3);
    expect(t.settle()).toBe(0);

    // The placed anchor is the fastest packet's: its arrival, the same skew
    // the reading gives, and half the round trip (plus a few ns of drift).
    const state = t.state;
    expect(state.settling).toBe(false);
    expect(state.anchorHostMs).toBeCloseTo(sampled(3) + 5, 9);
    expect(state.anchorUnixMs!).toBeCloseTo(truth(3) + 5, 3);
    expect(state.skewMs!).toBeCloseTo(U0 - MID, 3);
    expect(state.anchorUncertaintyMs).toBeCloseTo(20, 2);

    // Later samples take the placed anchor at once, whatever their own delay.
    const next = stampAt(t, 31, 70);
    expect(next.provisional).toBe(false);
    expect(next.unixMs!).toBeCloseTo(truth(31) + 5, 3);
  });

  it('places a stream whose first packet is late by the ones on time', () => {
    /* What the old rule got wrong: the first packet 60 ms late and every other
       one 8 ms, as a Shimmer3 over BLE does. Placed by the first, every sample
       sits 60 ms late, far outside the 20 ms the anchor reports. */
    const t = anchored();
    const provisional: number[] = [];
    let n = 0;
    for (; t.settling || n === 0; n++) {
      provisional.push(stampAt(t, n, n === 0 ? 60 : 8).unixMs!);
    }
    const shift = t.settle();
    const placed = provisional.map((u) => u + shift);
    placed.forEach((u, i) => expect(u).toBeCloseTo(truth(i) + 8, 3));
    // About half a second of samples were held: the window is host time.
    expect(n).toBe(Math.ceil((60 + ESTIMATE_WINDOW_MS - 8) / PERIOD_MS) + 1);
    // And the samples after them carry on from the same placement.
    expect(stampAt(t, n, 8).unixMs!).toBeCloseTo(truth(n) + 8, 3);
  });

  it('counts the sample that closes the window', () => {
    const t = anchored();
    stampAt(t, 0, 40);
    stampAt(t, 1, 30);
    // 28 periods is 546.9 ms on: past the window, and the fastest of all.
    const closing = stampAt(t, 28, 2);
    expect(closing.provisional).toBe(true);
    expect(t.settling).toBe(false);
    expect(t.settle()).toBeCloseTo(-38, 3);
    expect(t.state.anchorUnixMs!).toBeCloseTo(truth(28) + 2, 3);
  });

  it('keeps the first packet’s placement when it was the fastest', () => {
    const t = anchored();
    [3, 20, 30, 12].forEach((delay, n) => stampAt(t, n, delay));
    stampAt(t, 30, 25);
    expect(t.settle()).toBe(0);
    expect(t.state.anchorUnixMs!).toBeCloseTo(truth(0) + 3, 3);
  });

  it('is placed early, by the fastest so far, when settle() is called in the window', () => {
    // How a stream that stops, or a link that drops, inside the window ends.
    const t = anchored();
    stampAt(t, 0, 50);
    stampAt(t, 1, 10);
    expect(t.settling).toBe(true);
    expect(t.settle()).toBeCloseTo(-40, 3);
    expect(t.settling).toBe(false);
    expect(t.anchored).toBe(true);
    expect(stampAt(t, 2, 90).unixMs!).toBeCloseTo(truth(2) + 10, 3);
  });

  it('never settles an exact or a host anchor, or no anchor', () => {
    const exact = new StreamTimeline();
    exact.anchorToRwc(BigInt(Math.round(U0 * TICKS_PER_MS)), MID, { rttMs: 40, aligned: true });
    const host = new StreamTimeline();
    host.anchorToHost(MID);
    const none = new StreamTimeline();
    for (const t of [exact, host, none]) {
      expect(t.stamp(C0, sampled(0) + 60).provisional).toBe(false);
      expect(t.settling).toBe(false);
      expect(t.settle()).toBe(0);
    }
    expect(exact.anchored).toBe(true);
    expect(host.anchored).toBe(true);
  });

  it('binds as it always has when the samples carry no arrival time', () => {
    // Nothing to judge a packet's delay by, so nothing to wait for.
    const t = anchored();
    const s = t.stamp(C0);
    expect(s.provisional).toBe(false);
    expect(t.settling).toBe(false);
    expect(t.anchored).toBe(true);
  });

  it('places the window before a clock write drops the anchor, so held samples still move', () => {
    const t = anchored();
    stampAt(t, 0, 50);
    stampAt(t, 1, 10);
    t.clearAnchor();
    expect(t.settling).toBe(false);
    expect(t.settle()).toBeCloseTo(-40, 3);
    expect(stampAt(t, 2, 10).unixMs).toBeNull();
  });

  it('abandons the window on a reset, and settles the next stream afresh', () => {
    const t = anchored();
    stampAt(t, 0, 50);
    stampAt(t, 1, 10);
    t.reset();
    expect(t.settling).toBe(false);
    expect(t.settle()).toBe(0);
    // The reading is kept, so the next stream settles from it again.
    expect(stampAt(t, 100, 50).provisional).toBe(true);
    expect(t.settling).toBe(true);
  });

  it('judges delay by the packet’s arrival when the client decoded it later', () => {
    /* Both clients decode a packet only once the next one is in, a period
       later. Judged by that, every packet looks a period slower than it was,
       and the stream sits a period late. Each packet here arrived 8 ms after
       it was sampled and was decoded one period after that. */
    const t = anchored();
    const given: number[] = [];
    for (let n = 0; t.settling || n === 0; n++) {
      const arrival = sampled(n) + 8;
      given.push(t.stamp(C0 + n * PERIOD_TICKS, arrival + PERIOD_MS, arrival).unixMs!);
    }
    const shift = t.settle();
    given.forEach((u, n) => expect(u + shift).toBeCloseTo(truth(n) + 8, 3));
    // The window is the arrivals' too: half a second from the first.
    expect(t.state.anchorHostMs).toBeCloseTo(sampled(0) + 8, 3);
  });

  it('places a host-anchored stream at the first packet’s arrival, not its decoding', () => {
    /* The Consensys method: the first sample happened when its packet came,
       as the Java driver and shimmer-host-core stamp it. Decoded a period
       later, the whole stream would sit that much late. */
    const t = new StreamTimeline();
    t.anchorToHost(MID);
    const s = t.stamp(C0, sampled(0) + 30, sampled(0) + 8);
    expect(s.unixMs).toBe(sampled(0) + 8);
    const next = t.stamp(C0 + PERIOD_TICKS, sampled(1) + 40, sampled(1) + 9);
    expect(next.unixMs!).toBeCloseTo(sampled(0) + 8 + PERIOD_MS, 3);
    // Without an arrival time, the host time is the arrival, as before.
    const old = new StreamTimeline();
    old.anchorToHost(MID);
    expect(old.stamp(C0, sampled(0) + 30).unixMs).toBe(sampled(0) + 30);
  });

  it('holds an invalid zero inside the window without letting it close the window', () => {
    const t = anchored();
    stampAt(t, 0, 50);
    // An unstamped record arriving long after the window's end.
    const bad = t.stamp(0, sampled(0) + 2 * ESTIMATE_WINDOW_MS);
    expect(bad.invalid).toBe(true);
    expect(bad.provisional).toBe(true);
    expect(t.settling).toBe(true);
  });
});

describe('a clock the status says was never set (RTC set, status byte 0 bit 2)', () => {
  /* A Shimmer3 straight after a reset: its clock counts from the reset, so a
     read of it is the time since then and a stream placed by it reads 1970.
     The status says so, and the read then anchors nothing. */
  const sinceReset = 1_166_269; // ms: what B8B6's clock read, 19 minutes after a reset
  const ticks = BigInt(Math.round(sinceReset * TICKS_PER_MS));
  const HOST = 1_796_128_818_000;

  it('places the stream on this host’s clock, as with no read at all', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(ticks, HOST, { rttMs: 20, aligned: false });
    t.setClockSet(false);
    // Said before the first sample, so a host can label its time axis.
    expect(t.state.source).toBe('host');
    const first = t.stamp(5000, HOST + 130, HOST + 110);
    expect(first.source).toBe('host');
    // The host anchor's moment: the sample taken as now, when its packet arrived.
    expect(first.unixMs).toBe(HOST + 110);
    // Not an estimate, so nothing is held.
    expect(first.provisional).toBe(false);
    expect(t.settling).toBe(false);
    expect(t.anchored).toBe(true);
    const next = t.stamp(5000 + 640, HOST + 150);
    expect(next.unixMs!).toBeCloseTo(HOST + 110 + 640 / TICKS_PER_MS, 3);
  });

  it('applies to the exact anchor too', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(ticks, HOST, { aligned: true });
    t.setClockSet(false);
    const first = t.stamp(Number(ticks % BigInt(MOD24)), HOST + 50);
    expect(first.source).toBe('host');
    expect(first.unixMs).toBe(HOST + 50);
  });

  it('uses the read when the status says it is set, or has not said', () => {
    for (const set of [true, null]) {
      const t = new StreamTimeline();
      t.anchorToRwc(ticks, HOST, { aligned: false });
      t.setClockSet(set);
      expect(t.clockSet).toBe(set);
      const s = t.stamp(5000, HOST + 60, HOST + 60);
      expect(s.source).toBe('rwc-estimated');
      expect(s.provisional).toBe(true);
    }
  });

  it('is the device’s, so it outlasts a stream, and a clock set since makes the read count', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(ticks, HOST, { aligned: false });
    t.setClockSet(false);
    t.stamp(5000, HOST + 30);
    t.reset();
    expect(t.clockSet).toBe(false);
    expect(t.stamp(9000, HOST + 5000).source).toBe('host');
    // The clock is set, and read again: the next stream is the device's.
    t.setClockSet(true);
    t.anchorToRwc(BigInt(Math.round(HOST * TICKS_PER_MS)), HOST + 6000, { aligned: false });
    t.reset();
    expect(t.stamp(20_000, HOST + 7000, HOST + 7000).source).toBe('rwc-estimated');
  });

  it('does not move a stream already placed', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(ticks, HOST, { aligned: true });
    const placed = t.stamp(Number(ticks % BigInt(MOD24)), HOST + 50);
    t.setClockSet(false);
    const next = t.stamp(Number((ticks + 640n) % BigInt(MOD24)), HOST + 70);
    expect(next.source).toBe('rwc-aligned');
    expect(next.unixMs!).toBeCloseTo(placed.unixMs! + 640 / TICKS_PER_MS, 3);
  });
});

describe('host anchoring (the Consensys method)', () => {
  it('takes the first sample as now, then follows the device clock', () => {
    const t = new StreamTimeline();
    t.anchorToHost(1_700_000_000_000, { rttMs: 30 });
    const first = t.stamp(500_000, 1_700_000_000_000);
    expect(first.source).toBe('host');
    expect(first.unixMs).toBe(1_700_000_000_000);
    // Java's formula: unixMs = deviceMs + (hostMs1 - deviceMs1).
    const next = t.stamp(500_000 + 32_768, 1_700_000_000_999);
    expect(next.unixMs).toBeCloseTo(1_700_000_001_000, 3);
    expect(t.state.anchorUncertaintyMs).toBe(15);
  });
});

describe('anchor lifecycle', () => {
  const unixMs = Date.UTC(2026, 8, 9, 12, 0, 0);
  const rwcTicks = BigInt(Math.round(unixMs * TICKS_PER_MS));

  it('reports no wall-clock time before an anchor', () => {
    const t = new StreamTimeline();
    const s = t.stamp(1000, 1_000_000);
    expect(s.unixMs).toBeNull();
    expect(s.source).toBeNull();
    expect(t.anchored).toBe(false);
    // The device clock still works — that needs no anchor.
    expect(s.deviceMs).toBeCloseTo(1000 / TICKS_PER_MS, 9);
  });

  it('re-anchors when the device’s clock is written', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
    t.stamp(Number(rwcTicks % BigInt(MOD24)), 1_000_000);
    const before = t.state.anchorUnixMs!;

    // A clock write steps the very counter the samples are timed by, so the old
    // anchor is void and a fresh reading replaces it.
    const stepped = rwcTicks + BigInt(60 * 60 * TICKS_PER_SECOND);
    t.anchorToRwc(stepped, 1_001_000, { aligned: true });
    expect(t.anchored).toBe(false);
    const after = t.stamp(Number(stepped % BigInt(MOD24)), 1_001_000);
    expect(after.unixMs! - before).toBeCloseTo(3_600_000, 0);
  });

  it('re-binds the anchor to the next stream, without another clock read', () => {
    // A reset drops the BINDING (which is to an unwrapped tick origin that is
    // about to start again) but keeps the REQUEST (which says what the device's
    // clock read at a known host time, and stays true). So one reading on
    // connect gives every later stream a wall clock for free.
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
    t.stamp(Number(rwcTicks % BigInt(MOD24)), 1_000_000);
    expect(t.anchored).toBe(true);

    t.reset();
    expect(t.anchored).toBe(false);
    expect(t.hasAnchorRequest).toBe(true);

    // 100 seconds later, a new stream. Still exact: an aligned anchor reads the
    // answer out of each sample's own counter bits.
    const laterTicks = rwcTicks + BigInt(100 * TICKS_PER_SECOND);
    const s = t.stamp(Number(laterTicks % BigInt(MOD24)), 1_100_000);
    expect(s.source).toBe('rwc-aligned');
    expect(s.unixMs).toBeCloseTo(unixMs + 100_000, 3);
  });

  it('re-applies a host anchor to the new stream’s first sample', () => {
    const t = new StreamTimeline();
    t.anchorToHost(1_700_000_000_000);
    t.stamp(1000, 1_700_000_000_000);
    t.reset();
    // "Now" is whenever the new stream's first sample arrives, which is what
    // the Consensys method means.
    const s = t.stamp(50_000, 1_700_000_030_000);
    expect(s.source).toBe('host');
    expect(s.unixMs).toBe(1_700_000_030_000);
  });

  it('forgets the request too when the anchor is cleared', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
    t.stamp(Number(rwcTicks % BigInt(MOD24)), 1_000_000);
    t.clearAnchor();
    expect(t.hasAnchorRequest).toBe(false);
    t.reset();
    expect(t.stamp(1000, 1_000_100).unixMs).toBeNull();
  });

  it('clears an anchor on request without disturbing the unwrap', () => {
    const t = new StreamTimeline();
    t.anchorToRwc(rwcTicks, 1_000_000, { aligned: true });
    t.stamp(MOD24 - 640, 1_000_000);
    t.clearAnchor();
    const after = t.stamp(0, 1_000_020);
    expect(after.unixMs).toBeNull();
    expect(after.unwrappedTicks).toBe(MOD24);
  });

  it('reports its state for a host to display', () => {
    const t = new StreamTimeline();
    expect(t.state).toEqual({
      source: null,
      wrapMarginMs: null,
      anchorHostMs: null,
      anchorUnixMs: null,
      anchorUncertaintyMs: 0,
      skewMs: null,
      settling: false,
      wraps: 0,
      timestampBits: 24,
      // No rate has been given, so the window is the fallback: an eighth of
      // the modulo. `setSamplingRateHz` replaces it with eight sample periods.
      reorderWindowTicks: 2 ** 24 / 8,
    });
  });
});
