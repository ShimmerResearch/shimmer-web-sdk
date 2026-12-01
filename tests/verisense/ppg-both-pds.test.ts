import { describe, it, expect } from 'vitest';
import { SensorPPG } from '../../src/devices/verisense/sensors/SensorPPG.js';
import {
  VERISENSE_HUB_PPG_FULL_SCALE,
  VERISENSE_HUB_PPG_PHOTODIODES,
  VERISENSE_PPG_BOTH_PDS_BIT,
  VERISENSE_PPG_BOTH_PDS_MIN_FW,
  decodeVerisensePpgBothPdsHeader,
  supportsVerisensePpgBothPds,
  verisenseHubPpgBothPds,
  verisenseHubPpgRateHz,
  verisensePpgBothPdsActive,
} from '../../src/devices/verisense/hubPpg.js';
import {
  VERISENSE_OPERATIONAL_FIELD_GROUPS,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  createBlankVerisenseOperationalConfig,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  type VerisenseOperationalField,
} from '../../src/devices/verisense/operationalConfig.js';
import { OP_IDX } from '../../src/devices/verisense/constants.js';
import { verisenseStreamCsvLayout } from '../../src/devices/verisense/streamCsv.js';
import * as sdk from '../../src/index.js';

// DEV-1629: both photodiodes of each Pulse+ PPG colour. GEN_CFG_3 (op byte 4)
// bit 6, PPG_BOTH_PDS, from firmware 2.2.0 on a second-generation Pulse+, with
// a green/IR/red channel enabled: each enabled colour of the id-4 block carries
// two i24, its first photodiode (the regulated one, as without the bit) then its
// second. Stored payloads record the bit in header byte 29 (a copy of GEN_CFG_3).
// V1..V6 are the host spec's vectors (verisense-firmware #739).

const u24 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
const hex = (s: string): Uint8Array =>
  Uint8Array.from(
    s
      .replace(/\|/g, ' ')
      .trim()
      .split(/\s+/)
      .map((b) => parseInt(b, 16)),
  );

const FW_2_2_0 = { major: 2, minor: 2, internal: 0 };
const FW_2_1_5 = { major: 2, minor: 1, internal: 5 };
const SR68_10 = { revHwMajor: 68, revHwMinor: 10, revHwInternal: 0 };
const SR68_8 = { revHwMajor: 68, revHwMinor: 8, revHwInternal: 0 };

const GREEN = 0x40;
const RED = 0x20;
const IR = 0x10;
const BOTH = 0x40;

const field = (key: string) =>
  VERISENSE_OPERATIONAL_FIELD_SCHEMA.find((f) => f.key === key) as VerisenseOperationalField;

function opWith(genCfg3: number, channels = GREEN | RED | IR, ppgSr = 0): Uint8Array {
  const op = createBlankVerisenseOperationalConfig();
  op[OP_IDX.GEN_CFG_1] = channels;
  op[OP_IDX.GEN_CFG_3] = genCfg3;
  op[OP_IDX.PPG_MODE_CONFIG2] = (ppgSr & 0x07) << 2;
  return op;
}

function hubDecoder(
  genCfg3: number,
  channels: number,
  fw: { major: number; minor: number; internal: number } = FW_2_2_0,
): SensorPPG {
  const s = new SensorPPG();
  s.setHubMode(true);
  s.setFirmwareVersion(fw);
  s.applyOperationalConfig(opWith(genCfg3, channels));
  return s;
}

function header(opts: {
  fw: { major: number; minor: number; internal: number };
  byte29: number;
  byte17?: number;
  hw?: { major: number; minor: number };
}): Uint8Array {
  const h = new Uint8Array(36);
  h[6] = opts.fw.major;
  h[7] = opts.fw.minor;
  h[8] = opts.fw.internal & 0xff;
  h[9] = (opts.fw.internal >> 8) & 0xff;
  h[15] = opts.hw?.major ?? 68;
  h[16] = opts.hw?.minor ?? 10;
  h[17] = opts.byte17 ?? 0x70;
  h[29] = opts.byte29;
  return h;
}

describe('id-4 decode: the host spec vectors (DEV-1629)', () => {
  it('V1: 2.2.0, bit set, all three, count 1: the six FIFO words in FIFO order', () => {
    const s = hubDecoder(BOTH, GREEN | IR | RED);
    expect(s.bothPhotodiodes).toBe(true);
    const out = s.parsePayload(
      hex('01 | B0 2A 02 | A0 55 02 | 10 6E 06 | C8 F1 06 | 40 3A 06 | F0 D2 06'),
    );
    expect(s.hubBlockErrors).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0].ledCounts).toEqual({ GREEN: 142000, IR: 421392, RED: 408128 });
    expect(out[0].secondPdCounts).toEqual({ GREEN: 152992, IR: 455112, RED: 447216 });
    // The first photodiodes keep the [green, IR, red] triple as without the bit.
    expect(out[0].leds).toEqual([142000, 421392, 408128]);
  });

  it('V2: 2.2.0, bit set, IR + red, count 2: second photodiodes at full scale', () => {
    const s = hubDecoder(BOTH, IR | RED);
    const out = s.parsePayload(
      hex(
        '02 | 10 6E 06 | FF FF 07 | 40 3A 06 | FF FF 07 | 11 6E 06 | FF FF 07 | 41 3A 06 | FF FF 07',
      ),
    );
    expect(s.hubBlockErrors).toBe(0);
    expect(out.map((o) => o.ledCounts)).toEqual([
      { IR: 421392, RED: 408128 },
      { IR: 421393, RED: 408129 },
    ]);
    expect(out.map((o) => o.secondPdCounts)).toEqual([
      { IR: VERISENSE_HUB_PPG_FULL_SCALE, RED: VERISENSE_HUB_PPG_FULL_SCALE },
      { IR: 524287, RED: 524287 },
    ]);
    expect(out[0].leds).toBeUndefined();
  });

  it('V3: 2.2.0, bit set, green only, count 1: signed values', () => {
    const s = hubDecoder(BOTH, GREEN);
    const out = s.parsePayload(hex('01 | D8 FF FF | 00 00 F8'));
    expect(s.hubBlockErrors).toBe(0);
    expect(out).toEqual([{ ledCounts: { GREEN: -40 }, secondPdCounts: { GREEN: -524288 } }]);
  });

  it('V4: 2.2.0, bit clear, all three, count 1: unchanged DEV-1619 decode', () => {
    const s = hubDecoder(0x00, GREEN | IR | RED);
    expect(s.bothPhotodiodes).toBe(false);
    const out = s.parsePayload(hex('01 | B0 2A 02 | 10 6E 06 | 40 3A 06'));
    expect(s.hubBlockErrors).toBe(0);
    expect(out).toEqual([
      { ledCounts: { GREEN: 142000, IR: 421392, RED: 408128 }, leds: [142000, 421392, 408128] },
    ]);
  });

  it('V5: 2.1.5, bit set: decoded as before 2.2.0, bit 6 ignored', () => {
    const s = hubDecoder(BOTH, GREEN | IR | RED, FW_2_1_5);
    expect(s.bothPhotodiodes).toBe(false);
    const words = [...u24(0x022ab0), ...u24(0x0255a0), ...u24(0x166e10)];
    const out = s.parsePayload(Uint8Array.from([...words, ...words]));
    expect(out).toHaveLength(2);
    expect(out[0].ledCounts).toEqual({ GREEN: 0x022ab0, IR: 0x0255a0, RED: 0x166e10 });
    expect(out[0].secondPdCounts).toBeUndefined();
    expect(s.legacyHubColumnsSeen).toBe(true);
  });

  it('V6: 2.2.0, bit set, all three, count 2 but 19 bytes: a counted block error, the whole sample kept', () => {
    const s = hubDecoder(BOTH, GREEN | IR | RED);
    const out = s.parsePayload(
      hex('02 | B0 2A 02 | A0 55 02 | 10 6E 06 | C8 F1 06 | 40 3A 06 | F0 D2 06'),
    );
    expect(s.hubBlockErrors).toBe(1);
    expect(s.lastHubBlockError).toContain('expected 37');
    expect(s.lastHubBlockError).toContain('both photodiodes');
    expect(out).toHaveLength(1);
    expect(out[0].secondPdCounts).toEqual({ GREEN: 152992, IR: 455112, RED: 447216 });
  });
});

describe('id-4 decode: the rest of the rule', () => {
  it('every subset of colours: two values per enabled colour, in order', () => {
    const vals: Record<number, [number, number]> = {
      [GREEN]: [100, 101],
      [IR]: [200, 201],
      [RED]: [300, 301],
    };
    for (let mask = 1; mask < 8; mask++) {
      const chans = [GREEN, IR, RED].filter((_, i) => mask & (1 << i));
      const s = hubDecoder(
        BOTH,
        chans.reduce((a, b) => a | b, 0),
      );
      const body = [1, ...chans.flatMap((c) => [...u24(vals[c][0]), ...u24(vals[c][1])])];
      const out = s.parsePayload(Uint8Array.from(body));
      expect(s.hubBlockErrors).toBe(0);
      const name = { [GREEN]: 'GREEN', [IR]: 'IR', [RED]: 'RED' } as Record<number, string>;
      expect(out[0].ledCounts).toEqual(Object.fromEntries(chans.map((c) => [name[c], vals[c][0]])));
      expect(out[0].secondPdCounts).toEqual(
        Object.fromEntries(chans.map((c) => [name[c], vals[c][1]])),
      );
    }
  });

  it('a 200 Hz block with both photodiodes is still 25 or 200 Hz by PPG_SR, and fw control is PPG_SR / SMP_AVE', () => {
    expect(verisenseHubPpgRateHz(opWith(BOTH, GREEN | IR | RED, 2), FW_2_2_0)).toBe(200);
    expect(verisenseHubPpgRateHz(opWith(BOTH, GREEN | IR | RED, 0), FW_2_2_0)).toBe(25);
    // PPG_FW_CONTROL (bit 7) with the bit: PPG_SR / SMP_AVE (DEV-1624, V9: 200 / 1), both photodiodes.
    const fwCtl = opWith(0x80 | BOTH, GREEN | IR | RED, 2);
    expect(verisenseHubPpgRateHz(fwCtl, FW_2_2_0)).toBe(200);
    expect(verisenseHubPpgBothPds(fwCtl, FW_2_2_0)).toBe(true);
  });

  it('a 200 Hz block of 8 frames, all three colours, decodes 8 samples', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion(FW_2_2_0);
    s.applyOperationalConfig(opWith(BOTH, GREEN | IR | RED, 2));
    expect(s.samplingRateHz).toBe(200);
    const body = [8];
    for (let f = 0; f < 8; f++) for (let w = 0; w < 6; w++) body.push(...u24(1000 * w + f));
    expect(body).toHaveLength(145);
    const out = s.parsePayload(Uint8Array.from(body));
    expect(s.hubBlockErrors).toBe(0);
    expect(out).toHaveLength(8);
    expect(out[7].ledCounts).toEqual({ GREEN: 7, IR: 2007, RED: 4007 });
    expect(out[7].secondPdCounts).toEqual({ GREEN: 1007, IR: 3007, RED: 5007 });
  });

  it('turning the bit off again in the applied config goes back to three values', () => {
    const s = hubDecoder(BOTH, GREEN);
    expect(s.bothPhotodiodes).toBe(true);
    s.applyOperationalConfig(opWith(0x00, GREEN));
    expect(s.bothPhotodiodes).toBe(false);
    expect(s.parsePayload(hex('01 | 01 00 00'))).toEqual([{ ledCounts: { GREEN: 1 } }]);
  });

  it('first-generation decode is untouched by the bit', () => {
    const s = new SensorPPG();
    s.setFirmwareVersion(FW_2_2_0);
    s.applyOperationalConfig(opWith(BOTH, GREEN));
    s.setChannels({ GREEN: true });
    expect(s.bothPhotodiodes).toBe(false);
    // A first-generation sample comes most significant byte first (DEV-1633), unlike the hub's.
    const out = s.parsePayload(Uint8Array.from([0, 0, 5]));
    expect(out).toHaveLength(1);
    expect(out[0].GREEN?.raw).toBe(5);
    expect(out[0].secondPdCounts).toBeUndefined();
  });
});

describe('the rule and the header (DEV-1629)', () => {
  it('constants', () => {
    expect(VERISENSE_PPG_BOTH_PDS_BIT).toBe(0x40);
    expect(VERISENSE_PPG_BOTH_PDS_MIN_FW).toEqual({ major: 2, minor: 2, internal: 0 });
    expect(VERISENSE_HUB_PPG_PHOTODIODES).toEqual({
      GREEN: ['PD1', 'PD3'],
      IR: ['PD2', 'PD1'],
      RED: ['PD2', 'PD1'],
    });
  });

  it('keys on firmware 2.2.0; unknown firmware is older', () => {
    expect(supportsVerisensePpgBothPds(FW_2_2_0)).toBe(true);
    expect(supportsVerisensePpgBothPds({ major: 2, minor: 3, internal: 0 })).toBe(true);
    expect(supportsVerisensePpgBothPds(FW_2_1_5)).toBe(false);
    expect(supportsVerisensePpgBothPds(null)).toBe(false);
  });

  it('needs the bit and a green, IR or red channel; the other bits of byte 4 do not count', () => {
    expect(verisenseHubPpgBothPds(opWith(BOTH, IR), FW_2_2_0)).toBe(true);
    expect(verisenseHubPpgBothPds(opWith(0xbf, GREEN | IR | RED), FW_2_2_0)).toBe(false);
    expect(verisenseHubPpgBothPds(opWith(0xff, GREEN | IR | RED), FW_2_2_0)).toBe(true);
    expect(verisenseHubPpgBothPds(opWith(BOTH, 0x04 /* blue */), FW_2_2_0)).toBe(false);
    expect(verisenseHubPpgBothPds(opWith(BOTH, 0), FW_2_2_0)).toBe(false);
    expect(verisenseHubPpgBothPds(new Uint8Array(4), FW_2_2_0)).toBe(false);
  });

  it('verisensePpgBothPdsActive needs a second-generation Pulse+', () => {
    const op = opWith(BOTH, GREEN);
    expect(verisensePpgBothPdsActive(op, FW_2_2_0, SR68_10)).toBe(true);
    expect(verisensePpgBothPdsActive(op, FW_2_2_0, SR68_8)).toBe(false);
    expect(verisensePpgBothPdsActive(op, FW_2_2_0, null)).toBe(false);
  });

  it('header byte 29 bit 6 with 2.2.0, a Pulse+ and a channel', () => {
    expect(decodeVerisensePpgBothPdsHeader(header({ fw: FW_2_2_0, byte29: 0x60 }))).toBe(true);
    expect(decodeVerisensePpgBothPdsHeader(header({ fw: FW_2_2_0, byte29: 0xc0 }))).toBe(true);
    expect(decodeVerisensePpgBothPdsHeader(header({ fw: FW_2_2_0, byte29: 0xbf }))).toBe(false);
    expect(decodeVerisensePpgBothPdsHeader(header({ fw: FW_2_1_5, byte29: 0x60 }))).toBe(false);
    expect(decodeVerisensePpgBothPdsHeader(header({ fw: FW_2_2_0, byte29: 0x60, byte17: 0 }))).toBe(
      false,
    );
    expect(
      decodeVerisensePpgBothPdsHeader(
        header({ fw: FW_2_2_0, byte29: 0x60, hw: { major: 68, minor: 8 } }),
      ),
    ).toBe(false);
    expect(
      decodeVerisensePpgBothPdsHeader(
        header({ fw: { major: 2, minor: 2, internal: 0x0102 }, byte29: 0x40 }),
      ),
    ).toBe(true);
    expect(decodeVerisensePpgBothPdsHeader(new Uint8Array(29))).toBe(false);
  });
});

describe('operational config field (DEV-1629)', () => {
  it('PPG_BOTH_PDS is byte 4 bit 6, in the Algorithm Hub group beside PPG_FW_CONTROL', () => {
    const f = field('PPG_BOTH_PDS');
    expect(f).toMatchObject({ kind: 'bit', index: OP_IDX.GEN_CFG_3, shift: 6, width: 1 });
    const algo = VERISENSE_OPERATIONAL_FIELD_GROUPS.find((g) => g.id === 'algo');
    expect(algo?.keys).toContain('PPG_BOTH_PDS');
  });

  it('writing it keeps byte 4 bits 7, 5 and the LED mode', () => {
    const op = createBlankVerisenseOperationalConfig();
    op[OP_IDX.GEN_CFG_3] = 0xa2;
    writeVerisenseOperationalFieldValue(op, field('PPG_BOTH_PDS'), 1);
    expect(op[OP_IDX.GEN_CFG_3]).toBe(0xe2);
    expect(readVerisenseOperationalFieldValue(op, field('PPG_BOTH_PDS'))).toBe(1);
    writeVerisenseOperationalFieldValue(op, field('PPG_BOTH_PDS'), 0);
    expect(op[OP_IDX.GEN_CFG_3]).toBe(0xa2);
  });
});

describe('stream CSV (DEV-1629)', () => {
  it('second photodiodes get their own columns after each colour, named for the diode', () => {
    const s = hubDecoder(BOTH, GREEN | IR | RED);
    const [sample] = s.parsePayload(
      hex('01 | B0 2A 02 | A0 55 02 | 10 6E 06 | C8 F1 06 | 40 3A 06 | F0 D2 06'),
    );
    const l = verisenseStreamCsvLayout(4, sample)!;
    expect(l.columns.map((c) => c.header)).toEqual([
      'PPG_GREEN',
      'PPG_GREEN_PD3',
      'PPG_IR',
      'PPG_IR_PD1',
      'PPG_RED',
      'PPG_RED_PD1',
    ]);
    expect(l.row(sample)).toEqual([142000, 152992, 421392, 455112, 408128, 447216]);
  });

  it('without the bit the columns are as before', () => {
    const s = hubDecoder(0x00, GREEN | RED);
    const [sample] = s.parsePayload(hex('01 | 01 00 00 | 02 00 00'));
    expect(verisenseStreamCsvLayout(4, sample)!.columns.map((c) => c.header)).toEqual([
      'PPG_GREEN',
      'PPG_RED',
    ]);
  });
});

describe('package exports (DEV-1629)', () => {
  it('exports the rule', () => {
    expect(sdk.VERISENSE_PPG_BOTH_PDS_BIT).toBe(0x40);
    expect(sdk.VERISENSE_PPG_BOTH_PDS_MIN_FW).toEqual(FW_2_2_0);
    expect(typeof sdk.supportsVerisensePpgBothPds).toBe('function');
    expect(typeof sdk.verisenseHubPpgBothPds).toBe('function');
    expect(typeof sdk.verisensePpgBothPdsActive).toBe('function');
    expect(typeof sdk.decodeVerisensePpgBothPdsHeader).toBe('function');
    expect(sdk.VERISENSE_HUB_PPG_PHOTODIODES.IR).toEqual(['PD2', 'PD1']);
  });
});
