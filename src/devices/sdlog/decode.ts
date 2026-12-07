/**
 * SD-log packet decoding — single file and multi-file session.
 *
 * Ported from the Shimmer Java driver:
 *   ShimmerSDLog#readPacketMsg / #isEndOfFile — read loop and sync-block
 *     accounting (the 9-byte timestamp-offset field before the first packet
 *     of each 512-byte block is consumed and DISCARDED; porting the sync
 *     algorithm itself is out of scope)
 *   TimestampUnwrap (ShimmerObject#unwrapTimeStamp / #isLastTimestampRejected)
 *     — rollover unwrapping with the DEV-1023 reorder window and invalid-zero
 *     rejection, through the SDK's shared StreamTimeline; a record the firmware
 *     never stamped is dropped, as the Java file reader drops it
 *   ShimmerObject#parseTimestampShimmer3 — tick→ms conversion
 *   ParserLoggedDataToDatabase#createMapOfFiles / #parseDataToDB /
 *   #compareSDHeader — numeric file ordering + cross-file consistency
 *     (modern files are self-contained: each restarts its own unwrap state
 *     and carries its own initial timestamp; only legacy 0.5.x — out of
 *     scope — carried rollover state across files)
 */

import { firstTsOffsetFromInitialTsTicks } from './anchor.js';
import { SDLOG_CLOCK_FREQ, SDLOG_SYNC_OFFSET_LENGTH } from './constants.js';
import {
  decodeSdLogValue,
  SDLOG_BMP581_PRESSURE_NAME,
  SDLOG_BMP581_TEMPERATURE_NAME,
  type SdLogChannelSpec,
} from './channels.js';
import { parseSdLog, type ParsedSdLog } from './header.js';
import {
  SdLogFormatError,
  type SdLogChannelCalibrationInfo,
  type SdLogFormatErrorCode,
  type SdLogHeader,
  type SdLogRecord,
} from './types.js';
import { calibrateGsrSample } from '../calibration/gsr.js';
import { buildSdLogCalibPlan, applyCalibPlan, refreshGyroOnTheFlyInfo } from './calibrate.js';
import { compensateBmp581 } from '../pressure/bmp581.js';
import { SOUND_LEVEL_NAME, soundLevelDbA } from '../audio/soundLevel.js';
import { StreamTimeline } from '../../core/StreamTimeline.js';

/** Options accepted by {@link decodeSdLogFile} and {@link decodeSdSession}. */
export interface SdLogDecodeOptions {
  /** Stop after this many records (the result is flagged `truncated`). */
  maxRecords?: number;
}

/** Result of decoding one SD-log file or a whole session. */
export interface SdLogDecodeResult {
  header: SdLogHeader;
  records: SdLogRecord[];
  /** True when decoding stopped early because `maxRecords` was reached. */
  truncated: boolean;
  /**
   * Records dropped because their timestamp field was an invalid `0x000000` —
   * a record the firmware never stamped (LogAndStream v1.00.x–v1.01.003 could
   * write one under SD back-pressure). Read as a counter wrap it would put
   * every later record 512 s late, so it is left out of {@link records}, as the
   * Java driver's file reader leaves it out. See `INVALID_ZERO_WINDOW_TICKS`.
   */
  droppedUnstampedRecords: number;
  /**
   * Files {@link decodeSdSession} left out of the session, in file order:
   * each one whose header does not match the session's first, or could not be
   * read. Their records are not in {@link records}, and the returned header's
   * `warnings` name each one too. Always empty for {@link decodeSdLogFile}.
   */
  refusedFiles: SdLogRefusedFile[];
}

/** A file left out of an SD session (DEV-1693). */
export interface SdLogRefusedFile {
  /** The file's name, e.g. `"003"`. */
  name: string;
  /**
   * `INCONSISTENT_SESSION` when its header does not match the session's first
   * file's; otherwise the code its header was refused with on its own.
   */
  code: SdLogFormatErrorCode;
  /** Why, e.g. "MAC address (…) is not the first file's (…)". */
  reason: string;
}

/**
 * Convert a raw GSR sample to conductance in µS, through the one shared
 * amplifier-equation path (`devices/calibration/gsr.ts`) that the streaming
 * clients also use, seeded with the header's GSR range setting.
 */
// HARDWARE-VERIFY: GSR amplifier-equation calibration is shared by the SDK's
// Shimmer3 and Shimmer3R streaming clients; confirm it holds for SD-logged
// GSR data on older (pre-GSR+) Shimmer3 expansion boards.
function calibrateGsr(raw: number, gsrRangeSetting: number): number {
  return calibrateGsrSample(raw, gsrRangeSetting).conductanceUSiemens;
}

/** Where a file's BMP581 pair sits in each record, -1 for a channel it lacks. */
interface Bmp581Indices {
  pressure: number;
  temperature: number;
}

/**
 * Locate the calibrated BMP581 pair, or null when the file has neither channel
 * — which is every file not decided as a Shimmer3R BMP581, because only
 * `buildShimmer3RSdLogChannels` emits these calibrated. Every other pressure
 * pair, including an unknown part's or one the header says is not fitted
 * (DEV-1123), stays raw.
 */
function findBmp581(channels: SdLogChannelSpec[]): Bmp581Indices | null {
  const find = (name: string): number => channels.findIndex((c) => c.name === name && c.calibrated);
  const pressure = find(SDLOG_BMP581_PRESSURE_NAME);
  const temperature = find(SDLOG_BMP581_TEMPERATURE_NAME);
  return pressure < 0 && temperature < 0 ? null : { pressure, temperature };
}

/**
 * Replace the BMP581 pair's raw values in place with kPa and °C, through the
 * same `compensateBmp581` the streaming path dispatches to. Each output is a
 * fixed scale of its own register, so a file that somehow carries only one of
 * the two still converts it correctly.
 */
function applyBmp581(values: number[], idx: Bmp581Indices): void {
  const out = compensateBmp581(
    idx.pressure < 0 ? 0 : values[idx.pressure],
    idx.temperature < 0 ? 0 : values[idx.temperature],
  );
  if (idx.pressure >= 0) values[idx.pressure] = out.pressureKPa;
  if (idx.temperature >= 0) values[idx.temperature] = out.temperatureC;
}

interface DecodeBudget {
  remaining: number;
  truncated: boolean;
  droppedUnstamped: number;
}

function decodeRecordsFromFile(
  bytes: Uint8Array,
  parsed: ParsedSdLog,
  out: SdLogRecord[],
  budget: DecodeBudget,
): void {
  const { header, channels, syncFraming, samplesPerBlock, wallClockFreqHz } = parsed;
  // Build the inertial calibration plan once per file. This also flips the
  // affected channel specs to calibrated:true / unit and records per-group
  // metadata on the header (header.calibration), mirroring how GSR is emitted
  // calibrated. LN accel, WR accel, gyro, mag (+ Shimmer3R alt accel/mag).
  const calibPlan = buildSdLogCalibPlan(header, channels);
  header.calibration = calibPlan.info;
  const bmp581 = findBmp581(channels);
  const packetSize = header.packetSizeBytes;
  const tsBytes = header.timestampBytes;
  const maxTicks = 2 ** (8 * tsBytes);
  const initialTicks = header.initialTimestampTicks;
  const rtcTicks = Number(header.rtcDifferenceTicks);
  const hasRtc = header.rtcDifferenceTicks !== 0n;

  // Per-file rollover state (Java TimestampUnwrap): modern files restart from
  // cycle 0 with their own header initial timestamp. The same unwrap the
  // streaming clients use, with the reorder window sized from the file's own
  // sampling rate. No host clock is passed, so its missed-wrap recovery — a
  // live-link feature — never runs.
  const timeline = new StreamTimeline({
    timestampBits: tsBytes === 3 ? 24 : 16,
    samplingRateHz: header.samplingRateHz,
  });
  // Subtracted, with the header's initial timestamp added, from each unwrapped
  // timestamp (mFirstTsOffsetFromInitialTsTicks in the Java driver). The header
  // holds the RTC when the file was created, not the first packet's time, so
  // the offset re-anchors the file on the first packet's own counter value —
  // see ./anchor.ts (DEV-1095).
  let firstTsOffsetTicks: number | null = null;

  let pos = header.headerLengthBytes;
  let samplesInBlock = 0;

  while (budget.remaining > 0) {
    // ShimmerSDLog#readPacketMsg: the first packet of the file and the first
    // packet after every `samplesPerBlock` packets is prefixed by the 9-byte
    // sync timestamp-offset field, which is read and discarded here.
    const withOffset = syncFraming && (samplesInBlock === 0 || samplesInBlock === samplesPerBlock);
    const need = withOffset ? SDLOG_SYNC_OFFSET_LENGTH + packetSize : packetSize;
    if (pos + need > bytes.length) break; // trailing partial packet is dropped (Java EOF)

    let p = pos;
    if (withOffset) {
      p += SDLOG_SYNC_OFFSET_LENGTH; // discard the offset value
      samplesInBlock = 0;
    }

    // Timestamp: u16/u24 little-endian, unwrapped against rollovers.
    let rawTs = bytes[p] | (bytes[p + 1] << 8);
    if (tsBytes === 3) rawTs |= bytes[p + 2] << 16;
    p += tsBytes;
    const stamp = timeline.stamp(rawTs);
    if (stamp.invalid) {
      // A record the firmware never stamped: skip it whole, leaving the unwrap
      // and the file's anchor where they were (Java's file reader drops it).
      budget.droppedUnstamped += 1;
      samplesInBlock += 1;
      pos += need;
      continue;
    }
    const unwrapped = stamp.unwrappedTicks;
    if (firstTsOffsetTicks === null) {
      firstTsOffsetTicks = firstTsOffsetFromInitialTsTicks(initialTicks, rawTs, maxTicks);
    }

    const values = new Array<number>(channels.length);
    for (let c = 0; c < channels.length; c++) {
      const spec = channels[c];
      const raw = decodeSdLogValue(bytes, p, spec.dataType);
      // GSR is calibrated inline (amplifier equation), and so is the sound
      // level (0.01 dB(A), NaN for no level). Inertial channels are marked
      // calibrated by the plan but keep their raw value here and are
      // calibrated together (per triple) by applyCalibPlan below, and the
      // BMP581 pair likewise by applyBmp581.
      if (spec.calibrated && spec.name === 'GSR') values[c] = calibrateGsr(raw, header.gsrRange);
      else if (spec.calibrated && spec.name === SOUND_LEVEL_NAME) values[c] = soundLevelDbA(raw);
      else values[c] = raw;
      p += spec.sizeBytes;
    }
    if (calibPlan.entries.length) {
      applyCalibPlan(values, calibPlan.entries, calibPlan.gyroOnTheFly);
    }
    if (bmp581) applyBmp581(values, bmp581);

    const absoluteTicks = initialTicks + unwrapped - firstTsOffsetTicks;
    out.push({
      // Device-clock timestamp always divides by the 32768 Hz RTC clock
      // (ShimmerObject#getRtcClockFreq); only the wall-clock (RTC) conversion
      // below honours the TCXO sampling clock (ShimmerObject#getSamplingClockFreq).
      timestampMs: (absoluteTicks / SDLOG_CLOCK_FREQ) * 1000,
      wallClockMs: hasRtc ? ((absoluteTicks + rtcTicks) / wallClockFreqHz) * 1000 : null,
      values,
    });

    samplesInBlock += 1;
    pos += need;
    budget.remaining -= 1;
  }

  if (budget.remaining === 0) {
    const nextWithOffset =
      syncFraming && (samplesInBlock === 0 || samplesInBlock === samplesPerBlock);
    const nextNeed = nextWithOffset ? SDLOG_SYNC_OFFSET_LENGTH + packetSize : packetSize;
    if (pos + nextNeed <= bytes.length) {
      budget.truncated = true;
    }
  }
  refreshGyroOnTheFlyInfo(header.calibration, calibPlan);
}

/**
 * Decode a single SD-log binary file (e.g. `000`) into typed records.
 *
 * @throws SdLogFormatError `NO_DATA` when the file contains only a header.
 */
export function decodeSdLogFile(bytes: Uint8Array, opts?: SdLogDecodeOptions): SdLogDecodeResult {
  const parsed = parseSdLog(bytes);
  if (bytes.length <= parsed.header.headerLengthBytes) {
    throw new SdLogFormatError(
      'NO_DATA',
      `File contains only the ${parsed.header.headerLengthBytes}-byte header — no sample data.`,
    );
  }
  const records: SdLogRecord[] = [];
  const budget: DecodeBudget = {
    remaining: opts?.maxRecords ?? Number.POSITIVE_INFINITY,
    truncated: false,
    droppedUnstamped: 0,
  };
  decodeRecordsFromFile(bytes, parsed, records, budget);
  return {
    header: parsed.header,
    records,
    truncated: budget.truncated,
    droppedUnstampedRecords: budget.droppedUnstamped,
    refusedFiles: [],
  };
}

const isDataFileName = (name: string): boolean => !name.includes('.');

/**
 * How a later file's header differs from the session's first, if it does: the
 * four fields Consensys compares (ParserLoggedDataToDatabase#compareSDHeader),
 * then the channels, so that every record of the session has the same columns.
 * Null when it matches.
 */
function sessionMismatch(first: ParsedSdLog, later: ParsedSdLog): string | null {
  const f = first.header;
  const h = later.header;
  if (h.macAddress !== f.macAddress) {
    return `MAC address (${h.macAddress}) is not the first file's (${f.macAddress})`;
  }
  if (h.samplingRateHz !== f.samplingRateHz) {
    return `sampling rate (${h.samplingRateHz} Hz) is not the first file's (${f.samplingRateHz} Hz)`;
  }
  if (h.enabledSensors !== f.enabledSensors) {
    return "enabled sensors (header bytes 3-7) are not the first file's";
  }
  if (h.trial.id !== f.trial.id) {
    return `trial ID (${h.trial.id}) is not the first file's (${f.trial.id})`;
  }
  const same =
    later.channels.length === first.channels.length &&
    later.channels.every((c, i) => {
      const o = first.channels[i];
      return c.name === o.name && c.dataType === o.dataType && c.sizeBytes === o.sizeBytes;
    });
  return same ? null : "channels are not the first file's";
}

/**
 * Decode a multi-file SD session (files `000`, `001`, … within one
 * `<ShimmerName>-<SessionNumber>` folder).
 *
 * - Files whose names contain a `.` are ignored (UtilDock's "a log file is a
 *   name containing no dot" rule); remaining names must be numeric.
 * - Files are concatenated in ascending numeric order.
 * - The first file whose header can be read is the session's first. A later
 *   file whose header does not agree with it on MAC address, sampling rate,
 *   enabled sensors and trial id (ParserLoggedDataToDatabase#compareSDHeader),
 *   or on the channels, is refused, and so is a file whose header cannot be
 *   read: it is left out, listed in `refusedFiles` and named in the header's
 *   `warnings`, and the rest of the session is decoded (DEV-1693). Until
 *   0.5.45 one such file failed the whole session with `INCONSISTENT_SESSION`
 *   or its own error. A file of no bytes, which the firmware leaves when power
 *   fails just after it opens a new file, is left out without a word, as one
 *   holding only its header is.
 * - Each file restarts its own timestamp-unwrap state and uses its own
 *   header's initial timestamp, so absolute times remain continuous across
 *   file boundaries on modern firmware.
 */
export function decodeSdSession(
  files: { name: string; bytes: Uint8Array }[],
  opts?: SdLogDecodeOptions,
): SdLogDecodeResult {
  const dataFiles = files.filter((f) => isDataFileName(f.name));
  if (dataFiles.length === 0) {
    throw new SdLogFormatError('NO_DATA', 'No SD-log data files (dot-free numeric names) given.');
  }

  const numbered = dataFiles.map((f) => {
    if (!/^\d+$/.test(f.name)) {
      throw new SdLogFormatError(
        'BAD_HEADER',
        `"${f.name}" is not a valid SD-log data file name (expected digits only, e.g. "000").`,
      );
    }
    return { num: parseInt(f.name, 10), file: f };
  });
  numbered.sort((a, b) => a.num - b.num);
  for (let i = 1; i < numbered.length; i++) {
    if (numbered[i].num === numbered[i - 1].num) {
      throw new SdLogFormatError(
        'INCONSISTENT_SESSION',
        `Duplicate log file number ${numbered[i].num} in session.`,
      );
    }
  }

  const parsedFiles: { name: string; bytes: Uint8Array; parsed: ParsedSdLog }[] = [];
  const refusedFiles: SdLogRefusedFile[] = [];
  let firstError: SdLogFormatError | null = null;
  for (const { file } of numbered) {
    if (file.bytes.length === 0) continue;
    let parsed: ParsedSdLog;
    try {
      parsed = parseSdLog(file.bytes);
    } catch (e) {
      if (!(e instanceof SdLogFormatError)) throw e;
      firstError ??= e;
      const message = e.message.replace(/\.$/, '');
      refusedFiles.push({
        name: file.name,
        code: e.code,
        reason: `its header cannot be read: ${message}`,
      });
      continue;
    }
    const why = parsedFiles.length ? sessionMismatch(parsedFiles[0].parsed, parsed) : null;
    if (why) {
      refusedFiles.push({ name: file.name, code: 'INCONSISTENT_SESSION', reason: `its ${why}` });
      continue;
    }
    parsedFiles.push({ name: file.name, bytes: file.bytes, parsed });
  }
  // No header could be read: the first file's own error, as a single file's decode gives it
  if (parsedFiles.length === 0) {
    throw firstError ?? new SdLogFormatError('NO_DATA', 'Every file in the session is empty.');
  }

  const first = parsedFiles[0].parsed.header;
  // Populate the returned header's calibration metadata (and calibrated channel
  // flags) even if the first file turns out to be header-only.
  first.calibration = buildSdLogCalibPlan(first, parsedFiles[0].parsed.channels).info;
  for (const r of refusedFiles) first.warnings.push(`File ${r.name} refused: ${r.reason}.`);

  const withData = parsedFiles.filter((f) => f.bytes.length > f.parsed.header.headerLengthBytes);
  if (withData.length === 0) {
    throw new SdLogFormatError('NO_DATA', 'No file in the session contains sample data.');
  }

  const records: SdLogRecord[] = [];
  const budget: DecodeBudget = {
    remaining: opts?.maxRecords ?? Number.POSITIVE_INFINITY,
    truncated: false,
    droppedUnstamped: 0,
  };
  let otfUpdates = 0;
  let lastGyroInfo: SdLogChannelCalibrationInfo | undefined;
  for (const f of withData) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    decodeRecordsFromFile(f.bytes, f.parsed, records, budget);
    lastGyroInfo = f.parsed.header.calibration.find((i) => i.group === 'gyro');
    otfUpdates += lastGyroInfo?.gyroOnTheFly?.updates ?? 0;
  }
  // The returned header is the first file's; its on-the-fly summary describes
  // the session - the state the last file left, and every update.
  const firstGyro = first.calibration.find((i) => i.group === 'gyro');
  if (firstGyro?.gyroOnTheFly && lastGyroInfo?.gyroOnTheFly) {
    firstGyro.gyroOnTheFly = { ...lastGyroInfo.gyroOnTheFly, updates: otfUpdates };
  }
  return {
    header: first,
    records,
    truncated: budget.truncated,
    droppedUnstampedRecords: budget.droppedUnstamped,
    refusedFiles,
  };
}
