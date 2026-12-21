import { describe, expect, it } from 'vitest';
import {
  INFOMEM_SIZE,
  applyCalibrationRules,
  imuFamilyOfGeneration,
  infoMemFieldsFor,
  resolveInfoMemLayout,
  writeInfoMemFieldValue,
  type InfoMemLayout,
  type Shimmer3Generation,
} from '../../src/devices/infomem/index.js';
import {
  generateKinematicCalibBlock,
  getDefaultCalibration,
  type CalibDump,
  type CalibDumpRecord,
  type ImuFamily,
  type InertialGroup,
} from '../../src/devices/calibration/index.js';
import { calibSensorIdForGroup } from '../../src/devices/calibration/sensorIds.js';
import { SensorBitmapShimmer3 } from '../../src/devices/shimmer3r/SensorBitmap.js';
import { CTX } from './fixtures.js';

/*
 * DEV-1799 item 1: a range change writes the new range's calibration block,
 * from the unit's dump, else the Java driver's default for the range. Item 8:
 * a Shimmer3R's ADXL371 turned on with a blank block 133 gets its calibration.
 */

const S3R = resolveInfoMemLayout(CTX.shimmer3R);
const S3 = resolveInfoMemLayout(CTX.modernShimmer3);

/** The default calibration block for a group and range, as the Java driver holds it. */
function defaultBlock(family: ImuFamily, group: InertialGroup, range: number): number[] {
  const d = getDefaultCalibration(family, group, range);
  if (!d) throw new Error(`no default for ${family} ${group} ${range}`);
  const { offset, sensitivity, alignment } = d.calibration;
  return Array.from(
    generateKinematicCalibBlock(offset, sensitivity, alignment, {
      sensitivityScale: d.sensitivityScale,
    }),
  );
}

const block = (image: Uint8Array, at: number): number[] => Array.from(image.subarray(at, at + 21));

/** An image with a recognisable, non-default calibration in every block. */
function imageWithMarkedBlocks(layout: InfoMemLayout): Uint8Array {
  const image = new Uint8Array(INFOMEM_SIZE);
  for (const key of [
    'idxAnalogAccelCalibration',
    'idxMPU9150GyroCalibration',
    'idxLSM303DLHCMagCalibration',
    'idxLSM303DLHCAccelCalibration',
  ] as const) {
    image.fill(0x5a, layout[key], layout[key] + 21);
  }
  if (layout.isShimmer3R) {
    image.fill(0x5a, layout.idxLIS3MDLAltMagCalibration, layout.idxLIS3MDLAltMagCalibration + 21);
  }
  return image;
}

function setField(
  image: Uint8Array,
  layout: InfoMemLayout,
  generation: Shimmer3Generation,
  key: string,
  value: number,
): void {
  const field = infoMemFieldsFor(generation, layout).find((f) => f.key === key);
  if (!field) throw new Error(`no field ${key} for ${generation}`);
  writeInfoMemFieldValue(image, field, layout, value);
}

function dumpOf(...records: { sensorId: number; range: number; bytes: number[] }[]): CalibDump {
  return {
    packetLength: 0,
    version: {} as CalibDump['version'],
    records: records.map((r): CalibDumpRecord => ({
      sensorId: r.sensorId,
      range: r.range,
      calibLen: r.bytes.length,
      timestampTicks: new Uint8Array(8),
      isDefault: true,
      calibBytes: Uint8Array.from(r.bytes),
    })),
  };
}

const UNIT_BLOCK = Array.from({ length: 21 }, (_u, i) => (i * 7 + 3) & 0xff);

describe('applyCalibrationRules — a range change (DEV-1799)', () => {
  const cases: {
    name: string;
    generation: Shimmer3Generation;
    layout: InfoMemLayout;
    key: string;
    group: InertialGroup;
    block: keyof InfoMemLayout;
    from: number;
    to: number;
  }[] = [
    {
      name: 'Shimmer3R low-noise accel',
      generation: 'shimmer3r',
      layout: S3R,
      key: 'lnAccelRange',
      group: 'lnAccel',
      block: 'idxAnalogAccelCalibration',
      from: 0,
      to: 2,
    },
    {
      name: 'Shimmer3R wide-range accel',
      generation: 'shimmer3r',
      layout: S3R,
      key: 'wrAccelRange',
      group: 'wrAccel',
      block: 'idxLSM303DLHCAccelCalibration',
      from: 0,
      to: 3,
    },
    {
      name: 'Shimmer3R gyro',
      generation: 'shimmer3r',
      layout: S3R,
      key: 'gyroRange.lsm6dsv',
      group: 'gyro',
      block: 'idxMPU9150GyroCalibration',
      from: 0,
      to: 2,
    },
    {
      name: 'Shimmer3R alt mag, at 154',
      generation: 'shimmer3r',
      layout: S3R,
      key: 'altMagRange.lis3mdl',
      group: 'altMag',
      block: 'idxLIS3MDLAltMagCalibration',
      from: 0,
      to: 1,
    },
    {
      name: 'Shimmer3 LSM303DLHC accel',
      generation: 'shimmer3-old-imu',
      layout: S3,
      key: 'wrAccelRange',
      group: 'wrAccel',
      block: 'idxLSM303DLHCAccelCalibration',
      from: 0,
      to: 1,
    },
    {
      name: 'Shimmer3 MPU9150 gyro',
      generation: 'shimmer3-old-imu',
      layout: S3,
      key: 'gyroRange.mpu9x50',
      group: 'gyro',
      block: 'idxMPU9150GyroCalibration',
      from: 0,
      to: 3,
    },
    {
      name: 'Shimmer3 LSM303DLHC mag',
      generation: 'shimmer3-old-imu',
      layout: S3,
      key: 'magRange.lsm303dlhc',
      group: 'mag',
      block: 'idxLSM303DLHCMagCalibration',
      from: 1,
      to: 4,
    },
    {
      name: 'new-IMU Shimmer3 LSM303AH accel',
      generation: 'shimmer3-new-imu',
      layout: S3,
      key: 'wrAccelRange.lsm303ah',
      group: 'wrAccel',
      block: 'idxLSM303DLHCAccelCalibration',
      from: 0,
      to: 2,
    },
    {
      name: 'new-IMU Shimmer3 ICM-20948 gyro',
      generation: 'shimmer3-new-imu',
      layout: S3,
      key: 'gyroRange.mpu9x50',
      group: 'gyro',
      block: 'idxMPU9150GyroCalibration',
      from: 0,
      to: 1,
    },
  ];

  for (const c of cases) {
    const family = imuFamilyOfGeneration(c.generation);
    const at = c.layout[c.block] as number;

    it(`${c.name}: writes the default for the new range without a dump`, () => {
      const previous = imageWithMarkedBlocks(c.layout);
      setField(previous, c.layout, c.generation, c.key, c.from);
      const image = previous.slice();
      setField(image, c.layout, c.generation, c.key, c.to);

      const changed = applyCalibrationRules(image, c.layout, c.generation, { previous });

      const expected = defaultBlock(family, c.group, c.to);
      expect(block(image, at)).toEqual(expected);
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.every((i) => i >= at && i < at + 21)).toBe(true);
      expect(changed).toEqual([...changed].sort((a, b) => a - b));
    });

    it(`${c.name}: writes the unit's own calibration from its dump`, () => {
      const sensorId = calibSensorIdForGroup(family, c.group);
      expect(sensorId).toBeDefined();
      const previous = imageWithMarkedBlocks(c.layout);
      setField(previous, c.layout, c.generation, c.key, c.from);
      const image = previous.slice();
      setField(image, c.layout, c.generation, c.key, c.to);
      const dump = dumpOf(
        // Another range's record and another sensor's are not taken.
        { sensorId: sensorId!, range: c.from, bytes: new Array(21).fill(0x11) },
        { sensorId: sensorId! + 100, range: c.to, bytes: new Array(21).fill(0x22) },
        { sensorId: sensorId!, range: c.to, bytes: UNIT_BLOCK },
      );

      applyCalibrationRules(image, c.layout, c.generation, { previous, dump });

      expect(block(image, at)).toEqual(UNIT_BLOCK);
    });
  }

  it('falls back to the default where the dump holds a blank record for the range', () => {
    const previous = imageWithMarkedBlocks(S3R);
    const image = previous.slice();
    setField(image, S3R, 'shimmer3r', 'wrAccelRange', 2);
    const sensorId = calibSensorIdForGroup('shimmer3r', 'wrAccel')!;
    for (const fill of [0xff, 0x00]) {
      const img = image.slice();
      applyCalibrationRules(img, S3R, 'shimmer3r', {
        previous,
        dump: dumpOf({ sensorId, range: 2, bytes: new Array(21).fill(fill) }),
      });
      expect(block(img, S3R.idxLSM303DLHCAccelCalibration), `fill ${fill}`).toEqual(
        defaultBlock('shimmer3r', 'wrAccel', 2),
      );
    }
  });

  it('keeps a block whose range did not change, whatever it holds', () => {
    const previous = imageWithMarkedBlocks(S3R);
    setField(previous, S3R, 'shimmer3r', 'wrAccelRange', 1);
    const image = previous.slice();
    // A host-set calibration for the same range stands.
    image.fill(0x33, S3R.idxLSM303DLHCAccelCalibration, S3R.idxLSM303DLHCAccelCalibration + 21);

    expect(applyCalibrationRules(image, S3R, 'shimmer3r', { previous })).toEqual([]);
    expect(block(image, S3R.idxLSM303DLHCAccelCalibration)).toEqual(new Array(21).fill(0x33));
  });

  it('reads a range changed and changed back as unchanged, keeping the unit block', () => {
    // A -> B -> A, then the rule once against the image as read from the unit.
    const read = imageWithMarkedBlocks(S3R);
    setField(read, S3R, 'shimmer3r', 'gyroRange.lsm6dsv', 1);
    const image = read.slice();
    setField(image, S3R, 'shimmer3r', 'gyroRange.lsm6dsv', 3);
    setField(image, S3R, 'shimmer3r', 'gyroRange.lsm6dsv', 1);
    expect(applyCalibrationRules(image, S3R, 'shimmer3r', { previous: read })).toEqual([]);
    expect(block(image, S3R.idxMPU9150GyroCalibration)).toEqual(new Array(21).fill(0x5a));
  });

  it('changes only the block of the range that changed', () => {
    const previous = imageWithMarkedBlocks(S3R);
    const image = previous.slice();
    setField(image, S3R, 'shimmer3r', 'altMagRange.lis3mdl', 2);
    const changed = applyCalibrationRules(image, S3R, 'shimmer3r', { previous });
    const at = S3R.idxLIS3MDLAltMagCalibration;
    expect(at).toBe(154);
    expect(changed.every((i) => i >= at && i < at + 21)).toBe(true);
    // The mag's block at 76 is the LIS2MDL's, which has one range: untouched.
    expect(block(image, S3R.idxLSM303DLHCMagCalibration)).toEqual(new Array(21).fill(0x5a));
  });
});

describe('applyCalibrationRules — a Shimmer3R alt accel turned on (DEV-1799)', () => {
  const at = S3R.idxADXL371AltAccelCalibration;
  const altOn = (image: Uint8Array) => {
    image[S3R.idxSensors2] |= (SensorBitmapShimmer3.SENSOR_ACCEL_ALT >> 16) & 0xff;
  };

  it('fills a blank block 133 with the default for its one range', () => {
    expect(at).toBe(133);
    for (const fill of [0xff, 0x00]) {
      const image = new Uint8Array(INFOMEM_SIZE);
      image.fill(fill, at, at + 21);
      altOn(image);
      const changed = applyCalibrationRules(image, S3R, 'shimmer3r', { previous: image.slice() });
      expect(block(image, at), `fill ${fill}`).toEqual(defaultBlock('shimmer3r', 'altAccel', 0));
      expect(changed.every((i) => i >= at && i < at + 21)).toBe(true);
    }
  });

  it("takes the unit's ADXL371 record from its dump when there is one", () => {
    const image = new Uint8Array(INFOMEM_SIZE).fill(0xff, at, at + 21);
    altOn(image);
    const sensorId = calibSensorIdForGroup('shimmer3r', 'altAccel')!;
    applyCalibrationRules(image, S3R, 'shimmer3r', {
      previous: image.slice(),
      dump: dumpOf({ sensorId, range: 0, bytes: UNIT_BLOCK }),
    });
    expect(block(image, at)).toEqual(UNIT_BLOCK);
  });

  it('leaves a block that holds a calibration, and leaves it alone while the alt accel is off', () => {
    const held = new Uint8Array(INFOMEM_SIZE).fill(0x44, at, at + 21);
    altOn(held);
    expect(applyCalibrationRules(held, S3R, 'shimmer3r', { previous: held.slice() })).toEqual([]);

    const off = new Uint8Array(INFOMEM_SIZE).fill(0xff, at, at + 21);
    expect(applyCalibrationRules(off, S3R, 'shimmer3r', { previous: off.slice() })).toEqual([]);
    expect(block(off, at)).toEqual(new Array(21).fill(0xff));
  });

  it('has no alt accel block on a Shimmer3', () => {
    const image = new Uint8Array(INFOMEM_SIZE);
    image[S3.idxSensors2] = 0xff;
    expect(
      applyCalibrationRules(image, S3, 'shimmer3-old-imu', { previous: image.slice() }),
    ).toEqual([]);
  });
});
