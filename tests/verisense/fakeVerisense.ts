import { vi } from 'vitest';
import { ASM_COMMAND, NUS_TX, type AsmProperty } from '../../src/devices/verisense/constants.js';
import { buildMessage } from '../../src/devices/verisense/protocol.js';
import { fakeChromeOnWindows, type FakeChromeOptions } from '../core/fakeChromeOnWindows.js';

export const ERASED = new Uint8Array(56).fill(0xff);

/** What a Verisense with its configurations erased answers to the bootstrap's reads. */
export const erased = (bytes: Uint8Array): Uint8Array | null =>
  (bytes[0] & 0xf0) === ASM_COMMAND.READ
    ? buildMessage(ASM_COMMAND.RESPONSE, (bytes[0] & 0x0f) as AsmProperty, ERASED)
    : null;

/** A Verisense in reach of Chrome on Windows, answering with {@link erased}. */
export function verisense(opts: FakeChromeOptions = {}) {
  const fake = fakeChromeOnWindows({ answer: erased, ...opts });
  // Found by its real UUIDs here.
  const { gatt } = fake.device;
  const find = gatt!.getPrimaryService.bind(gatt);
  gatt!.getPrimaryService = async (uuid) => {
    await find(uuid);
    return {
      getCharacteristic: async (c: string) => (c === NUS_TX ? fake.writeChar : fake.notifyChar),
    } as unknown as BluetoothRemoteGATTService;
  };
  return fake;
}

/** How `work` ended: 'done', the message it failed with, or null while it goes on. */
export function watch(work: Promise<unknown>): () => string | null {
  let outcome: string | null = null;
  work.then(
    () => (outcome = 'done'),
    (e: Error) => (outcome = e.message),
  );
  return () => outcome;
}

export const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
