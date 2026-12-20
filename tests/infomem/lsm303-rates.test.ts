import { describe, expect, it } from 'vitest';
import {
  INFOMEM_SIZE,
  checkWrAccelRateCoversPacketRate,
  deriveLis2dw12AccelRate,
  deriveLis2dw12ConfigOnLowPowerChange,
  deriveLsm303AccelConfigOnEnableChange,
  deriveLsm303AccelConfigOnLowPowerChange,
  deriveLsm303AccelConfigOnRateChange,
  deriveLsm303AccelRate,
  deriveLsm303MagConfig,
  deriveLsm303MagRate,
  infoMemFieldsFor,
  readWrAccelLowPower,
  resolveInfoMemLayout,
  type Lsm303Part,
} from '../../src/devices/infomem/index.js';
import {
  SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS,
} from '../../src/devices/shimmer3/sensorOptions.js';
import { SensorBitmapShimmer3 } from '../../src/devices/shimmer3r/SensorBitmap.js';
import { CTX } from './fixtures.js';

/*
 * DEV-1799 items 2-4: the Shimmer3's LSM303 rates re-derived as the Java
 * driver re-derives them, its low-power rate lists, and turning low power off
 * turning high resolution (Shimmer3) or high performance (LIS2DW12) on.
 *
 * The references below are the Java methods transliterated branch for branch
 * (Shimmer-Java-Android-API `SensorLSM303DLHC.getAccelRateFromFreq` /
 * `getMagRateFromFreq`, `SensorLSM303AH.getAccelRateFromFreq` /
 * `getMagRateFromFreqForSensor`), kept apart from the ladders in the source so
 * a slip in one shows against the other.
 */

function javaDlhcAccel(isEnabled: boolean, freq: number, isLowPowerMode: boolean): number {
  let accelRate = 0;
  if (isEnabled) {
    if (freq <= 1) accelRate = 1;
    else if (freq <= 10 || isLowPowerMode) accelRate = 2;
    else if (freq <= 25) accelRate = 3;
    else if (freq <= 50) accelRate = 4;
    else if (freq <= 100) accelRate = 5;
    else if (freq <= 200) accelRate = 6;
    else if (freq <= 400) accelRate = 7;
    else accelRate = 9;
  }
  return accelRate;
}

function javaDlhcMag(isEnabled: boolean, freq: number, isLowPowerMode: boolean): number {
  let magRate = 0;
  if (isEnabled) {
    if (freq <= 0.75) magRate = 0;
    else if (freq <= 1) magRate = 1;
    else if (freq <= 3) magRate = 2;
    else if (freq <= 7.5) magRate = 3;
    else if (freq <= 15 || isLowPowerMode) magRate = 4;
    else if (freq <= 30) magRate = 5;
    else if (freq <= 75) magRate = 6;
    else magRate = 7;
  }
  return magRate;
}

function javaAhAccel(isEnabled: boolean, freq: number, isLowPowerMode: boolean): number {
  let accelRate = 0;
  if (isEnabled) {
    if (isLowPowerMode) {
      if (freq < 1.0) accelRate = 8;
      else if (freq < 12.5) accelRate = 9;
      else if (freq < 25) accelRate = 10;
      else if (freq < 50) accelRate = 11;
      else if (freq < 100) accelRate = 12;
      else if (freq < 200) accelRate = 13;
      else if (freq < 400) accelRate = 14;
      else accelRate = 15;
    } else {
      if (freq < 12.5) accelRate = 1;
      else if (freq < 25) accelRate = 2;
      else if (freq < 50) accelRate = 3;
      else if (freq < 100) accelRate = 4;
      else if (freq < 200) accelRate = 5;
      else if (freq < 400) accelRate = 6;
      else if (freq < 800) accelRate = 7;
      else if (freq < 1600) accelRate = 8;
      else if (freq < 3200) accelRate = 9;
      else accelRate = 10;
    }
  }
  return accelRate;
}

function javaAhMag(isEnabled: boolean, freq: number, isLowPowerMode: boolean): number {
  let magRate = 0;
  if (isEnabled) {
    if (freq < 10.0) magRate = 0;
    else if (freq < 20.0 || isLowPowerMode) magRate = 1;
    else if (freq < 50.0) magRate = 2;
    else magRate = 3;
  }
  return magRate;
}

const JAVA: Record<Lsm303Part, { accel: typeof javaDlhcAccel; mag: typeof javaDlhcMag }> = {
  lsm303dlhc: { accel: javaDlhcAccel, mag: javaDlhcMag },
  lsm303ah: { accel: javaAhAccel, mag: javaAhMag },
};
const PARTS: Lsm303Part[] = ['lsm303dlhc', 'lsm303ah'];

describe('LSM303 rates from the packet rate (DEV-1799)', () => {
  it('give what Java gives for every divider a Shimmer can be set to', () => {
    for (const part of PARTS) {
      for (let divider = 1; divider <= 0xffff; divider++) {
        const hz = 32768 / divider;
        for (const lowPower of [false, true]) {
          for (const enabled of [false, true]) {
            const o = { part, enabled, samplingRateHz: hz, lowPower };
            if (deriveLsm303AccelRate(o) !== JAVA[part].accel(enabled, hz, lowPower)) {
              expect.fail(`${part} accel, divider ${divider}, enabled ${enabled}, LP ${lowPower}`);
            }
            if (deriveLsm303MagRate(o) !== JAVA[part].mag(enabled, hz, lowPower)) {
              expect.fail(`${part} mag, divider ${divider}, enabled ${enabled}, LP ${lowPower}`);
            }
          }
        }
      }
    }
  });

  it('power down for a rate that is not a rate', () => {
    for (const part of PARTS) {
      for (const hz of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(deriveLsm303AccelRate({ part, enabled: true, samplingRateHz: hz })).toBe(0);
        expect(deriveLsm303MagRate({ part, enabled: true, samplingRateHz: hz })).toBe(0);
      }
    }
  });

  it('give codes the part offers for its mode', () => {
    const offered = (table: readonly (readonly [number, string])[]) => table.map(([v]) => v);
    for (let divider = 1; divider <= 0xffff; divider += 37) {
      const hz = 32768 / divider;
      const dlhc = (lowPower: boolean) =>
        deriveLsm303AccelRate({ part: 'lsm303dlhc', enabled: true, samplingRateHz: hz, lowPower });
      const ah = (lowPower: boolean) =>
        deriveLsm303AccelRate({ part: 'lsm303ah', enabled: true, samplingRateHz: hz, lowPower });
      expect(offered(SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS)).toContain(dlhc(false));
      expect(offered(SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS)).toContain(dlhc(true));
      expect(offered(SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS)).toContain(ah(false));
      expect(offered(SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS)).toContain(ah(true));
    }
  });
});

describe('LSM303 wide-range accel settings (DEV-1799)', () => {
  it('a packet-rate change takes low power off, high resolution on, and re-derives (setSensorSamplingRate)', () => {
    for (const part of PARTS) {
      for (const hz of [10.24, 51.2, 204.8, 1024]) {
        expect(
          deriveLsm303AccelConfigOnRateChange({ part, enabled: true, samplingRateHz: hz }),
        ).toEqual({
          rate: JAVA[part].accel(true, hz, false),
          range: null,
          lowPower: false,
          highResolution: true,
        });
      }
      expect(
        deriveLsm303AccelConfigOnRateChange({ part, enabled: false, samplingRateHz: 51.2 }).rate,
      ).toBe(0);
    }
  });

  it('turning low power off turns high resolution on, and on turns it off (setLowPowerAccelWR)', () => {
    for (const part of PARTS) {
      const off = deriveLsm303AccelConfigOnLowPowerChange({
        part,
        enabled: true,
        samplingRateHz: 204.8,
        lowPower: false,
      });
      expect(off).toMatchObject({ lowPower: false, highResolution: true, range: null });
      expect(off.rate).toBe(JAVA[part].accel(true, 204.8, false));

      const on = deriveLsm303AccelConfigOnLowPowerChange({
        part,
        enabled: true,
        samplingRateHz: 204.8,
        lowPower: true,
      });
      expect(on).toMatchObject({ lowPower: true, highResolution: false, range: null });
      expect(on.rate).toBe(JAVA[part].accel(true, 204.8, true));
    }
    // The two parts' low-power codes differ: the LSM303DLHC caps at 10 Hz
    // (code 2), the LSM303AH has codes of its own.
    expect(
      deriveLsm303AccelConfigOnLowPowerChange({
        part: 'lsm303dlhc',
        enabled: true,
        samplingRateHz: 204.8,
        lowPower: true,
      }).rate,
    ).toBe(2);
    expect(
      deriveLsm303AccelConfigOnLowPowerChange({
        part: 'lsm303ah',
        enabled: true,
        samplingRateHz: 204.8,
        lowPower: true,
      }).rate,
    ).toBe(14);
  });

  it('turned off: range 0, low power on, power-down (setDefaultLsm303AccelSensorConfig)', () => {
    for (const part of PARTS) {
      expect(
        deriveLsm303AccelConfigOnEnableChange({ part, enabled: false, samplingRateHz: 51.2 }),
      ).toEqual({ rate: 0, range: 0, lowPower: true, highResolution: false });
      expect(
        deriveLsm303AccelConfigOnEnableChange({ part, enabled: true, samplingRateHz: 51.2 }),
      ).toEqual({
        rate: JAVA[part].accel(true, 51.2, false),
        range: null,
        lowPower: false,
        highResolution: true,
      });
    }
  });
});

describe('LSM303 mag settings (DEV-1799)', () => {
  it('re-derives out of low power on a packet-rate change, keeping the range', () => {
    for (const part of PARTS) {
      for (const hz of [1, 12.8, 51.2, 256]) {
        expect(deriveLsm303MagConfig({ part, enabled: true, samplingRateHz: hz })).toEqual({
          rate: JAVA[part].mag(true, hz, false),
          range: null,
        });
      }
    }
  });

  it('turned off: rate 0, and an LSM303DLHC back to range 1 (setDefaultLsm303MagSensorConfig)', () => {
    expect(
      deriveLsm303MagConfig({
        part: 'lsm303dlhc',
        enabled: false,
        samplingRateHz: 51.2,
        turnedOff: true,
      }),
    ).toEqual({ rate: 0, range: 1 });
    // The LSM303AH has one range.
    expect(
      deriveLsm303MagConfig({
        part: 'lsm303ah',
        enabled: false,
        samplingRateHz: 51.2,
        turnedOff: true,
      }),
    ).toEqual({ rate: 0, range: null });
    // Off without being turned off just now (a packet-rate change): range kept.
    expect(
      deriveLsm303MagConfig({ part: 'lsm303dlhc', enabled: false, samplingRateHz: 51.2 }),
    ).toEqual({ rate: 0, range: null });
  });
});

describe('LIS2DW12 low-power setting (DEV-1799)', () => {
  it('turning low power off turns high performance on and re-derives', () => {
    for (const hz of [1, 12.8, 51.2, 256, 1024]) {
      expect(
        deriveLis2dw12ConfigOnLowPowerChange({
          enabled: true,
          samplingRateHz: hz,
          lowPower: false,
        }),
      ).toEqual({
        rate: deriveLis2dw12AccelRate({ enabled: true, samplingRateHz: hz, lowPower: false }),
        range: null,
        lowPower: false,
        highPerformance: true,
      });
      expect(
        deriveLis2dw12ConfigOnLowPowerChange({ enabled: true, samplingRateHz: hz, lowPower: true }),
      ).toEqual({
        rate: deriveLis2dw12AccelRate({ enabled: true, samplingRateHz: hz, lowPower: true }),
        range: null,
        lowPower: true,
        highPerformance: false,
      });
    }
  });

  it('in low power, derives a rate that covers every packet rate up to 200 Hz', () => {
    for (let divider = 164; divider <= 0xffff; divider += 13) {
      const hz = 32768 / divider;
      const code = deriveLis2dw12AccelRate({ enabled: true, samplingRateHz: hz, lowPower: true });
      const c = checkWrAccelRateCoversPacketRate({
        samplingRateDivider: divider,
        wrAccelRateCode: code,
        highPerformance: false,
        enabledSensors: SensorBitmapShimmer3.SENSOR_D_ACCEL,
      });
      expect(c.packetRateHz).not.toBeNull();
      if (c.short) expect.fail(`divider ${divider} (${hz} Hz): code ${code} ${c.problem}`);
    }
  });
});

describe('WR accel rate options by low-power mode (DEV-1799)', () => {
  const S3 = resolveInfoMemLayout(CTX.modernShimmer3);
  const S3R = resolveInfoMemLayout(CTX.shimmer3R);
  const optionsOf = (
    generation: Parameters<typeof infoMemFieldsFor>[0],
    key: string,
    wrAccelLowPower?: boolean,
  ) =>
    infoMemFieldsFor(generation, undefined, { wrAccelLowPower }).find((f) => f.key === key)
      ?.options;

  it('offers the LSM303AH its low-power codes {0, 8-15} in low power, {0-10} otherwise', () => {
    expect(optionsOf('shimmer3-new-imu', 'wrAccelRate.lsm303ah')).toBe(
      SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
    );
    expect(optionsOf('shimmer3-new-imu', 'wrAccelRate.lsm303ah', true)).toBe(
      SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS,
    );
    expect(SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS.map(([v]) => v)).toEqual([
      0, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS.map(([v]) => v)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it('switches the LSM303DLHC and LIS2DW12 lists too, as Java checkConfigOptionValues does', () => {
    expect(optionsOf('shimmer3-old-imu', 'wrAccelRate.lsm303dlhc')).toBe(
      SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
    );
    expect(optionsOf('shimmer3-old-imu', 'wrAccelRate.lsm303dlhc', true)).toBe(
      SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS,
    );
    expect(optionsOf('shimmer3r', 'wrAccelRate.lis2dw12')).toBe(
      SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
    );
    expect(optionsOf('shimmer3r', 'wrAccelRate.lis2dw12', true)).toBe(
      SHIMMER3_LIS2DW12_ACCEL_RATE_LPM_OPTIONS,
    );
  });

  it('leaves every other field as it was', () => {
    for (const g of ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'] as const) {
      const a = infoMemFieldsFor(g).filter((f) => !f.key.startsWith('wrAccelRate'));
      const b = infoMemFieldsFor(g, undefined, { wrAccelLowPower: true }).filter(
        (f) => !f.key.startsWith('wrAccelRate'),
      );
      expect(b).toEqual(a);
    }
  });

  it('reads the mode from an image: Shimmer3 bit 1 set, Shimmer3R bit 0 clear', () => {
    const image = new Uint8Array(INFOMEM_SIZE);
    image[S3.idxConfigSetupByte0] = 0x00;
    expect(readWrAccelLowPower(image, S3)).toBe(false);
    image[S3.idxConfigSetupByte0] = 0x02;
    expect(readWrAccelLowPower(image, S3)).toBe(true);
    image[S3R.idxConfigSetupByte0] = 0x01;
    expect(readWrAccelLowPower(image, S3R)).toBe(false);
    image[S3R.idxConfigSetupByte0] = 0x02;
    expect(readWrAccelLowPower(image, S3R)).toBe(true);
  });
});
