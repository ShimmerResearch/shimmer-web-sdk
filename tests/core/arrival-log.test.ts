import { describe, expect, it } from 'vitest';
import { ArrivalLog } from '../../src/core/ArrivalLog.js';

/**
 * The arrival log a client keeps beside its receive buffer (DEV-1646): a
 * packet decoded once the next one is in is still timed by the read that
 * carried its own last byte.
 */
describe('ArrivalLog', () => {
  /** A buffer that grows at its end and shrinks from its front, and its log. */
  function buffer() {
    const log = new ArrivalLog();
    let held: number[] = [];
    return {
      log,
      read(bytes: number[], at: number): void {
        log.append(bytes.length, at, held.length);
        held = held.concat(bytes);
      },
      consume(n: number): void {
        held = held.slice(n);
      },
      get held(): number[] {
        return held;
      },
    };
  }

  it('times each byte by the read that carried it', () => {
    const b = buffer();
    b.read([1, 2, 3], 100);
    b.read([4, 5], 120);
    b.read([6], 145);
    expect([0, 1, 2, 3, 4, 5].map((i) => b.log.at(b.held.length, i))).toEqual([
      100, 100, 100, 120, 120, 145,
    ]);
  });

  it('still times the bytes left after the front has been parsed away', () => {
    const b = buffer();
    b.read([1, 2, 3, 4], 100);
    b.read([5, 6, 7, 8], 120);
    b.consume(3);
    // The held bytes are 4..8: the first of them came at 100, the rest at 120.
    expect(b.log.at(b.held.length, 0)).toBe(100);
    expect(b.log.at(b.held.length, 1)).toBe(120);
    // And a parser working on a tail of the buffer counts from that tail.
    expect(b.log.at(3, 2)).toBe(120);
  });

  it('times a packet split across reads by its last byte', () => {
    // A 10-byte packet: 4 bytes in one read, the other 6 in the next, with
    // the next packet's first bytes.
    const b = buffer();
    b.read([0, 1, 2, 3], 100);
    b.read([4, 5, 6, 7, 8, 9, 0, 1], 119);
    expect(b.log.at(b.held.length, 9)).toBe(119);
  });

  it('forgets reads the buffer no longer holds, and says so for bytes it never saw', () => {
    const b = buffer();
    b.read([1, 2], 100);
    b.consume(2);
    b.read([3, 4], 130);
    expect(b.log.at(b.held.length, 0)).toBe(130);
    // Asking past the end, or before what the log holds, has no answer.
    expect(b.log.at(b.held.length, 2)).toBeUndefined();
    expect(b.log.at(5, 0)).toBeUndefined();
    b.log.clear();
    expect(b.log.at(b.held.length, 0)).toBeUndefined();
  });

  it('ignores an empty read', () => {
    const b = buffer();
    b.read([], 100);
    b.read([7], 110);
    expect(b.log.at(1, 0)).toBe(110);
  });
});
