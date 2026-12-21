/**
 * A status read while streaming.
 *
 * The firmware answers GET_STATUS (0x72) with `[ACK][0x8A][0x71][status]`, the
 * ACK staged at the front of the reply and one CRC over the lot when the link
 * has one (`ShimBt_processCmd`, log-and-stream-common `Comms/shimmer_bt_uart.c`).
 * While streaming, the reply goes into the same transmit ring as the data
 * packets, so it lands between two of them.
 *
 * That is byte for byte the status push the firmware sends when docking,
 * logging, streaming, the USB rail or the audio bits change, with its in-stream
 * ACK prefix on. The stream parser found it, took it for a push, and passed it
 * to the push path, which drops a status while a read is in flight because it
 * is that read's answer. Nothing handed it to the read. So over a byte stream,
 * where every byte goes through the stream parser, `getStatus()` rejected with
 * "ACK timeout" although the reply had arrived whole between two packets.
 * Seen on a Shimmer3R, LogAndStream v1.01.030, over classic Bluetooth at
 * 51.2 Hz with no CRC (DEV-1698). Over BLE with no CRC the reply arrives in a
 * notification of its own, which never reaches the stream parser, so the read
 * worked there.
 */
import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { appendCrc, CRC_MODE, type CrcMode } from '../../src/devices/shimmer3r/crcMode.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import type { Shimmer3DeviceStatus } from '../../src/devices/shimmer3r/protocol.js';
import { versionReply } from './configFirmware.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const INSTREAM = OPCODES.INSTREAM_CMD_RESPONSE;
const STATUS = OPCODES.STATUS_RESPONSE;
const ACK_PREFIX = OPCODES.SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE;

const CHANNELS = [0x00, 0x01, 0x02, 0x0a, 0x0b, 0x0c]; // LN accel + gyro
const INQUIRY_BODY = [
  OPCODES.INQUIRY_RESPONSE,
  0x80,
  0x02, // 640 ticks -> 51.2 Hz
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  CHANNELS.length,
  1,
  ...CHANNELS,
];
const TICKS_PER_FRAME = 640;
const AZ = 16000;

/** The status the bench unit sent: sensing, RTC set, streaming, SD present; USB unplugged. */
const STREAMING_STATUS = [0x36, 0x00];
/** Sensing, SD logging, streaming, SD present; audio recording. */
const LOGGING_WITH_AUDIO = [0x02 | 0x08 | 0x10 | 0x20, 0x02];

function wireFrame(ts: number, mode: CrcMode): Uint8Array {
  const i16 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff];
  return appendCrc(
    new Uint8Array([
      0x00,
      ts & 0xff,
      (ts >> 8) & 0xff,
      (ts >> 16) & 0xff,
      ...i16(100),
      ...i16(-50),
      ...i16(AZ),
      ...i16(1),
      ...i16(-2),
      ...i16(0),
    ]),
    mode,
  );
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const LINKS = [
  { name: 'classic SPP', framed: false },
  { name: 'BLE', framed: true },
] as const;
type Link = (typeof LINKS)[number];
const SPP = LINKS[0];
const MODES = [CRC_MODE.OFF, CRC_MODE.ONE_BYTE, CRC_MODE.TWO_BYTE] as const;
const CASES = LINKS.flatMap((link) => MODES.map((mode) => [link, mode] as const));
const label = (link: Link, mode: CrcMode): string =>
  `${link.name}, ${['no CRC', '1-byte CRC', '2-byte CRC'][mode]}`;

/** Let the client's write settle and its ACK wait arm, as a real link would. */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/**
 * A Shimmer3R that is streaming, and the client talking to it.
 *
 * Every reply carries the CRC in force when it is composed, as the firmware's
 * does. A reply to a command sent mid-stream is queued, and goes out at the
 * next packet boundary when the test {@link pump}s, which is where the
 * firmware's transmit ring puts it.
 *
 * @param versions whether the host reads the versions, which set the status
 *   width, before it streams. Setting a CRC reads them anyway.
 */
async function streamingDevice(link: Link, mode: CrcMode, versions = true) {
  const t = new LoopbackTransport({ capabilities: { framed: link.framed } });
  const device = {
    crc: CRC_MODE.OFF as CrcMode,
    streaming: false,
    status: STREAMING_STATUS,
    queued: [] as Uint8Array[],
  };
  t.setOnWrite((bytes, tr) => {
    const op = bytes[0];
    const reply = (msg: number[]): void => {
      const packet = appendCrc(new Uint8Array(msg), device.crc);
      if (device.streaming) device.queued.push(packet);
      else setTimeout(() => tr.notify(packet), 0);
    };
    const version = versionReply(op);
    if (version) reply(version);
    else if (op === OPCODES.INQUIRY_COMMAND) reply([ACK, ...INQUIRY_BODY]);
    else if (op === ACK_PREFIX) reply([ACK]);
    else if (op === OPCODES.SET_CRC_COMMAND) {
      device.crc = bytes[1] as CrcMode;
      reply([ACK]);
    } else if (op === OPCODES.START_STREAMING_COMMAND) {
      reply([ACK]);
      device.streaming = true;
    } else if (op === OPCODES.GET_STATUS_COMMAND) {
      // The ACK is always there: it is the command's, not the in-stream prefix.
      reply([ACK, INSTREAM, STATUS, ...device.status]);
    } else reply([ACK]);
  });

  const client = new Shimmer3RClient({ logStartNack: false, debug: false });
  await client.connect(t);
  await client.inquiry();
  // The status width comes from the versions, which a host reads at connect.
  if (versions) {
    await client.readDeviceVersion();
    await client.readFwVersion();
  }
  if (mode !== CRC_MODE.OFF) await client.setCrcMode(mode);
  const pushes: Shimmer3DeviceStatus[] = [];
  client.onDeviceStatus = (s) => pushes.push(s);
  await client.startStreaming();
  const frames: number[] = [];
  client.onStreamFrame = (oc) => {
    const raw: Record<string, number> = {};
    for (const f of oc.fields) if (f.kind === 'raw') raw[f.name] = f.value;
    expect(raw.LN_ACCEL_Z).toBe(AZ);
    frames.push(raw.TIMESTAMP);
  };

  const sent: number[] = [];
  let ts = 1000;
  return {
    client,
    t,
    device,
    pushes,
    frames,
    sent,
    /** Queue the status push the firmware sends, as it composes it. */
    push(status: number[], prefix = true): void {
      const msg = [...(prefix ? [ACK] : []), INSTREAM, STATUS, ...status];
      device.queued.push(appendCrc(new Uint8Array(msg), device.crc));
    },
    /**
     * Send `n` packets, each behind whatever was queued before it. One
     * notification per message, `chunk` bytes per read, or with `whole`, the
     * lot in a single read.
     */
    pump(n: number, chunk?: number | 'whole'): void {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < n; i++) {
        parts.push(...device.queued.splice(0));
        parts.push(wireFrame(ts, device.crc));
        sent.push(ts);
        ts += TICKS_PER_FRAME;
      }
      if (!chunk) {
        for (const p of parts) t.notify(p);
        return;
      }
      const all = concat(parts);
      const step = chunk === 'whole' ? all.length : chunk;
      for (let at = 0; at < all.length; at += step) t.notify(all.slice(at, at + step));
    },
  };
}

type Session = Awaited<ReturnType<typeof streamingDevice>>;

const expectingAck = (client: Shimmer3RClient): number =>
  (client as unknown as { _expectingAck: number })._expectingAck;
/** ACKs owed to commands written without waiting for one (toggleLed while streaming). */
const unclaimedAcks = (client: Shimmer3RClient): number =>
  (client as unknown as { _streamUnclaimedAcks: number })._streamUnclaimedAcks;

/** Ask for the status, and send it between packets as the firmware does. */
async function readMidStream(s: Session, chunk?: number | 'whole'): Promise<Shimmer3DeviceStatus> {
  s.pump(3, chunk);
  const read = s.client.getStatus();
  await tick();
  // The reply is queued for the next packet boundary, not sent yet.
  expect(s.device.queued).toHaveLength(1);
  s.pump(3, chunk);
  return read;
}

/** Every packet arrived, in order, bar the last, which the parser holds for its successor. */
function expectEveryPacket(s: Session): void {
  expect(s.frames).toEqual(s.sent.slice(0, -1));
  expect(s.client.crcFailures).toBe(0);
}

const BENCH_STATUS = {
  docked: false,
  sensing: true,
  rtcSet: true,
  sdLogging: false,
  streaming: true,
  sdPresent: true,
  usbPluggedIn: false,
};

describe('getStatus while streaming, the reply between two packets', () => {
  for (const [link, mode] of CASES) {
    it(`resolves with the status, and every packet is kept (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      await expect(readMidStream(s)).resolves.toMatchObject(BENCH_STATUS);
      expect(expectingAck(s.client)).toBe(0);
      expectEveryPacket(s);
    });

    it(`does not report its own answer as a push (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      await readMidStream(s);
      expect(s.pushes).toHaveLength(0);
    });

    it(`still reports a push that comes after the read (${label(link, mode)})`, async () => {
      // The read is over, so a status after it is news again.
      const s = await streamingDevice(link, mode);
      await readMidStream(s);
      s.push(LOGGING_WITH_AUDIO, mode !== CRC_MODE.TWO_BYTE);
      s.pump(2);
      expect(s.pushes.map((p) => p.audioRecording)).toEqual([true]);
      expect(expectingAck(s.client)).toBe(0);
      expectEveryPacket(s);
    });

    it(`reads twice in a row (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      await expect(readMidStream(s)).resolves.toMatchObject(BENCH_STATUS);
      s.device.status = LOGGING_WITH_AUDIO;
      await expect(readMidStream(s)).resolves.toMatchObject({
        sdLogging: true,
        audioRecording: true,
      });
      expect(expectingAck(s.client)).toBe(0);
      expect(s.pushes).toHaveLength(0);
      expectEveryPacket(s);
    });
  }

  for (const mode of MODES) {
    it(`takes the reply from a read that also carries the packets around it (${label(SPP, mode)})`, async () => {
      // As the bench saw it: the reply whole in one read, between packets.
      const s = await streamingDevice(SPP, mode);
      await expect(readMidStream(s, 'whole')).resolves.toMatchObject(BENCH_STATUS);
      expect(expectingAck(s.client)).toBe(0);
      expectEveryPacket(s);
    });

    for (const chunk of [1, 3]) {
      it(`reassembles the reply from reads of ${chunk} byte(s) (${label(SPP, mode)})`, async () => {
        const s = await streamingDevice(SPP, mode);
        await expect(readMidStream(s, chunk)).resolves.toMatchObject(BENCH_STATUS);
        expect(expectingAck(s.client)).toBe(0);
        expect(s.pushes).toHaveLength(0);
        expectEveryPacket(s);
      });
    }

    it(`takes the reply after an ACK that was spent on the read (${label(SPP, mode)})`, async () => {
      /* toggleLed() does not wait for its ACK while streaming, so when that
         ACK lands while a status read is in flight, it is counted as the
         read's. The read then waits for its status on its own, and the reply,
         a packet later, ACK and all, has to reach it rather than the push path.
         That ACK is the one toggleLed was owed, so nothing is owed after it:
         left owing, it would keep a stop from ending at its ACK (DEV-1700). */
      const s = await streamingDevice(SPP, mode);
      s.pump(3);
      await s.client.toggleLed();
      const read = s.client.getStatus();
      await tick();
      expect(s.device.queued).toHaveLength(2);
      const reply = s.device.queued.splice(1);
      s.pump(2);
      await tick();
      expect(expectingAck(s.client)).toBe(0);
      s.device.queued.push(...reply);
      s.pump(2);
      await expect(read).resolves.toMatchObject(BENCH_STATUS);
      expect(expectingAck(s.client)).toBe(0);
      expect(unclaimedAcks(s.client)).toBe(0);
      expect(s.pushes).toHaveLength(0);
      expectEveryPacket(s);
    });
  }
});

describe('getStatus while streaming, before the status width is known', () => {
  /* A Shimmer3 sends one status byte, and a Shimmer3R before LogAndStream
     v1.00.024 one too, so where a status reply ends depends on the versions.
     They cannot be read mid-stream, their replies would have to get past the
     stream parser, and setting a CRC reads them, so this is a host that
     streams over a byte stream with no CRC and never read them. */
  it('rejects at once over a byte stream with no CRC, and sends nothing', async () => {
    const s = await streamingDevice(SPP, CRC_MODE.OFF, false);
    s.pump(3);
    const before = s.t.writes.length;
    await expect(s.client.getStatus()).rejects.toThrow(/before the stream started/);
    expect(s.t.writes.length).toBe(before);
    s.pump(3);
    expectEveryPacket(s);
  });

  it('reads it over BLE with no CRC, where the reply arrives whole', async () => {
    const s = await streamingDevice(LINKS[1], CRC_MODE.OFF, false);
    await expect(readMidStream(s)).resolves.toMatchObject(BENCH_STATUS);
    expectEveryPacket(s);
  });
});
