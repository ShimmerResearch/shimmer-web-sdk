import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import { runOn } from '../core/fakeChromeOnWindows.js';
import { erased, pass, verisense, watch } from './fakeVerisense.js';

/*
 * DEV-1878: calls on one client that do not wait for each other. The latest has the
 * client's link, and one that comes during a disconnect() begins once that is over.
 */

const REFUSED = 'Connection attempt failed.';
const CANCELLED = /Connect cancelled/;

/** One in reach. `stopMs` is how long its notifications take to stop, as the link is closed;
 * `drops`, how many of its connections drop as they open. */
function sensor(stopMs = 5, drops = 0) {
  const s = { answers: true };
  const fake = verisense({
    ...{ drops, connectMs: 100, findMs: 500 },
    answer: (bytes) => (s.answers ? erased(bytes) : null),
  });
  fake.notifyChar.stopNotifications = async () => {
    if (stopMs) await new Promise((done) => setTimeout(done, stopMs));
    return undefined;
  };
  return { ...fake, s, up: () => fake.device.gatt!.connected };
}

function client() {
  const v = new VerisenseBleDevice({ debug: false });
  const events: string[] = [];
  v.on('connected', () => events.push('connected'));
  v.on('disconnected', () => events.push('disconnected'));
  return Object.assign(v, { events });
}

const serial = () =>
  new LoopbackTransport({
    onWrite: (data, self) => {
      const reply = erased(data);
      if (reply) self.notify(reply);
    },
  });

beforeEach(() => {
  vi.useFakeTimers();
  runOn('Windows');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a connection begun during a disconnect() that is not waited for', () => {
  for (const stopMs of [0, 5, 40, 900]) {
    for (const gapMs of [0, 1, 20]) {
      it(`has a link that stays up, ${gapMs} ms after it, the closing taking ${stopMs} ms`, async () => {
        const { device, up } = sensor(stopMs);
        const v = client();
        watch(v.connectWithRetry({ device }));
        await pass(1000);
        void v.disconnect();
        if (gapMs) await pass(gapMs);
        const again = watch(v.connectWithRetry({ device }));
        await pass(20_000);
        expect(again()).toBe('done');
        expect(up()).toBe(true);
        expect(v.device).toBe(device);
        expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
      });
    }
  }

  it('has a link that stays up where the first was streaming', async () => {
    const { device, writeChar, up } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    const write = writeChar.writeValue;
    writeChar.writeValue = async (value) => {
      await new Promise((done) => setTimeout(done, 300));
      return write(value);
    };
    void v.disconnect();
    await pass(10);
    const again = watch(v.connectWithRetry({ device }));
    await pass(20_000);
    expect(again()).toBe('done');
    expect(up()).toBe(true);
  });

  it('does not wait for ever for a stream to be stopped, and keeps its link', async () => {
    const [one, two] = [sensor(), sensor()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    let written = () => {};
    one.writeChar.writeValue = () => new Promise((done) => (written = () => done(undefined)));
    const closed = watch(v.disconnect());
    const again = watch(v.connectWithRetry({ device: two.device }));
    await pass(3000);
    expect(again()).toBe('done');
    expect(one.up()).toBe(false);
    written();
    await pass(1000);
    expect(closed()).toBe('done');
    expect(two.up()).toBe(true);
    expect(v.device).toBe(two.device);
    expect(v.events).toEqual(['connected', 'connected']);
  });

  it('has a link that stays up where another client disconnects', async () => {
    const { device, up } = sensor(40);
    const [one, two] = [client(), client()];
    watch(one.connectWithRetry({ device }));
    await pass(1000);
    void one.disconnect();
    const again = watch(two.connectWithRetry({ device }));
    await pass(20_000);
    expect(again()).toBe('done');
    expect(up()).toBe(true);
    expect(two.events).toEqual(['connected']);
  });

  it('has a link that stays up where the closing ends only after it has begun', async () => {
    const { device, up } = sensor(3000);
    const [one, two] = [client(), client()];
    watch(one.connectWithRetry({ device }));
    await pass(1000);
    const closed = watch(one.disconnect());
    const again = watch(two.connectWithRetry({ device }));
    await pass(20_000);
    expect(closed()).toBe('done');
    expect(again()).toBe('done');
    expect(up()).toBe(true);
    expect(two.events).toEqual(['connected']);
  });

  it('is told of a later drop where the closing never ends', async () => {
    const [one, two] = [sensor(), sensor()];
    one.notifyChar.stopNotifications = () => new Promise(() => {});
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    void v.disconnect();
    const again = watch(v.connectWithRetry({ device: two.device }));
    await pass(5000);
    expect(again()).toBe('done');
    two.drop();
    await pass(10);
    expect(v.events).toEqual(['connected', 'connected', 'disconnected']);
  });

  it.each([true, false])(
    'and that fails, leaves the client no device (the first was still pairing: %s)',
    async (pairing) => {
      const [one, two] = [sensor(), sensor()];
      one.s.answers = !pairing;
      const v = client();
      watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      expect(v.device).toBe(one.device);
      two.leave();
      void v.disconnect();
      const again = watch(v.connectWithRetry({ device: two.device }));
      await pass(7800);
      two.refuse();
      await pass(1000);
      expect(again()).toBe(REFUSED);
      expect(v.device).toBeNull();
      expect(one.up()).toBe(false);
    },
  );
});

describe('a connection begun from onRetry', () => {
  it.each([true, false])('has the client, to the same device: %s', async (same) => {
    const [one, two] = [sensor(), sensor()];
    const v = client();
    const device = same ? one.device : two.device;
    let second = (): string | null => null;
    one.refuse();
    const first = watch(
      v.connectWithRetry({
        device: one.device,
        onRetry: () => (second = watch(v.connectWithRetry({ device }))),
      }),
    );
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(v.device).toBe(device);
    expect(device.gatt!.connected).toBe(true);
    expect(v.events).toEqual(['connected']);
  });

  it('while the first pairs, closes the link of the first', async () => {
    const [one, two] = [sensor(), sensor()];
    one.s.answers = false;
    const v = client();
    let second = (): string | null => null;
    const first = watch(
      v.connectWithRetry({
        device: one.device,
        onRetry: () => (second = watch(v.connectWithRetry({ device: two.device }))),
      }),
    );
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(one.up()).toBe(false);
    expect(two.up()).toBe(true);
  });

  it('gives way to a disconnect() there', async () => {
    const { device, up } = sensor();
    const v = client();
    device.gatt!.connect = vi.fn(device.gatt!.connect);
    (device.gatt!.connect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error(REFUSED), { name: 'NetworkError' }),
    );
    const first = watch(v.connectWithRetry({ device, onRetry: () => void v.disconnect() }));
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(device.gatt!.connect).toHaveBeenCalledTimes(1);
    expect(up()).toBe(false);
    expect(v.device).toBeNull();
  });
});

describe('a connection that another one on the client replaces', () => {
  it('while both wait for an earlier link to be closed, leaves it to the later one', async () => {
    const [one, two] = [sensor(800), sensor()];
    one.s.answers = false;
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    void v.disconnect();
    await pass(10);
    const first = watch(v.connectWithRetry({ device: two.device }));
    await pass(10);
    const second = watch(v.connectWithRetry({ device: two.device }));
    // The sensor misses the start of the connection, which both calls would have made.
    two.refuse();
    two.refuse();
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(two.up()).toBe(true);
  });

  it('as it opens, does not have the later one report a drop before it is connected', async () => {
    const [one, two] = [sensor(), sensor(5, 1)];
    one.leave();
    const v = client();
    const first = watch(v.connectWithRetry({ device: one.device }));
    await pass(100);
    const second = watch(v.connectWithRetry({ device: two.device }));
    await pass(50);
    one.refuse();
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(v.events).toEqual(['connected']);
  });

  it('while it pairs, has its link closed where the later one is to another device', async () => {
    const [one, two] = [sensor(), sensor()];
    one.s.answers = false;
    const v = client();
    const first = watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    const second = watch(v.connectWithRetry({ device: two.device }));
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(one.up()).toBe(false);
    expect(v.device).toBe(two.device);
  });
});

describe('a connection to a sensor that the user chooses, while the client has a link', () => {
  const choose = (device: BluetoothDevice | null) =>
    vi.stubGlobal('navigator', {
      userAgentData: { platform: 'Windows' },
      bluetooth: {
        requestDevice: async () => {
          await new Promise((done) => setTimeout(done, 3000));
          if (!device) throw new Error('User cancelled the requestDevice() chooser.');
          return device;
        },
      },
    });

  it('goes on with that link where it is to the same one', async () => {
    const { device, up, calls } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    calls.length = 0;
    choose(device);
    const again = watch(v.connectWithRetry());
    await pass(5000);
    expect(again()).toBe('done');
    expect(up()).toBe(true);
    expect(calls).toEqual(['connect', 'found']);
  });

  it.each([true, false])('closes that link otherwise, one being chosen: %s', async (chosen) => {
    const [one, two] = [sensor(), sensor()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    choose(chosen ? two.device : null);
    const again = watch(v.connectWithRetry());
    await pass(2000);
    expect(one.up()).toBe(true);
    await pass(10_000);
    expect(again()).toBe(chosen ? 'done' : 'User cancelled the requestDevice() chooser.');
    expect(one.up()).toBe(false);
    expect(two.up()).toBe(chosen);
  });
});

describe('two connections over one injected transport', () => {
  it.each(['connect', 'connectSerial'] as const)(
    'leave it to the later one, with %s()',
    async (method) => {
      const transport = serial();
      const open = transport.connect.bind(transport);
      transport.connect = async () => {
        await new Promise((done) => setTimeout(done, 100));
        await open();
      };
      const v = client();
      const first = watch(v[method]({ transport }));
      await pass(50);
      const second = watch(v[method]({ transport }));
      await pass(1000);
      expect(first()).toMatch(CANCELLED);
      expect(second()).toBe('done');
      expect(transport.connected).toBe(true);
      expect(v.events).toEqual(['connected']);
    },
  );
});

describe('a client on a cable', () => {
  it('does not connect over Bluetooth where disconnect() comes at once', async () => {
    const { device, up, calls } = sensor();
    const v = client();
    watch(v.connectSerial({ transport: serial() }));
    await pass(100);
    const connect = watch(v.connectWithRetry({ device }));
    const closed = watch(v.disconnect());
    await pass(20_000);
    expect(closed()).toBe('done');
    expect(connect()).toMatch(CANCELLED);
    expect(up()).toBe(false);
    expect(calls).toEqual([]);
  });

  it('is not connected where disconnect() comes as its port opens', async () => {
    const transport = serial();
    const open = transport.connect.bind(transport);
    transport.connect = async () => {
      await new Promise((done) => setTimeout(done, 100));
      await open();
    };
    const close = vi.spyOn(transport, 'disconnect');
    const v = client();
    const connect = watch(v.connectSerial({ transport }));
    await pass(50);
    void v.disconnect();
    await pass(1000);
    expect(connect()).toMatch(CANCELLED);
    expect(v.events).not.toContain('connected');
    expect(close).toHaveBeenCalledTimes(2); // the second once the port had opened
  });
});
