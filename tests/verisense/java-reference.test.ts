/**
 * DEV-1633: Verisense stream payloads decoded as the Java driver decodes them.
 *
 * `fixtures/java-verisense-reference.tsv` is a verbatim subset of
 * shimmer-host-core's `tests/data/java_verisense_data.txt`: real stream
 * payloads, each with the samples the Java driver (`VerisenseDevice`
 * `parseDataBlockMetaData` / `parseDataBlockData`) makes of it. These are the
 * LIS2DW12, LSM6DSV and 1st-generation PPG cases. Every payload is replayed
 * through VerisenseBleDevice's stream path, with no calibration read from the
 * device, so the decoders use their built-in defaults, as Java does.
 *
 * What they hold the web SDK to:
 * - 1st-generation PPG: channels from GEN_CFG_1, the ADC range from byte 60,
 *   each element most significant byte first and masked to 19 bits, the 16
 *   bytes of LED currents a stream frame carries left out, values in nA.
 * - LIS2DW12 (1st generation): the default alignment applied as the firmware
 *   seeds it, [y, z, x] / sens.
 * - LSM6DSV accel and gyro: [y, z, x] / sens with Java's sensitivities; the
 *   LIS2MDL mag behind it: [x, z, y] / 667, in gauss (local_flux).
 *
 * Java multiplies by a precomputed inverse matrix, so a value can differ from
 * plain division in its last bit: the comparison allows 1e-12 relative.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import type { StreamPacket } from '../../src/devices/verisense/VerisenseTypes.js';
import { VERISENSE_DEFAULT_CALIBRATION_WARNING } from '../../src/devices/verisense/calibrationDefaults.js';

interface JavaRow {
  columns: string[];
  values: number[];
}
interface JavaBlock {
  index: number;
  payload: Uint8Array;
  rows: JavaRow[];
}
interface JavaCase {
  name: string;
  hardware: [number, number];
  mode: string;
  config: Uint8Array;
  blocks: JavaBlock[];
}

const unhex = (s: string): Uint8Array =>
  Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));

function readCases(): JavaCase[] {
  const path = fileURLToPath(new URL('./fixtures/java-verisense-reference.tsv', import.meta.url));
  const cases = new Map<string, JavaCase>();
  let columns: string[] = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const f = line.split('\t');
    const [kind, name] = f;
    if (kind === 'CASE') {
      cases.set(name, {
        name,
        hardware: [Number(f[2]), Number(f[3])],
        mode: f[7],
        config: unhex(f[8]),
        blocks: [],
      });
    } else if (kind === 'BLOCK') {
      cases.get(name)!.blocks.push({ index: Number(f[2]), payload: unhex(f[3]), rows: [] });
    } else if (kind === 'COLUMNS') {
      columns = f.slice(3);
    } else if (kind === 'SAMPLE') {
      const c = cases.get(name)!;
      const block = c.blocks.find((b) => b.index === Number(f[2]))!;
      block.rows.push({ columns, values: f.slice(5).map(Number) });
    }
  }
  return [...cases.values()];
}

const CASES = readCases();

/** Equal within 1e-12 relative (Java's precomputed inverse can move the last bit). */
function expectClose(actual: number, expected: number, what: string): void {
  const tol = 1e-12 * Math.max(Math.abs(actual), Math.abs(expected));
  if (Math.abs(actual - expected) > tol) {
    expect.fail(`${what}: ${actual}, Java ${expected}`);
  }
}

/** The (UNCAL, CAL) pairs of one Java row by channel name, with the CAL unit. */
function javaChannels(row: JavaRow): Map<string, { raw: number; cal: number; unit: string }> {
  const out = new Map<string, { raw: number; cal: number; unit: string }>();
  row.columns.forEach((col, i) => {
    const [channel, format, unit] = col.split('|');
    const entry = out.get(channel) ?? { raw: NaN, cal: NaN, unit: '' };
    if (format === 'UNCAL') entry.raw = row.values[i];
    else {
      entry.cal = row.values[i];
      entry.unit = unit;
    }
    out.set(channel, entry);
  });
  return out;
}

/** Replay every block of a case through the client's stream path. */
function replay(c: JavaCase): { packets: StreamPacket[]; statuses: string[] } {
  const client = new VerisenseBleDevice({ debug: false });
  const statuses: string[] = [];
  client.onStatus = (msg) => statuses.push(msg);
  client.applyOperationalConfig(c.config);
  const packets: StreamPacket[] = [];
  client.on<StreamPacket>('streamPacket', (p) => packets.push(p));
  const handle = (client as unknown as { _handleStreamingPayload(p: Uint8Array): void })
    ._handleStreamingPayload;
  for (const block of c.blocks) handle.call(client, block.payload);
  return { packets, statuses };
}

type Triple = { raw: number[]; cal: number[]; units: string };

const AXES = ['X', 'Y', 'Z'] as const;

function compareTriple(
  ours: Triple,
  java: Map<string, { raw: number; cal: number }>,
  prefix: string,
  what: string,
): void {
  AXES.forEach((axis, i) => {
    const j = java.get(`${prefix}_${axis}`)!;
    expect(ours.raw[i], `${what} ${prefix}_${axis} raw`).toBe(j.raw);
    expectClose(ours.cal[i], j.cal, `${what} ${prefix}_${axis} cal`);
  });
}

describe('Verisense stream payloads decode as the Java driver decodes them (DEV-1633)', () => {
  it('has the cases', () => {
    expect(CASES.map((c) => c.name)).toEqual([
      'lis2dw12_range0',
      'lis2dw12_range1',
      'lis2dw12_range2',
      'lis2dw12_range3',
      'ppg_channels0',
      'ppg_channels1',
      'ppg_channels2',
      'ppg_channels3',
      'ppg_channels4',
      'ppg_channels5',
      'ppg_adc_range0',
      'ppg_adc_range1',
      'ppg_adc_range2',
      'ppg_adc_range3',
      'lsm6dsv_0',
      'lsm6dsv_1',
      'lsm6dsv_2',
      'lsm6dsv_3',
      'lsm6dsv_4',
      'lsm6dsv_5',
      'lsm6dsv_6',
      'lsm6dsv_7',
      'lsm6dsv_8',
      'lsm6dsv_9',
    ]);
  });

  for (const c of CASES.filter((x) => x.name.startsWith('lis2dw12'))) {
    it(`${c.name}: LIS2DW12 on SR${c.hardware[0]}-${c.hardware[1]}`, () => {
      const { packets, statuses } = replay(c);
      expect(packets).toHaveLength(c.blocks.length);
      c.blocks.forEach((block, b) => {
        const ours = packets[b].decoded as Triple[];
        expect(ours).toHaveLength(block.rows.length);
        block.rows.forEach((row, s) =>
          compareTriple(ours[s], javaChannels(row), 'Accel1', `block ${b} sample ${s}`),
        );
      });
      expect(statuses.filter((m) => m === VERISENSE_DEFAULT_CALIBRATION_WARNING)).toHaveLength(1);
    });
  }

  for (const c of CASES.filter((x) => x.name.startsWith('ppg'))) {
    it(`${c.name}: 1st-generation PPG on SR${c.hardware[0]}-${c.hardware[1]}`, () => {
      const { packets } = replay(c);
      expect(packets).toHaveLength(c.blocks.length);
      c.blocks.forEach((block, b) => {
        const ours = packets[b].decoded as Array<
          Record<string, { raw: number; cal: number; units: { raw: string; cal: string } }>
        >;
        expect(ours, `block ${b}`).toHaveLength(block.rows.length);
        block.rows.forEach((row, s) => {
          const java = javaChannels(row);
          // Java names them PPG_Red, PPG_IR, PPG_Green, PPG_Blue
          const names = [...java.keys()].map((k) => k.replace('PPG_', '').toUpperCase());
          expect(Object.keys(ours[s]).filter((k) => k !== 'timestamps')).toEqual(names);
          for (const [javaName, j] of java) {
            const ch = ours[s][javaName.replace('PPG_', '').toUpperCase()];
            expect(ch.raw, `block ${b} sample ${s} ${javaName} raw`).toBe(j.raw);
            expectClose(ch.cal, j.cal, `block ${b} sample ${s} ${javaName} cal`);
            expect(ch.units.cal).toBe(j.unit); // nA
          }
        });
      });
    });
  }

  for (const c of CASES.filter((x) => x.name.startsWith('lsm6dsv'))) {
    it(`${c.name}: LSM6DSV and LIS2MDL on SR${c.hardware[0]}-${c.hardware[1]}`, () => {
      const { packets, statuses } = replay(c);
      expect(packets).toHaveLength(c.blocks.length);
      c.blocks.forEach((block, b) => {
        const ours = packets[b].decoded as Array<{
          accel: Triple | null;
          gyro: Triple | null;
          mag: Triple | null;
        }>;
        // Java puts an accel and a gyro reading on one row, and the mag on rows of
        // its own; the web SDK gives one sample per FIFO entry. Compared stream by
        // stream, in order.
        for (const [stream, prefix] of [
          ['accel', 'Accel2'],
          ['gyro', 'Gyro'],
          ['mag', 'Mag'],
        ] as const) {
          const java = block.rows
            .map(javaChannels)
            .filter((ch) => ch.has(`${prefix}_X`) && !Number.isNaN(ch.get(`${prefix}_X`)!.raw));
          let mine = ours.map((s) => s[stream]).filter((t): t is Triple => t !== null);
          if (c.name === 'lsm6dsv_8' && stream === 'gyro') {
            // Accel at 30 Hz, gyro at 120 Hz: Java pairs one gyro reading with
            // each accel reading and drops the rest (a driver departure
            // shimmer-host-core records too). Every reading Java keeps is one
            // of ours, in order.
            expect(mine).toHaveLength(48);
            expect(java).toHaveLength(12);
            let from = 0;
            mine = java.map((j) => {
              const at = mine.findIndex(
                (t, i) =>
                  i >= from && t.raw.every((v, k) => v === j.get(`${prefix}_${AXES[k]}`)!.raw),
              );
              expect(at, `block ${b} gyro reading Java kept`).toBeGreaterThanOrEqual(0);
              from = at + 1;
              return mine[at];
            });
          }
          expect(mine, `block ${b} ${stream}`).toHaveLength(java.length);
          java.forEach((j, s) => {
            compareTriple(mine[s], j, prefix, `block ${b} ${stream} ${s}`);
            const unit =
              stream === 'accel' ? 'm/(s^2)' : stream === 'gyro' ? 'deg/s' : 'local_flux';
            expect(j.get(`${prefix}_X`)!.unit).toBe(unit);
            // The SDK spells the accel unit 'm/s^2'; the mag is now Java's local_flux.
            if (stream === 'mag') expect(mine[s].units).toBe(unit);
          });
        }
      });
      expect(statuses.filter((m) => m === VERISENSE_DEFAULT_CALIBRATION_WARNING)).toHaveLength(1);
    });
  }
});
