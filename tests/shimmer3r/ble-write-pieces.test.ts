import { afterEach, describe, expect, it, vi } from 'vitest';

import { WebBluetoothTransport } from '../../src/core/transport/WebBluetoothTransport.js';
import { SHIMMER3R_DEFAULTS } from '../../src/devices/shimmer3r/constants.js';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';

/*
 * DEV-1645: the IF820's module firmware v1.4.16.16, on every shipped Shimmer3R,
 * never answers a single BLE write of 64 bytes or more. A 132-byte SET_INFOMEM
 * sent whole went unACKed and Chrome dropped the link. The transport now cuts a
 * write into pieces when told the most one may carry, and the Shimmer3R client
 * tells it 20.
 */

const SERVICE = SHIMMER3R_DEFAULTS.SERVICE_UUID;
const CA102 = SHIMMER3R_DEFAULTS.CHAR_RX_UUID;

/** Every GATT write the fake characteristic took, in order, and how. */
interface Taken {
  bytes: number[];
  how: 'writeValue' | 'withoutResponse';
}

/**
 * A characteristic that records its writes. Each write resolves on a later
 * macrotask, as a real one does, so overlapping writes would show up as
 * interleaved pieces. `failAt` makes that write (0-based) reject.
 */
function makeChar(opts: { failAt?: number } = {}) {
  const taken: Taken[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const take = (how: Taken['how']) => async (value: BufferSource) => {
    const index = taken.length;
    const u8 =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    taken.push({ bytes: Array.from(u8), how });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    if (index === opts.failAt) throw new Error('NetworkError: GATT operation failed');
  };
  const char = {
    uuid: CA102,
    properties: { notify: true, writeWithoutResponse: true },
    startNotifications: vi.fn().mockResolvedValue(undefined),
    stopNotifications: vi.fn().mockResolvedValue(undefined),
    writeValue: vi.fn(take('writeValue')),
    writeValueWithoutResponse: vi.fn(take('withoutResponse')),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  return { char, taken, maxInFlight: () => maxInFlight };
}

/** Installs a fake `navigator.bluetooth` offering one characteristic. */
function installFakeBluetooth(char: ReturnType<typeof makeChar>['char']) {
  const service = {
    getCharacteristic: vi.fn(async (uuid: string) => {
      if (uuid !== char.uuid) throw new Error(`NotFoundError: no characteristic ${uuid}`);
      return char;
    }),
  };
  const device = {
    name: 'Shimmer3R-5307-BLE',
    gatt: {
      connected: true,
      connect: vi.fn().mockResolvedValue({
        getPrimaryService: vi.fn().mockResolvedValue(service),
      }),
      disconnect: vi.fn(),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('navigator', {
    bluetooth: { requestDevice: vi.fn().mockResolvedValue(device) },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A SET_INFOMEM of a whole page: opcode, length, offset, 128 bytes. */
function setInfomemPage(): Uint8Array {
  const cmd = new Uint8Array(132);
  cmd[0] = 0x8c;
  cmd[1] = 128;
  for (let i = 4; i < cmd.length; i++) cmd[i] = i & 0xff;
  return cmd;
}

async function connected(extra: { maxWriteBytes?: number; defaultWriteWithResponse?: boolean }) {
  const fake = makeChar();
  installFakeBluetooth(fake.char);
  const t = new WebBluetoothTransport({
    serviceUUID: SERVICE,
    writeCharUUID: CA102,
    notifyCharUUID: CA102,
    ...extra,
  });
  await t.connect();
  return { t, ...fake };
}

describe('WebBluetoothTransport maxWriteBytes', () => {
  it('sends a 132-byte command as seven pieces of at most 20 bytes, in order', async () => {
    const { t, taken } = await connected({ maxWriteBytes: 20 });
    const cmd = setInfomemPage();

    await t.write(cmd);

    expect(taken.map((w) => w.bytes.length)).toEqual([20, 20, 20, 20, 20, 20, 12]);
    expect(taken.flatMap((w) => w.bytes)).toEqual(Array.from(cmd));
    expect(taken.every((w) => w.how === 'withoutResponse')).toBe(true);
  });

  it('pieces a write-with-response write the same way', async () => {
    const { t, taken } = await connected({ maxWriteBytes: 20, defaultWriteWithResponse: true });

    await t.write(setInfomemPage());

    expect(taken).toHaveLength(7);
    expect(taken.every((w) => w.how === 'writeValue')).toBe(true);
  });

  it('sends a write no longer than the cap as one write', async () => {
    const { t, taken } = await connected({ maxWriteBytes: 20 });

    await t.write(new Uint8Array([0x8e, 0x80, 0x00, 0x00]));
    await t.write(new Uint8Array(20).fill(7));

    expect(taken.map((w) => w.bytes.length)).toEqual([4, 20]);
  });

  it('never interleaves the pieces of two writes made at once', async () => {
    const { t, taken, maxInFlight } = await connected({ maxWriteBytes: 20 });
    const first = setInfomemPage();
    const second = new Uint8Array(45).fill(0xaa);

    await Promise.all([t.write(first), t.write(second)]);

    expect(taken.map((w) => w.bytes.length)).toEqual([20, 20, 20, 20, 20, 20, 12, 20, 20, 5]);
    expect(taken.flatMap((w) => w.bytes)).toEqual([...first, ...second]);
    expect(maxInFlight()).toBe(1);
  });

  it('sends what the caller passed, even if it reuses its buffer before the write goes', async () => {
    const { t, taken } = await connected({ maxWriteBytes: 20 });
    const buf = new Uint8Array(30).fill(1);

    const a = t.write(setInfomemPage());
    const b = t.write(buf);
    buf.fill(9);
    await Promise.all([a, b]);

    expect(taken.slice(7).flatMap((w) => w.bytes)).toEqual(new Array(30).fill(1));
  });

  it('fails the write at a failed piece, sends no more of it, and goes on to the next write', async () => {
    const fake = makeChar({ failAt: 2 });
    installFakeBluetooth(fake.char);
    const t = new WebBluetoothTransport({
      serviceUUID: SERVICE,
      writeCharUUID: CA102,
      notifyCharUUID: CA102,
      maxWriteBytes: 20,
    });
    await t.connect();

    await expect(t.write(setInfomemPage())).rejects.toThrow(/GATT operation failed/);
    expect(fake.taken).toHaveLength(3);

    await t.write(new Uint8Array([0x95]));
    expect(fake.taken.map((w) => w.bytes)).toContainEqual([0x95]);
    expect(fake.taken).toHaveLength(4);
  });

  it('without the option, sends each write whole (Verisense and every other caller)', async () => {
    const { t, taken } = await connected({});

    await t.write(setInfomemPage());

    expect(taken.map((w) => w.bytes.length)).toEqual([132]);
  });

  it('refuses a cap that is not a whole number above 0', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(
        () =>
          new WebBluetoothTransport({
            serviceUUID: SERVICE,
            writeCharUUID: CA102,
            notifyCharUUID: CA102,
            maxWriteBytes: bad,
          }),
      ).toThrow(RangeError);
    }
  });
});

describe('Shimmer3R BLE writes (DEV-1645)', () => {
  it('caps a write below the 64 bytes IF820 v1.4.16.16 never answers', () => {
    expect(SHIMMER3R_DEFAULTS.BLE_MAX_WRITE_BYTES).toBeLessThan(64);
    expect(SHIMMER3R_DEFAULTS.BLE_MAX_WRITE_BYTES).toBeGreaterThanOrEqual(1);
  });

  it("the client's own Web Bluetooth transport sends a 132-byte command in pieces under 64 bytes", async () => {
    const fake = makeChar();
    installFakeBluetooth(fake.char);
    const client = new Shimmer3RClient({ debug: false });
    const t = (
      client as unknown as { _makeWebTransport(): WebBluetoothTransport }
    )._makeWebTransport();
    await t.connect();

    const cmd = setInfomemPage();
    await t.write(cmd);

    expect(fake.taken.length).toBeGreaterThan(1);
    expect(Math.max(...fake.taken.map((w) => w.bytes.length))).toBe(
      SHIMMER3R_DEFAULTS.BLE_MAX_WRITE_BYTES,
    );
    expect(fake.taken.flatMap((w) => w.bytes)).toEqual(Array.from(cmd));
  });
});
