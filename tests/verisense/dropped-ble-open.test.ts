import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import { ASM_COMMAND, NUS_TX, type AsmProperty } from '../../src/devices/verisense/constants.js';
import {
  setVerisenseDfuModeWithRetry,
  updateVerisenseDfuImageWithRetry,
  type SecureDfuLike,
} from '../../src/devices/verisense/dfu.js';
import { buildMessage } from '../../src/devices/verisense/protocol.js';
import { fakeChromeOnWindows, runOn, type FakeChromeOptions } from '../core/fakeChromeOnWindows.js';

/*
 * DEV-1844, through the clients that retry: connectWithRetry(), and the two DFU
 * helpers, whose connections Nordic's library makes on the same device.
 */

const ERASED = new Uint8Array(56).fill(0xff);

/** A Verisense that answers the bootstrap's reads, its configurations erased. */
function verisense(opts: FakeChromeOptions = {}) {
  const fake = fakeChromeOnWindows({
    answer: (bytes) =>
      (bytes[0] & 0xf0) === ASM_COMMAND.READ
        ? buildMessage(ASM_COMMAND.RESPONSE, (bytes[0] & 0x0f) as AsmProperty, ERASED)
        : null,
    ...opts,
  });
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

function watch(work: Promise<unknown>): () => string | null {
  let outcome: string | null = null;
  work.then(
    () => (outcome = 'done'),
    (e: Error) => (outcome = e.message),
  );
  return () => outcome;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  runOn('Windows');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('VerisenseBleDevice.connectWithRetry() after a drop as the connection opens', () => {
  it('connects on the next try, and a host is told only of the connection', async () => {
    const { device, calls } = verisense();
    const v = new VerisenseBleDevice({ debug: false });
    const told: string[] = [];
    v.on('connected', () => told.push('connected'));
    // The Device Console drops the client on this, so the retry's link would be lost to it.
    v.on('disconnected', () => told.push('disconnected'));
    v.onDisconnect = () => told.push('onDisconnect');
    const onRetry = vi.fn();

    const connect = watch(v.connectWithRetry({ device, onRetry }));
    await pass(8000);

    expect(connect()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'found']);
    expect(told).toEqual(['connected']);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0][0]).toMatchObject({ attempt: 0, reason: 'gatt-disconnected' });
  });

  it('a link that drops once open is still reported', async () => {
    const { device } = verisense({ drops: 0 });
    const v = new VerisenseBleDevice({ debug: false });
    const connect = watch(v.connectWithRetry({ device }));
    await pass(100);
    expect(connect()).toBe('done');

    const told: string[] = [];
    v.on('disconnected', () => told.push('disconnected'));
    v.onDisconnect = () => told.push('onDisconnect');
    device.gatt!.disconnect();
    expect(told).toEqual(['disconnected', 'onDisconnect']);
  });

  it('a service never found is tried again', async () => {
    const { device } = verisense({ drops: 0, held: true });
    const v = new VerisenseBleDevice({ debug: false });
    const onRetry = vi.fn();
    const connect = watch(v.connectWithRetry({ device, onRetry }));
    await pass(52_000);
    expect(connect()).toBe('done');
    expect(onRetry.mock.calls.map(([info]) => info.reason)).toEqual(['gatt-disconnected']);
  });

  it('disconnect() during the wait cancels at once', async () => {
    const { device, calls } = verisense();
    const v = new VerisenseBleDevice({ debug: false });
    const connect = watch(v.connectWithRetry({ device }));
    await pass(2000);
    await v.disconnect();
    // The cleanup's settle delay, 250 ms, and no more.
    await pass(300);
    expect(connect()).toMatch(/Connect cancelled/);
    await pass(10_000);
    expect(calls).toEqual(['connect', 'connect', 'disconnect']);
  });
});

describe('the DFU helpers after a drop as the connection opens', () => {
  /** web-bluetooth-dfu v1.2.1's own connect: it says the same of every failed lookup. */
  async function gattConnect(device: BluetoothDevice): Promise<void> {
    const gatt = device.gatt!;
    if (!gatt.connected) await gatt.connect();
    await gatt.getPrimaryService('dfu').catch(() => {
      throw new Error('Unable to find DFU service');
    });
  }
  const library = (): SecureDfuLike => ({
    setDfuMode: async (device) => {
      await gattConnect(device);
      return device;
    },
    update: (device) => gattConnect(device),
  });
  const image = { initData: new ArrayBuffer(4), imageData: new ArrayBuffer(8) };

  it('setVerisenseDfuModeWithRetry() enters DFU mode on the next try', async () => {
    const { device, calls } = fakeChromeOnWindows();
    const enter = watch(setVerisenseDfuModeWithRetry(library(), device));
    await pass(8000);
    expect(enter()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'found']);
  });

  it('updateVerisenseDfuImageWithRetry() sends the image on the next try', async () => {
    const { device, calls } = fakeChromeOnWindows();
    const update = watch(updateVerisenseDfuImageWithRetry(library(), device, image));
    await pass(8000);
    expect(update()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'found']);
  });

  it('elsewhere the drop is tried again, with nothing to let go of', async () => {
    runOn('macOS');
    const { device, calls } = fakeChromeOnWindows();
    watch(setVerisenseDfuModeWithRetry(library(), device, { attempts: 2 }));
    await pass(3000);
    expect(calls).toEqual(['connect', 'connect']);
  });

  it('a device on a live link without the service is not tried again', async () => {
    const { device, calls } = fakeChromeOnWindows({ drops: 0 });
    device.gatt!.getPrimaryService = async () => {
      throw Object.assign(new Error('No Services matching UUID found.'), { name: 'NotFoundError' });
    };
    const enter = watch(setVerisenseDfuModeWithRetry(library(), device));
    await pass(10_000);
    expect(enter()).toBe('Unable to find DFU service');
    expect(calls).toEqual(['connect']);
  });
});
