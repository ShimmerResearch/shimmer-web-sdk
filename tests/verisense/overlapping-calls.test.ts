import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import { type FakeChromeOptions, runOn } from '../core/fakeChromeOnWindows.js';
import { NUS_RX, NUS_SERVICE, NUS_TX } from '../../src/devices/verisense/constants.js';
import {
  setVerisenseDfuModeWithRetry,
  updateVerisenseDfuImageWithRetry,
} from '../../src/devices/verisense/dfu.js';
import { erased, pass, usbPort, verisense, watch } from './fakeVerisense.js';

/*
 * DEV-1878: calls on one client that do not wait for each other. The latest has the
 * client's link, and one that comes during a disconnect() begins once that is over.
 */

const REFUSED = 'Connection attempt failed.';
const CANCELLED = /Connect cancelled/;

/** One in reach. `stopMs` is how long its notifications take to stop, as the link is closed;
 * `drops`, how many of its connections drop as they open. */
function sensor(stopMs = 5, drops = 0, releaseMs = 3500) {
  const s = { answers: true };
  const options: FakeChromeOptions = {
    ...{ drops, releaseMs, connectMs: 100, findMs: 500 },
    answer: (bytes) => (s.answers ? erased(bytes) : null),
  };
  const fake = verisense(options);
  fake.notifyChar.stopNotifications = async () => {
    if (stopMs) await new Promise((done) => setTimeout(done, stopMs));
    return undefined;
  };
  /** From now on a link that is about to end takes `ms` to join. */
  const slowToJoin = (ms: number) => void (options.endingConnectMs = ms);
  return { ...fake, s, slowToJoin, up: () => fake.device.gatt!.connected };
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
  vi.stubGlobal('navigator', { ...navigator, serial: { requestPort: vi.fn() } });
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

  it('waits 1 s for a stream to be stopped, which has no part in the next one', async () => {
    const [one, two] = [sensor(), sensor()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    const streaming: unknown[] = [];
    v.on('streaming', (e) => streaming.push(e));
    let written = () => {};
    one.writeChar.writeValue = () => new Promise((done) => (written = () => done(undefined)));
    const closed = watch(v.disconnect());
    const again = watch(v.connectWithRetry({ device: two.device }));
    await pass(3000);
    expect(again()).toBe('done');
    expect(one.up()).toBe(false);
    expect(closed()).toBe('done');
    expect(streaming).toEqual([{ on: false }]);
    (v as unknown as { _mode: string })._mode = 'streaming';
    written();
    await pass(1000);
    expect((v as unknown as { _mode: string })._mode).toBe('streaming');
    expect(streaming).toEqual([{ on: false }]);
    expect(two.up()).toBe(true);
    expect(v.device).toBe(two.device);
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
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

  it.each([5, 400, 900])(
    'has a link that stays up where another client stops a stream first, in %i ms',
    async (stopMs) => {
      const fake = sensor(40);
      const [one, two] = [client(), client()];
      watch(one.connectWithRetry({ device: fake.device }));
      await pass(1000);
      (one as unknown as { _mode: string })._mode = 'streaming';
      const write = fake.writeChar.writeValue.bind(fake.writeChar);
      fake.writeChar.writeValue = async (data) => {
        await new Promise((done) => setTimeout(done, stopMs));
        return write(data);
      };
      void one.disconnect();
      const again = watch(two.connectWithRetry({ device: fake.device }));
      await pass(20_000);
      expect(again()).toBe('done');
      expect(fake.up()).toBe(true);
      expect(two.events).toEqual(['connected']);
    },
  );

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

  // The link is stuck: its notifications never stop.
  it.each(['Bluetooth', 'USB'])('waits 1 s where the link is stuck, over %s', async (over) => {
    const [one, two, usb] = [sensor(), sensor(), usbPort()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    one.notifyChar.stopNotifications = () => new Promise(() => {});
    const closed = watch(v.disconnect());
    const again = watch(
      over === 'USB'
        ? v.connectSerial({ port: usb.port })
        : v.connectWithRetry({ device: two.device }),
    );
    await pass(999);
    expect([closed(), one.up(), v.events]).toEqual([null, true, ['connected']]);
    await pass(2000);
    expect([closed(), one.up(), again()]).toEqual(['done', false, 'done']);
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
    if (over === 'USB') return;
    two.drop();
    expect(v.events).toEqual(['connected', 'disconnected', 'connected', 'disconnected']);
  });

  it('waits for a stream to stop and for the link to close, however late it comes', async () => {
    const [one, two] = [sensor(500), sensor()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    const write = one.writeChar.writeValue;
    one.writeChar.writeValue = async (value) => {
      await new Promise((done) => setTimeout(done, 700));
      return write(value);
    };
    two.leave();
    void v.disconnect();
    await pass(800); // stopped, and closing
    const again = watch(v.connectWithRetry({ device: two.device }));
    await pass(8000);
    two.refuse();
    await pass(1000);
    expect(again()).toBe(REFUSED);
    expect(v.device).toBeNull();
    expect(v.events).toEqual(['connected', 'disconnected']);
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

describe('a connection that pairs, replaced by one to the same device', () => {
  it.each(['given', 'chosen'])('keeps its link for that (the device is %s)', async (how) => {
    const { device } = sensor();
    const close = vi.spyOn(device.gatt!, 'disconnect');
    vi.stubGlobal('navigator', {
      ...navigator,
      bluetooth: { requestDevice: () => new Promise((d) => setTimeout(d, 100, device)) },
    });
    const v = client();
    const first = watch(v.connectWithRetry({ device }));
    await pass(300);
    const second = watch(v.connectWithRetry(how === 'given' ? { device } : {}));
    await pass(5000);
    expect(first()).toMatch(CANCELLED);
    expect(second()).toBe('done');
    expect(close).not.toHaveBeenCalled();
  });
});

describe('disconnect() while the user chooses the device of a second connection', () => {
  it('closes the link that the first one is opening', async () => {
    const { device, up } = sensor();
    const bluetooth = { requestDevice: () => new Promise((d) => setTimeout(d, 1000, device)) };
    vi.stubGlobal('navigator', { ...navigator, bluetooth });
    const v = client();
    const first = watch(v.connectWithRetry({ device }));
    await pass(300);
    expect(up()).toBe(true);
    const second = watch(v.connectWithRetry({}));
    await pass(100);
    void v.disconnect();
    await pass(50);
    expect(up()).toBe(false);
    await pass(20_000);
    expect([first(), second(), up()]).toEqual([
      expect.stringMatching(CANCELLED),
      expect.stringMatching(CANCELLED),
      false,
    ]);
  });
});

describe('a connection that is up while one it replaced still opens', () => {
  it('is told to have dropped', async () => {
    const stuck = Object.assign(serial(), { connect: () => new Promise<void>(() => {}) });
    const { device, drop } = sensor();
    const v = client();
    watch(v.connect({ transport: stuck }));
    await pass(100);
    const next = watch(v.connectWithRetry({ device }));
    await pass(1000);
    expect(next()).toBe('done');
    drop();
    expect(v.events).toEqual(['connected', 'disconnected']);
  });
});

describe('two disconnect() calls', () => {
  it.each([1, 100, 800])(
    '%i ms apart both end before the next connection begins',
    async (gapMs) => {
      const { device, up } = sensor(900);
      const v = client();
      watch(v.connectWithRetry({ device }));
      await pass(1000);
      void v.disconnect();
      await pass(gapMs);
      void v.disconnect();
      const again = watch(v.connectWithRetry({ device }));
      await pass(20_000);
      expect(again()).toBe('done');
      expect(up()).toBe(true);
      expect(v.device).toBe(device);
      expect(v.events[v.events.length - 1]).toBe('connected');
    },
  );

  it.each([0, 3, 5, 6])(
    'at once, on USB, both end before one %i ms later begins',
    async (gapMs) => {
      const { device, up } = sensor();
      const v = client();
      watch(v.connectSerial({ port: usbPort().port }));
      await pass(1000);
      void v.disconnect();
      void v.disconnect();
      if (gapMs) await pass(gapMs);
      const next = watch(v.connectWithRetry({ device }));
      await pass(5000);
      expect(next()).toBe('done');
      expect([up(), v.device]).toEqual([true, device]);
    },
  );
});

describe('connections that wait to begin', () => {
  it('leave no link where disconnect() ends them, while a link that dropped is let go of', async () => {
    const { device, up } = sensor(5, 1);
    const v = client();
    const first = watch(v.connectWithRetry({ device }));
    await pass(500);
    const second = watch(v.connectWithRetry({ device }));
    await pass(50);
    void v.disconnect();
    await pass(60_000);
    expect([first(), second()]).toEqual([
      expect.stringMatching(CANCELLED),
      expect.stringMatching(CANCELLED),
    ]);
    expect(up()).toBe(false);
  });

  it('leave no link where disconnect() ends them, while another client closes its own', async () => {
    const { device, up } = sensor(400);
    const [other, v] = [client(), client()];
    watch(other.connectWithRetry({ device }));
    await pass(1000);
    void other.disconnect();
    const first = watch(v.connectWithRetry({ device }));
    await pass(50);
    const second = watch(v.connectWithRetry({ device }));
    await pass(50);
    void v.disconnect();
    await pass(60_000);
    expect([first(), second()]).toEqual([
      expect.stringMatching(CANCELLED),
      expect.stringMatching(CANCELLED),
    ]);
    expect(up()).toBe(false);
  });

  it('leave the device to the latest, whichever of them begins last', async () => {
    const { device, up } = sensor(900);
    const [other, v] = [client(), client()];
    watch(other.connectWithRetry({ device }));
    await pass(1000);
    void other.disconnect();
    await pass(10);
    for (let k = 0; k < 2; k++) {
      watch(v.connectWithRetry({ device }));
      await pass(10);
    }
    void v.disconnect();
    await pass(10);
    const last = watch(v.connectWithRetry({ device }));
    await pass(60_000);
    expect(last()).toBe('done');
    expect(up()).toBe(true);
    void v.disconnect();
    await pass(10_000);
    expect(up()).toBe(false);
  });

  it.each(['another connection', 'disconnect()'])(
    'for a link that takes a minute to end, stop at once for %s',
    async (by) => {
      const [one, two] = [sensor(5, 0, 57_000), sensor()];
      const v = client();
      watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      void v.disconnect();
      await pass(100);
      const waits = watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      if (by === 'disconnect()') void v.disconnect();
      else watch(v.connectWithRetry({ device: two.device }));
      await pass(200);
      expect(waits()).toMatch(CANCELLED);
      let up = false;
      for (let s = 0; s < 120; s++) {
        await pass(1000);
        up ||= one.up();
      }
      expect(up).toBe(false);
      expect(two.up()).toBe(by !== 'disconnect()');
    },
  );
});

describe('disconnect() straight after a second connection to the same sensor', () => {
  it.each(['connect', 'connectWithRetry'] as const)(
    'closes the link, a port from before it all still opening: %s()',
    async (how) => {
      const [{ device, up }, usb] = [sensor(), usbPort({ openMs: 8000 })];
      const v = client();
      watch(v.connectSerial({ port: usb.port }));
      await pass(50);
      watch(v.connect({ device }));
      await pass(6000);
      expect(up()).toBe(true);
      const second = watch(v[how]({ device }));
      const off = watch(v.disconnect());
      await pass(30_000);
      expect([second(), off()]).toEqual([expect.stringMatching(CANCELLED), 'done']);
      expect([up(), usb.state()]).toEqual([false, 'closed']);
    },
  );
});

describe('two clients on one sensor', () => {
  const gaps = [0, 60, 180, 300, 540, 660].flatMap((at) => [5, 60, 200, 700].map((ms) => [at, ms]));
  it.each(gaps)(
    'the first connects though the second came after %i ms, for %i ms',
    async (at, ms) => {
      const { device } = sensor(15, 0, 3200);
      const [one, two] = [client(), client()];
      const first = watch(one.connectWithRetry({ device }));
      await pass(at);
      watch(two.connectWithRetry({ device }));
      await pass(ms);
      void two.disconnect();
      await pass(200_000);
      expect(first()).toBe('done');
    },
  );

  it.each([20, 90, 105, 400])(
    'the first leaves the link to the second, which came %i ms after it',
    async (gapMs) => {
      const { device, up } = sensor();
      const [one, two] = [client(), client()];
      const first = watch(one.connect({ device }));
      await pass(gapMs);
      const second = watch(two.connect({ device }));
      await pass(3000);
      expect([first(), second()]).toEqual(['done', 'done']);
      void one.disconnect();
      await pass(5000);
      expect(up()).toBe(true);
      expect(two.events).toEqual(['connected']);
    },
  );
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
      const close = vi.spyOn(transport, 'disconnect');
      const v = client();
      const first = watch(v[method]({ transport }));
      await pass(50);
      const second = watch(v[method]({ transport }));
      await pass(1000);
      expect(first()).toMatch(CANCELLED);
      expect(second()).toBe('done');
      expect(transport.connected).toBe(true);
      // connectSerial() closes the port that is still opening, before it opens its own.
      expect(close).toHaveBeenCalledTimes(method === 'connect' ? 0 : 1);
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

describe('a client whose port is still opening', () => {
  it.each(['disconnect', 'connectWithRetry', 'connectSerial'] as const)(
    'has it closed where %s() comes',
    async (call) => {
      const [usb, ble] = [usbPort(), sensor()];
      const v = client();
      const first = watch(v.connectSerial({ port: usb.port }));
      await pass(50);
      const next = watch(
        call === 'disconnect'
          ? v.disconnect()
          : call === 'connectSerial'
            ? v.connectSerial({ port: usb.port })
            : v.connectWithRetry({ device: ble.device }),
      );
      await pass(5000);
      expect(first()).toMatch(CANCELLED);
      expect(next()).toBe('done');
      expect(usb.state()).toBe(call === 'connectSerial' ? 'open' : 'closed');
      expect(v.events).toEqual([call === 'disconnect' ? 'disconnected' : 'connected']);
      if (call !== 'disconnect') return;
      const again = watch(v.connectSerial({ port: usb.port }));
      await pass(1000);
      expect(again()).toBe('done');
    },
  );

  it('does not wait more than 1 s for one that does not open', async () => {
    const usb = usbPort({ openMs: 20_000 });
    const v = client();
    const first = watch(v.connectSerial({ port: usb.port }));
    await pass(50);
    const closed = watch(v.disconnect());
    await pass(1100);
    expect(closed()).toBe('done');
    await pass(20_000);
    expect(first()).toMatch(CANCELLED);
    expect(usb.state()).toBe('closed');
  });
});

describe('an application that calls disconnect() as it hears that its link is closed', () => {
  type Hears = 'disconnected' | 'streaming' | 'a sync fails' | 'a request fails';
  /** Has `v` call disconnect() once, as it hears of that. */
  function tidiesUp(v: ReturnType<typeof client>, hears: Hears, steps = 0) {
    let calls = 0;
    const tidy = async () => {
      for (let k = 0; k < steps; k++) await null;
      if (calls++ === 0) void v.disconnect();
    };
    const inner = v as unknown as { _mode: string };
    if (hears === 'disconnected') v.on('disconnected', () => void tidy());
    if (hears === 'streaming') {
      inner._mode = 'streaming';
      v.on('streaming', () => void tidy());
    }
    if (hears === 'a sync fails') v.transferLoggedData({ timeoutMs: 60_000 }).catch(tidy);
    if (hears === 'a request fails') v.readProductionConfig().catch(tidy);
    return () => calls;
  }

  const hears: Hears[] = ['disconnected', 'streaming', 'a sync fails', 'a request fails'];
  const cases = ['USB', 'Bluetooth'].flatMap((to) =>
    hears.flatMap((h) => [0, 1, 10].map((steps) => [to, h, steps] as const)),
  );
  it.each(cases)('goes to %s all the same: %s, %i steps on', async (to, h, steps) => {
    const ble = sensor();
    const usb = usbPort();
    const v = client();
    const go = (where: string) =>
      where === 'USB'
        ? v.connectSerial({ port: usb.port })
        : v.connectWithRetry({ device: ble.device });
    watch(go(to === 'USB' ? 'Bluetooth' : 'USB'));
    await pass(1000);
    const open = usb.port.writable;
    // Nothing answers the request that is to fail.
    ble.s.answers = false;
    if (open) Object.assign(usb.port, { writable: new WritableStream() });
    const calls = tidiesUp(v, h, steps);
    await pass(10);
    ble.s.answers = true;
    const next = watch(go(to));
    await pass(20_000);
    expect(calls()).toBe(1);
    expect(next()).toBe('done');
    expect([ble.up(), usb.state()]).toEqual(to === 'USB' ? [false, 'open'] : [true, 'closed']);
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
  });

  it.each(['a sync fails', 'a request fails'] as const)(
    'goes on to another sensor all the same: %s',
    async (h) => {
      const [one, two] = [sensor(), sensor()];
      const v = client();
      watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      one.s.answers = false;
      const calls = tidiesUp(v, h);
      await pass(10);
      const next = watch(v.connectWithRetry({ device: two.device }));
      await pass(20_000);
      expect([calls(), next(), two.up()]).toEqual([1, 'done', true]);
    },
  );

  // It hears that the sync failed only once the file is closed, by when the next one may be up.
  it.each(
    ['USB', 'the same sensor', 'another sensor'].flatMap((to) =>
      [0, 20, 400, 1500].map((closeMs) => [to, closeMs] as const),
    ),
  )(
    'goes on to %s all the same: a sync into a file fails, closed in %i ms',
    async (to, closeMs) => {
      const [one, two, usb] = [sensor(), sensor(), usbPort()];
      const v = client();
      watch(v.connectWithRetry({ device: one.device }));
      await pass(1000);
      const close = () => new Promise<void>((done) => setTimeout(done, closeMs));
      const file = { createWritable: async () => ({ write: async () => {}, close }) };
      const fileHandle = file as unknown as FileSystemFileHandle;
      const tidied = watch(
        v.transferLoggedData({ fileHandle, timeoutMs: 60_000 }).catch(() => v.disconnect()),
      );
      await pass(100);
      const device = to === 'the same sensor' ? one.device : two.device;
      const next = watch(
        to === 'USB' ? v.connectSerial({ port: usb.port }) : v.connectWithRetry({ device }),
      );
      await pass(20_000);
      expect([tidied(), next()]).toEqual(['done', 'done']);
      const isUp = { USB: usb.state() === 'open', 'the same sensor': one.up() }[to] ?? two.up();
      expect(isUp).toBe(true);
    },
  );

  it.each(['USB', 'another sensor'])('goes on to %s though the file fails to close', async (to) => {
    const [one, two, usb] = [sensor(), sensor(), usbPort()];
    const v = client();
    watch(v.connectWithRetry({ device: one.device }));
    await pass(1000);
    const close = async () => {
      await new Promise((done) => setTimeout(done, 100));
      throw new Error('The disk is full');
    };
    const file = { createWritable: async () => ({ write: async () => {}, close }) };
    const fileHandle = file as unknown as FileSystemFileHandle;
    const sync = v.transferLoggedData({ fileHandle, timeoutMs: 60_000 });
    const tidied = watch(sync.catch(() => v.disconnect()));
    await pass(50);
    const next = watch(
      to === 'USB'
        ? v.connectSerial({ port: usb.port })
        : v.connectWithRetry({ device: two.device }),
    );
    await pass(20_000);
    expect([tidied(), next()]).toEqual(['done', 'done']);
    expect(to === 'USB' ? usb.state() === 'open' : two.up()).toBe(true);
  });

  it('is heeded where a sync into a file fails, and the link is still up', async () => {
    const { device, up } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    const file = { createWritable: async () => ({ close: async () => {} }) };
    const fileHandle = file as unknown as FileSystemFileHandle;
    const tidied = watch(v.transferLoggedData({ fileHandle }).catch(() => v.disconnect()));
    await pass(100);
    const inner = v as unknown as { _abortSync(e: Error): void };
    inner._abortSync(new Error('Too many CRC failures'));
    await pass(10_000);
    expect([tidied(), up()]).toEqual(['done', false]);
    expect(v.events).toEqual(['connected', 'disconnected']);
  });

  it('is heeded where the next connection has failed by then', async () => {
    const { device, s: answering } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    answering.answers = false;
    watch(v.readProductionConfig());
    await pass(10);
    const transport = new LoopbackTransport({});
    transport.connect = () => Promise.reject(new Error('refused at once'));
    const closed = vi.spyOn(transport, 'disconnect');
    const next = watch(v.connect({ transport }).catch(() => v.disconnect()));
    await pass(5000);
    expect(next()).toBe('done');
    expect(closed).toHaveBeenCalled();
    expect(v.events).toEqual(['connected', 'disconnected']);
  });

  it('is told that the link is closed only once it is', async () => {
    const { device, up } = sensor(400);
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    const open: boolean[] = [];
    v.on('streaming', () => void v.disconnect().then(() => open.push(up())));
    watch(v.connectSerial({ port: usbPort().port }));
    await pass(5000);
    expect(open).toEqual([false]);
  });

  it('is heeded where it is not the client that closes the link', async () => {
    const { device, up } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    v.on('streaming', () => void v.disconnect());
    void v.stopStreaming();
    await pass(1000);
    expect(up()).toBe(false);
  });

  it('is heeded where the caller goes on to it, with a request still waiting', async () => {
    const { device, s } = sensor();
    const usb = usbPort();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    s.answers = false;
    v.readProductionConfig().catch(() => {});
    const next = watch(v.connectSerial({ port: usb.port }));
    void v.disconnect();
    await pass(5000);
    expect(next()).toMatch(CANCELLED);
    expect(usb.state()).toBe('closed');
  });

  it('ends the next link with a disconnect() once that is connected, however soon', async () => {
    const two = serial();
    const closed = vi.spyOn(two, 'disconnect');
    const v = client();
    await v.connectSerial({ transport: serial() });
    v.on('connected', () => void v.disconnect());
    const next = watch(v.connect({ transport: two }));
    await pass(5000);
    expect(next()).toMatch(CANCELLED);
    expect(closed).toHaveBeenCalled();
    expect(v.events).toEqual(['connected', 'disconnected', 'connected', 'disconnected']);
  });

  it.each([0, 1, 5, 20])('ends the switch with a disconnect() %i ms after it', async (gapMs) => {
    const { device, up } = sensor();
    const usb = usbPort();
    const v = client();
    watch(v.connectSerial({ port: usb.port }));
    await pass(1000);
    const next = watch(v.connectWithRetry({ device }));
    if (gapMs) await pass(gapMs);
    void v.disconnect();
    await pass(20_000);
    expect(next()).toMatch(CANCELLED);
    expect([up(), usb.state()]).toEqual([false, 'closed']);
  });
});

describe('a stream on a link that is stuck', () => {
  it.each([500, 1700, 3000])('ends once, the stop taking %i ms', async (ms) => {
    const { device, writeChar } = sensor(900);
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    let told = 0;
    v.on('streaming', () => told++);
    writeChar.writeValue = () => new Promise((done) => setTimeout(done, ms));
    void v.disconnect();
    await pass(10_000);
    expect(told).toBe(1);
  });

  it('is closed whatever a handler throws', async () => {
    const { device, up, writeChar } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    (v as unknown as { _mode: string })._mode = 'streaming';
    v.on('streaming', () => {
      throw new Error("the handler's own");
    });
    writeChar.writeValue = () => new Promise(() => {});
    const off = watch(v.disconnect());
    await pass(10_000);
    expect(off()).toBe('done');
    expect(up()).toBe(false);
  });
});

describe("disconnect() from a 'disconnected' handler", () => {
  it.each(['USB', 'Bluetooth'])('does not end the switch to %s that it is told of', async (to) => {
    const [ble, usb] = [sensor(), usbPort()];
    const v = client();
    const [serial, bluetooth] = [
      () => v.connectSerial({ port: usb.port }),
      () => v.connectWithRetry({ device: ble.device }),
    ];
    watch(to === 'USB' ? bluetooth() : serial());
    await pass(1000);
    const off = v.on('disconnected', () => {
      off();
      void v.disconnect();
    });
    const again = watch(to === 'USB' ? serial() : bluetooth());
    await pass(5000);
    expect(again()).toBe('done');
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
  });

  it('that throws does not keep the client from another connection', async () => {
    const [{ device }, usb] = [sensor(), usbPort()];
    const v = client();
    watch(v.connectSerial({ port: usb.port }));
    await pass(1000);
    v.on('disconnected', () => {
      throw new Error('in the handler');
    });
    const next = watch(v.connectWithRetry({ device }));
    await pass(5000);
    expect(next()).toBe('done'); // and Vitest fails on an unhandled rejection
  });

  it('ends a connection that the handler has begun', async () => {
    const { device, up } = sensor();
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    let again = (): string | null => null;
    const off = v.on('disconnected', () => {
      off();
      again = watch(v.connectWithRetry({ device }));
      void v.disconnect();
    });
    void v.disconnect();
    await pass(20_000);
    expect(again()).toMatch(CANCELLED);
    expect(up()).toBe(false);
  });
});

describe('a connection that is ended while it reads the configurations', () => {
  it.each(['disconnect()', 'another connection'])('says that %s cancelled it', async (by) => {
    const [one, two] = [sensor(), sensor()];
    one.s.answers = false;
    const v = client();
    const first = watch(v.connect({ device: one.device }));
    await pass(1000);
    void (by === 'disconnect()' ? v.disconnect() : v.connect({ device: two.device }));
    await pass(1000);
    expect(first()).toMatch(CANCELLED);
    expect(one.up()).toBe(false);
  });

  it('leaves its link to another client that has come to use the sensor', async () => {
    const [one, two] = [sensor(), sensor()];
    one.s.answers = false;
    const [v, w] = [client(), client()];
    watch(v.connect({ device: one.device }));
    await pass(1000);
    const other = watch(w.connect({ device: one.device }));
    await pass(10);
    watch(v.connect({ device: two.device }));
    one.s.answers = true;
    await pass(5000);
    expect(other()).not.toMatch(/disconnected/i);
    expect(one.up()).toBe(true);
  });
});

describe('an injected transport that is slow to close', () => {
  it.each([1500, Infinity])('is waited for, for up to 3 s (it takes %s ms)', async (closeMs) => {
    const transport = serial();
    const close = transport.disconnect.bind(transport);
    transport.disconnect = async () => {
      if (closeMs === Infinity) return new Promise(() => {});
      await new Promise((done) => setTimeout(done, closeMs));
      return close();
    };
    const v = client();
    watch(v.connect({ transport }));
    await pass(100);
    void v.disconnect();
    const again = watch(v.connect({ transport }));
    await pass(Math.min(closeMs, 3000) - 1);
    expect([again(), v.events]).toEqual([null, ['connected']]);
    await pass(100);
    expect(again()).toBe('done');
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
    expect((v as unknown as { _transport: unknown })._transport).toBe(transport);
  });
});

describe('an injected transport that does not close as it should', () => {
  const badly = {
    throws: () => {
      throw new Error('closed already');
    },
    'returns nothing': () => undefined as unknown as Promise<void>,
    rejects: () => Promise.reject(new Error('closed already')),
    'never ends': () => new Promise<void>(() => {}),
  };
  const ways = Object.keys(badly) as (keyof typeof badly)[];

  it.each(ways)('(it %s) does not keep the client from another connection', async (how) => {
    const bad = Object.assign(serial(), { disconnect: badly[how] });
    const v = client();
    watch(v.connect({ transport: bad }));
    await pass(1000);
    void v.disconnect();
    const next = watch(v.connect({ transport: serial() }));
    await pass(5000);
    expect(next()).toBe('done');
    expect(v.events).toEqual(['connected', 'disconnected', 'connected']);
  });

  it.each(ways)('(it %s) nor does a try of it that failed', async (how) => {
    const bad = Object.assign(serial(), {
      connect: () => Promise.reject(new Error('not in range')),
      disconnect: badly[how],
    });
    const v = new VerisenseBleDevice({ debug: false, transport: bad });
    const first = watch(v.connectWithRetry({ maxRetries: 1 }));
    await pass(5000);
    expect(first()).toBe('not in range');
    const next = watch(v.connect({ transport: serial() }));
    await pass(5000);
    expect(next()).toBe('done');
  });

  it.each(ways)('(it %s) nor one that was replaced as it opened', async (how) => {
    const bad = Object.assign(serial(), {
      connect: () => new Promise<void>((done) => setTimeout(done, 500)),
      disconnect: badly[how],
    });
    const { device, up } = sensor();
    const v = client();
    const first = watch(v.connect({ transport: bad }));
    await pass(100);
    const next = watch(v.connectWithRetry({ device }));
    await pass(5000);
    expect(first()).toMatch(CANCELLED);
    expect(next()).toBe('done');
    expect(up()).toBe(true);
  });
});

describe('connectSerial()', () => {
  it('does not open its port where disconnect() comes as it closes the last link', async () => {
    const { device, up } = sensor(400);
    const usb = usbPort();
    const open = vi.spyOn(usb.port, 'open');
    const v = client();
    watch(v.connectWithRetry({ device }));
    await pass(1000);
    const next = watch(v.connectSerial({ port: usb.port }));
    await pass(100);
    void v.disconnect();
    await pass(5000);
    expect(next()).toMatch(CANCELLED);
    expect(open).not.toHaveBeenCalled();
    expect(up()).toBe(false);
  });

  it('waits for a try that failed to be closed', async () => {
    let closed = false;
    const slow = Object.assign(serial(), {
      connect: () => Promise.reject(new Error('not in range')),
      disconnect: async () => {
        await new Promise((done) => setTimeout(done, 1500));
        closed = true;
      },
    });
    const v = new VerisenseBleDevice({ debug: false, transport: slow });
    watch(v.connectWithRetry({ maxRetries: 1 }));
    await pass(100);
    const usb = Object.assign(serial(), { closedFirst: false });
    const open = usb.connect.bind(usb);
    usb.connect = () => {
      usb.closedFirst = closed;
      return open();
    };
    const next = watch(v.connectSerial({ transport: usb }));
    await pass(5000);
    expect(next()).toBe('done');
    expect(usb.closedFirst).toBe(true);
  });
});

const over = (device: BluetoothDevice) =>
  new WebBluetoothTransport({
    ...{ serviceUUID: NUS_SERVICE, writeCharUUID: NUS_TX, notifyCharUUID: NUS_RX, device },
  });

describe('one Bluetooth transport', () => {
  it('is connected again by a connect() during its disconnect(), and hears of a drop', async () => {
    const { device, drop } = sensor(900);
    const t = over(device);
    let drops = 0;
    t.onDisconnect(() => drops++);
    watch(t.connect());
    await pass(1000);
    void t.disconnect();
    const again = watch(t.connect());
    await pass(20_000);
    expect(again()).toBe('done');
    const written = watch(t.write(new Uint8Array([1])));
    await pass(1);
    expect(written()).toBe('done');
    drop();
    expect(drops).toBe(1);
  });

  it('has its link though another came after it, and was given up on as it waited', async () => {
    const { device, up } = sensor(400);
    const [last, one, two] = [over(device), over(device), over(device)];
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    const connected = watch(one.connect());
    watch(two.connect());
    void two.disconnect();
    await pass(10_000);
    expect(connected()).toBe('done');
    expect(one.overtaken).toBe(false);
    void one.disconnect();
    await pass(1000);
    expect(up()).toBe(false);
  });

  it('does not close, as it is given up on, the link that it waits to be closed', async () => {
    const { device } = sensor(900);
    const [last, next] = [over(device), over(device)];
    watch(last.connect());
    await pass(1000);
    const close = vi.spyOn(device.gatt!, 'disconnect');
    void last.disconnect();
    watch(next.connect());
    await pass(100);
    void next.disconnect();
    await pass(100);
    expect(close).not.toHaveBeenCalled();
    await pass(5000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([0, 40])(
    'is closed by a disconnect() after two connect(), %i ms apart',
    async (gapMs) => {
      const { device, up } = sensor(900);
      const t = over(device);
      watch(t.connect());
      await pass(1000);
      void t.disconnect();
      const first = watch(t.connect());
      await pass(gapMs);
      const second = watch(t.connect());
      void t.disconnect();
      await pass(20_000);
      expect(first()).toMatch(/disconnected while it was connecting/);
      expect(second()).toMatch(/disconnected while it was connecting/);
      expect(up()).toBe(false);
    },
  );

  it('closes a link whose notifications do not stop, after 1 s, for another to open', async () => {
    const { device, notifyChar, up } = sensor();
    const [one, two] = [over(device), over(device)];
    watch(one.connect());
    await pass(1000);
    const stop = notifyChar.stopNotifications;
    notifyChar.stopNotifications = () => new Promise(() => {});
    const closed = watch(one.disconnect());
    notifyChar.stopNotifications = stop;
    const opened = watch(two.connect());
    await pass(999);
    expect([closed(), up()]).toEqual([null, true]);
    await pass(10_000);
    expect([closed(), opened(), up()]).toEqual(['done', 'done', true]);
  });
});

describe('a try that waits for the last link to end', () => {
  // On one that Windows holds, in the pause before it connects again.
  it.each([1, 10, 45])(
    'makes no connection once another has come and gone, in %i ms',
    async (ms) => {
      const { device, drop, up } = sensor(0, 1);
      const [v, other] = [client(), client()];
      watch(v.connectWithRetry({ device }));
      await pass(650);
      drop({ held: true });
      await pass(1);
      watch(v.connectWithRetry({ device }));
      watch(other.connectWithRetry({ device }));
      await pass(ms);
      void other.disconnect();
      await pass(100_000);
      expect(up()).toBe(false);
    },
  );
});

/**
 * Of two connections asked for at once, just after a link was closed, Chrome refused the second
 * and made the first in 11 of 44 runs on the bench (DEV-1878). In one of them the
 * refusal came after 95 ms, and the first was made after 101 ms.
 */
describe('two connections of which Chrome refuses one', () => {
  /** The page's `n`th `gatt.connect()` from now, the first being 1, is refused after `ms`. */
  function refuseNth(device: BluetoothDevice, n: number, ms: number): void {
    const gatt = device.gatt!;
    const connect = gatt.connect.bind(gatt);
    let calls = 0;
    gatt.connect = async () => {
      if (++calls !== n) return connect();
      await new Promise((done) => setTimeout(done, ms));
      const e = new Error('Connection Error: Connection attempt failed.');
      throw Object.assign(e, { name: 'NetworkError' });
    };
  }
  const GIVEN_UP = expect.stringMatching(CANCELLED);
  const EACH = [
    { n: 1, ms: 80 },
    { n: 1, ms: 120 },
    { n: 2, ms: 80 },
    { n: 2, ms: 120 },
  ];

  it.each(EACH)('leaves no link once both are given up on: number $n, in $ms ms', async (o) => {
    const { device, up } = sensor();
    refuseNth(device, o.n, o.ms);
    const v = client();
    const [one, two] = [watch(v.connect({ device })), watch(v.connect({ device }))];
    await pass(20);
    const off = watch(v.disconnect());
    await pass(200);
    expect([one(), two(), off()]).toEqual([GIVEN_UP, GIVEN_UP, 'done']);
    expect(up()).toBe(false);
    await pass(100_000);
    expect(up()).toBe(false);
  });

  it.each(EACH)('nor where a link was being closed: number $n, in $ms ms', async (o) => {
    const { device, up, slowToJoin } = sensor();
    const v = client();
    watch(v.connect({ device }));
    await pass(1000);
    slowToJoin(100);
    refuseNth(device, o.n, o.ms);
    void v.disconnect();
    const one = watch(v.connectWithRetry({ device }));
    await pass(20);
    const two = watch(v.connectWithRetry({ device }));
    await pass(20);
    void v.disconnect();
    await pass(200);
    expect([one(), two()]).toEqual([GIVEN_UP, GIVEN_UP]);
    expect(up()).toBe(false);
  });

  it.each(EACH)('leaves no link of a client that gave up: number $n, in $ms ms', async (o) => {
    const { device, up } = sensor();
    refuseNth(device, o.n, o.ms);
    const [a, b] = [client(), client()];
    const [one, two] = [watch(a.connect({ device })), watch(b.connect({ device }))];
    await pass(20);
    void a.disconnect();
    void b.disconnect();
    await pass(100_000);
    expect([one(), two()]).toEqual([GIVEN_UP, GIVEN_UP]);
    expect(up()).toBe(false);
  });

  it.each([80, 120])("leaves another client's link alone, in %i ms", async (ms) => {
    const { device, up } = sensor();
    refuseNth(device, 2, ms);
    const [a, b] = [client(), client()];
    const [one, two] = [watch(a.connect({ device })), watch(b.connect({ device }))];
    await pass(5000);
    expect(one()).toBe('done');
    expect(two()).toMatch(/Connection attempt failed/);
    expect(up()).toBe(true);
    void b.disconnect();
    await pass(5000);
    expect(up()).toBe(true);
  });

  it.each(EACH)('connects where the second is not given up on: number $n, in $ms ms', async (o) => {
    const { device, up } = sensor();
    refuseNth(device, o.n, o.ms);
    const v = client();
    const one = watch(v.connectWithRetry({ device }));
    const two = watch(v.connectWithRetry({ device }));
    await pass(60_000);
    expect([one(), two()]).toEqual([GIVEN_UP, 'done']);
    expect(up()).toBe(true);
    void v.disconnect();
    await pass(10_000);
    expect(up()).toBe(false);
  });

  it.each([40, 80, 120])('leaves no link where the second fails, in %i ms', async (ms) => {
    const { device, up } = sensor();
    refuseNth(device, 2, ms);
    const v = client();
    const one = watch(v.connect({ device }));
    await pass(10);
    const two = watch(v.connect({ device }));
    await pass(5000);
    expect([one(), two()]).toEqual([GIVEN_UP, expect.stringMatching(REFUSED)]);
    expect(up()).toBe(false);
  });

  it('leaves no link after a firmware update of the device either', async () => {
    const { device, up } = sensor();
    const done = async () => device.gatt!.disconnect();
    const image = { initData: new ArrayBuffer(1), imageData: new ArrayBuffer(1) };
    const dfu = { setDfuMode: async () => (await done(), null), update: done };
    watch(setVerisenseDfuModeWithRetry(dfu, device));
    watch(updateVerisenseDfuImageWithRetry(dfu, device, image));
    await pass(5000);
    refuseNth(device, 2, 80);
    const v = client();
    watch(v.connect({ device }));
    await pass(10);
    watch(v.connect({ device }));
    await pass(20);
    void v.disconnect();
    await pass(5000);
    expect(up()).toBe(false);
  });

  // As a page does that updates the firmware without the helpers in dfu.ts.
  describe('has nothing to do with a link that the page made itself', () => {
    const update = (device: BluetoothDevice) => {
      const setDfuMode = async () => (device.gatt!.disconnect(), null);
      return setVerisenseDfuModeWithRetry({ setDfuMode, update: async () => {} }, device);
    };
    const another = async (device: BluetoothDevice) => {
      const t = over(device);
      await t.connect();
      await t.disconnect();
    };
    const nothing = async () => {};
    const befores = [
      ['its own dropped', true, nothing],
      ['its own dropped, and a firmware update waited for that', true, update],
      ['a firmware update began', false, update],
      ['another transport came and went', false, another],
    ] as const;
    it.each(befores)('after %s', async (_, drops, before) => {
      const { device, drop, up } = sensor();
      const v = client();
      watch(v.connect({ device }));
      await pass(1000);
      if (drops) drop();
      watch(before(device));
      await pass(10_000);
      expect(up()).toBe(false);
      void device.gatt!.connect();
      await pass(1000);
      void v.disconnect();
      await pass(5000);
      expect(up()).toBe(true);
    });

    it('though another client joined it, which found no service', async () => {
      const { device, drop, up } = sensor();
      const [v, w] = [client(), client()];
      watch(v.connect({ device }));
      await pass(1000);
      drop();
      await pass(10_000);
      runOn('macOS');
      const gatt = device.gatt!;
      void gatt.connect();
      await pass(1000);
      const none = new Error('No Services matching UUID found in Device.');
      vi.spyOn(gatt, 'getPrimaryService').mockRejectedValue(none);
      const failed = watch(w.connect({ device }));
      await pass(5000);
      expect(failed()).toBe(none.message);
      expect(up()).toBe(true);
      void v.disconnect();
      await pass(5000);
      expect(up()).toBe(true);
    });

    it('after one that ended just as it was made', async () => {
      const { device, drop, up } = sensor();
      runOn('macOS');
      const v = client();
      watch(v.connect({ device }));
      await pass(1000);
      drop();
      const gatt = device.gatt!;
      const connect = gatt.connect.bind(gatt);
      gatt.connect = async () => {
        await connect();
        gatt.disconnect();
        return gatt;
      };
      watch(over(device).connect());
      await pass(5000);
      gatt.connect = connect;
      void gatt.connect();
      await pass(1000);
      void v.disconnect();
      await pass(5000);
      expect(up()).toBe(true);
    });

    it('after one that a firmware update waited for, its own having been refused', async () => {
      const { device, up } = sensor();
      const t = over(device);
      refuseNth(device, 1, 80);
      const refused = watch(t.connect());
      await pass(1000);
      expect(refused()).toMatch(REFUSED);
      watch(another(device));
      await pass(1000);
      watch(update(device)); // connects as it waits for the last link to end
      await pass(10_000);
      void device.gatt!.connect();
      await pass(1000);
      void t.disconnect();
      await pass(5000);
      expect(up()).toBe(true);
    });

    it.each(['none', 'one that dropped', 'one that it closed'])(
      'as its own is refused, after %s',
      async (last) => {
        runOn('macOS'); // a closed link is not waited for there
        const { device, drop, up } = sensor();
        const v = client();
        if (last !== 'none') {
          watch(v.connect({ device }));
          await pass(1000);
          if (last === 'one that dropped') drop();
          else void v.disconnect();
          await pass(10_000);
        }
        refuseNth(device, 1, 120);
        const refused = watch(v.connect({ device }));
        await pass(1);
        void device.gatt!.connect();
        await pass(5000);
        expect(refused()).toMatch(REFUSED);
        expect(up()).toBe(true);
      },
    );
  });

  describe('for transports without a client', () => {
    const ENDED = expect.stringMatching(/disconnected while it was connecting/);

    it.each(EACH)('leaves no link once both are ended: number $n, in $ms ms', async (o) => {
      const { device, up } = sensor();
      refuseNth(device, o.n, o.ms);
      const [a, b] = [over(device), over(device)];
      const [one, two] = [watch(a.connect()), watch(b.connect())];
      await pass(20);
      void a.disconnect();
      void b.disconnect();
      await pass(200);
      const all = [ENDED, ENDED];
      all[o.n - 1] = expect.stringMatching(REFUSED);
      expect([one(), two()]).toEqual(all);
      expect(up()).toBe(false);
    });

    it.each([80, 120])('nor where only the first is, in %i ms', async (ms) => {
      const { device, up } = sensor();
      refuseNth(device, 2, ms);
      const [a, b] = [over(device), over(device)];
      const [one, two] = [watch(a.connect()), watch(b.connect())];
      await pass(20);
      void a.disconnect();
      await pass(200);
      expect([one(), two()]).toEqual([ENDED, expect.stringMatching(REFUSED)]);
      expect(up()).toBe(false);
    });

    it('nor after a connect() during a disconnect() of the same one', async () => {
      const { device, up } = sensor(15);
      const t = over(device);
      watch(t.connect());
      await pass(1000);
      void t.disconnect();
      const again = watch(t.connect());
      await pass(10_000);
      expect(again()).toBe('done');
      void t.disconnect();
      await pass(10_000);
      refuseNth(device, 2, 80);
      const [a, b] = [over(device), over(device)];
      watch(a.connect());
      watch(b.connect());
      await pass(20);
      void a.disconnect();
      void b.disconnect();
      await pass(20_000);
      expect(up()).toBe(false);
    });

    it('nor after an earlier one lost its link', async () => {
      const { device, drop, up } = sensor();
      watch(over(device).connect());
      await pass(1000);
      drop();
      refuseNth(device, 2, 80);
      const [a, b] = [over(device), over(device)];
      watch(a.connect());
      watch(b.connect());
      await pass(20);
      void a.disconnect();
      void b.disconnect();
      await pass(200);
      expect(up()).toBe(false);
    });
  });
});
