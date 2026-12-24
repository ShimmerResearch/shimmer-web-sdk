import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import { ASM_COMMAND, ASM_PROPERTY } from '../../src/devices/verisense/constants.js';
import { VERISENSE_OP_CONFIG_BYTE_SIZE } from '../../src/devices/verisense/operationalConfig.js';
import { buildHeader } from '../../src/devices/verisense/protocol.js';

/*
 * DEV-1784: the firmware sends the ACK to a stream's start, and to a write of
 * the operational configuration, only once the sensors are up. On a Pulse+
 * (SR68-10, firmware v2.02.000) that took 2.7 s, 3.1 s with its IMU on as
 * well, and 3.7 s after a session of the firmware's own PPG. The client gave up
 * at 3 s, although the stream did start.
 */

type Internals = {
  _bootstrapRequestTimeoutOverride: { ms: number } | null;
  _pending: unknown;
  _mode: string;
  _wireTransport(t: LoopbackTransport): void;
};
const internals = (v: VerisenseBleDevice): Internals => v as unknown as Internals;

/** A client on an open link whose device answers nothing by itself. */
function onOpenLink(): { v: VerisenseBleDevice; t: LoopbackTransport } {
  const v = new VerisenseBleDevice({ debug: false });
  const t = new LoopbackTransport();
  internals(v)._wireTransport(t);
  void t.connect();
  return { v, t };
}

const ack = (property: number): Uint8Array =>
  new Uint8Array([buildHeader(ASM_COMMAND.ACK, property as never), 0, 0]);

/** An operational configuration that is written as it is: Bluetooth on. */
function opConfig(): Uint8Array {
  const op = new Uint8Array(VERISENSE_OP_CONFIG_BYTE_SIZE);
  op[0] = 0x5a;
  op[1] = 0xff;
  op[2] = 0xff;
  return op;
}

/** How long `request` took to settle, and how, on the fake clock. */
function watch(request: Promise<unknown>): { settled: () => string | null } {
  let outcome: string | null = null;
  request.then(
    () => (outcome = 'resolved'),
    (e: Error) => (outcome = e.message),
  );
  return { settled: () => outcome };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a request whose ACK waits for the sensors (DEV-1784)', () => {
  it('a stream start ACKed after 3.7 s starts the stream', async () => {
    const { v, t } = onOpenLink();
    const streaming: boolean[] = [];
    v.on<{ on: boolean }>('streaming', (e) => streaming.push(e.on));
    const start = watch(v.startStreaming());

    await vi.advanceTimersByTimeAsync(3700);
    expect(start.settled()).toBeNull();
    t.notify(ack(ASM_PROPERTY.STREAM_MODE));
    await vi.advanceTimersByTimeAsync(0);

    expect(start.settled()).toBe('resolved');
    expect(internals(v)._mode).toBe('streaming');
    expect(streaming).toEqual([true]);
  });

  it('a write of the operational configuration ACKed after 3.7 s succeeds', async () => {
    const { v, t } = onOpenLink();
    const write = watch(v.writeOperationalConfig(opConfig()));

    await vi.advanceTimersByTimeAsync(3700);
    expect(write.settled()).toBeNull();
    t.notify(ack(ASM_PROPERTY.OPERATIONAL_CONFIGURATION));
    await vi.advanceTimersByTimeAsync(0);

    expect(write.settled()).toBe('resolved');
  });

  it.each([
    ['a stream start', (v: VerisenseBleDevice) => v.setStreamingMode(true)],
    ['a configuration write', (v: VerisenseBleDevice) => v.writeOperationalConfig(opConfig())],
  ])('%s never ACKed fails after 10 s', async (_what, send) => {
    const { v } = onOpenLink();
    const request = watch(send(v));

    await vi.advanceTimersByTimeAsync(9999);
    expect(request.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(request.settled()).toBe('Request timeout');
  });

  it('every other request still waits 3 s', async () => {
    for (const send of [
      (v: VerisenseBleDevice) => v.readStatus2(),
      (v: VerisenseBleDevice) => v.readProperty(ASM_PROPERTY.TIME),
      (v: VerisenseBleDevice) => v.writeTime(new Uint8Array(7)),
    ]) {
      const { v } = onOpenLink();
      const request = watch(send(v));
      await vi.advanceTimersByTimeAsync(2999);
      expect(request.settled()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(request.settled()).toBe('Request timeout');
    }
  });

  it("the bootstrap's own timeout still applies to its reads, and to nothing else", async () => {
    const { v } = onOpenLink();
    internals(v)._bootstrapRequestTimeoutOverride = { ms: 1500 };

    const read = watch(v.readOperationalConfig());
    await vi.advanceTimersByTimeAsync(1500);
    expect(read.settled()).toBe('Request timeout');

    const write = watch(v.writeOperationalConfig(opConfig()));
    await vi.advanceTimersByTimeAsync(9999);
    expect(write.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(write.settled()).toBe('Request timeout');
  });

  // Waiting longer must not leave a client unusable for longer: a request left
  // pending refuses every other as "already pending", the next connection's
  // bootstrap among them.
  it('ends with its link, not at its timeout', async () => {
    const { v, t } = onOpenLink();
    const start = watch(v.startStreaming());
    await vi.advanceTimersByTimeAsync(500);

    t.emitDisconnect(new Error('link lost'));
    await vi.advanceTimersByTimeAsync(0);

    expect(start.settled()).toBe('link lost');
    expect(internals(v)._pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
