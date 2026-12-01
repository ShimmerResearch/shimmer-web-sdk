/**
 * When each byte of a client's receive buffer arrived.
 *
 * A client decodes a stream packet only once it can tell where the packet ends,
 * which on a link with no CRC means once the next packet's preamble (and
 * timestamp) is in too. So the moment a packet is decoded is up to a sample
 * period after it arrived: one period, 19.5 ms, at 51.2 Hz, and a whole second
 * at 1 Hz. A Shimmer3's estimated anchor is placed by the packet with the least
 * delay (DEV-1646), so it has to judge delay from when each packet arrived, not
 * from when it was decoded; on the bench, judging by decode time left the
 * stream 15 to 26 ms late, outside the uncertainty it reports.
 *
 * Works for any buffer that only grows at its end and only shrinks from its
 * front, which both clients' receive buffers do: every read is appended, and
 * parsing keeps the unparsed tail. A client calls {@link append} with each read
 * and asks {@link at} about a byte by its place in what is still buffered.
 */
export class ArrivalLog {
  /** Bytes appended since the log began. */
  private _appended = 0;
  /** Each read: the appended counts before and after it, and when it arrived. Oldest first. */
  private _reads: { start: number; end: number; at: number }[] = [];

  /**
   * Note a read of `bytes` bytes, appended to the buffer, that arrived at host
   * time `at`.
   *
   * @param buffered how many bytes the buffer held before this read: reads
   *   wholly before them are forgotten.
   */
  append(bytes: number, at: number, buffered: number): void {
    this.prune(buffered);
    if (bytes <= 0) return;
    const start = this._appended;
    this._appended += bytes;
    this._reads.push({ start, end: this._appended, at });
  }

  /**
   * When the read carrying a byte arrived.
   *
   * @param buffered how many bytes the buffer (or the tail of it being
   *   parsed) holds now: its last byte is the last one appended.
   * @param index the byte's place in that buffer.
   * @returns the read's host time, or `undefined` for a byte the log never
   *   saw (one appended without {@link append}).
   */
  at(buffered: number, index: number): number | undefined {
    const position = this._appended - buffered + index;
    const reads = this._reads;
    if (reads.length === 0 || position < reads[0].start || position >= this._appended) {
      return undefined;
    }
    // The first read ending after the byte: reads are in order, so a binary search.
    let lo = 0;
    let hi = reads.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (reads[m].end > position) hi = m;
      else lo = m + 1;
    }
    return reads[lo].start <= position ? reads[lo].at : undefined;
  }

  /** Forget the reads wholly before the last `buffered` bytes. */
  prune(buffered: number): void {
    const start = this._appended - buffered;
    let drop = 0;
    while (drop < this._reads.length && this._reads[drop].end <= start) drop++;
    if (drop > 0) this._reads.splice(0, drop);
  }

  /** Forget every read, as when the buffer is cleared. */
  clear(): void {
    this._reads = [];
  }
}
