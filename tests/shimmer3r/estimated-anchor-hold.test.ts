/**
 * A Shimmer3 driven by `Shimmer3RClient`, after a clock read (DEV-1646).
 *
 * This client serves both generations, and on a Shimmer3 its clock read gives
 * the estimated anchor, so it holds a stream's first half-second as
 * `Shimmer3Client` does. It also takes replies between stream packets - a
 * status push, an event record, an ACK - and those must not overtake the
 * samples in front of them, so a reply gives the held frames out first.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { TICKS_PER_MS } from '../../src/core/StreamTimeline.js';
import { UNIX_TIMESTAMP_NAME } from '../../src/devices/calibration/streamChannels.js';
import { HW, versionReply, type FwTuple } from './configFirmware.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const INSTREAM = OPCODES.INSTREAM_CMD_RESPONSE;
const STATUS = OPCODES.STATUS_RESPONSE;

/** Shimmer3 LogAndStream v1.01.013, as on the bench units the rule was measured on. */
const FW_V1_01_013: FwTuple = [3, 1, 1, 13];
/** A Shimmer3's inquiry: a 4-byte config word, so the channel count is at [7]. */
const CHANNELS = [0x00, 0x01, 0x02]; // LN accel
const INQUIRY_BODY = [
  OPCODES.INQUIRY_RESPONSE,
  0x80,
  0x02, // 640 ticks -> 51.2 Hz
  0,
  0,
  0,
  0,
  CHANNELS.length,
  1,
  ...CHANNELS,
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
/** Status byte 0 with sensing, streaming and docked set. */
const STREAMING_DOCKED = 0x01 | 0x02 | 0x10;

/** One LN-accel packet, n in the X axis to tell them apart. */
function packet(n: number): number[] {
  const ts = C0 + n * PERIOD_TICKS;
  return [0x00, ts & 0xff, (ts >> 8) & 0xff, (ts >> 16) & 0xff, n & 0xff, 0, 0, 0, 0, 0];
}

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

async function shimmer3StreamingAfterClockRead(clockSet = true) {
  // A framed (BLE) link: one notification per packet, delivered when sent.
  const t = new LoopbackTransport({});
  t.setOnWrite((bytes, tr) => {
    const op = bytes[0];
    const reply = (msg: number[]): void => {
      setTimeout(() => tr.notify(msg), 0);
    };
    const version = versionReply(op, HW.SHIMMER3, FW_V1_01_013);
    if (version) reply(version);
    else if (op === OPCODES.INQUIRY_COMMAND) reply([ACK, ...INQUIRY_BODY]);
    else if (op === OPCODES.GET_RWC_COMMAND) reply([ACK, ...RWC]);
    // One status byte on a Shimmer3: docked, and RTC set (0x04) unless not
    else if (op === OPCODES.GET_STATUS_COMMAND)
      reply([ACK, INSTREAM, STATUS, 0x01 | (clockSet ? 0x04 : 0)]);
    else reply([ACK]);
  });
  const client = new Shimmer3RClient({ debug: false });
  await client.connect(t);
  await client.readDeviceVersion();
  await client.readFwVersion();
  expect(client.generation).toBe('shimmer3');
  await client.inquiry();

  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  await settled(client.getRtcTime());
  await settled(client.startStreaming());
  expect(client.timelineState.source).toBe(clockSet ? 'rwc-estimated' : 'host');

  const events: string[] = [];
  client.onStreamFrame = (oc) => events.push(`frame ${oc.get('LN_ACCEL_X', 'raw')?.value}`);
  client.onDeviceStatus = () => events.push('status');
  const unix: number[] = [];
  const device: number[] = [];
  const onFrame = client.onStreamFrame;
  client.onStreamFrame = (oc) => {
    onFrame(oc);
    unix.push(oc.get(UNIX_TIMESTAMP_NAME, 'cal')!.value);
    device.push(oc.get('TIMESTAMP', 'cal')!.value);
  };

  const base = Date.now() + 100;
  const arrivals: number[] = [];
  const arrive = (n: number, delayMs: number): void => {
    vi.advanceTimersByTime(Math.max(0, base + n * PERIOD_MS + delayMs - Date.now()));
    arrivals[n] = Date.now();
    t.notify(packet(n));
  };
  /** The status the firmware pushes on docking, behind the in-stream ACK prefix. */
  const push = (): void => t.notify([ACK, INSTREAM, STATUS, STREAMING_DOCKED]);
  return { client, events, unix, device, arrive, arrivals, push };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Shimmer3RClient on a Shimmer3: held frames and replies in the stream', () => {
  it('holds the first frames, and gives them out ahead of a status push', async () => {
    const s = await shimmer3StreamingAfterClockRead();
    [60, 60, 45, 30, 15, 10].forEach((delay, n) => s.arrive(n, delay));
    expect(s.events).toEqual([]);
    expect(s.client.timelineState.settling).toBe(true);

    // A push lands behind packet 5; packet 6 shows where 5 ends.
    s.push();
    s.arrive(6, 10);
    expect(s.events).toEqual([
      'frame 0',
      'frame 1',
      'frame 2',
      'frame 3',
      'frame 4',
      'frame 5',
      'status',
    ]);
    // Placed by the fastest so far, and still spaced as the device spaced them.
    expect(s.client.timelineState.settling).toBe(false);
    const offsets = s.unix.map((u, i) => u - s.device[i]);
    for (const o of offsets) expect(o).toBeCloseTo(offsets[0], 3);
  });

  it('places a never-set clock’s stream on the host, from the status the clock read asks for', async () => {
    const s = await shimmer3StreamingAfterClockRead(false);
    [60, 60, 45].forEach((delay, n) => s.arrive(n, delay));
    // Given out as they are decoded: nothing to settle.
    expect(s.events).toEqual(['frame 0', 'frame 1']);
    // At packet 0's arrival, though it was decoded when packet 1 came.
    expect(s.unix[0]).toBe(s.arrivals[0]);
    expect(s.client.timelineState.settling).toBe(false);
  });

  it('takes a status pushed mid-link as a status read', async () => {
    // A clock set, then a push without the RTC bit (STREAMING_DOCKED has none)
    const s = await shimmer3StreamingAfterClockRead(true);
    expect(
      (s.client as unknown as { _timeline: { clockSet: boolean | null } })._timeline.clockSet,
    ).toBe(true);
    // Between two packets, where the parser knows a packet ends
    [10, 10, 10].forEach((delay, n) => s.arrive(n, delay));
    s.push();
    s.arrive(3, 10);
    expect(s.events).toContain('status');
    expect(
      (s.client as unknown as { _timeline: { clockSet: boolean | null } })._timeline.clockSet,
    ).toBe(false);
  });

  it('holds nothing for a Shimmer3R, whose anchor is exact', async () => {
    // Only the estimated anchor settles: the same client, the other generation.
    const t = new LoopbackTransport({});
    t.setOnWrite((bytes, tr) => {
      const op = bytes[0];
      const version = versionReply(op, HW.SHIMMER3R);
      const msg = version ?? (op === OPCODES.GET_RWC_COMMAND ? [ACK, ...RWC] : [ACK]);
      setTimeout(() => tr.notify(msg), 0);
    });
    const client = new Shimmer3RClient({ debug: false });
    await client.connect(t);
    await client.readDeviceVersion();
    await client.getRtcTime();
    expect(client.timelineState.source).toBe('rwc-aligned');
    expect(client.timelineState.settling).toBe(false);
  });
});
