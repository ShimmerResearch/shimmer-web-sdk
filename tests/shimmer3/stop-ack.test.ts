/**
 * A Shimmer3's stop ends at its own ACK (DEV-1693).
 *
 * Packets go on arriving for a while after STOP_STREAMING, and the stop's ACK
 * comes behind the last of them. The stream parser keeps that tail, takes the
 * ACK at a packet boundary, and ends the stream there; what follows the ACK
 * goes to the control plane. A status push in the tail is reported, before the
 * ACK or after it, and its leading ACK is not taken for the stop's. With no ACK,
 * the stop ends at a 3 s cap. Until 0.5.45 the tail ran until the link had been
 * quiet for 300 ms, and the last packet was discarded.
 *
 * HARDWARE-VERIFY: these tails are scripted. No Shimmer3 has been stopped
 * against the ACK rule, over classic Bluetooth or BLE.
 */
import { describe, it, expect, vi } from 'vitest';
import { Shimmer3Client } from '../../src/devices/shimmer3/Shimmer3Client.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { SensorBitmapShimmer3 } from '../../src/devices/shimmer3r/SensorBitmap.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import type { Shimmer3DeviceStatus } from '../../src/devices/shimmer3r/protocol.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const INSTREAM = OPCODES.INSTREAM_CMD_RESPONSE;
const STATUS = OPCODES.STATUS_RESPONSE;

// 51.2 Hz, gyro X/Y/Z, u24 timestamps: 10-byte packets (transport-loopback.test.ts)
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
/** rtcSet and sdPresent: no longer sensing. */
const STOPPED = 0x04 | 0x20;

function gyroFrame(ts: number, x = 1, y = 2, z = 3): number[] {
  const be16 = (v: number): number[] => [(v >> 8) & 0xff, v & 0xff];
  return [0x00, ts & 0xff, (ts >> 8) & 0xff, (ts >> 16) & 0xff, ...be16(x), ...be16(y), ...be16(z)];
}

/**
 * A streaming Shimmer3 over a byte stream. `device.tail` is what it sends after
 * STOP_STREAMING, one read per entry, a few ms apart.
 */
async function streaming() {
  const t = new LoopbackTransport({ capabilities: { framed: false }, deviceName: 'Shimmer3-TEST' });
  const device = { tail: [] as number[][] };
  t.setOnWrite((bytes, tr) => {
    const op = bytes[0];
    const later = (msg: number[], ms = 0): void => {
      setTimeout(() => tr.notify(msg), ms);
    };
    if (op === OPCODES.GET_DEVICE_VERSION_COMMAND) later([OPCODES.DEVICE_VERSION_RESPONSE, 3]);
    else if (op === OPCODES.GET_FW_VERSION_COMMAND)
      later([OPCODES.FW_VERSION_RESPONSE, 3, 0, 0, 0, 15, 0]);
    else if (op === OPCODES.GET_DAUGHTER_CARD_ID_COMMAND)
      later([ACK, OPCODES.DAUGHTER_CARD_ID_RESPONSE, 3, 48, 4, 2]);
    else if (op === OPCODES.INQUIRY_COMMAND) later([ACK, ...INQUIRY_MSG]);
    else if (op === OPCODES.STOP_STREAMING_COMMAND) {
      device.tail.forEach((read, i) => later(read, 10 * (i + 1)));
    } else if (op !== OPCODES.GET_SAMPLING_RATE_COMMAND) later([ACK]);
  });
  const client = new Shimmer3Client({ debug: false, transport: t });
  await client.connect();
  await client.inquiry();
  await client.startStreaming();
  const frames: number[] = [];
  client.onStreamFrame = (oc) => {
    const ts = oc.get('TIMESTAMP', 'raw');
    if (ts) frames.push(ts.value);
  };
  const pushes: Shimmer3DeviceStatus[] = [];
  client.onDeviceStatus = (s) => pushes.push(s);
  return { t, client, device, frames, pushes };
}

/** Packets at 640-tick steps from `ts`, all in one read. */
function packets(ts: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => gyroFrame(ts + 640 * i)).flat();
}

describe('Shimmer3Client stop: the stream ends at the stop’s ACK', () => {
  it('resolves at the ACK, without waiting for the link to go quiet, and keeps the last packet', async () => {
    const { t, client, device, frames } = await streaming();
    t.notify(packets(1000, 3));
    device.tail = [gyroFrame(1000 + 640 * 3), [ACK]];
    const t0 = Date.now();
    await client.stopStreaming();
    // The ACK is the tail's second read, ~20 ms in; the quiet period was 300 ms
    expect(Date.now() - t0).toBeLessThan(200);
    // The packet in front of the ACK too, which no preamble ever followed
    expect(frames).toEqual([1000, 1640, 2280, 2920]);
    // And the link is free
    const res = await client.setSensors(SensorBitmapShimmer3.SENSOR_GYRO);
    expect(res.enabledSensors).toBe(SensorBitmapShimmer3.SENSOR_GYRO);
  });

  it('takes the ACK at the end of a read that holds the last packets', async () => {
    const { t, client, device, frames } = await streaming();
    t.notify(packets(1000, 2));
    device.tail = [[...packets(2280, 2), ACK]];
    const t0 = Date.now();
    await client.stopStreaming();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(frames).toEqual([1000, 1640, 2280, 2920]);
  });

  it('reports a push in the same read behind the ACK by the time the stop returns', async () => {
    const { t, client, device, frames, pushes } = await streaming();
    t.notify(packets(1000, 2));
    device.tail = [[...gyroFrame(2280), ACK, ACK, INSTREAM, STATUS, STOPPED]];
    await client.stopStreaming();
    expect(frames).toHaveLength(3);
    expect(pushes.map((p) => p.sensing)).toEqual([false]);
  });

  it('reports a push that comes in a later read than the ACK, on the control plane', async () => {
    const { t, client, device, pushes } = await streaming();
    t.notify(packets(1000, 2));
    device.tail = [
      [...gyroFrame(2280), ACK],
      [ACK, INSTREAM, STATUS, STOPPED],
    ];
    await client.stopStreaming();
    await vi.waitFor(() => expect(pushes.map((p) => p.sensing)).toEqual([false]));
  });

  it('reports a push before the ACK, and does not take its ACK for the stop’s', async () => {
    const { t, client, device, frames, pushes } = await streaming();
    t.notify(packets(1000, 2));
    device.tail = [
      gyroFrame(2280),
      [ACK, INSTREAM, STATUS, STOPPED],
      // Taken for the stop's ACK, the push's would have ended the stream before this
      gyroFrame(2920),
      [ACK],
    ];
    const t0 = Date.now();
    await client.stopStreaming();
    expect(Date.now() - t0).toBeLessThan(250);
    expect(pushes.map((p) => p.sensing)).toEqual([false]);
    expect(frames).toEqual([1000, 1640, 2280, 2920]);
  });

  it('waits for the rest of a push whose first two bytes end a read', async () => {
    const { t, client, device, pushes } = await streaming();
    t.notify(packets(1000, 2));
    device.tail = [[...gyroFrame(2280), ACK, INSTREAM], [STATUS, STOPPED], [ACK]];
    await client.stopStreaming();
    expect(pushes.map((p) => p.sensing)).toEqual([false]);
  });

  it('ends at an ACK that comes before any packet', async () => {
    const { client, device, frames } = await streaming();
    device.tail = [[ACK]];
    const t0 = Date.now();
    await client.stopStreaming();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(frames).toHaveLength(0);
  });

  it('with no ACK, ends at the cap and discards the tail', async () => {
    const { t, client, device, frames } = await streaming();
    t.notify(packets(1000, 3));
    device.tail = [gyroFrame(1000 + 640 * 3)];
    const t0 = Date.now();
    await client.stopStreaming();
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(2900);
    expect(took).toBeLessThan(4000);
    // The last packet, with no preamble or ACK behind it, is discarded at the cap
    expect(frames).toEqual([1000, 1640, 2280]);
    const res = await client.setSensors(SensorBitmapShimmer3.SENSOR_GYRO);
    expect(res.enabledSensors).toBe(SensorBitmapShimmer3.SENSOR_GYRO);
  });
});
