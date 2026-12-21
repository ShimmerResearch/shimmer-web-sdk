/**
 * The calibration blocks of an InfoMem image follow the ranges in it
 * (DEV-1799).
 *
 * Each inertial sensor's 21-byte calibration block (offset, sensitivity,
 * alignment) holds the calibration **for the range the configuration selects**.
 * The Java driver writes each sensor's calibration in use for its current range
 * (`configBytesGenerate`, after the range setters' `updateCurrent*CalibInUse`),
 * and the firmware copies each block a configuration write carries into its
 * calibration dump **under the sensor's current range**
 * (log-and-stream-common `Calibration/shimmer_calibration.c`,
 * `ShimCalib_configBytesWriteToCalibDump`). So a host that changes a range and
 * leaves the block as it was writes the old range's calibration as the new
 * range's, both into the configuration and into the unit's own dump.
 *
 * {@link applyCalibrationRules} is the image-level rule a host calls before it
 * writes, as it calls `applyTcxoRule`:
 *
 * - **A range change** rewrites that sensor's block with the unit's own
 *   calibration for the new range, from its calibration dump, else the Java
 *   driver's default for the range (`getDefaultCalibration`). Covered: the Shimmer3R's
 *   low-noise accel (LSM6DSV), the wide-range accel (LSM303DLHC, LSM303AH,
 *   LIS2DW12), the gyro (MPU9x50, LSM6DSV), the Shimmer3's LSM303DLHC mag, and
 *   the Shimmer3R's alt mag (LIS3MDL), whose block is at 154, not the mag's 76.
 * - **A Shimmer3R's alt accel (ADXL371) turned on with a blank block** at 133
 *   gets its one range's calibration the same way, the default being
 *   `getDefaultCalibration('shimmer3r', 'altAccel', 0)`. A blank block is all
 *   0xFF or all 0x00, which the firmware and this SDK read as "none stored".
 *
 * The LSM303DLHC mag is one place this goes beyond the Java driver:
 * `SensorLSM303DLHC.setLSM303MagRange` updates the wide-range accel's
 * calibration in use instead of the mag's, so Consensys leaves the mag block as
 * it was. The firmware stores it under the new range all the same.
 *
 * Run on two units over Bluetooth Classic on 21 Dec 2026: a Shimmer3R
 * (LogAndStream v1.01.032) with its low-noise accel, wide-range accel, gyro and
 * alt mag ranges changed and changed back, and a new-IMU Shimmer3 (SR49-3-1,
 * v1.01.016) with its wide-range accel and gyro ranges. Each block the rule
 * wrote was the unit's dump record for the new range; the firmware kept it and
 * stored it under that range. Changing back restored the original block,
 * except the Shimmer3R's alt mag: its range-0 record was blank, so the rule
 * wrote the default, as above. With the alt accel on and its block blank, the
 * rule's block was kept too.
 *
 * HARDWARE-VERIFY: no old-IMU Shimmer3 has had a range changed through this
 * rule, so the LSM303DLHC accel and mag blocks, including the mag case beyond
 * the Java driver above, have run in tests only.
 */

import type { CalibDump } from '../calibration/dump.js';
import {
  getDefaultCalibration,
  type ImuFamily,
  type InertialGroup,
} from '../calibration/defaults.js';
import { generateKinematicCalibBlock } from '../calibration/kinematic.js';
import { calibSensorIdForGroup } from '../calibration/sensorIds.js';
import { SensorBitmapShimmer3 } from '../shimmer3r/SensorBitmap.js';
import { GENERAL_CALIBRATION_LENGTH, type InfoMemLayout } from './layout.js';
import {
  infoMemFieldsFor,
  readInfoMemFieldValue,
  type InfoMemFieldDefinition,
  type Shimmer3Generation,
} from './schema.js';

/** Each range field, the group whose calibration it selects, and the block it lands in. */
const RANGE_BLOCKS: readonly {
  readonly key: string;
  readonly group: InertialGroup;
  readonly block: keyof InfoMemLayout;
}[] = Object.freeze([
  { key: 'lnAccelRange', group: 'lnAccel', block: 'idxAnalogAccelCalibration' },
  { key: 'wrAccelRange', group: 'wrAccel', block: 'idxLSM303DLHCAccelCalibration' },
  { key: 'wrAccelRange.lsm303ah', group: 'wrAccel', block: 'idxLSM303DLHCAccelCalibration' },
  { key: 'gyroRange.mpu9x50', group: 'gyro', block: 'idxMPU9150GyroCalibration' },
  { key: 'gyroRange.lsm6dsv', group: 'gyro', block: 'idxMPU9150GyroCalibration' },
  { key: 'magRange.lsm303dlhc', group: 'mag', block: 'idxLSM303DLHCMagCalibration' },
  { key: 'altMagRange.lis3mdl', group: 'altMag', block: 'idxLIS3MDLAltMagCalibration' },
]);

/** The calibration family of a part generation. */
export function imuFamilyOfGeneration(generation: Shimmer3Generation): ImuFamily {
  if (generation === 'shimmer3r') return 'shimmer3r';
  return generation === 'shimmer3-new-imu' ? 'shimmer3-new' : 'shimmer3-old';
}

/** What {@link applyCalibrationRules} works from, besides the image. */
export interface CalibrationRuleOptions {
  /**
   * The image before the edit: the configuration as read from the unit, or the
   * working image before one edit. A block is rewritten only for a range that
   * differs from it, so a calibration the host set for an unchanged range is
   * kept.
   */
  previous: ArrayLike<number>;
  /**
   * The unit's calibration dump (`parseCalibDump`, `Shimmer3RClient.readCalibDump`),
   * which holds its calibration for every range. Without it, a new range gets
   * the default for that range. A host without the dump that lets the user go
   * from one range to another and back keeps the unit's block by calling the
   * rule once, before the write, with the image as read from the unit: the
   * range then reads as unchanged.
   */
  dump?: CalibDump | null;
}

/** All 0xFF or all 0x00: no calibration stored (`parseKinematicCalibBlock` reads `null`). */
function isBlank(bytes: ArrayLike<number>): boolean {
  let ff = true;
  let zero = true;
  for (let i = 0; i < bytes.length; i++) {
    if ((bytes[i] & 0xff) !== 0xff) ff = false;
    if ((bytes[i] & 0xff) !== 0) zero = false;
  }
  return ff || zero;
}

function slice(image: ArrayLike<number>, at: number): number[] {
  return Array.from({ length: GENERAL_CALIBRATION_LENGTH }, (_unused, i) => image[at + i] & 0xff);
}

/**
 * The 21 bytes of the unit's calibration for a group and range: its dump's
 * record, else the Java driver's default. Null when the family has no such
 * group.
 */
function calibrationBlockFor(
  family: ImuFamily,
  group: InertialGroup,
  range: number,
  dump: CalibDump | null | undefined,
): number[] | null {
  const sensorId = calibSensorIdForGroup(family, group);
  if (dump && sensorId !== undefined) {
    const record = dump.records.find(
      (r) =>
        r.sensorId === sensorId &&
        r.range === range &&
        r.calibBytes.length >= GENERAL_CALIBRATION_LENGTH &&
        !isBlank(r.calibBytes.subarray(0, GENERAL_CALIBRATION_LENGTH)),
    );
    if (record) return Array.from(record.calibBytes.subarray(0, GENERAL_CALIBRATION_LENGTH));
  }
  const d = getDefaultCalibration(family, group, range);
  if (!d) return null;
  const { offset, sensitivity, alignment } = d.calibration;
  return Array.from(
    generateKinematicCalibBlock(offset, sensitivity, alignment, {
      sensitivityScale: d.sensitivityScale,
    }),
  );
}

/** Write `block` at `at`, and return the offsets whose byte changed. */
function writeBlock(image: Uint8Array, at: number, block: readonly number[]): number[] {
  const changed: number[] = [];
  for (let i = 0; i < block.length; i++) {
    if (image[at + i] !== block[i]) {
      image[at + i] = block[i];
      changed.push(at + i);
    }
  }
  return changed;
}

/**
 * Bring an image's calibration blocks into line with its ranges, in place
 * (DEV-1799): a range that differs from `opts.previous` gets the unit's
 * calibration for the new range, and a Shimmer3R's alt accel that is on with a
 * blank block gets its calibration: the dump's, else the default.
 *
 * Call it before a write, with the image as read from the unit, or after each
 * range edit with the image before that edit.
 *
 * @param image the working image, changed in place
 * @param layout the device's resolved layout
 * @param generation the part generation (`inferShimmer3Generation`)
 * @param opts the previous image and, if read, the unit's calibration dump
 * @returns the offsets of the bytes it changed, ascending; empty when none
 */
export function applyCalibrationRules(
  image: Uint8Array,
  layout: InfoMemLayout,
  generation: Shimmer3Generation,
  opts: CalibrationRuleOptions,
): number[] {
  const family = imuFamilyOfGeneration(generation);
  const fields = new Map<string, InfoMemFieldDefinition>(
    infoMemFieldsFor(generation, layout).map((f) => [f.key, f]),
  );
  const prev = Uint8Array.from(
    Array.from({ length: image.length }, (_u, i) => opts.previous[i] ?? 0),
  );
  const changed: number[] = [];

  for (const { key, group, block } of RANGE_BLOCKS) {
    const field = fields.get(key);
    const at = layout[block];
    if (!field || typeof at !== 'number') continue;
    const range = readInfoMemFieldValue(image, field, layout);
    const before = readInfoMemFieldValue(prev, field, layout);
    if (typeof range !== 'number' || range === before) continue;
    const bytes = calibrationBlockFor(family, group, range, opts.dump);
    if (bytes) changed.push(...writeBlock(image, at, bytes));
  }

  // The alt accel's one range, on a Shimmer3R with it on and its block blank.
  if (layout.isShimmer3R) {
    const at = layout.idxADXL371AltAccelCalibration;
    const enabled =
      ((image[layout.idxSensors2] & 0xff) << 16) & SensorBitmapShimmer3.SENSOR_ACCEL_ALT;
    if (enabled && isBlank(slice(image, at))) {
      const bytes = calibrationBlockFor(family, 'altAccel', 0, opts.dump);
      if (bytes) changed.push(...writeBlock(image, at, bytes));
    }
  }

  return changed.sort((a, b) => a - b);
}
