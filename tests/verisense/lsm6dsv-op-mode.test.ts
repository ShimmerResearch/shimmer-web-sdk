import { describe, it, expect } from 'vitest';
import {
  createBlankVerisenseOperationalConfig,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  VERISENSE_OPERATIONAL_FIELD_GROUPS,
  VERISENSE_SENSOR_ENABLE_FIELDS,
  VERISENSE_LSM6DSV_OP_MODES_MIN_FW,
  VERISENSE_LSM6DSV_OP_MODE_XL,
  VERISENSE_LSM6DSV_OP_MODE_G,
  verisenseLsm6dsvAccelOdrForOpMode,
  verisenseLsm6dsvGyroOdrForOpMode,
  checkVerisenseLsm6dsvConfig,
  type VerisenseOperationalField,
} from '../../src/devices/verisense/operationalConfig.js';
import { OP_IDX } from '../../src/devices/verisense/constants.js';
import { SensorLSM6DSV } from '../../src/devices/verisense/sensors/SensorLSM6DSV.js';

// DEV-1638: the LSM6DSV accel and gyro operating-mode fields, and the rule the
// firmware applies to a rate the selected mode lacks (keep the mode, fix the
// rate). The tables are written out from the datasheet (DS13476 Rev 5, Table 51
// for the accel, Table 54 for the gyro), every code 0..15 against every mode,
// and are the same tables the firmware's host test (Tools/tests/lsm6dsv_op_mode)
// checks its C rule against.

const field = (key: string) =>
  VERISENSE_OPERATIONAL_FIELD_SCHEMA.find((f) => f.key === key) as VerisenseOperationalField;
const read = (op: Uint8Array, key: string) => readVerisenseOperationalFieldValue(op, field(key));
const write = (op: Uint8Array, key: string, v: number) =>
  writeVerisenseOperationalFieldValue(op, field(key), v);

function setEnable(op: Uint8Array, key: string, on: boolean): void {
  const f = VERISENSE_SENSOR_ENABLE_FIELDS.find((e) => e.key === key)!;
  if (on) op[f.index] |= 1 << f.shift;
  else op[f.index] &= ~(1 << f.shift);
}

const ACCEL_HIGH_PERFORMANCE = [0, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const ACCEL_LOW_POWER = [0, 1, 3, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7];
const GYRO_HIGH_PERFORMANCE = [0, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const GYRO_LOW_POWER = [0, 2, 2, 3, 4, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7];

const SR68_10 = { revHwMajor: 68, revHwMinor: 10, revHwInternal: 0 };
/** The first release with the fields, and the last without them (DEV-1785). */
const FIXED = { major: 2, minor: 2, internal: 0 };
const OLD = { major: 2, minor: 1, internal: 6 };
const LATER = [
  { major: 2, minor: 2, internal: 1 },
  { major: 2, minor: 10, internal: 0 },
  { major: 3, minor: 0, internal: 0 },
];

function imuConfig(): Uint8Array {
  const op = createBlankVerisenseOperationalConfig();
  setEnable(op, 'ACCEL_2_EN', true);
  setEnable(op, 'GYRO_EN', true);
  write(op, 'LSM6DSV_ODR_XL', 3);
  write(op, 'LSM6DSV_ODR_G', 3);
  return op;
}

describe('LSM6DSV operating-mode fields (DEV-1638)', () => {
  it('puts the accel mode in byte 18 bits 7..6 and the gyro mode in byte 20 bit 2', () => {
    const op = createBlankVerisenseOperationalConfig();
    write(op, 'LSM6DSV_ODR_XL', 1);
    write(op, 'LSM6DSV_FS_XL', 2);
    write(op, 'LSM6DSV_OP_MODE_XL', VERISENSE_LSM6DSV_OP_MODE_XL.LOW_POWER_3);
    write(op, 'LIS2MDL_ODR', 3);
    write(op, 'LSM6DSV_OP_MODE_G', VERISENSE_LSM6DSV_OP_MODE_G.LOW_POWER);
    expect(op[OP_IDX.LSM6DSV_CFG_0]).toBe(0b11_10_0001);
    expect(op[OP_IDX.LSM6DSV_CFG_2]).toBe(0b0000_0111);
    // The neighbouring fields read back unchanged.
    expect(read(op, 'LSM6DSV_ODR_XL')).toBe(1);
    expect(read(op, 'LSM6DSV_FS_XL')).toBe(2);
    expect(read(op, 'LIS2MDL_ODR')).toBe(3);
  });

  it('reads high-performance from a config written before the fields existed', () => {
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.LSM6DSV_CFG_0] = 0x23; // 15 Hz, +-8 g
    op[OP_IDX.LSM6DSV_CFG_2] = 0x02; // 60 Hz mag
    expect(read(op, 'LSM6DSV_OP_MODE_XL')).toBe(0);
    expect(read(op, 'LSM6DSV_OP_MODE_G')).toBe(0);
  });

  it('offers no 1.875 Hz for the gyro, and labels the accel rates by mode', () => {
    const gyroCodes = field('LSM6DSV_ODR_G').options!.map(([v]) => v);
    expect(gyroCodes).not.toContain(1);
    expect(gyroCodes).toContain(2);
    const accel = new Map(field('LSM6DSV_ODR_XL').options!);
    expect(accel.get(1)).toMatch(/low-power only/);
    expect(accel.get(2)).toMatch(/high-performance only/);
    expect(accel.get(3)).toBe('15 Hz');
  });

  it('shows both modes in the Accel / Gyro / Mag group', () => {
    const group = VERISENSE_OPERATIONAL_FIELD_GROUPS.find((g) => g.id === 'lsm6dsv')!;
    expect(group.keys).toContain('LSM6DSV_OP_MODE_XL');
    expect(group.keys).toContain('LSM6DSV_OP_MODE_G');
  });

  it('names 2.02.000 as the first release that honours the fields', () => {
    expect(VERISENSE_LSM6DSV_OP_MODES_MIN_FW).toEqual(FIXED);
  });

  it('decodes the rate and range the config holds, whatever the modes are', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1); // 1.875 Hz, low-power
    write(op, 'LSM6DSV_OP_MODE_XL', VERISENSE_LSM6DSV_OP_MODE_XL.LOW_POWER_3);
    write(op, 'LSM6DSV_ODR_G', 2); // 7.5 Hz, low-power
    write(op, 'LSM6DSV_OP_MODE_G', VERISENSE_LSM6DSV_OP_MODE_G.LOW_POWER);
    setEnable(op, 'MAG_EN', true);
    write(op, 'LIS2MDL_ODR', 1);
    const sensor = new SensorLSM6DSV();
    sensor.applyOperationalConfig(op);
    expect([sensor.accelHz, sensor.gyroHz, sensor.magHz]).toEqual([1.875, 7.5, 30]);
  });
});

describe('rate each mode runs (datasheet Tables 51 and 54)', () => {
  it('accel, high-performance and each low-power mode', () => {
    for (let odr = 0; odr < 16; odr++) {
      expect(verisenseLsm6dsvAccelOdrForOpMode(odr, 0)).toBe(ACCEL_HIGH_PERFORMANCE[odr]);
      for (const mode of [1, 2, 3]) {
        expect(verisenseLsm6dsvAccelOdrForOpMode(odr, mode)).toBe(ACCEL_LOW_POWER[odr]);
      }
    }
  });

  it('gyro, high-performance and low-power', () => {
    for (let odr = 0; odr < 16; odr++) {
      expect(verisenseLsm6dsvGyroOdrForOpMode(odr, 0)).toBe(GYRO_HIGH_PERFORMANCE[odr]);
      expect(verisenseLsm6dsvGyroOdrForOpMode(odr, 1)).toBe(GYRO_LOW_POWER[odr]);
    }
  });
});

describe('checkVerisenseLsm6dsvConfig', () => {
  const fixedCtx = { hardware: SR68_10, firmware: FIXED };
  const oldCtx = { hardware: SR68_10, firmware: OLD };

  it('says nothing about a config every firmware runs as written', () => {
    expect(checkVerisenseLsm6dsvConfig(imuConfig(), oldCtx)).toEqual([]);
    expect(checkVerisenseLsm6dsvConfig(imuConfig(), fixedCtx)).toEqual([]);
  });

  it('accepts 1.875 Hz in low-power on firmware that has the fields', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1);
    write(op, 'LSM6DSV_OP_MODE_XL', 1);
    expect(checkVerisenseLsm6dsvConfig(op, fixedCtx)).toEqual([]);
  });

  it('says what the firmware will run instead', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1); // 1.875 Hz in high-performance
    write(op, 'LSM6DSV_ODR_G', 9); // 960 Hz in low-power
    write(op, 'LSM6DSV_OP_MODE_G', 1);
    const issues = checkVerisenseLsm6dsvConfig(op, fixedCtx);
    expect(issues.map((i) => i.code)).toEqual([
      'lsm6dsv-accel-rate-not-in-mode',
      'lsm6dsv-gyro-rate-not-in-mode',
    ]);
    expect(issues[0].message).toMatch(/7\.5 Hz/);
    expect(issues[1].message).toMatch(/240 Hz/);
  });

  it('says the gyro has no 1.875 Hz', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_G', 1);
    const issues = checkVerisenseLsm6dsvConfig(op, fixedCtx);
    expect(issues.map((i) => i.code)).toEqual(['lsm6dsv-gyro-rate-not-in-mode']);
    expect(issues[0].message).toMatch(/no 1\.875 Hz/);
  });

  it('warns that older firmware ignores the mode and leaves code 1 undefined', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1);
    write(op, 'LSM6DSV_OP_MODE_XL', 2);
    expect(checkVerisenseLsm6dsvConfig(op, oldCtx).map((i) => i.code)).toEqual([
      'lsm6dsv-op-mode-not-supported',
      'lsm6dsv-rate-undefined-on-firmware',
    ]);
    // Unknown firmware is treated as older.
    for (const firmware of [null, undefined]) {
      expect(
        checkVerisenseLsm6dsvConfig(op, { hardware: SR68_10, firmware }).map((i) => i.code),
      ).toEqual(['lsm6dsv-op-mode-not-supported', 'lsm6dsv-rate-undefined-on-firmware']);
    }
  });

  it('takes the fields as honoured from 2.02.000, on every board with an LSM6DSV', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1);
    write(op, 'LSM6DSV_OP_MODE_XL', 2);
    for (const [revHwMajor, revHwMinor] of [
      [61, 5],
      [61, 6],
      [68, 9],
      [68, 10],
    ]) {
      const hardware = { revHwMajor, revHwMinor, revHwInternal: 0 };
      for (const firmware of [FIXED, ...LATER]) {
        expect(
          checkVerisenseLsm6dsvConfig(op, { hardware, firmware }),
          `SR${revHwMajor}-${revHwMinor} ${JSON.stringify(firmware)}`,
        ).toEqual([]);
      }
    }
  });

  it('takes another first version from the host, and null as none', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_OP_MODE_XL', 2);
    expect(checkVerisenseLsm6dsvConfig(op, { ...oldCtx, fixedFrom: OLD })).toEqual([]);
    expect(
      checkVerisenseLsm6dsvConfig(op, { ...fixedCtx, fixedFrom: null }).map((i) => i.code),
    ).toEqual(['lsm6dsv-op-mode-not-supported']);
  });

  it('ignores a sensor that is off', () => {
    const op = imuConfig();
    setEnable(op, 'GYRO_EN', false);
    write(op, 'LSM6DSV_ODR_G', 1);
    write(op, 'LSM6DSV_OP_MODE_G', 1);
    expect(checkVerisenseLsm6dsvConfig(op, oldCtx)).toEqual([]);
    expect(checkVerisenseLsm6dsvConfig(op, fixedCtx)).toEqual([]);
  });

  it('says nothing for a first-generation board, which has no LSM6DSV', () => {
    const op = imuConfig();
    write(op, 'LSM6DSV_ODR_XL', 1);
    expect(
      checkVerisenseLsm6dsvConfig(op, {
        hardware: { revHwMajor: 61, revHwMinor: 4, revHwInternal: 0 },
        firmware: OLD,
      }),
    ).toEqual([]);
  });
});
