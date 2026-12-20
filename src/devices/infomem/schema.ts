/**
 * Declarative field schema for the Shimmer3/Shimmer3R InfoMem, so a generic UI
 * can render the whole configuration surface without hard-coding byte offsets.
 *
 * Shape mirrors `VerisenseOperationalFieldDefinition`
 * (devices/verisense/operationalConfig.ts:14-25) with ONE structural
 * difference: a Verisense field carries a literal `index`, whereas a Shimmer3
 * byte offset is firmware/hardware-conditional, so a field here carries a
 * `layoutKey` that {@link resolveFieldIndex} resolves against a
 * {@link InfoMemLayout} at runtime.
 *
 * SCOPE DECISION — LogAndStream only. This schema deliberately contains ONLY
 * options that LogAndStream firmware honours:
 *
 *  - No MPL / MPU9150-DMP fields (ConfigSetupByte4/5/6 MPL bits, the three MPL
 *    calibration blocks). They are SDLog-0.7.x-only, are never surfaced in host
 *    UI by product decision, and only need to survive round-trip.
 *  - No SDLog-only or BtStream-only settings (e.g. the `bufferSize` byte that
 *    "FW [is] not using" — ShimmerObject.java:5191). The RTC and SD error-LED
 *    bits and the low-battery auto-stop are LogAndStream settings too, from
 *    v0.5.12, v0.7.12 and v0.9.6 on a Shimmer3 and on every Shimmer3R, so they
 *    are fields here, present where the layout defines their bytes
 *    (`idxShowErrorLedsRtc`, `idxShowErrorLedsSd`, `idxLowBatteryAutoStop`;
 *    DEV-1799).
 *  - Sensors0-4 and the derived-channel bitmaps are not fields here: they are
 *    per-channel enable bitmaps driven by the sensor/channel map, not scalar
 *    settings, and belong to a different UI surface.
 */

import type { InfoMemContext } from './types.js';
import { HW_ID, type InfoMemLayout } from './layout.js';
import {
  BUTTON_LOG_MODE,
  BUTTON_MODE_OPTIONS,
  LOG_TRIGGER_OPTIONS,
} from '../events/buttonLogMode.js';
import { AUDIO_MODE_BYTE, AUDIO_MODE_OPTIONS } from '../audio/mode.js';
import {
  SHIMMER3_ADXL371_ACCEL_RATE_OPTIONS,
  SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_BMP390_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BT_BAUD_RATE_OPTIONS,
  SHIMMER3_GSR_RANGE_RESISTANCE_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RANGE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RATE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RATE_OPTIONS,
  SHIMMER3_LSM6DSV_ACCEL_GYRO_RATE_OPTIONS,
  SHIMMER3_LSM6DSV_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM6DSV_GYRO_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_ACCEL_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_GYRO_RANGE_OPTIONS,
  type Shimmer3SensorOption,
} from '../shimmer3/sensorOptions.js';
import { shimmer3ImuGenerationOfBoard } from '../shimmer3/imu.js';
import { clearExgVref4V } from '../exg/registers.js';
import type { PressureSensorKind } from '../pressure/types.js';

/**
 * Which Shimmer3-family part set a device has. Selects which fields are
 * meaningful and which option labels apply.
 *
 * HARDWARE-VERIFY: the old-IMU / new-IMU split for hardware id 3 is derived
 * from the expansion-board revision (`Configuration.Shimmer3.NEW_IMU_EXP_REV`,
 * Configuration.java:1300-1309) and can only be confirmed against physical
 * boards of each revision.
 */
export type Shimmer3Generation = 'shimmer3-old-imu' | 'shimmer3-new-imu' | 'shimmer3r';

/**
 * How a field's value is encoded in the InfoMem bytes.
 *
 * `bytes10` and `bytes21` are opaque, fixed-length byte runs handed back and
 * taken verbatim: the 10-byte ADS1292R ExG register banks and the 21-byte
 * kinematic calibration blocks respectively. Neither has a scalar reading a
 * generic editor could offer, so the kind exists to say "this field is that
 * many bytes wide" — a `u8` there would put a 0-255 spinner on the first byte
 * and leave the rest of the run unreachable. The one bit not taken verbatim
 * is an ExG bank's CONFIG2 bit 4 (VREF_4V), which a write always clears, as
 * `generateInfoMem` does: the reference is 2.42 V (DEV-1692).
 */
export type InfoMemFieldKind =
  'bit' | 'u8' | 'u16le' | 'u16be' | 'u32be' | 'ascii12' | 'bytes10' | 'bytes21' | 'mac6[]';

/**
 * `[value, label]`, same tuple shape as the Java `Listof…ConfigValues` pairs.
 *
 * An alias of {@link Shimmer3SensorOption} rather than a second declaration of
 * the same tuple, so a field's `options` can BE a shared table from
 * `devices/shimmer3/sensorOptions.ts` — the same array object, not a copy of it.
 */
export type InfoMemFieldOption = Shimmer3SensorOption;

export interface InfoMemFieldDefinition {
  /** Stable identifier, unique across the schema. */
  readonly key: string;
  /** Short UI label. */
  readonly label: string;
  /** One-line description including the byte/bit citation. */
  readonly desc: string;
  readonly kind: InfoMemFieldKind;
  /**
   * Name of the {@link InfoMemLayout} index property holding this field's byte
   * offset — resolved by {@link resolveFieldIndex}, never a literal index.
   */
  readonly layoutKey: keyof InfoMemLayout;
  /** Bit position within the byte (`bit` kind only). */
  readonly shift?: number;
  /** Bit width within the byte (`bit` kind only). */
  readonly width?: number;
  /**
   * `bit` kind only: bits that, when any is set, make the firmware ignore the
   * whole byte and act as though it were 0 - bit 7 of configuration byte 232,
   * which older firmware and erased memory leave set. A read of such a byte
   * gives 0, and a write starts from 0, so setting one field of a 0xFF byte
   * does not leave the other bits saying 7.
   */
  readonly zeroWhenAnySet?: number;
  /**
   * COMPOSITE fields only: the layout key of the byte holding the field's high
   * bit(s). `layoutKey`/`shift`/`width` describe the LOW part, this pair the
   * high part, and the value is `(msb << width) | lsb` — exactly the Java
   * combination in SensorLSM6DSV.java:1017 and SensorBMP390.java:490.
   *
   * Both composite fields are Shimmer3R-only (`appliesTo: ['shimmer3r']`),
   * because on Shimmer3 the MSB byte (ConfigSetupByte4) holds MPL settings.
   */
  readonly msbLayoutKey?: keyof InfoMemLayout;
  /** COMPOSITE fields only: bit position of the high bit within its byte. */
  readonly msbShift?: number;
  /** COMPOSITE fields only: bit width of the high part (default 1). */
  readonly msbWidth?: number;
  readonly min?: number;
  readonly max?: number;
  readonly options?: readonly InfoMemFieldOption[];
  /** Key into {@link SHIMMER3_INFOMEM_FIELD_GROUPS}. */
  readonly group: string;
  /**
   * Render the field, but do not let it be edited.
   *
   * The value still round-trips: it is parsed, displayed and written back to
   * the device unchanged. This is for settings a host should show but must not
   * offer to change - a deprecated option whose meaning is no longer honoured,
   * or one belonging to a licensed feature (see {@link InfoMemFieldGroup}).
   */
  readonly readOnly?: boolean;
  /** Why the field is read-only, shown to the user in place of an editor. */
  readonly readOnlyReason?: string;
  readonly appliesTo: readonly Shimmer3Generation[];
  /** Dotted path into {@link InfoMemDeviceConfig}, e.g. `imu.gyroRange`. */
  readonly configKey: string;
}

export interface InfoMemFieldSubgroup {
  readonly id: string;
  readonly title: string;
}

export interface InfoMemFieldGroup {
  readonly id: string;
  readonly title: string;
  readonly openByDefault?: boolean;
  readonly subgroups?: readonly InfoMemFieldSubgroup[];
  /**
   * Show the group and let it be expanded, but do not let any of its fields be
   * edited. Applies to every field in the group, so individual fields need no
   * flag of their own.
   *
   * Values still round-trip untouched, so a device configured elsewhere keeps
   * its settings. Reading matters even when writing must not be offered:
   * without it a host cannot show what a device is actually set to.
   */
  readonly readOnly?: boolean;
  /** Why the group is read-only, shown once at the top of the group. */
  readonly readOnlyReason?: string;
}

// ---------------------------------------------------------------------------
// Option tables
// ---------------------------------------------------------------------------
// Every Java-derived option table lives in devices/shimmer3/sensorOptions.ts,
// which ports the driver's `Listof…` / `Listof…ConfigValues` pairs verbatim with
// a file:line citation on each. The fields below reference those arrays
// DIRECTLY — same object, no local copy — because a second transcription is a
// second chance to get a register encoding wrong, and this file used to have
// three such mistakes (an LSM303AH range built from label indexes instead of the
// chip's {0,2,3,1} FS bits, an LSM303DLHC rate list hand-merged out of the
// high-resolution and low-power lists, and the Shimmer2 GSR bands on a Shimmer3
// field). `tests/infomem/schema.test.ts` asserts the reference identity so the
// duplication cannot come back.
//
// `ON_OFF` below is the one local table: it renders a 1-bit flag and has no
// Java `Listof…` counterpart to cite.

const ALL: readonly Shimmer3Generation[] = ['shimmer3-old-imu', 'shimmer3-new-imu', 'shimmer3r'];
const SHIMMER3_ONLY: readonly Shimmer3Generation[] = ['shimmer3-old-imu', 'shimmer3-new-imu'];
const S3R_ONLY: readonly Shimmer3Generation[] = ['shimmer3r'];
const OLD_IMU_ONLY: readonly Shimmer3Generation[] = ['shimmer3-old-imu'];
const NEW_IMU_ONLY: readonly Shimmer3Generation[] = ['shimmer3-new-imu'];
/** The generations whose wide-range accelerometer is NOT an LSM303AH. */
const LSM303DLHC_AND_LIS2DW12: readonly Shimmer3Generation[] = ['shimmer3-old-imu', 'shimmer3r'];

const ON_OFF: readonly InfoMemFieldOption[] = [
  [0, 'Disabled'],
  [1, 'Enabled'],
];

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

export const SHIMMER3_INFOMEM_FIELD_GROUPS: readonly InfoMemFieldGroup[] = Object.freeze([
  { id: 'sampling', title: 'Sampling', openByDefault: true },
  { id: 'sensors', title: 'Sensor Enables', openByDefault: true },
  { id: 'lnAccel', title: 'Low-Noise Accelerometer' },
  { id: 'wrAccel', title: 'Wide-Range Accelerometer' },
  { id: 'gyro', title: 'Gyroscope' },
  { id: 'mag', title: 'Magnetometer' },
  { id: 'altAccel', title: 'Alt Accelerometer (high-g)' },
  { id: 'altMag', title: 'Alt Magnetometer' },
  { id: 'pressure', title: 'Pressure / Temperature' },
  { id: 'gsr', title: 'GSR' },
  { id: 'exg', title: 'ExG (ADS1292R)' },
  { id: 'bluetooth', title: 'Bluetooth' },
  {
    id: 'sdLogging',
    title: 'SD Logging',
    /* Start-up holds how a log starts: the button and byte 232's other
       triggers. Duration holds how long it runs. Byte 232's TTL input is in
       Sensor Enables, with what gets recorded. */
    subgroups: [
      { id: 'sdLogging.startup', title: 'Start-up' },
      { id: 'sdLogging.duration', title: 'Duration' },
      { id: 'sdLogging.errorLeds', title: 'Error LEDs' },
    ],
  },
  { id: 'trial', title: 'Trial / Experiment' },
  {
    id: 'sync',
    title: 'Multi-Shimmer Sync',
    // Readable but not editable: multi-Shimmer sync is a licensed feature of
    // Consensys, and offering the underlying InfoMem bytes here would be a way
    // around that licence. The group stays expandable because seeing how a
    // device is configured is legitimate and often necessary for support.
    readOnly: true,
    readOnlyReason:
      'Multi-Shimmer Sync is configured with Consensys. These values are shown ' +
      'as the device has them and are written back unchanged.',
  },
  { id: 'calibration', title: 'Calibration' },
] as const);

// ---------------------------------------------------------------------------
// Field schema
// ---------------------------------------------------------------------------

export const SHIMMER3_INFOMEM_FIELD_SCHEMA: readonly InfoMemFieldDefinition[] = Object.freeze([
  // ---- Sampling
  {
    key: 'samplingRate',
    label: 'Sampling Rate',
    desc: 'Sampling-rate divider, LSB-first u16 at bytes 0-1 (32768 / divider = Hz).',
    kind: 'u16le',
    layoutKey: 'idxSamplingRate',
    min: 1,
    max: 0xffff,
    group: 'sampling',
    appliesTo: ALL,
    configKey: 'samplingRateHz',
  },

  // ---- Low-noise accelerometer
  {
    key: 'lnAccelRange',
    label: 'LN Accel Range',
    desc: 'Shimmer3R LSM6DSV low-noise accel range — ConfigSetupByte3 bits 6-7 (FW lnAccelRange, SensorLSM6DSV.java:979).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 6,
    width: 2,
    options: SHIMMER3_LSM6DSV_ACCEL_RANGE_OPTIONS,
    group: 'lnAccel',
    appliesTo: S3R_ONLY,
    configKey: 'imu.altAccelRange',
  },

  // ---- Wide-range accelerometer
  {
    key: 'wrAccelRange',
    label: 'WR Accel Range',
    desc: 'LSM303DLHC / LIS2DW12 range — ConfigSetupByte0 bits 2-3 (bitShiftLSM303DLHCAccelRange=2, mask 0x03). One table for both chips because their Java lists are identical (SensorLSM303DLHC.java:325, SensorLIS2DW12.java:236).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 2,
    width: 2,
    options: SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS,
    group: 'wrAccel',
    appliesTo: LSM303DLHC_AND_LIS2DW12,
    configKey: 'imu.wrAccelRange',
  },
  {
    key: 'wrAccelRange.lsm303ah',
    label: 'WR Accel Range',
    desc: 'LSM303AH (new-IMU Shimmer3) range — the same ConfigSetupByte0 bits 2-3, but the config values are {0,2,3,1}, not {0,1,2,3} (SensorLSM303AH.java:174).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 2,
    width: 2,
    options: SHIMMER3_LSM303AH_ACCEL_RANGE_OPTIONS,
    group: 'wrAccel',
    appliesTo: NEW_IMU_ONLY,
    configKey: 'imu.wrAccelRange',
  },
  {
    key: 'wrAccelRate.lsm303dlhc',
    label: 'WR Accel Rate',
    desc: 'LSM303DLHC rate — ConfigSetupByte0 bits 4-7 (bitShiftLSM303DLHCAccelSamplingRate=4, mask 0x0F). High-resolution list: it skips code 8 (low-power-only 1620Hz), so 1344Hz is code 9. In low-power mode infoMemFieldsFor offers the low-power list instead (wrAccelLowPower), as the Java driver switches them (SensorLSM303.checkConfigOptionValues).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 4,
    width: 4,
    options: SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
    group: 'wrAccel',
    appliesTo: OLD_IMU_ONLY,
    configKey: 'imu.wrAccelRate',
  },
  {
    key: 'wrAccelRate.lsm303ah',
    label: 'WR Accel Rate',
    desc: 'LSM303AH (new-IMU Shimmer3) rate — ConfigSetupByte0 bits 4-7. High-resolution codes are 0-10 and low-power codes 0 and 8-15: infoMemFieldsFor offers the list for the mode (wrAccelLowPower), as the Java driver switches them (SensorLSM303.checkConfigOptionValues).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 4,
    width: 4,
    options: SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
    group: 'wrAccel',
    appliesTo: NEW_IMU_ONLY,
    configKey: 'imu.wrAccelRate',
  },
  {
    key: 'wrAccelRate.lis2dw12',
    label: 'WR Accel Rate',
    desc: 'LIS2DW12 (Shimmer3R) rate — ConfigSetupByte0 bits 4-7 (SensorLIS2DW12.java:428). The labels are the high-performance rates unless infoMemFieldsFor is told the part is in a low-power mode (wrAccelLowPower), where code 1 is 1.6 Hz and codes 7-9 deliver only 200 Hz, as the Java driver switches them (SensorLIS2DW12.checkConfigOptionValues).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 4,
    width: 4,
    options: SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
    group: 'wrAccel',
    appliesTo: S3R_ONLY,
    configKey: 'imu.wrAccelRate',
  },
  {
    key: 'wrAccelLpm',
    label: 'WR Accel Low-Power Mode',
    desc: 'ConfigSetupByte0 bit 1 (bitShiftLSM303DLHCAccelLPM=1, FW wrAccelLpModeLsb). On a Shimmer3R (LIS2DW12) it only picks WHICH low-power mode the part uses while High-Performance Mode is off; with that off the part is in a low-power mode whatever this says. Consensys always sets it to the opposite of High-Performance Mode (SensorLIS2DW12.setLowPowerAccelWR).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 1,
    width: 1,
    options: ON_OFF,
    group: 'wrAccel',
    appliesTo: ALL,
    configKey: 'imu.wrAccelLpm',
  },
  {
    key: 'wrAccelHrm',
    label: 'WR Accel High-Resolution Mode',
    desc: 'LSM303 (Shimmer3) high-resolution mode — ConfigSetupByte0 bit 0 (bitShiftLSM303DLHCAccelHRM=0, FW wrAccelHrMode).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 0,
    width: 1,
    options: ON_OFF,
    group: 'wrAccel',
    appliesTo: SHIMMER3_ONLY,
    configKey: 'imu.wrAccelHrm',
  },
  {
    // The same bit as `wrAccelHrm`, under the name it has on this chip. Labelled
    // "High-Resolution" here it read as a resolution setting, and turning it off
    // put a Shimmer3R's LIS2DW12 into low-power mode at 256 Hz (DEV-1563).
    key: 'wrAccelHrm.lis2dw12',
    label: 'WR Accel High-Performance Mode',
    desc: 'LIS2DW12 (Shimmer3R) high-performance mode — ConfigSetupByte0 bit 0 (FW wrAccelHrMode; Java mHighPerModeAccelWR). The firmware gives the part (this bit << 2) | low-power mode, so this bit alone decides high performance against low power. On: every rate up to 1600 Hz. Off: a low-power mode, which cannot deliver more than 200 Hz, so a sampling rate above that leaves packets with no new wide-range reading. Consensys turns it on whenever the sensor is enabled (SensorLIS2DW12.setDefaultLIS2DW12AccelSensorConfig).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte0',
    shift: 0,
    width: 1,
    options: ON_OFF,
    group: 'wrAccel',
    appliesTo: S3R_ONLY,
    configKey: 'imu.wrAccelHrm',
  },

  // ---- Gyroscope
  {
    key: 'gyroRange.mpu9x50',
    label: 'Gyro Range',
    desc: 'MPU9x50 range — ConfigSetupByte2 bits 0-1 (bitShiftMPU9150GyroRange=0, mask 0x03).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 0,
    width: 2,
    options: SHIMMER3_MPU9X50_GYRO_RANGE_OPTIONS,
    group: 'gyro',
    appliesTo: SHIMMER3_ONLY,
    configKey: 'imu.gyroRange',
  },
  {
    key: 'gyroRange.lsm6dsv',
    label: 'Gyro Range',
    desc: 'LSM6DSV range, COMPOSITE: ConfigSetupByte2 bits 0-1 plus the MSB at ConfigSetupByte4 bit 2 (SensorLSM6DSV.java:980/1017).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 0,
    width: 2,
    msbLayoutKey: 'idxConfigSetupByte4',
    msbShift: 2,
    msbWidth: 1,
    options: SHIMMER3_LSM6DSV_GYRO_RANGE_OPTIONS,
    group: 'gyro',
    appliesTo: S3R_ONLY,
    configKey: 'imu.gyroRange',
  },
  {
    key: 'imuRate.mpu9x50',
    label: 'Gyro/Accel Rate (divider)',
    desc: 'Raw MPU9x50 sample-rate divider — the whole of ConfigSetupByte1 (mask 0xFF). Rate = 8000 / (1 + divider) Hz. Read-only (DEV-1637): the Java driver derives it from the sampling rate and the gyro (SensorMPU9X50.setMPU9150GyroAccelRateFromFreq) and never lets it be set; a host writes deriveMpu9x50GyroAccelRate / deriveMpu9x50RateOnEnableChange.',
    kind: 'u8',
    layoutKey: 'idxConfigSetupByte1',
    min: 0,
    max: 255,
    readOnly: true,
    readOnlyReason:
      'Set from the sampling rate and the gyro, as Consensys sets it: 8000 / rate - 1, or 255 (low power) with the gyro off.',
    group: 'gyro',
    appliesTo: SHIMMER3_ONLY,
    configKey: 'imu.imuRate',
  },
  {
    key: 'imuRate.lsm6dsv',
    label: 'Gyro/Accel Rate',
    desc: 'LSM6DSV ODR enum — the whole of ConfigSetupByte1 (SensorLSM6DSV.java:977). Java lists 14 config values for 13 labels, so value 13 is writable but unnamed and is not offered.',
    kind: 'u8',
    layoutKey: 'idxConfigSetupByte1',
    options: SHIMMER3_LSM6DSV_ACCEL_GYRO_RATE_OPTIONS,
    group: 'gyro',
    appliesTo: S3R_ONLY,
    configKey: 'imu.imuRate',
  },

  // ---- Magnetometer
  {
    key: 'magRange.lsm303dlhc',
    label: 'Mag Range',
    desc: 'LSM303DLHC range — ConfigSetupByte2 bits 5-7 (bitShiftLSM303DLHCMagRange=5, mask 0x07).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 5,
    width: 3,
    options: SHIMMER3_LSM303DLHC_MAG_RANGE_OPTIONS,
    group: 'mag',
    appliesTo: OLD_IMU_ONLY,
    configKey: 'imu.magRange',
  },
  {
    key: 'magRate.lsm303dlhc',
    label: 'Mag Rate',
    desc: 'LSM303DLHC rate — ConfigSetupByte2 bits 2-4 (bitShiftLSM303DLHCMagSamplingRate=2, mask 0x07).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 2,
    width: 3,
    options: SHIMMER3_LSM303DLHC_MAG_RATE_OPTIONS,
    group: 'mag',
    appliesTo: OLD_IMU_ONLY,
    configKey: 'imu.magRate',
  },
  {
    key: 'magRate.lis2mdl',
    label: 'Mag Rate',
    desc: 'LSM303AH / LIS2MDL rate — ConfigSetupByte2 bits 2-4 (SensorLIS2MDL.java:580). One table for both chips: SensorLSM303AH.java:202-203 and SensorLIS2MDL.java:147-148 are identical. NOT composite: the declared LIS2MDL rate MSB is commented out in Java and absent from the firmware struct.',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 2,
    width: 3,
    options: SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS,
    group: 'mag',
    appliesTo: ['shimmer3-new-imu', 'shimmer3r'],
    configKey: 'imu.magRate',
  },

  // ---- Alt accelerometer (high-g)
  {
    key: 'altAccelRange.mpu9x50',
    label: 'Alt Accel Range',
    desc: 'MPU9x50 accel range — ConfigSetupByte3 bits 6-7 (bitShiftMPU9150AccelRange=6, mask 0x03).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 6,
    width: 2,
    options: SHIMMER3_MPU9X50_ACCEL_RANGE_OPTIONS,
    group: 'altAccel',
    appliesTo: SHIMMER3_ONLY,
    configKey: 'imu.altAccelRange',
  },
  {
    key: 'altAccelRate.adxl371',
    label: 'Alt Accel Rate',
    desc: 'ADXL371 rate — ConfigSetupByte4 bits 6-7 (bitShiftADXL371AltAccelSamplingRate=6, SensorADXL371.java:356; FW altAccelRate).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte4',
    shift: 6,
    width: 2,
    options: SHIMMER3_ADXL371_ACCEL_RATE_OPTIONS,
    group: 'altAccel',
    appliesTo: S3R_ONLY,
    configKey: 'imu.altAccelRate',
  },

  // ---- Alt magnetometer
  {
    key: 'altMagRange.lis3mdl',
    label: 'Alt Mag Range',
    desc: 'LIS3MDL range — ConfigSetupByte2 bits 5-7, the same bits Shimmer3 uses for its mag range (SensorLIS3MDL.java:806; FW altMagRange).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte2',
    shift: 5,
    width: 3,
    options: SHIMMER3_LIS3MDL_ALT_MAG_RANGE_OPTIONS,
    group: 'altMag',
    appliesTo: S3R_ONLY,
    configKey: 'imu.magRange',
  },
  {
    key: 'altMagRate.lis3mdl',
    label: 'Alt Mag Rate',
    desc: 'LIS3MDL rate — ConfigSetupByte5 bits 0-5, mask 0x3F (SensorLIS3MDL.java:809; FW altMagRate). The Java declaration comment says "Config Byte4" and is wrong.',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte5',
    shift: 0,
    width: 6,
    options: SHIMMER3_LIS3MDL_ALT_MAG_RATE_OPTIONS,
    group: 'altMag',
    appliesTo: S3R_ONLY,
    configKey: 'imu.altMagRate',
  },

  // ---- Pressure
  {
    key: 'pressureOversampling.bmpX80',
    label: 'Pressure Resolution',
    desc: 'BMP180/BMP280 oversampling — ConfigSetupByte3 bits 4-5 (bitShiftBMPX80PressureResolution=4, mask 0x03). Lists the BMP180 labels here; infoMemFieldsFor gives the part fitted its own (DEV-1637): a new-IMU Shimmer3 carries a BMP280, whose top step Java spells "Ultra High" rather than "Very High" (SensorBMP280.java:112).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 4,
    width: 2,
    options: SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS,
    group: 'pressure',
    appliesTo: SHIMMER3_ONLY,
    configKey: 'imu.pressureOversampling',
  },
  {
    key: 'pressureOversampling.bmp390_581',
    label: 'Pressure Oversampling',
    desc: 'BMP390/BMP581 oversampling, COMPOSITE: ConfigSetupByte3 bits 4-5 plus the MSB at ConfigSetupByte4 bit 0 (SensorBMP390.java:499, SensorBMP581.java:380; FW pressureOversamplingRatioMsb). Lists the BMP581 labels here, the wider of the two; infoMemFieldsFor gives a BMP390 its own six (DEV-1637).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 4,
    width: 2,
    msbLayoutKey: 'idxConfigSetupByte4',
    msbShift: 0,
    msbWidth: 1,
    options: SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS,
    group: 'pressure',
    appliesTo: S3R_ONLY,
    configKey: 'imu.pressureOversampling',
  },

  // ---- GSR / expansion power
  {
    key: 'gsrRange',
    label: 'GSR Range',
    desc: 'ConfigSetupByte3 bits 1-3 (bitShiftGSRRange=1, mask 0x07). Ranges are labelled by resistance, as the Shimmer software does; SHIMMER3_GSR_RANGE_CONDUCTANCE_OPTIONS is the same four ranges in conductance for a study that reports in µS.',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 1,
    width: 3,
    options: SHIMMER3_GSR_RANGE_RESISTANCE_OPTIONS,
    group: 'gsr',
    appliesTo: ALL,
    configKey: 'gsrRange',
  },
  {
    key: 'expPower',
    label: 'Expansion-Board Power',
    desc: 'Internal expansion-board 5V/3V rail enable — ConfigSetupByte3 bit 0 (FW expansionBoardPower).',
    kind: 'bit',
    layoutKey: 'idxConfigSetupByte3',
    shift: 0,
    width: 1,
    options: ON_OFF,
    group: 'gsr',
    appliesTo: ALL,
    configKey: 'expPowerEnabled',
  },

  // ---- ExG
  {
    key: 'exg1',
    label: 'ExG Chip 1 Registers',
    desc: 'Raw 10-byte ADS1292R chip-1 register bank at bytes 10-19.',
    kind: 'bytes10',
    layoutKey: 'idxExg1',
    group: 'exg',
    appliesTo: ALL,
    configKey: 'exg1',
  },
  {
    key: 'exg2',
    label: 'ExG Chip 2 Registers',
    desc: 'Raw 10-byte ADS1292R chip-2 register bank at bytes 20-29.',
    kind: 'bytes10',
    layoutKey: 'idxExg2',
    group: 'exg',
    appliesTo: ALL,
    configKey: 'exg2',
  },

  // ---- Bluetooth
  {
    key: 'btBaudRate',
    label: 'Bluetooth Baud Rate',
    desc: 'RN42/RN4678 UART baud index — byte 30 (maskBaudRate 0xFF).',
    kind: 'u8',
    layoutKey: 'idxBtCommBaudRate',
    options: SHIMMER3_BT_BAUD_RATE_OPTIONS,
    group: 'bluetooth',
    appliesTo: ALL,
    configKey: 'btBaudRate',
  },
  {
    key: 'disableBluetooth',
    label: 'Disable Bluetooth While Logging',
    desc: 'ExperimentConfig0 bit 3 (bitShiftDisableBluetooth=3, FW bluetoothDisable).',
    kind: 'bit',
    layoutKey: 'idxSDExperimentConfig0',
    shift: 3,
    width: 1,
    options: ON_OFF,
    group: 'bluetooth',
    appliesTo: ALL,
    configKey: 'trial.disableBluetooth',
  },

  // ---- SD logging. Not the TCXO (ExperimentConfig1 bit 4): no LogAndStream
  // build supports it and the firmware clears it (`applyTcxoRule`), so it is
  // not offered at all.
  {
    key: 'buttonStart',
    label: 'Start Logging On Button Press',
    desc: 'ExperimentConfig0 bit 5 (bitShiftButtonStart=5, FW userButtonEnable).',
    kind: 'bit',
    layoutKey: 'idxSDExperimentConfig0',
    shift: 5,
    width: 1,
    options: ON_OFF,
    group: 'sdLogging.startup',
    appliesTo: ALL,
    configKey: 'trial.buttonStart',
  },
  {
    key: 'singleTouch',
    label: 'Single-Touch Start',
    desc: 'ExperimentConfig1 bit 7 (bitShiftSingleTouch=7, FW singleTouchStart).',
    kind: 'bit',
    layoutKey: 'idxSDExperimentConfig1',
    shift: 7,
    width: 1,
    options: ON_OFF,
    group: 'sdLogging.startup',
    appliesTo: ALL,
    readOnly: true,
    readOnlyReason: 'Deprecated - no longer acted on by current firmware.',
    configKey: 'trial.singleTouch',
  },
  {
    key: 'estimatedExpLength',
    label: 'Estimated Experiment Length (seconds)',
    desc: 'Big-endian u16 at idxEstimatedExpLengthMsb/Lsb. SECONDS, per the firmware struct field experimentLengthEstimatedInSec* (shimmer_config.h:403-404) — note the sibling field below is in minutes. ShimmerObject.java:5316-5317.',
    kind: 'u16be',
    layoutKey: 'idxEstimatedExpLengthMsb',
    min: 0,
    max: 0xffff,
    group: 'sdLogging.duration',
    appliesTo: ALL,
    configKey: 'sd.estimatedExpLengthSec',
  },
  {
    key: 'maxExpLength',
    label: 'Maximum Experiment Length, auto-stop (minutes)',
    desc: 'Big-endian u16 at idxMaxExpLengthMsb/Lsb. MINUTES, per the firmware struct field experimentLengthMaxInMinutes* (shimmer_config.h:405-406) — the field above is in seconds. ShimmerObject.java:5318-5319.',
    kind: 'u16be',
    layoutKey: 'idxMaxExpLengthMsb',
    min: 0,
    max: 0xffff,
    group: 'sdLogging.duration',
    appliesTo: ALL,
    configKey: 'sd.maxExpLengthMin',
  },
  // DEV-1799: three settings the Java driver offers where the firmware has
  // them, as ConfigByteLayoutShimmer3's masks and configOptionLowPowerAutoStop
  // gate them. Present only where the layout defines the byte.
  {
    key: 'lowBatteryAutoStop',
    label: 'Stop Logging On Low Battery',
    desc: 'ExperimentConfig1 bit 0 (bitShiftLowBattStop=0, maskLowBattStop 0x01): stop logging when the battery is low. LogAndStream v0.9.6 or SDLog v0.17.3, so every Shimmer3R (Configuration.Shimmer3.configOptionLowPowerAutoStop).',
    kind: 'bit',
    layoutKey: 'idxLowBatteryAutoStop',
    shift: 0,
    width: 1,
    options: ON_OFF,
    group: 'sdLogging.duration',
    appliesTo: ALL,
    configKey: 'trial.lowBatteryAutoStop',
  },
  {
    key: 'showErrorLedsRtc',
    label: 'RTC Error LEDs',
    desc: 'ExperimentConfig0 bit 4 (bitShiftShowErrorLedsRwc=4): flash the LEDs when the real-world clock was never set. A Shimmer3R, or a Shimmer3 from LogAndStream v0.5.12 or SDLog v0.11.3 (ConfigByteLayoutShimmer3 maskShowErrorLedsRwc).',
    kind: 'bit',
    layoutKey: 'idxShowErrorLedsRtc',
    shift: 4,
    width: 1,
    options: ON_OFF,
    group: 'sdLogging.errorLeds',
    appliesTo: ALL,
    configKey: 'trial.showErrorLedsRtc',
  },
  {
    key: 'showErrorLedsSd',
    label: 'SD Card Error LEDs',
    desc: 'ExperimentConfig0 bit 0 (bitShiftShowErrorLedsSd=0): flash the LEDs on an SD card error. A Shimmer3R, or a Shimmer3 from LogAndStream v0.7.12 (ConfigByteLayoutShimmer3 maskShowErrorLedsSd).',
    kind: 'bit',
    layoutKey: 'idxShowErrorLedsSd',
    shift: 0,
    width: 1,
    options: ON_OFF,
    group: 'sdLogging.errorLeds',
    appliesTo: ALL,
    configKey: 'trial.showErrorLedsSd',
  },

  // ---- Button, logging and TTL input: configuration byte 232 (DEV-971).
  // Present only where the firmware has the byte, which the layout decides
  // (`idxButtonLogMode`). Bit 7 set - erased memory, or older firmware - makes
  // the whole byte read as 0, "as before". The button mode and the log triggers
  // say how a log starts, so they are in SD Logging's Start-up; the TTL input
  // says what is recorded, so it is in Sensor Enables. A host that shows press
  // recording as an enable too splits the button mode with `splitButtonMode`.
  {
    key: 'buttonMode',
    label: 'Button Mode',
    desc:
      'Byte 232 bits 0-2 (NV_BUTTON_LOG_MODE). 0 leaves the button to Start Logging On ' +
      'Button Press, as before. Modes 4 and 5 record every press and release in the event ' +
      'channel. Not 0, it also sets Start Logging On Button Press to its nearest equivalent.',
    kind: 'bit',
    layoutKey: 'idxButtonLogMode',
    shift: 0,
    width: 3,
    zeroWhenAnySet: BUTTON_LOG_MODE.INVALID,
    options: BUTTON_MODE_OPTIONS,
    group: 'sdLogging.startup',
    appliesTo: ALL,
    configKey: 'buttonLogMode',
  },
  {
    key: 'logTriggers',
    label: 'What Else Starts Logging',
    desc:
      'Byte 232 bits 3-4. Read only when Button Mode is not 0. "Undock" includes unplugging ' +
      'USB-C on a Shimmer3R; "Nothing" turns SD logging off.',
    kind: 'bit',
    layoutKey: 'idxButtonLogMode',
    shift: 3,
    width: 2,
    zeroWhenAnySet: BUTTON_LOG_MODE.INVALID,
    options: LOG_TRIGGER_OPTIONS,
    group: 'sdLogging.startup',
    appliesTo: ALL,
    configKey: 'buttonLogMode',
  },
  {
    key: 'ttlInput',
    label: 'Record TTL Input',
    desc:
      'Byte 232 bit 5, whatever the button mode: edges on P1.5 (Shimmer3) or PE9 ' +
      '(Shimmer3R), at board logic level. Not on SR48-6-0.',
    kind: 'bit',
    layoutKey: 'idxButtonLogMode',
    shift: 5,
    width: 1,
    zeroWhenAnySet: BUTTON_LOG_MODE.INVALID,
    options: ON_OFF,
    group: 'sensors',
    appliesTo: ALL,
    configKey: 'buttonLogMode',
  },

  // ---- Audio recording: configuration byte 233 (DEV-99). Shimmer3R only, and
  // present only where the firmware has the byte, which the layout decides
  // (`idxAudioMode`). Bit 7 set - erased memory, or older firmware - or a
  // reserved gain preset makes the whole byte read as 0, off. In Sensor
  // Enables, with what is recorded, where the microphone is looked for: the
  // audio is never sampled into the stream or the data file, but recorded
  // beside it while logging, as the event markers are. The four modes are
  // every combination of the fingerprint and raw audio, so a host can offer
  // them as two enables (`joinAudioMode`). Bit 4 (DEV-1413) is a third: the
  // sound level, which IS sampled into the stream and the data file, as
  // channel 0x38, whatever the mode.
  {
    key: 'audioMode',
    label: 'Audio Recording',
    desc:
      'Byte 233 bits 0-1 (NV_AUDIO_MODE): what the microphone records while logging to SD, ' +
      'into audio/ beside each data file. Modes 2 and 3 store raw audio, which records ' +
      'speech: confirm with the user first, and tell everyone near the device. A mode the ' +
      'firmware does not build reads back as Off.',
    kind: 'bit',
    layoutKey: 'idxAudioMode',
    shift: 0,
    width: 2,
    zeroWhenAnySet: AUDIO_MODE_BYTE.INVALID | AUDIO_MODE_BYTE.GAIN_MASK,
    options: AUDIO_MODE_OPTIONS,
    group: 'sensors',
    appliesTo: S3R_ONLY,
    configKey: 'audioMode',
  },
  {
    key: 'soundLevel',
    label: 'Sound Level',
    desc:
      'Byte 233 bit 4: the A-weighted sound level over the last 128 ms of microphone audio, ' +
      'as channel 0x38 in the stream and the data file, in 0.01 dB(A). Nominal: from the ' +
      "microphone's datasheet sensitivity, not checked against a calibrated meter. Independent " +
      'of Audio Recording. Firmware without the channel reads back Off.',
    kind: 'bit',
    layoutKey: 'idxAudioMode',
    shift: 4,
    width: 1,
    zeroWhenAnySet: AUDIO_MODE_BYTE.INVALID | AUDIO_MODE_BYTE.GAIN_MASK,
    options: ON_OFF,
    group: 'sensors',
    appliesTo: S3R_ONLY,
    configKey: 'audioMode',
  },

  // ---- Trial / experiment identity
  {
    key: 'deviceName',
    label: 'Shimmer Name',
    desc: '12 ASCII bytes at idxSDShimmerName, 0xFF-padded.',
    kind: 'ascii12',
    layoutKey: 'idxSDShimmerName',
    max: 12,
    group: 'trial',
    appliesTo: ALL,
    configKey: 'deviceName',
  },
  {
    key: 'trialName',
    label: 'Experiment ID',
    desc: '12 ASCII bytes at idxSDEXPIDName, 0xFF-padded.',
    kind: 'ascii12',
    layoutKey: 'idxSDEXPIDName',
    max: 12,
    group: 'trial',
    appliesTo: ALL,
    configKey: 'trialName',
  },
  {
    key: 'configTime',
    label: 'Configuration Time',
    desc: 'Unix seconds, big-endian u32 at idxSDConfigTime0-3 (bitShiftSDConfigTime0=24 … 3=0).',
    kind: 'u32be',
    layoutKey: 'idxSDConfigTime0',
    group: 'trial',
    appliesTo: ALL,
    configKey: 'configTime',
  },
  {
    key: 'trialId',
    label: 'Trial ID',
    desc: 'Single byte at idxSDMyTrialID (FW myTrialID).',
    kind: 'u8',
    layoutKey: 'idxSDMyTrialID',
    min: 0,
    max: 255,
    group: 'trial',
    appliesTo: ALL,
    configKey: 'trial.id',
  },
  {
    key: 'numShimmers',
    label: 'Number Of Shimmers In Trial',
    desc: 'Single byte at idxSDNumOfShimmers (FW numberOfShimmers).',
    kind: 'u8',
    layoutKey: 'idxSDNumOfShimmers',
    min: 0,
    max: 21,
    group: 'trial',
    appliesTo: ALL,
    configKey: 'trial.numShimmers',
  },

  // ---- Multi-Shimmer sync
  {
    key: 'syncWhenLogging',
    label: 'Sync While Logging',
    desc: 'ExperimentConfig0 bit 2 (bitShiftTimeSyncWhenLogging=2, FW syncEnable).',
    kind: 'bit',
    layoutKey: 'idxSDExperimentConfig0',
    shift: 2,
    width: 1,
    options: ON_OFF,
    group: 'sync',
    appliesTo: ALL,
    configKey: 'trial.syncWhenLogging',
  },
  {
    key: 'masterShimmer',
    label: 'Sync Master',
    desc: 'ExperimentConfig0 bit 1 (bitShiftMasterShimmer=1, FW masterEnable).',
    kind: 'bit',
    layoutKey: 'idxSDExperimentConfig0',
    shift: 1,
    width: 1,
    options: ON_OFF,
    group: 'sync',
    appliesTo: ALL,
    configKey: 'trial.masterShimmer',
  },
  {
    key: 'btInterval',
    label: 'Sync Broadcast Interval (s)',
    desc: 'Single byte at idxSDBTInterval (FW btIntervalSecs, ShimmerObject.java:5313).',
    kind: 'u8',
    layoutKey: 'idxSDBTInterval',
    min: 0,
    max: 255,
    group: 'sync',
    appliesTo: ALL,
    configKey: 'sd.btInterval',
  },
  {
    key: 'syncNodes',
    label: 'Sync Node MACs',
    desc: 'Up to 21 six-byte MACs from idxNode0 (256), terminated by the first all-0xFF slot.',
    kind: 'mac6[]',
    layoutKey: 'idxNode0',
    max: 21,
    group: 'sync',
    appliesTo: ALL,
    configKey: 'syncNodes',
  },

  // ---- Calibration blocks
  {
    key: 'calib.lnAccel',
    label: 'LN Accel Calibration',
    desc: '21-byte kinematic block at idxAnalogAccelCalibration (FW NV_LN_ACCEL_CALIBRATION).',
    kind: 'bytes21',
    layoutKey: 'idxAnalogAccelCalibration',
    group: 'calibration',
    appliesTo: ALL,
    configKey: 'calibration.lnAccel',
  },
  {
    key: 'calib.gyro',
    label: 'Gyro Calibration',
    desc: '21-byte kinematic block at idxMPU9150GyroCalibration (FW NV_GYRO_CALIBRATION).',
    kind: 'bytes21',
    layoutKey: 'idxMPU9150GyroCalibration',
    group: 'calibration',
    appliesTo: ALL,
    configKey: 'calibration.gyro',
  },
  {
    key: 'calib.mag',
    label: 'Mag Calibration',
    desc: '21-byte kinematic block at idxLSM303DLHCMagCalibration (FW NV_MAG_CALIBRATION).',
    kind: 'bytes21',
    layoutKey: 'idxLSM303DLHCMagCalibration',
    group: 'calibration',
    appliesTo: ALL,
    configKey: 'calibration.mag',
  },
  {
    key: 'calib.wrAccel',
    label: 'WR Accel Calibration',
    desc: '21-byte kinematic block at idxLSM303DLHCAccelCalibration (FW NV_WR_ACCEL_CALIBRATION).',
    kind: 'bytes21',
    layoutKey: 'idxLSM303DLHCAccelCalibration',
    group: 'calibration',
    appliesTo: ALL,
    configKey: 'calibration.wrAccel',
  },
  {
    key: 'calib.altAccel',
    label: 'Alt Accel Calibration',
    desc: '21-byte kinematic block at idxADXL371AltAccelCalibration (133, FW NV_ALT_ACCEL_CALIBRATION). Shimmer3R only — on Shimmer3 those bytes are the unmodelled MPL accel region.',
    kind: 'bytes21',
    layoutKey: 'idxADXL371AltAccelCalibration',
    group: 'calibration',
    appliesTo: S3R_ONLY,
    configKey: 'calibration.altAccel',
  },
  {
    key: 'calib.altMag',
    label: 'Alt Mag Calibration',
    desc: '21-byte kinematic block at idxLIS3MDLAltMagCalibration (154, FW NV_ALT_MAG_CALIBRATION). Shimmer3R only — on Shimmer3 those bytes are the unmodelled MPL mag region.',
    kind: 'bytes21',
    layoutKey: 'idxLIS3MDLAltMagCalibration',
    group: 'calibration',
    appliesTo: S3R_ONLY,
    configKey: 'calibration.altMag',
  },
] as const);

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

/** Resolve a field's byte offset against a firmware/hardware-resolved layout. */
export function resolveFieldIndex(field: InfoMemFieldDefinition, layout: InfoMemLayout): number {
  const value = layout[field.layoutKey];
  if (typeof value !== 'number') {
    throw new TypeError(`InfoMem layout key '${String(field.layoutKey)}' is not a byte index`);
  }
  return value;
}

const GENERAL_CALIB_LEN = 21;
/** One ADS1292R ExG register bank (`EXG_BANK_LENGTH`) — the `bytes10` width. */
const EXG_BANK_LEN = 10;
const NAME_LEN = 12;
const MAC_LEN = 6;
const MAX_NODES = 21;

function hex2(b: number): string {
  return (b & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

/** Resolve a COMPOSITE field's high-part byte offset, or `undefined`. */
function resolveMsbIndex(field: InfoMemFieldDefinition, layout: InfoMemLayout): number | undefined {
  if (field.msbLayoutKey === undefined) return undefined;
  const value = layout[field.msbLayoutKey];
  return typeof value === 'number' ? value : undefined;
}

/**
 * Read one schema field's raw value straight out of an InfoMem byte array.
 *
 * A COMPOSITE `bit` field (one declaring `msbLayoutKey`) returns the FULL
 * combined value, `(msb << width) | lsb`, matching
 * {@link import('./parse.js').parseInfoMem}.
 */
export function readInfoMemFieldValue(
  bytes: Uint8Array,
  field: InfoMemFieldDefinition,
  layout: InfoMemLayout,
): number | string | Uint8Array | string[] {
  const idx = resolveFieldIndex(field, layout);
  switch (field.kind) {
    case 'bit': {
      const shift = field.shift ?? 0;
      const width = field.width ?? 1;
      const mask = (1 << width) - 1;
      const byte = bytes[idx] ?? 0;
      if (field.zeroWhenAnySet !== undefined && (byte & field.zeroWhenAnySet) !== 0) return 0;
      const lsb = (byte >> shift) & mask;
      const msbIdx = resolveMsbIndex(field, layout);
      if (msbIdx === undefined) return lsb;
      const msbMask = (1 << (field.msbWidth ?? 1)) - 1;
      const msb = ((bytes[msbIdx] ?? 0) >> (field.msbShift ?? 0)) & msbMask;
      return (msb << width) | lsb;
    }
    case 'u8':
      return bytes[idx] ?? 0;
    case 'u16le':
      return ((bytes[idx] ?? 0) & 0xff) | (((bytes[idx + 1] ?? 0) & 0xff) << 8);
    case 'u16be':
      return (((bytes[idx] ?? 0) & 0xff) << 8) | ((bytes[idx + 1] ?? 0) & 0xff);
    case 'u32be': {
      let v = 0;
      for (let i = 0; i < 4; i++) v = v * 256 + ((bytes[idx + i] ?? 0) & 0xff);
      return v;
    }
    case 'ascii12': {
      let s = '';
      for (let i = 0; i < NAME_LEN; i++) {
        const b = bytes[idx + i];
        if (b === undefined || b < 0x20 || b >= 0x7f) break;
        s += String.fromCharCode(b);
      }
      return s;
    }
    case 'bytes10': {
      const out = new Uint8Array(EXG_BANK_LEN);
      out.set(bytes.subarray(idx, idx + EXG_BANK_LEN), 0);
      return out;
    }
    case 'bytes21': {
      const out = new Uint8Array(GENERAL_CALIB_LEN);
      out.set(bytes.subarray(idx, idx + GENERAL_CALIB_LEN), 0);
      return out;
    }
    case 'mac6[]': {
      const nodes: string[] = [];
      for (let n = 0; n < MAX_NODES; n++) {
        const at = idx + n * MAC_LEN;
        let allFf = true;
        let mac = '';
        for (let b = 0; b < MAC_LEN; b++) {
          const v = bytes[at + b] ?? 0xff;
          if (v !== 0xff) allFf = false;
          mac += hex2(v);
        }
        if (allFf) break;
        nodes.push(mac);
      }
      return nodes;
    }
  }
}

/**
 * Write one schema field's raw value into an InfoMem byte array, in place.
 *
 * `bit` fields are read-modify-write, so the other bits of the byte survive. A
 * COMPOSITE field splits the value across its two declared bytes, so both are
 * updated (and both read-modify-write).
 */
export function writeInfoMemFieldValue(
  bytes: Uint8Array,
  field: InfoMemFieldDefinition,
  layout: InfoMemLayout,
  value: number | string | Uint8Array | readonly string[],
): void {
  const idx = resolveFieldIndex(field, layout);
  switch (field.kind) {
    case 'bit': {
      const shift = field.shift ?? 0;
      const width = field.width ?? 1;
      const mask = (1 << width) - 1;
      const raw = Number(value);
      if (field.zeroWhenAnySet !== undefined && (bytes[idx] & field.zeroWhenAnySet) !== 0) {
        bytes[idx] = 0;
      }
      bytes[idx] = ((bytes[idx] & ~(mask << shift)) | ((raw & mask) << shift)) & 0xff;
      const msbIdx = resolveMsbIndex(field, layout);
      if (msbIdx === undefined) return;
      const msbShift = field.msbShift ?? 0;
      const msbMask = (1 << (field.msbWidth ?? 1)) - 1;
      const msb = (raw >> width) & msbMask;
      bytes[msbIdx] = ((bytes[msbIdx] & ~(msbMask << msbShift)) | (msb << msbShift)) & 0xff;
      return;
    }
    case 'u8':
      bytes[idx] = Number(value) & 0xff;
      return;
    case 'u16le': {
      const v = Number(value) & 0xffff;
      bytes[idx] = v & 0xff;
      bytes[idx + 1] = (v >> 8) & 0xff;
      return;
    }
    case 'u16be': {
      const v = Number(value) & 0xffff;
      bytes[idx] = (v >> 8) & 0xff;
      bytes[idx + 1] = v & 0xff;
      return;
    }
    case 'u32be': {
      const v = Number(value);
      for (let i = 0; i < 4; i++) {
        bytes[idx + i] = Math.floor(v / 2 ** (8 * (3 - i))) & 0xff;
      }
      return;
    }
    case 'ascii12': {
      const s = String(value);
      for (let i = 0; i < NAME_LEN; i++) {
        bytes[idx + i] = i < s.length ? s.charCodeAt(i) & 0xff : 0xff;
      }
      return;
    }
    case 'bytes10': {
      // An ExG bank, written with CONFIG2 bit 4 clear (DEV-1692), as generateInfoMem writes it.
      const src = value as Uint8Array;
      const bank = new Uint8Array(EXG_BANK_LEN);
      for (let i = 0; i < EXG_BANK_LEN; i++) bank[i] = (src[i] ?? 0) & 0xff;
      bytes.set(clearExgVref4V(bank), idx);
      return;
    }
    case 'bytes21': {
      const src = value as Uint8Array;
      for (let i = 0; i < GENERAL_CALIB_LEN; i++) bytes[idx + i] = (src[i] ?? 0) & 0xff;
      return;
    }
    case 'mac6[]': {
      const macs = value as readonly string[];
      // The list is terminated by the first all-0xFF slot, which is where
      // readInfoMemFieldValue stops. So a missing, malformed or all-0xFF entry
      // ends the list and every later slot is padded: a MAC written behind a
      // terminator is unreachable on the next read and would leave the image
      // holding bytes that contradict the list it parses as.
      let terminated = false;
      for (let n = 0; n < MAX_NODES; n++) {
        const at = idx + n * MAC_LEN;
        const mac = terminated ? undefined : macs[n];
        const parsed =
          mac !== undefined && /^[0-9a-fA-F]{12}$/.test(mac)
            ? Array.from({ length: MAC_LEN }, (_unused, b) =>
                Number.parseInt(mac.slice(b * 2, b * 2 + 2), 16),
              )
            : null;
        if (parsed === null || parsed.every((b) => b === 0xff)) {
          terminated = true;
          for (let b = 0; b < MAC_LEN; b++) bytes[at + b] = 0xff;
        } else {
          for (let b = 0; b < MAC_LEN; b++) bytes[at + b] = parsed[b];
        }
      }
      return;
    }
  }
}

/**
 * Layout keys a layout may leave undefined, because the byte exists only on
 * firmware the device has said it runs: configuration byte 232, which
 * `InfoMemContext.eventChannel` brings in, and byte 233, which
 * `InfoMemContext.audio` does; and the error-LED and low-battery auto-stop
 * bits of bytes 217 and 218, which the firmware version does (DEV-1799).
 */
const CONDITIONAL_LAYOUT_KEYS: ReadonlySet<keyof InfoMemLayout> = new Set<keyof InfoMemLayout>([
  'idxButtonLogMode',
  'idxAudioMode',
  'idxShowErrorLedsRtc',
  'idxShowErrorLedsSd',
  'idxLowBatteryAutoStop',
]);

/** What {@link infoMemFieldsFor} may be told about the parts fitted. */
export interface InfoMemFieldsForOptions {
  /**
   * The pressure sensor the device carries, which decides the labels of the
   * pressure-resolution field: the 0xA7 sensor id (`PRESSURE_SENSOR_ID`), an
   * SD header's byte 224, or `isBmp581PresentPerSrNumber` on a Shimmer3R.
   * Without it, a Shimmer3 takes its IMU generation's part (the BMP180 on the
   * old IMU, the BMP280 on the new), and a Shimmer3R the BMP581's list, the
   * wider of its two.
   */
  pressureSensor?: PressureSensorKind | null;
  /**
   * Whether the wide-range accelerometer is in a low-power mode, which decides
   * the rates its rate field offers, as the Java driver switches them
   * (`SensorLSM303.checkConfigOptionValues`,
   * `SensorLIS2DW12.checkConfigOptionValues`; DEV-1799): an LSM303AH's
   * low-power codes are 0 and 8-15 and its high-resolution codes 0-10, an
   * LSM303DLHC's low-power list adds code 8 (1620 Hz) and gives code 9 as
   * 5376 Hz, and a LIS2DW12's gives each code its low-power rate.
   * {@link readWrAccelLowPower} reads it from an image. Without it, the
   * high-resolution (high-performance) list.
   */
  wrAccelLowPower?: boolean;
}

/** The wide-range accel's rate options in a low-power mode, by field key. */
const WR_ACCEL_RATE_LOW_POWER_OPTIONS: Readonly<Record<string, readonly Shimmer3SensorOption[]>> =
  Object.freeze({
    'wrAccelRate.lsm303dlhc': SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS,
    'wrAccelRate.lsm303ah': SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS,
    'wrAccelRate.lis2dw12': SHIMMER3_LIS2DW12_ACCEL_RATE_LPM_OPTIONS,
  });

/**
 * Whether an image's wide-range accelerometer is in a low-power mode, for
 * {@link InfoMemFieldsForOptions.wrAccelLowPower}. On a Shimmer3 that is
 * ConfigSetupByte0 bit 1 (`wrAccelLpm`, Java's `mLowPowerAccelWR`). On a
 * Shimmer3R it is bit 0 clear: the firmware gives the LIS2DW12
 * `(bit 0 << 2) | low-power mode`, so with bit 0 clear the part runs a
 * low-power mode whatever bit 1 says.
 */
export function readWrAccelLowPower(image: ArrayLike<number>, layout: InfoMemLayout): boolean {
  const byte = image[layout.idxConfigSetupByte0] ?? 0;
  return layout.isShimmer3R ? (byte & 0x01) === 0 : (byte & 0x02) !== 0;
}

/**
 * The pressure-resolution labels for each part, as the Java driver's sensor
 * classes list them (SensorBMP180/280/390/581) and shimmer-host-core offers
 * them (`settings.rs`, PRESSURE_RESOLUTION_*).
 */
const PRESSURE_RESOLUTION_OPTIONS: Readonly<
  Record<PressureSensorKind, readonly Shimmer3SensorOption[]>
> = Object.freeze({
  bmp180: SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS,
  bmp280: SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS,
  bmp390: SHIMMER3_BMP390_PRESSURE_OVERSAMPLING_OPTIONS,
  bmp581: SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS,
});

/** The pressure part whose labels a generation's field shows. */
function pressurePartFor(
  generation: Shimmer3Generation,
  given: PressureSensorKind | null | undefined,
): PressureSensorKind {
  if (generation === 'shimmer3r') {
    return given === 'bmp390' || given === 'bmp581' ? given : 'bmp581';
  }
  if (given === 'bmp180' || given === 'bmp280') return given;
  return generation === 'shimmer3-new-imu' ? 'bmp280' : 'bmp180';
}

/**
 * The schema fields that apply to a given part generation, in schema order.
 *
 * Pass the device's resolved layout to get exactly the fields it has bytes
 * for, byte 232's three and byte 233's one included when its firmware has
 * them. Without one,
 * fields on a byte only some firmware has are left out, so a caller that reads
 * every field it is given never meets an offset the layout does not define.
 *
 * The pressure-resolution field carries the labels of the part fitted
 * (DEV-1637), as the Java driver and shimmer-host-core offer them: see
 * {@link InfoMemFieldsForOptions.pressureSensor}.
 */
export function infoMemFieldsFor(
  generation: Shimmer3Generation,
  layout?: InfoMemLayout,
  opts: InfoMemFieldsForOptions = {},
): InfoMemFieldDefinition[] {
  const part = pressurePartFor(generation, opts.pressureSensor);
  return SHIMMER3_INFOMEM_FIELD_SCHEMA.filter(
    (f) =>
      f.appliesTo.includes(generation) &&
      (layout
        ? typeof layout[f.layoutKey] === 'number'
        : !CONDITIONAL_LAYOUT_KEYS.has(f.layoutKey)),
  ).map((f) => {
    if (f.configKey === 'imu.pressureOversampling') {
      return { ...f, options: PRESSURE_RESOLUTION_OPTIONS[part] };
    }
    const lowPower = opts.wrAccelLowPower ? WR_ACCEL_RATE_LOW_POWER_OPTIONS[f.key] : undefined;
    return lowPower ? { ...f, options: lowPower } : f;
  });
}

/**
 * Expansion-board revision that marks a Shimmer3 base board as "new IMU"
 * (LSM303AH + ICM20948 instead of LSM303DLHC + MPU9150).
 * `Configuration.Shimmer3.NEW_IMU_EXP_REV` (Configuration.java:1300-1309).
 *
 * HARDWARE-VERIFY: this table is transcribed from the Java driver and has not
 * been checked against physical boards of each revision.
 */
export const NEW_IMU_EXP_REV = Object.freeze({
  /** SR31-6-0 and later base board (HW_ID_SR_CODES.SHIMMER3 = 31). */
  IMU: 6,
  /** SR48-3-0 GSR-unified. */
  GSR_UNIFIED: 3,
  /** SR47-3-0 ExG-unified (SR48-2 was skipped). */
  EXG_UNIFIED: 3,
  /** SR49-3-0 bridge-amp-unified. */
  BRIDGE_AMP: 3,
  PROTO3_DELUXE: 3,
  PROTO3_MINI: 3,
  /** SRx-x-171: any expansion board attached to a new-IMU base board. */
  ANY_EXP_BRD_WITH_SPECIAL_REV: 171,
} as const);

/**
 * Decide which part generation a device is.
 *
 * - hardware id 10 (`HW_ID.SHIMMER_3R`) → `'shimmer3r'`
 * - hardware id 3 → new or old IMU by the Java driver's own list
 *   (`ShimmerObject.isSupportedNewImuSensors`), the one
 *   `shimmer3ImuGenerationOfBoard` and the SD decoder apply: SR31 from
 *   revision 6; SR47, SR48, SR49, SR36 and SR38 from revision 3; or any board
 *   with special revision 171 (any expansion board on a new-IMU base board)
 * - anything else, a board not in that list, a blank id page, or no board
 *   info → `'shimmer3-old-imu'` (the Java driver's answer, and the safe one:
 *   the LSM303DLHC/MPU9150 option tables are the older, narrower ones)
 *
 * Until 0.5.34 any board other than SR31 counted as new from revision 3 (so a
 * blank page, 255, did too), and revision 171 stood in for the special
 * revision (DEV-1637). Pass `specialRev` for the 171 case to be seen.
 */
export function inferShimmer3Generation(
  ctx: InfoMemContext,
  expansionBoard?: { boardId: number; boardRev: number; specialRev?: number } | null,
): Shimmer3Generation {
  if (ctx.hardwareVersion === HW_ID.SHIMMER_3R) return 'shimmer3r';
  if (ctx.hardwareVersion !== HW_ID.SHIMMER_3 || expansionBoard == null) {
    return 'shimmer3-old-imu';
  }
  const board = {
    boardId: expansionBoard.boardId,
    boardRev: expansionBoard.boardRev,
    specialRev: expansionBoard.specialRev ?? 0,
  };
  return shimmer3ImuGenerationOfBoard(ctx.hardwareVersion, board) === 'new'
    ? 'shimmer3-new-imu'
    : 'shimmer3-old-imu';
}
