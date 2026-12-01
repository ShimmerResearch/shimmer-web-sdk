/**
 * A Shimmer3 stream after a clock read, through `Shimmer3Client` (DEV-1646).
 *
 * The stream is placed on the wall clock by its packet with the least delay in
 * the first half-second of arrivals, not by its first packet, so the client
 * holds those frames and gives them out together once the stream is placed:
 * when a frame arrives past the window, when the window falls due, when the
 * stream stops, or when the link is lost. The arithmetic is tested on
 * `StreamTimeline`; this is the client's part.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Shimmer3Client } from '../../src/devices/shimmer3/Shimmer3Client.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { ESTIMATE_WINDOW_MS, TICKS_PER_MS } from '../../src/core/StreamTimeline.js';
import { UNIX_TIMESTAMP_NAME } from '../../src/devices/calibration/streamChannels.js';
import type { ObjectCluster } from '../../src/core/ObjectCluster.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
/** LogAndStream 0.15.0 on a Shimmer3 (code 6 and up: it serves GET_RWC). */
function replyHandshake(bytes: Uint8Array, tr: LoopbackTransport): void {
  const op = bytes[0];
  if (op === OPCODES.GET_DEVICE_VERSION_COMMAND)
    setTimeout(() => tr.notify([OPCODES.DEVICE_VERSION_RESPONSE, 3]), 0);
  else if (op === OPCODES.GET_FW_VERSION_COMMAND)
    setTimeout(() => tr.notify([OPCODES.FW_VERSION_RESPONSE, 3, 0, 0, 0, 15, 0]), 0);
  else if (op === OPCODES.GET_DAUGHTER_CARD_ID_COMMAND)
    setTimeout(() => tr.notify([ACK, OPCODES.DAUGHTER_CARD_ID_RESPONSE, 3, 48, 4, 2]), 0);
}
/** 51.2 Hz (a divider of 640 ticks), gyro X/Y/Z. */
const INQUIRY_MSG = [
  OPCODES.INQUIRY_RESPONSE,
  0x80,
  0x02,
  0x00,
  0x00,
  0x00,
  0x05,
  0x03,
  0x01,
  0x0a,
  0x0b,
  0x0c,
];
const U0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const TICKS = BigInt(Math.round(U0 * TICKS_PER_MS));
const RWC = [
  OPCODES.RWC_RESPONSE,
  ...Array.from({ length: 8 }, (_, i) => Number((TICKS >> BigInt(8 * i)) & 0xffn)),
];
const C0 = 5000;
const PERIOD_TICKS = 640;
const PERIOD_MS = PERIOD_TICKS / TICKS_PER_MS;

/** `[0x00][u24 ts][gyro x, y, z big-endian]`, 10 bytes. */
function frame(n: number): number[] {
  const ts = C0 + n * PERIOD_TICKS;
  // n in gyro Y's low byte, to tell the frames apart.
  return [0x00, ts & 0xff, (ts >> 8) & 0xff, (ts >> 16) & 0xff, 0, 0, 0, n & 0xff, 0, 0];
}

/** Run fake time until `p` settles, a millisecond at a time. */
async function settled<T>(p: Promise<T>, ms = 5000): Promise<T> {
  let done = false;
  const watched = p.finally(() => {
    done = true;
  });
  watched.catch(() => undefined);
  for (let waited = 0; waited < ms && !done; waited += 1) {
    await vi.advanceTimersByTimeAsync(1);
  }
  return watched;
}

/**
 * A client streaming from a Shimmer3 whose clock it has read, and a log of
 * what it gave out. `arrive(n, delay)` delivers packet n `delay` ms after it
 * was sampled. The client decodes a packet once the one behind it is in, so
 * packet n is decoded when packet n + 1 arrives - but the estimated anchor
 * judges it by its own arrival.
 */
async function streamingAfterClockRead(opts: { readClock?: boolean; clockSet?: boolean } = {}) {
  const t = new LoopbackTransport({ capabilities: { framed: false }, deviceName: 'Shimmer3-TEST' });
  /* What the device says in its status: docked, and RTC set (0x04) unless
     told otherwise. Its clock is set by SET_RWC. */
  const device = { clockSet: opts.clockSet ?? true, statusReads: 0 };
  t.setOnWrite((bytes, tr) => {
    replyHandshake(bytes, tr);
    const op = bytes[0];
    if (op === OPCODES.INQUIRY_COMMAND) setTimeout(() => tr.notify([ACK, ...INQUIRY_MSG]), 0);
    else if (op === OPCODES.GET_RWC_COMMAND) setTimeout(() => tr.notify([ACK, ...RWC]), 0);
    else if (op === OPCODES.START_STREAMING_COMMAND) setTimeout(() => tr.notify([ACK]), 0);
    else if (op === OPCODES.GET_STATUS_COMMAND) {
      device.statusReads++;
      const s0 = 0x01 | (device.clockSet ? 0x04 : 0);
      setTimeout(
        () => tr.notify([ACK, OPCODES.INSTREAM_CMD_RESPONSE, OPCODES.STATUS_RESPONSE, s0]),
        0,
      );
    } else if (op === OPCODES.SET_RWC_COMMAND) {
      device.clockSet = true;
      setTimeout(() => tr.notify([ACK]), 0);
    }
  });
  const client = new Shimmer3Client({ debug: false, transport: t });
  await client.connect();
  await client.inquiry();

  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  if (opts.readClock !== false) await settled(client.getRtcTime());
  await settled(client.startStreaming());

  const events: string[] = [];
  const frames: ObjectCluster[] = [];
  client.onStreamFrame = (oc) => {
    frames.push(oc);
    events.push(`frame ${oc.get('GYRO_Y', 'raw')!.value}`);
  };
  client.onStatus = (line) => events.push(line);
  client.onDisconnect = () => events.push('disconnected');

  const base = Date.now() + 100;
  const sampled = (n: number): number => base + n * PERIOD_MS;
  const arrivals: number[] = [];
  const arrive = (n: number, delayMs: number): void => {
    const at = sampled(n) + delayMs;
    vi.advanceTimersByTime(Math.max(0, at - Date.now()));
    arrivals[n] = Date.now();
    t.notify(frame(n));
  };
  /** Timestamp_Unix less the device's own ms: one constant across a placed stream. */
  const offset = (oc: ObjectCluster): number =>
    oc.get(UNIX_TIMESTAMP_NAME, 'cal')!.value - oc.get('TIMESTAMP', 'cal')!.value;
  /**
   * How much earlier the best of packets 0..last places the stream than packet
   * 0 does: each by its own arrival, less its own counter. Fake time moves in
   * whole milliseconds, so the recorded arrivals are used rather than the
   * delays asked for.
   */
  const expectedShift = (last: number): number => {
    const key = (n: number): number => arrivals[n] - n * PERIOD_MS;
    let best = key(0);
    for (let n = 1; n <= last; n++) best = Math.min(best, key(n));
    return best - key(0);
  };
  return { t, client, device, events, frames, arrive, arrivals, offset, expectedShift };
}

/** Each packet's delay: the first two 60 ms late, catching up to 10 ms by the sixth. */
const DELAYS = [60, 60, 45, 30, 15];
const delay = (n: number): number => DELAYS[n] ?? 10;

afterEach(() => {
  vi.useRealTimers();
});

describe('Shimmer3Client: a stream placed by its fastest packet', () => {
  it('holds the first half-second, then gives it out together, moved and in order', async () => {
    const s = await streamingAfterClockRead();
    for (let n = 0; n <= 28; n++) s.arrive(n, delay(n));
    // Frames 0-27 are decoded, inside half a second of packet 0's arrival, and
    // none of them is given out yet.
    expect(s.frames).toEqual([]);
    expect(s.client.timelineState.settling).toBe(true);
    expect(s.client.timelineState.anchorUnixMs).toBeNull();

    /* Packet 29 comes after the window's end, half a second from packet 0's
       arrival. The window falls due on its way, and the stream is placed by
       the packets decoded by then; packet 28, decoded as 29 lands, follows
       them at once. */
    s.arrive(29, delay(29));
    expect(s.client.timelineState.settling).toBe(false);
    expect(s.frames.map((oc) => oc.get('GYRO_Y', 'raw')!.value)).toEqual(
      Array.from({ length: 29 }, (_, n) => n),
    );
    // Spaced exactly as the device spaced them, held or not.
    const placed = s.offset(s.frames[0]);
    for (const oc of s.frames) expect(s.offset(oc)).toBeCloseTo(placed, 3);

    /* Placed by a packet that came 10 ms after it was sampled, not by packet
       0, which came 60 ms after: about 50 ms earlier than the first packet
       would have put it. The first packet's placement is the clock read's skew
       plus its arrival - not the moment it was decoded, when packet 1 came. */
    const { skewMs } = s.client.timelineState;
    const firstPacketPlacement = skewMs! + s.arrivals[0];
    const unix0 = s.frames[0].get(UNIX_TIMESTAMP_NAME, 'cal')!.value;
    const shift = s.expectedShift(27);
    expect(Math.abs(shift - -50)).toBeLessThan(2);
    expect(unix0).toBeCloseTo(firstPacketPlacement + shift, 3);

    // Placed, a frame goes out as soon as it is decoded, on the same placement.
    s.arrive(30, 80);
    expect(s.frames).toHaveLength(30);
    expect(s.offset(s.frames[29])).toBeCloseTo(placed, 3);
  });

  it('gives the held frames out when the window falls due with no packet to close it', async () => {
    const s = await streamingAfterClockRead();
    for (let n = 0; n <= 5; n++) s.arrive(n, delay(n));
    expect(s.frames).toEqual([]);
    vi.advanceTimersByTime(ESTIMATE_WINDOW_MS + 50);
    expect(s.frames).toHaveLength(5);
    // The fastest decoded so far: packet 4, 15 ms (packet 5 waits for packet 6).
    const unix0 = s.frames[0].get(UNIX_TIMESTAMP_NAME, 'cal')!.value;
    const shift = s.expectedShift(4);
    expect(Math.abs(shift - -45)).toBeLessThan(2);
    expect(unix0).toBeCloseTo(s.client.timelineState.skewMs! + s.arrivals[0] + shift, 3);
    s.arrive(6, delay(6));
    expect(s.frames).toHaveLength(6);
    expect(s.offset(s.frames[5])).toBeCloseTo(s.offset(s.frames[0]), 3);
  });

  it('gives the held frames out when the stream stops inside the window, before saying so', async () => {
    const s = await streamingAfterClockRead();
    for (let n = 0; n <= 5; n++) s.arrive(n, delay(n));
    await settled(s.client.stopStreaming());
    const stopped = s.events.indexOf('Streaming stopped.');
    expect(stopped).toBeGreaterThan(0);
    // Every frame decoded, in order, and all of them before the stop's report.
    expect(s.events.filter((e) => e.startsWith('frame'))).toEqual([
      'frame 0',
      'frame 1',
      'frame 2',
      'frame 3',
      'frame 4',
    ]);
    expect(s.events.slice(stopped + 1).some((e) => e.startsWith('frame'))).toBe(false);
    expect(s.client.timelineState.settling).toBe(false);
  });

  it('gives the held frames out when the link is lost inside the window, before the drop', async () => {
    const s = await streamingAfterClockRead();
    for (let n = 0; n <= 5; n++) s.arrive(n, delay(n));
    s.t.emitDisconnect(new Error('link lost'));
    const dropped = s.events.indexOf('disconnected');
    expect(s.events.slice(0, dropped).filter((e) => e.startsWith('frame'))).toEqual([
      'frame 0',
      'frame 1',
      'frame 2',
      'frame 3',
      'frame 4',
    ]);
    const unix0 = s.frames[0].get(UNIX_TIMESTAMP_NAME, 'cal')!.value;
    expect(Number.isFinite(unix0)).toBe(true);
    // No timer left behind to give anything out on the next link.
    vi.advanceTimersByTime(2 * ESTIMATE_WINDOW_MS);
    expect(s.frames).toHaveLength(5);
  });

  it('holds nothing without a clock read: the host anchor places the first frame at once', async () => {
    const s = await streamingAfterClockRead({ readClock: false });
    s.arrive(0, 60);
    s.arrive(1, 60);
    expect(s.frames).toHaveLength(1);
    expect(s.client.timelineState.source).toBe('host');
    expect(s.client.timelineState.settling).toBe(false);
    /* The host anchor takes the first packet's arrival, not the moment it was
       decoded, which is when packet 1 arrived. */
    expect(s.frames[0].get(UNIX_TIMESTAMP_NAME, 'cal')!.value).toBe(s.arrivals[0]);
  });
});

describe('Shimmer3Client: a clock never set anchors nothing', () => {
  it('reads the status after a clock read, and places a never-set clock’s stream on the host', async () => {
    // A unit straight after a reset: its clock reads the time since then.
    const s = await streamingAfterClockRead({ clockSet: false });
    expect(s.device.statusReads).toBe(1);
    expect(s.client.timelineState.source).toBe('host');
    s.arrive(0, 60);
    s.arrive(1, 60);
    // Given out at once: a host anchor settles nothing.
    expect(s.frames).toHaveLength(1);
    expect(s.client.timelineState.settling).toBe(false);
    // Placed as a host anchor places it, at the first packet's arrival, not in 1970.
    expect(s.frames[0].get(UNIX_TIMESTAMP_NAME, 'cal')!.value).toBe(s.arrivals[0]);
  });

  it('reads the status once a link, not at every clock read', async () => {
    const s = await streamingAfterClockRead();
    expect(s.device.statusReads).toBe(1);
    expect(s.client.timelineState.source).toBe('rwc-estimated');
    await settled(s.client.stopStreaming());
    await settled(s.client.getRtcTime());
    expect(s.device.statusReads).toBe(1);
  });

  it('takes a clock set since as set, with no status read to say so', async () => {
    const s = await streamingAfterClockRead({ clockSet: false });
    await settled(s.client.stopStreaming());
    await settled(s.client.setRtcTime(Date.UTC(2026, 11, 1, 12)));
    await settled(s.client.getRtcTime());
    expect(s.device.statusReads).toBe(1);
    expect(s.client.timelineState.source).toBe('rwc-estimated');
  });

  it('forgets it when the link ends: the next link may be another device', async () => {
    const s = await streamingAfterClockRead({ clockSet: false });
    s.t.emitDisconnect(new Error('link lost'));
    expect(
      (s.client as unknown as { _timeline: { clockSet: boolean | null } })._timeline.clockSet,
    ).toBeNull();
  });
});
