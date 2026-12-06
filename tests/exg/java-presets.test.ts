/**
 * The ExG presets against the Java driver's own output (DEV-1607).
 *
 * tests/fixtures/java_exg_presets.txt holds what Shimmer-Java-Android-API writes
 * when each preset's sensor is enabled, at every sampling-rate divider, on six
 * recorded boards (see the fixture's header). Every row is checked here: the
 * twenty ExG register bytes and the enabled-sensors bitmap the SDK produces must
 * be the driver's, byte for byte.
 *
 * CONFIG1's data-rate bits and chip 1 CONFIG2's oscillator-clock bit are not
 * fixed bytes in either implementation: both derive them from the sampling rate
 * and the board. So the SDK is given what the driver had — the rate the divider
 * gives, the hardware id and the board — and its derivation is compared, not a
 * constant.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  applyExgPreset,
  exgRateSettingFromFreq,
  exgResolutionFromSensors,
  detectExgPreset,
  EXG_PRESET_ARRAYS,
  type ApplicableExgPreset,
  type ExgApplyBoard,
} from '../../src/devices/exg/index.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/java_exg_presets.txt', import.meta.url));

interface Board {
  hardwareVersion: number;
  board: ExgApplyBoard;
  /** Whether the driver joins the two chips' clocks on this board. */
  clocksJoined: boolean;
}

/** The recorded boards, from the fixture's header. */
const DEVICES: Record<string, Board> = {
  shimmer3_exg: { hardwareVersion: 3, board: { boardId: 47, boardRev: 4 }, clocksJoined: true },
  shimmer3_exg_rev3: {
    hardwareVersion: 3,
    board: { boardId: 47, boardRev: 3 },
    clocksJoined: false,
  },
  shimmer3_sr37: { hardwareVersion: 3, board: { boardId: 37, boardRev: 2 }, clocksJoined: false },
  shimmer3_exg_emg16: {
    hardwareVersion: 3,
    board: { boardId: 47, boardRev: 4 },
    clocksJoined: true,
  },
  shimmer3r_exg: { hardwareVersion: 10, board: { boardId: 47, boardRev: 8 }, clocksJoined: true },
  shimmer3r_exg_resp16: {
    hardwareVersion: 10,
    board: { boardId: 47, boardRev: 8 },
    clocksJoined: true,
  },
};

/** The driver's sensor names for this SDK's presets. */
const SENSORS: Record<string, ApplicableExgPreset | 'custom'> = {
  ecg: 'ecg',
  emg: 'emg',
  exg_test: 'test-signal',
  exg_respiration: 'respiration',
  exg_three_unipolar: 'three-unipolar',
  exg_custom: 'custom',
};

interface Config {
  divider: number;
  enabledSensors: number;
  exg1: number[];
  exg2: number[];
}

function parseConfig(hex: string, divider?: number): Config {
  const b = Array.from({ length: hex.length / 2 }, (_, i) =>
    parseInt(hex.slice(i * 2, i * 2 + 2), 16),
  );
  return {
    divider: divider ?? b[0] | (b[1] << 8),
    enabledSensors: (b[3] | (b[4] << 8) | (b[5] << 16)) >>> 0,
    exg1: b.slice(10, 20),
    exg2: b.slice(20, 30),
  };
}

interface Row {
  device: string;
  sensor: string;
  preset: ApplicableExgPreset | 'custom';
  java: Config;
  /** The same device after the sensor was turned off: its bitmap without ExG. */
  off: Config;
}

function loadRows(): Row[] {
  const lines = readFileSync(FIXTURE, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'));
  const off = new Map<string, Config>();
  for (const l of lines) {
    const [kind, device, sensor, hex] = l.split(' ');
    if (kind === 'OFF') off.set(`${device} ${sensor}`, parseConfig(hex));
  }
  const rows: Row[] = [];
  for (const l of lines) {
    const [kind, device, sensor, divider, hex] = l.split(' ');
    if (kind !== 'PRESET') continue;
    const offConfig = off.get(`${device} ${sensor}`);
    if (!offConfig) throw new Error(`no OFF line for ${device} ${sensor}`);
    rows.push({
      device,
      sensor,
      preset: SENSORS[sensor],
      java: parseConfig(hex, Number(divider)),
      off: offConfig,
    });
  }
  return rows;
}

const ROWS = loadRows();
const hex = (a: ArrayLike<number>): string =>
  Array.from(a, (v) => v.toString(16).padStart(2, '0')).join(' ');

describe('the fixture', () => {
  it('covers every device and every preset this SDK has, at every divider', () => {
    // 6 boards x 6 presets x 16 dividers, less SR37's respiration (see the fixture's header).
    expect(ROWS.length).toBe(6 * 6 * 16 - 16);
    for (const r of ROWS) {
      expect(DEVICES[r.device], r.device).toBeDefined();
      expect(r.preset, r.sensor).toBeDefined();
    }
  });
});

describe('applyExgPreset writes what the Java driver writes', () => {
  const applicable = ROWS.filter((r) => r.preset !== 'custom');

  it.each(applicable.map((r) => [r.device, r.sensor, r.java.divider, r] as const))(
    '%s %s at divider %i',
    (device, _sensor, _divider, row) => {
      const d = DEVICES[device];
      const resolution = exgResolutionFromSensors(row.java.enabledSensors);
      expect(resolution).not.toBeNull();
      const out = applyExgPreset(
        {
          exg1: Uint8Array.from(row.off.exg1),
          exg2: Uint8Array.from(row.off.exg2),
          enabledSensors: row.off.enabledSensors,
          samplingRateHz: 32768 / row.java.divider,
          hardwareVersion: d.hardwareVersion,
          expansionBoard: d.board,
        },
        row.preset as ApplicableExgPreset,
        resolution!,
      );
      expect(hex(out.exg1)).toBe(hex(row.java.exg1));
      expect(hex(out.exg2)).toBe(hex(row.java.exg2));
      expect(out.enabledSensors.toString(16)).toBe(row.java.enabledSensors.toString(16));
      expect(detectExgPreset(out.exg1, out.exg2, out.enabledSensors)).toBe(row.preset);
    },
  );

  it('matches on a Shimmer3R without the board, which can only be SR47', () => {
    for (const row of applicable.filter((r) => DEVICES[r.device].hardwareVersion === 10)) {
      const out = applyExgPreset(
        {
          exg1: Uint8Array.from(row.off.exg1),
          exg2: Uint8Array.from(row.off.exg2),
          enabledSensors: row.off.enabledSensors,
          samplingRateHz: 32768 / row.java.divider,
          hardwareVersion: 10,
        },
        row.preset as ApplicableExgPreset,
        exgResolutionFromSensors(row.java.enabledSensors)!,
      );
      expect(hex(out.exg1)).toBe(hex(row.java.exg1));
      expect(hex(out.exg2)).toBe(hex(row.java.exg2));
    }
  });

  it('on a Shimmer3 without the board, keeps the oscillator-clock bit the device holds', () => {
    // The driver decides the bit from the board revision. Without the board the
    // SDK cannot, so a device that already holds the driver's bit keeps it.
    for (const row of applicable.filter((r) => DEVICES[r.device].hardwareVersion === 3)) {
      const held = Uint8Array.from(row.off.exg1);
      held[1] = (held[1] & ~0x08) | (row.java.exg1[1] & 0x08);
      const out = applyExgPreset(
        {
          exg1: held,
          exg2: Uint8Array.from(row.off.exg2),
          enabledSensors: row.off.enabledSensors,
          samplingRateHz: 32768 / row.java.divider,
          hardwareVersion: 3,
        },
        row.preset as ApplicableExgPreset,
        exgResolutionFromSensors(row.java.enabledSensors)!,
      );
      expect(hex(out.exg1)).toBe(hex(row.java.exg1));
      expect(hex(out.exg2)).toBe(hex(row.java.exg2));
    }
  });
});

describe('EXG_PRESET_ARRAYS.custom is what the Java driver writes', () => {
  // 'custom' is detect-only in this SDK (applyExgPreset does not take it), so its
  // array is compared with the driver's output with the two derived fields put
  // in as the driver derives them.
  const custom = ROWS.filter((r) => r.preset === 'custom');

  it.each(custom.map((r) => [r.device, r.java.divider, r] as const))(
    '%s at divider %i',
    (device, _divider, row) => {
      const rate = exgRateSettingFromFreq(32768 / row.java.divider);
      const exg1 = [...EXG_PRESET_ARRAYS.custom.exg1];
      const exg2 = [...EXG_PRESET_ARRAYS.custom.exg2];
      exg1[0] = (exg1[0] & ~0x07) | rate;
      exg2[0] = (exg2[0] & ~0x07) | rate;
      if (DEVICES[device].clocksJoined) exg1[1] |= 0x08;
      expect(hex(exg1)).toBe(hex(row.java.exg1));
      expect(hex(exg2)).toBe(hex(row.java.exg2));
    },
  );
});

describe('the gains each preset sets (ShimmerObject setExGGainSetting)', () => {
  // PGA gain is CHnSET bits 6:4: 0 = 6, 1 = 1, 4 = 4, 6 = 12.
  const gainCode = (b: number) => (b >> 4) & 0x07;
  const cases: Array<[keyof typeof EXG_PRESET_ARRAYS, number]> = [
    ['ecg', 4],
    ['emg', 6],
    ['test-signal', 1],
    ['respiration', 4],
    ['three-unipolar', 4],
    ['custom', 4],
  ];
  it.each(cases)('%s: all four channels at gain code %i', (preset, code) => {
    const { exg1, exg2 } = EXG_PRESET_ARRAYS[preset];
    expect([exg1[3], exg1[4], exg2[3], exg2[4]].map(gainCode)).toEqual([code, code, code, code]);
  });
});
