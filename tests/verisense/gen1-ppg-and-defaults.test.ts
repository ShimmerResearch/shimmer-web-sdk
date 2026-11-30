/**
 * DEV-1633: 1st-generation PPG, and the IMU defaults used when a Verisense has
 * no calibration for a sensor.
 *
 * The vectors are shimmer-host-core's (tests/verisense_data_block_cases.rs,
 * tests/verisense_default_alignment.rs); java-reference.test.ts replays the
 * Java driver's own decodes. These cover what those do not: the refusals, the
 * seeded blob and the default agreeing, the API kept, and the warning.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SensorPPG,
  VERISENSE_PPG_CHANNEL_BITS,
} from '../../src/devices/verisense/sensors/SensorPPG.js';
import { SensorLIS2DW12 } from '../../src/devices/verisense/sensors/SensorLIS2DW12.js';
import { SensorLSM6DSV } from '../../src/devices/verisense/sensors/SensorLSM6DSV.js';
import {
  CalibSensorId,
  parseCalibrationBlob,
  serializeCalibrationBlob,
} from '../../src/devices/verisense/calibration.js';
import {
  VERISENSE_DEFAULT_CALIBRATION_WARNING,
  buildDefaultVerisenseCalibrationSet,
  defaultVerisenseImuCalibration,
} from '../../src/devices/verisense/calibrationDefaults.js';
import {
  ASM_COMMAND,
  ASM_PROPERTY,
  type AsmProperty,
} from '../../src/devices/verisense/constants.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import type { StreamPacket } from '../../src/devices/verisense/VerisenseTypes.js';
import {
  buildHeader,
  buildMessage,
  buildProductionConfigPayload,
  STREAM_FRAME_HEADER,
} from '../../src/devices/verisense/protocol.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import * as sdk from '../../src/index.js';

const unhex = (s: string): Uint8Array =>
  Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));

/** A 72-byte operational config: header 0x5A and the given bytes. */
function op(bytes: Record<number, number>): Uint8Array {
  const out = new Uint8Array(72);
  out[0] = 0x5a;
  for (const [i, v] of Object.entries(bytes)) out[Number(i)] = v;
  return out;
}

function i16(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 2);
  values.forEach((v, i) => {
    out[2 * i] = v & 0xff;
    out[2 * i + 1] = (v >> 8) & 0xff;
  });
  return out;
}

/** One-entry LSM6DSV FIFO payload: count u16, then tag<<3 and x, y, z. */
function lsm6dsvEntry(tag: number, xyz: number[]): Uint8Array {
  return Uint8Array.from([1, 0, tag << 3, ...i16(xyz)]);
}

/** Relative closeness for values the Java driver computes by a precomputed inverse. */
function expectTripleClose(actual: number[], expected: number[], rel = 1e-12): void {
  actual.forEach((a, i) => {
    const e = expected[i];
    expect(Math.abs(a - e), `axis ${i}: ${a} vs ${e}`).toBeLessThanOrEqual(
      rel * Math.max(Math.abs(a), Math.abs(e)),
    );
  });
}

// ---------------------------------------------------------------------------
// 1st-generation PPG
// ---------------------------------------------------------------------------

describe('1st-generation PPG (DEV-1633)', () => {
  // shimmer-host-core verisense_data_block_cases.rs: SR63-1, firmware 1.2.110,
  // red and IR on (GEN_CFG_1 0x30), ADC range 1 (byte 60 = 0x20).
  it('reads channels and ADC range from the config, MSB first, in nA', () => {
    const s = new SensorPPG();
    s.applyOperationalConfig(op({ 2: 0x30, 60: 0x20 }));
    expect([s.red, s.ir, s.green, s.blue]).toEqual([true, true, false, false]);
    expect(s.adcResolutionIndex).toBe(1);

    const out = s.parsePayload(unhex('FFFFFF010203000000000000'));
    expect(out).toHaveLength(2);
    expect(out[0].RED).toEqual({
      raw: 524287,
      cal: 127.999755859375,
      units: { raw: 'counts', cal: 'nA' },
    });
    expect(out[0].IR).toEqual({
      raw: 0x10203,
      cal: 16.125732421875,
      units: { raw: 'counts', cal: 'nA' },
    });
    for (const sample of out) {
      for (const ch of [sample.RED!, sample.IR!]) expect(ch.cal).toBeGreaterThanOrEqual(0);
    }
  });

  it('keeps the channels in red, IR, green, blue order', () => {
    const s = new SensorPPG();
    s.applyOperationalConfig(
      op({ 2: VERISENSE_PPG_CHANNEL_BITS.RED | VERISENSE_PPG_CHANNEL_BITS.GREEN }),
    );
    expect(Object.keys(s.parsePayload(new Uint8Array(6))[0])).toEqual(['RED', 'GREEN']);
    s.applyOperationalConfig(op({ 2: 0x74 }));
    expect(Object.keys(s.parsePayload(new Uint8Array(12))[0])).toEqual([
      'RED',
      'IR',
      'GREEN',
      'BLUE',
    ]);
  });

  it('refuses, and counts, a block that is not a whole number of samples', () => {
    const s = new SensorPPG();
    s.applyOperationalConfig(op({ 2: 0x30 }));
    expect(s.parsePayload(new Uint8Array(7))).toEqual([]);
    expect(s.blockErrors).toBe(1);
    expect(s.lastBlockError).toMatch(/7 bytes is not a whole number of RED\+IR samples/);
  });

  it('refuses, and counts, data when no channel is enabled', () => {
    const s = new SensorPPG();
    s.applyOperationalConfig(op({ 2: 0x00 }));
    expect(s.parsePayload(new Uint8Array(3))).toEqual([]);
    expect(s.blockErrors).toBe(1);
    expect(s.parsePayload(new Uint8Array(0))).toEqual([]);
    expect(s.blockErrors).toBe(1); // an empty block is not an error
  });

  it('still takes its channels and ADC range from setChannels and setAdcResolutionIndex', () => {
    const s = new SensorPPG();
    s.setChannels({ GREEN: true });
    s.setAdcResolutionIndex(3);
    const [sample] = s.parsePayload(unhex('040000'));
    expect(sample.GREEN?.raw).toBe(262144);
    expect(sample.GREEN?.cal).toBe(1024);
  });

  it('drops the 16 bytes of LED currents a stream frame carries, and refuses a frame too short for them', () => {
    const v = new VerisenseBleDevice({ debug: false });
    v.applyOperationalConfig(op({ 2: 0x20, 60: 0x01 }));
    const packets: StreamPacket[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    const handle = (v as unknown as { _handleStreamingPayload(p: Uint8Array): void })
      ._handleStreamingPayload;

    // One red sample, 16 bytes of LED currents, a CRC (stripped, not checked here)
    handle.call(
      v,
      Uint8Array.from([4, 0, 0, 0, 0x04, 0x00, 0x00, ...new Array(16).fill(0x7f), 0, 0]),
    );
    expect(packets[0].decoded).toHaveLength(1);
    expect((packets[0].decoded as Array<{ RED: { raw: number } }>)[0].RED.raw).toBe(262144);
    // The packet's raw payload is still everything after the header
    expect(packets[0].rawPayload).toHaveLength(3 + 16);

    // shimmer-host-core: a PPG frame cut to 21 bytes is refused
    handle.call(
      v,
      new Uint8Array(21).fill(0).map((_, i) => (i === 0 ? 4 : 0)),
    );
    expect(packets[1].decoded).toEqual([]);
    expect(v.ppg.blockErrors).toBe(1);
    expect(v.ppg.lastBlockError).toMatch(/too short for the 16 bytes of LED currents/);
  });

  it('leaves hub frames as they are', () => {
    const v = new VerisenseBleDevice({ debug: false });
    v.ppg.setHubMode(true);
    v.ppg.setFirmwareVersion({ major: 2, minor: 1, internal: 5 }); // 9-byte samples, no count
    const packets: StreamPacket[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    const handle = (v as unknown as { _handleStreamingPayload(p: Uint8Array): void })
      ._handleStreamingPayload;
    handle.call(v, Uint8Array.from([4, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, 0, 0]));
    expect((packets[0].decoded as Array<{ leds: number[] }>)[0].leds).toEqual([1, 2, 3]);
  });

  it('exports the channel table and the LED-current length', () => {
    expect(sdk.VERISENSE_PPG_CHANNELS).toEqual(['RED', 'IR', 'GREEN', 'BLUE']);
    expect(sdk.VERISENSE_PPG_CHANNEL_BITS).toEqual({
      RED: 0x20,
      IR: 0x10,
      GREEN: 0x40,
      BLUE: 0x04,
    });
    expect(sdk.VERISENSE_PPG_STREAM_LED_CURRENT_BYTES).toBe(16);
  });
});

// ---------------------------------------------------------------------------
// Default calibration
// ---------------------------------------------------------------------------

const ACCEL_SENS = [1671.665922915, 835.832961457, 417.916480729, 208.958240364];

describe('Verisense default calibration with no blob (DEV-1633)', () => {
  // shimmer-host-core verisense_data_block_cases.rs: SR61-4, firmware 1.2.110
  it('LIS2DW12: [y, z, x] / sens at every range', () => {
    ACCEL_SENS.forEach((sens, range) => {
      const s = new SensorLIS2DW12();
      s.applyOperationalConfig(op({ 1: 0x80, 5: 0x54, 6: range << 4 }));
      const out = s.parsePayload(i16([1000, -1000, 4096, 0, 0, 0]));
      expect(out).toHaveLength(2);
      expect(out[0].raw).toEqual([1000, -1000, 4096]);
      expectTripleClose(out[0].cal, [-1000 / sens, 4096 / sens, 1000 / sens]);
    });
  });

  // shimmer-host-core verisense_default_alignment.rs Test_05
  it('LIS2MDL mag: [x, z, y] / 667, in gauss (local_flux)', () => {
    const s = new SensorLSM6DSV();
    s.applyOperationalConfig(op({ 1: 0x60, 4: 0x04, 18: 0x03, 19: 0x03 }));
    const [sample] = s.parsePayload(lsm6dsvEntry(0x0e, [667, -1334, 2001]));
    expect(sample.mag?.units).toBe('local_flux');
    expectTripleClose(sample.mag!.cal, [1, 3, -2]);
  });

  // shimmer-host-core verisense_default_alignment.rs Test_04: the default is
  // exactly what the seeded blob gives, at every range of every sensor.
  it('decodes as the seeded blob does, sensor by sensor and range by range', () => {
    const seeded = parseCalibrationBlob(
      serializeCalibrationBlob(
        buildDefaultVerisenseCalibrationSet({
          hwVerMajor: 68,
          hwVerMinor: 9,
          fwVerMajor: 2,
          fwVerMinor: 0,
          fwVerPatch: 9,
        }),
      ),
    );
    const raw = [1234, -2345, 3456];
    const both = (config: Uint8Array, tag: number): [number[], number[]] => {
      const byDefault = new SensorLSM6DSV();
      const byBlob = new SensorLSM6DSV();
      byBlob.applyCalibration(seeded);
      byDefault.applyOperationalConfig(config);
      byBlob.applyOperationalConfig(config);
      const pick = (s: SensorLSM6DSV): number[] => {
        const [e] = s.parsePayload(lsm6dsvEntry(tag, raw));
        return (e.accel ?? e.gyro ?? e.mag)!.cal;
      };
      return [pick(byDefault), pick(byBlob)];
    };
    for (let fsXl = 0; fsXl < 4; fsXl++) {
      const [d, b] = both(op({ 1: 0x60, 18: (fsXl << 4) | 3, 19: 3 }), 0x02);
      expectTripleClose(d, b, 1e-6);
      expectTripleClose(d, [
        -2345 / ACCEL_SENS[fsXl],
        3456 / ACCEL_SENS[fsXl],
        1234 / ACCEL_SENS[fsXl],
      ]);
    }
    for (let fsG = 0; fsG < 5; fsG++) {
      const [d, b] = both(op({ 1: 0x60, 18: 3, 19: (fsG << 4) | 3 }), 0x01);
      expectTripleClose(d, b, 1e-6);
    }
    const [d, b] = both(op({ 1: 0x60, 4: 0x04, 18: 3, 19: 3 }), 0x0e);
    expectTripleClose(d, b, 1e-6);
  });

  it('caps a gyro full-scale code above ±2000 dps at ±2000 dps, as Java does', () => {
    const s = new SensorLSM6DSV();
    s.applyOperationalConfig(op({ 1: 0x60, 18: 3, 19: (0x0c << 4) | 3 }));
    const [e] = s.parsePayload(lsm6dsvEntry(0x01, [1000, 0, 0]));
    expectTripleClose(e.gyro!.cal, [0, 0, 1000 / 14.285714286]);
  });

  it('defaultVerisenseImuCalibration gives the seed, and nothing for an unknown range', () => {
    expect(defaultVerisenseImuCalibration(CalibSensorId.LIS2DW12_ACCEL, 0, 1)).toEqual({
      bias: [0, 0, 0],
      sens: [ACCEL_SENS[0], ACCEL_SENS[0], ACCEL_SENS[0]],
      align: [0, 1, 0, 0, 0, 1, 1, 0, 0],
    });
    expect(defaultVerisenseImuCalibration(CalibSensorId.LIS2MDL_MAG, 0, 2)?.align).toEqual([
      1, 0, 0, 0, 0, 1, 0, 1, 0,
    ]);
    expect(defaultVerisenseImuCalibration(CalibSensorId.LSM6DSV_GYRO, 5, 2)).toBeNull();
    expect(defaultVerisenseImuCalibration(CalibSensorId.LSM6DSV_ACCEL, 0, 1)).toBeNull();
  });

  it('a device calibration block still wins over the default', () => {
    const s = new SensorLSM6DSV();
    const blob = serializeCalibrationBlob({
      hwVerMajor: 68,
      hwVerMinor: 9,
      fwVerMajor: 2,
      fwVerMinor: 0,
      fwVerPatch: 9,
      blocks: [
        {
          sensorId: CalibSensorId.LIS2MDL_MAG,
          range: 0,
          imu: { bias: [0, 0, 0], sens: [1, 1, 1], align: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
        },
      ],
    });
    s.applyCalibration(parseCalibrationBlob(blob));
    s.applyOperationalConfig(op({ 1: 0x60, 4: 0x04, 18: 3, 19: 3 }));
    const warnings: string[] = [];
    s.onDefaultCalibration = (name) => warnings.push(name);
    const [e] = s.parsePayload(lsm6dsvEntry(0x0e, [1, 2, 3]));
    expect(e.mag?.cal).toEqual([1, 2, 3]);
    expect(e.mag?.units).toBe('local_flux'); // gauss with a blob too
    expect(warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The warning, end to end
// ---------------------------------------------------------------------------

/** A 1st-generation Verisense (SR63-1, firmware 1.2.110) on a loopback link. */
async function connectedGen1(config: Uint8Array) {
  const prod = buildProductionConfigPayload({
    manufacturingOrderNumberHex: '26011401',
    macIdHex: 'A1B2',
    revHwMajor: 63,
    revHwMinor: 1,
    revFwMajor: 1,
    revFwMinor: 2,
    revFwInternal: 110,
  });
  const t = new LoopbackTransport();
  t.setOnWrite((bytes, tr) => {
    const command = bytes[0] & 0xf0;
    const property = (bytes[0] & 0x0f) as AsmProperty;
    if (command === ASM_COMMAND.READ) {
      const payload =
        property === ASM_PROPERTY.PRODUCTION_CONFIGURATION
          ? prod
          : property === ASM_PROPERTY.OPERATIONAL_CONFIGURATION
            ? config
            : new Uint8Array(56).fill(0xff);
      setTimeout(
        () => tr.notify(buildMessage(ASM_COMMAND.RESPONSE, property, Array.from(payload))),
        0,
      );
    } else if (command === ASM_COMMAND.WRITE) {
      setTimeout(() => tr.notify([buildHeader(ASM_COMMAND.ACK, property), 0x00, 0x00]), 0);
    }
  });
  const v = new VerisenseBleDevice({ debug: false, transport: t });
  await v.connect();
  return { v, t };
}

/** A Java reference stream payload (with its CRC), as the device frames it. */
function javaFrame(name: string, index: number): Uint8Array {
  const path = fileURLToPath(new URL('./fixtures/java-verisense-reference.tsv', import.meta.url));
  const line = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`BLOCK\t${name}\t${index}\t`))!;
  const payload = unhex(line.split('\t')[3]);
  return Uint8Array.from([
    STREAM_FRAME_HEADER,
    payload.length & 0xff,
    payload.length >> 8,
    ...payload,
  ]);
}

describe('VerisenseBleDevice with no calibration read (DEV-1633)', () => {
  it('decodes a 1st-generation PPG frame off the link, and warns about the IMU defaults once per connection', async () => {
    // ppg_channels0: red only, ADC range 0, PPG_SR 50 Hz; and the LIS2DW12 on
    const config = op({ 1: 0x98, 2: 0x20, 60: 0x01 });
    const { v, t } = await connectedGen1(config);
    expect(v.ppg.hubMode).toBe(false);

    const packets: StreamPacket[] = [];
    const statuses: string[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    v.onStatus = (msg) => statuses.push(msg);
    await v.startStreaming();
    t.notify(javaFrame('ppg_channels0', 0));
    const ppg = packets[0].decoded as Array<{ RED: { raw: number; cal: number } }>;
    expect(ppg).toHaveLength(17);
    expect(ppg.slice(0, 6).map((s) => s.RED.raw)).toEqual([0, 524287, 524287, 262144, 74565, 1]);
    expect(ppg[3].RED.cal).toBe(16);
    expect(statuses).not.toContain(VERISENSE_DEFAULT_CALIBRATION_WARNING);

    // The LIS2DW12 with no calibration read: warned once, however many samples
    t.notify(javaFrame('lis2dw12_range0', 0));
    t.notify(javaFrame('lis2dw12_range0', 1));
    expect(packets.slice(1).map((p) => (p.decoded as unknown[]).length)).toEqual([32, 32]);
    expect(statuses.filter((m) => m === VERISENSE_DEFAULT_CALIBRATION_WARNING)).toHaveLength(1);
  });

  it('warns again on the next connection', async () => {
    const { v, t } = await connectedGen1(op({ 1: 0x98 }));
    const statuses: string[] = [];
    v.onStatus = (msg) => statuses.push(msg);
    await v.startStreaming();
    t.notify(javaFrame('lis2dw12_range0', 0));
    await v.stopStreaming().catch(() => undefined);
    // Reconnect as a host does: a new connection, not a second connect on the
    // live one. This scripted device answers every write, the stop's and the
    // disconnect request's included, after the client has stopped listening,
    // so each reply is let land before the next step.
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
    await settle();
    await v.disconnect();
    await settle();
    await v.connect();
    await v.startStreaming();
    t.notify(javaFrame('lis2dw12_range0', 1));
    expect(statuses.filter((m) => m === VERISENSE_DEFAULT_CALIBRATION_WARNING)).toHaveLength(2);
  });

  it('exports the warning, and says what changed', () => {
    expect(sdk.VERISENSE_DEFAULT_CALIBRATION_WARNING).toBe(VERISENSE_DEFAULT_CALIBRATION_WARNING);
    expect(VERISENSE_DEFAULT_CALIBRATION_WARNING).toMatch(/0\.5\.36/);
    expect(VERISENSE_DEFAULT_CALIBRATION_WARNING).toMatch(/gauss/);
  });
});
