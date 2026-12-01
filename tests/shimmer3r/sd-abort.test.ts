/**
 * DEV-1630: an SD read window keeps the link until the device has finished
 * with it, as shimmer-host-core's download does since DEV-1605
 * (shimmer-host-core#152).
 *
 * The firmware ACKs SD_FILE_READ and SD_TRANSFER_ABORT on its command path and
 * sends a window's frames from its transfer task, so an ACK can come after the
 * window's closing frame. An abort's usually does: on a Shimmer3R on v1.01.029
 * the closing frame came first in 34 of 40 aborts, because a device that has
 * already sent the whole window only ACKs the abort after it. A window that
 * ended before that ACK left it for the next command, which took it as its
 * own, since the client counts ACKs rather than queueing them.
 *
 * The scenarios are host-core's (tests/sd_transfer.rs): a 4096-byte file read
 * in 512-byte blocks, stopped after its third block and aborted at byte 1536;
 * the abort's ACK first or last; no ACK at all; an abort that crosses the end
 * of the file; a bad frame while aborting; and a read whose ACK comes after
 * its window.
 */
import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import {
  SD_TRANSFER_OPCODES as OP,
  SD_XFER,
  SD_ABORT_WAIT_MS,
  sdCrc16,
} from '../../src/devices/shimmer3r/sdTransfer/protocol.js';

const ACK = 0xff;
const INSTREAM = 0x8a;
const PATH = 'data/Trial_1/Shim-000/000';
const BLOCK = 512;
const FILE = Uint8Array.from({ length: 4096 }, (_, i) => i & 0xff);

function u16le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff];
}
function u32le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
}

/** `[0x8A][0xC5][session][seq u16][len u16][payload][CRC-16]` */
function dataFrame(session: number, seq: number): Uint8Array {
  const payload = FILE.slice(seq * BLOCK, (seq + 1) * BLOCK);
  const head = [INSTREAM, OP.FILE_DATA_RESPONSE, session, ...u16le(seq), ...u16le(payload.length)];
  const frame = new Uint8Array(head.length + payload.length + 2);
  frame.set(head, 0);
  frame.set(payload, head.length);
  frame.set(u16le(sdCrc16(frame, head.length + payload.length)), head.length + payload.length);
  return frame;
}

/** `[0x8A][0xC6][session][status][next offset u32][CRC-16]` */
function statusFrame(session: number, status: number, next: number): Uint8Array {
  const frame = new Uint8Array(10);
  frame.set([INSTREAM, OP.FILE_STATUS_RESPONSE, session, status, ...u32le(next)], 0);
  frame.set(u16le(sdCrc16(frame, 8)), 8);
  return frame;
}

const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait until `cond` holds: the window's version checks take a few round trips. */
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await tick(5);
  }
}

/** A promise's outcome, readable while it is still pending. */
function track<T>(p: Promise<T>): { done: boolean; value?: T; error?: unknown } {
  const s: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (v) => {
      s.done = true;
      s.value = v;
    },
    (e) => {
      s.done = true;
      s.error = e;
    },
  );
  return s;
}

function expectingAck(client: Shimmer3RClient): number {
  return (client as unknown as { _expectingAck: number })._expectingAck;
}

interface DeviceOptions {
  /** Blocks the device sends before it stops, leaving the window open. Default 3. */
  blocksBeforeStop?: number;
  /** Send the whole window, then hold the read's ACK for the test to send. */
  readAckLast?: boolean;
}

/**
 * A Shimmer3R on LogAndStream v1.01.011 that answers SD_FILE_READ with its
 * ACK and the first blocks of the window, and SD_TRANSFER_ABORT with nothing:
 * each test sends what the device sends then, in the order it is testing.
 */
async function device(opts: DeviceOptions = {}) {
  const t = new LoopbackTransport();
  const sd: number[] = [];
  let session = 0;
  const later = (bytes: Uint8Array | number[]): void => {
    setTimeout(() => t.notify(bytes), 0);
  };
  t.setOnWrite((bytes) => {
    const cmd = new Uint8Array(bytes);
    switch (cmd[0]) {
      case 0x2e: // GET_FW_VERSION: LogAndStream v1.01.011
        later([ACK, 0x2f, 3, 0, 1, 0, 1, 11]);
        return;
      case 0x3f: // GET_DEVICE_VERSION: Shimmer3R
        later([ACK, 0x25, 10]);
        return;
      case OP.FILE_READ_COMMAND: {
        sd.push(cmd[0]);
        session = (session + 1) & 0xff;
        if (opts.readAckLast) {
          for (let seq = 0; seq < FILE.length / BLOCK; seq++) later(dataFrame(session, seq));
          later(statusFrame(session, SD_XFER.EOF, FILE.length));
          return;
        }
        later([ACK]);
        for (let seq = 0; seq < (opts.blocksBeforeStop ?? 3); seq++) later(dataFrame(session, seq));
        return;
      }
      case OP.TRANSFER_ABORT_COMMAND:
        sd.push(cmd[0]);
        return;
      default:
        later([ACK]);
    }
  });
  const client = new Shimmer3RClient({ debug: false });
  await client.connect(t);
  return { t, client, sd, session: () => session };
}

/** A window of the whole file, its blocks' offsets recorded. */
function readWindow(client: Shimmer3RClient, signal?: AbortSignal) {
  const blocks: number[] = [];
  const result = track(
    client.sdReadFileWindow(PATH, 0, FILE.length, {
      blockPayloadLen: BLOCK,
      signal,
      onBlock: (payload, at) => {
        expect(Array.from(payload)).toEqual(Array.from(FILE.slice(at, at + payload.length)));
        blocks.push(at);
      },
    }),
  );
  return { blocks, result };
}

/**
 * The command after the window waits for an ACK of its own: none of the
 * window's is left over for it. (An abort with no window in flight: the device
 * answers it only when the test sends the ACK.)
 */
async function nextCommandWaitsForItsOwnAck(
  t: LoopbackTransport,
  client: Shimmer3RClient,
  sd: number[],
): Promise<void> {
  expect(expectingAck(client)).toBe(0);
  const before = sd.length;
  const next = track(client.sdAbortTransfer());
  await tick();
  expect(sd.length).toBe(before + 1);
  expect(next.done).toBe(false);
  t.notify([ACK]);
  await tick();
  expect(next.done).toBe(true);
  expect(next.error).toBeUndefined();
}

function isAbortError(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

describe('an SD read window keeps the link until the device has finished with it (DEV-1630)', () => {
  for (const order of ['ACK first', 'ACK last'] as const) {
    it(`an abort ends on its ACK and the window's closing frame, ${order}`, async () => {
      const { t, client, sd, session } = await device();
      const ac = new AbortController();
      const { blocks, result } = readWindow(client, ac.signal);
      await until(() => blocks.length === 3);
      await tick();
      expect(blocks).toEqual([0, 512, 1024]);

      ac.abort();
      await tick();
      expect(sd).toEqual([OP.FILE_READ_COMMAND, OP.TRANSFER_ABORT_COMMAND]);

      // A second abort sends nothing, and ends with the window
      const again = track(client.sdAbortTransfer());
      await tick();
      expect(sd).toEqual([OP.FILE_READ_COMMAND, OP.TRANSFER_ABORT_COMMAND]);

      const closing = statusFrame(session(), SD_XFER.HOST_ABORT, 1536);
      const reply = order === 'ACK first' ? [[ACK], closing] : [closing, [ACK]];
      t.notify(reply[0]);
      await tick();
      expect(result.done).toBe(false);
      expect(again.done).toBe(false);

      t.notify(reply[1]);
      await tick();
      expect(result.done).toBe(true);
      expect(isAbortError(result.error)).toBe(true);
      expect(again.done).toBe(true);
      expect(blocks).toEqual([0, 512, 1024]);

      await nextCommandWaitsForItsOwnAck(t, client, sd);
    });
  }

  it('an abort through sdAbortTransfer resolves with HOST_ABORT at the bytes held', async () => {
    const { t, client, sd, session } = await device();
    const { blocks, result } = readWindow(client);
    await until(() => blocks.length === 3);
    const aborted = track(client.sdAbortTransfer());
    await tick();
    expect(sd).toEqual([OP.FILE_READ_COMMAND, OP.TRANSFER_ABORT_COMMAND]);
    t.notify(statusFrame(session(), SD_XFER.HOST_ABORT, 1536));
    await tick();
    expect(result.done).toBe(false);
    expect(aborted.done).toBe(false);
    t.notify([ACK]);
    await tick();
    expect(result.value).toEqual({
      status: SD_XFER.HOST_ABORT,
      nextOffset: 1536,
      bytesReceived: 1536,
    });
    expect(aborted.done).toBe(true);
    await nextCommandWaitsForItsOwnAck(t, client, sd);
  });

  it(`an abort the device never ACKs ends ${SD_ABORT_WAIT_MS} ms after it`, async () => {
    const { t, client, sd, session } = await device();
    const ac = new AbortController();
    const { blocks, result } = readWindow(client, ac.signal);
    await until(() => blocks.length === 3);
    const abortedAt = Date.now();
    ac.abort();
    await tick();
    t.notify(statusFrame(session(), SD_XFER.HOST_ABORT, 1536));
    await tick(SD_ABORT_WAIT_MS - 300);
    expect(result.done).toBe(false);
    await tick(500);
    expect(result.done).toBe(true);
    expect(isAbortError(result.error)).toBe(true);
    expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(SD_ABORT_WAIT_MS);
    await tick(50); // the abort's own ACK wait gives up at the same time
    await nextCommandWaitsForItsOwnAck(t, client, sd);
  }, 10_000);

  it('an abort that crosses the end of the file still takes its ACK, and keeps the blocks', async () => {
    const { t, client, sd, session } = await device();
    const { blocks, result } = readWindow(client);
    await until(() => blocks.length === 3);
    const aborted = track(client.sdAbortTransfer());
    await tick();
    // The device had sent the rest of the file and its EOF before the abort
    // reached it; then, idle, it only ACKs it
    for (let seq = 3; seq < 8; seq++) t.notify(dataFrame(session(), seq));
    t.notify(statusFrame(session(), SD_XFER.EOF, 4096));
    await tick();
    expect(result.done).toBe(false);
    t.notify([ACK]);
    await tick();
    expect(result.value).toEqual({ status: SD_XFER.EOF, nextOffset: 4096, bytesReceived: 4096 });
    expect(blocks).toEqual([0, 512, 1024, 1536, 2048, 2560, 3072, 3584]);
    expect(aborted.done).toBe(true);
    await nextCommandWaitsForItsOwnAck(t, client, sd);
  });

  it('a bad frame while aborting is no error, and nothing after it is delivered', async () => {
    for (const how of ['signal', 'call'] as const) {
      const { t, client, sd, session } = await device();
      const ac = new AbortController();
      const { blocks, result } = readWindow(client, how === 'signal' ? ac.signal : undefined);
      await until(() => blocks.length === 3);
      if (how === 'signal') ac.abort();
      else void client.sdAbortTransfer();
      await tick();
      const bad = dataFrame(session(), 3);
      bad[9] ^= 0x01;
      t.notify(bad);
      t.notify(dataFrame(session(), 4));
      t.notify(statusFrame(session(), SD_XFER.HOST_ABORT, 1536));
      await tick();
      expect(result.done, how).toBe(false);
      t.notify([ACK]);
      await tick();
      expect(sd, how).toEqual([OP.FILE_READ_COMMAND, OP.TRANSFER_ABORT_COMMAND]);
      expect(blocks, how).toEqual([0, 512, 1024]);
      if (how === 'signal') {
        expect(result.done, how).toBe(true);
        expect(String(result.error), how).toMatch(/AbortError|aborted/);
        expect(isAbortError(result.error)).toBe(true);
      } else {
        expect(result.value).toEqual({
          status: SD_XFER.HOST_ABORT,
          nextOffset: 1536,
          bytesReceived: 1536,
        });
      }
      await nextCommandWaitsForItsOwnAck(t, client, sd);
    }
  });

  it('a window whose read ACK comes after its closing frame waits for that ACK', async () => {
    const { t, client, sd } = await device({ readAckLast: true });
    const { blocks, result } = readWindow(client);
    await until(() => blocks.length === 8);
    await tick();
    expect(result.done).toBe(false);
    t.notify([ACK]);
    await tick();
    expect(result.value).toEqual({ status: SD_XFER.EOF, nextOffset: 4096, bytesReceived: 4096 });
    await nextCommandWaitsForItsOwnAck(t, client, sd);
  });

  it('an abort once the window has closed sends nothing, and waits for the ACK still owed', async () => {
    const { t, client, sd } = await device({ readAckLast: true });
    const { blocks, result } = readWindow(client);
    await until(() => blocks.length === 8);
    await tick();
    const aborted = track(client.sdAbortTransfer());
    await tick();
    expect(sd).toEqual([OP.FILE_READ_COMMAND]);
    expect(result.done).toBe(false);
    t.notify([ACK]);
    await tick();
    // Every block was delivered and the device had finished: the window's own status
    expect(result.value).toEqual({ status: SD_XFER.EOF, nextOffset: 4096, bytesReceived: 4096 });
    expect(aborted.done).toBe(true);
    await nextCommandWaitsForItsOwnAck(t, client, sd);
  });

  it('a window aborted before it starts sends nothing', async () => {
    const { client, sd } = await device();
    const ac = new AbortController();
    ac.abort();
    const { result } = readWindow(client, ac.signal);
    await until(() => result.done);
    expect(isAbortError(result.error)).toBe(true);
    expect(sd).toEqual([]);
  });
});
