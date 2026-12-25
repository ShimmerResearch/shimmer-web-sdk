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

  it('leaves the device to another client that comes before the next try', async () => {
    const { device } = verisense({ connectMs: 100 });
    const connect = watch(new VerisenseBleDevice({ debug: false }).connectWithRetry({ device }));
    await pass(200);
    // Waiting for the dropped link to be let go of, so it has not begun yet.
    const onRetry = vi.fn();
    const other = new VerisenseBleDevice({ debug: false });
    const connected = watch(other.connectWithRetry({ device, onRetry }));
    await pass(10_000);
    expect(connect()).toMatch(/GATT Server is disconnected/);
    expect(connected()).toBe('done');
    expect(onRetry).not.toHaveBeenCalled();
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

describe('VerisenseBleDevice.connectWithRetry() where Chrome refuses the connection', () => {
  const good = { drops: 0, connectMs: 100, findMs: 500 };
  const REFUSED = 'Connection attempt failed.';
  const client = () => new VerisenseBleDevice({ debug: false });

  it.each(['Windows', 'macOS'] as const)('at once, tries again (%s)', async (platform) => {
    runOn(platform);
    const { device, calls, refuse } = verisense(good);
    const onRetry = vi.fn();
    refuse();
    const connect = watch(client().connectWithRetry({ device, onRetry }));
    await pass(249);
    expect(calls).toEqual(['connect']);
    await pass(700);
    expect(connect()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'found']);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0][0]).toMatchObject({
      attempt: 0,
      reason: 'gatt-disconnected',
      error: REFUSED,
    });
  });

  it('at once every time, fails in its words after the last try', async () => {
    const { device, calls, refuse } = verisense(good);
    for (let i = 0; i < 4; i++) refuse();
    const connect = watch(client().connectWithRetry({ device }));
    await pass(5000);
    expect(connect()).toBe(REFUSED);
    expect(calls).toEqual(['connect', 'connect', 'connect']);
  });

  /** Refused after `ms`, as a sensor that is off is. */
  async function refusedAfter(ms: number) {
    const fake = verisense(good);
    fake.leave();
    const onRetry = vi.fn();
    const connect = watch(client().connectWithRetry({ device: fake.device, onRetry }));
    await pass(ms);
    fake.refuse();
    fake.comeBack();
    await pass(300);
    return { ...fake, onRetry, connect };
  }

  it('after 7.7 s, the sensor not being there, does not try again', async () => {
    const { connect, calls, onRetry } = await refusedAfter(7700);
    expect(connect()).toBe(REFUSED);
    await pass(10_000);
    expect(calls).toEqual(['connect']);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('within 2 s, tries again, and from then on does not', async () => {
    expect((await refusedAfter(1999)).onRetry).toHaveBeenCalledTimes(1);
    expect((await refusedAfter(2000)).onRetry).not.toHaveBeenCalled();
  });

  it('where the user chose the device, tries that one again and asks for no other', async () => {
    const { device, refuse } = verisense(good);
    const requestDevice = vi.fn(async () => device);
    vi.stubGlobal('navigator', {
      userAgentData: { platform: 'Windows' },
      bluetooth: { requestDevice },
    });
    refuse();
    const connect = watch(client().connectWithRetry());
    await pass(1000);
    expect(connect()).toBe('done');
    expect(requestDevice).toHaveBeenCalledTimes(1);
  });

  it('leaves the device to another client that begins before the next try', async () => {
    const { device, calls, refuse } = verisense(good);
    refuse();
    const connect = watch(client().connectWithRetry({ device }));
    await pass(100);
    const other = watch(client().connectWithRetry({ device }));
    await pass(1000);
    expect(connect()).toBe(REFUSED);
    expect(other()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'found']);
  });

  it('is ended by disconnect() before the next try, and a new call connects', async () => {
    const { device, calls, refuse } = verisense(good);
    const v = client();
    refuse();
    const connect = watch(v.connectWithRetry({ device }));
    await pass(100);
    await v.disconnect();
    const next = watch(v.connectWithRetry({ device }));
    await pass(1000);
    expect(connect()).toMatch(/Connect cancelled/);
    expect(next()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'found']);
  });

  it('after disconnect(), leaves the link of a new call on the same client alone', async () => {
    const { device, leave, refuse, comeBack } = verisense(good);
    const v = client();
    leave();
    const connect = watch(v.connectWithRetry({ device }));
    await pass(100);
    await v.disconnect();
    const next = watch(v.connectWithRetry({ device }));
    await pass(100);
    refuse(); // the first
    comeBack();
    await pass(2000);
    expect(connect()).toMatch(/Connect cancelled/);
    expect(next()).toBe('done');
    expect(device.gatt!.connected).toBe(true);
  });

  it('after disconnect(), leaves the link of a connect() on the same client alone', async () => {
    const { device, leave, refuse, comeBack } = verisense(good);
    const v = client();
    leave();
    const connect = watch(v.connectWithRetry({ device }));
    await pass(100);
    await v.disconnect();
    const next = watch(v.connect({ device }));
    await pass(100);
    refuse(); // the first
    comeBack();
    await pass(2000);
    expect(connect()).toMatch(/Connect cancelled/);
    expect(next()).toBe('done');
    expect(device.gatt!.connected).toBe(true);
  });

  it('because the page cancelled it, does not try again', async () => {
    const { device, calls, refuse } = verisense(good);
    refuse('The GATT connect attempt was cancelled.');
    const connect = watch(client().connectWithRetry({ device }));
    await pass(1000);
    expect(connect()).toBe('The GATT connect attempt was cancelled.');
    expect(calls).toEqual(['connect']);
  });

  it('twice after the wait for the last link, tries again', async () => {
    const { device, refuse } = verisense(good);
    const first = client();
    watch(first.connectWithRetry({ device }));
    await pass(700);
    void first.disconnect();
    await pass(10_000);
    refuse();
    refuse();
    const onRetry = vi.fn();
    const connect = watch(client().connectWithRetry({ device, onRetry }));
    await pass(1000);
    expect(connect()).toBe('done');
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  // A connection asked for while Chrome is making one joins that one, and is refused with it.
  it.each(['the same client', 'another client'])(
    'soon after a disconnect(), but 7.8 s after the first was asked for, does not try again (%s)',
    async (which) => {
      const { device, calls, leave, refuse } = verisense(good);
      leave();
      const v = client();
      const first = watch(v.connectWithRetry({ device }));
      await pass(6500);
      await v.disconnect();
      await pass(500);
      const next = which === 'the same client' ? v : client();
      const again = watch(next.connectWithRetry({ device }));
      await pass(800);
      refuse();
      refuse();
      await pass(300);
      expect(first()).toMatch(/Connect cancelled/);
      expect(again()).toBe(REFUSED);
      expect(calls).toEqual(['connect', 'connect']);
    },
  );

  it.each([7000, 7700])(
    'soon after the page cancelled one, but 8 s after that was asked for, does not try again (asked at %i ms)',
    async (ms) => {
      const { device, calls, leave, refuse } = verisense(good);
      leave();
      const first = watch(client().connect({ device }));
      await pass(6500);
      device.gatt!.disconnect();
      await pass(ms - 6500);
      expect(first()).toMatch(/was cancelled/);
      const again = watch(client().connectWithRetry({ device }));
      await pass(8000 - ms);
      refuse();
      await pass(300);
      expect(again()).toBe(REFUSED);
      expect(calls).toEqual(['connect', 'disconnect, ignored', 'connect']);
    },
  );

  it('soon, long after the page cancelled one, tries again', async () => {
    const { device, leave, refuse, comeBack } = verisense(good);
    leave();
    watch(client().connect({ device }));
    await pass(1000);
    device.gatt!.disconnect();
    await pass(10_000);
    const again = watch(client().connectWithRetry({ device }));
    await pass(300);
    refuse();
    comeBack();
    await pass(1000);
    expect(again()).toBe('done');
  });

  it('soon, but 7.8 s after the one made to let go of the last link, does not try again', async () => {
    const { device, calls, leave, refuse } = verisense(good);
    const first = watch(client().connect({ device }));
    await pass(300); // up, with its services not found yet
    leave();
    await pass(6500);
    expect(first()).toMatch(/GATT Server is disconnected/);
    const again = watch(client().connectWithRetry({ device }));
    await pass(1300);
    refuse();
    refuse();
    await pass(300);
    expect(again()).toBe(REFUSED);
    expect(calls).toEqual(['connect', 'connect', 'connect']);
  });

  // The sensor is back, and has missed the start of the connection that Chrome kept trying.
  it('soon after a disconnect(), and 4.3 s after the first was asked for, tries again', async () => {
    const { device, calls, leave, refuse, comeBack } = verisense(good);
    leave();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(3500);
    await v.disconnect();
    await pass(500);
    const again = watch(v.connectWithRetry({ device }));
    await pass(300);
    refuse();
    refuse();
    comeBack();
    await pass(1000);
    expect(again()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'connect', 'found']);
  });

  it('soon after it joined the one made to let go of the last link, tries again', async () => {
    const { device, calls, leave, refuse, comeBack } = verisense(good);
    const connect = watch(client().connectWithRetry({ device }));
    await pass(300); // up, with its services not found yet
    leave();
    await pass(3000);
    refuse();
    refuse();
    comeBack();
    await pass(1000);
    expect(connect()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'connect', 'connect', 'found']);
  });

  it('soon after both were asked for, tries again', async () => {
    const { device, calls, leave, refuse, comeBack } = verisense(good);
    leave();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(100);
    await v.disconnect();
    const again = watch(v.connectWithRetry({ device }));
    await pass(200);
    refuse();
    refuse();
    comeBack();
    await pass(1000);
    expect(again()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'connect', 'found']);
  });

  it('soon, after one that was refused late, tries again', async () => {
    const { device, calls, leave, refuse, comeBack } = verisense(good);
    leave();
    const first = watch(client().connectWithRetry({ device }));
    await pass(7700);
    refuse();
    await pass(300);
    expect(first()).toBe(REFUSED);
    const again = watch(client().connectWithRetry({ device }));
    await pass(300);
    refuse();
    comeBack();
    await pass(1000);
    expect(again()).toBe('done');
    expect(calls).toEqual(['connect', 'connect', 'connect', 'found']);
  });

  it('for a try that a later one has replaced, leaves the device to that one', async () => {
    const { device, calls, leave, refuse, comeBack } = verisense(good);
    leave();
    const [onRetry, laterOnRetry] = [vi.fn(), vi.fn()];
    const connect = watch(client().connectWithRetry({ device, onRetry }));
    await pass(100);
    const later = watch(client().connectWithRetry({ device, onRetry: laterOnRetry }));
    await pass(100);
    // Chrome refuses every connection it was asked for at the same time.
    refuse();
    refuse();
    comeBack();
    await pass(1000);
    expect(connect()).toBe(REFUSED);
    expect(onRetry).not.toHaveBeenCalled();
    expect(later()).toBe('done');
    expect(laterOnRetry).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['connect', 'connect', 'connect', 'found']);
  });
});

describe('VerisenseBleDevice.connectWithRetry() while an earlier one waits for a reply', () => {
  /** The first waits as it does for someone to type a passkey; `ms` is how long. */
  async function second(ms: number, disconnectFirst: boolean) {
    let answers = false;
    const { device, notifyChar } = verisense({
      ...{ drops: 0, connectMs: 100, findMs: 500 },
      answer: (bytes) =>
        answers && (bytes[0] & 0xf0) === ASM_COMMAND.READ
          ? buildMessage(ASM_COMMAND.RESPONSE, (bytes[0] & 0x0f) as AsmProperty, ERASED)
          : null,
    });
    // So that the first is still closing its link as the second begins.
    notifyChar.stopNotifications = () => new Promise((done) => setTimeout(done, 5));
    const v = new VerisenseBleDevice({ debug: false });
    const first = watch(v.connectWithRetry({ device }));
    await pass(ms);
    expect(first()).toBeNull();
    answers = true;
    const closed = disconnectFirst ? v.disconnect() : Promise.resolve();
    const next = watch(closed.then(() => v.connectWithRetry({ device })));
    await pass(15_000);
    return { first: first(), next: next(), up: device.gatt!.connected };
  }

  // During the first request, one of its repeats, and the pause between two of those.
  it.each([1000, 5000, 6650])('ends that one and connects, %i ms after it', async (ms) => {
    for (const disconnectFirst of [false, true]) {
      const { first, next, up } = await second(ms, disconnectFirst);
      expect(first).toMatch(/Connect cancelled/);
      expect(next).toBe('done');
      expect(up).toBe(true);
    }
  });

  // During the first request, one of its repeats, and the pause between two of those.
  it.each([1000, 5000, 6650])(
    'is ended by disconnect(), which leaves the client no device, %i ms after it',
    async (ms) => {
      const good = { drops: 0, connectMs: 100, findMs: 500 };
      const { device, notifyChar } = verisense({ ...good, answer: () => null });
      // So that the connection ends before the client has closed its link.
      notifyChar.stopNotifications = () => new Promise((done) => setTimeout(done, 5));
      const v = new VerisenseBleDevice({ debug: false });
      const connect = watch(v.connectWithRetry({ device }));
      await pass(ms);
      expect(v.device).toBe(device);
      void v.disconnect();
      await pass(500);
      expect(connect()).toMatch(/Connect cancelled/);
      expect(v.device).toBeNull();
    },
  );

  it('and gets none in any try, leaves the client the device', async () => {
    const { device } = verisense({ drops: 0, connectMs: 100, findMs: 500, answer: () => null });
    const v = new VerisenseBleDevice({ debug: false });
    const connect = watch(v.connectWithRetry({ device }));
    await pass(120_000);
    expect(connect()).toMatch(/no response|did not|timed? ?out/i);
    expect(v.device).toBe(device);
  });
});

describe('VerisenseBleDevice where a new connection meets an old one', () => {
  const good = { drops: 0, connectMs: 100 };
  const later = <T>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 40));

  /** Each of Chrome's steps takes 40 ms, as none does in the fake. */
  function slow(fake: ReturnType<typeof verisense>) {
    const { device, notifyChar } = fake;
    const gatt = device.gatt!;
    const find = gatt.getPrimaryService.bind(gatt);
    gatt.getPrimaryService = async (uuid) => {
      const service = await find(uuid);
      return {
        getCharacteristic: async (c: string) => later(await service.getCharacteristic(c)),
      } as unknown as BluetoothRemoteGATTService;
    };
    // One characteristic for every transport, as in Chrome.
    let notifying = false;
    notifyChar.startNotifications = async () => void (await later((notifying = true)));
    notifyChar.stopNotifications = async () => void (await later((notifying = false)));
    return { ...fake, notifying: () => notifying };
  }

  it.each([0, 20, 50, 90, 130, 170, 210])(
    'connects on the second of two calls %i ms apart',
    async (ms) => {
      const { device, notifying } = slow(verisense(good));
      const v = new VerisenseBleDevice({ debug: false });
      const connected = vi.fn();
      v.on('connected', connected);
      const first = watch(v.connectWithRetry({ device }));
      await pass(ms);
      const onRetry = vi.fn();
      const second = watch(v.connectWithRetry({ device, onRetry }));
      await pass(15_000);
      expect(first()).toMatch(/Connect cancelled/);
      expect(second()).toBe('done');
      expect(onRetry).not.toHaveBeenCalled();
      expect(connected).toHaveBeenCalledTimes(1);
      expect(device.gatt!.connected).toBe(true);
      expect(notifying()).toBe(true);
    },
  );

  it('closes the link of the first where the second is to another device', async () => {
    const [one, two] = [slow(verisense(good)), slow(verisense({ ...good, connectMs: 1000 }))];
    const v = new VerisenseBleDevice({ debug: false });
    const first = watch(v.connectWithRetry({ device: one.device }));
    await pass(50);
    const second = watch(v.connectWithRetry({ device: two.device }));
    await pass(5000);
    expect(first()).toMatch(/Connect cancelled/);
    expect(second()).toBe('done');
    expect(one.device.gatt!.connected).toBe(false);
    expect(two.device.gatt!.connected).toBe(true);
  });

  it.each([true, false])(
    'connects after a disconnect() that is not waited for, to the same device: %s',
    async (same) => {
      const [one, two] = [slow(verisense(good)), slow(verisense(good))];
      const v = new VerisenseBleDevice({ debug: false });
      const first = watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      expect(first()).toBe('done');
      void v.disconnect();
      const second = watch(v.connectWithRetry({ device: same ? one.device : two.device }));
      await pass(15_000);
      expect(second()).toBe('done');
      if (!same) expect(one.device.gatt!.connected).toBe(false);
    },
  );

  it.each([true, false])(
    'and after one while the link of a failed try is being closed, to the same device: %s',
    async (same) => {
      const one = slow(verisense(good));
      const two = slow(verisense(good));
      const { writeChar } = one;
      const answering = writeChar.writeValue;
      writeChar.writeValue = writeChar.writeValueWithoutResponse = async () => {};
      const v = new VerisenseBleDevice({ debug: false });
      watch(v.connectWithRetry({ device: one.device, maxRetries: 0 }));
      const link = v as unknown as { _transport: unknown };
      for (let ms = 0; ms < 4000 && (ms < 100 || link._transport); ms++) await pass(1);
      writeChar.writeValue = writeChar.writeValueWithoutResponse = answering;
      void v.disconnect();
      const second = watch(v.connectWithRetry({ device: same ? one.device : two.device }));
      await pass(15_000);
      expect(second()).toBe('done');
      if (!same) expect(one.device.gatt!.connected).toBe(false);
    },
  );

  it('does not wait for ever for the link of a failed try to be closed', async () => {
    const { device, notifyChar, writeChar } = verisense(good);
    const answering = writeChar.writeValue;
    writeChar.writeValue = writeChar.writeValueWithoutResponse = async () => {};
    notifyChar.stopNotifications = () => new Promise(() => {});
    const v = new VerisenseBleDevice({ debug: false });
    watch(v.connectWithRetry({ device, maxRetries: 0 }));
    await pass(4000);
    writeChar.writeValue = writeChar.writeValueWithoutResponse = answering;
    const second = watch(v.connectWithRetry({ device }));
    await pass(2000);
    expect(second()).toBe('done');
  });

  it('does not keep the timeout of a call that was cancelled', async () => {
    let answerMs = 0;
    const { device, refuse, notifyChar } = verisense(good);
    const send = notifyChar.dispatchEvent.bind(notifyChar);
    notifyChar.dispatchEvent = (event) => {
      const { value } = notifyChar;
      setTimeout(() => {
        notifyChar.value = value;
        send(event);
      }, answerMs);
      return true;
    };
    refuse();
    const v = new VerisenseBleDevice({ debug: false });
    const first = watch(v.connectWithRetry({ device, bootstrapTimeoutMs: 1000 }));
    await pass(100); // in the pause before its next try
    await v.disconnect();
    const second = watch(v.connect({ device }));
    await pass(1000);
    expect(first()).toMatch(/Connect cancelled/);
    expect(second()).toBe('done');

    answerMs = 2000;
    const read = watch(v.readProductionConfig());
    await pass(2500);
    expect(read()).toBe('done');
  });

  it.each([true, false])(
    'waits for the link of a failed try to be closed, disconnect() first: %s',
    async (disconnectFirst) => {
      let answers = false;
      const { device } = slow(
        verisense({
          ...good,
          answer: (bytes) =>
            answers && (bytes[0] & 0xf0) === ASM_COMMAND.READ
              ? buildMessage(ASM_COMMAND.RESPONSE, (bytes[0] & 0x0f) as AsmProperty, ERASED)
              : null,
        }),
      );
      const v = new VerisenseBleDevice({ debug: false });
      const first = watch(v.connectWithRetry({ device, maxRetries: 0 }));
      // Its request times out 3 s after the link is up, and the closing takes 40 ms.
      const link = v as unknown as { _transport: unknown };
      for (let ms = 0; ms < 4000 && (ms < 100 || link._transport); ms++) await pass(1);
      expect(link._transport).toBeNull();
      answers = true;
      expect(device.gatt!.connected).toBe(true);
      if (disconnectFirst) {
        const closed = watch(v.disconnect());
        await pass(20);
        expect(closed()).toBeNull();
        await pass(30);
        expect(closed()).toBe('done');
        expect(device.gatt!.connected).toBe(false);
      }
      const second = watch(v.connect({ device }));
      await pass(10_000);
      expect(first()).not.toBe('done');
      expect(second()).toBe('done');
      expect(device.gatt!.connected).toBe(true);
    },
  );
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
