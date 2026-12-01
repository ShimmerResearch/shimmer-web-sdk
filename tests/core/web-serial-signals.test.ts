import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WebSerialTransport } from '../../src/core/transport/WebSerialTransport.js';
import {
  consensysSerialControlLines,
  FTDI_USB_VENDOR_ID,
} from '../../src/core/transport/serialControlLines.js';

/**
 * DTR/RTS on connect: as Consensys opens each kind of port (DEV-1636).
 *
 * The Java driver's SerialPortCommJssc asserts RTS and leaves DTR off, and
 * Consensys opens the single dock (FT2232, 0403:6010) and a base's ports
 * (FT4232H, 0403:6011) that way (BasicDock, SmartDock, SmartDockUart). It
 * asserts DTR only on a Shimmer3R's USB-C port (0483:5710), and a Bluetooth
 * port gets jssc's defaults, both on (ShimmerPC). Until 0.5.35 the SDK
 * asserted both lines on every port (DEV-866). Explicit options still win, and
 * setSignals absence/failure is non-fatal (hardware that ignores the lines
 * works either way).
 */

interface SignalsArg {
  dataTerminalReady: boolean;
  requestToSend: boolean;
}

function makeMockPort(
  opts: {
    withSetSignals?: boolean;
    failSetSignals?: boolean;
    /** What `getInfo()` answers; no `getInfo` at all when undefined. */
    info?: { usbVendorId?: number; usbProductId?: number; bluetoothServiceClassId?: string };
  } = {},
) {
  const calls: { open: unknown[]; setSignals: SignalsArg[] } = { open: [], setSignals: [] };
  const port: Record<string, unknown> = {
    open: async (o: unknown) => {
      calls.open.push(o);
    },
    // No `readable`: the transport's read loop tolerates its absence and exits.
  };
  if (opts.info) port.getInfo = () => opts.info;
  if (opts.withSetSignals !== false) {
    port.setSignals = async (s: SignalsArg) => {
      if (opts.failSetSignals) throw new Error('NotSupportedError');
      calls.setSignals.push(s);
    };
  }
  return { port, calls };
}

describe('WebSerialTransport DTR/RTS on connect', () => {
  const g = globalThis as { navigator?: unknown };
  let savedNavigator: unknown;
  let hadNavigator: boolean;

  beforeEach(() => {
    hadNavigator = 'navigator' in g;
    savedNavigator = g.navigator;
    /*
     * connect() gates on the capability before using the injected port, and that
     * gate is "requestPort is callable" rather than "the serial property exists"
     * - a navigator.serial of null or {} would throw on first use, so it counts
     * as unavailable. These tests inject their own port and never call
     * requestPort; the stub just has to be shaped like a usable API.
     */
    Object.defineProperty(globalThis, 'navigator', {
      value: { serial: { requestPort() {} } },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (hadNavigator) {
      Object.defineProperty(globalThis, 'navigator', {
        value: savedNavigator,
        configurable: true,
        writable: true,
      });
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it('asserts both DTR and RTS, after open, on a port that gives no USB vendor', async () => {
    const { port, calls } = makeMockPort();
    const t = new WebSerialTransport({ port: port as never });
    await t.connect();

    expect(calls.open).toHaveLength(1);
    expect(calls.setSignals).toEqual([{ dataTerminalReady: true, requestToSend: true }]);
    await t.disconnect();
  });

  const PORTS = [
    {
      what: 'a Shimmer3 single dock (FT2232)',
      info: { usbVendorId: 0x0403, usbProductId: 0x6010 },
      dtr: false,
    },
    {
      what: 'a Base6/Base15 port (FT4232H)',
      info: { usbVendorId: 0x0403, usbProductId: 0x6011 },
      dtr: false,
    },
    {
      what: 'a Shimmer3R USB-C port',
      info: { usbVendorId: 0x0483, usbProductId: 0x5710 },
      dtr: true,
    },
    {
      what: 'a Classic-Bluetooth port',
      info: { bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' },
      dtr: true,
    },
  ];
  for (const p of PORTS) {
    it(`opens ${p.what} as Consensys does: DTR ${p.dtr ? 'on' : 'off'}, RTS on`, async () => {
      const { port, calls } = makeMockPort({ info: p.info });
      const t = new WebSerialTransport({ port: port as never });
      await t.connect();
      expect(calls.setSignals).toEqual([{ dataTerminalReady: p.dtr, requestToSend: true }]);
      await t.disconnect();
    });
  }

  it('lets an explicit option override the line the port would get', async () => {
    const { port, calls } = makeMockPort({ info: { usbVendorId: FTDI_USB_VENDOR_ID } });
    const t = new WebSerialTransport({ port: port as never, dataTerminalReady: true });
    await t.connect();
    expect(calls.setSignals).toEqual([{ dataTerminalReady: true, requestToSend: true }]);
    await t.disconnect();
  });

  it('treats a getInfo that throws as a port that gives no USB vendor', async () => {
    const { port, calls } = makeMockPort();
    port.getInfo = () => {
      throw new Error('InvalidStateError');
    };
    const t = new WebSerialTransport({ port: port as never });
    await t.connect();
    expect(calls.setSignals).toEqual([{ dataTerminalReady: true, requestToSend: true }]);
    await t.disconnect();
  });

  it('honours explicit per-line overrides', async () => {
    const { port, calls } = makeMockPort();
    const t = new WebSerialTransport({
      port: port as never,
      dataTerminalReady: false,
      requestToSend: true,
    });
    await t.connect();

    expect(calls.setSignals).toEqual([{ dataTerminalReady: false, requestToSend: true }]);
    await t.disconnect();
  });

  it('connects fine when the port has no setSignals', async () => {
    const { port, calls } = makeMockPort({ withSetSignals: false });
    const t = new WebSerialTransport({ port: port as never });
    await expect(t.connect()).resolves.toBeUndefined();
    expect(calls.open).toHaveLength(1);
    await t.disconnect();
  });

  it('treats a setSignals failure as non-fatal', async () => {
    const { port } = makeMockPort({ failSetSignals: true });
    const t = new WebSerialTransport({ port: port as never });
    await expect(t.connect()).resolves.toBeUndefined();
    await t.disconnect();
  });
});

describe('consensysSerialControlLines (DEV-1636)', () => {
  it('leaves DTR off on an FTDI port and asserts it otherwise; RTS always on', () => {
    expect(consensysSerialControlLines({ usbVendorId: 0x0403 })).toEqual({
      dataTerminalReady: false,
      requestToSend: true,
    });
    for (const info of [{ usbVendorId: 0x0483 }, { usbVendorId: 0x1915 }, {}, null, undefined]) {
      expect(consensysSerialControlLines(info)).toEqual({
        dataTerminalReady: true,
        requestToSend: true,
      });
    }
  });
});
