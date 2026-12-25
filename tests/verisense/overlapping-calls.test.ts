import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import { runOn } from '../core/fakeChromeOnWindows.js';
import { NUS_RX, NUS_SERVICE, NUS_TX } from '../../src/devices/verisense/constants.js';
import { erased, pass, usbPort, verisense, watch } from './fakeVerisense.js';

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
    expect(v.events).toEqual(['connected', 'disconnected', 'disconnected', 'connected']);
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

describe('one Bluetooth transport', () => {
  const over = (device: BluetoothDevice) =>
    new WebBluetoothTransport({
      ...{ serviceUUID: NUS_SERVICE, writeCharUUID: NUS_TX, notifyCharUUID: NUS_RX, device },
    });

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
      const v = client();
      watch(v.connectWithRetry({ device }));
      await pass(650);
      drop({ held: true });
      await pass(1);
      watch(v.connectWithRetry({ device }));
      await pass(ms);
      void v.disconnect();
      await pass(100_000);
      expect(up()).toBe(false);
    },
  );
});
