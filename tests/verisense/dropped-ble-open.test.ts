import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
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
    const { device, calls } = verisense({ connectMs: 100 });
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
    expect(calls).toEqual([
      ...['connect', 'connect', 'disconnect'],
      ...['connect', 'watch', 'connect', 'watch', 'connect', 'found'],
    ]);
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
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'watch', 'disconnect']);
  });
});

describe('VerisenseBleDevice.connectWithRetry() after a live link drops', () => {
  /** A console's use of it: a client per connection, the last one let go of on its drop. */
  async function reconnect(held: boolean, releaseMs?: number) {
    const fake = verisense({ drops: 0, connectMs: 100, findMs: 500, releaseMs });
    const first = new VerisenseBleDevice({ debug: false });
    const connect = watch(first.connectWithRetry({ device: fake.device }));
    await pass(700);
    expect(connect()).toBe('done');
    const told: string[] = [];
    first.on('disconnected', () => told.push('first'));
    fake.drop({ held });

    const second = new VerisenseBleDevice({ debug: false });
    second.on('disconnected', () => told.push('second'));
    const onRetry = vi.fn();
    const began = Date.now();
    let took = 0;
    void second.connectWithRetry({ device: fake.device, onRetry }).then(() => {
      took = Date.now() - began;
    });
    await pass(70_000);
    return { ...fake, told, onRetry, took };
  }

  it('that Windows holds, connects in about 8 s', async () => {
    const { took, onRetry, held } = await reconnect(true);
    expect(took).toBeGreaterThan(3000);
    expect(took).toBeLessThan(8000);
    expect(held()).toBe(false);
    expect(onRetry.mock.calls.map(([info]) => info.reason)).toEqual(['gatt-disconnected']);
  });

  it.each([5200, 19_900, 57_400])(
    'that Windows holds for %i ms after it is let go of, connects within 5 s of its end',
    async (releaseMs) => {
      const { took, onRetry } = await reconnect(true, releaseMs);
      expect(took).toBeGreaterThan(releaseMs);
      expect(took).toBeLessThan(releaseMs + 5000);
      expect(onRetry).toHaveBeenCalledTimes(1);
    },
  );

  it('that Windows does not hold, connects at once', async () => {
    const { took, onRetry } = await reconnect(false);
    expect(took).toBeGreaterThan(0);
    expect(took).toBeLessThan(1000);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('tells the client of each link of its own drop alone', async () => {
    const { told, drop } = await reconnect(false);
    drop();
    expect(told).toEqual(['first', 'second']);
  });
});

describe('VerisenseBleDevice after its own disconnect()', () => {
  it('is not kept waiting where the sensor ends the link and Windows holds it', async () => {
    const { device, drop } = verisense({ drops: 0, connectMs: 100, findMs: 500 });
    const first = new VerisenseBleDevice({ debug: false });
    watch(first.connectWithRetry({ device }));
    await pass(700);
    await first.disconnect();
    drop({ held: true });
    const onRetry = vi.fn();
    const second = new VerisenseBleDevice({ debug: false });
    const again = watch(second.connectWithRetry({ device, onRetry }));
    await pass(9000);
    expect(again()).toBe('done');
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each([3100, 54_100])(
    'connects without a retry once Windows has ended the link, %i ms later',
    async (releaseMs) => {
      const { device } = verisense({ drops: 0, connectMs: 100, findMs: 500, releaseMs });
      const first = new VerisenseBleDevice({ debug: false });
      const connect = watch(first.connectWithRetry({ device }));
      await pass(700);
      expect(connect()).toBe('done');
      void first.disconnect();
      await pass(100);

      const onRetry = vi.fn();
      const second = new VerisenseBleDevice({ debug: false });
      const again = watch(second.connectWithRetry({ device, onRetry }));
      await pass(releaseMs - 200);
      expect(again()).toBeNull();
      await pass(1000);
      expect(again()).toBe('done');
      expect(onRetry).not.toHaveBeenCalled();
    },
  );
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
  const letGoThenFound = [
    ...['connect', 'connect', 'disconnect'],
    ...['connect', 'watch', 'connect', 'watch', 'found'],
  ];

  it('setVerisenseDfuModeWithRetry() enters DFU mode on the next try', async () => {
    const { device, calls } = fakeChromeOnWindows({ connectMs: 100 });
    const enter = watch(setVerisenseDfuModeWithRetry(library(), device));
    await pass(8000);
    expect(enter()).toBe('done');
    expect(calls).toEqual(letGoThenFound);
  });

  it('updateVerisenseDfuImageWithRetry() sends the image on the next try', async () => {
    const { device, calls } = fakeChromeOnWindows({ connectMs: 100 });
    const update = watch(updateVerisenseDfuImageWithRetry(library(), device, image));
    await pass(8000);
    expect(update()).toBe('done');
    expect(calls).toEqual(letGoThenFound);
  });

  it("both wait for a paired device's link to end, however long that takes", async () => {
    for (const run of [
      (d: BluetoothDevice) => setVerisenseDfuModeWithRetry(library(), d),
      (d: BluetoothDevice) => updateVerisenseDfuImageWithRetry(library(), d, image),
    ]) {
      const { device, calls } = fakeChromeOnWindows({ connectMs: 100, releaseMs: 57_000 });
      const done = watch(run(device));
      await pass(57_000);
      expect(done()).toBeNull();
      await pass(3000);
      expect(done()).toBe('done');
      expect(calls).toEqual(letGoThenFound);
    }
  });

  it('a failure on a live link closes it, and the retry waits for its end', async () => {
    const { device, calls } = fakeChromeOnWindows({ drops: 0, connectMs: 100, releaseMs: 3100 });
    const dfu = library();
    const { setDfuMode } = dfu;
    dfu.setDfuMode = async (d) => {
      dfu.setDfuMode = setDfuMode;
      await gattConnect(d);
      throw new Error('GATT operation failed for unknown reason.');
    };
    const enter = watch(setVerisenseDfuModeWithRetry(dfu, device));
    await pass(3100);
    expect(enter()).toBeNull();
    await pass(1000);
    expect(enter()).toBe('done');
    expect(calls).toEqual([
      'connect',
      'found',
      'disconnect',
      'connect',
      'watch',
      'connect',
      'watch',
      'found',
    ]);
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

describe('the DFU helpers, when a later connect() has taken over', () => {
  it.each(['setDfuMode', 'update'] as const)(
    'leave its link alone, and do not try again (%s)',
    async (stage) => {
      const { device } = verisense({ drops: 0, connectMs: 100, findMs: 500 });
      const failing = vi.fn(async () => {
        await device.gatt!.connect();
        await new Promise((r) => setTimeout(r, 5000));
        throw new Error('GATT operation failed for unknown reason.');
      });
      const dfu = { setDfuMode: failing, update: failing } as unknown as SecureDfuLike;
      const helper = watch(
        stage === 'update'
          ? updateVerisenseDfuImageWithRetry(dfu, device, {
              initData: new ArrayBuffer(1),
              imageData: new ArrayBuffer(1),
            } as never)
          : setVerisenseDfuModeWithRetry(dfu, device),
      );
      await pass(1000);
      const later = new WebBluetoothTransport({
        serviceUUID: 'service',
        writeCharUUID: 'write',
        notifyCharUUID: 'notify',
        device,
      });
      const drops = vi.fn();
      later.onDisconnect(drops);
      const connect = watch(later.connect());
      await pass(20_000);
      expect(helper()).toMatch(/failed for unknown reason/);
      expect(failing).toHaveBeenCalledTimes(1);
      expect(connect()).toBe('done');
      expect(drops).not.toHaveBeenCalled();
      expect(device.gatt!.connected).toBe(true);
    },
  );
});
