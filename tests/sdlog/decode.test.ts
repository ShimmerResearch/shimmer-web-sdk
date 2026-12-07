import { describe, it, expect } from 'vitest';
import {
  decodeSdLogFile,
  decodeSdLogValue,
  decodeSdSession,
  SdLogFormatError,
  SDLOG_CLOCK_FREQ,
  SDLogHeaderBitmask as BM,
} from '../../src/devices/sdlog/index.js';
import {
  calibrateGsrDataToResistanceFromAmplifierEq,
  nudgeGsrResistance,
} from '../../src/devices/shimmer3r/calibration.js';
import { buildFile, buildPacket, buildSdLogHeader, encodeValue } from './fixtures.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ticksToMs = (ticks: number): number => (ticks / SDLOG_CLOCK_FREQ) * 1000;

const expectCode = (fn: () => unknown, code: string): void => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SdLogFormatError);
    expect((e as SdLogFormatError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected SdLogFormatError(${code})`);
};

describe('decodeSdLogValue — every datatype', () => {
  const cases: Array<[string, number[], number]> = [
    ['u8', [0xfe], 0xfe],
    ['u12', [0x34, 0x02], 0x0234],
    ['u14', [0xff, 0x3f], 0x3fff],
    ['u16', [0x01, 0xff], 0xff01],
    ['u16r', [0xff, 0x01], 0xff01],
    ['i16', [0xff, 0x7f], 32767],
    ['i16', [0x00, 0x80], -32768],
    ['i16', [0xfe, 0xff], -2],
    ['i16r', [0xff, 0xfe], -2],
    ['i16r', [0x12, 0x34], 0x1234],
    ['u24', [0x01, 0x02, 0x03], 0x030201],
    ['u24r', [0x01, 0x02, 0x03], 0x010203],
    ['i24r', [0xff, 0xff, 0xfd], -3],
    ['i24r', [0x7f, 0xff, 0xff], 8388607],
    ['u32r', [0x80, 0x00, 0x00, 0x01], 0x80000001],
    ['i32r', [0xff, 0xff, 0xff, 0xfc], -4],
    ['i32r', [0x7f, 0xff, 0xff, 0xff], 2147483647],
    ['i12*>', [0x7f, 0xf0], 2047],
    ['i12*>', [0x80, 0x00], -2048],
    ['i12*>', [0xff, 0xf0], -1],
    ['i12*>', [0x12, 0x30], 0x123],
  ];
  it.each(cases)('%s %j → %d', (type, bytes, expected) => {
    expect(decodeSdLogValue(new Uint8Array(bytes), 0, type as never)).toBe(expected);
  });

  it('round-trips every fixture encoding', () => {
    const samples: Array<[string, number]> = [
      ['u8', 200],
      ['u12', 4095],
      ['u14', 16383],
      ['u16', 65535],
      ['u16r', 51234],
      ['i16', -12345],
      ['i16r', -321],
      ['u24', 0xfedcba],
      ['u24r', 0xabcdef],
      ['i24r', -99999],
      ['u32r', 4000000000],
      ['i32r', -2000000000],
      ['i12*>', -1234],
    ];
    for (const [type, value] of samples) {
      const enc = new Uint8Array(encodeValue(type as never, value));
      expect(decodeSdLogValue(enc, 0, type as never), type).toBe(value);
    }
  });
});

describe('decodeSdLogFile — Shimmer3 basic decoding', () => {
  const enabled = BM.ACCEL_LN | BM.GSR;
  // The header's initial timestamp is the RTC when the file was created: here
  // 900 ticks after the first packet (raw 100) was sampled (DEV-1095).
  const initialTs = 1000;
  const firstTs = 100;

  const makeFile = (rtc: bigint): Uint8Array => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5], // u24 timestamps
      enabledSensors: enabled,
      gsrRange: 1,
      initialTimestampTicks: initialTs,
      rtcDifferenceTicks: rtc,
      // All-0xFF calibration blocks → no per-device calibration, so the LN accel
      // channels use the range-selected DEFAULT (Kionix KXRB 2g).
      calibFill: () => 0xff,
    });
    const gsrRaw = 2000;
    const pkt = (ts: number, ax: number): number[] =>
      buildPacket(ts, 3, [
        ...encodeValue('u12', ax),
        ...encodeValue('u12', 101),
        ...encodeValue('u12', 102),
        ...encodeValue('u16', gsrRaw),
      ]);
    return buildFile(header, pkt(100, 11), pkt(612, 12), pkt(1124, 13));
  };

  it('decodes values aligned 1:1 with header.channels', () => {
    const { header, records, truncated } = decodeSdLogFile(makeFile(0n));
    expect(truncated).toBe(false);
    expect(header.channels.map((c) => c.name)).toEqual([
      'LN_ACCEL_X',
      'LN_ACCEL_Y',
      'LN_ACCEL_Z',
      'GSR',
    ]);
    // LN accel channels are now emitted calibrated (m/(s^2)).
    expect(header.channels.slice(0, 3).every((c) => c.calibrated && c.unit === 'm/(s^2)')).toBe(
      true,
    );
    // Default Kionix KXRB 2g calibration (SensorKionixKXRB52042):
    //   offset = [2047,2047,2047], sens = diag(83),
    //   align  = [[0,-1,0],[-1,0,0],[0,0,-1]] (an involution → inv(align)=align)
    //   M = inv(align)·inv(diag(83)) = [[0,-1/83,0],[-1/83,0,0],[0,0,-1/83]]
    // Packet 0 raw = [11,101,102]; d = raw − offset = [-2036,-1946,-1945].
    //   Cx = -d1/83 = 1946/83, Cy = -d0/83 = 2036/83, Cz = -d2/83 = 1945/83.
    expect(records).toHaveLength(3);
    expect(records[0].values[0]).toBeCloseTo(1946 / 83, 10);
    expect(records[0].values[1]).toBeCloseTo(2036 / 83, 10);
    expect(records[0].values[2]).toBeCloseTo(1945 / 83, 10);
    // Packet 1 raw X = 12 → d0 = 12-2047 = -2035 → Cy = 2035/83.
    expect(records[1].values[1]).toBeCloseTo(2035 / 83, 10);
    // Packet 2 raw X = 13 → d0 = 13-2047 = -2034 → Cy = 2034/83.
    expect(records[2].values[1]).toBeCloseTo(2034 / 83, 10);

    // GSR calibrated through the SDK's amplifier-equation path (range 1).
    const expectedGsr =
      (1.0 / nudgeGsrResistance(calibrateGsrDataToResistanceFromAmplifierEq(2000 & 0xfff, 1), 1)) *
      1000;
    expect(records[0].values[3]).toBeCloseTo(expectedGsr, 10);
  });

  it('places the first packet at its own counter time, not the header time', () => {
    const { records } = decodeSdLogFile(makeFile(0n));
    // The first packet's full counter value is rebuilt from the header's high
    // bits and its own 24-bit timestamp; later packets advance by the elapsed
    // ticks since the first packet.
    expect(records[0].timestampMs).toBeCloseTo(ticksToMs(firstTs), 10);
    expect(records[1].timestampMs).toBeCloseTo(ticksToMs(firstTs + 512), 10);
    expect(records[2].timestampMs).toBeCloseTo(ticksToMs(firstTs + 1024), 10);
    expect(records[0].wallClockMs).toBeNull(); // RTC difference unset
  });

  it('emits wallClockMs when the RTC difference is set', () => {
    const rtc = 55605813443136n; // ~2023 in ticks
    const { records } = decodeSdLogFile(makeFile(rtc));
    expect(records[0].wallClockMs).toBeCloseTo(ticksToMs(firstTs + Number(rtc)), 6);
    expect(records[1].wallClockMs).toBeCloseTo(ticksToMs(firstTs + 512 + Number(rtc)), 6);
  });

  it('uses the TCXO sampling clock for wallClockMs but 32768 for timestampMs', () => {
    // TCXO set (byte 17 bit 4) without the 20 MHz EXG-unified rev-1.1 board →
    // getSamplingClockFreq() = 255765.625 Hz for the RTC conversion only.
    const rtc = 55605813443136n;
    const tcxoFreq = 255765.625;
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
      gsrRange: 1,
      initialTimestampTicks: initialTs,
      rtcDifferenceTicks: rtc,
      tcxo: true,
    });
    const gsrRaw = 2000;
    const pkt = (ts: number, ax: number): number[] =>
      buildPacket(ts, 3, [
        ...encodeValue('u12', ax),
        ...encodeValue('u12', 101),
        ...encodeValue('u12', 102),
        ...encodeValue('u16', gsrRaw),
      ]);
    const file = buildFile(header, pkt(100, 11), pkt(612, 12));
    const { header: h, records } = decodeSdLogFile(file);
    expect(h.tcxo).toBe(true);
    // Device clock still divides by 32768 (getRtcClockFreq).
    expect(records[0].timestampMs).toBeCloseTo(ticksToMs(firstTs), 10);
    // Wall clock divides by the TCXO frequency.
    expect(records[0].wallClockMs).toBeCloseTo(((firstTs + Number(rtc)) / tcxoFreq) * 1000, 3);
    expect(records[1].wallClockMs).toBeCloseTo(
      ((firstTs + 512 + Number(rtc)) / tcxoFreq) * 1000,
      3,
    );
  });

  it('uses the 20 MHz TCXO clock for the EXG-unified rev-1.1 board', () => {
    const rtc = 55605813443136n;
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 13, 1], // >= 0.12.4 so the expansion board is stored in-header
      enabledSensors: enabled,
      gsrRange: 1,
      initialTimestampTicks: initialTs,
      rtcDifferenceTicks: rtc,
      tcxo: true,
      expansionBoard: [47, 1, 1], // EXG_UNIFIED rev 1 revSpecial 1 → 312500 Hz
    });
    const gsrRaw = 2000;
    const file = buildFile(
      header,
      buildPacket(100, 3, [
        ...encodeValue('u12', 11),
        ...encodeValue('u12', 101),
        ...encodeValue('u12', 102),
        ...encodeValue('u16', gsrRaw),
      ]),
    );
    const { records } = decodeSdLogFile(file);
    expect(records[0].wallClockMs).toBeCloseTo(((firstTs + Number(rtc)) / 312500.0) * 1000, 3);
  });

  it('drops a trailing partial packet', () => {
    const full = makeFile(0n);
    const truncatedFile = full.slice(0, full.length - 3);
    const { records } = decodeSdLogFile(truncatedFile);
    expect(records).toHaveLength(2);
  });

  it('honors maxRecords and reports truncation', () => {
    const limited = decodeSdLogFile(makeFile(0n), { maxRecords: 2 });
    expect(limited.records).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    const exact = decodeSdLogFile(makeFile(0n), { maxRecords: 3 });
    expect(exact.records).toHaveLength(3);
    expect(exact.truncated).toBe(false);
  });

  it('throws NO_DATA for a header-only file', () => {
    expectCode(() => decodeSdLogFile(buildSdLogHeader({ enabledSensors: enabled })), 'NO_DATA');
  });
});

describe('decodeSdLogFile — timestamp rollover unwrapping', () => {
  it('unwraps across a 16-bit rollover (SDLog 0.9.x → u16 timestamps)', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 9, 0],
      enabledSensors: BM.GSR,
      initialTimestampTicks: 0,
    });
    const pkt = (ts: number): number[] => buildPacket(ts, 2, encodeValue('u16', 0));
    const file = buildFile(header, pkt(65530), pkt(65535), pkt(4), pkt(40000), pkt(2));
    const { header: h, records } = decodeSdLogFile(file);
    expect(h.timestampBytes).toBe(2);
    // Elapsed ticks relative to the first packet (raw 65530).
    const ticks = records.map((r) => (r.timestampMs / 1000) * SDLOG_CLOCK_FREQ);
    expect(ticks[0]).toBeCloseTo(0, 6);
    expect(ticks[1]).toBeCloseTo(5, 6);
    expect(ticks[2]).toBeCloseTo(65536 + 4 - 65530, 6); // first rollover
    expect(ticks[3]).toBeCloseTo(65536 + 40000 - 65530, 6);
    expect(ticks[4]).toBeCloseTo(2 * 65536 + 2 - 65530, 6); // second rollover
  });

  it('places a record a few ticks behind its predecessor as reordered, not as a rollover', () => {
    // DEV-1023 reorder window (Java TimestampUnwrap): a backward step of a few
    // sample periods is a reordered record. The naive "smaller means rollover"
    // rule added a whole modulo to it and to every record after it.
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 9, 0],
      enabledSensors: BM.GSR,
      initialTimestampTicks: 0,
    });
    const pkt = (ts: number): number[] => buildPacket(ts, 2, encodeValue('u16', 0));
    const file = buildFile(header, pkt(1000), pkt(1009), pkt(1002), pkt(1020));
    const ticks = decodeSdLogFile(file).records.map(
      (r) => (r.timestampMs / 1000) * SDLOG_CLOCK_FREQ,
    );
    expect(ticks).toHaveLength(4);
    expect(ticks[2]).toBeCloseTo(2, 6);
    expect(ticks[3]).toBeCloseTo(20, 6);
  });

  it('drops a mid-range zero (a record never stamped) and keeps later records on time', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: BM.GSR,
    });
    const pkt = (ts: number): number[] => buildPacket(ts, 3, encodeValue('u16', 0));
    const file = buildFile(header, pkt(500000), pkt(500640), pkt(0), pkt(501920));
    const { records, droppedUnstampedRecords } = decodeSdLogFile(file);
    expect(droppedUnstampedRecords).toBe(1);
    const ticks = records.map((r) => (r.timestampMs / 1000) * SDLOG_CLOCK_FREQ);
    expect(ticks).toHaveLength(3);
    expect(ticks[0]).toBeCloseTo(0, 6);
    expect(ticks[1]).toBeCloseTo(640, 6);
    expect(ticks[2]).toBeCloseTo(1920, 6); // not 1920 + 2^24
  });

  it('still reads a zero just after the top of the 24-bit range as a rollover', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: BM.GSR,
    });
    const pkt = (ts: number): number[] => buildPacket(ts, 3, encodeValue('u16', 0));
    const file = buildFile(header, pkt(16777216 - 640), pkt(0), pkt(640));
    const { records, droppedUnstampedRecords } = decodeSdLogFile(file);
    expect(droppedUnstampedRecords).toBe(0);
    const ticks = records.map((r) => (r.timestampMs / 1000) * SDLOG_CLOCK_FREQ);
    expect(ticks[1]).toBeCloseTo(640, 6);
    expect(ticks[2]).toBeCloseTo(1280, 6);
  });

  it('unwraps across a 24-bit rollover (u24 timestamps)', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: BM.GSR,
    });
    const pkt = (ts: number): number[] => buildPacket(ts, 3, encodeValue('u16', 0));
    const file = buildFile(header, pkt(16777200), pkt(10));
    const { records } = decodeSdLogFile(file);
    const ticks = records.map((r) => (r.timestampMs / 1000) * SDLOG_CLOCK_FREQ);
    expect(ticks[0]).toBeCloseTo(0, 6);
    expect(ticks[1]).toBeCloseTo(16777216 + 10 - 16777200, 6);
  });
});

describe('decodeSdLogFile — sync-when-logging block framing', () => {
  // Three external-ADC channels (u12, uncalibrated) → packet = 3 (ts) + 6 = 9
  // bytes; samplesPerBlock = floor((512 - 9) / 9) = 55. Deliberately NOT
  // inertial channels, so raw values pass through unchanged and these tests
  // assert framing/alignment rather than calibration.
  const enabled = BM.EXT_EXP_A7 | BM.EXT_EXP_A6 | BM.EXT_EXP_A15;
  const SAMPLES_PER_BLOCK = 55;

  const syncFile = (totalPackets: number): Uint8Array => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
      syncWhenLogging: true,
    });
    const chunks: number[][] = [];
    for (let i = 0; i < totalPackets; i++) {
      if (i % SAMPLES_PER_BLOCK === 0) {
        // 9-byte timestamp-offset field — junk pattern the decoder must skip.
        chunks.push([0x01, 0xde, 0xad, 0xbe, 0xef, 0x55, 0x66, 0x77, 0x08]);
      }
      chunks.push(
        buildPacket(i, 3, [
          ...encodeValue('u12', 1000 + i),
          ...encodeValue('u12', 2000 + i),
          ...encodeValue('u12', 3000 + i),
        ]),
      );
    }
    return buildFile(header, ...chunks);
  };

  it('strips the 9-byte offset before the first packet of every 512-byte block', () => {
    const total = SAMPLES_PER_BLOCK + 3; // spans two blocks
    const { records } = decodeSdLogFile(syncFile(total));
    expect(records).toHaveLength(total);
    // Alignment must survive the block boundary: check the packets around it.
    for (const i of [0, 1, SAMPLES_PER_BLOCK - 1, SAMPLES_PER_BLOCK, SAMPLES_PER_BLOCK + 2]) {
      expect(records[i].values).toEqual([1000 + i, 2000 + i, 3000 + i]);
      expect(records[i].timestampMs).toBeCloseTo(ticksToMs(i), 10);
    }
  });

  it('decodes exactly three full blocks without shear', () => {
    const total = SAMPLES_PER_BLOCK * 3;
    const { records } = decodeSdLogFile(syncFile(total));
    expect(records).toHaveLength(total);
    expect(records[total - 1].values[0]).toBe(1000 + total - 1);
  });

  it('does not apply block framing when the sync bit is clear', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
      syncWhenLogging: false,
    });
    const file = buildFile(
      header,
      buildPacket(0, 3, [
        ...encodeValue('u12', 1),
        ...encodeValue('u12', 2),
        ...encodeValue('u12', 3),
      ]),
    );
    const { records } = decodeSdLogFile(file);
    expect(records[0].values).toEqual([1, 2, 3]);
  });

  it('does not frame LogAndStream on Shimmer3 below 0.16.11 even with the bit set', () => {
    const header = buildSdLogHeader({
      fwId: 3,
      fwVersion: [0, 9, 0],
      enabledSensors: enabled,
      syncWhenLogging: true,
    });
    const file = buildFile(
      header,
      buildPacket(0, 3, [
        ...encodeValue('u12', 7),
        ...encodeValue('u12', 8),
        ...encodeValue('u12', 9),
      ]),
    );
    const { records } = decodeSdLogFile(file);
    expect(records[0].values).toEqual([7, 8, 9]);
  });
});

describe('decodeSdLogFile — Shimmer3R end-to-end', () => {
  it('decodes battery (i16), high-g (i12*>) and GSR channels', () => {
    const header = buildSdLogHeader({
      hw: 10,
      fwId: 3,
      fwVersion: [0, 1, 0],
      signalIds: [0x03, 0x14, 0x15, 0x16, 0x1c],
      gsrRange: 4, // auto-range: range travels in GSR raw bits 14-15
      initialTimestampTicks: 42,
      // All-0xFF calibration blocks → high-g accel uses the ADXL371 DEFAULT.
      calibFill: () => 0xff,
    });
    const gsrRaw = (2 << 14) | 1500; // auto-range says range 2, adc 1500
    const file = buildFile(
      header,
      buildPacket(7, 3, [
        ...encodeValue('i16', -1234),
        ...encodeValue('i12*>', -100),
        ...encodeValue('i12*>', 0),
        ...encodeValue('i12*>', 2047),
        ...encodeValue('u16', gsrRaw),
      ]),
    );
    const { header: h, records } = decodeSdLogFile(file);
    expect(h.timestampBytes).toBe(3);
    expect(records).toHaveLength(1);
    // BATTERY (i16, uncalibrated) passes through unchanged: -1234.
    // High-g accel (ADXL371 default, SensorADXL371): offset=[10,10,10],
    //   sens=diag(1), align=[[0,1,0],[1,0,0],[0,0,-1]] (involution → inv=align)
    //   M = align. raw=[-100,0,2047]; d = raw − 10 = [-110,-10,2037].
    //   Cx = d1 = -10, Cy = d0 = -110, Cz = -d2 = -2037.
    expect(records[0].values.slice(0, 4)).toEqual([-1234, -10, -110, -2037]);
    // High-g channels emitted calibrated (m/(s^2)).
    expect(h.channels.slice(1, 4).every((c) => c.calibrated && c.unit === 'm/(s^2)')).toBe(true);
    const expectedGsr =
      (1.0 / nudgeGsrResistance(calibrateGsrDataToResistanceFromAmplifierEq(1500, 2), 4)) * 1000;
    expect(records[0].values[4]).toBeCloseTo(expectedGsr, 10);
    // Header written at tick 42, first packet sampled at tick 7: the packet
    // keeps its own counter time (DEV-1095).
    expect(records[0].timestampMs).toBeCloseTo(ticksToMs(7), 10);
  });
});

describe('decodeSdLogFile — Shimmer3R pressure part (DEV-1111)', () => {
  /*
   * The header names no pressure part, so the board's SR number decides. The
   * firmware writes the channel table in its own order; pressure-first is the
   * order the shared vectors use (`[0x1B, 0x1A]`). The trim region is all 0xFF,
   * as a BMP581 unit leaves it (SDCard/shimmer_sd_header.c:209-215).
   */
  const pressureFile = (
    expansionBoard: [number, number, number],
    fwVersion: [number, number, number] = [1, 1, 6],
  ): Uint8Array =>
    buildFile(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion,
        expansionBoard,
        signalIds: [0x1b, 0x1a],
        calibFill: () => 0xff,
      }),
      // Shared frame `00 A8 61 00 00 19`: P 6400000, T 1638400.
      buildPacket(1, 3, [0x00, 0xa8, 0x61, 0x00, 0x00, 0x19]),
      // P 0xFFFFFF; T wire `56 55 FE`, the DEV-1102 sub-zero regression.
      buildPacket(2, 3, [0xff, 0xff, 0xff, 0x56, 0x55, 0xfe]),
    );

  it('labels and calibrates a BMP581 board (SR48-8-2)', () => {
    const { header, records } = decodeSdLogFile(pressureFile([48, 8, 2]));
    expect(header.channels).toEqual([
      { name: 'PRESSURE_BMP581', unit: 'kPa', calibrated: true, dataType: 'u24', sizeBytes: 3 },
      {
        name: 'TEMPERATURE_BMP581',
        unit: 'Degrees Celsius',
        calibrated: true,
        dataType: 'u24',
        sizeBytes: 3,
      },
    ]);
    expect(header.packetSizeBytes).toBe(3 + 3 + 3);
    expect(records[0].values).toEqual([100, 25]);
    expect(records[1].values[0]).toBeCloseTo(262.143984375, 9);
    expect(records[1].values[1]).toBeCloseTo(-1.6666565, 7);
  });

  it('keeps the channel table order the header gives', () => {
    const file = buildFile(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion: [1, 1, 6],
        expansionBoard: [38, 4, 2], // SR38, the board the Java rule misses
        signalIds: [0x1a, 0x1b],
      }),
      buildPacket(1, 3, [0x00, 0x00, 0x19, 0x00, 0xa8, 0x61]),
    );
    const { header, records } = decodeSdLogFile(file);
    expect(header.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP581', 'PRESSURE_BMP581']);
    expect(records[0].values).toEqual([25, 100]);
  });

  it('decodes a BMP390 board (SR48-8-1) exactly as before: labelled BMP390, raw', () => {
    const { header, records } = decodeSdLogFile(pressureFile([48, 8, 1]));
    expect(header.channels).toEqual([
      { name: 'PRESSURE_BMP390', unit: null, calibrated: false, dataType: 'u24', sizeBytes: 3 },
      { name: 'TEMPERATURE_BMP390', unit: null, calibrated: false, dataType: 'u24', sizeBytes: 3 },
    ]);
    expect(records[0].values).toEqual([6400000, 1638400]);
    expect(records[1].values).toEqual([0xffffff, 0xfe5556]);
  });

  it('treats a BMP581 board on pre-BMP581 firmware (v1.01.005) as a BMP390', () => {
    const { header, records } = decodeSdLogFile(pressureFile([48, 8, 2], [1, 1, 5]));
    expect(header.channels.map((c) => c.name)).toEqual(['PRESSURE_BMP390', 'TEMPERATURE_BMP390']);
    expect(records[0].values).toEqual([6400000, 1638400]);
  });
});

describe('decodeSdLogFile — Shimmer3R header pressure sensor id (DEV-1123)', () => {
  /*
   * Header byte 224 names the pressure part from LogAndStream_Shimmer3R
   * v1.01.018. The same pressure-first table and frames as DEV-1111 above:
   * frame 1 is P 6400000 / T 1638400 raw, 100 kPa / 25 °C as a BMP581.
   */
  const NEW_FW: [number, number, number] = [1, 1, 18];
  const idFile = (
    pressureSensorId: number,
    expansionBoard: [number, number, number],
    fwVersion: [number, number, number] = NEW_FW,
  ): Uint8Array =>
    buildFile(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion,
        expansionBoard,
        signalIds: [0x1b, 0x1a],
        calibFill: () => 0xff,
        pressureSensorId,
      }),
      buildPacket(1, 3, [0x00, 0xa8, 0x61, 0x00, 0x00, 0x19]),
    );
  const BMP390_BOARD: [number, number, number] = [48, 8, 1];
  const BMP581_BOARD: [number, number, number] = [48, 8, 2];

  it('0x03 on a board the SR rule gives a BMP390: the byte wins, BMP581 calibrated', () => {
    const { header, records } = decodeSdLogFile(idFile(0x03, BMP390_BOARD));
    expect(header.channels.map((c) => [c.name, c.calibrated])).toEqual([
      ['PRESSURE_BMP581', true],
      ['TEMPERATURE_BMP581', true],
    ]);
    expect(records[0].values).toEqual([100, 25]);
    expect(header.pressureSensor).toBe('bmp581');
    expect(header.pressureSensorId).toBe(3);
    expect(header.pressureSensorInferred).toBe(false);
    expect(header.warnings).toHaveLength(1);
    expect(header.warnings[0]).toMatch(/BMP581.*SR48-8-1.*BMP390/);
  });

  it('0x02 on a board the SR rule gives a BMP581: the byte wins, BMP390 raw', () => {
    const { header, records } = decodeSdLogFile(idFile(0x02, BMP581_BOARD));
    expect(header.channels.map((c) => [c.name, c.calibrated])).toEqual([
      ['PRESSURE_BMP390', false],
      ['TEMPERATURE_BMP390', false],
    ]);
    expect(records[0].values).toEqual([6400000, 1638400]);
    expect(header.pressureSensor).toBe('bmp390');
    expect(header.pressureSensorId).toBe(2);
    expect(header.warnings).toHaveLength(1);
    expect(header.warnings[0]).toMatch(/BMP390.*SR48-8-2.*BMP581/);
  });

  it('a byte that agrees with the SR rule decodes without a warning', () => {
    const { header, records } = decodeSdLogFile(idFile(0x03, BMP581_BOARD));
    expect(records[0].values).toEqual([100, 25]);
    expect(header.pressureSensor).toBe('bmp581');
    expect(header.warnings).toEqual([]);
  });

  it.each<[string, [number, number, number]]>([
    ['v1.01.006', [1, 1, 6]],
    ['v1.01.017', [1, 1, 17]],
  ])(
    'ignores the byte on Shimmer3R firmware below v1.01.018 (%s): the SR rule decides',
    (_, fw) => {
      const { header, records } = decodeSdLogFile(idFile(0x03, BMP390_BOARD, fw));
      expect(header.channels.map((c) => c.name)).toEqual(['PRESSURE_BMP390', 'TEMPERATURE_BMP390']);
      expect(records[0].values).toEqual([6400000, 1638400]);
      expect(header.pressureSensor).toBeNull();
      expect(header.pressureSensorId).toBeNull();
      expect(header.warnings).toEqual([]);
    },
  );

  it('falls back to the SR rule when new firmware leaves the byte at 0xFF', () => {
    const bmp581 = decodeSdLogFile(idFile(0xff, BMP581_BOARD));
    expect(bmp581.header.channels.map((c) => c.name)).toEqual([
      'PRESSURE_BMP581',
      'TEMPERATURE_BMP581',
    ]);
    expect(bmp581.records[0].values).toEqual([100, 25]);
    expect(bmp581.header.pressureSensor).toBeNull();
    expect(bmp581.header.warnings).toEqual([]);

    const bmp390 = decodeSdLogFile(idFile(0xff, BMP390_BOARD));
    expect(bmp390.header.channels.map((c) => c.name)).toEqual([
      'PRESSURE_BMP390',
      'TEMPERATURE_BMP390',
    ]);
    expect(bmp390.records[0].values).toEqual([6400000, 1638400]);
  });

  it('0x83: BMP581, flagged as inferred from the SR number, with a warning', () => {
    const { header, records } = decodeSdLogFile(idFile(0x83, BMP581_BOARD));
    expect(header.channels.map((c) => c.name)).toEqual(['PRESSURE_BMP581', 'TEMPERATURE_BMP581']);
    expect(records[0].values).toEqual([100, 25]);
    expect(header.pressureSensor).toBe('bmp581');
    expect(header.pressureSensorId).toBe(3);
    expect(header.pressureSensorInferred).toBe(true);
    expect(header.warnings).toHaveLength(1);
    expect(header.warnings[0]).toMatch(/not confirmed by chip id/);
  });

  it('0x04 (unknown): raw part-neutral channels and a warning, with no SR fallback', () => {
    // SR48-8-2 would give a BMP581 under the SR rule; an unknown id must not.
    const { header, records } = decodeSdLogFile(idFile(0x04, BMP581_BOARD));
    expect(header.channels).toEqual([
      { name: 'PRESSURE', unit: null, calibrated: false, dataType: 'u24', sizeBytes: 3 },
      { name: 'TEMPERATURE', unit: null, calibrated: false, dataType: 'u24', sizeBytes: 3 },
    ]);
    expect(records[0].values).toEqual([6400000, 1638400]);
    expect(header.pressureSensor).toBe('unknown');
    expect(header.pressureSensorId).toBe(4);
    expect(header.pressureSensorInferred).toBe(false);
    expect(header.warnings).toHaveLength(1);
    expect(header.warnings[0]).toMatch(/unrecognised pressure sensor \(id 0x04\)/);
  });

  it.each([0x7d, 0x7e, 0x7f])('treats reserved or unallocated id %i as unknown', (byte) => {
    const { header, records } = decodeSdLogFile(idFile(byte, BMP581_BOARD));
    expect(header.pressureSensor).toBe('unknown');
    expect(header.pressureSensorId).toBe(byte);
    expect(header.channels.map((c) => c.name)).toEqual(['PRESSURE', 'TEMPERATURE']);
    expect(records[0].values).toEqual([6400000, 1638400]);
  });

  it('0x84 (unknown, inferred): raw, with both warnings', () => {
    const { header, records } = decodeSdLogFile(idFile(0x84, BMP581_BOARD));
    expect(header.pressureSensor).toBe('unknown');
    expect(header.pressureSensorId).toBe(4);
    expect(header.pressureSensorInferred).toBe(true);
    expect(header.warnings).toHaveLength(2);
    expect(records[0].values).toEqual([6400000, 1638400]);
  });

  it('0xFE (none) with pressure channels enabled: raw part-neutral channels and a warning', () => {
    const { header, records } = decodeSdLogFile(idFile(0xfe, BMP581_BOARD));
    expect(header.channels.map((c) => [c.name, c.calibrated])).toEqual([
      ['PRESSURE', false],
      ['TEMPERATURE', false],
    ]);
    expect(records[0].values).toEqual([6400000, 1638400]);
    expect(header.pressureSensor).toBe('none');
    expect(header.pressureSensorId).toBeNull();
    expect(header.pressureSensorInferred).toBe(false);
    expect(header.warnings).toHaveLength(1);
    expect(header.warnings[0]).toMatch(/no pressure sensor is fitted/);
  });
});

describe('decodeSdLogFile — Shimmer3 header pressure sensor id (DEV-1123)', () => {
  it('a Shimmer3 header naming a BMP581 keeps the pair raw: no BMP581 conversion on that layout', () => {
    const file = buildFile(
      buildSdLogHeader({
        hw: 3,
        fwId: 3,
        fwVersion: [1, 1, 6],
        enabledSensors: BM.BMPX80,
        expansionBoard: [31, 6, 0],
        pressureSensorId: 0x03,
      }),
      buildPacket(1, 3, [...encodeValue('u16r', 0x1900), ...encodeValue('u24r', 0x61a800)]),
    );
    const { header, records } = decodeSdLogFile(file);
    expect(header.pressureSensor).toBe('bmp581');
    expect(header.channels.map((c) => [c.name, c.calibrated])).toEqual([
      ['TEMPERATURE_BMP581', false],
      ['PRESSURE_BMP581', false],
    ]);
    expect(records[0].values).toEqual([0x1900, 0x61a800]);
  });

  it('0xFE with pressure enabled decodes the pair raw', () => {
    const file = buildFile(
      buildSdLogHeader({
        hw: 3,
        fwId: 3,
        fwVersion: [1, 1, 6],
        enabledSensors: BM.BMPX80,
        expansionBoard: [31, 6, 0],
        pressureSensorId: 0xfe,
      }),
      buildPacket(1, 3, [...encodeValue('u16r', 0x1234), ...encodeValue('u24r', 0x56789a)]),
    );
    const { header, records } = decodeSdLogFile(file);
    expect(header.channels.map((c) => c.name)).toEqual(['TEMPERATURE', 'PRESSURE']);
    expect(records[0].values).toEqual([0x1234, 0x56789a]);
    expect(header.warnings).toHaveLength(1);
  });
});

describe('decodeSdSession — multi-file continuation', () => {
  const enabled = BM.GSR;

  const sessionFile = (initialTs: number, firstTick: number, count: number): Uint8Array => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
      initialTimestampTicks: initialTs,
    });
    const packets: number[][] = [];
    for (let i = 0; i < count; i++) {
      packets.push(buildPacket(firstTick + i * 512, 3, encodeValue('u16', i)));
    }
    return buildFile(header, ...packets);
  };

  it('concatenates files in numeric order with per-file absolute time', () => {
    // Each file is self-contained: its header's initial timestamp and its
    // records' own counter give absolute time, so it is continuous across the
    // boundary: file 000 covers ticks 100..1124, file 001 starts at 1636.
    const f0 = sessionFile(100, 100, 3);
    const f1 = sessionFile(1636, 1636, 2);
    const { records, truncated } = decodeSdSession([
      { name: '001', bytes: f1 }, // deliberately out of order
      { name: '000', bytes: f0 },
    ]);
    expect(truncated).toBe(false);
    expect(records).toHaveLength(5);
    const ticks = records.map((r) => Math.round((r.timestampMs / 1000) * SDLOG_CLOCK_FREQ));
    expect(ticks).toEqual([100, 612, 1124, 1636, 2148]);
    // Strictly increasing across the file boundary.
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]).toBeGreaterThan(ticks[i - 1]);
  });

  it('does not step at a split when each header is written after its first packet (DEV-1095)', () => {
    // The firmware writes the RTC at file creation. File 000 is created after
    // sampling starts, so its header is 5800 ticks (177 ms) after its first
    // packet; file 001's is only 577 ticks (17.6 ms) after the split's first
    // buffered packet. Pinning each file to its header stepped back 5223 ticks.
    const base = 0x12_3456_7000;
    const low = (t: number): number => t % 2 ** 24;
    const f0 = sessionFile(base + 5800, low(base), 3);
    const f1 = sessionFile(base + 3 * 512 + 577, low(base + 3 * 512), 2);
    const { records } = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: f1 },
    ]);
    const ticks = records.map((r) => Math.round((r.timestampMs / 1000) * SDLOG_CLOCK_FREQ) - base);
    expect(ticks).toEqual([0, 512, 1024, 1536, 2048]);
  });

  it('ignores files whose names contain a dot', () => {
    const f0 = sessionFile(0, 0, 2);
    const { records } = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: 'header.txt', bytes: new Uint8Array([1, 2, 3]) },
    ]);
    expect(records).toHaveLength(2);
  });

  it('applies maxRecords across files', () => {
    const f0 = sessionFile(0, 0, 3);
    const f1 = sessionFile(2000, 2000, 3);
    const res = decodeSdSession(
      [
        { name: '000', bytes: f0 },
        { name: '001', bytes: f1 },
      ],
      { maxRecords: 4 },
    );
    expect(res.records).toHaveLength(4);
    expect(res.truncated).toBe(true);
  });

  it('rejects duplicate file numbers', () => {
    const f = sessionFile(0, 0, 1);
    expectCode(
      () =>
        decodeSdSession([
          { name: '000', bytes: f },
          { name: '000', bytes: f },
        ]),
      'INCONSISTENT_SESSION',
    );
  });

  it('refuses only a file whose header does not match the first, and keeps the rest (DEV-1693)', () => {
    const f0 = sessionFile(0, 0, 2);
    const f2 = sessionFile(2048, 2048, 1);
    const otherMac = buildFile(
      buildSdLogHeader({
        fwId: 2,
        fwVersion: [0, 11, 5],
        enabledSensors: enabled,
        mac: [1, 2, 3, 4, 5, 6],
      }),
      buildPacket(1024, 3, encodeValue('u16', 9)),
    );
    const res = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: otherMac },
      { name: '002', bytes: f2 },
    ]);
    // 000 and 002, not 001's record
    expect(res.records.map((r) => r.values[0])).toHaveLength(3);
    expect(res.refusedFiles).toEqual([
      {
        name: '001',
        code: 'INCONSISTENT_SESSION',
        reason: expect.stringMatching(/^its MAC address \(010203040506\) is not the first file's/i),
      },
    ]);
    expect(res.header.warnings).toContainEqual(expect.stringMatching(/^File 001 refused: its MAC/));

    const otherSensors = buildFile(
      buildSdLogHeader({ fwId: 2, fwVersion: [0, 11, 5], enabledSensors: BM.GSR | BM.ACCEL_LN }),
      buildPacket(0, 3, [
        ...encodeValue('u12', 0),
        ...encodeValue('u12', 0),
        ...encodeValue('u12', 0),
        ...encodeValue('u16', 0),
      ]),
    );
    const res2 = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: otherSensors },
    ]);
    expect(res2.records).toHaveLength(2);
    expect(res2.refusedFiles.map((r) => [r.name, r.reason])).toEqual([
      ['001', "its enabled sensors (header bytes 3-7) are not the first file's"],
    ]);

    const otherRate = buildFile(
      buildSdLogHeader({
        fwId: 2,
        fwVersion: [0, 11, 5],
        enabledSensors: enabled,
        samplingDivider: 320,
      }),
      buildPacket(0, 3, encodeValue('u16', 0)),
    );
    const res3 = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: otherRate },
    ]);
    expect(res3.refusedFiles.map((r) => r.reason)).toEqual([
      expect.stringMatching(/^its sampling rate \(102\.4 Hz\) is not the first file's/),
    ]);
  });

  it('refuses a file whose header cannot be read, and keeps the rest (DEV-1693)', () => {
    const f0 = sessionFile(0, 0, 2);
    const unreadable = new Uint8Array(sessionFile(1024, 1024, 1));
    unreadable.set([0x00, 0x7f], 30); // no Shimmer's hardware version
    const res = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: unreadable },
    ]);
    expect(res.records).toHaveLength(2);
    expect(res.refusedFiles.map((r) => [r.name, r.code])).toEqual([['001', 'UNSUPPORTED_DEVICE']]);
    expect(res.refusedFiles[0].reason).toMatch(/^its header cannot be read: /);
  });

  it('makes the first readable file the session’s first', () => {
    const tooShort = new Uint8Array(39);
    const f1 = sessionFile(0, 0, 2);
    const res = decodeSdSession([
      { name: '000', bytes: tooShort },
      { name: '001', bytes: f1 },
    ]);
    expect(res.records).toHaveLength(2);
    expect(res.refusedFiles.map((r) => [r.name, r.code])).toEqual([['000', 'TOO_SMALL']]);
  });

  it('leaves out an empty file without refusing it', () => {
    const f0 = sessionFile(0, 0, 2);
    const res = decodeSdSession([
      { name: '000', bytes: f0 },
      { name: '001', bytes: new Uint8Array(0) },
    ]);
    expect(res.records).toHaveLength(2);
    expect(res.refusedFiles).toEqual([]);
  });

  it('throws the first file’s own error when no header can be read', () => {
    expectCode(
      () =>
        decodeSdSession([
          { name: '000', bytes: new Uint8Array(39) },
          { name: '001', bytes: new Uint8Array(20) },
        ]),
      'TOO_SMALL',
    );
  });

  it('decodes a file whose divider is 0, its records placed by their own counter (DEV-1693)', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
      samplingDivider: 0,
      initialTimestampTicks: 100,
    });
    const file = buildFile(
      header,
      ...[0, 1, 2].map((i) => buildPacket(100 + i * 512, 3, encodeValue('u16', i))),
    );
    const res = decodeSdLogFile(file);
    expect(res.header.samplingRateHz).toBe(Infinity);
    const ticks = res.records.map((r) => Math.round((r.timestampMs / 1000) * SDLOG_CLOCK_FREQ));
    expect(ticks).toEqual([100, 612, 1124]);
    expect(res.records.map((r) => r.values[0])).toHaveLength(3);
  });

  it('decodes a file that enables no channels: timestamps only (DEV-1693)', () => {
    const header = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: 0,
      initialTimestampTicks: 100,
    });
    const file = buildFile(header, ...[0, 1, 2].map((i) => buildPacket(100 + i * 512, 3, [])));
    const res = decodeSdLogFile(file);
    expect(res.header.channels).toEqual([]);
    const ticks = res.records.map((r) => Math.round((r.timestampMs / 1000) * SDLOG_CLOCK_FREQ));
    expect(ticks).toEqual([100, 612, 1124]);
    expect(res.records.every((r) => r.values.length === 0)).toBe(true);
  });

  it('rejects non-numeric dot-free names and empty inputs', () => {
    expectCode(() => decodeSdSession([]), 'NO_DATA');
    expectCode(
      () => decodeSdSession([{ name: 'notes', bytes: sessionFile(0, 0, 1) }]),
      'BAD_HEADER',
    );
  });

  it('throws NO_DATA when every file is header-only', () => {
    expectCode(
      () =>
        decodeSdSession([{ name: '000', bytes: buildSdLogHeader({ enabledSensors: enabled }) }]),
      'NO_DATA',
    );
  });

  it('skips a header-only file but keeps the rest of the session', () => {
    const headerOnly = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 11, 5],
      enabledSensors: enabled,
    });
    const f1 = sessionFile(0, 0, 2);
    const { records } = decodeSdSession([
      { name: '000', bytes: headerOnly },
      { name: '001', bytes: f1 },
    ]);
    expect(records).toHaveLength(2);
  });
});

describe('decodeSdLogFile — a recorded file with a record the firmware never stamped', () => {
  // A Shimmer3 LogAndStream v1.01.004 recording at 51.2 Hz whose 11th record
  // carries timestamp 0x000000 and which ends with 5 bytes that are not a
  // whole record. Expected values are the Java driver's SD file reader's, as
  // float64 bits, so the comparison is exact.
  const fixture = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../fixtures/sd_record_never_stamped.json', import.meta.url)),
      'utf8',
    ),
  ) as {
    fileHex: string;
    unstampedRecordIndex: number;
    expected: { recordHex: string; timestampMsBits: string; realTimeMsBits: string }[];
  };
  const hex = (h: string): Uint8Array =>
    Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
  const f64 = (bits: string): number => new DataView(hex(bits).buffer).getFloat64(0, false);

  const { header, records, droppedUnstampedRecords } = decodeSdLogFile(hex(fixture.fileHex));

  it('keeps 39 records and drops the unstamped one', () => {
    expect(fixture.unstampedRecordIndex).toBe(10);
    expect(records).toHaveLength(39);
    expect(droppedUnstampedRecords).toBe(1);
    expect(header.packetSizeBytes).toBe(13);
  });

  it("matches the Java driver's Timestamp and RealTime bit for bit", () => {
    const expected = fixture.expected;
    expect(records.map((r) => r.timestampMs)).toEqual(expected.map((e) => f64(e.timestampMsBits)));
    expect(records.map((r) => r.wallClockMs)).toEqual(expected.map((e) => f64(e.realTimeMsBits)));
  });
});
