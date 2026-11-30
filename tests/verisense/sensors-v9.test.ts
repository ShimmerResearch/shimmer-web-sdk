import { describe, it, expect } from 'vitest';
import { SensorVD6283 } from '../../src/devices/verisense/sensors/SensorVD6283.js';
import { SensorMLX90632 } from '../../src/devices/verisense/sensors/SensorMLX90632.js';
import { SensorMAX32674 } from '../../src/devices/verisense/sensors/SensorMAX32674.js';
import { SensorPPG } from '../../src/devices/verisense/sensors/SensorPPG.js';
import {
  createBlankVerisenseOperationalConfig,
  VERISENSE_OP_CONFIG_BYTE_SIZE,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  VERISENSE_SENSOR_ENABLE_FIELDS,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  type VerisenseOperationalField,
} from '../../src/devices/verisense/operationalConfig.js';
import { OP_IDX, OP_CONFIG_VERSION_V9 } from '../../src/devices/verisense/constants.js';

const u24 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
const u16 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff];

describe('SensorVD6283 (ambient light, id 7)', () => {
  it('decodes a 6-channel 18-byte sample', () => {
    const s = new SensorVD6283();
    const bytes = Uint8Array.from([
      ...u24(0x010203), // RED
      ...u24(0x040506), // VISIBLE
      ...u24(0x070809), // BLUE
      ...u24(0x0a0b0c), // GREEN
      ...u24(0x0d0e0f), // IR
      ...u24(0x101112), // CLEAR
    ]);
    const out = s.parsePayload(bytes);
    expect(out).toHaveLength(1);
    expect(out[0].RED).toBe(0x010203);
    expect(out[0].VISIBLE).toBe(0x040506);
    expect(out[0].BLUE).toBe(0x070809);
    expect(out[0].GREEN).toBe(0x0a0b0c);
    expect(out[0].IR).toBe(0x0d0e0f);
    expect(out[0].CLEAR).toBe(0x101112);
    // Derived lux/CCT are computed and finite.
    expect(Number.isFinite(out[0].lux)).toBe(true);
    expect(out[0].lux).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(out[0].cct)).toBe(true);
  });

  it('applies enable bit + sample rate from op-config', () => {
    const s = new SensorVD6283();
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_3] |= 1 << 3; // AMBIENT_LIGHT_EN
    op[OP_IDX.LIGHT_SAMPLE_RATE_INDEX] = 2; // 1 Hz
    s.applyOperationalConfig(op);
    expect(s.enabled).toBe(true);
    expect(s.samplingRateHz).toBe(1);
  });

  it('keeps slot 1 as VISIBLE (DARK null) when the dark-channel bit is clear', () => {
    const s = new SensorVD6283();
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.LIGHT_CONFIG] &= ~(1 << 1); // dark-channel disabled
    s.applyOperationalConfig(op);
    const bytes = Uint8Array.from([
      ...u24(0x010203), // RED
      ...u24(0x040506), // slot 1 -> VISIBLE
      ...u24(0x070809), // BLUE
      ...u24(0x0a0b0c), // GREEN
      ...u24(0x0d0e0f), // IR
      ...u24(0x101112), // CLEAR
    ]);
    const out = s.parsePayload(bytes);
    expect(out[0].VISIBLE).toBe(0x040506);
    expect(out[0].DARK).toBeNull();
  });

  it('routes slot 1 to DARK (VISIBLE null) when the dark-channel bit is set', () => {
    const s = new SensorVD6283();
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.LIGHT_CONFIG] |= 1 << 1; // dark-channel enabled
    s.applyOperationalConfig(op);
    const bytes = Uint8Array.from([
      ...u24(0x010203), // RED
      ...u24(0x040506), // slot 1 -> DARK
      ...u24(0x070809), // BLUE
      ...u24(0x0a0b0c), // GREEN
      ...u24(0x0d0e0f), // IR
      ...u24(0x101112), // CLEAR
    ]);
    const out = s.parsePayload(bytes);
    expect(out[0].DARK).toBe(0x040506);
    expect(out[0].VISIBLE).toBeNull();
    // lux/CCT still derive from RED/GREEN/BLUE and stay valid in dark mode.
    expect(Number.isFinite(out[0].lux)).toBe(true);
  });
});

describe('SensorMLX90632 (skin temp, id 9)', () => {
  it('decodes object + ambient centi-degree sample', () => {
    const s = new SensorMLX90632();
    const bytes = Uint8Array.from([...u16(3650), ...u16(2500)]); // 36.50C, 25.00C
    const out = s.parsePayload(bytes);
    expect(out).toHaveLength(1);
    expect(out[0].object.cal).toBeCloseTo(36.5);
    expect(out[0].ambient.cal).toBeCloseTo(25.0);
  });

  it('applies enable bit from op-config', () => {
    const s = new SensorMLX90632();
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_3] |= 1 << 4; // SKIN_TEMP_EN
    s.applyOperationalConfig(op);
    expect(s.enabled).toBe(true);
  });
});

describe('SensorMAX32674 (algo hub, id 8)', () => {
  it('decodes a count-prefixed 14-byte algo-only sample (raw PPG now on id 4)', () => {
    const s = new SensorMAX32674();
    const bytes = Uint8Array.from([
      1, // sample count
      ...u16(100),
      ...u16(0x10000 - 200),
      ...u16(300), // accel x=100, y=-200, z=300
      ...u16(723), // hr, tenths of a bpm
      95, // hr conf
      ...u16(981), // spo2, tenths of a percent
      90, // spo2 conf
      2, // activity
      1, // scd
    ]);
    const out = s.parsePayload(bytes);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty('ppg');
    expect(out[0].accel.raw).toEqual([100, -200, 300]);
    expect(out[0].hr).toBe(72.3);
    expect(out[0].hrRaw).toBe(723);
    expect(out[0].hrConfidence).toBe(95);
    expect(out[0].spo2).toBe(98.1);
    expect(out[0].spo2Raw).toBe(981);
    expect(out[0].spo2Confidence).toBe(90);
    expect(out[0].activityClass).toBe(2);
    expect(out[0].scdContactState).toBe(1);
  });

  it('reads the bench readings as bpm, not tenths (DEV-1611)', () => {
    // D727 (SR68-10, v2.01.005) on 29 Nov 2026 sent 590-1450, which the
    // console showed as "860 bpm".
    const s = new SensorMAX32674();
    const sample = (hr: number) => [0, 0, 0, 0, 0, 0, ...u16(hr), 100, 0, 0, 0, 0, 1];
    const out = s.parsePayload(
      Uint8Array.from([3, ...sample(590), ...sample(860), ...sample(1450)]),
    );
    expect(out.map((o) => o.hr)).toEqual([59, 86, 145]);
    expect(out.map((o) => o.hrRaw)).toEqual([590, 860, 1450]);
    expect(out.map((o) => o.spo2)).toEqual([0, 0, 0]); // no SpO2 in WHRM mode
  });

  it('applies algo-hub enable bit from op-config', () => {
    const s = new SensorMAX32674();
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_3] |= 1 << 5; // ALGO_HUB_EN
    s.applyOperationalConfig(op);
    expect(s.enabled).toBe(true);
  });
});

describe('SensorPPG hub mode (2nd-gen raw MAX86176 PPG, id 4)', () => {
  it('before firmware 2.2.0, decodes N x (3 x u24) green/IR/red with no count prefix', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion({ major: 2, minor: 1, internal: 5 });
    const bytes = Uint8Array.from([
      ...u24(1000),
      ...u24(2000),
      ...u24(3000), // sample 0: green, IR, red
      ...u24(1001),
      ...u24(2001),
      ...u24(3001), // sample 1: green, IR, red
    ]);
    const out = s.parsePayload(bytes);
    expect(out).toHaveLength(2);
    expect(out[0].leds).toEqual([1000, 2000, 3000]);
    expect(out[1].leds).toEqual([1001, 2001, 3001]);
    expect(out[0].ledCounts).toEqual({ GREEN: 1000, IR: 2000, RED: 3000 });
    // hub mode does not emit named RED/IR/GREEN/BLUE channels
    expect(out[0]).not.toHaveProperty('RED');
  });

  it('from firmware 2.2.0, decodes [count] then the enabled channels only, signed (DEV-1593, DEV-1619)', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion({ major: 2, minor: 2, internal: 0 });
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_1] = 0x40 | 0x20; // PPG_GREEN_EN | PPG_RED_EN
    s.applyOperationalConfig(op);
    const bytes = Uint8Array.from([
      2, // count
      ...u24(1000),
      ...u24(3000), // sample 0: green, red
      ...u24(1001),
      ...u24(-3001), // sample 1: green, red (bytes 47 F4 FF)
    ]);
    const out = s.parsePayload(bytes);
    expect(out.map((o) => o.ledCounts)).toEqual([
      { GREEN: 1000, RED: 3000 },
      { GREEN: 1001, RED: -3001 },
    ]);
    // No [green, IR, red] triple without IR: it would be mislabelled.
    expect(out[0].leds).toBeUndefined();
  });

  it('uses the 1st-gen named-channel layout when hub mode is off', () => {
    const s = new SensorPPG();
    s.setHubMode(false);
    s.setChannels({ RED: true, IR: true });
    const out = s.parsePayload(new Uint8Array(6)); // 2 channels x 3 bytes = 1 sample
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveProperty('RED');
    expect(out[0].leds).toBeUndefined();
  });
});

describe('v9 operational config schema', () => {
  it('blank config is 92 bytes, header 0x5A, version 9', () => {
    const op = createBlankVerisenseOperationalConfig();
    expect(op.length).toBe(VERISENSE_OP_CONFIG_BYTE_SIZE);
    expect(VERISENSE_OP_CONFIG_BYTE_SIZE).toBe(92);
    expect(op[0]).toBe(0x5a);
    expect(op[OP_IDX.OP_CONFIG_VERSION]).toBe(OP_CONFIG_VERSION_V9);
  });

  it('seeds the MAX32674 subject parameters with Maxim defaults', () => {
    const op = createBlankVerisenseOperationalConfig();
    // height 175 cm and weight 78 kg are u16 little-endian
    expect(op[OP_IDX.PERSON_HEIGHT_CM] | (op[OP_IDX.PERSON_HEIGHT_CM + 1] << 8)).toBe(175);
    expect(op[OP_IDX.PERSON_WEIGHT_KG] | (op[OP_IDX.PERSON_WEIGHT_KG + 1] << 8)).toBe(78);
    expect(op[OP_IDX.PERSON_AGE]).toBe(30);
    expect(op[OP_IDX.PERSON_GENDER]).toBe(0);
  });

  it('round-trips the subject parameter fields', () => {
    const op = createBlankVerisenseOperationalConfig();
    const cases: Array<[string, number]> = [
      ['PERSON_HEIGHT_CM', 180],
      ['PERSON_WEIGHT_KG', 85],
      ['PERSON_AGE', 42],
      ['PERSON_GENDER', 1],
    ];
    for (const [key, value] of cases) {
      const field = VERISENSE_OPERATIONAL_FIELD_SCHEMA.find(
        (f) => f.key === key,
      ) as VerisenseOperationalField;
      expect(field).toBeDefined();
      writeVerisenseOperationalFieldValue(op, field, value);
      expect(readVerisenseOperationalFieldValue(op, field)).toBe(value);
    }
  });

  it('exposes the new sensor enable fields', () => {
    const keys = VERISENSE_SENSOR_ENABLE_FIELDS.map((f) => f.key);
    expect(keys).toContain('AMBIENT_LIGHT_EN');
    expect(keys).toContain('SKIN_TEMP_EN');
    expect(keys).toContain('ALGO_HUB_EN');
    // PPG_VIA_HUB was removed entirely: on 2nd-gen the PPG is always via the hub,
    // gated by the existing PPG channel enables (raw PPG -> id 4) + ALGO_HUB_EN.
    expect(keys).not.toContain('PPG_VIA_HUB');
  });

  it('round-trips new schema fields', () => {
    const op = createBlankVerisenseOperationalConfig();
    for (const key of ['LIGHT_SAMPLE_RATE_INDEX', 'ALGO_OP_MODE', 'LED_LUX_THRESHOLD']) {
      const field = VERISENSE_OPERATIONAL_FIELD_SCHEMA.find(
        (f) => f.key === key,
      ) as VerisenseOperationalField;
      expect(field).toBeDefined();
      const value = key === 'LED_LUX_THRESHOLD' ? 1234 : 3;
      writeVerisenseOperationalFieldValue(op, field, value);
      expect(readVerisenseOperationalFieldValue(op, field)).toBe(value);
    }
  });
});
