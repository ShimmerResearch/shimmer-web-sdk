import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSerialTransport } from '../../src/core/transport/WebSerialTransport.js';
import { pass, usbPort, watch } from '../verisense/fakeVerisense.js';

/*
 * DEV-1878: a serial port cannot be closed while it opens, nor opened until it is closed.
 * A Bluetooth serial port can take many seconds to open.
 */

const ENDED = 'The serial port was closed while it was opening';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { ...navigator, serial: { requestPort: vi.fn() } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('disconnect() while connect() is running', () => {
  it.each([100, 900, 1500, 5000, 14_000])(
    'has the port closed once it is open (after %i ms), and waits 1 s at most',
    async (openMs) => {
      const usb = usbPort({ openMs });
      const then = openMs < 1000 ? 'closed' : 'opening';
      const setSignals = vi.spyOn(usb.port as SerialPort & { setSignals(): void }, 'setSignals');
      const t = new WebSerialTransport({ port: usb.port });
      const opened = watch(t.connect());
      await pass(20);
      const closed = watch(t.disconnect().then(() => expect(usb.state()).toBe(then)));
      await pass(1100);
      expect(closed()).toBe('done');
      await pass(20_000);
      expect(opened()).toBe(ENDED);
      expect(usb.state()).toBe('closed');
      expect(setSignals).not.toHaveBeenCalled();
    },
  );

  it('ends it as it sets the control lines', async () => {
    const usb = usbPort({ signalMs: 20 });
    const t = new WebSerialTransport({ port: usb.port });
    const opened = watch(t.connect());
    await pass(110);
    expect(usb.state()).toBe('open');
    void t.disconnect();
    await pass(1000);
    expect(opened()).toBe(ENDED);
    expect(usb.state()).toBe('closed');
  });

  it('does not open a port that is chosen after it', async () => {
    const usb = usbPort();
    const open = vi.spyOn(usb.port, 'open');
    vi.stubGlobal('navigator', {
      serial: { requestPort: () => new Promise((chosen) => setTimeout(chosen, 1000, usb.port)) },
    });
    const t = new WebSerialTransport({});
    const opened = watch(t.connect());
    await pass(500);
    const closed = watch(t.disconnect());
    await pass(0);
    expect(closed()).toBe('done');
    await pass(5000);
    expect(opened()).toBe(ENDED);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('connect() to a port that another transport has just had', () => {
  const cases = [100, 1500, 5000, 14_000].flatMap((openMs) =>
    [0, 1100, 3000].map((gap) => [openMs, gap]),
  );
  it.each(cases)(
    'opens it, where the last connect() was ended before it was open (%i ms), %i ms later',
    async (openMs, gap) => {
      const usb = usbPort({ openMs });
      const last = new WebSerialTransport({ port: usb.port });
      watch(last.connect());
      await pass(20);
      void last.disconnect();
      if (gap) await pass(gap);
      const t = new WebSerialTransport({ port: usb.port });
      const again = watch(t.connect());
      await pass(30_000);
      expect(again()).toBe('done');
      expect(usb.state()).toBe('open');
    },
  );

  it('waits for it to close', async () => {
    const usb = usbPort({ closeMs: 500 });
    const last = new WebSerialTransport({ port: usb.port });
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    const again = watch(new WebSerialTransport({ port: usb.port }).connect());
    await pass(1000);
    expect(again()).toBe('done');
  });

  it('does not open it where it is ended as it waits', async () => {
    const usb = usbPort({ closeMs: 500 });
    const last = new WebSerialTransport({ port: usb.port });
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    const t = new WebSerialTransport({ port: usb.port });
    const again = watch(t.connect());
    await pass(100);
    const closed = watch(t.disconnect());
    await pass(0);
    expect(again()).toBe(ENDED);
    const third = watch(new WebSerialTransport({ port: usb.port }).connect());
    await pass(300);
    expect([closed(), usb.state()]).toEqual(['done', 'closing']);
    await pass(1000);
    expect(third()).toBe('done');
  });

  it('waits 3 s at most for one that does not close', async () => {
    const usb = usbPort({ closeMs: Infinity });
    const last = new WebSerialTransport({ port: usb.port });
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    const again = watch(new WebSerialTransport({ port: usb.port }).connect());
    await pass(2500);
    expect(again()).toBeNull();
    await pass(1000);
    expect(again()).toBe('The port is already open.');
  });

  it('waits 20 s at most for one whose connect() was ended and hangs', async () => {
    const usb = usbPort();
    const setSignals = vi.spyOn(usb.port as SerialPort & { setSignals(): void }, 'setSignals');
    setSignals.mockReturnValueOnce(new Promise(() => {}) as never);
    const last = new WebSerialTransport({ port: usb.port });
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    const again = watch(new WebSerialTransport({ port: usb.port }).connect());
    await pass(19_900);
    expect(again()).toBeNull();
    await pass(1000);
    expect([again(), usb.state()]).toEqual(['done', 'open']);
  });

  it('and does so once', async () => {
    const usb = usbPort();
    const setSignals = vi.spyOn(usb.port as SerialPort & { setSignals(): void }, 'setSignals');
    setSignals.mockReturnValueOnce(new Promise(() => {}) as never);
    const last = new WebSerialTransport({ port: usb.port });
    watch(last.connect());
    await pass(1000);
    void last.disconnect();
    await pass(20_000);
    const next = new WebSerialTransport({ port: usb.port });
    const again = watch(next.connect());
    await pass(500);
    expect([again(), usb.state()]).toEqual(['done', 'open']);
    void next.disconnect();
    const third = watch(new WebSerialTransport({ port: usb.port }).connect());
    await pass(500);
    expect([third(), usb.state()]).toEqual(['done', 'open']);
  });
});
