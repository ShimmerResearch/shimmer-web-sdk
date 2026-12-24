import { describe, it, expect } from 'vitest';
import { SensorPPG } from '../../src/devices/verisense/sensors/SensorPPG.js';
import {
  VERISENSE_PPG_FW_CONTROL_BIT,
  VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ,
  VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS,
  VERISENSE_PPG_FW_CONTROL_MIN_FW,
  VERISENSE_PPG_SMP_AVE,
  VERISENSE_PPG_SR_HZ,
  decodeVerisensePpgFwControlHeader,
  supportsVerisensePpgFwControl,
  verisenseHubPpgFwControl,
  verisenseHubPpgRateHz,
  verisensePpgFwControlActive,
  verisensePpgFwControlRate,
} from '../../src/devices/verisense/hubPpg.js';
import {
  VERISENSE_OPERATIONAL_FIELD_GROUPS,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  VERISENSE_SENSOR_ENABLE_FIELDS,
  checkVerisenseAlgorithmHubConfig,
  createBlankVerisenseOperationalConfig,
  expectedVerisenseStreamSensorIdsFromConfig,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  type VerisenseOperationalField,
} from '../../src/devices/verisense/operationalConfig.js';
import {
  ASM_COMMAND,
  ASM_PROPERTY,
  OP_IDX,
  type AsmProperty,
} from '../../src/devices/verisense/constants.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import type { StreamPacket } from '../../src/devices/verisense/VerisenseTypes.js';
import {
  buildHeader,
  buildMessage,
  buildProductionConfigPayload,
  crc16_ccitt_false,
  STREAM_FRAME_HEADER,
} from '../../src/devices/verisense/protocol.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import * as sdk from '../../src/index.js';

// DEV-1624: the firmware-controlled Pulse+ PPG. GEN_CFG_3 (op byte 4) bit 7,
// PPG_FW_CONTROL, from firmware 2.2.0 on a second-generation Pulse+, with a
// green/IR/red channel enabled and ALGO_HUB_EN clear: the nRF runs the
// MAX86176 itself, with no algorithm (no id 8), at the first-generation rate,
// PPG_SR / SMP_AVE, stepped down to at most 200 Hz. Stored payloads record it
// in header byte 29 (a copy of GEN_CFG_3), the PPG_SR run and SMP_AVE in
// header bytes 21 and 22, and the LED drive in header bytes 23..27. The
// vectors are the host spec's: V1..V6 for the header, V7..V15 for the rate.

const u24 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];

const FW_2_2_0 = { major: 2, minor: 2, internal: 0 };
const FW_2_1_5 = { major: 2, minor: 1, internal: 5 };

const SR68_10 = { revHwMajor: 68, revHwMinor: 10, revHwInternal: 0 };
const SR68_9 = { revHwMajor: 68, revHwMinor: 9, revHwInternal: 0 };
const SR68_8 = { revHwMajor: 68, revHwMinor: 8, revHwInternal: 0 };
const SR61_6 = { revHwMajor: 61, revHwMinor: 6, revHwInternal: 0 };

const GREEN = 0x40;
const RED = 0x20;
const IR = 0x10;
const BLUE = 0x04;
const ALGO_HUB_EN = 0x20;

const field = (key: string) =>
  VERISENSE_OPERATIONAL_FIELD_SCHEMA.find((f) => f.key === key) as VerisenseOperationalField;
const read = (op: Uint8Array, key: string) => readVerisenseOperationalFieldValue(op, field(key));
const write = (op: Uint8Array, key: string, v: number) =>
  writeVerisenseOperationalFieldValue(op, field(key), v);

/** A blank v9 op config with GEN_CFG_3, the channel enables, PPG_SR and SMP_AVE set. */
function opWith(genCfg3: number, channels = GREEN | RED | IR, ppgSr = 0, smpAve = 0): Uint8Array {
  const op = createBlankVerisenseOperationalConfig();
  op[OP_IDX.GEN_CFG_1] = channels;
  op[OP_IDX.GEN_CFG_3] = genCfg3;
  op[OP_IDX.PPG_MODE_CONFIG2] = (ppgSr & 0x07) << 2;
  op[OP_IDX.PPG_FIFO_CONFIG] = (smpAve & 0x07) << 5;
  return op;
}

/** Not in the mode: no LED drive and no rate. */
const INACTIVE = { active: false, ledMa: null, rateHz: null };

/**
 * A stored payload header (from payload header byte 0, PAYLOAD_INDEX), 36 bytes
 * as firmware 2.0.4 and later write it, with the fields the rule reads.
 */
function header(opts: {
  fw: { major: number; minor: number; internal: number };
  byte29: number;
  leds?: readonly number[]; // bytes 23..27
  byte17?: number;
  byte21?: number; // PPG_MODE_CONFIG2: the PPG_SR run in bits 4..2
  byte22?: number; // PPG_FIFO_CONFIG: SMP_AVE in bits 7..5
  hw?: { major: number; minor: number };
}): Uint8Array {
  const h = new Uint8Array(36);
  h[6] = opts.fw.major;
  h[7] = opts.fw.minor;
  h[8] = opts.fw.internal & 0xff;
  h[9] = (opts.fw.internal >> 8) & 0xff;
  h[15] = opts.hw?.major ?? 68;
  h[16] = opts.hw?.minor ?? 10;
  h[17] = opts.byte17 ?? 0x70; // G, R and IR
  h[21] = opts.byte21 ?? 0;
  h[22] = opts.byte22 ?? 0;
  h.set(opts.leds ?? [0, 0, 0, 0, 0], 23);
  h[29] = opts.byte29;
  return h;
}

// V1..V6 leave header bytes 21 and 22 at 0: PPG_SR 50 Hz, SMP_AVE 1, so an
// active payload is 50 Hz (V8).
describe('payload header: the host spec vectors (DEV-1624)', () => {
  it('V1: 2.2.0, byte 29 0x82, 50 50 50 00 00: active, 10.0 mA each', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x82, leds: [0x50, 0x50, 0x50, 0x00, 0x00] }),
    );
    expect(r).toEqual({ active: true, ledMa: { GREEN: 10.0, IR: 10.0, RED: 10.0 }, rateHz: 50 });
  });

  it('V2: 2.2.0, byte 29 0x82, A0 00 A0 00 11: active, green 40.0, IR 0.0, red 40.0 mA', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x82, leds: [0xa0, 0x00, 0xa0, 0x00, 0x11] }),
    );
    expect(r).toEqual({ active: true, ledMa: { GREEN: 40.0, IR: 0.0, RED: 40.0 }, rateHz: 50 });
  });

  it('V3: 2.2.0, byte 29 0x82, FF FF FF 00 3F: active, 127.5 mA each', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x82, leds: [0xff, 0xff, 0xff, 0x00, 0x3f] }),
    );
    expect(r).toEqual({
      active: true,
      ledMa: { GREEN: 127.5, IR: 127.5, RED: 127.5 },
      rateHz: 50,
    });
  });

  it('V4: 2.2.0, byte 29 0xA2 (ALGO_HUB_EN set): not active, the algorithm wins', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0xa2, leds: [0, 0, 0, 0, 0] }),
    );
    expect(r).toEqual(INACTIVE);
  });

  it('V5: 2.1.5, byte 29 0x82, 50 50 50 00 00: not active, older firmware; drive not decoded', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_1_5, byte29: 0x82, leds: [0x50, 0x50, 0x50, 0x00, 0x00] }),
    );
    expect(r).toEqual(INACTIVE);
  });

  it('V6: 2.2.0, byte 29 0x82, header byte 17 0x00: not active, no PPG channel', () => {
    const r = decodeVerisensePpgFwControlHeader(header({ fw: FW_2_2_0, byte29: 0x82, byte17: 0 }));
    expect(r).toEqual(INACTIVE);
  });
});

describe('payload header: the rest of the rule', () => {
  const leds = [0x50, 0x50, 0x50, 0x00, 0x00];

  it('reads each range from its own bits of byte 27', () => {
    // Green range 3, IR range 1, red range 2: 0b10_01_11.
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x80, leds: [0x08, 0x08, 0x08, 0x00, 0x27] }),
    );
    expect(r.ledMa).toEqual({ GREEN: 4.0, IR: 2.0, RED: 3.0 });
    // Bits 7..6 of byte 27 are not a range.
    const high = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x80, leds: [0x08, 0x08, 0x08, 0x00, 0xc0] }),
    );
    expect(high.ledMa).toEqual({ GREEN: 1.0, IR: 1.0, RED: 1.0 });
  });

  it('any one of green, IR or red is enough; blue, GSR and ECG are not', () => {
    for (const ch of [GREEN, IR, RED]) {
      expect(
        decodeVerisensePpgFwControlHeader(header({ fw: FW_2_2_0, byte29: 0x80, byte17: ch, leds }))
          .active,
      ).toBe(true);
    }
    for (const other of [BLUE, 0x80 /* GSR */, 0x08 /* ECG */, 0x8c]) {
      expect(
        decodeVerisensePpgFwControlHeader(
          header({ fw: FW_2_2_0, byte29: 0x80, byte17: other, leds }),
        ),
      ).toEqual(INACTIVE);
    }
  });

  it('bit 7 clear is not active, whatever the other bits of byte 29', () => {
    for (const b29 of [0x00, 0x02, 0x1f, 0x5f, 0x7f]) {
      expect(
        decodeVerisensePpgFwControlHeader(header({ fw: FW_2_2_0, byte29: b29, leds })).active,
      ).toBe(false);
    }
  });

  it('keys on firmware 2.2.0, reading the internal version as u16 LE', () => {
    const active = (fw: { major: number; minor: number; internal: number }) =>
      decodeVerisensePpgFwControlHeader(header({ fw, byte29: 0x82, leds })).active;
    expect(active(FW_2_2_0)).toBe(true);
    expect(active({ major: 2, minor: 2, internal: 0x0102 })).toBe(true);
    expect(active({ major: 2, minor: 3, internal: 0 })).toBe(true);
    expect(active({ major: 3, minor: 0, internal: 0 })).toBe(true);
    expect(active({ major: 2, minor: 1, internal: 0xffff })).toBe(false);
    expect(active({ major: 1, minor: 4, internal: 24 })).toBe(false);
  });

  it('is never active off a second-generation Pulse+', () => {
    const on = (hw: { major: number; minor: number }) =>
      decodeVerisensePpgFwControlHeader(header({ fw: FW_2_2_0, byte29: 0x82, leds, hw }));
    expect(on({ major: 68, minor: 9 }).active).toBe(true);
    expect(on({ major: 68, minor: 10 }).active).toBe(true);
    // A first-gen Pulse+ keeps its own PPG settings in bytes 21..27.
    expect(on({ major: 68, minor: 8 })).toEqual(INACTIVE);
    expect(on({ major: 61, minor: 6 })).toEqual(INACTIVE);
    expect(on({ major: 0, minor: 0 })).toEqual(INACTIVE);
  });

  it('a header too short to hold byte 29, or none, is not active', () => {
    const full = header({ fw: FW_2_2_0, byte29: 0x82, leds });
    expect(decodeVerisensePpgFwControlHeader(full.subarray(0, 30)).active).toBe(true);
    expect(decodeVerisensePpgFwControlHeader(full.subarray(0, 29))).toEqual(INACTIVE);
    expect(decodeVerisensePpgFwControlHeader(null)).toEqual(INACTIVE);
    expect(decodeVerisensePpgFwControlHeader(Array.from(full)).active).toBe(true);
  });
});

describe('operational config: PPG_FW_CONTROL (byte 4 bit 7)', () => {
  it('is a bit field at GEN_CFG_3 shift 7, width 1, in the Algorithm Hub group', () => {
    expect(field('PPG_FW_CONTROL')).toMatchObject({
      key: 'PPG_FW_CONTROL',
      kind: 'bit',
      index: OP_IDX.GEN_CFG_3,
      shift: 7,
      width: 1,
    });
    expect(OP_IDX.GEN_CFG_3).toBe(4);
    expect(VERISENSE_PPG_FW_CONTROL_BIT).toBe(0x80);
    expect(
      VERISENSE_OPERATIONAL_FIELD_SCHEMA.filter((f) => f.key === 'PPG_FW_CONTROL'),
    ).toHaveLength(1);
    expect(VERISENSE_SENSOR_ENABLE_FIELDS.map((f) => f.key)).not.toContain('PPG_FW_CONTROL');
    const groups = VERISENSE_OPERATIONAL_FIELD_GROUPS.filter((g) =>
      g.keys.includes('PPG_FW_CONTROL'),
    );
    expect(groups.map((g) => g.id)).toEqual(['algo']);
  });

  it('spec: byte 4 = 0x82 reads PPG_FW_CONTROL 1, ALGO_HUB_EN 0, LED mode 2', () => {
    const op = opWith(0x82);
    expect(read(op, 'PPG_FW_CONTROL')).toBe(1);
    expect(read(op, 'LED_MODE')).toBe(2);
    const algoHub = VERISENSE_SENSOR_ENABLE_FIELDS.find((f) => f.key === 'ALGO_HUB_EN')!;
    expect((op[algoHub.index] >> algoHub.shift) & 1).toBe(0);
  });

  it('writing it preserves every other bit of byte 4', () => {
    const op = createBlankVerisenseOperationalConfig();
    for (let b = 0; b < 256; b++) {
      op[OP_IDX.GEN_CFG_3] = b;
      write(op, 'PPG_FW_CONTROL', 1);
      expect(op[OP_IDX.GEN_CFG_3]).toBe(b | 0x80);
      write(op, 'PPG_FW_CONTROL', 0);
      expect(op[OP_IDX.GEN_CFG_3]).toBe(b & 0x7f);
    }
  });

  it('writing the other byte-4 fields leaves it alone', () => {
    const op = opWith(0x80);
    write(op, 'LED_MODE', 2);
    write(op, 'MAG_EN', 1);
    expect(op[OP_IDX.GEN_CFG_3]).toBe(0x86);
    write(op, 'LED_MODE', 0);
    write(op, 'MAG_EN', 0);
    expect(op[OP_IDX.GEN_CFG_3]).toBe(0x80);
    expect(read(op, 'PPG_FW_CONTROL')).toBe(1);
  });

  it('round-trips the mode and its settings (bytes 61..64, 66, 71) through the schema', () => {
    // The console presets' first-generation values, which the mode reads.
    const settings: Array<[string, number, number]> = [
      ['PPG_FW_CONTROL', 1, OP_IDX.GEN_CFG_3],
      ['PPG_MA_DEFAULT', 40, 61],
      ['PPG_MA_MAX_RED_IR', 204, 62],
      ['PPG_MA_MAX_GREEN_BLUE', 204, 63],
      ['PPG_AGC_TARGET_PERCENT_OF_RANGE', 30, 64],
      ['PPG_MA_LED_PILOT', 10, 66],
      ['PROX_AGC_MODE', 2, 71],
    ];
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_3] = 0x02; // LED mode 2
    for (const [key, value] of settings) write(op, key, value);
    expect(op[OP_IDX.GEN_CFG_3]).toBe(0x82);
    expect(Array.from(op.subarray(61, 67))).toEqual([40, 204, 204, 30, 0, 10]);
    expect(op[71]).toBe(2);
    for (const [key, value, index] of settings) {
      expect(field(key).index).toBe(index);
      expect(read(op, key)).toBe(value);
    }

    // Every schema field read and written back changes no byte.
    const copy = new Uint8Array(op);
    for (const f of VERISENSE_OPERATIONAL_FIELD_SCHEMA as readonly VerisenseOperationalField[]) {
      writeVerisenseOperationalFieldValue(copy, f, readVerisenseOperationalFieldValue(op, f));
    }
    expect(Array.from(copy)).toEqual(Array.from(op));
  });

  it('bytes 61..66 and 71 keep their first-generation keys and describe the mode', () => {
    for (const key of [
      'PPG_MA_DEFAULT',
      'PPG_MA_MAX_RED_IR',
      'PPG_MA_MAX_GREEN_BLUE',
      'PPG_AGC_TARGET_PERCENT_OF_RANGE',
      'PPG_MA_LED_PILOT',
      'PROX_AGC_MODE',
    ]) {
      expect(field(key)).toBeDefined();
      expect(field(key).desc).toContain('PPG Run by Firmware');
    }
  });
});

describe('verisensePpgFwControlActive (op config, firmware, hardware)', () => {
  it('needs bit 7, ALGO_HUB_EN clear, a PPG channel, 2.2.0 and a 2nd-gen Pulse+', () => {
    expect(verisensePpgFwControlActive(opWith(0x82), FW_2_2_0, SR68_10)).toBe(true);
    expect(verisensePpgFwControlActive(opWith(0x80, IR), FW_2_2_0, SR68_9)).toBe(true);
    expect(verisensePpgFwControlActive(opWith(0x80 | ALGO_HUB_EN), FW_2_2_0, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x02), FW_2_2_0, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82, 0), FW_2_2_0, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82, BLUE), FW_2_2_0, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82), FW_2_1_5, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82), null, SR68_10)).toBe(false); // unknown = older
    expect(verisensePpgFwControlActive(opWith(0x82), FW_2_2_0, SR68_8)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82), FW_2_2_0, SR61_6)).toBe(false);
    expect(verisensePpgFwControlActive(opWith(0x82), FW_2_2_0, null)).toBe(false);
    expect(verisensePpgFwControlActive(new Uint8Array(4), FW_2_2_0, SR68_10)).toBe(false);
    expect(verisensePpgFwControlActive(null, FW_2_2_0, SR68_10)).toBe(false);
  });

  it('2.2.0 is the first firmware that acts on it', () => {
    expect(VERISENSE_PPG_FW_CONTROL_MIN_FW).toEqual(FW_2_2_0);
    expect(supportsVerisensePpgFwControl(FW_2_2_0)).toBe(true);
    expect(supportsVerisensePpgFwControl({ major: 2, minor: 2, internal: 9 })).toBe(true);
    expect(supportsVerisensePpgFwControl({ major: 2, minor: 1, internal: 999 })).toBe(false);
    expect(supportsVerisensePpgFwControl(null)).toBe(false);
  });

  it('the hub decoder form leaves the hardware out', () => {
    expect(verisenseHubPpgFwControl(opWith(0x82), FW_2_2_0)).toBe(true);
    expect(verisenseHubPpgFwControl(opWith(0xa2), FW_2_2_0)).toBe(false);
    expect(verisenseHubPpgFwControl(opWith(0x82), FW_2_1_5)).toBe(false);
  });

  it('the mode adds no id-8 stream: that is ALGO_HUB_EN alone', () => {
    const ids = expectedVerisenseStreamSensorIdsFromConfig(opWith(0x82), {
      secondGeneration: true,
    });
    expect(ids.has(4)).toBe(true);
    expect(ids.has(8)).toBe(false);
  });
});

// The host spec's rate vectors: [name, PPG_SR code, SMP_AVE code, Hz, PPG_SR run].
const RATE_VECTORS: ReadonlyArray<[string, number, number, number, number]> = [
  ['V7', 0, 1, 25, 0],
  ['V8', 0, 0, 50, 0],
  ['V9', 2, 0, 200, 2],
  ['V10', 3, 0, 200, 2],
  ['V11', 5, 2, 200, 4],
  ['V12', 5, 3, 125, 5],
  ['V13', 5, 5, 31.25, 5],
  ['V14', 0, 7, 1.5625, 0],
  ['V15', 0, 2, 12.5, 0],
];

describe('the rate in the mode: PPG_SR / SMP_AVE, stepped down to fit (V7..V15)', () => {
  it('the tables and the frame limit', () => {
    expect(VERISENSE_PPG_SR_HZ).toEqual([50, 100, 200, 400, 800, 1000, 1600, 3200]);
    expect(VERISENSE_PPG_SMP_AVE).toEqual([1, 2, 4, 8, 16, 32, 32, 32]);
    expect(VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ).toBe(32000);
    expect(VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS).toBe(133);
  });

  it.each(RATE_VECTORS)(
    '%s: PPG_SR %i, SMP_AVE %i -> %f Hz, PPG_SR %i run',
    (_name, sr, ave, hz, srRun) => {
      expect(verisensePpgFwControlRate(sr, ave)).toEqual({
        ppgSr: srRun,
        smpAve: ave,
        rateHz: hz,
        requestedHz: VERISENSE_PPG_SR_HZ[sr] / VERISENSE_PPG_SMP_AVE[ave],
      });
    },
  );

  it.each(RATE_VECTORS)(
    '%s, op-config prediction: verisenseHubPpgRateHz applies the step-down',
    (_name, sr, ave, hz) => {
      expect(verisenseHubPpgRateHz(opWith(0x82, GREEN, sr, ave), FW_2_2_0)).toBe(hz);
      // The other bits of bytes 59 and 60 do not matter.
      const op = opWith(0x82, GREEN, sr, ave);
      op[OP_IDX.PPG_MODE_CONFIG2] |= 0xe3;
      op[OP_IDX.PPG_FIFO_CONFIG] |= 0x1f;
      expect(verisenseHubPpgRateHz(op, FW_2_2_0)).toBe(hz);
    },
  );

  it.each(RATE_VECTORS)(
    '%s, stored data: header byte 21 holds the PPG_SR run, no step-down',
    (_name, _sr, ave, hz, srRun) => {
      const r = decodeVerisensePpgFwControlHeader(
        header({
          fw: FW_2_2_0,
          byte29: 0x82,
          byte21: (srRun << 2) | 0x61, // ADC range and LED pulse width set too
          byte22: (ave << 5) | 0x1f,
          leds: [0x50, 0x50, 0x50, 0x00, 0x00],
        }),
      );
      expect(r.active).toBe(true);
      expect(r.rateHz).toBe(hz);
    },
  );

  it('stored data takes byte 21 as recorded, with no step-down of its own', () => {
    // The firmware never records PPG_SR 400 Hz with SMP_AVE 1 (it runs 200 Hz
    // and records code 2), so a header that says so is read as it stands.
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0x82, byte21: 3 << 2, byte22: 0 }),
    );
    expect(r.rateHz).toBe(400);
  });

  it('every pair: at most 200 Hz, the highest PPG_SR whose frame fits, the rates the firmware lists', () => {
    const rates = new Set<number>();
    for (let sr = 0; sr < 8; sr++) {
      for (let ave = 0; ave < 8; ave++) {
        const r = verisensePpgFwControlRate(sr, ave);
        const div = (code: number) =>
          (32000 * VERISENSE_PPG_SMP_AVE[ave]) / VERISENSE_PPG_SR_HZ[code];
        expect(r.smpAve).toBe(ave);
        expect(r.ppgSr).toBeLessThanOrEqual(sr);
        expect(r.rateHz).toBe(VERISENSE_PPG_SR_HZ[r.ppgSr] / VERISENSE_PPG_SMP_AVE[ave]);
        expect(r.rateHz).toBeLessThanOrEqual(200);
        // The code run fits (or is 0), and the one above it, up to the one
        // asked for, does not.
        if (r.ppgSr > 0) expect(div(r.ppgSr)).toBeGreaterThan(133);
        if (r.ppgSr < sr) expect(div(r.ppgSr + 1)).toBeLessThanOrEqual(133);
        if (r.ppgSr === sr) expect(r.rateHz).toBe(r.requestedHz);
        // What the firmware runs is not stepped down again.
        expect(verisensePpgFwControlRate(r.ppgSr, ave).ppgSr).toBe(r.ppgSr);
        rates.add(r.rateHz);
      }
    }
    expect([...rates].sort((a, b) => a - b)).toEqual([
      1.5625, 3.125, 6.25, 12.5, 25, 31.25, 50, 62.5, 100, 125, 200,
    ]);
  });

  it('codes outside 0..7 are taken modulo 8', () => {
    expect(verisensePpgFwControlRate(8, 9)).toEqual(verisensePpgFwControlRate(0, 1));
  });

  it('outside the mode the hub rule stands: 25 Hz, or 200 Hz at PPG_SR >= 2, SMP_AVE ignored', () => {
    for (let sr = 0; sr < 8; sr++) {
      for (const ave of [0, 1, 3, 7]) {
        const hub = sr >= 2 ? 200 : 25;
        // Without the bit.
        expect(verisenseHubPpgRateHz(opWith(0x02, GREEN, sr, ave), FW_2_2_0)).toBe(hub);
        // With ALGO_HUB_EN the hub's algorithm runs.
        expect(verisenseHubPpgRateHz(opWith(0xa2, GREEN, sr, ave), FW_2_2_0)).toBe(hub);
        // With no green, IR or red the firmware does not act on the bit.
        expect(verisenseHubPpgRateHz(opWith(0x82, BLUE, sr, ave), FW_2_2_0)).toBe(hub);
        // Older firmware ignores PPG_SR and the bit: 25 Hz.
        expect(verisenseHubPpgRateHz(opWith(0x82, GREEN, sr, ave), FW_2_1_5)).toBe(25);
        expect(verisenseHubPpgRateHz(opWith(0x82, GREEN, sr, ave), null)).toBe(25);
      }
    }
  });

  it('a stored payload outside the mode has no rate from this rule', () => {
    const r = decodeVerisensePpgFwControlHeader(
      header({ fw: FW_2_2_0, byte29: 0xa2, byte21: 2 << 2, byte22: 1 << 5 }),
    );
    expect(r).toEqual(INACTIVE);
  });

  it('SensorPPG: rate and fwPpgControl follow the config and firmware', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion(FW_2_2_0);
    // PPG_SR 200 Hz with SMP_AVE 8: the hub runs 200 Hz, the firmware 25 Hz.
    s.applyOperationalConfig(opWith(0x02, GREEN | IR, 2, 3));
    expect(s.samplingRateHz).toBe(200);
    expect(s.fwPpgControl).toBe(false);
    s.applyOperationalConfig(opWith(0x82, GREEN | IR, 2, 3));
    expect(s.samplingRateHz).toBe(25);
    expect(s.fwPpgControl).toBe(true);
    s.applyOperationalConfig(opWith(0x82, GREEN | IR, 5, 5)); // V13
    expect(s.samplingRateHz).toBe(31.25);
    s.applyOperationalConfig(opWith(0x82, GREEN | IR, 3, 0)); // V10
    expect(s.samplingRateHz).toBe(200);
    s.setFirmwareVersion(FW_2_1_5);
    expect(s.fwPpgControl).toBe(false);
    expect(s.samplingRateHz).toBe(25);
    s.setFirmwareVersion(FW_2_2_0);
    expect(s.fwPpgControl).toBe(true);
    expect(s.samplingRateHz).toBe(200);
    s.setHubMode(false);
    expect(s.fwPpgControl).toBe(false); // a 1st-gen decoder never is
  });

  it.each([
    // [what, PPG_SR, SMP_AVE, times of three samples ending at 1000 ms]
    ['V7, 25 Hz: 40 ms apart', 0, 1, [920, 960, 1000]],
    ['V10, 400 Hz asked, 200 Hz run: 5 ms apart', 3, 0, [990, 995, 1000]],
    ['V12, 125 Hz: 8 ms apart', 5, 3, [984, 992, 1000]],
    ['V13, 31.25 Hz: 32 ms apart', 5, 5, [936, 968, 1000]],
  ] as Array<[string, number, number, number[]]>)(
    'SensorPPG: %s, back from the end tick',
    (_what, sr, ave, times) => {
      const s = new SensorPPG();
      s.setHubMode(true);
      s.setFirmwareVersion(FW_2_2_0);
      s.applyOperationalConfig(opWith(0x82, GREEN | IR, sr, ave));
      const decoded = s.parsePayload(
        Uint8Array.from([3, ...u24(1), ...u24(2), ...u24(3), ...u24(4), ...u24(5), ...u24(6)]),
      );
      expect(decoded.map((d) => d.ledCounts)).toEqual([
        { GREEN: 1, IR: 2 },
        { GREEN: 3, IR: 4 },
        { GREEN: 5, IR: 6 },
      ]);
      const end = s.getTimestampUnwrappedMillis(32768, 5_000); // 1000 ms
      const ts = s.computeSampleTimestamps(decoded, {
        tsLastSampleMillis: end.shimmerMillis,
        systemTsLastSampleMillis: 5_000,
        systemOffsetFirstTime: end.systemOffsetFirstTime,
      });
      expect(ts.map((t) => t.tsMillis)).toEqual(times);
    },
  );

  it('SensorPPG: a 24-sample block at 200 Hz spans 115 ms', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion(FW_2_2_0);
    s.applyOperationalConfig(opWith(0x82, GREEN, 2, 0)); // V9
    const block = [24];
    for (let i = 0; i < 24; i++) block.push(...u24(i));
    const decoded = s.parsePayload(Uint8Array.from(block));
    expect(decoded).toHaveLength(24);
    expect(s.hubBlockErrors).toBe(0);
    const end = s.getTimestampUnwrappedMillis(32768, 5_000);
    const ts = s.computeSampleTimestamps(decoded, {
      tsLastSampleMillis: end.shimmerMillis,
      systemTsLastSampleMillis: 5_000,
      systemOffsetFirstTime: end.systemOffsetFirstTime,
    });
    expect(ts[0].tsMillis).toBe(885);
    expect(ts[23].tsMillis).toBe(1000);
  });
});

describe('checkVerisenseAlgorithmHubConfig with the mode', () => {
  const codes = (op: Uint8Array, firmware: typeof FW_2_2_0 | null) =>
    checkVerisenseAlgorithmHubConfig(op, { hardware: SR68_10, firmware }).map((i) => i.code);

  it('PPG without the hub needs no algorithm when the firmware runs it', () => {
    expect(codes(opWith(0x82), FW_2_2_0)).toEqual([]);
  });

  it('nor without the mode from 2.2.0, where every PPG start runs the algorithm', () => {
    expect(codes(opWith(0x02), FW_2_2_0)).toEqual([]);
  });

  it('still warns on older or unknown firmware, which ignores the mode', () => {
    expect(codes(opWith(0x82), FW_2_1_5)).toContain('ppg-without-algorithm-hub');
    expect(codes(opWith(0x82), null)).toContain('ppg-without-algorithm-hub');
  });
});

// ---------------------------------------------------------------------------
// End to end: the client takes the firmware from the production config and the
// mode and the rate from the op config, then times a stream frame at that rate.
// ---------------------------------------------------------------------------

async function connectedPulsePlus(fw: typeof FW_2_2_0, op: Uint8Array) {
  const prod = buildProductionConfigPayload({
    manufacturingOrderNumberHex: '26011401',
    macIdHex: 'D727',
    revHwMajor: 68,
    revHwMinor: 10,
    revFwMajor: fw.major,
    revFwMinor: fw.minor,
    revFwInternal: fw.internal,
  });
  const t = new LoopbackTransport();
  t.setOnWrite((bytes, tr) => {
    const command = bytes[0] & 0xf0;
    const property = (bytes[0] & 0x0f) as AsmProperty;
    if (command === ASM_COMMAND.READ) {
      const payload =
        property === ASM_PROPERTY.PRODUCTION_CONFIGURATION
          ? prod
          : property === ASM_PROPERTY.OPERATIONAL_CONFIGURATION
            ? op
            : new Uint8Array(56).fill(0xff);
      setTimeout(
        () => tr.notify(buildMessage(ASM_COMMAND.RESPONSE, property, Array.from(payload))),
        0,
      );
    } else if (command === ASM_COMMAND.WRITE) {
      setTimeout(() => tr.notify([buildHeader(ASM_COMMAND.ACK, property), 0x00, 0x00]), 0);
    }
  });
  const v = new VerisenseBleDevice({ debug: false, transport: t });
  await v.connect();
  return { v, t };
}

function ppgFrame(tick: number, data: number[]): Uint8Array {
  const body = [0x04, tick & 0xff, (tick >> 8) & 0xff, (tick >> 16) & 0xff, ...data];
  const crc = crc16_ccitt_false(new Uint8Array(body));
  const len = body.length + 2;
  return new Uint8Array([STREAM_FRAME_HEADER, len & 0xff, len >> 8, ...body, crc & 0xff, crc >> 8]);
}

describe('VerisenseBleDevice with the mode on firmware 2.2.0', () => {
  it('times the hub PPG at PPG_SR / SMP_AVE: 400 Hz asked, 200 Hz run (V10)', async () => {
    const { v, t } = await connectedPulsePlus(FW_2_2_0, opWith(0x82, IR | RED, 3, 0));
    expect(v.ppg.hubMode).toBe(true);
    expect(v.ppg.fwPpgControl).toBe(true);
    expect(v.ppg.samplingRateHz).toBe(200);
    expect(
      verisensePpgFwControlActive(v.operationalConfig, v.getReportedFirmwareVersion(), SR68_10),
    ).toBe(true);

    const packets: StreamPacket[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    await v.startStreaming();
    t.notify(ppgFrame(32768, [2, ...u24(0x0a), ...u24(-0x1b), ...u24(0x0c), ...u24(0x0d)]));

    expect(packets).toHaveLength(1);
    const decoded = packets[0].decoded as Array<{
      ledCounts: Record<string, number>;
      timestamps: { tsMillis: number };
    }>;
    expect(decoded.map((d) => d.ledCounts)).toEqual([
      { IR: 0x0a, RED: -0x1b },
      { IR: 0x0c, RED: 0x0d },
    ]);
    expect(decoded.map((d) => d.timestamps.tsMillis)).toEqual([995, 1000]);
  });

  it('times it at 25 Hz for PPG_SR 50 Hz with SMP_AVE 2 (V7)', async () => {
    const { v } = await connectedPulsePlus(FW_2_2_0, opWith(0x82, IR | RED, 0, 1));
    expect(v.ppg.fwPpgControl).toBe(true);
    expect(v.ppg.samplingRateHz).toBe(25);
  });

  it('on firmware 2.1.5 the bit is ignored: 25 Hz there anyway, and not reported', async () => {
    const { v } = await connectedPulsePlus(FW_2_1_5, opWith(0x82, IR | RED, 2));
    expect(v.ppg.fwPpgControl).toBe(false);
    expect(v.ppg.samplingRateHz).toBe(25);
  });
});

describe('package entry point', () => {
  it('exports the DEV-1624 helpers', () => {
    expect(sdk.VERISENSE_PPG_FW_CONTROL_BIT).toBe(0x80);
    expect(sdk.VERISENSE_PPG_FW_CONTROL_MIN_FW).toEqual(FW_2_2_0);
    expect(sdk.supportsVerisensePpgFwControl).toBe(supportsVerisensePpgFwControl);
    expect(sdk.verisensePpgFwControlActive).toBe(verisensePpgFwControlActive);
    expect(sdk.verisenseHubPpgFwControl).toBe(verisenseHubPpgFwControl);
    expect(sdk.decodeVerisensePpgFwControlHeader).toBe(decodeVerisensePpgFwControlHeader);
    expect(sdk.verisensePpgFwControlRate).toBe(verisensePpgFwControlRate);
    expect(sdk.VERISENSE_PPG_SR_HZ).toBe(VERISENSE_PPG_SR_HZ);
    expect(sdk.VERISENSE_PPG_SMP_AVE).toBe(VERISENSE_PPG_SMP_AVE);
    expect(sdk.VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ).toBe(32000);
    expect(sdk.VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS).toBe(133);
  });
});
