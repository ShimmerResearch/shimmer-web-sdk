import { describe, expect, it } from 'vitest';
import {
  EXG_ANY_MASK,
  SENSOR_RULE_CONFLICTS,
  SR_BOARD,
  applySensorToggle,
  checkSensorRules,
  deriveExpPower,
  describeSensorRules,
  requiresExpansionPower,
  sensorAvailability,
  sensorConflicts,
  sensorRuleLabel,
  sensorRuleMask,
  type SensorRuleKey,
  type SensorRuleState,
} from '../../src/devices/shimmer3/sensorRules.js';
import { SensorBitmapShimmer3 } from '../../src/devices/shimmer3r/SensorBitmap.js';

const B = SensorBitmapShimmer3;

/*
 * With the generation known, a board that is null (blank or unreadable) has
 * nothing fitted that needs one, as for the Java driver (DEV-1637). The rules
 * below that are about conflicts and the rail, not the board, say so by
 * leaving the generation unknown too: nothing has been read, nothing is gated.
 */
const NO_DEVICE: Partial<SensorRuleState> = { generation: null, boardId: null };

const state = (over: Partial<SensorRuleState> = {}): SensorRuleState => ({
  enabledSensors: 0,
  generation: 'shimmer3r',
  expPower: 0,
  boardId: null,
  ...over,
});

describe('the conflict table', () => {
  it('holds exactly these pairs', () => {
    /* The literal table, not a property derived from it. The symmetry test
       that stood here asked whether `sensorConflicts(a)` contains `b` — but
       that function is built by scanning both fields of this same table, so it
       answered yes for any contents at all and could not fail. Symmetry is
       structural; what needs pinning is the membership. */
    const pairs = SENSOR_RULE_CONFLICTS.map((p) => [p.a, p.b].sort().join('+')).sort();
    expect(pairs).toEqual(
      [
        'SENSOR_GSR+SENSOR_INT_A3',
        'SENSOR_GSR+SENSOR_INT_A2',
        'SENSOR_BRIDGE_AMP+SENSOR_GSR',
        'EXG+SENSOR_GSR',
        'SENSOR_BRIDGE_AMP+SENSOR_INT_A1',
        'SENSOR_BRIDGE_AMP+SENSOR_INT_A2',
        'SENSOR_BRIDGE_AMP+SENSOR_INT_A0',
        'EXG+SENSOR_BRIDGE_AMP',
        'EXG+SENSOR_INT_A3',
        'EXG+SENSOR_INT_A2',
        'EXG+SENSOR_INT_A0',
        'EXG+SENSOR_INT_A1',
        // The GSR+ board's PPG (DEV-1799), from SensorPPG's lists.
        'PPG+SENSOR_INT_A0',
        'PPG+SENSOR_INT_A1',
        'PPG+SENSOR_INT_A2',
        'PPG+SENSOR_INT_A3',
        'EXG+PPG',
        'PPG+SENSOR_BRIDGE_AMP',
      ].sort(),
    );
  });

  it('reads back symmetrically, whichever side is asked', () => {
    for (const pair of SENSOR_RULE_CONFLICTS) {
      expect(sensorConflicts(pair.a).some((c) => c.key === pair.b)).toBe(true);
      expect(sensorConflicts(pair.b).some((c) => c.key === pair.a)).toBe(true);
    }
  });

  it('does not claim the ExG width rule, which is not a sensor conflict', () => {
    /* `checkAndCorrectConfig` also clears a chip's 16-bit flag when its 24-bit
       flag is set (`shimmer_config.c:839-848`). That is a sample width, and
       'EXG' covers all four bits here, so it cannot be expressed as a pair —
       a host reads a bitmap's width back with `exgResolutionFromSensors`
       instead. Pinned so nobody adds it to this table as a conflict. */
    expect(SENSOR_RULE_CONFLICTS.some((p) => p.a === 'EXG' && p.b === 'EXG')).toBe(false);
  });

  it('marks exactly the five pairs the firmware corrects itself', () => {
    // ShimConfig_checkAndCorrectConfig: GSR vs the GSR ADC line, the bridge
    // amplifier vs two ADC lines, and ExG vs two ADC lines. Everything else in
    // the table is a Consensys rule the firmware will happily accept.
    const firmware = SENSOR_RULE_CONFLICTS.filter((p) => p.firmware).map((p) =>
      [p.a, p.b].sort().join('+'),
    );
    expect(firmware.sort()).toEqual(
      [
        'SENSOR_GSR+SENSOR_INT_A3',
        'SENSOR_BRIDGE_AMP+SENSOR_INT_A1',
        'SENSOR_BRIDGE_AMP+SENSOR_INT_A2',
        'EXG+SENSOR_INT_A3',
        'EXG+SENSOR_INT_A2',
      ].sort(),
    );
  });

  it('treats the four ExG bits as one sensor', () => {
    expect(EXG_ANY_MASK).toBe(
      B.SENSOR_EXG1_24BIT | B.SENSOR_EXG2_24BIT | B.SENSOR_EXG1_16BIT | B.SENSOR_EXG2_16BIT,
    );
    expect(sensorRuleMask('EXG')).toBe(EXG_ANY_MASK);
  });
});

describe('cases an adversarial review found', () => {
  it('keeps GSR over the bridge amplifier when neither is the board’s own', () => {
    /* The documented order is ExG, then GSR, then the bridge amplifier. With
       neither side the preferred owner, the resolver kept whichever the table
       happened to list second, so this image unticked GSR — the reverse. */
    const check = checkSensorRules(
      state({ ...NO_DEVICE, enabledSensors: B.SENSOR_GSR | B.SENSOR_BRIDGE_AMP, expPower: 1 }),
    );
    expect(check.derivations.enabledSensors & B.SENSOR_GSR).toBe(B.SENSOR_GSR);
    expect(check.derivations.enabledSensors & B.SENSOR_BRIDGE_AMP).toBe(0);
  });

  it('still lets the fitted board overrule that order', () => {
    /* An SR49 is a bridge-amplifier board: on one, the bridge amplifier stays.
       A Shimmer3, because no Shimmer3R packer emits a bridge channel and the
       generation rule would drop it before the conflict rule could keep it. */
    const check = checkSensorRules(
      state({
        enabledSensors: B.SENSOR_GSR | B.SENSOR_BRIDGE_AMP,
        expPower: 1,
        boardId: 49,
        generation: 'shimmer3',
      }),
    );
    expect(check.derivations.enabledSensors & B.SENSOR_BRIDGE_AMP).toBe(B.SENSOR_BRIDGE_AMP);
    expect(check.derivations.enabledSensors & B.SENSOR_GSR).toBe(0);
  });

  it('hands back the ExG state its own expansion-rail derivation used', () => {
    /* 'EXG' owns no bit, so an ExG turned on here is invisible in the bitmap.
       Without `exgOn` to feed back, a caller that toggles and then validates
       gets the rail derived on by the toggle and straight back off by the
       check, which would look for ExG in the bits and find none. */
    const toggled = applySensorToggle(
      state({ ...NO_DEVICE, enabledSensors: 0, expPower: 0 }),
      'EXG',
      true,
    );
    expect(toggled.exgOn).toBe(true);
    expect(toggled.expPower).toBe(1);

    const after = checkSensorRules(
      state({
        ...NO_DEVICE,
        enabledSensors: toggled.enabledSensors,
        expPower: toggled.expPower,
        exgMode: toggled.exgOn ? 'ecg' : 'off',
      }),
    );
    expect(after.derivations.expPower).toBe(1);
    expect(after.changes).toHaveLength(0);
  });
});

describe('applySensorToggle — newest wins', () => {
  it('unticks the ADC line GSR shares an input with, and powers the rail', () => {
    const r = applySensorToggle(
      state({ enabledSensors: B.SENSOR_INT_A3, expPower: 0 }),
      'SENSOR_GSR',
      true,
    );
    expect(r.enabledSensors & B.SENSOR_INT_A3).toBe(0);
    expect(r.enabledSensors & B.SENSOR_GSR).toBe(B.SENSOR_GSR);
    expect(r.expPower).toBe(1);
    expect(r.changes).toHaveLength(2);
    expect(r.changes[0].reason).toMatch(/Internal ADC A3 unticked/);
    expect(r.changes[0].reason).toMatch(/firmware\s+clears it itself/);
    expect(r.changes[1].key).toBe('expPower');
    expect(r.changes[1].reason).toMatch(/switched on/);
  });

  it('lets the ADC line win when IT is the newest choice', () => {
    // The user ticked the ADC line this time, so GSR goes. Same rule, other way.
    const r = applySensorToggle(
      state({ enabledSensors: B.SENSOR_GSR, expPower: 1 }),
      'SENSOR_INT_A3',
      true,
    );
    expect(r.enabledSensors & B.SENSOR_GSR).toBe(0);
    expect(r.enabledSensors & B.SENSOR_INT_A3).toBe(B.SENSOR_INT_A3);
    // An internal ADC line leaves the rail as it was — it may be wired to
    // something that needs it.
    expect(r.expPower).toBe(1);
  });

  it('switches the rail off when the last sensor needing it goes', () => {
    const r = applySensorToggle(
      state({ enabledSensors: B.SENSOR_GSR, expPower: 1 }),
      'SENSOR_GSR',
      false,
    );
    expect(r.expPower).toBe(0);
    expect(r.changes.some((c) => c.key === 'expPower' && /switched off/.test(c.reason))).toBe(true);
  });

  it('clears everything the ExG front end conflicts with', () => {
    const before =
      B.SENSOR_INT_A0 |
      B.SENSOR_INT_A1 |
      B.SENSOR_INT_A2 |
      B.SENSOR_INT_A3 |
      B.SENSOR_GSR |
      B.SENSOR_BRIDGE_AMP |
      B.SENSOR_GYRO;
    const r = applySensorToggle(state({ enabledSensors: before, expPower: 0 }), 'EXG', true);
    for (const key of [
      'SENSOR_INT_A0',
      'SENSOR_INT_A1',
      'SENSOR_INT_A2',
      'SENSOR_INT_A3',
      'SENSOR_GSR',
      'SENSOR_BRIDGE_AMP',
    ] as SensorRuleKey[]) {
      expect(r.enabledSensors & sensorRuleMask(key), key).toBe(0);
    }
    // The gyroscope has nothing to do with the expansion connector.
    expect(r.enabledSensors & B.SENSOR_GYRO).toBe(B.SENSOR_GYRO);
    expect(r.expPower).toBe(1);
    expect(r.exgOff).toBe(false);
  });

  it('reports the Shimmer3R ExG power caveat, and only there', () => {
    const r3r = applySensorToggle(state({ generation: 'shimmer3r' }), 'EXG', true);
    expect(r3r.changes.find((c) => c.key === 'expPower')!.reason).toMatch(
      /own power control.*Consensys/s,
    );
    const r3 = applySensorToggle(state({ generation: 'shimmer3' }), 'EXG', true);
    expect(r3.changes.find((c) => c.key === 'expPower')!.reason).not.toMatch(/own power control/);
  });

  it('tells a host to reset its ExG mode when ExG loses', () => {
    const r = applySensorToggle(
      state({ enabledSensors: EXG_ANY_MASK, exgMode: 'off', expPower: 1 }),
      'SENSOR_GSR',
      true,
    );
    expect(r.exgOff).toBe(true);
    expect(r.enabledSensors & EXG_ANY_MASK).toBe(0);
  });

  it('names the ADC lines the way the platform does', () => {
    const s3 = applySensorToggle(
      state({ generation: 'shimmer3', enabledSensors: B.SENSOR_INT_A3 }),
      'SENSOR_GSR',
      true,
    );
    expect(s3.changes[0].reason).toMatch(/Internal ADC A1 unticked/);
    const s3r = applySensorToggle(
      state({ generation: 'shimmer3r', enabledSensors: B.SENSOR_INT_A3 }),
      'SENSOR_GSR',
      true,
    );
    expect(s3r.changes[0].reason).toMatch(/Internal ADC A3 unticked/);
  });

  it('rejects an unknown key', () => {
    expect(() => applySensorToggle(state(), 'SENSOR_NOPE' as SensorRuleKey, true)).toThrow(
      RangeError,
    );
  });
});

describe('deriveExpPower', () => {
  it('is off when nothing needs the rail', () => {
    expect(deriveExpPower(B.SENSOR_GYRO, false, 0)).toBe(0);
    expect(deriveExpPower(B.SENSOR_GYRO, false, 1)).toBe(0);
  });

  it('is on when a board sensor needs it', () => {
    expect(deriveExpPower(B.SENSOR_GSR, false, 0)).toBe(1);
    expect(deriveExpPower(B.SENSOR_BRIDGE_AMP, false, 0)).toBe(1);
    expect(deriveExpPower(0, true, 0)).toBe(1);
  });

  it('leaves it alone when only an internal ADC line is on', () => {
    // The Java driver's deliberate no-op: the line may be wired to something
    // that needs power without the driver knowing.
    expect(deriveExpPower(B.SENSOR_INT_A0, false, 1)).toBe(1);
    expect(deriveExpPower(B.SENSOR_INT_A0, false, 0)).toBe(0);
    expect(deriveExpPower(B.SENSOR_INT_A0, false, null)).toBeNull();
  });

  it('names which sensors need it', () => {
    expect(requiresExpansionPower('SENSOR_GSR')).toBe(true);
    expect(requiresExpansionPower('SENSOR_BRIDGE_AMP')).toBe(true);
    expect(requiresExpansionPower('EXG')).toBe(true);
    expect(requiresExpansionPower('SENSOR_INT_A0')).toBe(false);
    expect(requiresExpansionPower('SENSOR_GYRO')).toBe(false);
  });
});

describe('checkSensorRules', () => {
  it('finds both faults in an image that shares an input and forgot the rail', () => {
    const check = checkSensorRules(
      state({ ...NO_DEVICE, enabledSensors: B.SENSOR_GSR | B.SENSOR_INT_A3, expPower: 0 }),
    );
    expect(check.violations.map((v) => v.kind).sort()).toEqual(['conflict', 'expPower']);
    const conflict = check.violations.find((v) => v.kind === 'conflict')!;
    expect(conflict.enforcedBy).toBe('firmware');
    expect(conflict.sensors.sort()).toEqual(['SENSOR_GSR', 'SENSOR_INT_A3']);
    expect(check.violations.find((v) => v.kind === 'expPower')!.message).toMatch(
      /will read nothing/,
    );
    // The ADC line loses, and the rail comes on.
    expect(check.derivations.enabledSensors).toBe(B.SENSOR_GSR);
    expect(check.derivations.expPower).toBe(1);
  });

  it('is idempotent: its own derivations break no rule', () => {
    const messy =
      B.SENSOR_GSR | B.SENSOR_BRIDGE_AMP | B.SENSOR_INT_A0 | B.SENSOR_INT_A2 | EXG_ANY_MASK;
    const first = checkSensorRules(state({ enabledSensors: messy, expPower: 0 }));
    expect(first.violations.length).toBeGreaterThan(0);
    const second = checkSensorRules(
      state({
        enabledSensors: first.derivations.enabledSensors,
        expPower: first.derivations.expPower,
      }),
    );
    expect(second.violations).toEqual([]);
    expect(second.changes).toEqual([]);
  });

  it('finds nothing wrong with a clean configuration', () => {
    const check = checkSensorRules(
      state({ enabledSensors: B.SENSOR_GYRO | B.SENSOR_A_ACCEL, expPower: 0 }),
    );
    expect(check.violations).toEqual([]);
    expect(check.changes).toEqual([]);
  });

  it('keeps the front end the fitted board is for', () => {
    const both = B.SENSOR_GSR | EXG_ANY_MASK;
    // A GSR+ board: GSR is what this hardware is.
    const gsrBoard = checkSensorRules(
      state({ enabledSensors: both, expPower: 1, boardId: SR_BOARD.GSR_UNIFIED }),
    );
    expect(gsrBoard.derivations.enabledSensors & B.SENSOR_GSR).toBe(B.SENSOR_GSR);
    expect(gsrBoard.derivations.enabledSensors & EXG_ANY_MASK).toBe(0);

    // An ExG board: the other way.
    const exgBoard = checkSensorRules(
      state({ enabledSensors: both, expPower: 1, boardId: SR_BOARD.EXG_UNIFIED }),
    );
    expect(exgBoard.derivations.enabledSensors & EXG_ANY_MASK).toBe(EXG_ANY_MASK);
    expect(exgBoard.derivations.enabledSensors & B.SENSOR_GSR).toBe(0);

    // No board known: ExG wins, being the most deliberate choice a host makes.
    const unknown = checkSensorRules(state({ ...NO_DEVICE, enabledSensors: both, expPower: 1 }));
    expect(unknown.derivations.enabledSensors & EXG_ANY_MASK).toBe(EXG_ANY_MASK);
  });

  // DEV-1690. listOfCompatibleVersionInfoBrAmp lists
  // svoShimmer3RBrAmpUnifiedLogAndStream: a Shimmer3R with an SR49 from
  // revision 3. shimmer-host-core: BRIDGE_BOARDS.
  it('accepts the bridge amplifier on a Shimmer3R with an SR49 from revision 3', () => {
    for (const boardRev of [3, 4, null]) {
      const ok = checkSensorRules(
        state({
          enabledSensors: B.SENSOR_BRIDGE_AMP,
          generation: 'shimmer3r',
          expPower: 1,
          boardId: SR_BOARD.BRIDGE_AMP_UNIFIED,
          boardRev,
          specialRev: 0,
        }),
      );
      expect(ok.violations, `SR49 revision ${boardRev}`).toEqual([]);
    }
  });

  it('reports the bridge amplifier on a Shimmer3R with an SR49 before revision 3, or an SR8', () => {
    const early = checkSensorRules(
      state({
        enabledSensors: B.SENSOR_BRIDGE_AMP,
        generation: 'shimmer3r',
        expPower: 1,
        boardId: SR_BOARD.BRIDGE_AMP_UNIFIED,
        boardRev: 2,
        specialRev: 0,
      }),
    );
    expect(early.violations[0].kind).toBe('hardware');
    expect(early.violations[0].message).toMatch(/SR49-3 or later on a Shimmer3R.*SR49-2-0/);
    expect(early.derivations.enabledSensors & B.SENSOR_BRIDGE_AMP).toBe(0);

    const sr8 = checkSensorRules(
      state({
        enabledSensors: B.SENSOR_BRIDGE_AMP,
        generation: 'shimmer3r',
        expPower: 1,
        boardId: SR_BOARD.BRIDGE_AMP,
      }),
    );
    expect(sr8.violations[0].kind).toBe('hardware');
    expect(sr8.violations[0].message).toMatch(/SR8\.$/);
  });

  it('accepts the bridge amplifier on a Shimmer3 with the right board', () => {
    const ok = checkSensorRules(
      state({
        enabledSensors: B.SENSOR_BRIDGE_AMP,
        generation: 'shimmer3',
        expPower: 1,
        boardId: SR_BOARD.BRIDGE_AMP,
      }),
    );
    expect(ok.violations).toEqual([]);
  });

  it('reports a sensor the fitted board does not have', () => {
    const check = checkSensorRules(
      state({ enabledSensors: B.SENSOR_GSR, expPower: 1, boardId: SR_BOARD.EXG }),
    );
    expect(check.violations[0].kind).toBe('hardware');
    expect(check.violations[0].message).toMatch(/needs a GSR\+ board.*SR37/);
  });

  it('gates nothing before the device has said what it is', () => {
    const check = checkSensorRules(
      state({ ...NO_DEVICE, enabledSensors: B.SENSOR_GSR, expPower: 1 }),
    );
    expect(check.violations).toEqual([]);
  });

  // DEV-1637. The Java driver's board is UNKNOWN until read, and 0x00/0xFF on
  // a blank page; neither is in any sensor's list of compatible boards
  // (ShimmerDevice.isVerCompatibleWithAnyOf), so
  // sensorMapCheckandCorrectHwDependencies turns GSR, ExG, the bridge
  // amplifier and the internal ADC lines off. shimmer-host-core: `fitted`.
  it('turns off what needs a board on a blank or unreadable one, as the Java driver does', () => {
    for (const boardId of [null, 0x00, 0xff]) {
      for (const generation of ['shimmer3', 'shimmer3r'] as const) {
        const on =
          B.SENSOR_GSR |
          B.SENSOR_INT_A0 |
          B.SENSOR_INT_A1 |
          B.SENSOR_EXG1_24BIT |
          B.SENSOR_BRIDGE_AMP |
          (generation === 'shimmer3r' ? B.SENSOR_ACCEL_ALT | B.SENSOR_MAG_ALT : 0);
        const check = checkSensorRules(
          state({ enabledSensors: on | B.SENSOR_GYRO, expPower: 1, generation, boardId }),
        );
        const what = `${generation}, board ${boardId}`;
        expect(check.derivations.enabledSensors, what).toBe(B.SENSOR_GYRO);
        expect(
          check.violations.every((v) => v.kind === 'hardware' || v.kind === 'expPower'),
          what,
        ).toBe(true);
        expect(check.violations[0].message, what).toMatch(/blank or could not be read/);
      }
    }
  });
});

describe('sensorAvailability', () => {
  it('blocks a front end the board does not have', () => {
    const a = sensorAvailability('SENSOR_GSR', state({ boardId: SR_BOARD.EXG }));
    expect(a).toMatchObject({ available: false, gate: 'block' });
    expect(a.reason).toMatch(/GSR\+ board/);
  });

  it('offers the bridge amplifier on a Shimmer3R only with an SR49 (DEV-1690)', () => {
    expect(
      sensorAvailability('SENSOR_BRIDGE_AMP', state({ boardId: SR_BOARD.BRIDGE_AMP_UNIFIED })),
    ).toMatchObject({ available: true });
    expect(
      sensorAvailability('SENSOR_BRIDGE_AMP', state({ boardId: SR_BOARD.GSR_UNIFIED })),
    ).toMatchObject({ available: false, gate: 'block' });
  });

  // DEV-1690. The Java driver lists both alternative sensors for a Shimmer4
  // only, and on a Shimmer3R for the boards in isShimmer3RwithHighGAccelSupport
  // and isShimmer3RwithAltMagSupport. shimmer-host-core: has_high_g_accel,
  // has_alt_mag.
  it('blocks the alternative accel and mag on a Shimmer3, whatever the board', () => {
    for (const key of ['SENSOR_ACCEL_ALT', 'SENSOR_MAG_ALT'] as const) {
      for (const boardId of [SR_BOARD.IMU, SR_BOARD.GSR_UNIFIED, SR_BOARD.GSR]) {
        const a = sensorAvailability(key, state({ generation: 'shimmer3', boardId }));
        expect(a, `${key} on SR${boardId}`).toMatchObject({ available: false, gate: 'block' });
        expect(a.reason).toMatch(/not available on a Shimmer3: .*Shimmer4 only/);
      }
    }
    const check = checkSensorRules(
      state({
        enabledSensors: B.SENSOR_ACCEL_ALT | B.SENSOR_MAG_ALT | B.SENSOR_GYRO,
        generation: 'shimmer3',
        boardId: SR_BOARD.IMU,
      }),
    );
    expect(check.violations.map((v) => v.kind)).toEqual(['generation', 'generation']);
    expect(check.derivations.enabledSensors).toBe(B.SENSOR_GYRO);
  });

  it('offers the high-g accel on a Shimmer3R by the boards the Java driver lists', () => {
    const at = (boardId: number, boardRev: number | null, specialRev = 0) =>
      sensorAvailability('SENSOR_ACCEL_ALT', state({ boardId, boardRev, specialRev })).available;
    expect(at(SR_BOARD.IMU, 9)).toBe(true); // any SR31
    expect(at(SR_BOARD.IMU, 11)).toBe(true);
    expect(at(SR_BOARD.GSR_UNIFIED, 7, 1)).toBe(true);
    expect(at(SR_BOARD.GSR_UNIFIED, 8)).toBe(true);
    expect(at(SR_BOARD.EXG_UNIFIED, 7)).toBe(true);
    expect(at(SR_BOARD.BRIDGE_AMP_UNIFIED, 4)).toBe(true);
    expect(at(SR_BOARD.PROTO3_DELUXE, 4)).toBe(true);
    expect(at(SR_BOARD.GSR_UNIFIED, 8, 2)).toBe(false); // SR48-8-2: no ADXL371
    expect(at(SR_BOARD.GSR_UNIFIED, 5)).toBe(false);
    expect(at(SR_BOARD.BRIDGE_AMP_UNIFIED, 3)).toBe(false);
    expect(at(SR_BOARD.GSR, 0)).toBe(false);
    // With the revision unknown, the board id decides.
    expect(at(SR_BOARD.GSR_UNIFIED, null)).toBe(true);
    expect(at(SR_BOARD.GSR, null)).toBe(false);
    const refused = sensorAvailability(
      'SENSOR_ACCEL_ALT',
      state({ boardId: SR_BOARD.GSR_UNIFIED, boardRev: 8, specialRev: 2 }),
    );
    expect(refused.reason).toMatch(/ADXL371.*SR48-8-2\.$/);
  });

  it('offers the alternative mag on a Shimmer3R by the boards the Java driver lists', () => {
    const at = (boardId: number, boardRev: number | null, specialRev = 0) =>
      sensorAvailability('SENSOR_MAG_ALT', state({ boardId, boardRev, specialRev })).available;
    expect(at(SR_BOARD.IMU, 11)).toBe(true); // SR31-11-0 only
    expect(at(SR_BOARD.IMU, 9)).toBe(false);
    expect(at(SR_BOARD.IMU, 11, 1)).toBe(false);
    expect(at(SR_BOARD.EXG_UNIFIED, 8)).toBe(true);
    expect(at(SR_BOARD.GSR_UNIFIED, 6)).toBe(true);
    expect(at(SR_BOARD.GSR_UNIFIED, 8, 2)).toBe(false);
    expect(at(SR_BOARD.IMU, null)).toBe(true);
  });

  it('offers the alternative sensors when nothing is known of the device', () => {
    for (const key of ['SENSOR_ACCEL_ALT', 'SENSOR_MAG_ALT'] as const) {
      expect(sensorAvailability(key, state(NO_DEVICE)).available).toBe(true);
    }
  });

  it('blocks an internal ADC line on a board that does not bring it out (DEV-1799)', () => {
    // Each line now has the Java driver's own list, the 200 g board included,
    // so a board not on it is refused as shimmer-host-core refuses it.
    const a = sensorAvailability('SENSOR_INT_A0', state({ boardId: SR_BOARD.IMU }));
    expect(a.available).toBe(false);
    expect(a.gate).toBe('block');
    expect(a.reason).toMatch(/Proto3, GSR\+ or 200 g accelerometer board/);
  });

  it('permits everything before the device has said what it is', () => {
    for (const key of ['SENSOR_GSR', 'EXG', 'SENSOR_INT_A0'] as SensorRuleKey[]) {
      expect(sensorAvailability(key, state(NO_DEVICE)).available, key).toBe(true);
    }
  });

  it('blocks every board sensor on a blank or unreadable board, the ADC lines too (DEV-1637)', () => {
    for (const boardId of [null, 0x00, 0xff]) {
      for (const key of [
        'SENSOR_GSR',
        'EXG',
        'SENSOR_INT_A0',
        'SENSOR_INT_A3',
      ] as SensorRuleKey[]) {
        expect(
          sensorAvailability(key, state({ generation: 'shimmer3r', boardId })),
          `${key}, board ${boardId}`,
        ).toMatchObject({ available: false, gate: 'block' });
      }
    }
    expect(
      sensorAvailability('SENSOR_BRIDGE_AMP', state({ generation: 'shimmer3', boardId: null })),
    ).toMatchObject({ available: false, gate: 'block' });
    // A sensor with no board rule is unaffected
    expect(
      sensorAvailability('SENSOR_GYRO', state({ generation: 'shimmer3', boardId: null })),
    ).toEqual({ available: true, gate: null, reason: null });
  });

  it('permits a sensor with no hardware rule at all', () => {
    expect(sensorAvailability('SENSOR_GYRO', state({ boardId: SR_BOARD.IMU }))).toEqual({
      available: true,
      gate: null,
      reason: null,
    });
  });
});

// DEV-1654: the Java driver's listOfCompatibleVersionInfoExgGeneral
// (Configuration.java:1421-1425) takes an SR37 or SR47 on a Shimmer3 but only
// the SR47 on a Shimmer3R (svoShimmer3RExgUnifiedLogAndStream, :1364), and
// shimmer-host-core's has_exg agrees. Until 0.5.42 an SR37 passed on a
// Shimmer3R too.
describe('ExG boards by generation (DEV-1654)', () => {
  it('takes an SR37 or SR47 on a Shimmer3 and only the SR47 on a Shimmer3R', () => {
    const exg = (generation: 'shimmer3' | 'shimmer3r', boardId: number) =>
      sensorAvailability('EXG', state({ generation, boardId }));
    expect(exg('shimmer3', SR_BOARD.EXG).available).toBe(true);
    expect(exg('shimmer3', SR_BOARD.EXG_UNIFIED).available).toBe(true);
    expect(exg('shimmer3r', SR_BOARD.EXG_UNIFIED).available).toBe(true);

    const sr37 = exg('shimmer3r', SR_BOARD.EXG);
    expect(sr37).toMatchObject({ available: false, gate: 'block' });
    expect(sr37.reason).toBe(
      'ExG needs an ECG/EMG board (SR37 or SR47 on a Shimmer3, SR47 on a Shimmer3R); ' +
        'this board reports SR37.',
    );
  });

  it('accepts either board before the generation is known', () => {
    expect(
      sensorAvailability('EXG', state({ generation: null, boardId: SR_BOARD.EXG })).available,
    ).toBe(true);
  });

  it('turns ExG off on a Shimmer3R with an SR37, as a hardware violation', () => {
    const check = checkSensorRules(
      state({
        generation: 'shimmer3r',
        boardId: SR_BOARD.EXG,
        enabledSensors: B.SENSOR_EXG1_24BIT | B.SENSOR_EXG2_24BIT | B.SENSOR_GYRO,
        expPower: 1,
      }),
    );
    expect(check.violations.map((v) => [v.kind, v.sensors])).toContainEqual(['hardware', ['EXG']]);
    expect(check.derivations.enabledSensors & EXG_ANY_MASK).toBe(0);
    expect(check.derivations.enabledSensors & B.SENSOR_GYRO).toBe(B.SENSOR_GYRO);
  });

  it('describes the boards the generation takes', () => {
    expect(describeSensorRules('EXG', 'shimmer3').boards).toEqual([37, 47]);
    expect(describeSensorRules('EXG', 'shimmer3r').boards).toEqual([47]);
    expect(describeSensorRules('EXG').boards).toEqual([37, 47]);
    expect(describeSensorRules('EXG', 'shimmer3r').text).toMatch(/SR47 on a Shimmer3R/);
  });
});

describe('describeSensorRules', () => {
  it('describes GSR in the platform’s own vocabulary', () => {
    const s3r = describeSensorRules('SENSOR_GSR', 'shimmer3r');
    expect(s3r.text).toMatch(/GSR — bitmap 0x000004/);
    expect(s3r.text).toMatch(/Internal ADC A3 \(the firmware unticks it\)/);
    expect(s3r.text).toMatch(/Turns expansion-board power on/);
    expect(s3r.text).toMatch(/Needs a GSR\+ board/);
    expect(s3r.requiresExpPower).toBe(true);

    const s3 = describeSensorRules('SENSOR_GSR', 'shimmer3');
    expect(s3.text).toMatch(/Internal ADC A1 \(the firmware unticks it\)/);
  });

  it('names an ADC line per generation', () => {
    expect(sensorRuleLabel('SENSOR_INT_A3', 'shimmer3')).toBe('Internal ADC A1');
    expect(sensorRuleLabel('SENSOR_INT_A3', 'shimmer3r')).toBe('Internal ADC A3');
    // With no generation known, neither name is guessed at.
    expect(sensorRuleLabel('SENSOR_INT_A3')).toMatch(/Internal ADC A3.*Shimmer3/);
  });

  it('says nothing about conflicts or power for a plain inertial sensor', () => {
    const d = describeSensorRules('SENSOR_GYRO', 'shimmer3r');
    expect(d.conflicts).toEqual([]);
    expect(d.requiresExpPower).toBe(false);
    expect(d.boards).toBeNull();
    expect(d.text).not.toMatch(/Cannot be enabled/);
  });

  it('rejects an unknown key', () => {
    expect(() => describeSensorRules('NOPE' as SensorRuleKey)).toThrow(RangeError);
  });
});
