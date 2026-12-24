import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAutoReconnect } from '../../src/core/autoReconnect.js';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import {
  fakeChromeOnWindows,
  runOn,
  WINDOWS_RELEASE_MS,
  type FakeChromeOptions,
} from './fakeChromeOnWindows.js';

/*
 * DEV-1844: in Chrome on Windows, a connection that dropped as it opened left
 * every later try waiting forever on getPrimaryService(). DEV-1848: one that had
 * been up can leave the same, and the next try waited 45 s. DEV-1878: Windows can
 * take up to a minute to end the link of a paired device, once it is let go of.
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

/** From the end of a link that was let go of to the next one's service: a pause, then as {@link up}. */
const REOPEN_MS = 50 + 100 + 500;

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
    const { device, calls } = fakeChromeOnWindows({ connectMs: 100 });
    const first = watch(transportTo(device).connect());
    await pass(120);
    expect(first()).toMatch(/GATT Server is disconnected/);

    // Another transport to the same device, as a client makes for each try.
    const next = watch(transportTo(device).connect());
    await pass(4000);
    expect(next()).toBeNull();
    await pass(200);

    expect(next()).toBe('connected');
    expect(calls).toEqual([
      ...['connect', 'connect', 'disconnect'],
      // The end of that link, then the next, which the page asks for twice.
      ...['connect', 'watch', 'connect', 'watch', 'connect', 'found'],
    ]);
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
    expect(calls).toEqual(['connect', 'connect', 'disconnect', 'connect', 'watch', 'disconnect']);
  });

  it('the letting go gives up on a device out of reach, and never cuts off a later link', async () => {
    const { device, calls, leave, comeBack } = fakeChromeOnWindows();
    watch(transportTo(device).connect());
    await pass(4);
    leave();
    await pass(16);
    const next = watch(transportTo(device).connect());
    // 2 s for its own connect(), then the next try's.
    await pass(2100);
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
    // Windows ends the link, then the connection itself.
    await pass(WINDOWS_RELEASE_MS + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
    expect(held()).toBe(false);
    expect(calls).toEqual([
      ...['connect', 'disconnect', 'connect', 'watch'],
      ...['connect', 'watch', 'connect', 'found'],
    ]);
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
    settings.findMs = 40_000;
    const first = watch(transportTo(device).connect());
    await pass(3000);
    expect(first()).toMatch(/services were not found within 3 s/);
    const next = watch(transportTo(device).connect());
    await pass(WINDOWS_RELEASE_MS + 50 + 100 + 39_999);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('a link found again and closed is let go of after 4 s, then has the full 45 s', async () => {
    const { device, drop, settings } = await up();
    drop();
    const second = transportTo(device);
    watch(second.connect());
    await pass(600);
    await second.disconnect();
    // Held by Windows for something else: at once, and slow, so it looks like one to let go of.
    drop({ held: true, answers: true });
    settings.findMs = 44_999;
    const next = watch(transportTo(device).connect());
    await pass(4000 + WINDOWS_RELEASE_MS + 50 + 100 + 44_999);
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

describe('a held BLE link that was let go of, until Windows ends it', () => {
  /** The link of a device that was up is held, and a first try has given up on it and let go. */
  async function letGo(releaseMs: number, opts: FakeChromeOptions = {}) {
    const fake = await up({ releaseMs, ...opts });
    fake.drop({ held: true });
    await pass(1000);
    const first = watch(transportTo(fake.device).connect());
    await pass(3000);
    expect(first()).toMatch(/services were not found within 3 s/);
    fake.calls.length = 0;
    return fake;
  }

  // As measured: a device that is not paired, and three times a paired one.
  it.each([3100, 5200, 19_900, 57_400])(
    'after %i ms, is connected to as soon as it has ended',
    async (releaseMs) => {
      const { device, calls } = await letGo(releaseMs);
      const next = watch(transportTo(device).connect());
      await pass(releaseMs + REOPEN_MS - 1);
      expect(next()).toBeNull();
      await pass(1);
      expect(next()).toBe('connected');
      expect(calls).toEqual(['connect', 'watch', 'connect', 'watch', 'connect', 'found']);
    },
  );

  it('by the time of the next try, costs it nothing', async () => {
    const { device, calls } = await letGo(3100);
    await pass(4000);
    const next = watch(transportTo(device).connect());
    await pass(600);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'watch', 'connect', 'found']);
  });

  it('is waited for even where the page is not connected to it at once', async () => {
    const { device, calls } = await letGo(3100, { endingConnectMs: 46 });
    const next = watch(transportTo(device).connect());
    await pass(3100 + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'watch', 'connect', 'watch', 'connect', 'found']);
  });

  it('is followed by a connection that drops as it opens, which is let go of in turn', async () => {
    const { device, settings, calls } = await letGo(3100, { dropsAgain: [3] });
    await pass(4000);
    calls.length = 0;
    // The link has ended by now, so this is a new one. Windows opens it again and holds it.
    const next = watch(transportTo(device).connect());
    settings.findMs = 44_999;
    // 105 ms to the drop, a pause, 4 s on the held link, then its end and the next one.
    await pass(105 + 50 + 4000 + 3100 + 50 + 100 + 44_999 - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
    expect(calls).toEqual([
      ...['connect', 'watch', 'connect', 'watch', 'disconnect'],
      ...['connect', 'watch', 'connect', 'watch', 'connect', 'found'],
    ]);
  });

  // Just after the drop, one that Windows held took 161 ms to connect to on the bench.
  it.each([0, 161])(
    'is followed by two that drop as they open, each let go of after 4 s (%i ms to connect)',
    async (heldConnectMs) => {
      const { device, settings } = await letGo(3100, { dropsAgain: [3, 6] });
      settings.heldConnectMs = heldConnectMs;
      await pass(4000);
      const next = watch(transportTo(device).connect());
      const letGoOf = 105 + 50 + heldConnectMs + 4000 + 3100 + 50;
      await pass(2 * letGoOf + 100 + 500 - 1);
      expect(next()).toBeNull();
      await pass(1);
      expect(next()).toBe('connected');
    },
  );

  it('fails the try at the third that drops as it opens, which is let go of as well', async () => {
    const { device, held } = await letGo(3100, { dropsAgain: [3, 6, 9] });
    await pass(4000);
    const t = transportTo(device);
    // A client disconnects a transport whose connect() failed.
    const first = watch(
      t.connect().catch((e: Error) => t.disconnect().then(() => Promise.reject(e))),
    );
    const letGoOf = 105 + 50 + 4000 + 3100 + 50;
    await pass(2 * letGoOf + 105);
    expect(first()).toMatch(/GATT Server is disconnected/);
    const next = watch(transportTo(device).connect());
    await pass(500);
    expect(held()).toBe(false);
    await pass(3100 + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('and with no other try to come too, so that the device can be found again', async () => {
    const { device, held, calls } = await letGo(3100, { dropsAgain: [3, 6, 9] });
    await pass(4000);
    watch(transportTo(device).connect());
    await pass(60_000);
    expect(held()).toBe(false);
    expect(device.gatt!.connected).toBe(false);
    calls.length = 0;
    await pass(300_000);
    expect(calls).toEqual([]);
  });

  // As one can be whose passkey is cancelled, say.
  it.each([260, 6000])(
    'fails the try at the third that is lost after %i ms, its services not found',
    async (lostAfterMs) => {
      const { device, settings, calls, drop, transport } = await up({ releaseMs: 3100 });
      await transport.disconnect();
      await pass(10_000);
      settings.findMs = 20_000;
      calls.length = 0;
      const next = watch(transportTo(device).connect());
      for (let n = 1; n <= 3; n++) {
        await pass(100 + lostAfterMs);
        expect(next()).toBeNull();
        drop();
        await pass(n < 3 ? 50 : 0);
      }
      expect(next()).toMatch(/GATT Server is disconnected/);
      expect(calls.filter((c) => c === 'connect')).toHaveLength(4); // the letting go's too
    },
  );

  it('and lets go after 4 s of each that Windows holds', async () => {
    const { device, settings, drop, transport } = await up({ releaseMs: 3100 });
    await transport.disconnect();
    await pass(10_000);
    settings.findMs = 20_000;
    const next = watch(transportTo(device).connect());
    for (let n = 1; n <= 3; n++) {
      await pass(100 + 300);
      expect(next()).toBeNull();
      drop({ held: true });
      if (n < 3) await pass(50 + 4000 + 3100 + 50);
    }
    await pass(0);
    expect(next()).toMatch(/GATT Server is disconnected/);
  });

  it('that a try failed on leaves a later one the time that a passkey needs', async () => {
    const { device, settings, calls } = await letGo(3100, { dropsAgain: [3, 6, 9] });
    await pass(4000);
    watch(transportTo(device).connect());
    await pass(300_000);
    settings.findMs = 20_000;
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(100 + 20_000);
    expect(next()).toBe('connected');
    expect(calls).not.toContain('disconnect');
  });

  it('that was let go of over 75 s ago is let go of again after 4 s, if there is one', async () => {
    const { device, drop } = await letGo(3100);
    await pass(76_000);
    drop({ held: true }); // Windows has opened another by itself since
    const next = watch(transportTo(device).connect());
    await pass(4000 + 3100 + REOPEN_MS + 50);
    expect(next()).toBe('connected');
  });

  it('is waited for through a word of a drop that is not of this link', async () => {
    const { device } = await letGo(11_000);
    const next = watch(transportTo(device).connect());
    await pass(1000);
    device.dispatchEvent(new Event('gattserverdisconnected'));
    await pass(10_000 + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('is waited for through the disconnect() of a transport whose link dropped', async () => {
    const { device, transport } = await letGo(11_000);
    const next = watch(transportTo(device).connect());
    await pass(1000);
    await transport.disconnect(); // the page has done with the client that lost its link
    await pass(10_000 + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('leaves the connection after it the full 45 s, as a passkey needs', async () => {
    const { device, settings } = await letGo(11_000);
    settings.findMs = 44_999;
    const next = watch(transportTo(device).connect());
    await pass(11_000 + 50 + 100 + 44_998);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('fails the try after 75 s, and the next one goes on waiting', async () => {
    const { device } = await letGo(100_000);
    const next = watch(transportTo(device).connect());
    await pass(74_999);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toMatch(/services were not found within 75 s: the computer still holds/);

    const last = watch(transportTo(device).connect());
    await pass(25_000 + REOPEN_MS);
    expect(last()).toBe('connected');
  });

  it('does not count the time a device was out of reach', async () => {
    const { device, leave, comeBack } = await letGo(3100);
    await pass(4000);
    leave();
    const next = watch(transportTo(device).connect());
    await pass(80_000);
    expect(next()).toBeNull();
    comeBack();
    await pass(600);
    expect(next()).toBe('connected');
  });

  it('is not reported as a drop of the connection that waited for it', async () => {
    const { device, drop } = await letGo(11_000);
    const next = transportTo(device);
    const drops = vi.fn();
    next.onDisconnect(drops);
    watch(next.connect());
    await pass(11_000 + REOPEN_MS);
    expect(drops).not.toHaveBeenCalled();
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it('disconnect() ends the wait at once, and the next try goes on with it', async () => {
    const { device, calls } = await letGo(11_000);
    const t = transportTo(device);
    const connect = watch(t.connect());
    await pass(1000);
    await t.disconnect();
    await pass(0);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    expect(device.gatt!.connected).toBe(false);
    expect(calls).toEqual(['connect', 'watch', 'disconnect']);

    const next = watch(transportTo(device).connect());
    await pass(10_000 + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it.each([0, 46, 430])(
    'is not taken to have ended when the page closes its own side, which ends the try (%i ms to connect)',
    async (endingConnectMs) => {
      const { device, calls } = await letGo(57_400, { endingConnectMs });
      const given = watch(transportTo(device).connect());
      await pass(30_000);
      // As `abandon` does for a page that reconnects with startAutoReconnect.
      device.gatt!.disconnect();
      calls.length = 0;
      await pass(50);
      expect(given()).toMatch(/device was disconnected while it was connecting/);
      await pass(1000);
      expect(calls).toEqual([]);

      const next = watch(transportTo(device).connect());
      await pass(27_400 - 1050 + REOPEN_MS - 1);
      expect(next()).toBeNull();
      await pass(1);
      expect(next()).toBe('connected');
    },
  );

  it('leaves startAutoReconnect no good link to close, when it ends between two tries', async () => {
    for (let releaseMs = 32_100; releaseMs < 42_000; releaseMs += 1000) {
      const { device, drop } = await up({ releaseMs });
      drop({ held: true });
      const late: number[] = [];
      const handle = startAutoReconnect({
        attempt: () => transportTo(device).connect(),
        abandon: (info) => {
          if (info.late) late.push(info.attempt);
          device.gatt!.disconnect();
        },
      });
      const done = watch(handle.done);
      // Let go of at 4 s. Try 2 is given up on at 36 s, and try 3 begins 4 s later.
      await pass(Math.max(4000 + releaseMs, 40_050) + REOPEN_MS + 100);
      expect([releaseMs, done(), late]).toEqual([releaseMs, 'connected', []]);
    }
  });

  it('is followed by no other connection once the page has cancelled, with a passkey asked for', async () => {
    const { device, settings, calls } = await letGo(3100);
    await pass(4000);
    settings.findMs = 60_000;
    const handle = startAutoReconnect({
      initialDelayMs: 0,
      attempt: () => transportTo(device).connect(),
      abandon: () => device.gatt!.disconnect(),
    });
    await pass(5000);
    handle.cancel();
    calls.length = 0;
    await pass(100_000);
    expect(calls).toEqual([]);
    expect(device.gatt!.connected).toBe(false);
  });

  // Just after the page had closed its side, a connection took 4 to 430 ms on the bench.
  it.each([0, 46, 430])(
    'is waited for across the tries of startAutoReconnect, as the README has it (%i ms to connect)',
    async (endingConnectMs) => {
      const { device, drop } = await up({ releaseMs: 57_400, endingConnectMs });
      drop({ held: true });
      const failed: string[] = [];
      const handle = startAutoReconnect({
        attempt: () => transportTo(device).connect(),
        abandon: () => device.gatt!.disconnect(),
        onAttemptFailed: ({ error }) => failed.push(String(error)),
      });
      const done = watch(handle.done.then(() => undefined));
      // Try 1 at 1 s gives up at 4 s and lets go; the link ends at 61.4 s. Try 2 runs
      // from 6 to 36 s, and try 3 from 40 s.
      await pass(61_400 + REOPEN_MS - 1);
      expect(done()).toBeNull();
      await pass(1);
      expect(done()).toBe('connected');
      expect(failed).toHaveLength(2);
      await pass(60_000);
      expect(device.gatt!.connected).toBe(true);
    },
  );

  it('ends the try in time, where every connection after it is there at once and drops', async () => {
    const { device } = await letGo(3100);
    await pass(4000);
    const gatt = device.gatt!;
    let connected = false;
    Object.defineProperty(gatt, 'connected', { get: () => connected });
    gatt.connect = async () => {
      connected = true;
      return gatt;
    };
    gatt.getPrimaryServices = async () => {
      connected = false;
      throw new Error('GATT Server is disconnected. Cannot retrieve services.');
    };
    const next = watch(transportTo(device).connect());
    await pass(74_900);
    expect(next()).toBeNull();
    await pass(200);
    expect(next()).toMatch(/services were not found within 75 s/);
  });

  it('is waited for by the latest try alone', async () => {
    const { device, calls } = await letGo(11_000);
    const older = watch(transportTo(device).connect());
    await pass(1000);
    const newer = watch(transportTo(device).connect());
    await pass(10_000 + REOPEN_MS);
    expect(older()).toMatch(/later connect\(\) to the device has taken over/);
    expect(newer()).toBe('connected');
    expect(calls.filter((c) => c === 'found')).toHaveLength(1);
  });

  // A client disconnects a transport whose connect() failed.
  it.each([0, 300, 2000])(
    'and the older try does not close the link of the later one as it is cleaned up (%i ms to find)',
    async (findMs) => {
      const { device, settings, leave, comeBack } = await letGo(3100);
      await pass(4000);
      settings.findMs = findMs;
      leave();
      const older = transportTo(device);
      const first = watch(
        older.connect().catch((e: Error) => older.disconnect().then(() => Promise.reject(e))),
      );
      await pass(1000);
      const newer = transportTo(device);
      const drops = vi.fn();
      newer.onDisconnect(drops);
      const second = watch(newer.connect());
      await pass(1000);
      comeBack();
      await pass(100 + findMs + 1000);
      expect(first()).toMatch(/later connect\(\) to the device has taken over/);
      expect(second()).toBe('connected');
      expect(device.gatt!.connected).toBe(true);
      expect(drops).not.toHaveBeenCalled();
      // It is still the later one's to close.
      await newer.disconnect();
      expect(device.gatt!.connected).toBe(false);
    },
  );

  it('is let go of after 3 s by a second try too, which began while the first looked', async () => {
    const { device, drop, calls } = await up({ releaseMs: 3100 });
    drop({ held: true });
    await pass(1000);
    const older = watch(transportTo(device).connect());
    await pass(1000);
    calls.length = 0;
    const newer = watch(transportTo(device).connect());
    await pass(3000);
    expect(older()).toMatch(/services were not found within 3 s/);
    expect(newer()).toMatch(/services were not found within 3 s/);
    const next = watch(transportTo(device).connect());
    await pass(500 + 3100 + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('leaves the later try the time that a passkey needs on the link the older one opened', async () => {
    const { device, settings, calls } = await letGo(3100);
    settings.findMs = 20_000;
    const older = watch(transportTo(device).connect());
    await pass(8000); // the new link is up at 3.25 s
    const newer = watch(transportTo(device).connect());
    calls.length = 0;
    await pass(20_000);
    expect(older()).toMatch(/later connect\(\) to the device has taken over/);
    expect(newer()).toBe('connected');
    expect(calls).not.toContain('disconnect');
  });

  it('and an older transport that is disconnected leaves the link to the later try', async () => {
    const { device, calls } = await letGo(11_000);
    const older = transportTo(device);
    const first = watch(older.connect());
    await pass(1000);
    const second = watch(transportTo(device).connect());
    await pass(1000);
    calls.length = 0;
    await older.disconnect();
    expect(calls).toEqual([]);
    await pass(9000 + REOPEN_MS);
    expect(first()).toMatch(/disconnected while it was connecting/);
    expect(second()).toBe('connected');
  });

  it('is not waited for on a connection that was quick to open, and is good', async () => {
    // Two good ones took 23 and 29 ms on the bench.
    const { device, settings, calls } = await letGo(3100);
    await pass(4000);
    Object.assign(settings, { connectMs: 20, findMs: 20_000 });
    const next = watch(transportTo(device).connect());
    await pass(20_020);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'watch', 'connect', 'found']);
  });
});

describe('a good BLE link that the page closes itself, in Chrome on Windows', () => {
  // As measured: every time on an unpaired sensor, and 43 to 54 s on a paired one.
  it.each([3100, 54_100])(
    'that Windows keeps for %i ms more, is waited for by the next connect(), which does not fail',
    async (releaseMs) => {
      const { device, transport, calls } = await up({ releaseMs });
      await transport.disconnect();
      await pass(1000);
      calls.length = 0;
      const next = watch(transportTo(device).connect());
      await pass(releaseMs - 1000 + REOPEN_MS - 1);
      expect(next()).toBeNull();
      await pass(1);
      expect(next()).toBe('connected');
      expect(calls).toEqual([
        // One that is up for 4 s more might be held, and is let go of once.
        ...(releaseMs > 5000 ? ['connect', 'watch', 'disconnect'] : []),
        ...['connect', 'watch', 'connect', 'watch', 'connect', 'found'],
      ]);
    },
  );

  it('and that has ended by the next connect(), costs it nothing', async () => {
    const { device, transport } = await up();
    await transport.disconnect();
    await pass(10_000);
    const next = watch(transportTo(device).connect());
    await pass(600);
    expect(next()).toBe('connected');
  });

  it('leaves the next connection the full 45 s', async () => {
    const { device, transport, settings } = await up({ releaseMs: 11_000 });
    await transport.disconnect();
    settings.findMs = 44_999;
    const next = watch(transportTo(device).connect());
    await pass(11_000 + 50 + 100 + 44_999);
    expect(next()).toBe('connected');
  });

  it('can be connected to again by the same transport, which reports only the new drop', async () => {
    const { transport, drops, drop } = await up();
    await transport.disconnect();
    const next = watch(transport.connect());
    await pass(WINDOWS_RELEASE_MS + REOPEN_MS);
    expect(next()).toBe('connected');
    expect(drops).not.toHaveBeenCalled();
    drop();
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it('while the device ends it and Windows holds it, is let go of by the next try', async () => {
    // A Verisense is told of the disconnect, and can end the link first.
    const { device, transport, drop, notifyChar } = await up();
    notifyChar.stopNotifications = async () => void drop({ held: true });
    await transport.disconnect();
    await pass(1000);
    const first = watch(transportTo(device).connect());
    await pass(3000);
    expect(first()).toMatch(/services were not found within 3 s/);
    const next = watch(transportTo(device).connect());
    await pass(WINDOWS_RELEASE_MS + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('and that Windows opens again and holds, is let go of after 4 s', async () => {
    // Seen on the bench: a Verisense ends the link as the page closes it.
    const { device, transport, calls, drop } = await up();
    await transport.disconnect();
    drop({ held: true });
    await pass(1000);
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(4000 + WINDOWS_RELEASE_MS + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
    expect(calls).toEqual([
      ...['connect', 'watch', 'disconnect'],
      ...['connect', 'watch', 'connect', 'watch', 'connect', 'found'],
    ]);
  });

  it('and that Windows holds, is let go of whatever the connection after it takes', async () => {
    const { device, transport, drop } = await up({ endingConnectMs: 430 });
    await transport.disconnect();
    drop({ held: true });
    await pass(1000);
    const next = watch(transportTo(device).connect());
    await pass(4000 + WINDOWS_RELEASE_MS + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('and that Windows holds, but is not there at once, is let go of after 45 s', async () => {
    // It could be a new link, with someone typing a passkey.
    const { device, transport, drop } = await up({ heldConnectMs: 196 });
    await transport.disconnect();
    drop({ held: true });
    await pass(1000);
    const next = watch(transportTo(device).connect());
    await pass(196 + 45_000 + WINDOWS_RELEASE_MS + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('and that is kept by another program, is let go of no more than once more', async () => {
    const { device, transport, calls } = await up({ releaseMs: 54_100 });
    await transport.disconnect();
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(54_100 + REOPEN_MS);
    expect(next()).toBe('connected');
    expect(calls.filter((c) => c === 'disconnect')).toHaveLength(1);
  });

  it('and that has ended, leaves the next connection time for a passkey', async () => {
    const { device, transport, settings, calls } = await up();
    await transport.disconnect();
    await pass(10_000);
    settings.findMs = 44_999;
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(100 + 44_999);
    expect(next()).toBe('connected');
    expect(calls).not.toContain('disconnect');
  });

  it('and that Windows still holds minutes later, is let go of after 4 s', async () => {
    const { device, transport, drop } = await up();
    await transport.disconnect();
    drop({ held: true });
    await pass(200_000);
    const next = watch(transportTo(device).connect());
    await pass(4000 + WINDOWS_RELEASE_MS + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('and that has ended, cuts a new one that is quick to open short no more than once', async () => {
    const { device, transport, settings, calls } = await up();
    await transport.disconnect();
    await pass(60_000);
    Object.assign(settings, { connectMs: 20, findMs: 44_999 });
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(20 + 4000 + WINDOWS_RELEASE_MS + 50 + 20 + 44_999);
    expect(next()).toBe('connected');
    expect(calls.filter((c) => c === 'disconnect')).toHaveLength(1);
  });

  it('is waited for though not there at once, and a refusal after it does not fail the try', async () => {
    const { device, transport, refuse } = await up({ releaseMs: 3100, endingConnectMs: 46 });
    await transport.disconnect();
    const next = watch(transportTo(device).connect());
    await pass(3100);
    refuse();
    await pass(50 + REOPEN_MS);
    expect(next()).toBe('connected');
  });

  it('and that has ended, is not connected to again for a try cancelled as Chrome refuses it', async () => {
    const { device, transport, calls, leave, refuse, comeBack } = await up();
    await transport.disconnect();
    await pass(10_000);
    leave();
    calls.length = 0;
    const next = transportTo(device);
    const connect = watch(next.connect());
    await pass(1000);
    await next.disconnect();
    refuse();
    comeBack();
    await pass(10_000);
    expect(connect()).toMatch(/disconnected while it was connecting/);
    expect(calls).toEqual(['connect']);
  });

  it('and that has ended, is followed by one more connection if Chrome refuses the first', async () => {
    const { device, transport, calls, refuse } = await up();
    await transport.disconnect();
    await pass(10_000);
    calls.length = 0;
    refuse();
    const next = watch(transportTo(device).connect());
    await pass(REOPEN_MS);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'connect', 'watch', 'connect', 'found']);
  });

  it('and that has ended, is followed by no more than one more if Chrome refuses that too', async () => {
    const { device, transport, calls, refuse } = await up();
    await transport.disconnect();
    await pass(10_000);
    calls.length = 0;
    refuse();
    refuse();
    const next = watch(transportTo(device).connect());
    await pass(100);
    expect(next()).toBe('Connection attempt failed.');
    expect(calls).toEqual(['connect', 'connect']);
  });

  it('and that has ended, is followed by no other connection if the device is no longer there', async () => {
    const { device, transport, calls, leave, refuse, comeBack } = await up();
    await transport.disconnect();
    await pass(10_000);
    leave();
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    // As long as Chrome takes to refuse a connection to a sensor that is off.
    await pass(7700);
    refuse();
    comeBack();
    await pass(1000);
    expect(next()).toBe('Connection attempt failed.');
    expect(calls).toEqual(['connect']);
  });

  it('and that has ended, is followed by no other connection if the page cancels the first', async () => {
    const { device, transport, calls, refuse } = await up();
    await transport.disconnect();
    await pass(10_000);
    calls.length = 0;
    // What Chrome says after the page's own gatt.disconnect().
    refuse('The GATT connect attempt was cancelled.');
    const next = watch(transportTo(device).connect());
    await pass(1000);
    expect(next()).toBe('The GATT connect attempt was cancelled.');
    expect(calls).toEqual(['connect']);
  });

  it('is waited for, and a refusal of the connection after it does not fail the try', async () => {
    const { device, transport, refuse } = await up({ releaseMs: 3100 });
    await transport.disconnect();
    const next = watch(transportTo(device).connect());
    await pass(3100);
    refuse();
    await pass(50 + REOPEN_MS - 1);
    expect(next()).toBeNull();
    await pass(1);
    expect(next()).toBe('connected');
  });

  it('elsewhere is not waited for', async () => {
    runOn('macOS');
    const { device, transport, calls } = await up();
    await transport.disconnect();
    calls.length = 0;
    const next = watch(transportTo(device).connect());
    await pass(600);
    expect(next()).toBe('connected');
    expect(calls).toEqual(['connect', 'found']);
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

  it('because it was refused, does not close the link of a later one', async () => {
    const { device, refuse } = fakeChromeOnWindows(good);
    const transport = transportTo(device);
    refuse();
    watch(transport.connect());
    await pass(0);
    const later = watch(transportTo(device).connect());
    await pass(600);
    expect(later()).toBe('connected');
    await transport.disconnect();
    expect(device.gatt!.connected).toBe(true);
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
