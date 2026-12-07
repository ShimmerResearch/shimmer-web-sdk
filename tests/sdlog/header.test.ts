import { describe, it, expect } from 'vitest';
import {
  parseSdLogHeader,
  SdLogFormatError,
  SDLogHeaderBitmask as BM,
} from '../../src/devices/sdlog/index.js';
import { getDefaultCalibration } from '../../src/devices/calibration/index.js';
import {
  decodeExgRegisters,
  detectExgPreset,
  EXG_PRESET_ARRAYS,
} from '../../src/devices/exg/index.js';
import { buildSdLogHeader } from './fixtures.js';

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

describe('parseSdLogHeader — modern Shimmer3 (256 B)', () => {
  const enabled = BM.ACCEL_LN | BM.GYRO | BM.MAG | BM.BATTERY | BM.GSR;

  it('parses the core identity and trial fields', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        hw: 3,
        fwId: 2,
        fwVersion: [0, 11, 5],
        samplingDivider: 512,
        enabledSensors: enabled,
        derivedSensors: 0x030201,
        mac: [0xd0, 0x2b, 0x46, 0x3d, 0xa2, 0xbb],
        trialId: 7,
        numShimmers: 3,
        syncWhenLogging: false,
        masterShimmer: true,
        buttonStart: true,
        gsrRange: 2,
        rtcDifferenceTicks: 55605813443136n,
        configTime: 1721224800,
        initialTimestampTicks: 0x0123456789,
      }),
    );

    expect(h.hardwareVersion).toBe(3);
    expect(h.firmwareId).toBe(2);
    expect(h.firmwareVersion).toEqual({ major: 0, minor: 11, internal: 5 });
    expect(h.samplingRateHz).toBe(64);
    expect(h.macAddress).toBe('d02b463da2bb');
    expect(h.enabledSensors).toBe(enabled);
    expect(h.derivedSensors).toBe(0x030201);
    expect(h.configTime).toBe(1721224800);
    expect(h.rtcDifferenceTicks).toBe(55605813443136n);
    expect(h.initialTimestampTicks).toBe(0x0123456789);
    expect(h.trial).toEqual({
      id: 7,
      numShimmers: 3,
      syncWhenLogging: false,
      masterShimmer: true,
      buttonStart: true,
    });
    expect(h.headerLengthBytes).toBe(256);
    expect(h.gsrRange).toBe(2);
    expect(h.expansionBoard).toBeNull(); // SDLog 0.11.5 < 0.12.4
  });

  it('orders channels per interpretdatapacketformat (old-IMU mag = X, Z, Y)', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({ fwVersion: [0, 11, 5], enabledSensors: enabled }),
    );
    expect(h.channels.map((c) => c.name)).toEqual([
      'LN_ACCEL_X',
      'LN_ACCEL_Y',
      'LN_ACCEL_Z',
      'BATTERY',
      'GSR',
      'GYRO_X',
      'GYRO_Y',
      'GYRO_Z',
      'MAG_X',
      'MAG_Z',
      'MAG_Y',
    ]);
    // ts(3) + LN accel(6) + battery(2) + GSR(2) + gyro(6) + mag(6)
    expect(h.timestampBytes).toBe(3);
    expect(h.packetSizeBytes).toBe(25);
    const gsr = h.channels.find((c) => c.name === 'GSR')!;
    expect(gsr.calibrated).toBe(true);
    expect(gsr.unit).toBe('uS');
    const gyro = h.channels.find((c) => c.name === 'GYRO_X')!;
    expect(gyro.calibrated).toBe(false);
    expect(gyro.unit).toBeNull();
  });

  it('switches mag to X, Y, Z and BMP to BMP280 on new-IMU expansion boards', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        fwVersion: [0, 15, 1],
        enabledSensors: BM.MAG | BM.BMPX80,
        expansionBoard: [48, 3, 0], // GSR_UNIFIED rev >= 3
      }),
    );
    expect(h.expansionBoard).toEqual({ id: 48, rev: 3, revSpecial: 0 });
    expect(h.channels.map((c) => c.name)).toEqual([
      'MAG_X',
      'MAG_Y',
      'MAG_Z',
      'TEMPERATURE_BMP280',
      'PRESSURE_BMP280',
    ]);
    expect(h.calibrationBytes.pressure.length).toBe(24); // 22 + bytes 222-223
  });

  it('keeps BMP180 naming and 22-byte pressure calibration on old-IMU boards', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        fwVersion: [0, 15, 1],
        enabledSensors: BM.BMPX80,
        expansionBoard: [31, 4, 0], // SR31 rev < 6 → old IMU
      }),
    );
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP180', 'PRESSURE_BMP180']);
    expect(h.calibrationBytes.pressure.length).toBe(22);
  });

  it('copies the raw calibration blocks verbatim', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({ enabledSensors: BM.ACCEL_LN, calibFill: (off) => (off * 7) & 0xff }),
    );
    expect(h.calibrationBytes.wrAccel.length).toBe(21);
    expect(h.calibrationBytes.wrAccel[0]).toBe((76 * 7) & 0xff);
    expect(h.calibrationBytes.gyro[0]).toBe((97 * 7) & 0xff);
    expect(h.calibrationBytes.mag[0]).toBe((118 * 7) & 0xff);
    expect(h.calibrationBytes.lnAccel[0]).toBe((139 * 7) & 0xff);
    expect(h.calibrationBytes.pressure[0]).toBe((160 * 7) & 0xff);
    expect(h.calibrationBytes.altAccel).toBeUndefined();
    expect(h.calibrationBytes.altMag).toBeUndefined();
  });

  it('extends derived sensors from bytes 217-221 on SDLog >= 0.13.1', () => {
    const derived = 0x030201 + 5 * 2 ** 24 + 6 * 2 ** 32;
    const older = parseSdLogHeader(
      buildSdLogHeader({
        fwVersion: [0, 12, 4],
        enabledSensors: BM.ACCEL_LN,
        derivedSensors: derived,
      }),
    );
    expect(older.derivedSensors).toBe(0x030201); // only 3 bytes read
    const newer = parseSdLogHeader(
      buildSdLogHeader({
        fwVersion: [0, 13, 1],
        enabledSensors: BM.ACCEL_LN,
        derivedSensors: derived,
      }),
    );
    expect(newer.derivedSensors).toBe(derived);
  });

  it('carries full derived-sensors fidelity above bit 52 in derivedSensorsBig', () => {
    const h = buildSdLogHeader({
      fwId: 2,
      fwVersion: [0, 13, 1], // 8-byte derived sensors
      enabledSensors: BM.ACCEL_LN,
      derivedSensors: 0,
    });
    // Write an 8-byte derived-sensors value whose top bytes reach bit 63,
    // well beyond a JS number's 2^53 exact range.
    const lo = [0x01, 0x23, 0x45]; // bytes 40,41,42 → bits 0-23
    const hi = [0x67, 0x89, 0xab, 0xcd, 0xef]; // bytes 217-221 → bits 24-63
    h[40] = lo[0];
    h[41] = lo[1];
    h[42] = lo[2];
    for (let i = 0; i < 5; i++) h[217 + i] = hi[i];
    const parsed = parseSdLogHeader(h);
    const expected =
      BigInt(lo[0]) |
      (BigInt(lo[1]) << 8n) |
      (BigInt(lo[2]) << 16n) |
      (BigInt(hi[0]) << 24n) |
      (BigInt(hi[1]) << 32n) |
      (BigInt(hi[2]) << 40n) |
      (BigInt(hi[3]) << 48n) |
      (BigInt(hi[4]) << 56n);
    expect(parsed.derivedSensorsBig).toBe(expected);
    expect(parsed.derivedSensors).toBe(Number(expected));
    // The narrowed number lost low bits — proving derivedSensorsBig is needed.
    expect(BigInt(parsed.derivedSensors)).not.toBe(expected);
  });

  it('masks MPL sensor bits for LogAndStream and keeps them for SDLog', () => {
    const enabledWithMpl = BM.ACCEL_LN + BM.MPL_TEMPERATURE + BM.GYRO_MPU_MPL;
    const sdlog = parseSdLogHeader(
      buildSdLogHeader({ fwId: 2, fwVersion: [0, 13, 1], enabledSensors: enabledWithMpl }),
    );
    expect(sdlog.enabledSensors).toBe(enabledWithMpl);
    expect(sdlog.channels.map((c) => c.name)).toContain('GYRO_MPU_MPL_X');
    expect(sdlog.channels.map((c) => c.name)).toContain('MPL_TEMPERATURE');

    const las = parseSdLogHeader(
      buildSdLogHeader({ fwId: 3, fwVersion: [0, 8, 0], enabledSensors: enabledWithMpl }),
    );
    expect(las.enabledSensors).toBe(BM.ACCEL_LN); // MPL temp + >24-bit bits cleared
    expect(las.channels.map((c) => c.name)).toEqual(['LN_ACCEL_X', 'LN_ACCEL_Y', 'LN_ACCEL_Z']);
  });

  it('clears MPL channel bits when the DMP flag is set (SDLog)', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        fwId: 2,
        fwVersion: [0, 13, 1],
        enabledSensors: BM.ACCEL_LN + BM.MPL_TEMPERATURE + BM.GYRO_MPU_MPL,
        mpuDmp: true,
      }),
    );
    expect(h.enabledSensors).toBe(BM.ACCEL_LN);
  });

  it('selects u16 timestamps below the version-code-6 thresholds', () => {
    expect(
      parseSdLogHeader(buildSdLogHeader({ fwId: 2, fwVersion: [0, 9, 0], enabledSensors: BM.GSR }))
        .timestampBytes,
    ).toBe(2);
    expect(
      parseSdLogHeader(buildSdLogHeader({ fwId: 2, fwVersion: [0, 11, 5], enabledSensors: BM.GSR }))
        .timestampBytes,
    ).toBe(3);
    expect(
      parseSdLogHeader(buildSdLogHeader({ fwId: 3, fwVersion: [0, 5, 0], enabledSensors: BM.GSR }))
        .timestampBytes,
    ).toBe(2);
    expect(
      parseSdLogHeader(buildSdLogHeader({ fwId: 3, fwVersion: [0, 5, 4], enabledSensors: BM.GSR }))
        .timestampBytes,
    ).toBe(3);
  });

  it('follows the ladder for Shimmer3R: LogAndStream → u24, SDLog → u16', () => {
    const signalIds = [0x00, 0x01, 0x02];
    // 3R + LogAndStream >= 0.0.1 → version code 8 → 3-byte timestamp.
    expect(
      parseSdLogHeader(buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds }))
        .timestampBytes,
    ).toBe(3);
    // 3R + SDLog matches no rule in the ladder → code -1 → 2-byte timestamp
    // (ShimmerVerObject.java:270-273 only maps 3R+LogAndStream).
    expect(
      parseSdLogHeader(buildSdLogHeader({ hw: 10, fwId: 2, fwVersion: [0, 11, 5], signalIds }))
        .timestampBytes,
    ).toBe(2);
  });
});

describe('parseSdLogHeader — Shimmer3R (384 B)', () => {
  const signalIds = [0x00, 0x01, 0x02, 0x0a, 0x0b, 0x0c, 0x03, 0x14, 0x15, 0x16, 0x1a, 0x1b, 0x1c];

  it('reads the dynamic channel table at byte 314', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds }),
    );
    expect(h.hardwareVersion).toBe(10);
    expect(h.headerLengthBytes).toBe(384);
    expect(h.timestampBytes).toBe(3);
    expect(h.channels.map((c) => c.name)).toEqual([
      'LN_ACCEL_X',
      'LN_ACCEL_Y',
      'LN_ACCEL_Z',
      'GYRO_X',
      'GYRO_Y',
      'GYRO_Z',
      'BATTERY',
      'HG_ACCEL_X',
      'HG_ACCEL_Y',
      'HG_ACCEL_Z',
      'TEMPERATURE_BMP390',
      'PRESSURE_BMP390',
      'GSR',
    ]);
    // ts(3) + 6×i16(12) + battery i16(2) + 3×i12*>(6) + 2×u24(6) + GSR u16(2)
    expect(h.packetSizeBytes).toBe(3 + 12 + 2 + 6 + 6 + 2);
  });

  it('captures the alt-accel and alt-mag calibration blocks', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion: [0, 1, 0],
        signalIds: [0x00],
        calibFill: (o) => o & 0xff,
      }),
    );
    expect(h.calibrationBytes.altAccel?.length).toBe(21);
    expect(h.calibrationBytes.altAccel?.[0]).toBe(256 & 0xff);
    expect(h.calibrationBytes.altMag?.length).toBe(21);
    expect(h.calibrationBytes.altMag?.[0]).toBe(285 & 0xff);
    expect(h.calibrationBytes.pressure.length).toBe(24); // 3R always BMP280+-style
  });

  it('falls back to a u12 channel named after unknown signal IDs', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds: [0x00, 0x7f] }),
    );
    expect(h.channels[1].name).toBe('127');
    expect(h.channels[1].calibrated).toBe(false);
  });

  // Regression: the LSM6DSV gyro has 6 ranges (0-5); the MSB rides in config
  // setup byte 4 (header byte 12, bit 2). Reading only the 2-bit LSB collapsed
  // range 4→0 and 5→1, picking the wrong default sensitivity (229/114 dps).
  it('decodes the full 3-bit gyro range from config setup byte 4 (MSB)', () => {
    const r4 = parseSdLogHeader(
      buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds, gyroRange: 4 }),
    );
    expect(r4.imuRanges.gyro).toBe(4);
    // Range 4 (2000 dps) → default sensitivity diag(14). The 2-bit truncation bug
    // would have collapsed this to range 0 (diag(229)); prove they differ.
    const cal4 = getDefaultCalibration('shimmer3r', 'gyro', r4.imuRanges.gyro)!.calibration;
    expect(cal4).not.toEqual(getDefaultCalibration('shimmer3r', 'gyro', 0)!.calibration);
    expect(cal4).toEqual(getDefaultCalibration('shimmer3r', 'gyro', 4)!.calibration);

    const r5 = parseSdLogHeader(
      buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds, gyroRange: 5 }),
    );
    expect(r5.imuRanges.gyro).toBe(5);
    // Range 5 (4000 dps) → default sensitivity diag(7), not diag(114) for range 1.
    const cal5 = getDefaultCalibration('shimmer3r', 'gyro', r5.imuRanges.gyro)!.calibration;
    expect(cal5).not.toEqual(getDefaultCalibration('shimmer3r', 'gyro', 1)!.calibration);
    expect(cal5).toEqual(getDefaultCalibration('shimmer3r', 'gyro', 5)!.calibration);
  });
});

// DEV-1637. On a Shimmer3R, config setup byte 2 (header byte 10) bits 5-7 are
// the second mag's (LIS3MDL) range: ShimmerSDLog.processSDLogHeader's 3R branch,
// setAltMagRange((byteArrayInfo[10]>>5)&07), and shimmer-host-core
// (apply_sd_header). The mag (LIS2MDL) has one range. On a Shimmer3 the same
// bits are the mag's range, as before.
describe('parseSdLogHeader — the Shimmer3R alt-mag range (DEV-1637)', () => {
  const withByte10 = (hw: number, altMag: number): Uint8Array => {
    const fwVersion: [number, number, number] = hw === 10 ? [0, 1, 0] : [0, 16, 11];
    const b = buildSdLogHeader({
      hw,
      fwId: 3,
      fwVersion,
      signalIds: [0x00],
      enabledSensors: hw === 10 ? undefined : BM.ACCEL_LN,
    });
    b[10] = (b[10] & 0x1f) | (altMag << 5);
    return b;
  };

  it('reads byte 10 bits 5-7 as the alt-mag range on a Shimmer3R', () => {
    for (let r = 0; r <= 3; r++) {
      const h = parseSdLogHeader(withByte10(10, r));
      expect(h.imuRanges.altMag, `range ${r}`).toBe(r);
      expect(h.imuRanges.mag, `range ${r}`).toBe(0);
    }
    // so the alt mag's default calibration is its range's: 3421 LSB/G at range 1
    const h = parseSdLogHeader(withByte10(10, 1));
    expect(getDefaultCalibration('shimmer3r', 'altMag', h.imuRanges.altMag)!.calibration).toEqual(
      getDefaultCalibration('shimmer3r', 'altMag', 1)!.calibration,
    );
  });

  it('still reads them as the mag range on a Shimmer3', () => {
    const h = parseSdLogHeader(withByte10(3, 3));
    expect(h.imuRanges.mag).toBe(3);
    expect(h.imuRanges.altMag).toBe(0);
  });
});

describe('parseSdLogHeader — rejection paths', () => {
  it('rejects legacy SDLog 0.5.x with LEGACY_UNSUPPORTED', () => {
    expectCode(
      () =>
        parseSdLogHeader(
          buildSdLogHeader({ fwId: 2, fwVersion: [0, 5, 43], enabledSensors: BM.GSR }),
        ),
      'LEGACY_UNSUPPORTED',
    );
  });

  it('rejects SDLog below 0.8.69 and LogAndStream below 0.5.0', () => {
    expectCode(
      () =>
        parseSdLogHeader(
          buildSdLogHeader({ fwId: 2, fwVersion: [0, 8, 68], enabledSensors: BM.GSR }),
        ),
      'LEGACY_UNSUPPORTED',
    );
    expectCode(
      () =>
        parseSdLogHeader(
          buildSdLogHeader({ fwId: 3, fwVersion: [0, 4, 9], enabledSensors: BM.GSR }),
        ),
      'LEGACY_UNSUPPORTED',
    );
  });

  it('rejects non-Shimmer3/3R hardware and GQ/StroKare firmware', () => {
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ hw: 4 })), 'UNSUPPORTED_DEVICE'); // SR30
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ hw: 2 })), 'UNSUPPORTED_DEVICE'); // Shimmer2R
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ fwId: 9 })), 'UNSUPPORTED_DEVICE'); // GQ_802154
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ fwId: 5 })), 'UNSUPPORTED_DEVICE'); // GQ_BLE
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ fwId: 15 })), 'UNSUPPORTED_DEVICE'); // StroKare
    expectCode(() => parseSdLogHeader(buildSdLogHeader({ fwId: 1 })), 'UNSUPPORTED_DEVICE'); // BtStream
  });

  it('rejects buffers too small for the version fields or the header', () => {
    expectCode(() => parseSdLogHeader(new Uint8Array(39)), 'TOO_SMALL');
    expectCode(
      () => parseSdLogHeader(buildSdLogHeader({ enabledSensors: BM.GSR }).slice(0, 200)),
      'TOO_SMALL',
    );
    // A Shimmer3R header cut to 256 bytes is too small for the 384-byte layout.
    expectCode(
      () =>
        parseSdLogHeader(
          buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds: [0] }).slice(0, 256),
        ),
      'TOO_SMALL',
    );
  });

  /* Both refused until 0.5.45. ShimmerSDLog reads them, and so does
     shimmer-host-core (DEV-1693). */
  it('reads a zero sampling divider as an infinite rate, and says so', () => {
    const h = parseSdLogHeader(buildSdLogHeader({ samplingDivider: 0, enabledSensors: BM.GSR }));
    expect(h.samplingRateHz).toBe(Infinity);
    expect(h.warnings).toContainEqual(expect.stringMatching(/divider is 0/));
  });

  it('reads a header that enables no channels: a record is its timestamp alone', () => {
    const s3 = parseSdLogHeader(buildSdLogHeader({ enabledSensors: 0 }));
    expect(s3.channels).toEqual([]);
    expect(s3.packetSizeBytes).toBe(s3.timestampBytes);
    const s3r = parseSdLogHeader(
      buildSdLogHeader({ hw: 10, fwId: 3, fwVersion: [0, 1, 0], signalIds: [] }),
    );
    expect(s3r.channels).toEqual([]);
    expect(s3r.packetSizeBytes).toBe(s3r.timestampBytes);
  });
});

describe('parseSdLogHeader — ExG register banks (ShimmerSDLog.java:253-254/323-324)', () => {
  it('extracts exg1/exg2 from bytes 56-65 / 66-75 and they decode to a preset', () => {
    const ecg1 = [...EXG_PRESET_ARRAYS.ecg.exg1];
    const ecg2 = [...EXG_PRESET_ARRAYS.ecg.exg2];
    const h = parseSdLogHeader(
      buildSdLogHeader({
        enabledSensors: BM.ACCEL_LN | BM.GSR,
        exg1: ecg1,
        exg2: ecg2,
      }),
    );
    expect([...h.exg1]).toEqual(ecg1);
    expect([...h.exg2]).toEqual(ecg2);
    expect(detectExgPreset(h.exg1, h.exg2)).toBe('ecg');
    expect(decodeExgRegisters(h.exg1).ch1.gain.gain).toBe(4);
  });

  it('yields all-zero banks on a non-ExG header', () => {
    const h = parseSdLogHeader(buildSdLogHeader({ enabledSensors: BM.ACCEL_LN | BM.GSR }));
    expect([...h.exg1]).toEqual(new Array(10).fill(0));
    expect([...h.exg2]).toEqual(new Array(10).fill(0));
  });

  it('extracts ExG banks from a Shimmer3R (384 B) header at the same offsets', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion: [0, 1, 0],
        signalIds: [0x1d],
        exg1: [...EXG_PRESET_ARRAYS['test-signal'].exg1],
        exg2: [...EXG_PRESET_ARRAYS['test-signal'].exg2],
      }),
    );
    expect(detectExgPreset(h.exg1, h.exg2)).toBe('test-signal');
  });
});

describe('parseSdLogHeader — header pressure sensor id, byte 224 (DEV-1123)', () => {
  /*
   * Shimmer3 LogAndStream writes the byte from v1.01.006, Shimmer3R from
   * v1.01.018. The version numbers overlap, so the gate must check hardware.
   */
  const NEW_IMU: [number, number, number] = [31, 6, 0]; // SR31 rev >= 6 → BMP280 by board rule
  const OLD_IMU: [number, number, number] = [31, 5, 0]; // SR31 rev < 6 → BMP180 by board rule
  const s3 = (
    pressureSensorId: number,
    expansionBoard: [number, number, number],
    fwVersion: [number, number, number] = [1, 1, 6],
    enabledSensors: number = BM.BMPX80,
  ) =>
    parseSdLogHeader(
      buildSdLogHeader({
        hw: 3,
        fwId: 3,
        fwVersion,
        enabledSensors,
        expansionBoard,
        pressureSensorId,
      }),
    );

  it('Shimmer3 0x00 gives a BMP180, overriding a new-IMU board', () => {
    const h = s3(0x00, NEW_IMU);
    expect(h.pressureSensor).toBe('bmp180');
    expect(h.pressureSensorId).toBe(0);
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP180', 'PRESSURE_BMP180']);
    expect(h.channels.every((c) => !c.calibrated)).toBe(true);
    expect(h.calibrationBytes.pressure.length).toBe(22);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(/BMP180.*expansion board.*BMP280/);
  });

  it('Shimmer3 0x01 gives a BMP280, overriding an old-IMU board', () => {
    const h = s3(0x01, OLD_IMU);
    expect(h.pressureSensor).toBe('bmp280');
    expect(h.pressureSensorId).toBe(1);
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP280', 'PRESSURE_BMP280']);
    expect(h.calibrationBytes.pressure.length).toBe(24);
    expect(h.warnings).toHaveLength(1);
  });

  it('Shimmer3 byte that agrees with the board rule adds no warning', () => {
    const h = s3(0x01, NEW_IMU);
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP280', 'PRESSURE_BMP280']);
    expect(h.warnings).toEqual([]);
  });

  it('Shimmer3 0xFE gives none: pressure channels, if enabled, are raw and part-neutral', () => {
    const h = s3(0xfe, NEW_IMU);
    expect(h.pressureSensor).toBe('none');
    expect(h.pressureSensorId).toBeNull();
    expect(h.channels).toEqual([
      { name: 'TEMPERATURE', unit: null, calibrated: false, dataType: 'u16r', sizeBytes: 2 },
      { name: 'PRESSURE', unit: null, calibrated: false, dataType: 'u24r', sizeBytes: 3 },
    ]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(/no pressure sensor is fitted/);
  });

  it('Shimmer3 0xFE with no pressure channels enabled is not a warning', () => {
    const h = s3(0xfe, NEW_IMU, [1, 1, 6], BM.GSR);
    expect(h.pressureSensor).toBe('none');
    expect(h.warnings).toEqual([]);
  });

  it('Shimmer3 0x04 (unknown) is raw and part-neutral, not the board rule', () => {
    const h = s3(0x04, NEW_IMU);
    expect(h.pressureSensor).toBe('unknown');
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE', 'PRESSURE']);
    expect(h.warnings).toHaveLength(1);
  });

  it('gates a Shimmer3 file on the Shimmer3 threshold: v1.01.018 passes (>= v1.01.006)', () => {
    const h = s3(0x00, NEW_IMU, [1, 1, 18]);
    expect(h.pressureSensor).toBe('bmp180');
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP180', 'PRESSURE_BMP180']);
  });

  it('ignores the byte on Shimmer3 firmware below v1.01.006: the board rule decides', () => {
    const h = s3(0x00, NEW_IMU, [1, 1, 5]);
    expect(h.pressureSensor).toBeNull();
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP280', 'PRESSURE_BMP280']);
    expect(h.warnings).toEqual([]);
  });

  it('ignores the byte from SDLog firmware, whatever its version', () => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        hw: 3,
        fwId: 2,
        fwVersion: [1, 1, 18],
        enabledSensors: BM.BMPX80,
        expansionBoard: NEW_IMU,
        pressureSensorId: 0x00,
      }),
    );
    expect(h.pressureSensor).toBeNull();
    expect(h.channels.map((c) => c.name)).toEqual(['TEMPERATURE_BMP280', 'PRESSURE_BMP280']);
  });

  it.each<[number, number, number]>([
    [1, 1, 6],
    [1, 1, 17],
  ])('does not pass a Shimmer3R file at v%i.%i.%i (the Shimmer3 threshold)', (...fw) => {
    const h = parseSdLogHeader(
      buildSdLogHeader({
        hw: 10,
        fwId: 3,
        fwVersion: fw,
        expansionBoard: [48, 8, 1],
        signalIds: [0x1b, 0x1a],
        pressureSensorId: 0x03,
      }),
    );
    expect(h.pressureSensor).toBeNull();
    expect(h.pressureSensorId).toBeNull();
    expect(h.channels.map((c) => c.name)).toEqual(['PRESSURE_BMP390', 'TEMPERATURE_BMP390']);
  });

  it('passes a Shimmer3R file at v1.01.018 and later', () => {
    for (const fw of [
      [1, 1, 18],
      [1, 2, 0],
      [2, 0, 0],
    ] as [number, number, number][]) {
      const h = parseSdLogHeader(
        buildSdLogHeader({
          hw: 10,
          fwId: 3,
          fwVersion: fw,
          expansionBoard: [48, 8, 1],
          signalIds: [0x1b, 0x1a],
          pressureSensorId: 0x03,
        }),
      );
      expect(h.pressureSensor).toBe('bmp581');
    }
  });

  it('defaults to "not recorded" on a header from before the field', () => {
    const h = parseSdLogHeader(buildSdLogHeader({ enabledSensors: BM.BMPX80 }));
    expect(h.pressureSensor).toBeNull();
    expect(h.pressureSensorId).toBeNull();
    expect(h.pressureSensorInferred).toBe(false);
    expect(h.warnings).toEqual([]);
  });
});

describe('parseSdLogHeader — Shimmer3R audio mode, byte 226 (DEV-99)', () => {
  const withByte226 = (hw: number, value: number): Uint8Array => {
    const h = buildSdLogHeader({
      hw,
      fwId: 3,
      fwVersion: [1, 1, 25],
      enabledSensors: BM.ACCEL_LN,
      signalIds: [0x00, 0x01, 0x02],
    });
    h[226] = value;
    return h;
  };

  it('reads byte 233 as the firmware acted on it, raw, on a Shimmer3R', () => {
    expect(parseSdLogHeader(withByte226(10, 0x02)).audioMode).toBe(0x02);
    // Firmware before the field leaves 0xFF, which reads as off by the byte's rule.
    expect(parseSdLogHeader(withByte226(10, 0xff)).audioMode).toBe(0xff);
  });

  it('is null on a Shimmer3, which has no microphone', () => {
    expect(parseSdLogHeader(withByte226(3, 0x02)).audioMode).toBeNull();
  });
});
