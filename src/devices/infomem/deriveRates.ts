/**
 * Derive a sensor's output rate from the configured packet rate, the way the
 * Java driver does.
 *
 * In Consensys a user never writes an ODR: they set the trial rate or toggle a
 * sensor, and `ShimmerDevice.setShimmerAndSensorsSamplingRate` /
 * `setSensorEnabledState` fan that out to each sensor
 * (`ShimmerDevice.java:3399`, `:2357`). A host that edits the InfoMem fields
 * independently has to do the same fan-out, or it produces pairs the driver
 * never would — a 51.2 Hz packet rate against a 1.875 Hz IMU being the one that
 * cost bench time.
 *
 * Ported from `SensorLSM6DSV.getGyroRateFromFreq` (`SensorLSM6DSV.java:676`)
 * and `setDefaultLSM6DSVGyroSensorConfig`, against the checkouts in
 * `eclipse-java-workspace_2024`, and from `SensorLIS2DW12` for the wide-range
 * accelerometer (below), against `Shimmer-Java-Android-API` master.
 */

/** ODR codes with a meaning beyond "this many Hz". */
export const LSM6DSV_ODR = Object.freeze({
  /** Sensor off. What the driver writes when neither channel is enabled. */
  POWER_DOWN: 0,
  /**
   * 1.875 Hz — and *also* how the driver represents "low-power gyro". There is
   * no separate bit: `checkLowPowerGyro` (`SensorLSM6DSV.java:752`) reads the
   * flag back **from** the rate. So this value is self-perpetuating — a
   * re-derivation from an existing 1 keeps 1, because it reads as a low-power
   * request. Only enabling the sensor clears it, which is why
   * {@link deriveLsm6dsvAccelGyroRate} takes `lowPower` explicitly rather than
   * inferring it from the current value.
   */
  LOW_POWER: 1,
} as const);

/**
 * The ladder from `getGyroRateFromFreq`, as `[maxFreqHz, code]` pairs in the
 * order Java tests them. Code 3 (12 Hz) is absent because the Java ladder skips
 * it — 2 goes straight to 4.
 */
const LSM6DSV_LADDER: readonly (readonly [number, number])[] = Object.freeze([
  [7.5, 2],
  [30, 4],
  [60, 5],
  [120, 6],
  [240, 7],
  [480, 8],
  [960, 9],
  [1920, 10],
  [3840, 11],
  [7680, 12],
]);

/**
 * The LSM6DSV accel+gyro ODR code for a packet rate — "as close to the Shimmer
 * sampling rate as possible, sensor rate >= shimmer rate", which is the
 * invariant the driver states in comment after comment and the firmware's own
 * defaults follow (`shimmer_config.c:183`, *"next highest to 51.2Hz"*).
 *
 * @param opts.enabled whether EITHER the low-noise accelerometer or the
 *   gyroscope is enabled — the two share this one rate field, and Java tests
 *   them with `||` (`SensorLSM6DSV.java:664-667`)
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower request the low-power rate regardless of the packet
 *   rate, as Java's disabled-sensor default does. Pass it explicitly; do not
 *   infer it from the stored value, or a device already at 1.875 Hz stays there
 * @returns the ODR code to store in `ConfigSetupByte1`
 */
export function deriveLsm6dsvAccelGyroRate(opts: {
  enabled: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  if (!opts.enabled) return LSM6DSV_ODR.POWER_DOWN;
  if (opts.lowPower) return LSM6DSV_ODR.LOW_POWER;
  const hz = opts.samplingRateHz;
  if (!Number.isFinite(hz) || hz <= 0) return LSM6DSV_ODR.POWER_DOWN;
  for (const [maxHz, code] of LSM6DSV_LADDER) {
    if (hz <= maxHz) return code;
  }
  // Above the top of the ladder Java falls through with the last assignment;
  // the fastest ODR is the only sane answer either way.
  return LSM6DSV_LADDER[LSM6DSV_LADDER.length - 1][1];
}

/**
 * The rate to store when the gyro or the low-noise accelerometer has just been
 * turned on or off. The two share this one rate, so pass whether **either** is
 * on once the change is applied.
 *
 * - **Either on:** the rate for the packet rate, out of low-power mode, as
 *   `setDefaultLSM6DSVGyroSensorConfig(true)` leaves it. That includes the gyro
 *   turned off while the low-noise accelerometer stays on: Java would put the
 *   LSM6DSV in its low-power mode there (code 1, 1.875 Hz), which repeats each
 *   reading about 27 times at 51.2 Hz on firmware before LogAndStream
 *   v1.01.014. shimmer-host-core keeps the derived rate too.
 * - **Both off:** power-down (code 0). Java's `setLowPowerGyro(true)` re-derives
 *   with neither channel enabled (`setLSM6DSVGyroAccelRateFromFreq`), which
 *   `getGyroRateFromFreq` answers with 0. Before 0.5.47 this gave 1.
 *
 * @param opts.enabled whether the gyro or the low-noise accelerometer is on
 *   once the change is applied
 * @param opts.samplingRateHz the configured packet rate
 */
export function deriveLsm6dsvRateOnEnableChange(opts: {
  enabled: boolean;
  samplingRateHz: number;
}): number {
  return deriveLsm6dsvAccelGyroRate({
    enabled: opts.enabled,
    samplingRateHz: opts.samplingRateHz,
    lowPower: false,
  });
}

// ---------------------------------------------------------------------------
// LIS2DW12 — Shimmer3R wide-range accelerometer
// ---------------------------------------------------------------------------
//
// Ported from `SensorLIS2DW12.getAccelRateFromFreq` and
// `setDefaultLIS2DW12AccelSensorConfig` (Shimmer-Java-Android-API
// `ShimmerDriver/.../sensors/lis2dw12/SensorLIS2DW12.java`, master).
//
// Unlike the LSM6DSV, the LIS2DW12's low-power state is NOT read back from its
// rate. It is two bits of ConfigSetupByte0 beside the rate:
//
//   bit 1  `wrAccelLpModeLsb` — Java's `mLowPowerAccelWR`
//   bit 0  `wrAccelHrMode`    — Java's `mHighPerModeAccelWR`
//
// and the firmware hands the part `(wrAccelHrMode << 2) | lpMode` as its power
// mode (`ShimConfig_wrAccelModeGet`, log-and-stream-common
// `Configuration/shimmer_config.c`). `LIS2DW12_HIGH_PERFORMANCE` is 0x04, so
// **bit 0 alone decides high performance against low power**: with it clear
// the part runs in one of its continuous low-power modes whatever bit 1 says,
// and no low-power mode goes faster than 200 Hz. Java never lets the two
// disagree — `setLowPowerAccelWR(enable)` sets bit 1 to `enable` and bit 0 to
// `!enable` — which is why the defaults below always return them as a pair.

/** LIS2DW12 ODR codes with a meaning beyond "this many Hz". */
export const LIS2DW12_ODR = Object.freeze({
  /** Sensor off. What the driver writes for a disabled wide-range accelerometer. */
  POWER_DOWN: 0,
  /**
   * `LIS2DW12_XL_ODR_1Hz6_LP_ONLY`: 1.6 Hz in a low-power mode, 12.5 Hz in high
   * performance. The high-performance ladder gives it for `freq <= 12.5`, where
   * it really is 12.5 Hz, and the low-power ladder for `freq <= 1.6`. Java gave
   * it for every rate in low-power mode; this SDK follows the firmware there
   * (see {@link deriveLis2dw12AccelRate}).
   */
  LOW_POWER: 1,
} as const);

/**
 * The fastest output rate the LIS2DW12 delivers in any low-power mode. ODR
 * codes 7-9 saturate here (`SensorLIS2DW12.ListofLIS2DW12AccelRateLpm`, and the
 * firmware's `ShimConfig_lis2dw12OdrToHz`).
 */
export const LIS2DW12_LOW_POWER_MAX_HZ = 200;

/**
 * The ladder from `getAccelRateFromFreq`'s high-performance branch, as
 * `[maxFreqHz, code]` pairs in the order Java tests them. Code 2 is absent
 * because Java gives code 1 for `freq <= 12.5` — 12.5 Hz in high performance,
 * the only mode this branch is ever paired with.
 */
const LIS2DW12_LADDER: readonly (readonly [number, number])[] = Object.freeze([
  [12.5, 1],
  [25, 3],
  [50, 4],
  [100, 5],
  [200, 6],
  [400, 7],
  [800, 8],
]);

/** The fastest ODR code, 1600 Hz in high performance. */
const LIS2DW12_TOP_CODE = 9;

/**
 * The firmware's ladder for a low-power mode, as `[maxFreqHz, code]` pairs
 * (log-and-stream-common `ShimConfig_lis2dw12OdrForFreq`, from LogAndStream
 * v1.01.014): the slowest code that keeps up with the packet rate. Code 1
 * (1.6 Hz in these modes) up to 1.6 Hz, then 12.5 Hz (code 2) to 100 Hz
 * (code 5); above that code 6, the 200 Hz no low-power mode passes.
 */
const LIS2DW12_LOW_POWER_LADDER: readonly (readonly [number, number])[] = Object.freeze([
  [1.6, 1],
  [12.5, 2],
  [25, 3],
  [50, 4],
  [100, 5],
]);

/** The fastest low-power code that runs faster than the one below it: 200 Hz. */
const LIS2DW12_LOW_POWER_TOP_CODE = 6;

/**
 * The LIS2DW12 ODR code for a packet rate.
 *
 * In high performance this is `getAccelRateFromFreq(isEnabled, freq,
 * isLowPowerMode)`, same inputs, same results. In a low-power mode it is the
 * firmware's ladder rather than Java's code 1 (DEV-1799, as shimmer-host-core
 * has it since DEV-1798): Java answers 1.6 Hz whatever the packet rate, which
 * firmware before LogAndStream v1.01.014 runs as written and later firmware
 * raises to keep up (`ShimConfig_checkAndCorrectConfig`). So low power gives
 * code 1 up to 1.6 Hz, 2 up to 12.5 Hz, 3 up to 25, 4 up to 50, 5 up to 100,
 * else 6 (200 Hz, the most a low-power mode delivers).
 *
 * @param opts.enabled whether the wide-range accelerometer is enabled
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower Java's `mLowPowerAccelWR`, ConfigSetupByte0 bit 1
 * @returns the ODR code to store in ConfigSetupByte0 bits 4-7. A non-finite or
 *   non-positive packet rate gives power-down, as
 *   {@link deriveLsm6dsvAccelGyroRate} does, rather than Java's fall-through
 */
export function deriveLis2dw12AccelRate(opts: {
  enabled: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  if (!opts.enabled) return LIS2DW12_ODR.POWER_DOWN;
  const hz = opts.samplingRateHz;
  if (!Number.isFinite(hz) || hz <= 0) return LIS2DW12_ODR.POWER_DOWN;
  const [ladder, top] = opts.lowPower
    ? [LIS2DW12_LOW_POWER_LADDER, LIS2DW12_LOW_POWER_TOP_CODE]
    : [LIS2DW12_LADDER, LIS2DW12_TOP_CODE];
  for (const [maxHz, code] of ladder) {
    if (hz <= maxHz) return code;
  }
  return top;
}

/** The ConfigSetupByte0 fields a LIS2DW12 enable or disable sets. */
export interface Lis2dw12AccelDefaults {
  /** ODR code, bits 4-7. */
  rate: number;
  /** Range code, bits 2-3; null leaves the stored range alone. */
  range: number | null;
  /** Bit 1, `wrAccelLpModeLsb` (Java `mLowPowerAccelWR`). */
  lowPower: boolean;
  /** Bit 0, `wrAccelHrMode` (Java `mHighPerModeAccelWR`); always `!lowPower`. */
  highPerformance: boolean;
}

/**
 * What to store when the wide-range accelerometer's enabled state has just
 * changed — `setDefaultLIS2DW12AccelSensorConfig(isSensorEnabled)`.
 *
 * - **Enabled:** `setLowPowerAccelWR(false)` — low-power off, high-performance
 *   on, and the rate re-derived from the packet rate. The range is kept.
 * - **Disabled:** `setLIS2DW12AccelRange(0)` then `setLowPowerAccelWR(true)` —
 *   ±2 g, low-power on, high-performance off, and the rate re-derived. Java
 *   sets the enabled state before it applies these defaults
 *   (`ShimmerDevice.setSensorEnabledState`), so that re-derivation sees a
 *   disabled sensor and gives power-down. ConfigSetupByte0 ends up `0x02`.
 *
 * The disabled default is the state that stranded a Shimmer3R: a host that
 * later enables the channel without applying the enabled default leaves bit 0
 * clear, and the part in a low-power mode that cannot pass 200 Hz.
 *
 * @param opts.enabled the state being applied
 * @param opts.samplingRateHz the configured packet rate
 */
export function deriveLis2dw12ConfigOnEnableChange(opts: {
  enabled: boolean;
  samplingRateHz: number;
}): Lis2dw12AccelDefaults {
  if (opts.enabled) {
    return {
      rate: deriveLis2dw12AccelRate({
        enabled: true,
        samplingRateHz: opts.samplingRateHz,
        lowPower: false,
      }),
      range: null,
      lowPower: false,
      highPerformance: true,
    };
  }
  return {
    rate: LIS2DW12_ODR.POWER_DOWN,
    range: 0,
    lowPower: true,
    highPerformance: false,
  };
}

/**
 * What to store when the wide-range accelerometer's low-power setting has just
 * changed — `SensorLIS2DW12.setLowPowerAccelWR(enable)` (DEV-1799): bit 1 to
 * `lowPower`, bit 0 (high performance) to its opposite, and the rate re-derived
 * for the mode by {@link deriveLis2dw12AccelRate}. The range is kept.
 *
 * Writing bit 1 alone leaves bit 0 as it was, and on this part bit 0 is the one
 * the firmware goes by, so turning low power off without this left the part in
 * a low-power mode.
 *
 * @param opts.enabled whether the wide-range accelerometer is on
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower the low-power setting being applied
 */
export function deriveLis2dw12ConfigOnLowPowerChange(opts: {
  enabled: boolean;
  samplingRateHz: number;
  lowPower: boolean;
}): Lis2dw12AccelDefaults {
  return {
    rate: deriveLis2dw12AccelRate(opts),
    range: null,
    lowPower: opts.lowPower,
    highPerformance: !opts.lowPower,
  };
}

// ---------------------------------------------------------------------------
// MPU9x50 — Shimmer3 gyroscope (and its own accelerometer)
// ---------------------------------------------------------------------------
//
// Ported from `SensorMPU9X50.setMPU9150GyroAccelRateFromFreq`,
// `setDefaultMpu9150GyroSensorConfig` and `checkLowPowerGyro`
// (Shimmer-Java-Android-API `ShimmerDriver/.../sensors/mpu9x50/SensorMPU9X50.java`,
// master). ConfigSetupByte1 holds the chip's sample-rate divider, off its 8 kHz
// gyro output (LogAndStream leaves the digital low-pass filter off), and the
// driver never lets a user set it: it re-derives it from the sampling rate
// whenever the rate or the gyro changes, and on every configuration write (its
// correction for the motion-processing channels, which LogAndStream does not
// have). So the schema shows it read-only (DEV-1637), and a host that changes
// the sampling rate or the gyro writes what these give.

/** The divider for "low-power gyro": 255, 31.25 Hz. */
export const MPU9X50_RATE_LOW_POWER = 0xff;

/**
 * The MPU9x50 sample-rate divider for a packet rate, as
 * `setMPU9150GyroAccelRateFromFreq` sets it: `floor(8000 / rate - 1)`, the
 * rate clamped to 4-8000 Hz and the divider to 255; or 255 when neither the
 * gyro nor the MPU9x50's accelerometer is on, or in low-power mode.
 *
 * Like the LSM6DSV, the chip has no low-power bit: the driver reads the mode
 * back from a divider of 255 (`checkLowPowerGyro`). Pass `lowPower`
 * explicitly, as the stored divider says it, or leave it off.
 *
 * @param opts.enabled whether the gyro or the MPU9x50's accelerometer is on
 *   (`checkIfAMpuGyroOrAccelEnabled`)
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower low-power mode, which keeps the divider at 255
 * @returns the divider to store in ConfigSetupByte1
 */
export function deriveMpu9x50GyroAccelRate(opts: {
  enabled: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  if (!opts.enabled || opts.lowPower) return MPU9X50_RATE_LOW_POWER;
  let hz = opts.samplingRateHz;
  // Java's int cast of NaN is 0; its two clamps let NaN through.
  if (Number.isNaN(hz)) return 0;
  if (hz < 4) hz = 4;
  else if (hz > 8000) hz = 8000;
  return Math.min(255, Math.floor(8000 / hz - 1));
}

/**
 * The divider to store when the gyro has just been turned on or off, as
 * `setDefaultMpu9150GyroSensorConfig` and then the rate derivation leave it.
 * With the MPU9x50's accelerometer off, turning the gyro on takes it out of
 * low-power mode and turning it off puts it in; with the accelerometer on, the
 * mode is left as it was.
 *
 * @param opts.gyroEnabled the gyro's state being applied
 * @param opts.accelEnabled whether the MPU9x50's accelerometer is on
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower the current mode, from the stored divider (255)
 */
export function deriveMpu9x50RateOnEnableChange(opts: {
  gyroEnabled: boolean;
  accelEnabled?: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  const accel = opts.accelEnabled ?? false;
  const lowPower = accel ? (opts.lowPower ?? false) : !opts.gyroEnabled;
  return deriveMpu9x50GyroAccelRate({
    enabled: opts.gyroEnabled || accel,
    samplingRateHz: opts.samplingRateHz,
    lowPower,
  });
}

// ---------------------------------------------------------------------------
// LSM303DLHC / LSM303AH — Shimmer3 wide-range accelerometer and magnetometer
// ---------------------------------------------------------------------------
//
// Ported from `SensorLSM303` and its two parts (Shimmer-Java-Android-API
// `ShimmerDriver/.../sensors/lsm303/`, master), DEV-1799:
//
// - `setSensorSamplingRate` (`SensorLSM303.java:158`) takes the accel and the
//   mag out of low-power mode, so the accel into high-resolution mode, and
//   re-derives both rates. Its closing `checkLowPowerMag` reads the mode back
//   from the rate and never changes it.
// - `setLowPowerAccelWR(enable)` (`:565`) sets ConfigSetupByte0 bit 1 to
//   `enable` and bit 0 (high resolution) to `!enable`, and re-derives the rate.
// - `setDefaultLsm303AccelSensorConfig` (`:600`): on, low power off; off, range
//   0 and low power on. `setDefaultLsm303MagSensorConfig` (`:589`): on, low power
//   off; off, range 1 (an LSM303DLHC; the LSM303AH has one range) and low power
//   on. Java sets the enabled state first, so an "off" re-derivation gives 0.
//
// The parts' ladders differ: the LSM303DLHC's tests `freq <= limit` and caps
// low power at 10 Hz (accel) and 15 Hz (mag); the LSM303AH's tests
// `freq < limit`, has its own low-power codes for the accel (8-15) and caps the
// mag at 20 Hz in low power.

/** The Shimmer3's wide-range accel and mag part: the older or the newer IMU. */
export type Lsm303Part = 'lsm303dlhc' | 'lsm303ah';

type Ladder = readonly (readonly [number, number])[];

/** The first code whose limit the rate passes, or `top`. */
function climb(hz: number, ladder: Ladder, top: number, strict: boolean): number {
  for (const [limit, code] of ladder) {
    if (strict ? hz < limit : hz <= limit) return code;
  }
  return top;
}

/** `SensorLSM303DLHC.getAccelRateFromFreq`, high-resolution branch, above 1 Hz. */
const LSM303DLHC_ACCEL_LADDER: Ladder = Object.freeze([
  [10, 2],
  [25, 3],
  [50, 4],
  [100, 5],
  [200, 6],
  [400, 7],
]);

/** `SensorLSM303AH.getAccelRateFromFreq`, low-power branch (`freq < limit`). */
const LSM303AH_ACCEL_LOW_POWER_LADDER: Ladder = Object.freeze([
  [1, 8],
  [12.5, 9],
  [25, 10],
  [50, 11],
  [100, 12],
  [200, 13],
  [400, 14],
]);

/** `SensorLSM303AH.getAccelRateFromFreq`, high-resolution branch (`freq < limit`). */
const LSM303AH_ACCEL_LADDER: Ladder = Object.freeze([
  [12.5, 1],
  [25, 2],
  [50, 3],
  [100, 4],
  [200, 5],
  [400, 6],
  [800, 7],
  [1600, 8],
  [3200, 9],
]);

/** `SensorLSM303DLHC.getMagRateFromFreq`, below its low-power cap. */
const LSM303DLHC_MAG_LADDER: Ladder = Object.freeze([
  [0.75, 0],
  [1, 1],
  [3, 2],
  [7.5, 3],
  [15, 4],
  [30, 5],
  [75, 6],
]);

/** `SensorLSM303AH.getMagRateFromFreqForSensor` (`freq < limit`). */
const LSM303AH_MAG_LADDER: Ladder = Object.freeze([
  [10, 0],
  [20, 1],
  [50, 2],
]);

/**
 * The wide-range accel's ODR code for a packet rate —
 * `getAccelRateFromFreq(isEnabled, freq, isLowPowerMode)` of the part, same
 * inputs, same results.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled whether the wide-range accelerometer is on
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower ConfigSetupByte0 bit 1 (Java's `mLowPowerAccelWR`):
 *   10 Hz on an LSM303DLHC above 1 Hz, codes 8-15 on an LSM303AH
 * @returns the code for ConfigSetupByte0 bits 4-7; power-down while off or for
 *   a non-finite or non-positive packet rate
 */
export function deriveLsm303AccelRate(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  const hz = opts.samplingRateHz;
  if (!opts.enabled || !Number.isFinite(hz) || hz <= 0) return 0;
  if (opts.part === 'lsm303dlhc') {
    if (hz <= 1) return 1;
    if (opts.lowPower) return 2;
    return climb(hz, LSM303DLHC_ACCEL_LADDER, 9, false);
  }
  return opts.lowPower
    ? climb(hz, LSM303AH_ACCEL_LOW_POWER_LADDER, 15, true)
    : climb(hz, LSM303AH_ACCEL_LADDER, 10, true);
}

/**
 * The mag's ODR code for a packet rate — `getMagRateFromFreq(isEnabled, freq,
 * isLowPowerMode)` of the part, same inputs, same results.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled whether the mag is on
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower Java's `mLowPowerMag`: at most 15 Hz on an LSM303DLHC,
 *   20 Hz on an LSM303AH
 * @returns the code for ConfigSetupByte2 bits 2-4; 0 while off or for a
 *   non-finite or non-positive packet rate
 */
export function deriveLsm303MagRate(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
  lowPower?: boolean;
}): number {
  const hz = opts.samplingRateHz;
  if (!opts.enabled || !Number.isFinite(hz) || hz <= 0) return 0;
  if (opts.part === 'lsm303dlhc') {
    if (opts.lowPower && hz > 7.5) return 4;
    return climb(hz, LSM303DLHC_MAG_LADDER, 7, false);
  }
  if (opts.lowPower && hz >= 10) return 1;
  return climb(hz, LSM303AH_MAG_LADDER, 3, true);
}

/** The ConfigSetupByte0 fields an LSM303 wide-range accel rule sets. */
export interface Lsm303AccelSettings {
  /** ODR code, bits 4-7. */
  rate: number;
  /** Range code, bits 2-3; null leaves the stored range alone. */
  range: number | null;
  /** Bit 1, `wrAccelLpm` (Java `mLowPowerAccelWR`). */
  lowPower: boolean;
  /** Bit 0, `wrAccelHrm` (Java `mHighResAccelWR`); always `!lowPower`. */
  highResolution: boolean;
}

/**
 * What to store when the wide-range accelerometer's low-power setting has just
 * changed — `SensorLSM303.setLowPowerAccelWR(enable)`: bit 1 to `lowPower`,
 * high resolution (bit 0) to its opposite, and the rate re-derived for the
 * mode. The range is kept.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled whether the wide-range accelerometer is on
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.lowPower the low-power setting being applied
 */
export function deriveLsm303AccelConfigOnLowPowerChange(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
  lowPower: boolean;
}): Lsm303AccelSettings {
  return {
    rate: deriveLsm303AccelRate(opts),
    range: null,
    lowPower: opts.lowPower,
    highResolution: !opts.lowPower,
  };
}

/**
 * What to store when the wide-range accelerometer has just been turned on or
 * off — `setDefaultLsm303AccelSensorConfig`. On: low power off, high
 * resolution on, the rate derived, the range kept. Off: range 0 (±2 g), low
 * power on, high resolution off, power-down.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled the state being applied
 * @param opts.samplingRateHz the configured packet rate
 */
export function deriveLsm303AccelConfigOnEnableChange(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
}): Lsm303AccelSettings {
  const d = deriveLsm303AccelConfigOnLowPowerChange({ ...opts, lowPower: !opts.enabled });
  return opts.enabled ? d : { ...d, range: 0 };
}

/**
 * What to store for the wide-range accelerometer when the packet rate has just
 * changed — `SensorLSM303.setSensorSamplingRate`: low power off, high
 * resolution on, and the rate derived for the new packet rate (power-down while
 * the accelerometer is off). The range is kept.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled whether the wide-range accelerometer is on
 * @param opts.samplingRateHz the new packet rate
 */
export function deriveLsm303AccelConfigOnRateChange(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
}): Lsm303AccelSettings {
  return deriveLsm303AccelConfigOnLowPowerChange({ ...opts, lowPower: false });
}

/** The ConfigSetupByte2 fields an LSM303 mag rule sets. */
export interface Lsm303MagSettings {
  /** ODR code, bits 2-4. */
  rate: number;
  /** Range code, bits 5-7; null leaves the stored range alone. */
  range: number | null;
}

/**
 * What to store for the mag when it has just been turned on or off, or when
 * the packet rate has changed.
 *
 * - **On, or a packet-rate change** (`setDefaultLsm303MagSensorConfig(true)`,
 *   `setSensorSamplingRate`): out of low power, the rate derived for the packet
 *   rate (0 while the mag is off). The range is kept.
 * - **Turned off** (`setDefaultLsm303MagSensorConfig(false)`): rate 0 and, on an
 *   LSM303DLHC, range 1 (±1.3 Ga), the lowest it has. The LSM303AH has one
 *   range, so its range is left alone.
 *
 * @param opts.part the Shimmer3's IMU part
 * @param opts.enabled whether the mag is on once the change is applied
 * @param opts.samplingRateHz the configured packet rate
 * @param opts.turnedOff true when this change is the mag being turned off, so
 *   that the range is reset; leave it out for a packet-rate change
 */
export function deriveLsm303MagConfig(opts: {
  part: Lsm303Part;
  enabled: boolean;
  samplingRateHz: number;
  turnedOff?: boolean;
}): Lsm303MagSettings {
  const rate = deriveLsm303MagRate({ ...opts, lowPower: false });
  const range = opts.turnedOff && opts.part === 'lsm303dlhc' ? 1 : null;
  return { rate, range };
}
