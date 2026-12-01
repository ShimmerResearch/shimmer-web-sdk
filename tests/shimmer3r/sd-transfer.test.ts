import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { appendCrc } from '../../src/devices/shimmer3r/crcMode.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import {
  SD_TRANSFER_OPCODES as OP,
  SD_STATUS,
  SD_XFER,
  SD_ATTR_DIR,
  SdTransferError,
  sdCrc16,
  encodeSdPath,
  fatDateTimeToDate,
  buildReadCmd,
  parseListDirRsp,
  tryExtractSdMessage,
} from '../../src/devices/shimmer3r/sdTransfer/protocol.js';
import {
  downloadSdTree,
  enumerateSdTree,
  formatSdImportStamp,
  consensysBackupSegments,
  consensysMacFolderName,
  CONSENSYS_UNKNOWN_DEVICE,
} from '../../src/devices/shimmer3r/sdTransfer/Shimmer3RSdTransfer.js';

const ACK = 0xff;
const INSTREAM = 0x8a;

// ---------------------------------------------------------------------------
// Wire-format helpers (mirror the firmware frame layout)
// ---------------------------------------------------------------------------

function u16le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff];
}
function u32le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
}

function makeDataFrame(sessionId: number, seq: number, payload: Uint8Array): Uint8Array {
  const head = [
    INSTREAM,
    OP.FILE_DATA_RESPONSE,
    sessionId,
    ...u16le(seq),
    ...u16le(payload.length),
  ];
  const frame = new Uint8Array(head.length + payload.length + 2);
  frame.set(head, 0);
  frame.set(payload, head.length);
  const crc = sdCrc16(frame, head.length + payload.length);
  frame.set(u16le(crc), head.length + payload.length);
  return frame;
}

function makeStatusFrame(sessionId: number, status: number, nextOffset: number): Uint8Array {
  const body = [INSTREAM, OP.FILE_STATUS_RESPONSE, sessionId, status, ...u32le(nextOffset)];
  const frame = new Uint8Array(10);
  frame.set(body, 0);
  frame.set(u16le(sdCrc16(frame, 8)), 8);
  return frame;
}

interface ListEntrySpec {
  name: string;
  isDir: boolean;
  size: number;
  fdate?: number;
  ftime?: number;
}

function makeListRsp(
  status: number,
  startIdx: number,
  entries: ListEntrySpec[],
  hasMore: boolean,
): Uint8Array {
  const body: number[] = [];
  for (const e of entries) {
    body.push(
      e.isDir ? SD_ATTR_DIR : 0,
      ...u32le(e.size),
      ...u16le(e.fdate ?? 0),
      ...u16le(e.ftime ?? 0),
    );
    body.push(e.name.length, ...Array.from(encodeSdPath(e.name)));
  }
  return new Uint8Array([
    OP.LIST_DIR_RESPONSE,
    status,
    ...u16le(startIdx),
    ...u16le(body.length),
    entries.length,
    hasMore ? 1 : 0,
    ...body,
  ]);
}

/** Deliver each chunk in its own macrotask, mirroring real notifications. */
function scheduleChunks(t: LoopbackTransport, chunks: Array<number[] | Uint8Array>): void {
  for (const c of chunks) setTimeout(() => t.notify(c), 0);
}

/** Split a byte sequence into fixed-size notification chunks. */
function fragment(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// CRC — known-answer vectors from the firmware's CRC self-test
// (log-and-stream-common/CRC/shimmer_crc.c testCrcDriver: CRC bytes are
// appended low-first, so [..,0xAA,0x48] == 0x48AA)
// ---------------------------------------------------------------------------

describe('sdCrc16 (Shimmer CRC, init 0xB0CA)', () => {
  it('matches the firmware self-test vectors', () => {
    expect(sdCrc16(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(0x48aa);
    expect(sdCrc16(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).toBe(0x2a5d);
    expect(sdCrc16(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))).toBe(0x8b17);
    expect(sdCrc16(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))).toBe(0x794e);
  });
});

// ---------------------------------------------------------------------------
// Codecs
// ---------------------------------------------------------------------------

describe('sdTransfer codecs', () => {
  it('encodeSdPath enforces 1..96 ASCII bytes', () => {
    expect(() => encodeSdPath('')).toThrow(SdTransferError);
    expect(encodeSdPath('a'.repeat(96)).length).toBe(96);
    expect(() => encodeSdPath('a'.repeat(97))).toThrow(SdTransferError);
    expect(() => encodeSdPath('data/tríal')).toThrow(SdTransferError);
  });

  it('buildReadCmd lays out offset/window/block/path little-endian', () => {
    const cmd = buildReadCmd('data/t/000', 0x01020304, 0x00020000, 512);
    expect(cmd[0]).toBe(OP.FILE_READ_COMMAND);
    expect(Array.from(cmd.slice(1, 5))).toEqual([0x04, 0x03, 0x02, 0x01]);
    expect(Array.from(cmd.slice(5, 9))).toEqual([0x00, 0x00, 0x02, 0x00]);
    expect(Array.from(cmd.slice(9, 11))).toEqual([0x00, 0x02]);
    expect(cmd[11]).toBe(10);
    expect(cmd.length).toBe(12 + 10);
  });

  it('list response round-trips through parseListDirRsp', () => {
    const rsp = makeListRsp(
      SD_STATUS.OK,
      2,
      [
        { name: 'Trial_123', isDir: true, size: 0 },
        {
          name: '000',
          isDir: false,
          size: 4096,
          fdate: (46 << 9) | (8 << 5) | 18,
          ftime: (13 << 11) | (37 << 5),
        },
      ],
      true,
    );
    const page = parseListDirRsp(rsp);
    expect(page.status).toBe(SD_STATUS.OK);
    expect(page.startIdx).toBe(2);
    expect(page.hasMore).toBe(true);
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]).toMatchObject({ name: 'Trial_123', isDir: true });
    expect(page.entries[1]).toMatchObject({ name: '000', isDir: false, size: 4096 });
    expect(page.entries[1].mtime?.getTime()).toBe(Date.UTC(2026, 7, 18, 13, 37, 0));
  });

  it('fatDateTimeToDate returns null for unset timestamps', () => {
    expect(fatDateTimeToDate(0, 0)).toBeNull();
    expect(fatDateTimeToDate((44 << 9) | (1 << 5) | 1, 0)?.getUTCFullYear()).toBe(2024);
  });

  // DEV-1630. The firmware stamps a file from its RTC, whose calendar it works
  // out from the Unix ticks the host set, with no time zone (log-and-stream-
  // common ShimSd_setFileTimestamp, ShimRtc_ticks2Rtc): the fields are UTC,
  // whatever zone the host is in. The vector is shimmer-host-core's
  // (a_fat_date_is_read_as_utc).
  it('fatDateTimeToDate reads the FAT fields as UTC, as the firmware writes them', () => {
    // 2026-10-02 08:00:30: year 46 from 1980, month 10, day 2; 8 h 0 min 15 two-second units
    const fdate = (46 << 9) | (10 << 5) | 2;
    const ftime = (8 << 11) | 15;
    // In a zone far from UTC, so reading the fields as local time cannot pass
    const tz = process.env.TZ;
    process.env.TZ = 'Pacific/Auckland';
    try {
      expect(new Date(Date.UTC(2026, 9, 2)).getTimezoneOffset()).not.toBe(0);
      expect(fatDateTimeToDate(fdate, ftime)?.getTime()).toBe(1_790_928_030_000);
      expect(fatDateTimeToDate(fdate, ftime)?.toISOString()).toBe('2026-10-02T08:00:30.000Z');
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
    expect(fatDateTimeToDate((46 << 9) | (13 << 5) | 2, 0)).toBeNull(); // month 13
  });
});

// ---------------------------------------------------------------------------
// Incremental extractor
// ---------------------------------------------------------------------------

describe('tryExtractSdMessage', () => {
  it('extracts a data frame and reports needs-more on partial input', () => {
    const frame = makeDataFrame(3, 7, new Uint8Array([9, 8, 7, 6]));
    for (let n = 1; n < frame.length; n++) {
      expect(tryExtractSdMessage(frame.slice(0, n)).consumed).toBe(0);
    }
    const r = tryExtractSdMessage(frame);
    expect(r.consumed).toBe(frame.length);
    expect(r.msg).toMatchObject({ kind: 'data', sessionId: 3, seq: 7 });
    expect(Array.from((r.msg as { payload: Uint8Array }).payload)).toEqual([9, 8, 7, 6]);
  });

  it('resynchronises on a corrupted frame and flags the CRC error', () => {
    const frame = makeDataFrame(1, 0, new Uint8Array([1, 2, 3]));
    frame[frame.length - 1] ^= 0xff;
    const r = tryExtractSdMessage(frame);
    expect(r.consumed).toBe(1);
    expect(r.crcError).toBe(true);
  });

  it('skips foreign instream responses one byte at a time', () => {
    // Unsolicited instream status response: [0x8A][0x71][2 status bytes]
    const foreign = new Uint8Array([INSTREAM, 0x71, 0x20, 0x00]);
    const r = tryExtractSdMessage(foreign);
    expect(r.consumed).toBe(1);
    expect(r.msg).toBeUndefined();
  });

  it('extracts status frames', () => {
    const r = tryExtractSdMessage(makeStatusFrame(5, SD_XFER.EOF, 12345));
    expect(r.msg).toMatchObject({
      kind: 'status',
      sessionId: 5,
      status: SD_XFER.EOF,
      nextOffset: 12345,
    });
  });
});

// ---------------------------------------------------------------------------
// In-memory firmware simulator over LoopbackTransport
// ---------------------------------------------------------------------------

type VNode = { kind: 'dir'; children: Map<string, VNode> } | { kind: 'file'; data: Uint8Array };

class VirtualCard {
  root: VNode = { kind: 'dir', children: new Map() };

  addFile(path: string, data: Uint8Array): void {
    const segs = path.split('/');
    const name = segs.pop() as string;
    let dir = this.root;
    for (const s of segs) {
      if (dir.kind !== 'dir') throw new Error('not a dir');
      if (!dir.children.has(s)) dir.children.set(s, { kind: 'dir', children: new Map() });
      dir = dir.children.get(s) as VNode;
    }
    if (dir.kind !== 'dir') throw new Error('not a dir');
    dir.children.set(name, { kind: 'file', data });
  }

  lookup(path: string): VNode | null {
    let node = this.root;
    for (const s of path.split('/')) {
      if (node.kind !== 'dir') return null;
      const next = node.children.get(s);
      if (!next) return null;
      node = next;
    }
    return node;
  }

  delete(path: string): number {
    if (!path.startsWith('data/')) return SD_STATUS.BAD_ARGS;
    const segs = path.split('/');
    const name = segs.pop() as string;
    const parent = this.lookup(segs.join('/'));
    if (!parent || parent.kind !== 'dir' || !parent.children.has(name)) return 4; // FR_NO_FILE
    const node = parent.children.get(name) as VNode;
    if (node.kind === 'dir' && node.children.size > 0) return 7; // FR_DENIED
    parent.children.delete(name);
    return SD_STATUS.OK;
  }
}

interface SimOptions {
  /** Notification chunk size — small values exercise reassembly. */
  chunkSize?: number;
  /** Firmware patch version reported by the sim (default 11 = the gate). */
  fwPatch?: number;
  /**
   * The hardware version GET_DEVICE_VERSION reports: 10, a Shimmer3R, by
   * default. Anything else plays a sensor whose firmware has no SD commands
   * compiled in, as a Shimmer3 (3) has at every release: it answers the
   * version reads, and neither ACKs nor answers an SD command.
   */
  hardwareVersion?: number;
  /** Leave GET_DEVICE_VERSION unanswered, as a reply lost on the link would. */
  silentDeviceVersion?: boolean;
  maxEntriesPerPage?: number;
  /** Corrupt the CRC of the given (sessionId-agnostic) block seq once. */
  corruptSeqOnce?: number;
  /** Drop the given block seq once (sequence-gap test). */
  dropSeqOnce?: number;
  /**
   * Report the transport as unframed (`capabilities.framed = false`), i.e. a
   * byte stream — Web Serial over USB or over the COM port a Classic-Bluetooth
   * pairing creates. Combine with a small `chunkSize` to split messages.
   */
  framed?: boolean;
  /**
   * Ask for a link CRC of this width once connected, and answer accordingly.
   *
   * The demo page connects with 2 bytes, so this is the shape a user is
   * actually on. It changes more than the trailer: the client re-frames every
   * inbound chunk when a CRC is on, even over BLE, because verifying one means
   * knowing where a message ends.
   */
  crcBytes?: 1 | 2;
}

/** The SD-transfer command opcodes, which only a Shimmer3R's firmware serves. */
const SD_COMMANDS: ReadonlySet<number> = new Set([
  OP.LIST_DIR_COMMAND,
  OP.FILE_STAT_COMMAND,
  OP.FILE_READ_COMMAND,
  OP.TRANSFER_ABORT_COMMAND,
  OP.FREE_SPACE_COMMAND,
  OP.DELETE_COMMAND,
]);

/** Scripted Shimmer3R firmware: answers SD-transfer commands from a VirtualCard. */
function attachFwSim(t: LoopbackTransport, card: VirtualCard, opts: SimOptions = {}) {
  const state = {
    session: 0,
    reads: [] as { path: string; offset: number; windowLen: number }[],
    /** The opcode of every SD command written, answered or not. */
    sdCommands: [] as number[],
  };
  const hardwareVersion = opts.hardwareVersion ?? 10;
  let corruptArmed = opts.corruptSeqOnce !== undefined;
  let dropArmed = opts.dropSeqOnce !== undefined;
  /* The link CRC in force, as SET_CRC_COMMAND left it. Zero until a host asks,
     which is the state at the start of every link: the firmware clears it at
     startup and on every disconnect. */
  let crcMode: 0 | 1 | 2 = 0;

  /* A control reply: composed by `ShimBt_sendRspOrAck`, which is one of the
     three places the firmware honours `btCrcMode`. */
  const send = (bytes: Uint8Array | number[]): void => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const msg = crcMode ? appendCrc(u8, crcMode) : u8;
    scheduleChunks(t, opts.chunkSize ? fragment(msg, opts.chunkSize) : [msg]);
  };

  /* An SD-transfer frame: written straight to the TX buffer by
     `shimmer_sd_file_transfer.c`, so it carries its own CRC-16 per frame and
     never the link CRC, whatever the host asked for. */
  const sendRaw = (u8: Uint8Array): void => {
    scheduleChunks(t, opts.chunkSize ? fragment(u8, opts.chunkSize) : [u8]);
  };

  t.setOnWrite((bytes) => {
    const cmd = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const pathFrom = (lenIdx: number): string =>
      String.fromCharCode(...cmd.slice(lenIdx + 1, lenIdx + 1 + cmd[lenIdx]));

    if (SD_COMMANDS.has(cmd[0])) {
      state.sdCommands.push(cmd[0]);
      /* Not compiled in: the Shimmer3's parser skips the opcode unanswered and
         would read the arguments behind it as commands of its own. */
      if (hardwareVersion !== 10) return;
    }

    switch (cmd[0]) {
      case OPCODES.SET_CRC_COMMAND: {
        /* The firmware sets its mode while processing the arguments and
           composes the ACK afterwards from the NEW mode
           (`shimmer_bt_uart.c:944` then `:2422`), so this ACK already carries
           a trailer the host is not yet expecting. */
        crcMode = (cmd[1] === 1 || cmd[1] === 2 ? cmd[1] : 0) as 0 | 1 | 2;
        send([ACK]);
        return;
      }
      case 0x2e: {
        // GET_FW_VERSION → LogAndStream (3), v1.01.<fwPatch> — default 11, the
        // corruption-free gate (v1.01.009/.010 transfer but corrupt)
        send([ACK, 0x2f, 3, 0, 1, 0, 1, opts.fwPatch ?? 11]);
        return;
      }
      case 0x3f: {
        // GET_DEVICE_VERSION → Shimmer3R (10) unless told otherwise.
        // setCrcMode reads it first and refuses a CRC without it, and
        // supportsSdTransfer reads it to learn the generation.
        if (opts.silentDeviceVersion) return;
        send([ACK, 0x25, hardwareVersion]);
        return;
      }
      case OP.LIST_DIR_COMMAND: {
        const startIdx = cmd[1] | (cmd[2] << 8);
        const maxEntries = Math.min(cmd[3], opts.maxEntriesPerPage ?? 16);
        const node = card.lookup(pathFrom(4));
        if (!node || node.kind !== 'dir') {
          send(new Uint8Array([ACK, ...makeListRsp(5, startIdx, [], false)])); // FR_NO_PATH
          return;
        }
        const all = Array.from(node.children.entries()).map(([name, n]) => ({
          name,
          isDir: n.kind === 'dir',
          size: n.kind === 'file' ? n.data.length : 0,
        }));
        const slice = all.slice(startIdx, startIdx + maxEntries);
        const hasMore = startIdx + slice.length < all.length;
        send(new Uint8Array([ACK, ...makeListRsp(SD_STATUS.OK, startIdx, slice, hasMore)]));
        return;
      }
      case OP.FILE_STAT_COMMAND: {
        const node = card.lookup(pathFrom(1));
        const size = node?.kind === 'file' ? node.data.length : 0;
        const status = node ? SD_STATUS.OK : 4; // FR_NO_FILE
        send([
          ACK,
          OP.FILE_STAT_RESPONSE,
          status,
          ...u32le(size),
          0,
          0,
          0,
          0,
          node?.kind === 'dir' ? SD_ATTR_DIR : 0,
        ]);
        return;
      }
      case OP.FREE_SPACE_COMMAND: {
        send([ACK, OP.FREE_SPACE_RESPONSE, SD_STATUS.OK, ...u32le(1024), ...u32le(2048)]);
        return;
      }
      case OP.DELETE_COMMAND: {
        send([ACK, OP.DELETE_RESPONSE, card.delete(pathFrom(1))]);
        return;
      }
      case OP.FILE_READ_COMMAND: {
        const offset = cmd[1] | (cmd[2] << 8) | (cmd[3] << 16) | (cmd[4] << 24);
        const windowLen = cmd[5] | (cmd[6] << 8) | (cmd[7] << 16) | (cmd[8] << 24);
        const blockLen = cmd[9] | (cmd[10] << 8);
        const path = pathFrom(11);
        state.session = (state.session + 1) & 0xff;
        state.reads.push({ path, offset, windowLen });
        const sid = state.session;
        const node = card.lookup(path);
        if (!node || node.kind !== 'file') {
          send(new Uint8Array([ACK]));
          sendRaw(makeStatusFrame(sid, SD_XFER.NOT_FOUND, offset));
          return;
        }
        /* The ACK is a control reply and carries the link CRC; every frame
           after it is written straight to the TX buffer and does not. */
        const chunks: Uint8Array[] = [
          crcMode ? appendCrc(new Uint8Array([ACK]), crcMode) : new Uint8Array([ACK]),
        ];
        const end = Math.min(offset + windowLen, node.data.length);
        let pos = offset;
        let seq = 0;
        while (pos < end) {
          const len = Math.min(blockLen, end - pos);
          let frame = makeDataFrame(sid, seq, node.data.slice(pos, pos + len));
          if (corruptArmed && seq === opts.corruptSeqOnce) {
            frame = frame.slice();
            frame[frame.length - 1] ^= 0xff;
            corruptArmed = false;
          }
          if (dropArmed && seq === opts.dropSeqOnce) {
            dropArmed = false;
          } else {
            chunks.push(frame);
          }
          pos += len;
          seq++;
        }
        const eof = end >= node.data.length && offset + windowLen > node.data.length;
        chunks.push(makeStatusFrame(sid, eof ? SD_XFER.EOF : SD_XFER.WINDOW_COMPLETE, pos));
        for (const c of chunks) {
          if (opts.chunkSize) scheduleChunks(t, fragment(c, opts.chunkSize));
          else scheduleChunks(t, [c]);
        }
        return;
      }
      case OP.TRANSFER_ABORT_COMMAND: {
        send([ACK]);
        return;
      }
      default:
        send([ACK]);
    }
  });

  return state;
}

async function makeClient(card: VirtualCard, opts: SimOptions = {}) {
  const t = new LoopbackTransport(opts.framed === false ? { capabilities: { framed: false } } : {});
  const sim = attachFwSim(t, card, opts);
  const client = new Shimmer3RClient({ debug: false });
  await client.connect(t);
  if (opts.crcBytes) await client.setCrcMode(opts.crcBytes);
  return { client, sim, t };
}

function asciiBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = i & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// In-memory File System Access mocks
// ---------------------------------------------------------------------------

class MemFile {
  data = new Uint8Array(0);

  async getFile(): Promise<File> {
    return { size: this.data.length } as unknown as File;
  }

  async createWritable(opts: { keepExistingData?: boolean } = {}) {
    if (!opts.keepExistingData) this.data = new Uint8Array(0);
    let pos = 0;
    const writeAt = (u8: Uint8Array, at: number): void => {
      if (at + u8.length > this.data.length) {
        const grown = new Uint8Array(at + u8.length);
        grown.set(this.data);
        this.data = grown;
      }
      this.data.set(u8, at);
      pos = at + u8.length;
    };
    return {
      seek: async (offset: number) => {
        pos = offset;
      },
      write: async (
        chunk: ArrayBuffer | { type: 'write'; position: number; data: ArrayBuffer },
      ) => {
        if (chunk instanceof ArrayBuffer) writeAt(new Uint8Array(chunk), pos);
        else writeAt(new Uint8Array(chunk.data), chunk.position);
      },
      close: async () => {},
    };
  }
}

class MemDir {
  dirs = new Map<string, MemDir>();
  files = new Map<string, MemFile>();

  async getDirectoryHandle(name: string, opts: { create?: boolean } = {}): Promise<MemDir> {
    if (!this.dirs.has(name)) {
      if (!opts.create) throw new DOMException('not found', 'NotFoundError');
      this.dirs.set(name, new MemDir());
    }
    return this.dirs.get(name) as MemDir;
  }

  async getFileHandle(name: string, opts: { create?: boolean } = {}): Promise<MemFile> {
    if (!this.files.has(name)) {
      if (!opts.create) throw new DOMException('not found', 'NotFoundError');
      this.files.set(name, new MemFile());
    }
    return this.files.get(name) as MemFile;
  }

  atPath(path: string): MemDir | undefined {
    return path.split('/').reduce<MemDir | undefined>((d, s) => d?.dirs.get(s), this);
  }
}

// ---------------------------------------------------------------------------
// Client-level tests
// ---------------------------------------------------------------------------

function makeCard(): VirtualCard {
  const card = new VirtualCard();
  card.addFile('data/Trial_1/Shim-000/000', asciiBytes(1200));
  card.addFile('data/Trial_1/Shim-000/001', asciiBytes(300));
  card.addFile('data/Trial_1/Shim-001/000', asciiBytes(64));
  return card;
}

describe('Shimmer3RClient SD commands over LoopbackTransport', () => {
  it('supportsSdTransfer gates on FW version', async () => {
    const { client } = await makeClient(makeCard());
    await expect(client.supportsSdTransfer()).resolves.toBe(true);
  });

  // v1.01.009 and v1.01.010 SERVE the transfer commands but corrupt every
  // 512-byte block in transit (misaligned sector DMA, CRC computed after the
  // fact), so the gate must refuse them — and the sd* entry points must
  // enforce it rather than trust callers to ask first.
  it.each([9, 10])('gates OUT corrupting firmware v1.01.0%02d', async (fwPatch) => {
    const { client, sim } = await makeClient(makeCard(), { fwPatch });
    await expect(client.supportsSdTransfer()).resolves.toBe(false);
    await expect(client.sdListDir('data')).rejects.toThrow(/v1\.01\.011/);
    await expect(client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1024)).rejects.toThrow(
      /v1\.01\.011 or later, and this sensor runs v1\.01\.0\d\d: v1\.01\.009 and v1\.01\.010 serve it but corrupt/,
    );
    expect(sim.sdCommands).toEqual([]);
  });

  it('gates OUT a Shimmer3R from before the commands, and says it does not serve them', async () => {
    const { client } = await makeClient(makeCard(), { fwPatch: 8 });
    await expect(client.supportsSdTransfer()).resolves.toBe(false);
    await expect(client.sdGetFreeSpace()).rejects.toThrow(
      'SD file transfer requires LogAndStream_Shimmer3R v1.01.011 or later, and this sensor runs v1.01.008, which does not serve it',
    );
  });

  // DEV-1517. A Shimmer3 numbers its LogAndStream releases on a line of its
  // own, and none of them serves the SD commands: the Shimmer3 build stubs the
  // transfer module and compiles the opcodes only for SHIMMER3R. So no version
  // passes, including those past the Shimmer3R's threshold, and no SD command
  // may reach one: its parser would read the arguments as commands. The client
  // learns the generation itself — nothing here calls readDeviceVersion first.
  it.each([9, 11, 30])(
    'gates OUT a Shimmer3 at every version: LogAndStream_Shimmer3 v1.01.0%02d',
    async (fwPatch) => {
      const { client, sim } = await makeClient(makeCard(), { hardwareVersion: 3, fwPatch });
      await expect(client.supportsSdTransfer()).resolves.toBe(false);
      expect(client.generation).toBe('shimmer3');
      await expect(client.sdListDir('data')).rejects.toThrow(
        'A Shimmer3 cannot transfer SD files over Bluetooth: no LogAndStream_Shimmer3 release serves the file-transfer commands',
      );
      await expect(client.sdGetFreeSpace()).rejects.toMatchObject({
        name: 'SdTransferError',
        status: SD_STATUS.UNSUPPORTED_FW,
      });
      await expect(client.sdStatFile('data/Trial_1/Shim-000/000')).rejects.toThrow(/Shimmer3/);
      await expect(client.sdDeletePath('data/Trial_1/Shim-000/000')).rejects.toThrow(/Shimmer3/);
      await expect(client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1024)).rejects.toThrow(
        /Shimmer3/,
      );
      expect(sim.sdCommands).toEqual([]);
    },
  );

  it('gates OUT hardware it does not recognise, whatever its firmware version', async () => {
    const { client, sim } = await makeClient(makeCard(), { hardwareVersion: 4, fwPatch: 11 });
    await expect(client.supportsSdTransfer()).resolves.toBe(false);
    await expect(client.sdListDir('data')).rejects.toThrow(
      'SD file transfer is served only by Shimmer3R firmware, and this sensor reports hardware version 4',
    );
    expect(sim.sdCommands).toEqual([]);
  });

  it('gates OUT a sensor whose hardware version cannot be read, and tries again next time', async () => {
    const card = makeCard();
    const { client, t } = await makeClient(card, { silentDeviceVersion: true });
    await expect(client.supportsSdTransfer()).resolves.toBe(false);
    // The failed read is not cached: once the sensor answers, the gate opens
    attachFwSim(t, card);
    await expect(client.supportsSdTransfer()).resolves.toBe(true);
  });

  it('sdListDir reassembles responses fragmented into 20-byte notifications', async () => {
    const { client } = await makeClient(makeCard(), { chunkSize: 20 });
    const entries = await client.sdListDir('data/Trial_1');
    expect(entries.map((e) => e.name).sort()).toEqual(['Shim-000', 'Shim-001']);
    expect(entries.every((e) => e.isDir)).toBe(true);
  });

  it('sdListDir follows multi-page listings', async () => {
    const { client } = await makeClient(makeCard(), { maxEntriesPerPage: 1 });
    const entries = await client.sdListDir('data/Trial_1/Shim-000');
    expect(entries.map((e) => e.name).sort()).toEqual(['000', '001']);
  });

  it('sdStatFile surfaces in-band error statuses as SdTransferError', async () => {
    const { client } = await makeClient(makeCard());
    await expect(client.sdStatFile('data/nope')).rejects.toThrow(SdTransferError);
  });

  it('sdGetFreeSpace parses the free/total pair', async () => {
    const { client } = await makeClient(makeCard());
    await expect(client.sdGetFreeSpace()).resolves.toEqual({ freeKB: 1024, totalKB: 2048 });
  });

  it('sdReadFileWindow streams ordered verified blocks and resolves on the status frame', async () => {
    const { client } = await makeClient(makeCard(), { chunkSize: 33 });
    const got: number[] = [];
    const res = await client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
      blockPayloadLen: 256,
      onBlock: (p, absOffset) => {
        expect(absOffset).toBe(got.length);
        got.push(...Array.from(p));
      },
    });
    expect(res.status).toBe(SD_XFER.WINDOW_COMPLETE);
    expect(res.nextOffset).toBe(1200);
    expect(res.bytesReceived).toBe(1200);
    expect(new Uint8Array(got)).toEqual(asciiBytes(1200));
  });

  it('sdReadFileWindow works with a link CRC on, which is what the demo connects with', async () => {
    /* A CRC changes more than the trailer: `_reframing` turns on, so every
       inbound chunk goes through the framer even over BLE. The SD frames are
       CRC-exempt and carry their own CRC-16, so nothing about them should
       change — and this is the shape a user is on, the demo page connecting
       with 2 bytes by default. */
    const { client } = await makeClient(makeCard(), { crcBytes: 2 });
    const got: number[] = [];
    const res = await client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
      blockPayloadLen: 256,
      onBlock: (p) => got.push(...Array.from(p)),
    });
    expect(res.status).toBe(SD_XFER.WINDOW_COMPLETE);
    expect(res.bytesReceived).toBe(1200);
    expect(new Uint8Array(got)).toEqual(asciiBytes(1200));
  });

  it('sdListDir works with a link CRC on', async () => {
    const { client } = await makeClient(makeCard(), { crcBytes: 2 });
    const entries = await client.sdListDir('data/Trial_1');
    expect(entries.map((e) => e.name).sort()).toEqual(['Shim-000', 'Shim-001']);
  });

  it('sdReadFileWindow rejects on a CRC-corrupted block', async () => {
    const { client } = await makeClient(makeCard(), { corruptSeqOnce: 1 });
    await expect(
      client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
        blockPayloadLen: 256,
        stallTimeoutMs: 500,
      }),
    ).rejects.toThrow(/CRC|stall|sequence/);
  });

  it('sdReadFileWindow rejects on a sequence gap', async () => {
    const { client } = await makeClient(makeCard(), { dropSeqOnce: 1 });
    await expect(
      client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, { blockPayloadLen: 256 }),
    ).rejects.toThrow(/sequence gap/);
  });

  it('refuses overlapping SD commands and read windows instead of racing shared state', async () => {
    const card = makeCard();
    const { client } = await makeClient(card);

    // A read window is in flight (frames arrive on timers), so a second
    // window and a one-shot command must both be refused, not silently
    // hijack the first window's frame/expectation slots.
    const inFlight = client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
      blockPayloadLen: 128,
    });

    await expect(
      client.sdReadFileWindow('data/Trial_1/Shim-000/001', 0, 300, { blockPayloadLen: 128 }),
    ).rejects.toThrow(SdTransferError);

    // The first window still completes correctly and in full
    const res = await inFlight;
    expect(res.bytesReceived).toBe(1200);

    // Two concurrent one-shot commands: the second is refused
    const listing = client.sdListDir('data/Trial_1');
    await expect(client.sdStatFile('data/Trial_1/Shim-000/000')).rejects.toThrow(SdTransferError);
    expect((await listing).length).toBe(2);
  });

  it('ignores stale frames from the previous session', async () => {
    const { client, t } = await makeClient(makeCard());
    // Prime the known-session tracker with a first window
    await client.sdReadFileWindow('data/Trial_1/Shim-001/000', 0, 64, { blockPayloadLen: 64 });
    // Inject a stale SUPERSEDED status frame for that same session right
    // before the next window's frames — it must be skipped, not adopted
    const staleSession = 1;
    setTimeout(() => t.notify(makeStatusFrame(staleSession, SD_XFER.SUPERSEDED, 0)), 0);
    const res = await client.sdReadFileWindow('data/Trial_1/Shim-001/000', 0, 64, {
      blockPayloadLen: 64,
    });
    expect(res.status).toBe(SD_XFER.WINDOW_COMPLETE);
    expect(res.bytesReceived).toBe(64);
  });
});

// ---------------------------------------------------------------------------
// Orchestrator tests
// ---------------------------------------------------------------------------

// The same firmware simulator, but over a transport that reports itself as an
// unframed byte stream and chops every reply into chunks far smaller than a
// message. This is a Shimmer reached over Web Serial — either USB or the virtual
// COM port a Classic-Bluetooth pairing creates — where a read can split a
// response down the middle or carry several messages at once.
//
// Which of these the re-framing drain is actually load-bearing for: the two
// FW-version cases, and only those. The SD lane accumulates and re-frames on its
// own (`_sdChunkHandler` + `tryExtractSdMessage`), so it was already
// fragmentation-proof — verified by disabling the drain, which fails exactly the
// FW-version pair. The SD cases stay as regression guards: the drain now sits in
// front of that lane and must not disturb it.
describe('Shimmer3RClient SD commands over an UNFRAMED transport', () => {
  const unframed = (extra: SimOptions = {}): SimOptions => ({
    framed: false,
    chunkSize: 3,
    ...extra,
  });

  it('reads the FW version when the ACK and its response are split across reads', async () => {
    const { client } = await makeClient(makeCard(), unframed({ chunkSize: 1 }));
    await expect(client.readFwVersion()).resolves.toEqual({
      fwId: 3,
      major: 1,
      minor: 1,
      patch: 11,
    });
  });

  it('supportsSdTransfer still gates on FW version', async () => {
    const { client } = await makeClient(makeCard(), unframed());
    await expect(client.supportsSdTransfer()).resolves.toBe(true);
  });

  // The shape DEV-1517 was found in: a Shimmer3 over the COM port its Classic
  // pairing creates. Past the Shimmer3R's threshold, so only the generation
  // can refuse it.
  it('supportsSdTransfer refuses a Shimmer3 on a byte stream, past the Shimmer3R threshold', async () => {
    const { client, sim } = await makeClient(
      makeCard(),
      unframed({ hardwareVersion: 3, fwPatch: 11 }),
    );
    await expect(client.supportsSdTransfer()).resolves.toBe(false);
    await expect(client.sdListDir('data')).rejects.toThrow(/A Shimmer3 cannot transfer SD files/);
    expect(sim.sdCommands).toEqual([]);
  });

  it('sdGetFreeSpace parses a one-shot response delivered 3 bytes at a time', async () => {
    const { client } = await makeClient(makeCard(), unframed());
    await expect(client.sdGetFreeSpace()).resolves.toEqual({ freeKB: 1024, totalKB: 2048 });
  });

  it('sdListDir reassembles a listing whose entries straddle every read', async () => {
    const { client } = await makeClient(makeCard(), unframed());
    const entries = await client.sdListDir('data/Trial_1');
    expect(entries.map((e) => e.name).sort()).toEqual(['Shim-000', 'Shim-001']);
  });

  it('sdStatFile still surfaces in-band error statuses', async () => {
    const { client } = await makeClient(makeCard(), unframed());
    await expect(client.sdStatFile('data/nope')).rejects.toThrow(SdTransferError);
  });

  it('sdReadFileWindow verifies every block with frames split across reads', async () => {
    const { client } = await makeClient(makeCard(), unframed({ chunkSize: 7 }));
    const got: number[] = [];
    const res = await client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
      blockPayloadLen: 256,
      onBlock: (p) => {
        got.push(...p);
      },
    });
    expect(res.status).toBe(SD_XFER.WINDOW_COMPLETE);
    expect(got.length).toBe(1200);
    expect(new Uint8Array(got)).toEqual(asciiBytes(1200));
  });

  it('downloads a whole tree byte-identically over the byte stream', async () => {
    const card = makeCard();
    const { client } = await makeClient(card, unframed({ chunkSize: 5 }));
    const root = new MemDir();
    const res = await downloadSdTree(client, root as unknown as FileSystemDirectoryHandle, {
      layout: 'card',
      blockPayloadLen: 256,
    });
    expect(res.filesDownloaded).toBe(3);
    const dir = root.atPath('data/Trial_1/Shim-000');
    expect(dir?.files.get('000')?.data).toEqual(asciiBytes(1200));
    expect(dir?.files.get('001')?.data).toEqual(asciiBytes(300));
  });

  // The re-framing drain spans a frame by its header length alone, so this
  // pins that a bad CRC is still rejected downstream rather than trusted.
  it('still rejects a CRC-corrupted block rather than trusting the span', async () => {
    const { client } = await makeClient(makeCard(), unframed({ chunkSize: 7, corruptSeqOnce: 1 }));
    await expect(
      client.sdReadFileWindow('data/Trial_1/Shim-000/000', 0, 1200, {
        blockPayloadLen: 256,
        stallTimeoutMs: 500,
      }),
    ).rejects.toThrow(/CRC|stall|sequence/);
  });
});

describe('downloadSdTree', () => {
  it('recreates the on-card tree and downloads byte-identical files', async () => {
    const card = makeCard();
    const { client } = await makeClient(card, { chunkSize: 40 });
    const dest = new MemDir();

    const tree = await enumerateSdTree(client, 'data');
    expect(tree.files.map((f) => f.path).sort()).toEqual([
      'data/Trial_1/Shim-000/000',
      'data/Trial_1/Shim-000/001',
      'data/Trial_1/Shim-001/000',
    ]);
    expect(tree.totalBytes).toBe(1200 + 300 + 64);

    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      windowLen: 512,
      blockPayloadLen: 128,
    });
    expect(summary.filesDownloaded).toBe(3);
    expect(summary.filesFailed).toEqual([]);
    expect(summary.bytesDownloaded).toBe(1200 + 300 + 64);

    const f000 = dest.atPath('data/Trial_1/Shim-000')?.files.get('000');
    expect(f000?.data).toEqual(asciiBytes(1200));
    const f001 = dest.atPath('data/Trial_1/Shim-000')?.files.get('001');
    expect(f001?.data).toEqual(asciiBytes(300));
  });

  it('resumes a partial file from its on-disk size', async () => {
    const card = makeCard();
    const { client, sim } = await makeClient(card);
    const dest = new MemDir();

    // Pre-seed the first 400 bytes of Shim-000/000
    const dir = await (
      await (
        await dest.getDirectoryHandle('data', { create: true })
      ).getDirectoryHandle('Trial_1', { create: true })
    ).getDirectoryHandle('Shim-000', { create: true });
    const pre = await dir.getFileHandle('000', { create: true });
    pre.data = asciiBytes(1200).slice(0, 400);

    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      windowLen: 4096,
    });
    expect(summary.filesDownloaded).toBe(3);
    const firstReadOfFile = sim.reads.find((r) => r.path === 'data/Trial_1/Shim-000/000');
    expect(firstReadOfFile?.offset).toBe(400);
    expect(dest.atPath('data/Trial_1/Shim-000')?.files.get('000')?.data).toEqual(asciiBytes(1200));
  });

  it('skips files that are already complete on disk', async () => {
    const card = makeCard();
    const { client, sim } = await makeClient(card);
    const dest = new MemDir();
    await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {});
    sim.reads.length = 0;
    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {});
    expect(summary.filesSkipped).toBe(3);
    expect(summary.filesDownloaded).toBe(0);
    expect(sim.reads).toEqual([]);
  });

  it('deleteAfterVerify removes files then emptied directories, deepest first', async () => {
    const card = makeCard();
    const { client } = await makeClient(card);
    const dest = new MemDir();
    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      deleteAfterVerify: true,
    });
    expect(summary.filesDownloaded).toBe(3);
    expect(summary.deletedFromCard).toContain('data/Trial_1/Shim-000/000');
    expect(summary.deletedFromCard).toContain('data/Trial_1/Shim-000');
    expect(summary.deletedFromCard).toContain('data/Trial_1');
    // Deepest-first: session dir deleted before its parent trial dir
    expect(summary.deletedFromCard.indexOf('data/Trial_1/Shim-000')).toBeLessThan(
      summary.deletedFromCard.indexOf('data/Trial_1'),
    );
    // Card now only holds the (undeletable) data root
    const dataNode = card.lookup('data');
    expect(dataNode?.kind === 'dir' && dataNode.children.size).toBe(0);
  });

  it('retries a window after an injected CRC error and still completes', async () => {
    const card = makeCard();
    const { client } = await makeClient(card, { corruptSeqOnce: 2 });
    const dest = new MemDir();
    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      windowLen: 4096,
      stallTimeoutMs: 300,
    });
    expect(summary.filesFailed).toEqual([]);
    expect(dest.atPath('data/Trial_1/Shim-000')?.files.get('000')?.data).toEqual(asciiBytes(1200));
  });
});

// ---------------------------------------------------------------------------
// Consensys Backup layout
// ---------------------------------------------------------------------------

describe('Consensys Backup layout', () => {
  it('formats the import stamp the way Consensys names its import folders', () => {
    // 2025-06-25 15:30:36 local — matches the observed
    // Shimmer_Workspace/Backup/2025-06-25_15.30.36 folder
    expect(formatSdImportStamp(new Date(2025, 5, 25, 15, 30, 36))).toBe('2025-06-25_15.30.36');
    expect(formatSdImportStamp(new Date(2025, 0, 2, 3, 4, 5))).toBe('2025-01-02_03.04.05');
  });

  it('nests the card tree under <stamp>/<mac-id>, in lowercase hex', () => {
    // The shape JC checked against Consensys on DEV-948:
    // Backup/2022-11-29_10.36.45/e8eb1b9767a0/data/RN4678_v1_23_.../RN4678_v1_00-000
    expect(
      consensysBackupSegments(
        ['data', 'RN4678_v1_23_1669669660', 'RN4678_v1_00-000'],
        '2022-11-29_10.36.45',
        'E8EB1B9767A0',
      ),
    ).toEqual([
      '2022-11-29_10.36.45',
      'e8eb1b9767a0',
      'data',
      'RN4678_v1_23_1669669660',
      'RN4678_v1_00-000',
    ]);
  });

  it('normalises whatever MAC format it is handed', () => {
    expect(consensysMacFolderName('E8EB1B9767A0')).toBe('e8eb1b9767a0');
    expect(consensysMacFolderName('e8:eb:1b:97:67:a0')).toBe('e8eb1b9767a0');
    expect(consensysMacFolderName('e8-eb-1b-97-67-a0')).toBe('e8eb1b9767a0');
    // Not six bytes of hex: null, so the caller falls back deliberately
    // rather than naming a folder after a truncated address.
    expect(consensysMacFolderName('e8eb1b9767')).toBeNull();
    expect(consensysMacFolderName('(unavailable)')).toBeNull();
    expect(consensysMacFolderName(null)).toBeNull();
    expect(consensysMacFolderName(undefined)).toBeNull();
  });

  it('falls back to the session folder name when no usable MAC is given', () => {
    expect(
      consensysBackupSegments(
        ['data', 'sync_1750856068', 'Shimmer_5AA4-002'],
        '2025-06-25_15.30.36',
      ),
    ).toEqual([
      '2025-06-25_15.30.36',
      'Shimmer_5AA4',
      'data',
      'sync_1750856068',
      'Shimmer_5AA4-002',
    ]);
  });

  it('falls back to a placeholder device folder when the session folder is not <Name>-<NNN>', () => {
    expect(consensysBackupSegments(['data', 'oddly_named'], 'S')).toEqual([
      'S',
      CONSENSYS_UNKNOWN_DEVICE,
      'data',
      'oddly_named',
    ]);
  });

  it('downloads into a Consensys-importable tree and reports the import stamp', async () => {
    const card = new VirtualCard();
    card.addFile('data/sync_1750856068/Shimmer_5AA4-002/000', asciiBytes(700));
    card.addFile('data/sync_1750856068/Shimmer_5AA4-002/001', asciiBytes(120));
    const { client } = await makeClient(card);
    const dest = new MemDir();

    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      layout: 'consensysBackup',
      importStamp: '2025-06-25_15.30.36',
      macId: 'E8EB1B9767A0',
      windowLen: 4096,
    });

    expect(summary.filesDownloaded).toBe(2);
    expect(summary.importStamp).toBe('2025-06-25_15.30.36');

    // Backup/<stamp>/<mac-id>/data/<trial>/<session>/<file>
    const sessionDir = dest.atPath(
      '2025-06-25_15.30.36/e8eb1b9767a0/data/sync_1750856068/Shimmer_5AA4-002',
    );
    expect(sessionDir).toBeDefined();
    expect(sessionDir?.files.get('000')?.data).toEqual(asciiBytes(700));
    expect(sessionDir?.files.get('001')?.data).toEqual(asciiBytes(120));

    // The raw card mirror must NOT be created at the destination root
    expect(dest.dirs.has('data')).toBe(false);
  });

  it('files every session under the reading device, MAC given', async () => {
    /* Two devices' sessions on one card land in ONE folder now, because the
       MAC names the device the card is being read out of. That is the whole
       point of the identifier: the same device renamed mid-trial keeps one
       folder. The card-was-moved case is the price, and it cannot arise over
       a Bluetooth download. */
    const card = new VirtualCard();
    card.addFile('data/sync_1750856068/Shimmer_5AA4-000/000', asciiBytes(64));
    card.addFile('data/sync_1750856068/Shimmer_BEEF-001/000', asciiBytes(64));
    const { client } = await makeClient(card);
    const dest = new MemDir();

    await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      layout: 'consensysBackup',
      importStamp: 'STAMP',
      macId: 'E8EB1B9767A0',
    });

    expect(Array.from(dest.atPath('STAMP')?.dirs.keys() ?? []).sort()).toEqual(['e8eb1b9767a0']);
    expect(
      dest.atPath('STAMP/e8eb1b9767a0/data/sync_1750856068/Shimmer_BEEF-001')?.files.get('000'),
    ).toBeDefined();
  });

  it('separates two devices by name when no MAC is given', async () => {
    const card = new VirtualCard();
    card.addFile('data/sync_1750856068/Shimmer_5AA4-000/000', asciiBytes(64));
    card.addFile('data/sync_1750856068/Shimmer_BEEF-001/000', asciiBytes(64));
    const { client } = await makeClient(card);
    const dest = new MemDir();

    await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {
      layout: 'consensysBackup',
      importStamp: 'STAMP',
    });

    expect(Array.from(dest.atPath('STAMP')?.dirs.keys() ?? []).sort()).toEqual([
      'Shimmer_5AA4',
      'Shimmer_BEEF',
    ]);
  });

  it('still mirrors the card layout by default', async () => {
    const { client } = await makeClient(makeCard());
    const dest = new MemDir();
    const summary = await downloadSdTree(client, dest as unknown as FileSystemDirectoryHandle, {});
    expect(summary.importStamp).toBeUndefined();
    expect(dest.dirs.has('data')).toBe(true);
  });
});
