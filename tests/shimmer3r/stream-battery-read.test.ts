/**
 * A battery read while streaming.
 *
 * The firmware answers GET_VBATT (0x95) with `[ACK][0x8A][0x94][adc lo][adc hi]
 * [charger]`, the ACK staged at the front of the reply and one CRC over the lot
 * when the link has one (`ShimBt_processCmd`, log-and-stream-common
 * `Comms/shimmer_bt_uart.c`). While streaming, the reply goes into the same
 * transmit ring as the data packets, so it lands between two of them.
 *
 * The stream parser knew bare ACKs and NACKs, status replies and pushes, and
 * event records, but not this. It resynced through the reply as junk, the
 * packet in front of it went with it, and `getBattery()` rejected with "ACK
 * timeout". That was every CRC mode over a byte stream, where every byte goes
 * through the stream parser, and BLE with a CRC on, where every notification
 * does. Over BLE with no CRC the reply arrives in a notification of its own,
 * which never reaches the stream parser, so the read worked there.
 */
import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { appendCrc, CRC_MODE, type CrcMode } from '../../src/devices/shimmer3r/crcMode.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import type { Shimmer3DeviceStatus } from '../../src/devices/shimmer3r/protocol.js';
import type { WiredBatteryStatus } from '../../src/devices/dock/protocol.js';
import { versionReply } from './configFirmware.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const INSTREAM = OPCODES.INSTREAM_CMD_RESPONSE;
const STATUS = OPCODES.STATUS_RESPONSE;
const VBATT = OPCODES.VBATT_RESPONSE;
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

/** The battery reply's payload: `BattStatusRaw`, a 12-bit ADC reading and the charger bits. */
const BATT_RAW = [0x00, 0x0a, 0x40];
const BATT = { adcValue: 0x0a00, chargingStatusRaw: 0x40 };
/** A second reading, so two reads in a row cannot both be the first's answer. */
const BATT_RAW_LATER = [0x34, 0x0b, 0x00];
const BATT_LATER = { adcValue: 0x0b34, chargingStatusRaw: 0x00 };

/** Sensing, RTC set, streaming, SD present; USB unplugged. */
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
 * firmware's transmit ring puts it. A stop's ACK is queued the same way, and
 * no packet follows it.
 */
async function streamingDevice(link: Link, mode: CrcMode) {
  const t = new LoopbackTransport({ capabilities: { framed: link.framed } });
  const device = {
    crc: CRC_MODE.OFF as CrcMode,
    streaming: false,
    battery: BATT_RAW,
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
    } else if (op === OPCODES.STOP_STREAMING_COMMAND) {
      reply([ACK]);
      device.streaming = false;
    } else if (op === OPCODES.GET_VBATT_COMMAND) {
      // The ACK is always there: the firmware stages it in front of every reply.
      reply([ACK, INSTREAM, VBATT, ...device.battery]);
    } else if (op === OPCODES.GET_STATUS_COMMAND) {
      reply([ACK, INSTREAM, STATUS, ...STREAMING_STATUS]);
    } else reply([ACK]);
  });

  const client = new Shimmer3RClient({ debug: false });
  await client.connect(t);
  await client.inquiry();
  // The status width comes from the versions, which a host reads at connect.
  await client.readDeviceVersion();
  await client.readFwVersion();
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
     * lot in a single read. With `joined`, what was queued and the packet behind
     * it share a notification, which the BLE module does when they reach it
     * together.
     */
    pump(n: number, chunk?: number | 'whole' | 'joined'): void {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < n; i++) {
        const frame = wireFrame(ts, device.crc);
        if (chunk === 'joined') parts.push(concat([...device.queued.splice(0), frame]));
        else parts.push(...device.queued.splice(0), frame);
        sent.push(ts);
        ts += TICKS_PER_FRAME;
      }
      if (!chunk || chunk === 'joined') {
        for (const p of parts) t.notify(p);
        return;
      }
      const all = concat(parts);
      const step = chunk === 'whole' ? all.length : chunk;
      for (let at = 0; at < all.length; at += step) t.notify(all.slice(at, at + step));
    },
    /**
     * As {@link pump} with one notification per message, but each in an event
     * of its own, as Web Bluetooth and Web Serial deliver them, so what the
     * client does between two of them happens before the second.
     */
    async pumpEach(n: number): Promise<void> {
      for (let i = 0; i < n; i++) {
        for (const p of [...device.queued.splice(0), wireFrame(ts, device.crc)]) {
          t.notify(p);
          await tick();
        }
        sent.push(ts);
        ts += TICKS_PER_FRAME;
      }
    },
    /**
     * The last packet, then what was queued behind it, and nothing after: the
     * end of a stream. One notification per message, or with `joined`, the
     * queued replies in one notification, as a bench Shimmer3R sent a battery
     * reply and a stop's ACK over BLE: `ff 8a 94 34 0b 40 ff`.
     */
    finish(shape: 'each' | 'joined' = 'each'): void {
      t.notify(wireFrame(ts, device.crc));
      sent.push(ts);
      ts += TICKS_PER_FRAME;
      const queued = device.queued.splice(0);
      if (shape === 'joined') t.notify(concat(queued));
      else for (const p of queued) t.notify(p);
    },
  };
}

type Session = Awaited<ReturnType<typeof streamingDevice>>;

const internals = (client: Shimmer3RClient) =>
  client as unknown as {
    _expectingAck: number;
    _streamUnclaimedAcks: number;
    _streaming: boolean;
  };

/** Nothing owes an ACK any more: the waited-for count, and the one toggleLed leaves. */
function expectNoAcksOwed(s: Session): void {
  expect(internals(s.client)._expectingAck).toBe(0);
  expect(internals(s.client)._streamUnclaimedAcks).toBe(0);
}

/** Ask for the battery, and send the reply between packets as the firmware does. */
async function readMidStream(s: Session, chunk?: number | 'whole'): Promise<WiredBatteryStatus> {
  s.pump(3, chunk);
  const read = s.client.getBattery();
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

describe('getBattery while streaming, the reply between two packets', () => {
  for (const [link, mode] of CASES) {
    it(`resolves with the battery, and every packet is kept (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      await expect(readMidStream(s)).resolves.toMatchObject(BATT);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
      expect(s.pushes).toHaveLength(0);
    });

    it(`reads twice in a row (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      await expect(readMidStream(s)).resolves.toMatchObject(BATT);
      s.device.battery = BATT_RAW_LATER;
      await expect(readMidStream(s)).resolves.toMatchObject(BATT_LATER);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
    });

    it(`reads the status, then the battery (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      s.pump(3);
      const status = s.client.getStatus();
      await tick();
      s.pump(2);
      await expect(status).resolves.toMatchObject({ streaming: true, usbPluggedIn: false });
      await expect(readMidStream(s)).resolves.toMatchObject(BATT);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
      expect(s.pushes).toHaveLength(0);
    });

    it(`keeps a status push that lands in front of the reply (${label(link, mode)})`, async () => {
      /* The push reaches onDeviceStatus, and the reply the read. Between
         packets the push's ACK prefix is not spent as the read's: it
         acknowledges no command. In a BLE notification of its own, with no
         CRC, it cannot be told from a command's ACK with a status behind it,
         so it is spent there, and the read waits for its reply on its own,
         which then comes ACK and all. */
      const s = await streamingDevice(link, mode);
      s.pump(3);
      const read = s.client.getBattery();
      await tick();
      const reply = s.device.queued.splice(0);
      s.push(LOGGING_WITH_AUDIO, mode !== CRC_MODE.TWO_BYTE);
      s.device.queued.push(...reply);
      await s.pumpEach(3);
      await expect(read).resolves.toMatchObject(BATT);
      expect(s.pushes.map((p) => p.audioRecording)).toEqual([true]);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
    });

    for (const shape of ['each', 'joined'] as const) {
      const how = shape === 'joined' ? ', its ACK in the reply’s notification' : '';
      it(`answers before a stop sent behind it, which ends at its ACK (${label(link, mode)}${how})`, async () => {
        /* The firmware answers in order: the battery's reply, then the stop's
           ACK, and no packet after it. The packet in front of the two has
           nothing behind it to test its timestamp against, so it is taken
           because the replies behind it run to the stop's ACK, and that needs
           the battery's own ACK counted on the way. Over BLE with no CRC, a
           notification that starts with the reply's ACK goes to the read, and
           the stop's ACK behind the reply has to be left for the stream. */
        const s = await streamingDevice(link, mode);
        s.pump(3);
        const read = s.client.getBattery();
        await tick();
        const startedAt = Date.now();
        const stop = s.client.stopStreaming();
        await tick();
        expect(s.device.queued).toHaveLength(2);
        s.finish(shape);
        await expect(read).resolves.toMatchObject(BATT);
        await stop;
        // At its ACK, not at the drain's 3 s cap
        expect(Date.now() - startedAt).toBeLessThan(1000);
        expect(internals(s.client)._streaming).toBe(false);
        expect(s.frames).toEqual(s.sent);
        expect(s.client.crcFailures).toBe(0);
        expectNoAcksOwed(s);
      });
    }

    it(`keeps the packet that shares the reply's notification (${label(link, mode)})`, async () => {
      const s = await streamingDevice(link, mode);
      s.pump(3);
      const read = s.client.getBattery();
      await tick();
      s.pump(3, 'joined');
      await expect(read).resolves.toMatchObject(BATT);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
    });
  }

  for (const mode of MODES) {
    it(`takes the reply from a read that also carries the packets around it (${label(SPP, mode)})`, async () => {
      const s = await streamingDevice(SPP, mode);
      await expect(readMidStream(s, 'whole')).resolves.toMatchObject(BATT);
      expectNoAcksOwed(s);
      expectEveryPacket(s);
    });

    for (const chunk of [1, 3]) {
      it(`reassembles the reply from reads of ${chunk} byte(s) (${label(SPP, mode)})`, async () => {
        const s = await streamingDevice(SPP, mode);
        await expect(readMidStream(s, chunk)).resolves.toMatchObject(BATT);
        expectNoAcksOwed(s);
        expectEveryPacket(s);
      });
    }

    it(`takes the reply after an ACK that was spent on the read (${label(SPP, mode)})`, async () => {
      /* toggleLed() does not wait for its ACK while streaming, so when that
         ACK lands while a battery read is in flight, it is counted as the
         read's. The read then waits for its reply on its own, and the reply, a
         packet later, ACK and all, has to reach it. That ACK is the one
         toggleLed was owed, so nothing is owed after it, and a stop then ends
         at its own ACK rather than taking it for toggleLed's. */
      const s = await streamingDevice(SPP, mode);
      s.pump(3);
      await s.client.toggleLed();
      const read = s.client.getBattery();
      await tick();
      expect(s.device.queued).toHaveLength(2);
      const reply = s.device.queued.splice(1);
      s.pump(2);
      await tick();
      expect(internals(s.client)._expectingAck).toBe(0);
      s.device.queued.push(...reply);
      s.pump(2);
      await expect(read).resolves.toMatchObject(BATT);
      expectNoAcksOwed(s);
      expectEveryPacket(s);

      const startedAt = Date.now();
      const stop = s.client.stopStreaming();
      await tick();
      s.finish();
      await stop;
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(s.frames).toEqual(s.sent);
    });
  }
});

describe('getStatus while streaming, with a stop sent behind it', () => {
  /* The same look-ahead as a battery read's: the status reply's ACK has to be
     counted on the way to the stop's, or over a link with no CRC the packet in
     front of the two waits for the drain's cap, and the read times out first. */
  for (const [link, mode] of CASES) {
    for (const shape of ['each', 'joined'] as const) {
      const how = shape === 'joined' ? ', its ACK in the reply’s notification' : '';
      it(`answers before the stop, which ends at its ACK (${label(link, mode)}${how})`, async () => {
        const s = await streamingDevice(link, mode);
        s.pump(3);
        const read = s.client.getStatus();
        await tick();
        const startedAt = Date.now();
        const stop = s.client.stopStreaming();
        await tick();
        expect(s.device.queued).toHaveLength(2);
        s.finish(shape);
        await expect(read).resolves.toMatchObject({ streaming: true, usbPluggedIn: false });
        await stop;
        expect(Date.now() - startedAt).toBeLessThan(1000);
        expect(internals(s.client)._streaming).toBe(false);
        expect(s.frames).toEqual(s.sent);
        expect(s.pushes).toHaveLength(0);
        expectNoAcksOwed(s);
      });
    }
  }
});
