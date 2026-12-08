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
 *
 * DEV-1655: reboot-on-disconnect (feature 2) came later, with the names record
 * (log-and-stream-common DEV-949): LogAndStream_Shimmer3R v1.01.009 and
 * LogAndStream_Shimmer3 v1.01.004, where shimmer-host-core gates it
 * (`names::unsupported`). Between the two releases the firmware knows features
 * 0 and 1 only and NACKs the rest, so the client refuses before sending.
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

const tagOf = (fw: FwTuple): string =>
  `v${fw[1]}.${String(fw[2]).padStart(2, '0')}.${String(fw[3]).padStart(3, '0')}`;

/**
 * A sensor as its firmware answers SET_FEATURE. From the names release it ACKs
 * reboot-on-disconnect; with SET_FEATURE but before that release it NACKs it.
 * It NACKs the event stream either way (no Shimmer3 release has the event
 * channel). Without SET_FEATURE it drops 0xB7 and runs the next byte as a
 * command.
 */
async function sensor(hardwareVersion: number, fw: FwTuple) {
  const code = fw[1] * 1_000_000 + fw[2] * 1_000 + fw[3];
  const s3r = hardwareVersion === SHIMMER3R;
  const hasSetFeature = code >= (s3r ? 1_000_052 : 1_000_017);
  const hasNamesRecord = code >= (s3r ? 1_001_009 : 1_001_004);
  const t = new LoopbackTransport();
  const written: number[] = [];
  const setFeatures: number[][] = [];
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
      setFeatures.push(Array.from(bytes));
      reply(bytes[1] === BT_FEATURE.REBOOT_ON_DISCONNECT && hasNamesRecord ? [ACK] : [NACK]);
    } else {
      reply([ACK]);
    }
  });
  const client = new Shimmer3RClient({ debug: false, logStartNack: false });
  await client.connect(t);
  return { client, written, setFeatures };
}

describe('SET_FEATURE is sent by the device’s own threshold (DEV-1631)', () => {
  for (const fw of [
    [3, 1, 0, 17],
    [3, 1, 0, 51],
    [3, 1, 1, 13],
  ] as FwTuple[]) {
    it(`a Shimmer3 on ${tagOf(fw)} is asked about the event channel`, async () => {
      const s = await sensor(SHIMMER3, fw);
      // Asked, and answered: no Shimmer3 release has the event channel
      await expect(s.client.supportsEventChannel()).resolves.toBe(false);
      expect(s.setFeatures).toEqual([[OPCODES.SET_FEATURE, BT_FEATURE.EVENT_STREAM, 0]]);
    });
  }

  it('a Shimmer3 on v1.00.016 is never sent it', async () => {
    const s = await sensor(SHIMMER3, [3, 1, 0, 16]);
    await expect(s.client.supportsEventChannel()).resolves.toBe(false);
    await expect(s.client.setRebootOnDisconnect(true)).rejects.toThrow(/names record/);
    expect(s.written).not.toContain(OPCODES.SET_FEATURE);
  });

  it('a Shimmer3R keeps its own threshold, v1.00.052', async () => {
    const before = await sensor(SHIMMER3R, [3, 1, 0, 51]);
    await expect(before.client.supportsEventChannel()).resolves.toBe(false);
    expect(before.written).not.toContain(OPCODES.SET_FEATURE);

    const from = await sensor(SHIMMER3R, [3, 1, 0, 52]);
    await expect(from.client.supportsEventChannel()).resolves.toBe(false);
    expect(from.written).toContain(OPCODES.SET_FEATURE);
  });
});

describe('reboot-on-disconnect is armed from the names release (DEV-1655)', () => {
  const ARM = [OPCODES.SET_FEATURE, BT_FEATURE.REBOOT_ON_DISCONNECT, 1];

  for (const [hw, name, last, first] of [
    [SHIMMER3, 'Shimmer3', [3, 1, 1, 3], [3, 1, 1, 4]],
    [SHIMMER3R, 'Shimmer3R', [3, 1, 1, 8], [3, 1, 1, 9]],
  ] as [number, string, FwTuple, FwTuple][]) {
    it(`a ${name} on ${tagOf(last)} is refused, and sent nothing`, async () => {
      const s = await sensor(hw, last);
      await expect(s.client.setRebootOnDisconnect(true)).rejects.toThrow(
        'Reboot-on-disconnect needs the release that brought the names record ' +
          `(LogAndStream v1.01.004 on a Shimmer3, v1.01.009 on a Shimmer3R); this firmware is ${tagOf(last)}`,
      );
      expect(s.written).not.toContain(OPCODES.SET_FEATURE);
    });

    it(`a ${name} on ${tagOf(first)} is armed`, async () => {
      const s = await sensor(hw, first);
      await expect(s.client.setRebootOnDisconnect(true)).resolves.toBeUndefined();
      expect(s.setFeatures).toEqual([ARM]);
    });
  }

  // On main these were sent the feature and NACKed it ("NACK received")
  for (const [hw, name, fw] of [
    [SHIMMER3, 'Shimmer3', [3, 1, 0, 17]],
    [SHIMMER3R, 'Shimmer3R', [3, 1, 0, 52]],
  ] as [number, string, FwTuple][]) {
    it(`a ${name} on ${tagOf(fw)}, the SET_FEATURE release, is refused`, async () => {
      const s = await sensor(hw, fw);
      await expect(s.client.setRebootOnDisconnect(true)).rejects.toThrow(/names record/);
      expect(s.written).not.toContain(OPCODES.SET_FEATURE);
    });
  }

  it('the hardware decides between the thresholds: a Shimmer3R on v1.01.004 is refused', async () => {
    const s = await sensor(SHIMMER3R, [3, 1, 1, 4]);
    await expect(s.client.setRebootOnDisconnect(true)).rejects.toThrow(
      /this firmware is v1\.01\.004/,
    );
    expect(s.written).not.toContain(OPCODES.SET_FEATURE);
  });
});
