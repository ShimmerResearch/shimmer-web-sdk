import { describe, expect, it } from 'vitest';
import {
  DERIVED_PPG_BIT,
  PPG_DEFAULT_INPUT,
  PPG_INPUT_KEYS,
  SR_BOARD,
  applyExpansionPowerRule,
  applySensorToggle,
  checkSensorRules,
  deriveExpPower,
  describeSensorRules,
  requiresExpansionPower,
  sensorAvailability,
  sensorConflicts,
  sensorRuleLabel,
  sensorRuleStateFromImage,
  type SensorRuleKey,
  type SensorRuleState,
} from '../../src/devices/shimmer3/sensorRules.js';
import { SensorBitmapShimmer3 } from '../../src/devices/shimmer3r/SensorBitmap.js';
import { INFOMEM_SIZE, resolveInfoMemLayout } from '../../src/devices/infomem/index.js';
import { CTX } from '../infomem/fixtures.js';

/*
 * DEV-1799 items 5 and 6: each internal ADC line on the boards the Java driver
 * lists for it, the GSR+ board's PPG as a sensor of its own, and the expansion
 * power re-derived from an image. The board lists are shimmer-host-core's
 * `sensor_rules.rs`, which follows `SensorADC`, `SensorPPG` and
 * `ShimmerDevice.isVerCompatibleWithAnyOf`.
 */

const B = SensorBitmapShimmer3;
const PPG = BigInt(DERIVED_PPG_BIT);

const state = (over: Partial<SensorRuleState> = {}): SensorRuleState => ({
  enabledSensors: 0,
  generation: 'shimmer3r',
  expPower: 0,
  boardId: null,
  ...over,
});

const ALL_BOARDS = [
  SR_BOARD.BRIDGE_AMP,
  SR_BOARD.BRIDGE_AMP_UNIFIED,
  SR_BOARD.GSR,
  SR_BOARD.GSR_UNIFIED,
  SR_BOARD.EXG,
  SR_BOARD.EXG_UNIFIED,
  SR_BOARD.PROTO3_MINI,
  SR_BOARD.PROTO3_DELUXE,
  SR_BOARD.ACCEL_200G,
  SR_BOARD.IMU,
];

/** The boards a key is available on, for a generation, at revision 3 where one is given. */
function boardsWith(key: SensorRuleKey, generation: 'shimmer3' | 'shimmer3r'): number[] {
  return ALL_BOARDS.filter(
    (boardId) => sensorAvailability(key, state({ generation, boardId, boardRev: 3 })).available,
  ).sort((a, b) => a - b);
}

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

describe('internal ADC lines and the PPG, board by board (DEV-1799)', () => {
  it("Shimmer3: each line on Java's list for it", () => {
    // Shimmer3 A1, A12, A13 and A14 are SENSOR_INT_A3, A0, A1 and A2 here.
    expect(boardsWith('SENSOR_INT_A3', 'shimmer3')).toEqual(sorted([36, 38]));
    expect(boardsWith('SENSOR_INT_A0', 'shimmer3')).toEqual(sorted([36, 38, 14, 48, 44]));
    expect(boardsWith('SENSOR_INT_A1', 'shimmer3')).toEqual(sorted([36, 38, 14, 48, 44]));
    expect(boardsWith('SENSOR_INT_A2', 'shimmer3')).toEqual(sorted([36, 38, 44]));
    expect(boardsWith('PPG', 'shimmer3')).toEqual(sorted([14, 48]));
  });

  it("Shimmer3R: each line on Java's list for it", () => {
    expect(boardsWith('SENSOR_INT_A3', 'shimmer3r')).toEqual(sorted([38, 44]));
    expect(boardsWith('SENSOR_INT_A0', 'shimmer3r')).toEqual(sorted([38, 14, 48, 44]));
    expect(boardsWith('SENSOR_INT_A1', 'shimmer3r')).toEqual(sorted([38, 14, 48, 44]));
    expect(boardsWith('SENSOR_INT_A2', 'shimmer3r')).toEqual(sorted([38, 44]));
    expect(boardsWith('PPG', 'shimmer3r')).toEqual(sorted([14, 48]));
  });

  it('no Shimmer3R A2 or A3 on a GSR+ board, which uses the lines itself', () => {
    for (const boardId of [SR_BOARD.GSR, SR_BOARD.GSR_UNIFIED]) {
      for (const key of ['SENSOR_INT_A2', 'SENSOR_INT_A3'] as SensorRuleKey[]) {
        const a = sensorAvailability(key, state({ boardId, boardRev: 3 }));
        expect(a, `${key} on SR${boardId}`).toMatchObject({ available: false, gate: 'block' });
      }
    }
  });

  it('no A0 or A1 on an ExG or bridge-amplifier board, on either generation', () => {
    for (const generation of ['shimmer3', 'shimmer3r'] as const) {
      for (const boardId of [
        SR_BOARD.EXG,
        SR_BOARD.EXG_UNIFIED,
        SR_BOARD.BRIDGE_AMP,
        SR_BOARD.BRIDGE_AMP_UNIFIED,
      ]) {
        for (const key of ['SENSOR_INT_A0', 'SENSOR_INT_A1'] as SensorRuleKey[]) {
          const a = sensorAvailability(key, state({ generation, boardId, boardRev: 3 }));
          expect(a.available, `${generation} ${key} on SR${boardId}`).toBe(false);
        }
      }
    }
  });

  it('Shimmer3R: SR38 and SR48 from revision 3, SR14 at any revision', () => {
    const at = (key: SensorRuleKey, boardId: number, boardRev: number) =>
      sensorAvailability(key, state({ boardId, boardRev })).available;
    expect(at('SENSOR_INT_A0', SR_BOARD.GSR_UNIFIED, 2)).toBe(false);
    expect(at('SENSOR_INT_A0', SR_BOARD.GSR_UNIFIED, 3)).toBe(true);
    expect(at('SENSOR_INT_A3', SR_BOARD.PROTO3_DELUXE, 2)).toBe(false);
    expect(at('SENSOR_INT_A3', SR_BOARD.PROTO3_DELUXE, 3)).toBe(true);
    expect(at('PPG', SR_BOARD.GSR_UNIFIED, 2)).toBe(false);
    expect(at('PPG', SR_BOARD.GSR_UNIFIED, 3)).toBe(true);
    expect(at('PPG', SR_BOARD.GSR, 0)).toBe(true);
    // A Shimmer3 takes them at any revision.
    expect(
      sensorAvailability(
        'SENSOR_INT_A0',
        state({ generation: 'shimmer3', boardId: 48, boardRev: 0 }),
      ).available,
    ).toBe(true);
  });
});

describe('the PPG as a sensor (DEV-1799)', () => {
  const gsrPlus = (over: Partial<SensorRuleState> = {}) =>
    state({ boardId: SR_BOARD.GSR_UNIFIED, boardRev: 3, ...over });

  it('is labelled, described and needs the expansion rail', () => {
    expect(sensorRuleLabel('PPG', 'shimmer3r')).toBe('PPG');
    expect(requiresExpansionPower('PPG')).toBe(true);
    const d = describeSensorRules('PPG', 'shimmer3r');
    expect(d.text).toMatch(/derived-sensor bit 0x04/);
    expect(d.boards).toEqual([SR_BOARD.GSR, SR_BOARD.GSR_UNIFIED]);
    expect(PPG_INPUT_KEYS).toEqual(['SENSOR_INT_A0', 'SENSOR_INT_A1']);
    expect(PPG_DEFAULT_INPUT).toBe('SENSOR_INT_A1');
  });

  it('cannot go with the other ADC lines, ExG or the bridge amplifier, but can with GSR', () => {
    const others = sensorConflicts('PPG')
      .map((c) => c.key)
      .sort();
    expect(others).toEqual(
      [
        'EXG',
        'SENSOR_BRIDGE_AMP',
        'SENSOR_INT_A0',
        'SENSOR_INT_A1',
        'SENSOR_INT_A2',
        'SENSOR_INT_A3',
      ].sort(),
    );
    expect(others).not.toContain('SENSOR_GSR');
  });

  it('turned on: sets its derived bit and A13, clears what it cannot go with, powers the rail', () => {
    const r = applySensorToggle(
      gsrPlus({ enabledSensors: B.SENSOR_GSR | B.SENSOR_INT_A0 | B.SENSOR_INT_A2 }),
      'PPG',
      true,
    );
    expect(r.derivedSensors & PPG).toBe(PPG);
    expect(r.enabledSensors).toBe(B.SENSOR_GSR | B.SENSOR_INT_A1);
    expect(r.expPower).toBe(1);
    expect(r.changes.map((c) => c.key).sort()).toEqual(
      ['SENSOR_INT_A0', 'SENSOR_INT_A2', 'expPower'].sort(),
    );
  });

  it('turned on again keeps the input it is on', () => {
    const r = applySensorToggle(
      gsrPlus({ enabledSensors: B.SENSOR_INT_A0, derivedSensors: PPG, expPower: 1 }),
      'PPG',
      true,
    );
    expect(r.enabledSensors).toBe(B.SENSOR_INT_A0);
    expect(r.derivedSensors).toBe(PPG);
  });

  it('turned off: clears its derived bit and its input, and the rail with nothing else on', () => {
    const r = applySensorToggle(
      gsrPlus({ enabledSensors: B.SENSOR_INT_A1, derivedSensors: PPG | 0x100n, expPower: 1 }),
      'PPG',
      false,
    );
    expect(r.enabledSensors).toBe(0);
    // Other derived bits stand.
    expect(r.derivedSensors).toBe(0x100n);
    expect(r.expPower).toBe(0);
  });

  it('unticking the ADC line it sits on does nothing', () => {
    const s = gsrPlus({ enabledSensors: B.SENSOR_INT_A1, derivedSensors: PPG, expPower: 1 });
    const r = applySensorToggle(s, 'SENSOR_INT_A1', false);
    expect(r.enabledSensors).toBe(B.SENSOR_INT_A1);
    expect(r.derivedSensors).toBe(PPG);
    expect(r.changes).toEqual([]);
  });

  it('ticking another ADC line turns it off', () => {
    const s = gsrPlus({ enabledSensors: B.SENSOR_INT_A1, derivedSensors: PPG, expPower: 1 });
    const r = applySensorToggle(s, 'SENSOR_INT_A0', true);
    expect(r.enabledSensors).toBe(B.SENSOR_INT_A0);
    expect(r.derivedSensors).toBe(0n);
    expect(r.changes.some((c) => c.key === 'PPG' && c.to === 0)).toBe(true);
  });

  it('is not an internal ADC to the rule check, so it breaks no ADC rule on a GSR+ board', () => {
    const check = checkSensorRules(
      gsrPlus({ enabledSensors: B.SENSOR_GSR | B.SENSOR_INT_A1, derivedSensors: PPG, expPower: 1 }),
    );
    expect(check.violations).toEqual([]);
    expect(check.derivations).toMatchObject({
      enabledSensors: B.SENSOR_GSR | B.SENSOR_INT_A1,
      derivedSensors: PPG,
      expPower: 1,
    });
  });

  it('is dropped, input and all, on a board without it', () => {
    const check = checkSensorRules(
      state({
        boardId: SR_BOARD.EXG_UNIFIED,
        boardRev: 3,
        enabledSensors: B.SENSOR_INT_A1,
        derivedSensors: PPG,
        expPower: 1,
      }),
    );
    expect(check.violations.some((v) => v.kind === 'hardware' && v.sensors.includes('PPG'))).toBe(
      true,
    );
    expect(check.derivations.enabledSensors & B.SENSOR_INT_A1).toBe(0);
    expect(check.derivations.derivedSensors & PPG).toBe(0n);
  });

  it('puts the rail on, where its input alone would leave it as set', () => {
    expect(deriveExpPower(B.SENSOR_INT_A1, false, 0, PPG)).toBe(1);
    expect(deriveExpPower(B.SENSOR_INT_A1, false, 0)).toBe(0);
    expect(deriveExpPower(B.SENSOR_INT_A1, false, 1)).toBe(1);
    expect(deriveExpPower(B.SENSOR_INT_A1, false, null)).toBe(null);
    // The PPG bit without an input line is no PPG.
    expect(deriveExpPower(0, false, 1, PPG)).toBe(0);
  });
});

describe('applyExpansionPowerRule (DEV-1799)', () => {
  const L = resolveInfoMemLayout(CTX.shimmer3R);
  const bit = 0x01;

  function image(enabledSensors: number, expPower: 0 | 1, derived = 0): Uint8Array {
    const img = new Uint8Array(INFOMEM_SIZE);
    img[L.idxSensors0] = enabledSensors & 0xff;
    img[L.idxSensors1] = (enabledSensors >> 8) & 0xff;
    img[L.idxSensors2] = (enabledSensors >> 16) & 0xff;
    img[L.idxDerivedSensors0] = derived & 0xff;
    img[L.idxConfigSetupByte3] = 0xc0 | expPower; // range bits stand
    return img;
  }

  it('reads the rule state from an image', () => {
    const s = sensorRuleStateFromImage(image(B.SENSOR_GSR | B.SENSOR_INT_A2, 1, 0x04), L, {
      generation: 'shimmer3r',
      boardId: SR_BOARD.GSR_UNIFIED,
    });
    expect(s).toMatchObject({
      enabledSensors: B.SENSOR_GSR | B.SENSOR_INT_A2,
      derivedSensors: PPG,
      expPower: 1,
      generation: 'shimmer3r',
      boardId: SR_BOARD.GSR_UNIFIED,
    });
  });

  it('turns the rail on for GSR, the bridge amplifier, ExG or the PPG', () => {
    for (const [sensors, derived] of [
      [B.SENSOR_GSR, 0],
      [B.SENSOR_BRIDGE_AMP, 0],
      [B.SENSOR_EXG1_24BIT, 0],
      [B.SENSOR_INT_A1, 0x04],
    ] as const) {
      const img = image(sensors, 0, derived);
      expect(applyExpansionPowerRule(img, L)).toEqual([L.idxConfigSetupByte3]);
      expect(img[L.idxConfigSetupByte3]).toBe(0xc0 | bit);
    }
  });

  it('turns it off with nothing on that needs it', () => {
    const img = image(B.SENSOR_ACCEL_ALT, 1);
    expect(applyExpansionPowerRule(img, L)).toEqual([L.idxConfigSetupByte3]);
    expect(img[L.idxConfigSetupByte3]).toBe(0xc0);
  });

  it('leaves it as set while only an internal ADC line is on', () => {
    for (const expPower of [0, 1] as const) {
      const img = image(B.SENSOR_INT_A3, expPower);
      expect(applyExpansionPowerRule(img, L)).toEqual([]);
      expect(img[L.idxConfigSetupByte3]).toBe(0xc0 | expPower);
    }
  });

  it('changes nothing where the bit is already right', () => {
    expect(applyExpansionPowerRule(image(B.SENSOR_GSR, 1), L)).toEqual([]);
    expect(applyExpansionPowerRule(image(0, 0), L)).toEqual([]);
  });

  it('counts only what the board carries, given the hardware', () => {
    // GSR on an IMU-only unit: the driver turns it off, so the rail goes off.
    const img = image(B.SENSOR_GSR, 1);
    expect(
      applyExpansionPowerRule(img, L, { generation: 'shimmer3r', boardId: SR_BOARD.IMU }),
    ).toEqual([L.idxConfigSetupByte3]);
    expect(img[L.idxConfigSetupByte3] & bit).toBe(0);
    // Without the hardware, every enabled sensor counts.
    const img2 = image(B.SENSOR_GSR, 0);
    expect(applyExpansionPowerRule(img2, L)).toEqual([L.idxConfigSetupByte3]);
    expect(img2[L.idxConfigSetupByte3] & bit).toBe(bit);
  });

  it('works on a Shimmer3 image, the PPG on a GSR+ board', () => {
    const S3 = resolveInfoMemLayout(CTX.modernShimmer3);
    const img = new Uint8Array(INFOMEM_SIZE);
    img[S3.idxSensors1] = (B.SENSOR_INT_A0 >> 8) & 0xff;
    img[S3.idxDerivedSensors0] = DERIVED_PPG_BIT;
    expect(
      applyExpansionPowerRule(img, S3, { generation: 'shimmer3', boardId: SR_BOARD.GSR }),
    ).toEqual([S3.idxConfigSetupByte3]);
    expect(img[S3.idxConfigSetupByte3] & bit).toBe(bit);
  });
});
