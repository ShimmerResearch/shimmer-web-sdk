import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import { fakeChromeOnWindows, runOn, type FakeChromeOptions } from './fakeChromeOnWindows.js';

/*
 * DEV-1844: in Chrome on Windows, a connection that dropped as it opened left
 * every later try waiting forever on getPrimaryService(). DEV-1848: one that had
 * been up can leave the same, and the next try waited 45 s.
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

describe('a BLE link that drops once it is up, in Chrome on Windows', () => {
  /** Connected as a sensor is: 100 ms to open the link, then 500 ms to find the service. */
  async function up(opts: FakeChromeOptions = {}) {
    const settings: FakeChromeOptions = { drops: 0, connectMs: 100, findMs: 500, ...opts };
    const fake = fakeChromeOnWindows(settings);
    const transport = transportTo(fake.device);
    const drops = vi.fn();
    transport.onDisconnect(drops);
    const connect = watch(transport.connect());
    await pass(600);
    expect(connect()).toBe('connected');
    fake.calls.length = 0;
    return { ...fake, transport, drops, settings };
  }

  it('and is held by Windows, is given up on after 3 s, and the next try connects', async () => {
    const { device, calls, drop, held } = await up();
    drop({ held: true });
    await pass(1000);
    const first = watch(transportTo(device).connect());
    await pass(2999);
    expect(first()).toBeNull();
    await pass(1);
    expect(first()).toMatch(/services were not found within 3 s/);

    const next = watch(transportTo(device).connect());
    // 5 s to let go, then the connection itself.
    await pass(5599);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
    expect(held()).toBe(false);
    expect(calls).toEqual(['connect', 'disconnect', 'connect', 'found']);
  });

  it('and is not held, has the full 45 s to find its service again', async () => {
    const { device, drop, settings } = await up();
    drop();
    settings.findMs = 40_000;
    const next = watch(transportTo(device).connect());
    await pass(40_099);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('and is held but answers, is used as it is', async () => {
    const { device, calls, drop } = await up();
    drop({ held: true, answers: true });
    const next = watch(transportTo(device).connect());
    await pass(500);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'found']);
  });

  it('is given up on early only once: the try after has the full 45 s', async () => {
    const { device, drop, settings } = await up();
    drop({ held: true, answers: true });
    settings.findMs = 20_000;
    const first = watch(transportTo(device).connect());
    await pass(3000);
    expect(first()).toMatch(/services were not found within 3 s/);
    // Held again by the time it is let go of, so that this connect() is at once too.
    const next = watch(transportTo(device).connect());
    await pass(4999);
    drop({ held: true, answers: true });
    await pass(20_001);
    expect(next()).toBe('connected');
  });

  it('a link found again puts the full 45 s back', async () => {
    const { device, drop, settings } = await up();
    drop();
    const second = transportTo(device);
    watch(second.connect());
    await pass(600);
    await second.disconnect();
    // Held by Windows for something else: at once, and slow, with no drop before it.
    drop({ held: true, answers: true });
    settings.findMs = 20_000;
    const next = watch(transportTo(device).connect());
    await pass(20_000);
    expect(next()).toBe('connected');
  });

  it('a page already connected to it is not taken for a held link', async () => {
    const { device, drop, settings } = await up();
    drop();
    settings.findMs = 20_000;
    watch(transportTo(device).connect());
    await pass(200);
    const beside = watch(transportTo(device).connect());
    await pass(20_000);
    expect(beside()).toBe('connected');
  });

  it('elsewhere has the full 45 s', async () => {
    runOn('macOS');
    const { device, drop } = await up();
    drop({ held: true });
    const next = watch(transportTo(device).connect());
    await pass(44_999);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toMatch(/services were not found within 45 s/);
  });

  it('is reported by its own transport once, and never the drops after it', async () => {
    const { device, drop, drops } = await up();
    drop();
    const later = transportTo(device);
    const laterDrops = vi.fn();
    later.onDisconnect(laterDrops);
    watch(later.connect());
    await pass(600);
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
    expect(laterDrops).toHaveBeenCalledTimes(1);
  });

  it('is reported again by a transport that is connected again', async () => {
    const { drop, drops, transport } = await up();
    drop();
    watch(transport.connect());
    await pass(600);
    drop();
    expect(drops).toHaveBeenCalledTimes(2);
  });

  it('is reported after a late word of the link before it', async () => {
    const { device, drop, drops, transport } = await up();
    drop();
    watch(transport.connect());
    await pass(50);
    device.dispatchEvent(new Event('gattserverdisconnected'));
    await pass(550);
    drops.mockClear();
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  });
});

describe('a BLE connection that comes to nothing', () => {
  const good: FakeChromeOptions = { drops: 0, connectMs: 100, findMs: 500 };

  /** Another transport connects to the device, and its link then drops. */
  async function laterLinkDrops({ device, drop }: ReturnType<typeof fakeChromeOnWindows>) {
    const later = transportTo(device);
    const drops = vi.fn();
    later.onDisconnect(drops);
    const connect = watch(later.connect());
    await pass(600);
    expect(connect()).toBe('connected');
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  }

  it('because it was refused, never reports the drops of later ones', async () => {
    const fake = fakeChromeOnWindows(good);
    const transport = transportTo(fake.device);
    const drops = vi.fn();
    transport.onDisconnect(drops);
    fake.refuse();
    const connect = watch(transport.connect());
    await pass(0);
    expect(connect()).toBe('Connection attempt failed.');
    await laterLinkDrops(fake);
    expect(drops).not.toHaveBeenCalled();
  });

  it('because it was refused, still reports the drop of a link it then opens', async () => {
    const { device, drop, refuse } = fakeChromeOnWindows(good);
    const transport = transportTo(device);
    const drops = vi.fn();
    transport.onDisconnect(drops);
    refuse();
    watch(transport.connect());
    await pass(0);
    const next = watch(transport.connect());
    await pass(600);
    expect(next()).toBe('connected');
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it('once the transport is connecting again, does not stop it reporting that link', async () => {
    const { device, drop, refuse, leave, comeBack } = fakeChromeOnWindows(good);
    const transport = transportTo(device);
    const drops = vi.fn();
    transport.onDisconnect(drops);
    leave();
    watch(transport.connect());
    await pass(100);
    await transport.disconnect();
    const next = watch(transport.connect());
    await pass(100);
    // The first is refused only now.
    refuse();
    await pass(0);
    comeBack();
    await pass(600);
    expect(next()).toBe('connected');
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it('because the device has no such service, reports its own drop and no later one', async () => {
    const fake = fakeChromeOnWindows(good);
    const gatt = fake.device.gatt!;
    const find = gatt.getPrimaryService;
    gatt.getPrimaryService = async () => {
      throw Object.assign(new Error('No Services matching UUID found.'), { name: 'NotFoundError' });
    };
    const transport = transportTo(fake.device);
    const drops = vi.fn();
    transport.onDisconnect(drops);
    const connect = watch(transport.connect());
    await pass(100);
    expect(connect()).toMatch(/No Services matching UUID/);
    fake.drop();
    expect(drops).toHaveBeenCalledTimes(1);

    gatt.getPrimaryService = find;
    await laterLinkDrops(fake);
    expect(drops).toHaveBeenCalledTimes(1);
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
