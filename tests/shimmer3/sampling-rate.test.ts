/**
 * DEV-1631: the sampling rate to divider conversion is the Java driver's,
 * in the InfoMem writer and in both clients' setSamplingRate.
 *
 * Java corrects a rate before it writes it (`ShimmerDevice.correctSamplingRate`:
 * clamped to 1-2048 Hz, the clock over the next divider up if within 0.05 of
 * exact, else over the one below, rounded to two decimals) and writes
 * `Math.round(32768 / rate)` (`convertSamplingRateFreqToBytes`). The SDK's
 * InfoMem writer rounded the uncorrected rate (100 Hz wrote 328), and its
 * setSamplingRate floored it (10 Hz wrote 3276).
 *
 * The vectors are shimmer-host-core's: what the Java driver set and wrote for
 * 36 rates (tests/data/java_config_sampling_rate.txt, from
 * tools/java-reference/ConfigWriteReference.java at Shimmer-Java-Android-API
 * master 667c93c8), bytes 0-1 read as the divider.
 */
import { describe, it, expect } from 'vitest';
import {
  correctShimmerSamplingRate,
  samplingRateToDivisor,
  divisorToSamplingRate,
} from '../../src/devices/shimmer3/samplingRate.js';
import { parseInfoMem, generateInfoMem, INFOMEM_SIZE } from '../../src/devices/infomem/index.js';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { Shimmer3Client } from '../../src/devices/shimmer3/Shimmer3Client.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { CTX } from '../infomem/fixtures.js';

/** [asked Hz, the rate Java set, the divider Java wrote] */
const JAVA: ReadonlyArray<readonly [number, number, number]> = [
  [1.0, 1.0, 32768],
  [1.5, 1.5, 21845],
  [3.0, 3.0, 10923],
  [7.5, 7.5, 4369],
  [10.0, 10.0, 3277],
  [12.5, 12.5, 2621],
  [13.1072, 13.11, 2499],
  [15.0, 15.0, 2185],
  [20.0, 20.0, 1638],
  [25.0, 25.01, 1310],
  [25.6, 25.6, 1280],
  [30.0, 30.01, 1092],
  [50.0, 50.03, 655],
  [51.2, 51.2, 640],
  [60.0, 60.01, 546],
  [75.0, 75.16, 436],
  [100.0, 100.21, 327],
  [102.4, 102.4, 320],
  [120.0, 120.03, 273],
  [128.0, 128.0, 256],
  [200.0, 201.03, 163],
  [204.8, 204.8, 160],
  [240.0, 240.94, 136],
  [256.0, 256.0, 128],
  [400.0, 404.54, 81],
  [480.0, 481.88, 68],
  [500.0, 504.12, 65],
  [512.0, 512.0, 64],
  [800.0, 799.22, 41],
  [960.0, 963.76, 34],
  [1000.0, 1024.0, 32],
  [1024.0, 1024.0, 32],
  [1600.0, 1638.4, 20],
  [1920.0, 1927.53, 17],
  [2048.0, 2048.0, 16],
  [4000.0, 2048.0, 16],
];

/**
 * 13.1072 Hz is exactly the clock over 2500. Java rounds it to 13.11 Hz and
 * writes 2499; the SDK keeps 2500, so a configuration read from a device that
 * holds it writes it back unchanged.
 */
const EXACT_KEPT = 13.1072;

describe('the Java driver’s rate and divider (DEV-1631)', () => {
  it('corrects every rate as the Java driver does', () => {
    for (const [asked, set] of JAVA) {
      expect(correctShimmerSamplingRate(asked), `${asked} Hz`).toBe(set);
    }
  });

  it('writes the divider the Java driver writes, but keeps an exact one', () => {
    for (const [asked, , divider] of JAVA) {
      const expected = asked === EXACT_KEPT ? 2500 : divider;
      expect(samplingRateToDivisor(asked), `${asked} Hz`).toBe(expected);
    }
  });

  it('keeps every divider a device can hold, from its rate', () => {
    for (let d = 1; d <= 0xffff; d++) {
      const rate = divisorToSamplingRate(d);
      if (samplingRateToDivisor(rate) !== d) {
        throw new Error(`divider ${d} (${rate} Hz) came back as ${samplingRateToDivisor(rate)}`);
      }
    }
  });

  it('corrects a rate that is not a number to 0 Hz, as Java does', () => {
    expect(correctShimmerSamplingRate(Number.NaN)).toBe(0);
  });
});

/** A Shimmer3 configuration, as a device holding `divider` reads. */
function configHolding(divider: number) {
  const raw = new Uint8Array(INFOMEM_SIZE);
  raw[0] = divider & 0xff;
  raw[1] = (divider >> 8) & 0xff;
  return parseInfoMem(raw, CTX.modernShimmer3);
}

const dividerOf = (bytes: Uint8Array): number => bytes[0] | (bytes[1] << 8);

describe('generateInfoMem writes the Java driver’s divider (DEV-1631)', () => {
  it('for a rate asked for', () => {
    for (const [asked, , divider] of JAVA) {
      const cfg = { ...configHolding(64), samplingRateHz: asked };
      const expected = asked === EXACT_KEPT ? 2500 : divider;
      expect(dividerOf(generateInfoMem(cfg, CTX.modernShimmer3)), `${asked} Hz`).toBe(expected);
    }
  });

  it('100 Hz writes 327, where the SDK wrote 328', () => {
    const cfg = { ...configHolding(64), samplingRateHz: 100 };
    expect(dividerOf(generateInfoMem(cfg, CTX.modernShimmer3))).toBe(327);
  });

  it('writes back the divider a configuration was read with', () => {
    for (const d of [8, 16, 64, 327, 328, 2500, 3212, 32768, 0xffff]) {
      expect(dividerOf(generateInfoMem(configHolding(d), CTX.modernShimmer3)), `${d}`).toBe(d);
    }
  });

  it('writes 0 for a rate that is not a positive number, as a divider of 0 reads', () => {
    for (const hz of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const cfg = { ...configHolding(64), samplingRateHz: hz };
      expect(dividerOf(generateInfoMem(cfg, CTX.modernShimmer3)), `${hz}`).toBe(0);
    }
  });
});

describe('setSamplingRate sends the Java driver’s divider (DEV-1631)', () => {
  const ACK = OPCODES.ACK_COMMAND_PROCESSED;
  const SET_SAMPLING_RATE = OPCODES.SET_SAMPLING_RATE_COMMAND;

  async function sent<C extends Shimmer3RClient | Shimmer3Client>(
    client: C,
    t: LoopbackTransport,
    hz: number,
  ): Promise<number> {
    const before = t.writes.length;
    const res = await client.setSamplingRate(hz);
    const cmd = t.writes
      .slice(before)
      .map((w) => w.bytes)
      .find((b) => b[0] === SET_SAMPLING_RATE);
    expect(cmd, `${hz} Hz`).toBeDefined();
    const divider = (cmd as Uint8Array)[1] | ((cmd as Uint8Array)[2] << 8);
    expect(res.divisor).toBe(divider);
    expect(res.appliedHz).toBe(32768 / divider);
    return divider;
  }

  it('Shimmer3RClient', async () => {
    const t = new LoopbackTransport();
    t.setOnWrite((_b, tr) => {
      setTimeout(() => tr.notify([ACK]), 0);
    });
    const client = new Shimmer3RClient({ debug: false });
    await client.connect(t);
    for (const [asked, , divider] of JAVA) {
      const expected = asked === EXACT_KEPT ? 2500 : divider;
      expect(await sent(client, t, asked), `${asked} Hz`).toBe(expected);
    }
  });

  it('Shimmer3Client', async () => {
    // LogAndStream v0.15.0 on a Shimmer3, over a byte stream
    const t = new LoopbackTransport({ capabilities: { framed: false } });
    t.setOnWrite((b, tr) => {
      const reply =
        b[0] === OPCODES.GET_DEVICE_VERSION_COMMAND
          ? [OPCODES.DEVICE_VERSION_RESPONSE, 3]
          : b[0] === OPCODES.GET_FW_VERSION_COMMAND
            ? [OPCODES.FW_VERSION_RESPONSE, 3, 0, 0, 0, 15, 0]
            : b[0] === OPCODES.GET_DAUGHTER_CARD_ID_COMMAND
              ? [ACK, OPCODES.DAUGHTER_CARD_ID_RESPONSE, 3, 48, 4, 2]
              : [ACK];
      setTimeout(() => tr.notify(reply), 0);
    });
    const client = new Shimmer3Client({ debug: false, transport: t });
    await client.connect();
    for (const hz of [10, 100, 10.2, 1000]) {
      expect(await sent(client, t, hz), `${hz} Hz`).toBe(samplingRateToDivisor(hz));
    }
    expect(await sent(client, t, 100)).toBe(327);
    expect(await sent(client, t, 10)).toBe(3277);
  });
});
