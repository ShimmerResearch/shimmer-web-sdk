/**
 * DEV-1637: the Shimmer3's MPU9x50 rate divider (ConfigSetupByte1) is derived,
 * as the Java driver derives it, and read-only in the schema.
 *
 * The vectors are shimmer-host-core's: what the Java driver wrote at 36 rates
 * for the recorded Shimmer3 configurations (tests/data/java_config_sampling_rate.txt,
 * from tools/java-reference/ConfigWriteReference.java), byte 7 being
 * ConfigSetupByte1. Each row is [the rate the driver set, the divider it
 * wrote for it, ConfigSetupByte1 with the gyro on]; with the gyro off every
 * row wrote 255.
 */
import { describe, it, expect } from 'vitest';
import {
  deriveMpu9x50GyroAccelRate,
  deriveMpu9x50RateOnEnableChange,
  MPU9X50_RATE_LOW_POWER,
  SHIMMER3_INFOMEM_FIELD_SCHEMA,
} from '../../src/devices/infomem/index.js';

const JAVA: ReadonlyArray<readonly [number, number, number]> = [
  [1, 32768, 255],
  [1.5, 21845, 255],
  [3, 10923, 255],
  [7.5, 4369, 255],
  [10, 3277, 255],
  [12.5, 2621, 255],
  [13.11, 2499, 255],
  [15, 2185, 255],
  [20, 1638, 255],
  [25.01, 1310, 255],
  [25.6, 1280, 255],
  [30.01, 1092, 255],
  [50.03, 655, 158],
  [51.2, 640, 155],
  [60.01, 546, 132],
  [75.16, 436, 105],
  [100.21, 327, 78],
  [102.4, 320, 77],
  [120.03, 273, 65],
  [128, 256, 61],
  [201.03, 163, 38],
  [204.8, 160, 38],
  [240.94, 136, 32],
  [256, 128, 30],
  [404.54, 81, 18],
  [481.88, 68, 15],
  [504.12, 65, 14],
  [512, 64, 14],
  [799.22, 41, 9],
  [963.76, 34, 7],
  [1024, 32, 6],
  [1638.4, 20, 3],
  [1927.53, 17, 3],
  [2048, 16, 2],
];

describe('the MPU9x50 rate divider, as the Java driver derives it (DEV-1637)', () => {
  it('writes what the Java driver wrote with the gyro on', () => {
    for (const [hz, divider, expected] of JAVA) {
      expect(deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: hz }), `${hz} Hz`).toBe(
        expected,
      );
      // and from the rate the divider gives, which is what a host holds
      expect(
        deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: 32768 / divider }),
        `divider ${divider}`,
      ).toBe(expected);
    }
  });

  it('writes 255 with the gyro and the MPU accel off, or in low-power mode', () => {
    for (const [hz] of JAVA) {
      expect(deriveMpu9x50GyroAccelRate({ enabled: false, samplingRateHz: hz })).toBe(255);
      expect(
        deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: hz, lowPower: true }),
      ).toBe(255);
    }
    expect(MPU9X50_RATE_LOW_POWER).toBe(255);
  });

  it('clamps the rate to 4-8000 Hz, as the Java driver does', () => {
    expect(deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: 9000 })).toBe(0);
    expect(deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: 8000 })).toBe(0);
    expect(deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: 4000 })).toBe(1);
    expect(deriveMpu9x50GyroAccelRate({ enabled: true, samplingRateHz: 0.5 })).toBe(255);
  });

  it('turning the gyro on or off sets low-power mode, unless the MPU accel is on', () => {
    // setDefaultMpu9150GyroSensorConfig: only with the MPU9x50's accel off
    expect(deriveMpu9x50RateOnEnableChange({ gyroEnabled: true, samplingRateHz: 51.2 })).toBe(155);
    expect(
      deriveMpu9x50RateOnEnableChange({ gyroEnabled: true, samplingRateHz: 51.2, lowPower: true }),
    ).toBe(155);
    expect(deriveMpu9x50RateOnEnableChange({ gyroEnabled: false, samplingRateHz: 51.2 })).toBe(255);
    // The accel keeps the chip running; the mode stays as it was
    expect(
      deriveMpu9x50RateOnEnableChange({
        gyroEnabled: false,
        accelEnabled: true,
        samplingRateHz: 51.2,
      }),
    ).toBe(155);
    expect(
      deriveMpu9x50RateOnEnableChange({
        gyroEnabled: true,
        accelEnabled: true,
        samplingRateHz: 51.2,
        lowPower: true,
      }),
    ).toBe(255);
  });

  it('is read-only in the schema, with a reason', () => {
    const field = SHIMMER3_INFOMEM_FIELD_SCHEMA.find((f) => f.key === 'imuRate.mpu9x50')!;
    expect(field.readOnly).toBe(true);
    expect(field.readOnlyReason).toMatch(/sampling rate/);
  });
});
