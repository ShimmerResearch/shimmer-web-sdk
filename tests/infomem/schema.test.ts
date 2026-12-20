import { describe, it, expect } from 'vitest';
import {
  SHIMMER3_INFOMEM_FIELD_SCHEMA,
  SHIMMER3_INFOMEM_FIELD_GROUPS,
  NEW_IMU_EXP_REV,
  resolveFieldIndex,
  readInfoMemFieldValue,
  writeInfoMemFieldValue,
  infoMemFieldsFor,
  inferShimmer3Generation,
  resolveInfoMemLayout,
  parseInfoMem,
  generateInfoMem,
  INFOMEM_SIZE,
  type InfoMemFieldDefinition,
  type Shimmer3Generation,
} from '../../src/devices/infomem/index.js';
import {
  SHIMMER3_ADXL371_ACCEL_RATE_OPTIONS,
  SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_BMP390_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BT_BAUD_RATE_OPTIONS,
  SHIMMER3_GSR_RANGE_RESISTANCE_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
  SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RANGE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RATE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303AH_MAG_RATE_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RATE_OPTIONS,
  SHIMMER3_LSM6DSV_ACCEL_GYRO_RATE_OPTIONS,
  SHIMMER3_LSM6DSV_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM6DSV_GYRO_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_ACCEL_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_GYRO_RANGE_OPTIONS,
  type Shimmer3SensorOption,
} from '../../src/devices/shimmer3/sensorOptions.js';
import { CTX, fullFieldInfoMem } from './fixtures.js';
import {
  BUTTON_MODE_OPTIONS,
  LOG_TRIGGER_OPTIONS,
} from '../../src/devices/events/buttonLogMode.js';
import { AUDIO_MODE_OPTIONS } from '../../src/devices/audio/mode.js';

const field = (key: string): InfoMemFieldDefinition => {
  const f = SHIMMER3_INFOMEM_FIELD_SCHEMA.find((d) => d.key === key);
  if (!f) throw new Error(`no schema field '${key}'`);
  return f;
};

describe('SHIMMER3_INFOMEM_FIELD_SCHEMA — structural invariants', () => {
  it('has unique keys', () => {
    const keys = SHIMMER3_INFOMEM_FIELD_SCHEMA.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('every field names a group or subgroup that exists', () => {
    const ids = new Set(
      SHIMMER3_INFOMEM_FIELD_GROUPS.flatMap((g) => [g.id, ...(g.subgroups ?? []).map((s) => s.id)]),
    );
    for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
      expect(ids.has(f.group), `${f.key} → ${f.group}`).toBe(true);
    }
  });

  it('every field resolves to a real byte index in both contexts', () => {
    // With the event channel and audio, so bytes 232 and 233 are in the layout too.
    for (const base of [CTX.modernShimmer3, CTX.shimmer3R]) {
      const layout = resolveInfoMemLayout({ ...base, eventChannel: true, audio: true });
      for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
        const idx = resolveFieldIndex(f, layout);
        expect(Number.isInteger(idx), f.key).toBe(true);
        expect(idx, f.key).toBeGreaterThanOrEqual(0);
        expect(idx, f.key).toBeLessThan(INFOMEM_SIZE);
      }
    }
  });

  it('every bit field declares a shift and width that fit in one byte', () => {
    for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
      if (f.kind !== 'bit') continue;
      expect(f.shift, f.key).toBeTypeOf('number');
      expect(f.width, f.key).toBeTypeOf('number');
      expect((f.shift ?? 0) + (f.width ?? 1), f.key).toBeLessThanOrEqual(8);
    }
  });

  it('every option value fits the field it belongs to (composite fields get their MSB bits)', () => {
    for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
      if (!f.options) continue;
      const bits = f.kind === 'bit' ? (f.width ?? 1) + (f.msbLayoutKey ? (f.msbWidth ?? 1) : 0) : 8;
      const max = (1 << bits) - 1;
      for (const [value] of f.options) {
        expect(value, `${f.key} option ${value}`).toBeLessThanOrEqual(max);
        expect(value, `${f.key} option ${value}`).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('the two composite fields declare their MSB byte, and only they do', () => {
    const composite = SHIMMER3_INFOMEM_FIELD_SCHEMA.filter((f) => f.msbLayoutKey !== undefined);
    expect(composite.map((f) => f.key)).toEqual([
      'gyroRange.lsm6dsv',
      'pressureOversampling.bmp390_581',
    ]);
    for (const f of composite) {
      // Both live in ConfigSetupByte4 and are Shimmer3R-only (on Shimmer3 that
      // byte holds MPL settings).
      expect(f.msbLayoutKey, f.key).toBe('idxConfigSetupByte4');
      expect(f.appliesTo, f.key).toEqual(['shimmer3r']);
    }
  });

  it('surfaces no MPL / DMP field (product decision — never in host UI)', () => {
    // Word-boundary match: "sampling" legitimately contains the substring.
    const mplOrDmp = /\b(mpl|dmp)\b/i;
    for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
      expect(mplOrDmp.test(`${f.key} ${f.label} ${f.configKey}`), f.key).toBe(false);
    }
    // ConfigSetupByte6 is the MPL-only byte and must not be referenced at all.
    expect(SHIMMER3_INFOMEM_FIELD_SCHEMA.some((f) => f.layoutKey === 'idxConfigSetupByte6')).toBe(
      false,
    );
    expect(
      SHIMMER3_INFOMEM_FIELD_SCHEMA.some((f) => f.msbLayoutKey === 'idxConfigSetupByte6'),
    ).toBe(false);
  });

  it('offers the error LEDs and low-battery auto-stop only where the layout has them (DEV-1799)', () => {
    const keys = ['lowBatteryAutoStop', 'showErrorLedsRtc', 'showErrorLedsSd'];
    const offered = (layout?: Parameters<typeof infoMemFieldsFor>[1]) =>
      infoMemFieldsFor('shimmer3-new-imu', layout)
        .map((f) => f.key)
        .filter((k) => keys.includes(k))
        .sort();
    const ls = (minor: number, internal: number) =>
      resolveInfoMemLayout({
        hardwareVersion: 3,
        firmwareId: 3,
        firmwareVersion: { major: 0, minor, internal },
      });
    // Without a layout none, as for the other bytes only some firmware has.
    expect(offered()).toEqual([]);
    expect(offered(ls(5, 11))).toEqual([]);
    expect(offered(ls(5, 12))).toEqual(['showErrorLedsRtc']);
    expect(offered(ls(7, 12))).toEqual(['showErrorLedsRtc', 'showErrorLedsSd']);
    expect(offered(ls(9, 6))).toEqual(keys);
    // Every Shimmer3R has all three.
    const r = resolveInfoMemLayout({
      hardwareVersion: 10,
      firmwareId: 3,
      firmwareVersion: { major: 1, minor: 0, internal: 22 },
    });
    expect(
      infoMemFieldsFor('shimmer3r', r)
        .map((f) => f.key)
        .filter((k) => keys.includes(k))
        .sort(),
    ).toEqual(keys);
  });
});

describe('option tables come from devices/shimmer3/sensorOptions.ts', () => {
  /**
   * Every Java-derived table a field offers, and the shared table it must BE.
   *
   * `toBe`, not `toEqual`: the point is that the schema holds the SAME array
   * object as `sensorOptions.ts`, so nobody can re-introduce a second
   * transcription that drifts. Three used to disagree with the Java driver —
   * the LSM303AH accel range (config values {0,2,3,1}, not {0,1,2,3}), the
   * LSM303DLHC accel rate (a hand-merge of the high-resolution and low-power
   * lists) and the GSR range (the Shimmer2 resistance bands).
   */
  const EXPECTED: ReadonlyArray<[string, readonly Shimmer3SensorOption[]]> = [
    ['lnAccelRange', SHIMMER3_LSM6DSV_ACCEL_RANGE_OPTIONS],
    ['wrAccelRange', SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS],
    ['wrAccelRange.lsm303ah', SHIMMER3_LSM303AH_ACCEL_RANGE_OPTIONS],
    ['wrAccelRate.lsm303dlhc', SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS],
    ['wrAccelRate.lsm303ah', SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS],
    ['wrAccelRate.lis2dw12', SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS],
    ['gyroRange.mpu9x50', SHIMMER3_MPU9X50_GYRO_RANGE_OPTIONS],
    ['gyroRange.lsm6dsv', SHIMMER3_LSM6DSV_GYRO_RANGE_OPTIONS],
    ['imuRate.lsm6dsv', SHIMMER3_LSM6DSV_ACCEL_GYRO_RATE_OPTIONS],
    ['magRange.lsm303dlhc', SHIMMER3_LSM303DLHC_MAG_RANGE_OPTIONS],
    ['magRate.lsm303dlhc', SHIMMER3_LSM303DLHC_MAG_RATE_OPTIONS],
    ['magRate.lis2mdl', SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS],
    ['altAccelRange.mpu9x50', SHIMMER3_MPU9X50_ACCEL_RANGE_OPTIONS],
    ['altAccelRate.adxl371', SHIMMER3_ADXL371_ACCEL_RATE_OPTIONS],
    ['altMagRange.lis3mdl', SHIMMER3_LIS3MDL_ALT_MAG_RANGE_OPTIONS],
    ['altMagRate.lis3mdl', SHIMMER3_LIS3MDL_ALT_MAG_RATE_OPTIONS],
    ['pressureOversampling.bmpX80', SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS],
    ['pressureOversampling.bmp390_581', SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS],
    ['gsrRange', SHIMMER3_GSR_RANGE_RESISTANCE_OPTIONS],
    ['btBaudRate', SHIMMER3_BT_BAUD_RATE_OPTIONS],
  ];

  for (const [key, shared] of EXPECTED) {
    it(`${key} IS the shared table, not a copy`, () => {
      expect(field(key).options).toBe(shared);
    });
  }

  it('every option-bearing field is either a shared table or the local ON_OFF pair', () => {
    // Byte 232's two tables are the event channel module's own, not Java's,
    // and byte 233's is the audio module's.
    const shared = new Set<unknown>([
      ...EXPECTED.map(([, table]) => table),
      BUTTON_MODE_OPTIONS,
      LOG_TRIGGER_OPTIONS,
      AUDIO_MODE_OPTIONS,
    ]);
    for (const f of SHIMMER3_INFOMEM_FIELD_SCHEMA) {
      if (!f.options) continue;
      if (shared.has(f.options)) continue;
      // The only table with no Java `Listof…` counterpart: a 1-bit flag.
      expect(f.options, f.key).toEqual([
        [0, 'Disabled'],
        [1, 'Enabled'],
      ]);
    }
  });

  it('the chips that share one schema field really do share one Java table', () => {
    // `wrAccelRange` serves the LSM303DLHC and the LIS2DW12; `magRate.lis2mdl`
    // serves the LSM303AH and the LIS2MDL. Both pairs are separate Java lists
    // with identical contents, so a divergence upstream must fail here rather
    // than silently mislabel one generation.
    expect(SHIMMER3_LIS2DW12_ACCEL_RANGE_OPTIONS).toEqual(SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS);
    expect(SHIMMER3_LSM303AH_MAG_RATE_OPTIONS).toEqual(SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS);
  });
});

describe('infoMemFieldsFor — generation gating', () => {
  const keysFor = (g: Shimmer3Generation): string[] => infoMemFieldsFor(g).map((f) => f.key);

  it('hides Shimmer3R-only fields on Shimmer3 contexts', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu'] as const) {
      const keys = keysFor(g);
      expect(keys).not.toContain('altAccelRate.adxl371');
      expect(keys).not.toContain('altMagRate.lis3mdl');
      expect(keys).not.toContain('altMagRange.lis3mdl');
      expect(keys).not.toContain('lnAccelRange');
      expect(keys).not.toContain('calib.altAccel');
      expect(keys).not.toContain('calib.altMag');
      expect(keys).not.toContain('gyroRange.lsm6dsv');
      expect(keys).not.toContain('imuRate.lsm6dsv');
      expect(keys).not.toContain('pressureOversampling.bmp390_581');
      expect(keys).not.toContain('wrAccelRate.lis2dw12');
    }
  });

  it('hides LSM303/MPU-specific fields on Shimmer3R', () => {
    const keys = keysFor('shimmer3r');
    expect(keys).not.toContain('gyroRange.mpu9x50');
    expect(keys).not.toContain('imuRate.mpu9x50');
    expect(keys).not.toContain('altAccelRange.mpu9x50');
    expect(keys).not.toContain('magRange.lsm303dlhc');
    expect(keys).not.toContain('magRate.lsm303dlhc');
    expect(keys).not.toContain('wrAccelRate.lsm303dlhc');
    expect(keys).not.toContain('wrAccelRate.lsm303ah');
    expect(keys).not.toContain('pressureOversampling.bmpX80');
  });

  it('shows exactly one WR-accel-rate variant per generation', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      const rates = keysFor(g).filter((k) => k.startsWith('wrAccelRate.'));
      expect(rates, g).toHaveLength(1);
    }
  });

  it('shows exactly one ConfigSetupByte0 bit-0 field per generation, named for the chip', () => {
    // On a Shimmer3R the bit is the LIS2DW12's high-performance mode; labelled
    // "High-Resolution" it read as a resolution setting, and clearing it put
    // the part in a low-power mode capped at 200 Hz (DEV-1563).
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      const bit0 = keysFor(g).filter((k) => k === 'wrAccelHrm' || k.startsWith('wrAccelHrm.'));
      expect(bit0, g).toHaveLength(1);
    }
    expect(keysFor('shimmer3r')).toContain('wrAccelHrm.lis2dw12');
    expect(keysFor('shimmer3-old-imu')).toContain('wrAccelHrm');
    expect(keysFor('shimmer3-new-imu')).toContain('wrAccelHrm');
    const hpm = field('wrAccelHrm.lis2dw12');
    expect(hpm.label).toBe('WR Accel High-Performance Mode');
    expect(hpm.label).not.toMatch(/resolution/i);
    expect(field('wrAccelHrm').label).toBe('WR Accel High-Resolution Mode');
    // The same bit and the same model key, so parse/generate are unchanged.
    for (const k of ['layoutKey', 'shift', 'width', 'configKey'] as const) {
      expect(hpm[k], k).toEqual(field('wrAccelHrm')[k]);
    }
  });

  it('shows exactly one WR-accel-range variant per generation, and only new-IMU gets the LSM303AH one', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      const ranges = keysFor(g).filter(
        (k) => k === 'wrAccelRange' || k.startsWith('wrAccelRange.'),
      );
      expect(ranges, g).toHaveLength(1);
    }
    // The LSM303AH's config values are {0,2,3,1}, so it must NOT share the
    // index-ordered table the other two chips use (SensorLSM303AH.java:174).
    expect(keysFor('shimmer3-new-imu')).toContain('wrAccelRange.lsm303ah');
    expect(keysFor('shimmer3-old-imu')).toContain('wrAccelRange');
    expect(keysFor('shimmer3r')).toContain('wrAccelRange');
    expect(field('wrAccelRange.lsm303ah').options).not.toBe(field('wrAccelRange').options);
  });

  it('shows exactly one gyro-range and one IMU-rate variant per generation', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      expect(
        keysFor(g).filter((k) => k.startsWith('gyroRange.')),
        g,
      ).toHaveLength(1);
      expect(
        keysFor(g).filter((k) => k.startsWith('imuRate.')),
        g,
      ).toHaveLength(1);
    }
  });

  it('keeps the shared fields on every generation', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      const keys = keysFor(g);
      for (const shared of ['samplingRate', 'gsrRange', 'btBaudRate', 'syncNodes', 'deviceName']) {
        expect(keys, `${g} / ${shared}`).toContain(shared);
      }
    }
  });

  it('old-IMU Shimmer3 keeps the LSM303DLHC mag range (Shimmer3R reuses those bits for the alt mag)', () => {
    expect(keysFor('shimmer3-old-imu')).toContain('magRange.lsm303dlhc');
    expect(keysFor('shimmer3r')).toContain('altMagRange.lis3mdl');
    // Same bits, different meaning.
    expect(field('magRange.lsm303dlhc').shift).toBe(field('altMagRange.lis3mdl').shift);
    expect(field('magRange.lsm303dlhc').layoutKey).toBe(field('altMagRange.lis3mdl').layoutKey);
  });
});

describe('inferShimmer3Generation', () => {
  const s3 = {
    hardwareVersion: 3,
    firmwareId: 3,
    firmwareVersion: { major: 0, minor: 16, internal: 11 },
  };

  it('hardware id 10 → shimmer3r', () => {
    expect(inferShimmer3Generation(CTX.shimmer3R)).toBe('shimmer3r');
  });

  it('hardware id 3 with no board info → shimmer3-old-imu (safe default)', () => {
    expect(inferShimmer3Generation(s3)).toBe('shimmer3-old-imu');
  });

  it('base board SR31 rev >= NEW_IMU_EXP_REV.IMU (6) → new IMU', () => {
    expect(inferShimmer3Generation(s3, { boardId: 31, boardRev: 6 })).toBe('shimmer3-new-imu');
    expect(inferShimmer3Generation(s3, { boardId: 31, boardRev: 5 })).toBe('shimmer3-old-imu');
  });

  it('unified expansion board rev >= 3 → new IMU', () => {
    // SR47 ExG-unified, SR48 GSR-unified, SR49 bridge-amp-unified.
    for (const boardId of [47, 48, 49]) {
      expect(inferShimmer3Generation(s3, { boardId, boardRev: 3 })).toBe('shimmer3-new-imu');
      expect(inferShimmer3Generation(s3, { boardId, boardRev: 2 })).toBe('shimmer3-old-imu');
    }
  });

  it('the SRx-x-171 sentinel always means new IMU', () => {
    // 171 is the SPECIAL revision (`isSupportedNewImuSensors`), not the
    // revision; until 0.5.34 the revision stood in for it (DEV-1637).
    expect(NEW_IMU_EXP_REV.ANY_EXP_BRD_WITH_SPECIAL_REV).toBe(171);
    expect(inferShimmer3Generation(s3, { boardId: 14, boardRev: 2, specialRev: 171 })).toBe(
      'shimmer3-new-imu',
    );
    expect(inferShimmer3Generation(s3, { boardId: 14, boardRev: 171 })).toBe('shimmer3-old-imu');
  });

  // DEV-1637: the Java driver's own list (ShimmerObject.isSupportedNewImuSensors),
  // which shimmer3/imu.ts and the SD decoder already applied, and
  // shimmer-host-core (`is_new_imu_per_sr_number`). Until 0.5.34 any board but
  // SR31 counted as new from revision 3.
  it('follows the Java driver’s list of new-IMU boards, and no other', () => {
    for (const boardId of [36, 38]) {
      expect(inferShimmer3Generation(s3, { boardId, boardRev: 3 }), `SR${boardId}`).toBe(
        'shimmer3-new-imu',
      );
    }
    for (const boardId of [8, 14, 37, 44, 59]) {
      expect(inferShimmer3Generation(s3, { boardId, boardRev: 5 }), `SR${boardId}`).toBe(
        'shimmer3-old-imu',
      );
    }
  });

  it('a blank id page is old IMU, as for the Java driver', () => {
    for (const b of [0x00, 0xff]) {
      expect(inferShimmer3Generation(s3, { boardId: b, boardRev: b, specialRev: b })).toBe(
        'shimmer3-old-imu',
      );
    }
    expect(inferShimmer3Generation(s3, null)).toBe('shimmer3-old-imu');
  });

  it('an unknown hardware id falls back to shimmer3-old-imu', () => {
    expect(
      inferShimmer3Generation({ ...s3, hardwareVersion: 99 }, { boardId: 31, boardRev: 9 }),
    ).toBe('shimmer3-old-imu');
  });
});

describe('readInfoMemFieldValue / writeInfoMemFieldValue', () => {
  const ctx = CTX.shimmer3R;
  const layout = resolveInfoMemLayout(ctx);

  it('reads every kind out of the full-field fixture', () => {
    const img = fullFieldInfoMem();
    expect(readInfoMemFieldValue(img, field('samplingRate'), layout)).toBe(32); // u16le divider
    expect(readInfoMemFieldValue(img, field('wrAccelRate.lis2dw12'), layout)).toBe(9); // bit
    expect(readInfoMemFieldValue(img, field('imuRate.lsm6dsv'), layout)).toBe(7); // u8
    expect(readInfoMemFieldValue(img, field('estimatedExpLength'), layout)).toBe(0x0102); // u16be
    expect(readInfoMemFieldValue(img, field('configTime'), layout)).toBe(0x5f0a0b0c); // u32be
    expect(readInfoMemFieldValue(img, field('deviceName'), layout)).toBe('SHIM3R'); // ascii12
    expect(readInfoMemFieldValue(img, field('exg1'), layout)).toEqual(img.slice(10, 20)); // bytes10
    expect(readInfoMemFieldValue(img, field('calib.gyro'), layout)).toEqual(img.subarray(55, 76));
    expect(readInfoMemFieldValue(img, field('syncNodes'), layout)).toEqual([
      'A1A2A3A4A5A6',
      'B1B2B3B4B5B6',
      'C1C2C3C4C5C6',
    ]);
  });

  it('round-trips every field kind through write → read', () => {
    const cases: ReadonlyArray<[string, number | string | Uint8Array | string[]]> = [
      ['samplingRate', 64],
      ['wrAccelRange', 3],
      ['wrAccelHrm', 1],
      ['imuRate.lsm6dsv', 12],
      ['altMagRate.lis3mdl', 0x3a],
      ['estimatedExpLength', 0xbeef],
      ['configTime', 0x7fabcdef],
      ['deviceName', 'NODE-07'],
      ['exg1', Uint8Array.from([0x61, 0x00, 0x00, 0x0a, 0x02, 0xa8, 0x10, 0x69, 0x60, 0x20])],
      ['exg2', Uint8Array.from([0x61, 0x01, 0x00, 0x0a, 0x02, 0xa0, 0x10, 0xe1, 0xe1, 0x00])],
      ['calib.wrAccel', new Uint8Array(21).fill(0x2b)],
      ['syncNodes', ['0011223344FF', 'AABBCCDDEEFF']],
    ];
    for (const [key, value] of cases) {
      const bytes = new Uint8Array(INFOMEM_SIZE);
      const f = field(key);
      writeInfoMemFieldValue(bytes, f, layout, value);
      expect(readInfoMemFieldValue(bytes, f, layout), key).toEqual(value);
    }
  });

  it('an ExG bank is a whole 10-byte run, not just its first byte', () => {
    // Declaring exg1/exg2 as `u8` made a generic editor offer byte 10 (and byte
    // 20) alone and left the other nine bytes of each bank unreachable; the
    // `bytes10` kind is what makes the full register bank addressable.
    expect(field('exg1').kind).toBe('bytes10');
    expect(field('exg2').kind).toBe('bytes10');
    const bank = readInfoMemFieldValue(fullFieldInfoMem(), field('exg2'), layout);
    expect(bank).toBeInstanceOf(Uint8Array);
    expect((bank as Uint8Array).length).toBe(10);
  });

  it('editing ExG bank 1 leaves bank 2 and the neighbouring bytes untouched', () => {
    const img = fullFieldInfoMem();
    const bytes = new Uint8Array(img);
    // 0x4c: CONFIG2 bit 4 clear, since a write clears it (DEV-1692; tested below).
    writeInfoMemFieldValue(bytes, field('exg1'), layout, new Uint8Array(10).fill(0x4c));
    // The bank itself changed…
    expect(Array.from(bytes.subarray(10, 20))).toEqual(Array(10).fill(0x4c));
    // …and nothing on either side of it did: ConfigSetupByte3 below (byte 9),
    // ExG bank 2 above (bytes 20-29) and the baud rate after it (byte 30).
    expect(Array.from(bytes.subarray(0, 10))).toEqual(Array.from(img.subarray(0, 10)));
    expect(Array.from(bytes.subarray(20, 31))).toEqual(Array.from(img.subarray(20, 31)));
  });

  // DEV-1692: the 4.033 V reference needs a 5 V analog supply that no Shimmer
  // board has (TI SBAS502C, section 8.3.6), so neither ExG bank is written with
  // CONFIG2 bit 4 set, here or by generateInfoMem.
  it('writes an ExG bank with CONFIG2 bit 4 clear, and every other bit as given', () => {
    for (const key of ['exg1', 'exg2']) {
      const bytes = new Uint8Array(INFOMEM_SIZE);
      const given = new Uint8Array(10).fill(0xff);
      writeInfoMemFieldValue(bytes, field(key), layout, given);
      const at = key === 'exg1' ? 10 : 20;
      expect(bytes[at + 1], key).toBe(0xef);
      for (let i = 0; i < 10; i++)
        if (i !== 1) expect(bytes[at + i], `${key} byte ${i}`).toBe(0xff);
      // The caller's bank is not changed in place.
      expect(given[1]).toBe(0xff);
    }
  });

  it('a bit write preserves the other bits of its byte', () => {
    const bytes = new Uint8Array(INFOMEM_SIZE);
    bytes[layout.idxConfigSetupByte0] = 0xff;
    writeInfoMemFieldValue(bytes, field('wrAccelRange'), layout, 0);
    // Only bits 2-3 cleared.
    expect(bytes[layout.idxConfigSetupByte0]).toBe(0xff & ~0b0000_1100);
  });

  it('a mac6[] write pads unused slots with 0xFF', () => {
    const bytes = new Uint8Array(INFOMEM_SIZE);
    writeInfoMemFieldValue(bytes, field('syncNodes'), layout, ['0123456789AB']);
    for (let i = 6; i < 21 * 6; i++) expect(bytes[layout.idxNode0 + i]).toBe(0xff);
  });

  it('schema writes agree with generateInfoMem for the same field', () => {
    const img = fullFieldInfoMem();
    const cfg = parseInfoMem(img, ctx);
    const viaCodec = generateInfoMem({ ...cfg, imu: { ...cfg.imu, wrAccelRange: 1 } }, ctx, {
      base: img,
    });
    const viaSchema = new Uint8Array(img);
    writeInfoMemFieldValue(viaSchema, field('wrAccelRange'), layout, 1);
    expect(Array.from(viaSchema)).toEqual(Array.from(viaCodec));
  });

  it('a schema edit of an unrelated field leaves the calibration blocks byte-identical', () => {
    const img = fullFieldInfoMem();
    const bytes = new Uint8Array(img);
    writeInfoMemFieldValue(bytes, field('trialName'), layout, 'RENAMED');
    expect(Array.from(bytes.subarray(34, 118))).toEqual(Array.from(img.subarray(34, 118)));
    expect(Array.from(bytes.subarray(133, 175))).toEqual(Array.from(img.subarray(133, 175)));
  });

  it('resolveFieldIndex reflects the firmware-conditional layout', () => {
    const legacy = resolveInfoMemLayout(CTX.relocatedSdlog);
    // Branch 1 not taken below LogAndStream 0.3.4 / SDLog 0.8.42 — but SDLog
    // 0.8.68 DOES take it, so ConfigSetupByte5 is 131 here.
    expect(resolveFieldIndex(field('altMagRate.lis3mdl'), legacy)).toBe(131);
    const btstream = resolveInfoMemLayout({
      hardwareVersion: 3,
      firmwareId: 1,
      firmwareVersion: { major: 0, minor: 5, internal: 0 },
    });
    expect(resolveFieldIndex(field('altMagRate.lis3mdl'), btstream)).toBe(129);
  });
});

describe('schema composite fields agree with the codec', () => {
  const ctx = CTX.shimmer3R;
  const layout = resolveInfoMemLayout(ctx);

  it('reads the FULL gyro range (LSB pair + ConfigSetupByte4 bit 2)', () => {
    const img = fullFieldInfoMem();
    expect(readInfoMemFieldValue(img, field('gyroRange.lsm6dsv'), layout)).toBe(5);
    expect(parseInfoMem(img, ctx).imu.gyroRange).toBe(5);
  });

  it('reads the FULL pressure oversampling (LSB pair + ConfigSetupByte4 bit 0)', () => {
    const img = fullFieldInfoMem();
    expect(readInfoMemFieldValue(img, field('pressureOversampling.bmp390_581'), layout)).toBe(5);
    expect(parseInfoMem(img, ctx).imu.pressureOversampling).toBe(5);
  });

  it('a composite write produces the same bytes as generateInfoMem', () => {
    for (const [key, configPatch] of [
      ['gyroRange.lsm6dsv', 'gyroRange'],
      ['pressureOversampling.bmp390_581', 'pressureOversampling'],
    ] as const) {
      for (const value of [0, 3, 5, 7]) {
        const img = fullFieldInfoMem();
        const cfg = parseInfoMem(img, ctx);
        const viaCodec = generateInfoMem(
          { ...cfg, imu: { ...cfg.imu, [configPatch]: value } },
          ctx,
          { base: img },
        );
        const viaSchema = new Uint8Array(img);
        writeInfoMemFieldValue(viaSchema, field(key), layout, value);
        expect(Array.from(viaSchema), `${key} = ${value}`).toEqual(Array.from(viaCodec));
        expect(readInfoMemFieldValue(viaSchema, field(key), layout)).toBe(value);
      }
    }
  });
});

describe('every schema field writes ONLY into its own declared bytes', () => {
  /** Bytes a field owns: its own span plus, for composites, the MSB byte. */
  function ownedBytes(f: InfoMemFieldDefinition, layout: ReturnType<typeof resolveInfoMemLayout>) {
    const idx = resolveFieldIndex(f, layout);
    const spans: number[] = [];
    const width =
      f.kind === 'u16le' || f.kind === 'u16be'
        ? 2
        : f.kind === 'u32be'
          ? 4
          : f.kind === 'ascii12'
            ? 12
            : f.kind === 'bytes10'
              ? 10
              : f.kind === 'bytes21'
                ? 21
                : f.kind === 'mac6[]'
                  ? 21 * 6
                  : 1;
    for (let i = 0; i < width; i++) spans.push(idx + i);
    if (f.msbLayoutKey !== undefined)
      spans.push(resolveFieldIndex({ ...f, layoutKey: f.msbLayoutKey }, layout));
    return new Set(spans);
  }

  /** A non-default value for each kind, guaranteed to change a zeroed image. */
  function probeValue(f: InfoMemFieldDefinition): number | string | Uint8Array | string[] {
    switch (f.kind) {
      case 'bit': {
        const bits = (f.width ?? 1) + (f.msbLayoutKey ? (f.msbWidth ?? 1) : 0);
        return (1 << bits) - 1;
      }
      case 'u8':
        return 0xa5;
      case 'u16le':
      case 'u16be':
        return 0xbeef;
      case 'u32be':
        return 0x12345678;
      case 'ascii12':
        return 'PROBE';
      case 'bytes10':
        return new Uint8Array(10).fill(0x4d);
      case 'bytes21':
        return new Uint8Array(21).fill(0x3c);
      case 'mac6[]':
        return ['00112233445A'];
    }
  }

  for (const ctx of [CTX.modernShimmer3, CTX.shimmer3R] as const) {
    const layout = resolveInfoMemLayout({ ...ctx, eventChannel: true });
    const generation: Shimmer3Generation = layout.isShimmer3R ? 'shimmer3r' : 'shimmer3-old-imu';

    it(`${generation}: no field touches a byte it does not declare, and the value reads back`, () => {
      for (const f of infoMemFieldsFor(generation)) {
        const bytes = new Uint8Array(INFOMEM_SIZE);
        const value = probeValue(f);
        writeInfoMemFieldValue(bytes, f, layout, value);
        const owned = ownedBytes(f, layout);
        for (let i = 0; i < INFOMEM_SIZE; i++) {
          if (bytes[i] !== 0 && !owned.has(i)) {
            throw new Error(
              `${f.key} wrote byte ${i} (0x${bytes[i].toString(16)}) it does not own`,
            );
          }
        }
        expect(readInfoMemFieldValue(bytes, f, layout), f.key).toEqual(value);
      }
    });
  }
});

// DEV-1637: the pressure-resolution labels are the part's, as the Java
// driver's sensor classes list them and shimmer-host-core offers them
// (settings.rs, by `pressure_sensor()`).
describe('pressure-resolution labels by the part fitted', () => {
  const options = (gen: Parameters<typeof infoMemFieldsFor>[0], part?: string) =>
    infoMemFieldsFor(gen, undefined, {
      pressureSensor: part as 'bmp180' | 'bmp280' | 'bmp390' | 'bmp581' | undefined,
    }).find((f) => f.configKey === 'imu.pressureOversampling')!.options;

  it('a Shimmer3 takes its IMU generation’s part when none is given', () => {
    expect(options('shimmer3-old-imu')).toBe(SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS);
    expect(options('shimmer3-new-imu')).toBe(SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS);
    expect(options('shimmer3-new-imu')![3]).toEqual([3, 'Ultra High']);
  });

  it('a Shimmer3R takes the part it reports, the BMP581 list when unknown', () => {
    expect(options('shimmer3r', 'bmp390')).toBe(SHIMMER3_BMP390_PRESSURE_OVERSAMPLING_OPTIONS);
    expect(options('shimmer3r', 'bmp581')).toBe(SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS);
    expect(options('shimmer3r')).toBe(SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS);
  });

  it('a part given for the wrong platform is ignored', () => {
    expect(options('shimmer3r', 'bmp180')).toBe(SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS);
    expect(options('shimmer3-old-imu', 'bmp581')).toBe(SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS);
    expect(options('shimmer3-old-imu', 'bmp280')).toBe(SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS);
  });

  it('leaves every other field as the schema has it', () => {
    const plain = infoMemFieldsFor('shimmer3r');
    const given = infoMemFieldsFor('shimmer3r', undefined, { pressureSensor: 'bmp390' });
    expect(given.map((f) => f.key)).toEqual(plain.map((f) => f.key));
    given.forEach((f, i) => {
      if (f.configKey !== 'imu.pressureOversampling') expect(f, f.key).toBe(plain[i]);
    });
  });
});
