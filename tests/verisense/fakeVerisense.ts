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
  const fake = fakeChromeOnWindows(Object.assign(opts, { answer: opts.answer ?? erased }));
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

/** A Verisense's USB port, in the states that Web Serial gives one: it cannot be opened unless
 * it is closed, nor closed unless it is open. */
export function usbPort({ openMs = 100, closeMs = 5, signalMs = 0 } = {}) {
  const invalid = (why: string) => Object.assign(new Error(why), { name: 'InvalidStateError' });
  const wait = (ms: number) => new Promise((done) => ms < Infinity && setTimeout(done, ms));
  let state: 'closed' | 'opening' | 'open' | 'closing' = 'closed';
  let received: ReadableStreamDefaultController<Uint8Array> | null = null;
  const port = {
    readable: null as ReadableStream<Uint8Array> | null,
    writable: null as WritableStream<Uint8Array> | null,
    getInfo: () => ({ usbVendorId: 0x1915 }),
    async open() {
      if (state !== 'closed') throw invalid('The port is already open.');
      state = 'opening';
      await wait(openMs);
      state = 'open';
      port.readable = new ReadableStream({ start: (r) => void (received = r) });
      port.writable = new WritableStream({
        write(chunk) {
          const reply = erased(new Uint8Array(chunk));
          if (reply) setTimeout(() => received?.enqueue(reply), 1);
        },
      });
    },
    async close() {
      if (state !== 'open') throw invalid('The port is already closed.');
      state = 'closing';
      await wait(closeMs);
      state = 'closed';
      port.readable = port.writable = null;
    },
    async setSignals() {
      if (signalMs) await wait(signalMs);
    },
  };
  return {
    port: port as unknown as SerialPort,
    state: () => state,
    unplug() {
      state = 'closed';
      received?.error(new Error('The device has been lost.'));
      received = null;
    },
  };
}
