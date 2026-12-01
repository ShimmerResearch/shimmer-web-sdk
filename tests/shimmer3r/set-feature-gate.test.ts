/**
 * DEV-1631: Shimmer3RClient sends SET_FEATURE (0xB7) to firmware that has it,
 * by the device's own hardware version.
 *
 * SET_FEATURE came with log-and-stream-common, in LogAndStream_Shimmer3R
 * v1.00.052 and LogAndStream_Shimmer3 v1.00.017: the Java driver's
 * `ShimmerVerObject.isSupportedSetFeature`, shimmer-host-core's
 * `set_feature_unsupported`, and the protocol doc
 * (log-and-stream-common `docs/SHIMMER3_BT_COMMUNICATION_PROTOCOL.md`,
 * SET_FEATURE). Firmware before those drops the 0xB7 byte and runs the bytes
 * after it as commands, and ACKs them. The client gated every device at the
 * Shimmer3R's threshold, so a Shimmer3 on any release it has was refused.
 */
import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { BT_FEATURE, OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { versionReply, type FwTuple } from './configFirmware.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const NACK = OPCODES.NACK_COMMAND_PROCESSED;
const SHIMMER3 = 3;
const SHIMMER3R = 10;

/**
 * A sensor that, with SET_FEATURE, ACKs reboot-on-disconnect and NACKs the
 * event stream (no Shimmer3 release has the event channel); without it, it
 * drops 0xB7 and runs the next byte as a command.
 */
async function sensor(hardwareVersion: number, fw: FwTuple) {
  const code = fw[1] * 1_000_000 + fw[2] * 1_000 + fw[3];
  const hasSetFeature = code >= (hardwareVersion === SHIMMER3R ? 1_000_052 : 1_000_017);
  const t = new LoopbackTransport();
  const written: number[] = [];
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
      // 0xB7 unknown and dropped; feature 3 is GET_SAMPLING_RATE_COMMAND
      if (bytes[1] === OPCODES.GET_SAMPLING_RATE_COMMAND) {
        reply([ACK, OPCODES.SAMPLING_RATE_RESPONSE, 0x80, 0x02]);
      }
    } else if (op === OPCODES.SET_FEATURE) {
      reply(bytes[1] === BT_FEATURE.REBOOT_ON_DISCONNECT ? [ACK] : [NACK]);
    } else {
      reply([ACK]);
    }
  });
  const client = new Shimmer3RClient({ debug: false });
  await client.connect(t);
  return { client, written };
}

describe('SET_FEATURE is sent by the device’s own threshold (DEV-1631)', () => {
  for (const fw of [
    [3, 1, 0, 17],
    [3, 1, 0, 51],
    [3, 1, 1, 13],
  ] as FwTuple[]) {
    const tag = `v${fw[1]}.${String(fw[2]).padStart(2, '0')}.${String(fw[3]).padStart(3, '0')}`;
    it(`a Shimmer3 on ${tag} is sent it`, async () => {
      const s = await sensor(SHIMMER3, fw);
      await expect(s.client.setRebootOnDisconnect(true)).resolves.toBeUndefined();
      expect(s.written).toContain(OPCODES.SET_FEATURE);
      // Asked, and answered: no Shimmer3 release has the event channel
      await expect(s.client.supportsEventChannel()).resolves.toBe(false);
      expect(s.written.filter((op) => op === OPCODES.SET_FEATURE)).toHaveLength(2);
    });
  }

  it('a Shimmer3 on v1.00.016 is never sent it', async () => {
    const s = await sensor(SHIMMER3, [3, 1, 0, 16]);
    await expect(s.client.supportsEventChannel()).resolves.toBe(false);
    await expect(s.client.setRebootOnDisconnect(true)).rejects.toThrow(
      /v1\.00\.017 on a Shimmer3, v1\.00\.052 on a Shimmer3R/,
    );
    expect(s.written).not.toContain(OPCODES.SET_FEATURE);
  });

  it('a Shimmer3R keeps its own threshold, v1.00.052', async () => {
    const before = await sensor(SHIMMER3R, [3, 1, 0, 51]);
    await expect(before.client.setRebootOnDisconnect(true)).rejects.toThrow(/SET_FEATURE/);
    expect(before.written).not.toContain(OPCODES.SET_FEATURE);

    const from = await sensor(SHIMMER3R, [3, 1, 0, 52]);
    await expect(from.client.setRebootOnDisconnect(true)).resolves.toBeUndefined();
    expect(from.written).toContain(OPCODES.SET_FEATURE);
  });
});
