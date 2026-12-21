import { describe, it, expect } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { NEED_MORE, RESYNC } from '../../src/core/framing.js';
import {
  shimmer3rControlMessageLength,
  inquiryNumChannelsOffset,
  SHIMMER3R_INQ_CHANNELS_OFFSET,
} from '../../src/devices/shimmer3r/streamFraming.js';
import {
  SD_TRANSFER_OPCODES as OP,
  SD_INSTREAM_BYTE,
  sdCrc16,
} from '../../src/devices/shimmer3r/sdTransfer/protocol.js';

// Shimmer3R over an UNFRAMED transport: Web Serial, whether the port is USB CDC
// or the virtual COM port Windows/macOS expose for a Shimmer paired over classic
// Bluetooth (RFCOMM/SPP). BLE hands the client one message per notification;
// a byte stream does not, so the client re-frames. These tests pin the framer
// and then the control-plane flows that depend on it.

const ACK = OPCODES.ACK_COMMAND_PROCESSED; // 0xff
const NACK = OPCODES.NACK_COMMAND_PROCESSED; // 0xfe
const FWVER = OPCODES.FW_VERSION_RESPONSE; // 0x2f

/** LogAndStream v1.01.011 — the SD-transfer feature gate. */
const FW_RSP = [FWVER, 3, 0, 1, 0, 1, 11];
const FW_PARSED = { fwId: 3, major: 1, minor: 1, patch: 11 };

function u16le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff];
}
function u32le(v: number): number[] {
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
}

/** [0x8A][0xC6][sessionId][status][nextOffset u32][crc16] — 10 bytes. */
function makeStatusFrame(sessionId: number, status: number, nextOffset: number): Uint8Array {
  const frame = new Uint8Array(10);
  frame.set(
    [SD_INSTREAM_BYTE, OP.FILE_STATUS_RESPONSE, sessionId, status, ...u32le(nextOffset)],
    0,
  );
  frame.set(u16le(sdCrc16(frame, 8)), 8);
  return frame;
}

// ---------------------------------------------------------------------------
// The framer
// ---------------------------------------------------------------------------

describe('shimmer3rControlMessageLength', () => {
  const len = (bytes: number[]): number => shimmer3rControlMessageLength(new Uint8Array(bytes));

  it('sizes the ExG register reply from its count byte', () => {
    /* [0x62][count][regs…]. Missing from this framer, and the gap only bit on
       a link with a CRC: with one on, every chunk goes through here (a CRC
       needs a message boundary), and an opcode the framer cannot size resyncs
       a byte at a time — so the ExG install failed its CRC check against a
       mis-sized chunk and timed out. `Shimmer3Client`'s framer had it all
       along. */
    expect(len([0x62, 10, ...Array(10).fill(0)])).toBe(12);
    expect(len([0x62, 10, 0, 0])).toBe(NEED_MORE);
    expect(len([0x62])).toBe(NEED_MORE);
    // One bank is 10 registers, so a bigger count is a stray byte.
    expect(len([0x62, 11, ...Array(11).fill(0)])).toBe(RESYNC);
  });

  it('treats ACK and NACK as one-byte messages', () => {
    expect(len([ACK])).toBe(1);
    expect(len([NACK])).toBe(1);
  });

  it('reports NEED_MORE for an empty buffer and for a truncated response', () => {
    expect(len([])).toBe(NEED_MORE);
    expect(len([FWVER, 3, 0])).toBe(NEED_MORE);
  });

  it('spans a complete fixed-width response and ignores trailing bytes', () => {
    expect(len(FW_RSP)).toBe(7);
    expect(len([...FW_RSP, ACK, ACK])).toBe(7);
  });

  it('sizes the data-rate test packet at the firmware DATA_RATE_TEST_PACKET_SIZE', () => {
    // log-and-stream-common: `#define DATA_RATE_TEST_PACKET_SIZE 5U` — header
    // byte + uint32 counter.
    expect(len([OPCODES.DATA_RATE_TEST_RESPONSE, 1, 2, 3, 4])).toBe(5);
  });

  it('resyncs on an opcode it cannot frame', () => {
    expect(len([0x77, 1, 2, 3])).toBe(RESYNC);
  });

  it('does not frame DATA_PACKET — stream length comes from the schema', () => {
    expect(len([OPCODES.DATA_PACKET, 1, 2, 3])).toBe(RESYNC);
  });

  describe('INQUIRY_RESPONSE (Shimmer3R 7-byte config word)', () => {
    // [0x02][adc u16][cfg0..cfg6][numCh][bufSize][channels…] — numCh at [10].
    const inq = (numCh: number, channels: number[]): number[] => [
      OPCODES.INQUIRY_RESPONSE,
      0x80,
      0x02,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      numCh,
      1,
      ...channels,
    ];

    it('spans 12 + numChannels', () => {
      expect(len(inq(3, [0x0a, 0x0b, 0x0c]))).toBe(SHIMMER3R_INQ_CHANNELS_OFFSET + 3);
      expect(SHIMMER3R_INQ_CHANNELS_OFFSET).toBe(12);
    });

    it('needs the numChannels byte before it can size the message', () => {
      expect(len(inq(3, []).slice(0, 10))).toBe(NEED_MORE);
    });

    it('needs the channel bytes too', () => {
      expect(len(inq(3, [0x0a]))).toBe(NEED_MORE);
    });

    it('resyncs rather than swallow control traffic on an implausible channel count', () => {
      // A stray 0x02 stream byte whose "numChannels" is garbage would otherwise
      // eat up to 255 bytes of real traffic, ACKs included.
      expect(len(inq(200, []))).toBe(RESYNC);
    });
  });

  describe('INQUIRY_RESPONSE (Shimmer3 4-byte config word, DEV-1514)', () => {
    // [0x02][adc u16][cfg0..cfg3][numCh][bufSize][channels…] — numCh at [7].
    // Shimmer3 A615's reply, captured over Classic Bluetooth: 21 channels, 30
    // bytes.
    const A615 = [
      0x02, 0x80, 0x02, 0x00, 0x06, 0x0d, 0x08, 0x15, 0x01, 0x00, 0x01, 0x02, 0x03, 0x0a, 0x0b,
      0x0c, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
    ];
    const s3 = (bytes: number[]): number =>
      shimmer3rControlMessageLength(new Uint8Array(bytes), { generation: 'shimmer3' });

    it('reads the channel count at offset 7', () => {
      expect(inquiryNumChannelsOffset('shimmer3')).toBe(7);
      expect(inquiryNumChannelsOffset('shimmer3r')).toBe(10);
    });

    it('spans 9 + numChannels, and ignores what follows', () => {
      expect(s3(A615)).toBe(30);
      expect(s3([...A615, ACK, ACK])).toBe(30);
    });

    it('was cut at 13 bytes when read as a Shimmer3R reply', () => {
      // Offset 10 is the channel ID 0x01, so 12 + 1. The default stays the
      // Shimmer3R layout; the client passes the generation it has read.
      expect(len(A615)).toBe(13);
    });

    it('needs the channel count, then the channels, before it can size the message', () => {
      expect(s3(A615.slice(0, 7))).toBe(NEED_MORE);
      expect(s3(A615.slice(0, 29))).toBe(NEED_MORE);
    });

    it('resyncs on an implausible channel count', () => {
      const bad = [...A615];
      bad[7] = 200;
      expect(s3(bad)).toBe(RESYNC);
    });
  });

  it('sizes a variable-length daughter-card memory response from its length byte', () => {
    const body = new Array(8).fill(0xab);
    expect(len([OPCODES.DAUGHTER_CARD_MEM_RESPONSE, 8, ...body])).toBe(10);
    expect(len([OPCODES.DAUGHTER_CARD_MEM_RESPONSE, 8, 0xab])).toBe(NEED_MORE);
    // The firmware caps a read at 128 bytes, so anything larger is garbage.
    expect(len([OPCODES.DAUGHTER_CARD_MEM_RESPONSE, 200])).toBe(RESYNC);
  });

  it('delegates SD frames and one-shot responses to sdMessageSpan', () => {
    const status = Array.from(makeStatusFrame(1, 0, 0));
    expect(len(status)).toBe(10);
    expect(len(status.slice(0, 6))).toBe(NEED_MORE);
    // one-shot: [0xCB][status]
    expect(len([OP.DELETE_RESPONSE, 0])).toBe(2);
  });

  it('sizes the one-byte range responses', () => {
    // Both were absent from the length table, so a serial drain resynced
    // straight past them and every GET_*_RANGE over a byte stream timed out.
    expect(len([OPCODES.WR_ACCEL_RANGE_RESPONSE, 3])).toBe(2);
    expect(len([OPCODES.WR_ACCEL_RANGE_RESPONSE])).toBe(NEED_MORE);
    expect(len([OPCODES.GYRO_RANGE_RESPONSE, 5])).toBe(2);
    expect(len([OPCODES.GYRO_RANGE_RESPONSE])).toBe(NEED_MORE);
  });

  it('sizes the six per-sensor calibration replies at their 21-byte block', () => {
    /* [opcode][21-byte block]: `ShimBt_replySingleSensorCalibCmd` copies
       SC_DATA_LEN_STD_IMU_CALIB bytes behind the opcode. None of the six was
       here, so over a byte stream, or BLE with a link CRC, every
       readCalibration group resynced through its reply and timed out. */
    for (const opcode of [
      OPCODES.LN_ACCEL_CALIBRATION_RESPONSE,
      OPCODES.GYRO_CALIBRATION_RESPONSE,
      OPCODES.MAG_CALIBRATION_RESPONSE,
      OPCODES.WR_ACCEL_CALIBRATION_RESPONSE,
      OPCODES.ALT_ACCEL_CALIBRATION_RESPONSE,
      OPCODES.ALT_MAG_CALIBRATION_RESPONSE,
    ]) {
      expect(len([opcode, ...Array(21).fill(0x64)])).toBe(22);
      expect(len([opcode, ...Array(20).fill(0x64)])).toBe(NEED_MORE);
    }
  });

  describe('instream responses ([0x8A] prefix)', () => {
    const INSTREAM = OPCODES.INSTREAM_CMD_RESPONSE; // 0x8A
    const STATUS = OPCODES.STATUS_RESPONSE; // 0x71
    const VBATT = OPCODES.VBATT_RESPONSE; // 0x94

    it('needs the sub-opcode before it can size anything', () => {
      expect(len([INSTREAM])).toBe(NEED_MORE);
    });

    it('sizes a status response at 2 + statusPayloadBytes', () => {
      // A Shimmer3R from LogAndStream v1.00.024 sends two status bytes, a
      // Shimmer3 and earlier Shimmer3R firmware one (STATUS_BYTE_COUNT).
      expect(len([INSTREAM, STATUS, 0x21, 0x01])).toBe(4);
      expect(shimmer3rControlMessageLength(new Uint8Array([INSTREAM, STATUS, 0x21, 0x01]))).toBe(4);
      expect(
        shimmer3rControlMessageLength(new Uint8Array([INSTREAM, STATUS, 0x21, 0x01]), {
          statusPayloadBytes: 1,
        }),
      ).toBe(3);
    });

    it('waits for the second status byte only when one is expected', () => {
      const short = new Uint8Array([INSTREAM, STATUS, 0x21]);
      // Default (two bytes): the usbPluggedIn byte is still outstanding.
      expect(shimmer3rControlMessageLength(short)).toBe(NEED_MORE);
      // Told the status has one byte, the same bytes are a whole message.
      // Getting this wrong is not a stall but a theft: the framer would
      // swallow whatever followed the status — usually an ACK.
      expect(shimmer3rControlMessageLength(short, { statusPayloadBytes: 1 })).toBe(3);
    });

    describe("while the width is 'unknown'", () => {
      const unknown = (bytes: number[]): number =>
        shimmer3rControlMessageLength(new Uint8Array(bytes), { statusPayloadBytes: 'unknown' });

      it('waits for the byte after status0, which decides', () => {
        expect(unknown([INSTREAM, STATUS, 0x21])).toBe(NEED_MORE);
      });

      it('takes 0x00 or 0x01 after status0 as the usbPluggedIn byte', () => {
        // Bit 0 is usbPluggedIn and bits 1-7 are zero, so the second byte is
        // only ever one of these two.
        expect(unknown([INSTREAM, STATUS, 0x21, 0x00])).toBe(4);
        expect(unknown([INSTREAM, STATUS, 0x21, 0x01])).toBe(4);
        expect(unknown([INSTREAM, STATUS, 0x21, 0x01, ACK])).toBe(4);
      });

      it('takes any other byte as the next message, leaving it whole', () => {
        // A one-byte status followed by an ACK: sizing it at two bytes stole
        // that ACK and failed the command it belonged to.
        expect(unknown([INSTREAM, STATUS, 0x21, ACK])).toBe(3);
        expect(unknown([INSTREAM, STATUS, 0x21, INSTREAM, STATUS, 0x20])).toBe(3);
        expect(unknown([INSTREAM, STATUS, 0x21, OPCODES.DEVICE_VERSION_RESPONSE, 10])).toBe(3);
      });

      it('leaves every other message as it was', () => {
        expect(unknown([INSTREAM, VBATT, 0x9a, 0x03, 0xc0])).toBe(5);
        expect(unknown([ACK, INSTREAM, STATUS, 0x21])).toBe(1);
      });
    });

    it('sizes a battery response at the 3-byte BattStatusRaw', () => {
      expect(len([INSTREAM, VBATT, 0x9a, 0x03, 0xc0])).toBe(5);
      expect(len([INSTREAM, VBATT, 0x9a, 0x03])).toBe(NEED_MORE);
      // Trailing bytes belong to the next message, not this one.
      expect(len([INSTREAM, VBATT, 0x9a, 0x03, 0xc0, ACK])).toBe(5);
    });

    it('still hands every other sub-opcode to sdMessageSpan', () => {
      expect(len(Array.from(makeStatusFrame(2, 0, 4096)))).toBe(10);
      // An instream sub-opcode belonging to nothing: sdMessageSpan resyncs.
      expect(len([INSTREAM, 0x55, 1, 2, 3])).toBe(RESYNC);
    });
  });

  describe('RSP_CALIB_DUMP (0x99)', () => {
    const CALIB = OPCODES.RSP_CALIB_DUMP_COMMAND; // 0x99
    // [0x99][dataLen][offsetLo][offsetHi][data…] — the length byte counts the
    // data only, so the message is 4 bytes longer than it claims.
    const dump = (dataLen: number, offset = 0): number[] => [
      CALIB,
      dataLen,
      offset & 0xff,
      (offset >> 8) & 0xff,
      ...new Array(dataLen).fill(0x5a),
    ];

    it('needs the length byte before it can size the message', () => {
      expect(len([CALIB])).toBe(NEED_MORE);
    });

    it('spans 4 + the length byte', () => {
      expect(len(dump(8, 256))).toBe(12);
      expect(len(dump(0))).toBe(4);
    });

    it('needs the data bytes too', () => {
      expect(len(dump(8).slice(0, 11))).toBe(NEED_MORE);
    });

    it('accepts the firmware maximum of 128 data bytes', () => {
      expect(len(dump(128))).toBe(132);
    });

    it('resyncs past a length the firmware could never have sent', () => {
      expect(len([CALIB, 129])).toBe(RESYNC);
      expect(len([CALIB, 255])).toBe(RESYNC);
    });
  });
});

// ---------------------------------------------------------------------------
// The client over a byte stream
// ---------------------------------------------------------------------------

/** A transport that reports itself as an unframed byte stream. */
function newStream(): LoopbackTransport {
  return new LoopbackTransport({
    capabilities: { framed: false },
    deviceName: 'Shimmer3R-SPP',
  });
}

async function connectedStream(
  reply: (bytes: Uint8Array, tr: LoopbackTransport) => void,
): Promise<{ t: LoopbackTransport; client: Shimmer3RClient }> {
  const t = newStream();
  t.setOnWrite((bytes, tr) =>
    reply(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), tr),
  );
  const client = new Shimmer3RClient({ logStartNack: false, debug: false, transport: t });
  await client.connect();
  return { t, client };
}

/** Deliver bytes one per macrotask — the worst-case serial dribble. */
function dribble(tr: LoopbackTransport, bytes: number[]): void {
  bytes.forEach((b, i) => setTimeout(() => tr.notify([b]), i));
}

describe('Shimmer3RClient control plane over a byte stream', () => {
  it('reads a response dribbled one byte at a time', async () => {
    const { client } = await connectedStream((bytes, tr) => {
      if (bytes[0] === OPCODES.GET_FW_VERSION_COMMAND) dribble(tr, [ACK, ...FW_RSP]);
    });
    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
  });

  it('reads a response coalesced with its ACK in one read', async () => {
    const { client } = await connectedStream((bytes, tr) => {
      if (bytes[0] === OPCODES.GET_FW_VERSION_COMMAND)
        setTimeout(() => tr.notify([ACK, ...FW_RSP]), 0);
    });
    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
  });

  it('reads a response that arrives in its own read, after the ACK', async () => {
    const { client } = await connectedStream((bytes, tr) => {
      if (bytes[0] === OPCODES.GET_FW_VERSION_COMMAND) {
        setTimeout(() => tr.notify([ACK]), 0);
        setTimeout(() => tr.notify(FW_RSP), 1);
      }
    });
    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
  });

  it('keeps a third message that shares the read with an ACK and a response', async () => {
    // [ACK][FW_VERSION_RESPONSE][SD status frame] in one read. The framed path
    // would hand the whole tail over as the ACK remainder and lose the SD frame;
    // re-framing coalesces only the ACK with the message directly after it.
    const sd = makeStatusFrame(1, 0, 0);
    const { client, t } = await connectedStream((bytes, tr) => {
      if (bytes[0] === OPCODES.GET_FW_VERSION_COMMAND)
        setTimeout(() => tr.notify([ACK, ...FW_RSP, ...sd]), 0);
    });

    const seen: Uint8Array[] = [];
    // The re-framing boundary has no public surface, so tap the client's
    // internal message fan-out directly — that set IS the boundary under test.
    const internals = client as unknown as { _temps: Set<(c: Uint8Array) => void> };
    const spy = (c: Uint8Array): void => void seen.push(c);
    internals._temps.add(spy);

    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
    internals._temps.delete(spy);
    expect(t.connected).toBe(true);

    // The ACK+response arrived as one message; the SD frame survived as its own.
    const sdSeen = seen.find((c) => c[0] === SD_INSTREAM_BYTE);
    expect(sdSeen).toBeTruthy();
    expect(Array.from(sdSeen as Uint8Array)).toEqual(Array.from(sd));
  });

  it('resynchronises past unframeable bytes instead of jamming', async () => {
    const { client } = await connectedStream((bytes, tr) => {
      if (bytes[0] === OPCODES.GET_FW_VERSION_COMMAND) {
        // 0x77 is not a response this client frames — it must be stepped over
        // one byte at a time rather than swallowing what follows.
        setTimeout(() => tr.notify([0x77, 0x77, ACK, ...FW_RSP]), 0);
      }
    });
    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
  });

  it('counts every data-rate test byte when packets straddle reads', async () => {
    const PKT = [OPCODES.DATA_RATE_TEST_RESPONSE, 0, 0, 0, 0];
    const PACKETS = 40;
    const { client } = await connectedStream((bytes, tr) => {
      if (bytes[0] !== OPCODES.SET_DATA_RATE_TEST) return;
      setTimeout(() => tr.notify([ACK]), 0);
      if (bytes[1] !== 1) return;
      // 200 bytes of test packets delivered in 3-byte reads: every read but the
      // first splits a packet.
      const stream: number[] = [];
      for (let i = 0; i < PACKETS; i++) stream.push(...PKT);
      for (let i = 0; i < stream.length; i += 3) {
        const slice = stream.slice(i, i + 3);
        setTimeout(() => tr.notify(slice), 1);
      }
    });

    const res = await client.runDataRateTest(60);
    expect(res.bytesReceived).toBe(PACKETS * PKT.length);
    expect(res.kBps).toBeGreaterThan(0);
  });

  // The throughput A/B between BLE and Classic Bluetooth is the whole point of
  // reaching the sensor over a COM port, so it matters that re-framing does not
  // bias the number. On a clean stream it does not: both transports report the
  // same count. Where they differ is interleaved noise - the framed path counts
  // raw bytes, the drain counts framable ones and resyncs past the rest - so the
  // figures are comparable to within one byte per stray, which is the honest
  // caveat on the comparison.
  it('reports the same byte count as a framed transport on a clean stream', async () => {
    const PKT = [OPCODES.DATA_RATE_TEST_RESPONSE, 0, 0, 0, 0];
    const PACKETS = 20;

    const measure = async (framed: boolean, stray: boolean): Promise<number> => {
      const t = new LoopbackTransport(framed ? {} : { capabilities: { framed: false } });
      t.setOnWrite((bytes, tr) => {
        const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (b[0] !== OPCODES.SET_DATA_RATE_TEST) return;
        setTimeout(() => tr.notify([ACK]), 0);
        if (b[1] !== 1) return;
        const stream: number[] = [];
        for (let i = 0; i < PACKETS; i++) {
          stream.push(...PKT);
          if (stray && i === 10) stream.push(0x77); // an interleaved unframeable byte
        }
        for (let i = 0; i < stream.length; i += 7) {
          const slice = stream.slice(i, i + 7);
          setTimeout(() => tr.notify(slice), 1);
        }
      });
      const c = new Shimmer3RClient({ logStartNack: false, debug: false, transport: t });
      await c.connect();
      return (await c.runDataRateTest(80)).bytesReceived;
    };

    // Clean stream: identical, so the A/B is trustworthy.
    expect(await measure(false, false)).toBe(PACKETS * PKT.length);
    expect(await measure(true, false)).toBe(PACKETS * PKT.length);

    // With one stray byte the framed path counts it and the drain resyncs past
    // it — a one-byte difference, pinned so the divergence stays known.
    expect(await measure(true, true)).toBe(PACKETS * PKT.length + 1);
    expect(await measure(false, true)).toBe(PACKETS * PKT.length);
  });

  it('leaves the BLE path untouched: a framed transport still gets raw chunks', async () => {
    // Same scripted reply, framed transport: the client must take the original
    // code path, where one notification is one message.
    const t = new LoopbackTransport({ deviceName: 'Shimmer3R-BLE' });
    t.setOnWrite((bytes, tr) => {
      const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (b[0] === OPCODES.GET_FW_VERSION_COMMAND) setTimeout(() => tr.notify([ACK, ...FW_RSP]), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false, transport: t });
    await client.connect();
    await expect(client.readFwVersion()).resolves.toEqual(FW_PARSED);
  });
});

describe('connect status text follows the transport', () => {
  /*
   * These messages used to be emitted unconditionally, so an RFCOMM session
   * announced "GATT connected", "RX/TX obtained" and "Notifications started" —
   * none of which exist on a serial link. While debugging a Shimmer3R missing
   * from Android's Classic-Bluetooth picker that log read as proof the button had
   * fallen back to BLE, and it had not. A log that misreports the mechanism is
   * worse than a terser one, so the wording is pinned.
   */
  const bleOnly = ['GATT connected', 'RX/TX obtained', 'Notifications started'];

  async function statusesFor(kind: 'ble' | 'rfcomm' | 'serial', framed: boolean) {
    const t = new LoopbackTransport({ capabilities: { framed } });
    // LoopbackTransport hardcodes kind 'loopback'; stand in for the real ones.
    Object.defineProperty(t, 'kind', { value: kind, configurable: true });
    const c = new Shimmer3RClient({ logStartNack: false, debug: false });
    const seen: string[] = [];
    c.onStatus = (m) => seen.push(m);
    await c.connect(t);
    return seen;
  }

  it('keeps the BLE vocabulary on a BLE transport', async () => {
    const seen = await statusesFor('ble', true);
    for (const m of bleOnly) expect(seen).toContain(m);
    expect(seen).toContain('Requesting Bluetooth device…');
  });

  it('never claims GATT or notifications on an RFCOMM transport', async () => {
    const seen = await statusesFor('rfcomm', false);
    for (const m of bleOnly) expect(seen).not.toContain(m);
    expect(seen.join('\n')).not.toMatch(/GATT|notification/i);
    expect(seen).toContain('Opening rfcomm link…');
    expect(seen).toContain('Connected over rfcomm (byte stream, re-framing)');
  });

  it('names the framing, since that is the real behavioural difference', async () => {
    const framed = await statusesFor('serial', true);
    expect(framed).toContain('Connected over serial (framed)');
  });

  /*
   * The same rule applied to the one line that names the DEVICE rather than the
   * link. `Selected: Shimmer3R` used to be printed for a Web Serial port, where
   * the platform supplies no name at all, because the string came from the
   * label that doubles as `ObjectCluster.deviceId` and so needs a non-null
   * fallback. Read in a line beginning "Selected:", a generation name looks like
   * the name from the chooser — which is exactly the question being asked when a
   * connect has failed in the field.
   *
   * `statusesFor` is the right fixture for it: it builds the transport with no
   * `deviceName`, which is the Web Serial case, and it stands `kind` in for the
   * real ones. Asserting the exact string matters here — a loose match cannot
   * tell "an unnamed serial port" from a wrong kind's noun, and calling a GATT
   * peripheral a port is the same defect as claiming GATT on an RFCOMM link.
   */
  it('says the serial port is unnamed rather than naming it Shimmer3R', async () => {
    const seen = await statusesFor('serial', true);
    expect(seen).toContain('Selected: an unnamed serial port');
    expect(seen.join('\n')).not.toContain('Selected: Shimmer3R');
  });

  it('calls an RFCOMM link a port, in its own vocabulary', async () => {
    const seen = await statusesFor('rfcomm', false);
    expect(seen).toContain('Selected: an unnamed RFCOMM port');
  });

  it('does not call a nameless BLE peripheral a port', async () => {
    const seen = await statusesFor('ble', true);
    // A GATT peripheral is not a port, and 'GATT connected' follows two lines later.
    expect(seen).toContain('Selected: an unnamed Bluetooth device');
    expect(seen.join('\n')).not.toMatch(/unnamed ble port/);
  });
});
