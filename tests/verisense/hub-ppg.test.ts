import { describe, it, expect } from 'vitest';
import { SensorPPG } from '../../src/devices/verisense/sensors/SensorPPG.js';
import {
  VERISENSE_HUB_PPG_CHANNELS,
  VERISENSE_HUB_PPG_CHANNELS_MIN_FW,
  VERISENSE_HUB_PPG_FULL_SCALE,
  VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING,
  supportsVerisenseHubPpgChannels,
  verisenseHubPpgBlockChannels,
  verisenseHubPpgChannels,
  verisenseHubPpgLegacyColumns,
  verisenseHubPpgRateHz,
  type VerisenseHubPpgChannel,
} from '../../src/devices/verisense/hubPpg.js';
import { createBlankVerisenseOperationalConfig } from '../../src/devices/verisense/operationalConfig.js';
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

// DEV-1593, DEV-1619 and DEV-1612: the second-generation (hub) PPG block,
// sensor id 4. From firmware 2.2.0 it is [count:u8] then count samples of only
// the enabled channels of green, IR, red, each a signed 24-bit value; before
// it, N x 9 bytes of three unsigned words whose "IR" and "red" are not IR and
// red. The rate is 25 Hz, or 200 Hz from 2.2.0 with PPG_SR >= 2, never the
// 1st-gen PPG_SR / SMP_AVE rule.

/** Little-endian 24-bit bytes of a value, signed or not. */
const u24 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];

const FW_2_2_0 = { major: 2, minor: 2, internal: 0 };
const FW_2_1_5 = { major: 2, minor: 1, internal: 5 };

const BIT: Record<VerisenseHubPpgChannel, number> = { GREEN: 0x40, IR: 0x10, RED: 0x20 };
const BLUE = 0x04;

/** A blank v9 op config with the given hub PPG channels enabled and PPG_SR code. */
function opWith(channels: readonly VerisenseHubPpgChannel[], ppgSr = 0, extraGenCfg1 = 0) {
  const op = createBlankVerisenseOperationalConfig();
  op[OP_IDX.GEN_CFG_1] = channels.reduce((b, ch) => b | BIT[ch], extraGenCfg1);
  op[OP_IDX.PPG_MODE_CONFIG2] = (ppgSr & 0x07) << 2;
  return op;
}

/** A hub-mode decoder for the given firmware and config. */
function hubSensor(
  fw: typeof FW_2_2_0 | null,
  channels: readonly VerisenseHubPpgChannel[] = VERISENSE_HUB_PPG_CHANNELS,
  ppgSr = 0,
): SensorPPG {
  const s = new SensorPPG();
  s.setHubMode(true);
  s.setFirmwareVersion(fw);
  s.applyOperationalConfig(opWith(channels, ppgSr));
  return s;
}

/** Every non-empty subset of green, IR, red, each in block order. */
const SUBSETS: VerisenseHubPpgChannel[][] = [
  ['GREEN'],
  ['IR'],
  ['RED'],
  ['GREEN', 'IR'],
  ['GREEN', 'RED'],
  ['IR', 'RED'],
  ['GREEN', 'IR', 'RED'],
];

/** A distinct value per channel and sample, in the signed 20-bit range; IR negative. */
const value = (ch: VerisenseHubPpgChannel, i: number): number =>
  ({ GREEN: 0x012345, IR: -0x054321, RED: 0x07fff0 })[ch] + 3 * i;

describe('hub PPG helpers', () => {
  it('2.2.0 is the first firmware with the count and the enabled channels only', () => {
    expect(VERISENSE_HUB_PPG_CHANNELS_MIN_FW).toEqual(FW_2_2_0);
    expect(supportsVerisenseHubPpgChannels(FW_2_2_0)).toBe(true);
    expect(supportsVerisenseHubPpgChannels({ major: 2, minor: 2, internal: 7 })).toBe(true);
    expect(supportsVerisenseHubPpgChannels({ major: 2, minor: 10, internal: 0 })).toBe(true);
    expect(supportsVerisenseHubPpgChannels({ major: 3, minor: 0, internal: 0 })).toBe(true);
    expect(supportsVerisenseHubPpgChannels(FW_2_1_5)).toBe(false);
    expect(supportsVerisenseHubPpgChannels({ major: 2, minor: 1, internal: 999 })).toBe(false);
    expect(supportsVerisenseHubPpgChannels({ major: 1, minor: 9, internal: 0 })).toBe(false);
    expect(supportsVerisenseHubPpgChannels(null)).toBe(false); // unknown = older
  });

  it('reads the enables from GEN_CFG_1 in block order, ignoring blue', () => {
    for (const subset of SUBSETS) {
      expect(verisenseHubPpgChannels(opWith(subset))).toEqual(subset);
      expect(verisenseHubPpgChannels(opWith(subset, 0, BLUE))).toEqual(subset);
    }
    expect(verisenseHubPpgChannels(opWith([], 0, BLUE))).toEqual([]);
    expect(verisenseHubPpgChannels(opWith([]))).toEqual([]);
    // GSR (0x80) and ECG (0x08) share the byte and are not PPG.
    expect(verisenseHubPpgChannels(opWith(['IR'], 0, 0x88))).toEqual(['IR']);
    expect(verisenseHubPpgChannels(new Uint8Array(2))).toEqual([]); // too short
    expect(verisenseHubPpgChannels(null)).toEqual([]);
  });

  it('a block carries the enabled channels from 2.2.0 and all three before it', () => {
    const op = opWith(['GREEN', 'RED']);
    expect(verisenseHubPpgBlockChannels(op, FW_2_2_0)).toEqual(['GREEN', 'RED']);
    expect(verisenseHubPpgBlockChannels(op, FW_2_1_5)).toEqual(['GREEN', 'IR', 'RED']);
    expect(verisenseHubPpgBlockChannels(op, null)).toEqual(['GREEN', 'IR', 'RED']);
  });

  it('rate: 200 Hz from 2.2.0 with PPG_SR >= 2, otherwise 25 Hz', () => {
    for (let sr = 0; sr < 8; sr++) {
      expect(verisenseHubPpgRateHz(opWith(['GREEN'], sr), FW_2_2_0)).toBe(sr >= 2 ? 200 : 25);
      // Older firmware ignores PPG_SR on the hub.
      expect(verisenseHubPpgRateHz(opWith(['GREEN'], sr), FW_2_1_5)).toBe(25);
      expect(verisenseHubPpgRateHz(opWith(['GREEN'], sr), null)).toBe(25);
    }
    expect(verisenseHubPpgRateHz(null, FW_2_2_0)).toBe(25);
    expect(verisenseHubPpgRateHz(new Uint8Array(40), FW_2_2_0)).toBe(25); // no byte 60
  });

  it('the rate ignores SMP_AVE, unlike the 1st-gen rule (DEV-1612)', () => {
    const op = opWith(['GREEN'], 3); // 1st gen: 400 Hz
    op[OP_IDX.PPG_FIFO_CONFIG] = 2 << 5; // 1st gen: / 4 = 100 Hz
    expect(verisenseHubPpgRateHz(op, FW_2_2_0)).toBe(200);
    expect(verisenseHubPpgRateHz(op, FW_2_1_5)).toBe(25);
  });

  it('is exported from the package entry point', () => {
    expect(sdk.VERISENSE_HUB_PPG_CHANNELS_MIN_FW).toEqual(FW_2_2_0);
    expect(sdk.verisenseHubPpgRateHz).toBe(verisenseHubPpgRateHz);
    expect(sdk.verisenseHubPpgChannels).toBe(verisenseHubPpgChannels);
    expect(sdk.verisenseHubPpgBlockChannels).toBe(verisenseHubPpgBlockChannels);
    expect(sdk.supportsVerisenseHubPpgChannels).toBe(supportsVerisenseHubPpgChannels);
    expect(sdk.VERISENSE_HUB_PPG_CHANNELS).toEqual(['GREEN', 'IR', 'RED']);
    expect(sdk.verisenseHubPpgLegacyColumns).toBe(verisenseHubPpgLegacyColumns);
    expect(sdk.VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING).toBe(
      VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING,
    );
    expect(sdk.VERISENSE_HUB_PPG_FULL_SCALE).toBe(524287);
  });
});

describe('SensorPPG hub block from firmware 2.2.0', () => {
  it.each(SUBSETS.map((s) => [s.join('+'), s] as const))(
    'decodes [count] + samples of %s only',
    (_name, subset) => {
      const s = hubSensor(FW_2_2_0, subset);
      expect(s.hubChannels).toEqual(subset);
      const count = 3;
      const bytes = [count];
      for (let i = 0; i < count; i++) for (const ch of subset) bytes.push(...u24(value(ch, i)));
      expect(bytes).toHaveLength(1 + count * subset.length * 3);

      const out = s.parsePayload(Uint8Array.from(bytes));
      expect(out).toHaveLength(count);
      out.forEach((sample, i) => {
        expect(Object.keys(sample.ledCounts!)).toEqual(subset);
        for (const ch of subset) expect(sample.ledCounts![ch]).toBe(value(ch, i));
        // The [green, IR, red] triple only when all three are there.
        if (subset.length === 3) {
          expect(sample.leds).toEqual([value('GREEN', i), value('IR', i), value('RED', i)]);
        } else {
          expect(sample.leds).toBeUndefined();
        }
        expect(sample).not.toHaveProperty('GREEN');
      });
      expect(s.hubBlockErrors).toBe(0);
    },
  );

  it('spec vector: green + red, count 2, 13 bytes', () => {
    const s = hubSensor(FW_2_2_0, ['GREEN', 'RED']);
    const bytes = Uint8Array.from([
      0x02,
      ...[0x01, 0x02, 0x03], // G0
      ...[0x04, 0x05, 0x16], // R0
      ...[0x07, 0x08, 0x09], // G1
      ...[0x0a, 0x0b, 0x1c], // R1
    ]);
    expect(bytes).toHaveLength(13);
    expect(s.parsePayload(bytes).map((x) => x.ledCounts)).toEqual([
      { GREEN: 0x030201, RED: 0x160504 },
      { GREEN: 0x090807, RED: 0x1c0b0a },
    ]);
  });

  it('spec vector: IR only, count 3, 10 bytes', () => {
    const s = hubSensor(FW_2_2_0, ['IR']);
    const bytes = Uint8Array.from([0x03, ...u24(0x0a0b0c), ...u24(0x0d0e0f), ...u24(0x101112)]);
    expect(bytes).toHaveLength(10);
    expect(s.parsePayload(bytes).map((x) => x.ledCounts)).toEqual([
      { IR: 0x0a0b0c },
      { IR: 0x0d0e0f },
      { IR: 0x101112 },
    ]);
  });

  it('spec vector: all three, count 1, 10 bytes; the same bytes misparse as 2.1.x', () => {
    const bytes = Uint8Array.from([0x01, ...u24(0x111111), ...u24(0x222222), ...u24(0x1f3333)]);
    expect(bytes).toHaveLength(10);

    const [sample] = hubSensor(FW_2_2_0).parsePayload(bytes);
    expect(sample.ledCounts).toEqual({ GREEN: 0x111111, IR: 0x222222, RED: 0x1f3333 });
    expect(sample.leds).toEqual([0x111111, 0x222222, 0x1f3333]);

    // Read with the version, or the count byte lands in green.
    const old = hubSensor(FW_2_1_5).parsePayload(bytes);
    expect(old).toHaveLength(1);
    expect(old[0].ledCounts!.GREEN).toBe(0x111101);
  });

  it('values are signed 24-bit (DEV-1619): the spec vectors', () => {
    const s = hubSensor(FW_2_2_0, ['RED']);
    const read = (b: number[]) => s.parsePayload(Uint8Array.from([1, ...b]))[0].ledCounts!.RED;
    expect(read([0xff, 0xff, 0xff])).toBe(-1);
    expect(read([0xff, 0xff, 0x07])).toBe(524287); // full scale
    expect(read([0x00, 0x00, 0xf8])).toBe(-524288);
    expect(read([0x00, 0x00, 0x00])).toBe(0);
    expect(read([0x00, 0x00, 0x80])).toBe(-0x800000); // bit 23 alone is the sign
  });

  it('exposure/ALC overflow reads full scale, 0x07FFFF', () => {
    expect(VERISENSE_HUB_PPG_FULL_SCALE).toBe(0x07ffff);
    const [sample] = hubSensor(FW_2_2_0).parsePayload(
      Uint8Array.from([1, ...u24(0x07ffff), ...u24(0x07ffff), ...u24(0x07ffff)]),
    );
    expect(sample.leds).toEqual([524287, 524287, 524287]);
  });

  it('gives no legacy-columns warning', () => {
    const s = hubSensor(FW_2_2_0);
    const warnings: string[] = [];
    s.onLegacyHubColumns = (w) => warnings.push(w);
    s.parsePayload(Uint8Array.from([1, ...u24(1), ...u24(2), ...u24(3)]));
    expect(warnings).toEqual([]);
    expect(s.legacyHubColumnsSeen).toBe(false);
  });

  it('a block with no channel enabled is an error, and yields nothing', () => {
    // Only blue: there is no blue LED, so no hub PPG from 2.2.0.
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion(FW_2_2_0);
    s.applyOperationalConfig(opWith([], 0, BLUE));
    expect(s.hubChannels).toEqual([]);
    expect(s.parsePayload(Uint8Array.from([1, 1, 2, 3]))).toEqual([]);
    expect(s.hubBlockErrors).toBe(1);
    expect(s.lastHubBlockError).toMatch(/no PPG channel/);
  });

  it('a block before any config is an error on 2.2.0, and yields nothing', () => {
    const s = new SensorPPG();
    s.setHubMode(true);
    s.setFirmwareVersion(FW_2_2_0);
    expect(s.parsePayload(Uint8Array.from([1, 1, 2, 3]))).toEqual([]);
    expect(s.hubBlockErrors).toBe(1);
    expect(s.lastHubBlockError).toMatch(/before any operational config/);
  });

  it('a count that does not match the length is an error; whole samples are kept', () => {
    const s = hubSensor(FW_2_2_0, ['IR']);
    // Count 3, two samples present.
    const short = s.parsePayload(Uint8Array.from([3, ...u24(1), ...u24(2)]));
    expect(short.map((x) => x.ledCounts!.IR)).toEqual([1, 2]);
    expect(s.hubBlockErrors).toBe(1);
    expect(s.lastHubBlockError).toMatch(/7 bytes, expected 10/);

    // Count 1, a second sample's bytes behind it.
    const long = s.parsePayload(Uint8Array.from([1, ...u24(1), ...u24(2)]));
    expect(long.map((x) => x.ledCounts!.IR)).toEqual([1]);
    expect(s.hubBlockErrors).toBe(2);

    // An empty block has no count byte.
    expect(s.parsePayload(new Uint8Array(0))).toEqual([]);
    expect(s.hubBlockErrors).toBe(3);
  });

  it('count 0 is an empty block, not an error', () => {
    const s = hubSensor(FW_2_2_0, ['GREEN']);
    expect(s.parsePayload(Uint8Array.from([0]))).toEqual([]);
    expect(s.hubBlockErrors).toBe(0);
  });
});

describe('SensorPPG hub block before firmware 2.2.0', () => {
  it('spec vector: fw 2.1.5, 2 samples, 18 bytes, no count, all three channels', () => {
    // Only green is enabled, and the block still carries all three.
    const s = hubSensor(FW_2_1_5, ['GREEN']);
    expect(s.hubChannels).toEqual(['GREEN', 'IR', 'RED']);
    const bytes = Uint8Array.from([
      ...u24(0x010101),
      ...u24(0x020202),
      ...u24(0x1a0303),
      ...u24(0x040404),
      ...u24(0x050505),
      ...u24(0x1b0606),
    ]);
    expect(bytes).toHaveLength(18);
    const out = s.parsePayload(bytes);
    expect(out.map((x) => x.leds)).toEqual([
      [0x010101, 0x020202, 0x1a0303],
      [0x040404, 0x050505, 0x1b0606],
    ]);
    expect(out[0].ledCounts).toEqual({ GREEN: 0x010101, IR: 0x020202, RED: 0x1a0303 });
    expect(s.hubBlockErrors).toBe(0);
  });

  it('keeps the values unsigned and unmasked, as before (DEV-1619)', () => {
    // A bench-like frame: "red" is IR on PD2 with the FIFO tag 1 in its top
    // nibble, and the overflow code is 0xB7FFFF. Neither is reinterpreted.
    const s = hubSensor(FW_2_1_5);
    const [sample] = s.parsePayload(
      Uint8Array.from([...u24(0x0f1234), ...u24(0xb7ffff), ...u24(0x16abcd)]),
    );
    expect(sample.leds).toEqual([0x0f1234, 0xb7ffff, 0x16abcd]);
    expect(sample.ledCounts!.IR).toBe(12058623);
    expect(sample.ledCounts!.RED).toBe(1485773);
  });

  it('warns once per firmware report that "IR" and "red" are not IR and red', () => {
    const s = hubSensor(FW_2_1_5);
    const warnings: string[] = [];
    s.onLegacyHubColumns = (w) => warnings.push(w);
    const block = Uint8Array.from([...u24(1), ...u24(2), ...u24(3)]);

    expect(s.parsePayload(new Uint8Array(0))).toEqual([]); // nothing decoded: no warning
    expect(warnings).toEqual([]);
    expect(s.legacyHubColumnsSeen).toBe(false);

    s.parsePayload(block);
    s.parsePayload(block);
    expect(warnings).toEqual([VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING]);
    expect(s.legacyHubColumnsSeen).toBe(true);

    // A new connection reports the firmware again, and re-arms it.
    s.setFirmwareVersion(FW_2_1_5);
    expect(s.legacyHubColumnsSeen).toBe(false);
    s.parsePayload(block);
    expect(warnings).toHaveLength(2);
  });

  it('the warning names what each column holds', () => {
    expect(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING).toMatch(/2\.2\.0/);
    expect(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING).toMatch(/"IR" is green/);
    expect(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING).toMatch(/"red" is IR/);
    expect(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING).toMatch(/red is not\s+recorded/);
  });

  it('verisenseHubPpgLegacyColumns: before 2.2.0, unknown counting as before', () => {
    expect(verisenseHubPpgLegacyColumns(FW_2_1_5)).toBe(true);
    expect(verisenseHubPpgLegacyColumns({ major: 2, minor: 1, internal: 999 })).toBe(true);
    expect(verisenseHubPpgLegacyColumns(null)).toBe(true);
    expect(verisenseHubPpgLegacyColumns(undefined)).toBe(true);
    expect(verisenseHubPpgLegacyColumns(FW_2_2_0)).toBe(false);
    expect(verisenseHubPpgLegacyColumns({ major: 3, minor: 0, internal: 0 })).toBe(false);
  });

  it('unknown firmware is read as older, and warned about', () => {
    const s = hubSensor(null, ['IR']);
    const warnings: string[] = [];
    s.onLegacyHubColumns = (w) => warnings.push(w);
    const out = s.parsePayload(Uint8Array.from([...u24(1), ...u24(2), ...u24(3)]));
    expect(out.map((x) => x.leds)).toEqual([[1, 2, 3]]);
    expect(warnings).toEqual([VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING]);
  });

  it('a 1st-gen decoder never warns', () => {
    const s = new SensorPPG();
    const warnings: string[] = [];
    s.onLegacyHubColumns = (w) => warnings.push(w);
    s.setChannels({ RED: true });
    expect(s.parsePayload(Uint8Array.from(u24(5)))).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});

describe('SensorPPG hub rate (DEV-1612)', () => {
  it('runs at 200 Hz on 2.2.0 with PPG_SR >= 2, 25 Hz below it', () => {
    expect(hubSensor(FW_2_2_0, ['GREEN'], 2).samplingRateHz).toBe(200);
    expect(hubSensor(FW_2_2_0, ['GREEN'], 7).samplingRateHz).toBe(200);
    expect(hubSensor(FW_2_2_0, ['GREEN'], 1).samplingRateHz).toBe(25);
    expect(hubSensor(FW_2_2_0, ['GREEN'], 0).samplingRateHz).toBe(25);
  });

  it('older firmware stays at 25 Hz even with PPG_SR >= 2', () => {
    for (let sr = 0; sr < 8; sr++) {
      expect(hubSensor(FW_2_1_5, ['GREEN'], sr).samplingRateHz).toBe(25);
      expect(hubSensor(null, ['GREEN'], sr).samplingRateHz).toBe(25);
    }
  });

  it('does not use the 1st-gen PPG_SR / SMP_AVE rule', () => {
    // PPG_SR 1 (100 Hz) with SMP_AVE 2 (/4) gave 25 Hz by chance; PPG_SR 0
    // (50 Hz) with no averaging gave 50 Hz, twice the hub's rate.
    const op = opWith(['GREEN'], 0);
    op[OP_IDX.PPG_FIFO_CONFIG] = 0;
    const s = new SensorPPG();
    s.setHubMode(true);
    s.applyOperationalConfig(op);
    expect(s.samplingRateHz).toBe(25);
  });

  it('follows whichever of config, hub mode and firmware arrives last', () => {
    const s = new SensorPPG();
    s.applyOperationalConfig(opWith(['GREEN'], 3)); // 1st gen: 400 Hz
    expect(s.samplingRateHz).toBe(400);
    s.setHubMode(true);
    expect(s.samplingRateHz).toBe(25);
    s.setFirmwareVersion(FW_2_2_0);
    expect(s.samplingRateHz).toBe(200);
    s.setFirmwareVersion(null);
    expect(s.samplingRateHz).toBe(25);
    s.setHubMode(false);
    expect(s.samplingRateHz).toBe(400);
  });

  it.each([
    [200, 2, 5],
    [25, 0, 40],
  ])('times samples %i Hz apart back from the end tick', (rate, ppgSr, stepMs) => {
    const s = hubSensor(FW_2_2_0, ['GREEN', 'IR'], ppgSr);
    expect(s.samplingRateHz).toBe(rate);
    const decoded = s.parsePayload(
      Uint8Array.from([3, ...u24(1), ...u24(2), ...u24(3), ...u24(4), ...u24(5), ...u24(6)]),
    );
    const end = s.getTimestampUnwrappedMillis(32768, 5_000); // 1000 ms
    const ts = s.computeSampleTimestamps(decoded, {
      tsLastSampleMillis: end.shimmerMillis,
      systemTsLastSampleMillis: 5_000,
      systemOffsetFirstTime: end.systemOffsetFirstTime,
    });
    expect(ts.map((t) => t.tsMillis)).toEqual([1000 - 2 * stepMs, 1000 - stepMs, 1000]);
  });
});

// ---------------------------------------------------------------------------
// End to end: the client learns the firmware from the production config and
// the enables from the op config, then decodes a stream frame.
// ---------------------------------------------------------------------------

/** A device on a loopback link that answers config reads with these blobs. */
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

/** A CRC-framed hub PPG (sensor 4) stream frame. */
function ppgFrame(tick: number, data: number[]): Uint8Array {
  const body = [0x04, tick & 0xff, (tick >> 8) & 0xff, (tick >> 16) & 0xff, ...data];
  const crc = crc16_ccitt_false(new Uint8Array(body));
  const len = body.length + 2;
  return new Uint8Array([STREAM_FRAME_HEADER, len & 0xff, len >> 8, ...body, crc & 0xff, crc >> 8]);
}

describe('VerisenseBleDevice hub PPG on firmware 2.2.0', () => {
  it('decodes the enabled channels at 200 Hz from a stream frame', async () => {
    const { v, t } = await connectedPulsePlus(FW_2_2_0, opWith(['IR', 'RED'], 2));
    expect(v.ppg.hubMode).toBe(true);
    expect(v.ppg.firmwareVersion).toEqual(FW_2_2_0);
    expect(v.ppg.hubChannels).toEqual(['IR', 'RED']);
    expect(v.ppg.samplingRateHz).toBe(200);

    const packets: StreamPacket[] = [];
    const statuses: string[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    v.onStatus = (msg) => statuses.push(msg);
    await v.startStreaming();
    t.notify(ppgFrame(32768, [2, ...u24(0x0a), ...u24(-0x1b), ...u24(0x0c), ...u24(0x07ffff)]));

    expect(packets).toHaveLength(1);
    const decoded = packets[0].decoded as Array<{
      ledCounts: Record<string, number>;
      leds?: unknown;
      timestamps: { tsMillis: number };
    }>;
    expect(decoded.map((d) => d.ledCounts)).toEqual([
      { IR: 0x0a, RED: -0x1b },
      { IR: 0x0c, RED: 524287 },
    ]);
    expect(decoded[0].leds).toBeUndefined();
    expect(decoded.map((d) => d.timestamps.tsMillis)).toEqual([995, 1000]);
    expect(statuses).not.toContain(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING);
  });

  it('reads the old layout at 25 Hz on firmware 2.1.5, and warns once', async () => {
    const { v, t } = await connectedPulsePlus(FW_2_1_5, opWith(['IR', 'RED'], 2));
    expect(v.ppg.hubChannels).toEqual(['GREEN', 'IR', 'RED']);
    expect(v.ppg.samplingRateHz).toBe(25);
    expect(verisenseHubPpgLegacyColumns(v.getReportedFirmwareVersion())).toBe(true);

    const packets: StreamPacket[] = [];
    const statuses: string[] = [];
    v.on<StreamPacket>('streamPacket', (p) => packets.push(p));
    v.onStatus = (msg) => statuses.push(msg);
    await v.startStreaming();
    const words = [...u24(0x0f1234), ...u24(0x0e2345), ...u24(0x16abcd)];
    t.notify(ppgFrame(32768, words));
    t.notify(ppgFrame(32768 * 2, words));

    expect(packets).toHaveLength(2);
    expect((packets[1].decoded as Array<{ leds: number[] }>)[0].leds).toEqual([
      0x0f1234, 0x0e2345, 0x16abcd,
    ]);
    expect(statuses.filter((m) => m === VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING)).toHaveLength(1);
  });
});
