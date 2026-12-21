/**
 * `Shimmer3RClient.runFactoryTest` over both transport shapes.
 *
 * The report is raw ASCII with no framing, so every case here is really the
 * same question asked from a different angle: do those bytes reach the caller
 * whole, and do they stay out of the control-plane framer while they do.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Shimmer3RClient } from '../../src/devices/shimmer3r/Shimmer3RClient.js';
import { OPCODES } from '../../src/devices/shimmer3r/constants.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { appendCrc } from '../../src/devices/shimmer3r/crcMode.js';
import { FactoryTestError } from '../../src/devices/factoryTest/capture.js';
import {
  SHIMMER3_FACTORY_TEST_TYPE,
  SHIMMER3_FACTORY_TEST_TYPES,
  shimmer3FactoryTestRefusal,
} from '../../src/devices/shimmer3r/factoryTest.js';
import { versionReply } from './configFirmware.js';

const ACK = OPCODES.ACK_COMMAND_PROCESSED;
const NACK = OPCODES.NACK_COMMAND_PROCESSED;

const START_BANNER =
  '//**************************** TEST START ' + '************************************//\r\n';
const END_BANNER =
  '//***************************** TEST END ' + '*************************************//\r\n';

/** A short but structurally real Shimmer3R report. */
const REPORT =
  START_BANNER +
  'Firmware version: v1.01.012\r\n' +
  'MCU:\r\n' +
  ' - S3R_TEST_0007 - PASS: VRef = 3301mV (3200-3400mV)\r\n' +
  '\r\nOverall Result = PASS\r\n' +
  END_BANNER;

const bytesOf = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** A status response, the thing most likely to be glued after TEST END. */
const STATUS_PUSH = new Uint8Array([
  OPCODES.INSTREAM_CMD_RESPONSE,
  OPCODES.STATUS_RESPONSE,
  0x00,
  0x00,
]);

/**
 * A connected client whose "firmware" answers SET_FACTORY_TEST with `answer`,
 * delivered either whole (framed, as BLE does) or in `dribble`-byte pieces
 * (unframed, the worst a serial port presents).
 */
async function connected(opts: {
  framed: boolean;
  dribble?: number;
  answer?: (cmd: Uint8Array) => Uint8Array | null;
}) {
  const t = new LoopbackTransport({ capabilities: { framed: opts.framed } });
  const dribble = opts.dribble ?? 3;
  const send = (u8: Uint8Array) => {
    if (opts.framed) {
      t.notify(u8);
      return;
    }
    for (let off = 0; off < u8.length; off += dribble) t.notify(u8.slice(off, off + dribble));
  };
  t.setOnWrite((raw) => {
    const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (cmd[0] === OPCODES.SET_FACTORY_TEST) {
      const answer = opts.answer ? opts.answer(cmd) : cat(new Uint8Array([ACK]), bytesOf(REPORT));
      if (answer) setTimeout(() => send(answer), 0);
      return;
    }
    if (cmd[0] === OPCODES.GET_STATUS_COMMAND) {
      // `[ACK][0x8A][0x71][s0][s1]` — idle, nothing sensing.
      setTimeout(() => t.notify(cat(new Uint8Array([ACK]), STATUS_PUSH)), 0);
      return;
    }
    setTimeout(() => t.notify(new Uint8Array([ACK])), 0);
  });
  const client = new Shimmer3RClient({ logStartNack: false, debug: false });
  await client.connect(t);
  return { t, client, send };
}

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  { framed: true, label: 'framed (BLE)' },
  { framed: false, label: 'unframed (serial, 3-byte reads)' },
])('runFactoryTest — $label', ({ framed }) => {
  it('sends the command with its type byte and returns the whole report', async () => {
    const { t, client } = await connected({ framed });
    const text = await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false });
    expect(text).toBe(REPORT);
    const sent = t.writes.map((w) => Array.from(w.bytes));
    expect(sent).toContainEqual([OPCODES.SET_FACTORY_TEST, 0]);
    expect(client.factoryTestState).toBe('idle');
  });

  it('accepts the ACK and the first report bytes in one chunk', async () => {
    // The whole point: over BLE the module packs them into one notification.
    const { client } = await connected({ framed });
    const text = await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.ICS, {
      preflight: false,
    });
    expect(text.startsWith(START_BANNER)).toBe(true);
  });

  it('keeps report text out of the control-plane framer', async () => {
    /* A report line starts with "/" = 0x2F, which the framer would read as a
       FW_VERSION_RESPONSE and then wait forever for its payload. If any of it
       reached the framer, the very next command would time out. */
    const { client } = await connected({ framed });
    await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false });
    await expect(client.setInternalExpPower(1)).resolves.toBeTruthy();
  });

  it('reports a NACK as a refusal that names why', async () => {
    const { client } = await connected({
      framed,
      answer: () => new Uint8Array([NACK]),
    });
    await expect(
      client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false }),
    ).rejects.toMatchObject({ reason: 'nack' });
    // …and the client is usable straight afterwards.
    expect(client.factoryTestState).toBe('idle');
    await expect(client.setInternalExpPower(0)).resolves.toBeTruthy();
  });

  it('hands back bytes glued after the TEST END banner', async () => {
    const { client } = await connected({
      framed,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(REPORT), STATUS_PUSH),
    });
    const seen: unknown[] = [];
    client.onDeviceStatus = (s) => seen.push(s);
    const text = await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false });
    expect(text).toBe(REPORT);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toHaveLength(1);
  });
});

describe('runFactoryTest — with the link CRC on', () => {
  it('does not put the SET_CRC ACK’s own trailer on the front of the report', async () => {
    /* The one ACK the client cannot frame: the firmware sets the CRC mode
       while processing SET_CRC's arguments and composes the ACK afterwards
       from the NEW mode, so that ACK already carries a trailer this client is
       not yet looking for.

       Those bytes used to be forwarded to the control plane on the reasoning
       that nothing would match them. A byte-stream link resyncs past them, so
       that held there — but on a FRAMED link the ACK and its trailer arrive in
       one notification and everything behind the ACK is forwarded, and a
       reader that accumulates raw bytes takes it. The report then began with
       a stray character: `e//**** TEST START` on a real page. Every downstream
       check of "is this byte-for-byte what the sensor printed" failed, and so
       did the CRC on the next length-framed reply, one byte out of step. */
    const t = new LoopbackTransport({ capabilities: { framed: true } });
    let mode = 0;
    t.setOnWrite((raw) => {
      const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      // The version reads setCrcMode makes before turning a CRC on.
      const version = versionReply(cmd[0]);
      if (version) {
        setTimeout(() => t.notify(appendCrc(new Uint8Array(version), mode as never)), 0);
        return;
      }
      if (cmd[0] === OPCODES.SET_CRC_COMMAND) {
        mode = cmd[1];
        // ACK plus the trailer the new mode implies, in ONE notification.
        setTimeout(() => t.notify(appendCrc(new Uint8Array([ACK]), mode as never)), 0);
        return;
      }
      if (cmd[0] === OPCODES.SET_FACTORY_TEST) {
        /* The ACK is its own CRC'd protocol message; the report that follows is
           raw ASCII the test routine prints, with no CRC of its own. The two
           still share a notification, which is the shape that matters here:
           `[FF][crc][crc][//*** TEST START …`. */
        setTimeout(
          () => t.notify(cat(appendCrc(new Uint8Array([ACK]), mode as never), bytesOf(REPORT))),
          0,
        );
        return;
      }
      setTimeout(() => t.notify(appendCrc(new Uint8Array([ACK]), mode as never)), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false });
    await client.connect(t);
    await client.setCrcMode(2);

    const text = await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, {
      preflight: false,
    });
    expect(text.startsWith(START_BANNER)).toBe(true);
    expect(text).toBe(REPORT);
  });
});

describe('runFactoryTest — refusals and state', () => {
  it('refuses a type the firmware would silently ignore, writing nothing', async () => {
    const { t, client } = await connected({ framed: true });
    const before = t.writes.length;
    await expect(client.runFactoryTest(4, { preflight: false })).rejects.toBeInstanceOf(RangeError);
    expect(t.writes.length).toBe(before);
  });

  it('refuses a second run while one is in flight', async () => {
    const { client } = await connected({
      framed: true,
      // Answer the ACK but stall before TEST END, so the first run stays open.
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER)),
    });
    const first = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.LEDS, {
      preflight: false,
      timeoutMs: 1000,
    });
    await new Promise((r) => setTimeout(r, 20));
    await expect(
      client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false }),
    ).rejects.toMatchObject({ reason: 'busy' });
    await expect(first).rejects.toMatchObject({ reason: 'timeout' });
    await client.whenFactoryTestIdle();
  });

  it('refuses every other command while the link is held', async () => {
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER)),
    });
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.LEDS, {
      preflight: false,
      timeoutMs: 1000,
    });
    await new Promise((r) => setTimeout(r, 20));
    await expect(client.setSamplingRate(51.2)).rejects.toMatchObject({
      reason: 'busy',
    });
    await expect(run).rejects.toMatchObject({ reason: 'timeout' });
    await client.whenFactoryTestIdle();
  });

  it('walks running → draining → idle when it is cancelled', async () => {
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER)),
    });
    const states: string[] = [];
    client.onFactoryTestStateChange = (s) => states.push(s);
    const ctl = new AbortController();
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.LED_STATES, {
      preflight: false,
      signal: ctl.signal,
      drainIdleMs: 30,
    });
    await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    // The sensor is still printing: the link is NOT free yet.
    expect(client.factoryTestState).toBe('draining');
    await client.whenFactoryTestIdle();
    expect(client.factoryTestState).toBe('idle');
    expect(states).toEqual(['running', 'draining', 'idle']);
  });

  it('finishes a drain when the report does arrive, and frees the link', async () => {
    let notify: ((u8: Uint8Array) => void) | null = null;
    const t = new LoopbackTransport({ capabilities: { framed: true } });
    t.setOnWrite((raw) => {
      const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (cmd[0] === OPCODES.SET_FACTORY_TEST) {
        setTimeout(() => t.notify(cat(new Uint8Array([ACK]), bytesOf(START_BANNER))), 0);
        notify = (u8) => t.notify(u8);
        return;
      }
      setTimeout(() => t.notify(new Uint8Array([ACK])), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false });
    await client.connect(t);
    const ctl = new AbortController();
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.LEDS, {
      preflight: false,
      signal: ctl.signal,
      drainIdleMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.factoryTestState).toBe('draining');
    notify!(bytesOf(END_BANNER));
    await client.whenFactoryTestIdle();
    expect(client.factoryTestState).toBe('idle');
    await expect(client.setInternalExpPower(1)).resolves.toBeTruthy();
  });

  it('routes the bytes after TEST END before telling the host the link is free', async () => {
    /* The state callback fires from inside the capture, which the notify
       handler calls BEFORE it routes the tail. A host that sent its next
       command straight out of a synchronous callback could have that command's
       acknowledgement satisfied by the test's own leftovers. */
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(REPORT), STATUS_PUSH),
    });
    const order: string[] = [];
    client.onDeviceStatus = () => order.push('tail-routed');
    client.onFactoryTestStateChange = (s) => {
      if (s === 'idle') order.push('host-told');
    };
    await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, {
      preflight: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['tail-routed', 'host-told']);
  });

  it('refuses to start while another command is waiting for its answer', async () => {
    /* Once the capture is armed it owns every inbound byte, so the other
       command's response would be swallowed as report text and its caller
       left waiting for a timeout. */
    const t = new LoopbackTransport({ capabilities: { framed: true } });
    let answer: (() => void) | null = null;
    t.setOnWrite((raw) => {
      const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (cmd[0] === OPCODES.GET_FW_VERSION_COMMAND) {
        // Held: the version read is in flight for as long as we like.
        answer = () =>
          t.notify(
            new Uint8Array([ACK, OPCODES.FW_VERSION_RESPONSE, 0x03, 0x00, 0x01, 0x00, 0x0c, 0x00]),
          );
        return;
      }
      setTimeout(() => t.notify(new Uint8Array([ACK])), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false });
    await client.connect(t);
    const version = client.readFwVersion();
    await new Promise((r) => setTimeout(r, 20));

    const before = t.writes.length;
    await expect(
      client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false }),
    ).rejects.toMatchObject({ reason: 'busy' });
    expect(t.writes.length).toBe(before);

    // …and the command that was in flight still completes.
    answer!();
    await expect(version).resolves.toBeTruthy();
  });

  it('refuses to start while streaming, before anything is written', async () => {
    const { t, client } = await connected({ framed: true });
    (client as unknown as { _streaming: boolean })._streaming = true;
    const before = t.writes.length;
    await expect(
      client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, { preflight: false }),
    ).rejects.toMatchObject({ reason: 'nack' });
    expect(t.writes.length).toBe(before);
  });

  it('refuses when the preflight status says the sensor is sensing', async () => {
    const t = new LoopbackTransport({ capabilities: { framed: true } });
    t.setOnWrite((raw) => {
      const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      // The version reads the status read makes first, to learn its width.
      const version = versionReply(cmd[0]);
      if (version) {
        setTimeout(() => t.notify(new Uint8Array(version)), 0);
        return;
      }
      if (cmd[0] === OPCODES.GET_STATUS_COMMAND) {
        // bit 1 = sensing: an SD recording somebody started with the button.
        setTimeout(
          () =>
            t.notify(
              new Uint8Array([
                ACK,
                OPCODES.INSTREAM_CMD_RESPONSE,
                OPCODES.STATUS_RESPONSE,
                0x02,
                0x00,
              ]),
            ),
          0,
        );
        return;
      }
      setTimeout(() => t.notify(new Uint8Array([ACK])), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false });
    await client.connect(t);
    const before = t.writes.filter((w) => w.bytes[0] === OPCODES.SET_FACTORY_TEST).length;
    await expect(client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN)).rejects.toMatchObject({
      reason: 'nack',
    });
    expect(t.writes.filter((w) => w.bytes[0] === OPCODES.SET_FACTORY_TEST).length).toBe(before);
  });

  it('runs anyway when the preflight status read itself fails', async () => {
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(REPORT)),
    });
    // A firmware that cannot answer GET_STATUS may still run the test; a
    // diagnostic must not veto the thing it was diagnosing.
    const spy = vi
      .spyOn(client, 'getStatus')
      .mockRejectedValue(new Error('no status on this build'));
    await expect(client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN)).resolves.toBe(REPORT);
    spy.mockRestore();
  });

  it('fails an in-flight run when the link drops', async () => {
    const { t, client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER)),
    });
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, {
      preflight: false,
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 20));
    t.emitDisconnect(new Error('gone'));
    await expect(run).rejects.toMatchObject({ reason: 'disconnected' });
    expect(client.factoryTestState).toBe('idle');
  });

  it('reports progress by chunk and by line', async () => {
    const { client } = await connected({ framed: true });
    const chunks: string[] = [];
    const lines: string[] = [];
    await client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, {
      preflight: false,
      onChunk: (c) => chunks.push(c),
      onLine: (l) => lines.push(l),
    });
    expect(chunks.join('')).toBe(REPORT);
    expect(lines).toContain(' - S3R_TEST_0007 - PASS: VRef = 3301mV (3200-3400mV)');
    expect(lines.some((l) => l.includes('Overall Result = PASS'))).toBe(true);
  });

  it('gives up on its own after the timeout, then drains', async () => {
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER)),
    });
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.LEDS, {
      preflight: false,
      timeoutMs: 1000,
      drainIdleMs: 20,
    });
    await expect(run).rejects.toMatchObject({ reason: 'timeout' });
    await client.whenFactoryTestIdle();
    expect(client.factoryTestState).toBe('idle');
  });

  it('resolves a report that never prints TEST END once the link falls silent', async () => {
    vi.useFakeTimers();
    const { client } = await connected({
      framed: true,
      answer: () => cat(new Uint8Array([ACK]), bytesOf(START_BANNER + 'MCU:\r\n')),
    });
    const run = client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN, {
      preflight: false,
      completionIdleMs: 100,
      timeoutMs: 120_000,
    });
    // The floor is 10 s regardless of what was asked for: a suite between two
    // LED steps is silent for 2 s at a time and must not be cut short.
    await vi.advanceTimersByTimeAsync(9000);
    const early = vi.fn();
    void run.then(early);
    await vi.advanceTimersByTimeAsync(0);
    expect(early).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(run).resolves.toContain('MCU:');
    vi.useRealTimers();
  });
});

describe('SHIMMER3_FACTORY_TEST_TYPES', () => {
  it('matches the firmware enum, in order', () => {
    expect(SHIMMER3_FACTORY_TEST_TYPES.map((t) => [t.value, t.name])).toEqual([
      [0, 'MAIN'],
      [1, 'LEDS'],
      [2, 'ICS'],
      [3, 'LED_STATES'],
    ]);
  });

  it('marks the two suites that print no overall verdict', () => {
    const overall = Object.fromEntries(
      SHIMMER3_FACTORY_TEST_TYPES.map((t) => [t.name, t.hasOverall]),
    );
    expect(overall).toEqual({
      MAIN: true,
      LEDS: false,
      ICS: true,
      LED_STATES: false,
    });
  });

  it('allows more time than each suite is expected to need', () => {
    for (const t of SHIMMER3_FACTORY_TEST_TYPES) {
      expect(t.expectedDurationMs).toBeGreaterThan(0);
      expect(t.defaultTimeoutMs).toBeGreaterThan(t.expectedDurationMs);
    }
  });
});

describe('FactoryTestError', () => {
  it('carries a machine-readable reason', () => {
    const err = new FactoryTestError('timeout', 'nope');
    expect(err).toBeInstanceOf(Error);
    expect(err.reason).toBe('timeout');
  });
});

// DEV-1637. The firmware acknowledges a suite it does not have and prints no
// report. LED_STATES (3) came with log-and-stream-common 4ba7da8 (DEV-395):
// LogAndStream_Shimmer3R v1.00.031 is the first release whose common holds it
// (v1.00.030's does not), and Shimmer3 v1.00.005 (v1.00.004's does not). MAIN,
// LEDS and ICS run on every Shimmer3R release, and on a Shimmer3 from v1.00.003.
// shimmer-host-core: `runs_factory_test_suite`.
describe('the factory-test suites each release runs (DEV-1637)', () => {
  const fw = (minor: number, internal: number) => ({ major: 1, minor, internal });
  const s3r = (v: { major: number; minor: number; internal: number }) => ({
    hardwareVersion: 10,
    firmwareId: 3,
    firmwareVersion: v,
  });
  const s3 = (v: { major: number; minor: number; internal: number }) => ({
    hardwareVersion: 3,
    firmwareId: 3,
    firmwareVersion: v,
  });
  const LED_STATES = SHIMMER3_FACTORY_TEST_TYPE.LED_STATES;

  it('runs LED_STATES from Shimmer3R v1.00.031 and Shimmer3 v1.00.005', () => {
    expect(shimmer3FactoryTestRefusal(LED_STATES, s3r(fw(0, 30)))).toMatch(
      /LED_STATES factory test needs LogAndStream_Shimmer3R v1\.00\.031 or later.*v1\.00\.030/,
    );
    expect(shimmer3FactoryTestRefusal(LED_STATES, s3r(fw(0, 31)))).toBeNull();
    expect(shimmer3FactoryTestRefusal(LED_STATES, s3r(fw(1, 29)))).toBeNull();
    expect(shimmer3FactoryTestRefusal(LED_STATES, s3(fw(0, 4)))).toMatch(/Shimmer3 v1\.00\.005/);
    expect(shimmer3FactoryTestRefusal(LED_STATES, s3(fw(0, 5)))).toBeNull();
  });

  it('runs the other three on every Shimmer3R release and a Shimmer3 from v1.00.003', () => {
    for (const type of [0, 1, 2]) {
      expect(shimmer3FactoryTestRefusal(type, s3r({ major: 0, minor: 0, internal: 2 }))).toBeNull();
      expect(shimmer3FactoryTestRefusal(type, s3(fw(0, 2)))).toMatch(/v1\.00\.003/);
      expect(shimmer3FactoryTestRefusal(type, s3(fw(0, 3)))).toBeNull();
    }
  });

  it('refuses firmware that is not LogAndStream, and lets unknown hardware through', () => {
    expect(
      shimmer3FactoryTestRefusal(0, {
        hardwareVersion: 3,
        firmwareId: 2,
        firmwareVersion: fw(0, 9),
      }),
    ).toMatch(/Only LogAndStream/);
    expect(
      shimmer3FactoryTestRefusal(LED_STATES, { hardwareVersion: 99, firmwareVersion: fw(0, 0) }),
    ).toBeNull();
  });

  /** A Shimmer3R that answers the version reads, with the firmware given. */
  async function sensor(hardwareVersion: number, firmware: [number, number, number, number]) {
    const t = new LoopbackTransport({ capabilities: { framed: true } });
    const written: number[] = [];
    t.setOnWrite((raw) => {
      const cmd = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      written.push(cmd[0]);
      const version = versionReply(cmd[0], hardwareVersion, firmware);
      const reply =
        version ??
        (cmd[0] === OPCODES.SET_FACTORY_TEST
          ? Array.from(cat(new Uint8Array([ACK]), bytesOf(REPORT)))
          : cmd[0] === OPCODES.GET_STATUS_COMMAND
            ? Array.from(cat(new Uint8Array([ACK]), STATUS_PUSH))
            : [ACK]);
      setTimeout(() => t.notify(new Uint8Array(reply)), 0);
    });
    const client = new Shimmer3RClient({ logStartNack: false, debug: false });
    await client.connect(t);
    await client.readDeviceVersion();
    await client.readFwVersion();
    return { client, written };
  }

  it('refuses LED_STATES on a Shimmer3R before v1.00.031 without sending it', async () => {
    const { client, written } = await sensor(10, [3, 1, 0, 30]);
    await expect(client.runFactoryTest(LED_STATES)).rejects.toMatchObject({
      name: 'FactoryTestError',
      reason: 'unsupported',
    });
    expect(written).not.toContain(OPCODES.SET_FACTORY_TEST);
  });

  it('runs LED_STATES on a Shimmer3R from v1.00.031', async () => {
    const { client, written } = await sensor(10, [3, 1, 0, 31]);
    await expect(client.runFactoryTest(LED_STATES)).resolves.toBe(REPORT);
    expect(written).toContain(OPCODES.SET_FACTORY_TEST);
  });

  it('refuses LED_STATES on a Shimmer3 before v1.00.005, and runs MAIN there', async () => {
    const { client, written } = await sensor(3, [3, 1, 0, 4]);
    await expect(client.runFactoryTest(LED_STATES)).rejects.toBeInstanceOf(FactoryTestError);
    expect(written).not.toContain(OPCODES.SET_FACTORY_TEST);
    await expect(client.runFactoryTest(SHIMMER3_FACTORY_TEST_TYPE.MAIN)).resolves.toBe(REPORT);
  });
});
