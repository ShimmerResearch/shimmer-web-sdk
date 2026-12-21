/**
 * DEV-1701: Shimmer3RClient opts each connection in to the refused-log-start
 * NACK, SET_FEATURE (0xB7) feature FEATURE_LOG_START_NACK (4).
 *
 * log-and-stream-common (`docs/SHIMMER3_BT_COMMUNICATION_PROTOCOL.md` §6.1 and
 * §7.12): with `[0xB7][4][1]` ACKed, a START_LOGGING (0x92) or START_SDBT
 * (0x70) that cannot start a log is NACKed and starts nothing; without it, it
 * is ACKed and does nothing. The opt-in is cleared on every connect and
 * disconnect. Firmware with SET_FEATURE but not feature 4 NACKs it. Firmware
 * older than SET_FEATURE (LogAndStream_Shimmer3R v1.00.052, LogAndStream_Shimmer3
 * v1.00.017) drops the 0xB7 and runs the bytes after it as commands, so it is
 * never sent.
 */
import { describe, it, expect } from 'vitest';
import {
  Shimmer3RClient,
  LogStartRefusedError,
} from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { BT_FEATURE, OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import type { Shimmer3DeviceStatus } from '../../src/devices/shimmer3r/protocol.js';
import { versionReply, ACK, NACK, HW, type FwTuple } from './configFirmware.js';

const OPT_IN = [OPCODES.SET_FEATURE, BT_FEATURE.LOG_START_NACK, 1];
const OPT_OUT = [OPCODES.SET_FEATURE, BT_FEATURE.LOG_START_NACK, 0];
/** Status bytes: idle, docked. */
const IDLE_DOCKED = [0x01, 0x00];

interface Firmware {
  hardwareVersion?: number;
  fw?: FwTuple;
  /** Whether SET_FEATURE knows feature 4. */
  feature4?: boolean;
  /** Whether it answers SET_FEATURE at all (false: an opt-in that times out). */
  answersSetFeature?: boolean;
}

/**
 * A docked sensor, so every log start is refused. It keeps the opt-in for the
 * link it was given on, as the firmware keeps it for the connection: each
 * connect gets a fresh transport, and with it a cleared opt-in.
 */
function docked(firmware: Firmware = {}) {
  const hardwareVersion = firmware.hardwareVersion ?? HW.SHIMMER3R;
  const fw = firmware.fw ?? ([3, 1, 1, 30] as FwTuple);
  const code = fw[1] * 1_000_000 + fw[2] * 1_000 + fw[3];
  const hasSetFeature = code >= (hardwareVersion === HW.SHIMMER3R ? 1_000_052 : 1_000_017);
  const feature4 = firmware.feature4 ?? true;
  const answersSetFeature = firmware.answersSetFeature ?? true;
  const setFeatures: number[][] = [];
  const written: number[] = [];
  let streaming = false;

  const transport = (framed = true): LoopbackTransport => {
    const t = new LoopbackTransport({ capabilities: { framed } });
    let optedIn = false;
    t.setOnWrite((bytes, tr) => {
      const op = bytes[0];
      written.push(op);
      const reply = (msg: number[]): void => {
        setTimeout(() => tr.notify(new Uint8Array(msg)), 0);
      };
      const version = versionReply(op, hardwareVersion, fw);
      if (version) {
        reply(version);
      } else if (op === OPCODES.SET_FEATURE && !hasSetFeature) {
        // 0xB7 dropped; the bytes after it would run as commands
        reply([ACK]);
      } else if (op === OPCODES.SET_FEATURE) {
        setFeatures.push(Array.from(bytes));
        if (!answersSetFeature) return;
        if (bytes[1] === BT_FEATURE.LOG_START_NACK && feature4) {
          optedIn = bytes[2] !== 0;
          reply([ACK]);
        } else if (bytes[1] === BT_FEATURE.NONE) {
          optedIn = false;
          reply([ACK]);
        } else {
          reply([NACK]);
        }
      } else if (op === OPCODES.START_LOGGING_COMMAND) {
        reply([optedIn ? NACK : ACK]);
      } else if (op === OPCODES.START_SDBT_COMMAND) {
        // Refused: NACKed and nothing starts, or ACKed and it streams alone
        if (!optedIn) streaming = true;
        reply([optedIn ? NACK : ACK]);
      } else if (op === OPCODES.GET_STATUS_COMMAND) {
        reply([
          ACK,
          OPCODES.INSTREAM_CMD_RESPONSE,
          OPCODES.STATUS_RESPONSE,
          IDLE_DOCKED[0] | (streaming ? 0x10 : 0),
          IDLE_DOCKED[1],
        ]);
      } else {
        reply([ACK]);
      }
    });
    return t;
  };
  return { transport, setFeatures, written };
}

describe('the opt-in at connect (DEV-1701)', () => {
  it('firmware with feature 4 is opted in, and a refused START_LOGGING throws', async () => {
    const d = docked();
    const client = new Shimmer3RClient({ debug: false });
    await client.connect(d.transport());
    expect(d.setFeatures).toEqual([OPT_IN]);
    expect(client.logStartNack).toBe(true);
    const err = await client.startLogging().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LogStartRefusedError);
    expect((err as LogStartRefusedError).command).toBe('START_LOGGING');
  });

  for (const framed of [true, false]) {
    it(`a refused START_SDBT throws and leaves the client not streaming (${framed ? 'BLE' : 'classic SPP'})`, async () => {
      const d = docked();
      const client = new Shimmer3RClient({ debug: false });
      await client.connect(d.transport(framed));
      const err = await client.startStreamingAndLogging().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LogStartRefusedError);
      expect((err as LogStartRefusedError).command).toBe('START_SDBT');
      const status = (await client.getStatus()) as Shimmer3DeviceStatus;
      expect(status.streaming).toBe(false);
    });
  }

  it('firmware that NACKs feature 4 is taken as not supporting it, and its refused start is ACKed', async () => {
    const d = docked({ feature4: false });
    const client = new Shimmer3RClient({ debug: false });
    const status: string[] = [];
    client.onStatus = (m) => status.push(m);
    await client.connect(d.transport());
    expect(d.setFeatures).toEqual([OPT_IN]);
    expect(client.logStartNack).toBe(false);
    expect(status).toContain('Log-start NACK not supported by this firmware (feature 4 NACKed)');
    await expect(client.startLogging()).resolves.toBeUndefined();
  });

  for (const [hw, name, before, from] of [
    [HW.SHIMMER3R, 'Shimmer3R', [3, 1, 0, 51], [3, 1, 0, 52]],
    [HW.SHIMMER3, 'Shimmer3', [3, 1, 0, 16], [3, 1, 0, 17]],
  ] as [number, string, FwTuple, FwTuple][]) {
    it(`a ${name} older than SET_FEATURE is never sent it`, async () => {
      const d = docked({ hardwareVersion: hw, fw: before });
      const client = new Shimmer3RClient({ debug: false });
      await client.connect(d.transport());
      expect(d.written).not.toContain(OPCODES.SET_FEATURE);
      expect(client.logStartNack).toBe(false);
      await expect(client.startLogging()).resolves.toBeUndefined();
    });

    it(`a ${name} from the SET_FEATURE release is asked`, async () => {
      const d = docked({ hardwareVersion: hw, fw: from });
      const client = new Shimmer3RClient({ debug: false });
      await client.connect(d.transport());
      expect(d.setFeatures).toEqual([OPT_IN]);
    });
  }

  it('is asked again on every connect, since the firmware clears it', async () => {
    const d = docked();
    const client = new Shimmer3RClient({ debug: false });
    await client.connect(d.transport());
    await client.disconnect();
    expect(client.logStartNack).toBe(false);
    await client.connect(d.transport());
    expect(d.setFeatures).toEqual([OPT_IN, OPT_IN]);
    expect(client.logStartNack).toBe(true);
    await expect(client.startLogging()).rejects.toBeInstanceOf(LogStartRefusedError);
  });

  it('logStartNack: false sends nothing, and a refused start is ACKed', async () => {
    const d = docked();
    const client = new Shimmer3RClient({ debug: false, logStartNack: false });
    await client.connect(d.transport());
    expect(d.written).not.toContain(OPCODES.SET_FEATURE);
    expect(client.logStartNack).toBe(false);
    await expect(client.startLogging()).resolves.toBeUndefined();
  });

  it('an opt-in that goes unanswered is reported, and the connect still succeeds', async () => {
    const d = docked({ answersSetFeature: false });
    const client = new Shimmer3RClient({ debug: false });
    const status: string[] = [];
    client.onStatus = (m) => status.push(m);
    await client.connect(d.transport());
    expect(client.logStartNack).toBe(false);
    expect(status.some((m) => m.startsWith('Could not opt in to the refused-log-start NACK'))).toBe(
      true,
    );
  });

  it('a link lost while the opt-in is in flight reports nothing about the opt-in', async () => {
    const d = docked({ answersSetFeature: false });
    const client = new Shimmer3RClient({ debug: false });
    const status: string[] = [];
    client.onStatus = (m) => status.push(m);
    const t = d.transport();
    const write = t.write.bind(t);
    t.write = async (bytes: Uint8Array): Promise<void> => {
      await write(bytes);
      if (bytes[0] === OPCODES.SET_FEATURE) setTimeout(() => void client.disconnect(), 0);
    };
    await client.connect(t).catch(() => undefined);
    expect(d.setFeatures).toEqual([OPT_IN]);
    expect(client.logStartNack).toBe(false);
    expect(status).toContain('Disconnected');
    expect(status.some((m) => m.startsWith('Could not opt in'))).toBe(false);
  });
});

describe('setLogStartNack', () => {
  it('opts out with [0xB7][4][0], and a refused start is ACKed again', async () => {
    const d = docked();
    const client = new Shimmer3RClient({ debug: false });
    await client.connect(d.transport());
    await expect(client.setLogStartNack(false)).resolves.toBe(true);
    expect(d.setFeatures).toEqual([OPT_IN, OPT_OUT]);
    expect(client.logStartNack).toBe(false);
    await expect(client.startLogging()).resolves.toBeUndefined();
  });

  it('opts a connection in that connected without it', async () => {
    const d = docked();
    const client = new Shimmer3RClient({ debug: false, logStartNack: false });
    await client.connect(d.transport());
    await expect(client.setLogStartNack(true)).resolves.toBe(true);
    expect(client.logStartNack).toBe(true);
    await expect(client.startLogging()).rejects.toBeInstanceOf(LogStartRefusedError);
  });

  it('throws when not connected', async () => {
    await expect(new Shimmer3RClient({ debug: false }).setLogStartNack(true)).rejects.toThrow(
      /Not connected/,
    );
  });
});
