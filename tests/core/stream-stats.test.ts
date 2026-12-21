import { describe, expect, it } from 'vitest';
import { StreamStatsTracker } from '../../src/core/StreamStats.js';

/**
 * The tracker's windowed throughput and packet rate (DEV-1813): the bytes and
 * packets that arrived after the window's first arrival, over the span from
 * that arrival to the last. A link that delivers packets in bursts opens the
 * window with a whole burst at its first arrival time, and none of that burst
 * counts: it arrived before the span began.
 */

const SENSOR = 2;

/** Feed one packet of `bytes` arriving at `recvMillis`, carrying no samples. */
function arrive(tracker: StreamStatsTracker, recvMillis: number, bytes: number): void {
  tracker.recordPacket({
    sensorId: SENSOR,
    byteLength: bytes,
    crcOk: null,
    recvMillis,
    contributions: [],
  });
}

describe('StreamStatsTracker windowed throughput', () => {
  it('counts none of the burst that opens the window', () => {
    // 100 packets/s of 10 bytes each, delivered as ten packets every 100 ms.
    const tracker = new StreamStatsTracker({ windowMillis: 2000 });
    for (let t = 0; t <= 5000; t += 100) for (let k = 0; k < 10; k++) arrive(tracker, t, 10);

    // The 2 s window holds 21 bursts, 210 packets, from 3000 to 5000 ms. The
    // first burst arrived when the span starts, so the figures are the 200
    // packets after it: 1,000 B/s and 100 packets/s, the stream's own rates.
    const snap = tracker.snapshot(5000);
    expect(snap.perSensor[SENSOR].windowThroughputBps).toBe(1000);
    expect(snap.perSensor[SENSOR].windowPacketRateHz).toBe(100);
    expect(snap.throughputBps).toBe(1000);
  });

  it('counts the packets after an opening burst one by one, however large the burst', () => {
    // 5 packets at once, then one every 100 ms for 2 s: 20 packets over 2 s.
    const tracker = new StreamStatsTracker({ windowMillis: 2000 });
    for (let k = 0; k < 5; k++) arrive(tracker, 0, 10);
    for (let t = 100; t <= 2000; t += 100) arrive(tracker, t, 10);

    const snap = tracker.snapshot(2000);
    expect(snap.perSensor[SENSOR].windowThroughputBps).toBe(100);
    expect(snap.perSensor[SENSOR].windowPacketRateHz).toBe(10);
  });

  it('is unchanged with one packet per arrival', () => {
    // 100 packets/s of 157 bytes, one per arrival: the 200 packets after the
    // window's first, over its 2 s span.
    const tracker = new StreamStatsTracker({ windowMillis: 2000 });
    for (let t = 0; t <= 5000; t += 10) arrive(tracker, t, 157);

    const snap = tracker.snapshot(5000);
    expect(snap.perSensor[SENSOR].windowThroughputBps).toBe((200 * 157) / 2);
    expect(snap.perSensor[SENSOR].windowPacketRateHz).toBe(100);
  });

  it('leaves out the first packet of a single-packet window whatever its size', () => {
    // One packet per arrival, the first a large one: it opens the span, so its
    // bytes are not counted, as before.
    const tracker = new StreamStatsTracker({ windowMillis: 2000 });
    arrive(tracker, 0, 1000);
    for (let t = 500; t <= 2000; t += 500) arrive(tracker, t, 50);

    const snap = tracker.snapshot(2000);
    expect(snap.perSensor[SENSOR].windowThroughputBps).toBe(100);
    expect(snap.perSensor[SENSOR].windowPacketRateHz).toBe(2);
  });

  it('reads 0 when every packet in the window arrived at once', () => {
    const tracker = new StreamStatsTracker({ windowMillis: 2000 });
    for (let k = 0; k < 4; k++) arrive(tracker, 1000, 10);

    const snap = tracker.snapshot(1000);
    expect(snap.perSensor[SENSOR].windowThroughputBps).toBe(0);
    expect(snap.perSensor[SENSOR].windowPacketRateHz).toBe(0);
  });
});
