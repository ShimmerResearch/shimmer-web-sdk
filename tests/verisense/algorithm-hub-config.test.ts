import { describe, it, expect } from 'vitest';
import {
  createBlankVerisenseOperationalConfig,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  resolveVerisenseSensorRateFieldKey,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  VERISENSE_SENSOR_ENABLE_FIELDS,
  VERISENSE_SENSOR_RATE_DEFAULT_GROUPS,
  VERISENSE_PPG_ENABLE_KEYS,
  VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW,
  verisensePpgNeedsAlgorithmHub,
  checkVerisenseAlgorithmHubConfig,
  expectedVerisenseStreamSensorIdsFromConfig,
  type VerisenseOperationalField,
} from '../../src/devices/verisense/operationalConfig.js';

// DEV-1611: ticking Algorithm Hub must give a configuration that streams, and
// a second-gen Pulse+ needs the algorithm running for PPG on today's firmware
// (DEV-1610).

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

function isEnabled(op: Uint8Array, key: string): boolean {
  const f = VERISENSE_SENSOR_ENABLE_FIELDS.find((e) => e.key === key)!;
  return ((op[f.index] >> f.shift) & 1) === 1;
}

/** What an editor does with VERISENSE_SENSOR_RATE_DEFAULT_GROUPS when an
 * enable changes (the documented rule, as the Device Console runs it): seed
 * `on` only where the field holds `off`, and write `off` once every enable in
 * the group is clear. */
function tick(op: Uint8Array, enableKey: string, on: boolean): void {
  setEnable(op, enableKey, on);
  for (const group of VERISENSE_SENSOR_RATE_DEFAULT_GROUPS) {
    if (!group.enableKeys.includes(enableKey)) continue;
    const anyOn = group.enableKeys.some((k) => isEnabled(op, k));
    for (const f of group.fields) {
      const key = resolveVerisenseSensorRateFieldKey(f, 'dsv')!;
      if (anyOn) {
        if (read(op, key) === f.off) write(op, key, f.on);
      } else {
        write(op, key, f.off);
      }
    }
  }
}

const SR68_10 = { revHwMajor: 68, revHwMinor: 10, revHwInternal: 0 };
const SR68_9 = { revHwMajor: 68, revHwMinor: 9, revHwInternal: 0 };
const V2_01_005 = { major: 2, minor: 1, internal: 5 };

describe('ticking Algorithm Hub (DEV-1611)', () => {
  it('on a blank config gives WHRM, report mode Basic and AEC on', () => {
    const op = createBlankVerisenseOperationalConfig();
    expect(read(op, 'ALGO_REPORT_MODE')).toBe(0); // what a blank config holds
    tick(op, 'ALGO_HUB_EN', true);
    expect(read(op, 'ALGO_OP_MODE')).toBe(1);
    expect(read(op, 'ALGO_REPORT_MODE')).toBe(1);
    expect(read(op, 'ALGO_AEC_ENABLE')).toBe(1);
    expect(checkVerisenseAlgorithmHubConfig(op, { hardware: SR68_10 })).toEqual([]);
  });

  it('keeps a mode the user chose', () => {
    const op = createBlankVerisenseOperationalConfig();
    write(op, 'ALGO_OP_MODE', 4); // HRV
    write(op, 'ALGO_REPORT_MODE', 2); // Extended
    tick(op, 'ALGO_HUB_EN', true);
    expect(read(op, 'ALGO_OP_MODE')).toBe(4);
    expect(read(op, 'ALGO_REPORT_MODE')).toBe(2);
    expect(read(op, 'ALGO_AEC_ENABLE')).toBe(1);
  });

  it('leaves the report period alone (it shares byte 79 with the mode)', () => {
    const op = createBlankVerisenseOperationalConfig();
    write(op, 'ALGO_REPORT_PERIOD', 5);
    tick(op, 'ALGO_HUB_EN', true);
    expect(read(op, 'ALGO_REPORT_PERIOD')).toBe(5);
    expect(read(op, 'ALGO_REPORT_MODE')).toBe(1);
  });

  it('clears all three when unticked', () => {
    const op = createBlankVerisenseOperationalConfig();
    tick(op, 'ALGO_HUB_EN', true);
    tick(op, 'ALGO_HUB_EN', false);
    expect(read(op, 'ALGO_OP_MODE')).toBe(0);
    expect(read(op, 'ALGO_REPORT_MODE')).toBe(0);
    expect(read(op, 'ALGO_AEC_ENABLE')).toBe(0);
  });

  it('lists report mode 0 as an option, so a blank config shows what it holds', () => {
    const options = field('ALGO_REPORT_MODE').options!;
    expect(options.map(([v]) => v)).toEqual([0, 1, 2]);
    expect(options[0][1]).toMatch(/no samples/i);
  });

  it('streams PPG and the algorithm from PPG + Algorithm Hub alone', () => {
    const op = createBlankVerisenseOperationalConfig();
    tick(op, 'PPG_GREEN_EN', true);
    tick(op, 'ALGO_HUB_EN', true);
    const ids = expectedVerisenseStreamSensorIdsFromConfig(op, { secondGeneration: true });
    expect([...ids].sort()).toEqual([4, 8]);
    expect(
      checkVerisenseAlgorithmHubConfig(op, { hardware: SR68_10, firmware: V2_01_005 }),
    ).toEqual([]);
  });
});

describe('verisensePpgNeedsAlgorithmHub', () => {
  it('is true on SR68-9 and SR68-10 up to v2.01.005, and with the version unknown', () => {
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, V2_01_005)).toBe(true);
    expect(verisensePpgNeedsAlgorithmHub(SR68_9, V2_01_005)).toBe(true);
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, { major: 2, minor: 0, internal: 9 })).toBe(true);
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, null)).toBe(true);
  });

  it('holds for every version while no release has the fix', () => {
    expect(VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW).toBeNull();
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, { major: 9, minor: 9, internal: 9 })).toBe(true);
  });

  it('follows the firmware version once a fixed release is named', () => {
    const fixed = { major: 2, minor: 1, internal: 6 };
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, V2_01_005, fixed)).toBe(true);
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, fixed, fixed)).toBe(false);
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, { major: 2, minor: 2, internal: 0 }, fixed)).toBe(
      false,
    );
    expect(verisensePpgNeedsAlgorithmHub(SR68_10, null, fixed)).toBe(true);
  });

  it('is false on boards without the hub, and when the hardware is unknown', () => {
    // First-gen Pulse+ (direct MAX86xxx), second-gen IMU, GSR+, PPG.
    for (const [major, minor] of [
      [68, 8],
      [68, 1],
      [61, 5],
      [61, 6],
      [62, 0],
      [63, 0],
    ]) {
      expect(
        verisensePpgNeedsAlgorithmHub(
          { revHwMajor: major, revHwMinor: minor, revHwInternal: 0 },
          V2_01_005,
        ),
        `SR${major}-${minor}`,
      ).toBe(false);
    }
    expect(verisensePpgNeedsAlgorithmHub(null, V2_01_005)).toBe(false);
    expect(verisensePpgNeedsAlgorithmHub({ revHwMajor: 255, revHwMinor: 255 }, V2_01_005)).toBe(
      false,
    );
  });
});

describe('checkVerisenseAlgorithmHubConfig', () => {
  const codes = (op: Uint8Array, ctx: Parameters<typeof checkVerisenseAlgorithmHubConfig>[1]) =>
    checkVerisenseAlgorithmHubConfig(op, ctx).map((i) => i.code);

  it('warns that PPG will be empty without the hub on SR68-10 v2.01.005', () => {
    for (const key of VERISENSE_PPG_ENABLE_KEYS) {
      const op = createBlankVerisenseOperationalConfig();
      setEnable(op, key, true);
      const issues = checkVerisenseAlgorithmHubConfig(op, {
        hardware: SR68_10,
        firmware: V2_01_005,
      });
      expect(
        issues.map((i) => i.code),
        key,
      ).toEqual(['ppg-without-algorithm-hub']);
      expect(issues[0].message).toMatch(/PPG will be empty/);
    }
  });

  it('does not warn about PPG on a fixed firmware or a board without the hub', () => {
    const op = createBlankVerisenseOperationalConfig();
    setEnable(op, 'PPG_RED_EN', true);
    expect(codes(op, { hardware: { revHwMajor: 68, revHwMinor: 8, revHwInternal: 0 } })).toEqual(
      [],
    );
    expect(codes(op, { hardware: null })).toEqual([]);
  });

  it('flags the hub on with report mode 0 and AEC off (the bench config, 29 Nov)', () => {
    const op = createBlankVerisenseOperationalConfig();
    setEnable(op, 'PPG_GREEN_EN', true);
    setEnable(op, 'ALGO_HUB_EN', true);
    write(op, 'ALGO_OP_MODE', 1);
    expect(codes(op, { hardware: SR68_10, firmware: V2_01_005 })).toEqual([
      'algorithm-report-mode-off',
      'algorithm-aec-off',
    ]);
    write(op, 'ALGO_REPORT_MODE', 1);
    expect(codes(op, { hardware: SR68_10 })).toEqual(['algorithm-aec-off']);
    write(op, 'ALGO_AEC_ENABLE', 1);
    expect(codes(op, { hardware: SR68_10 })).toEqual([]);
  });

  it('checks the hub settings from the bytes alone when the hardware is unknown', () => {
    const op = createBlankVerisenseOperationalConfig();
    setEnable(op, 'ALGO_HUB_EN', true);
    expect(codes(op, {})).toEqual(['algorithm-report-mode-off', 'algorithm-aec-off']);
  });

  it('says nothing for a board known to have no hub', () => {
    const op = createBlankVerisenseOperationalConfig();
    setEnable(op, 'ALGO_HUB_EN', true);
    setEnable(op, 'PPG_GREEN_EN', true);
    expect(codes(op, { hardware: { revHwMajor: 61, revHwMinor: 5, revHwInternal: 0 } })).toEqual(
      [],
    );
  });

  it('stays quiet about what a fixed firmware handles itself (DEV-1610)', () => {
    const fixed = { major: 2, minor: 1, internal: 6 };
    const op = createBlankVerisenseOperationalConfig();
    setEnable(op, 'PPG_GREEN_EN', true);
    setEnable(op, 'ALGO_HUB_EN', true);
    write(op, 'ALGO_OP_MODE', 1); // report mode 0, AEC off
    // The fixed release: report mode 0 is never sent, AEC is on with PPG.
    expect(codes(op, { hardware: SR68_10, firmware: fixed, fixedFrom: fixed })).toEqual([]);
    // Before it, both still apply.
    expect(codes(op, { hardware: SR68_10, firmware: V2_01_005, fixedFrom: fixed })).toEqual([
      'algorithm-report-mode-off',
      'algorithm-aec-off',
    ]);
    // Without PPG, nothing turns AEC on for the algorithm.
    setEnable(op, 'PPG_GREEN_EN', false);
    expect(codes(op, { hardware: SR68_10, firmware: fixed, fixedFrom: fixed })).toEqual([
      'algorithm-aec-off',
    ]);
    // And PPG alone needs no hub there.
    const ppgOnly = createBlankVerisenseOperationalConfig();
    setEnable(ppgOnly, 'PPG_RED_EN', true);
    expect(codes(ppgOnly, { hardware: SR68_10, firmware: fixed, fixedFrom: fixed })).toEqual([]);
  });

  it('returns nothing for an empty or short config', () => {
    expect(checkVerisenseAlgorithmHubConfig(null)).toEqual([]);
    expect(checkVerisenseAlgorithmHubConfig(new Uint8Array(10))).toEqual([]);
  });
});
