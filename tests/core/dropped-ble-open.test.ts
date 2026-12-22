import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import { fakeChromeOnWindows, runOn, type FakeChromeOptions } from './fakeChromeOnWindows.js';

/*
 * DEV-1844: in Chrome on Windows, a connection that dropped as it opened left
 * every later try waiting forever on getPrimaryService().
 */

const transportTo = (device: BluetoothDevice) =>
  new WebBluetoothTransport({
    serviceUUID: 'service',
    writeCharUUID: 'write',
    notifyCharUUID: 'notify',
    device,
  });

/** What became of `work` so far: null while it is pending. */
function watch(work: Promise<unknown>): () => string | null {
  let outcome: string | null = null;
  work.then(
    () => (outcome = 'connected'),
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

describe('a BLE connection that drops as it opens, in Chrome on Windows', () => {
  it('fails at once, and is let go of before the next try, which connects', async () => {
    const { device, calls } = fakeChromeOnWindows();
    const first = watch(transportTo(device).connect());
    await pass(20);
    expect(first()).toMatch(/GATT Server is disconnected/);

    // Another transport to the same device, as a client makes for each try.
    const next = watch(transportTo(device).connect());
    await pass(4000);
    expect(next()).toBeNull();
    await pass(2000);

    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'found']);
  });

  it('is let go of with no other try to come, so that the device can be found again', async () => {
    const { device, calls, held } = fakeChromeOnWindows();
    watch(transportTo(device).connect());
    await pass(10_000);
    expect(calls).toEqual(['connect', 'connect', 'disconnect']);
    expect(held()).toBe(false);
  });

  it('is let go of when the connection made for that drops too', async () => {
    const { device, calls, held } = fakeChromeOnWindows({ dropsAgain: [2] });
    watch(transportTo(device).connect());
    await pass(10_000);
    expect(calls).toEqual(['connect', 'connect', 'connect', 'disconnect']);
    expect(held()).toBe(false);
  });

  it('reports the drop, and not the letting go', async () => {
    const { device } = fakeChromeOnWindows();
    const t = transportTo(device);
    const drops = vi.fn();
    t.onDisconnect(drops);
    watch(t.connect());
    await pass(10_000);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it('is not mistaken for a disconnect() while the service is looked for', async () => {
    const { device, calls } = fakeChromeOnWindows({ drops: 0, findMs: 1000 });
    const t = transportTo(device);
    const connect = watch(t.connect());
    await pass(100);
    await t.disconnect();
    await pass(10_000);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    expect(calls).toEqual(['connect', 'disconnect']);
  });

  it('disconnect() ends a try that is waiting for the link to be let go of', async () => {
    const { device, calls } = fakeChromeOnWindows();
    watch(transportTo(device).connect());
    await pass(20);
    const t = transportTo(device);
    const next = watch(t.connect());
    await pass(1000);
    await t.disconnect();
    await pass(0);
    expect(next()).toMatch(/disconnected while it was connecting/);
    await pass(10_000);
    expect(calls).toEqual(['connect', 'connect', 'disconnect']);
  });

  it('the letting go gives up on a device out of reach, and never cuts off a later link', async () => {
    const { device, calls, leave, comeBack } = fakeChromeOnWindows();
    watch(transportTo(device).connect());
    await pass(4);
    leave();
    await pass(16);
    const next = watch(transportTo(device).connect());
    // 2 s for its own connect(), then the 5 s wait, then the next try's connect().
    await pass(7100);
    expect(calls).toEqual(['connect', 'connect', 'connect']);
    comeBack();
    await pass(10_000);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'connect', 'connect', 'found']);
  });

  it('elsewhere is only reported', async () => {
    runOn('macOS');
    const { device, calls } = fakeChromeOnWindows();
    const connect = watch(transportTo(device).connect());
    await pass(10_000);
    expect(connect()).toMatch(/GATT Server is disconnected/);
    expect(calls).toEqual(['connect']);
  });
});

describe('a BLE service that is never found', () => {
  const never: FakeChromeOptions = { drops: 0, held: true };

  it('fails the connection after 45 s, and the next try connects', async () => {
    const { device } = fakeChromeOnWindows(never);
    const t = transportTo(device);
    const drops = vi.fn();
    t.onDisconnect(drops);
    const first = watch(t.connect());
    await pass(44_999);
    expect(first()).toBeNull();
    await pass(1);
    expect(first()).toMatch(/services were not found within 45 s/);

    const next = watch(transportTo(device).connect());
    await pass(6000);
    expect(next()).toBe('connected');
    expect(drops).not.toHaveBeenCalled();
  });

  it('closes the link elsewhere too', async () => {
    runOn('macOS');
    const { device, calls } = fakeChromeOnWindows(never);
    const first = watch(transportTo(device).connect());
    await pass(45_000);
    expect(first()).toMatch(/services were not found within 45 s/);
    expect(calls).toEqual(['connect', 'disconnect']);
  });

  it('disconnect() ends the connection at once', async () => {
    const { device, calls } = fakeChromeOnWindows(never);
    const t = transportTo(device);
    const connect = watch(t.connect());
    await pass(1000);
    await t.disconnect();
    await pass(0);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    await pass(10_000);
    expect(calls).toEqual(['connect', 'disconnect']);
  });
});

describe('disconnect() before the link is open', () => {
  it('while the browser asks which device, is not undone by the choice', async () => {
    const { device, calls } = fakeChromeOnWindows({ drops: 0 });
    let choose!: (d: BluetoothDevice) => void;
    const requestDevice = () => new Promise<BluetoothDevice>((r) => (choose = r));
    vi.stubGlobal('navigator', { bluetooth: { requestDevice } });
    const t = new WebBluetoothTransport({
      serviceUUID: 'service',
      writeCharUUID: 'write',
      notifyCharUUID: 'notify',
    });
    const connect = watch(t.connect());
    await pass(0);
    await t.disconnect();
    choose(device);
    await pass(100);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    expect(calls).toEqual([]);
  });

  it('while gatt.connect() is pending, closes the link if it opens after all', async () => {
    const { device, calls, leave, comeBack } = fakeChromeOnWindows({ drops: 0 });
    leave();
    const t = transportTo(device);
    const connect = watch(t.connect());
    await pass(1000);
    await t.disconnect();
    comeBack();
    await pass(0);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    expect(calls).toEqual(['connect', 'disconnect']);
  });

  it('but not once another try has the device', async () => {
    const { device, calls, leave, comeBack } = fakeChromeOnWindows({ drops: 0 });
    leave();
    const t = transportTo(device);
    watch(t.connect());
    await pass(1000);
    await t.disconnect();
    const next = watch(transportTo(device).connect());
    await pass(1000);
    comeBack();
    await pass(10);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'connect', 'found']);
  });
});
