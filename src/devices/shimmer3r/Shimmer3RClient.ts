import { BaseShimmerClient } from '../../core/BaseShimmerClient.js';
import { HandlerSet } from '../../core/handlerSet.js';
import { ObjectCluster } from '../../core/ObjectCluster.js';
import type { ShimmerClientOptions } from '../../core/types.js';
import {
  OPCODES,
  BT_FEATURE,
  BYTE_STREAM_LINK,
  SHIMMER3R_DEFAULTS,
  type TimestampFmt,
} from './constants.js';
import {
  CRC_MODE,
  SHIMMER3R_LINK_CRC_MIN_FIRMWARE,
  SHIMMER3R_STATUS_PUSH_BUFFER_FIX_FIRMWARE,
  appendCrc,
  crcTrailerBytes,
  isCrcMode,
  keepsLinkCrcWhenSensingStops,
  twoByteCrcOverrunsStatusPush,
  verifyCrc,
  type CrcMode,
} from './crcMode.js';
import {
  generationFromHardwareVersion,
  SHIMMER3_OLD_IMU_MAG_FORMATS,
  type ShimmerGeneration,
} from './channelFormats.js';
import {
  EXG_BANK_LENGTH,
  EXG_CHIP1,
  EXG_CHIP2,
  buildGetExgRegsCommand,
  buildSetExgRegsCommand,
  exgBanksEqualIgnoringStatus,
  applyExgPreset,
  clearExgResolutionFlags,
  exgRateSettingFromFreq,
  type ExgChipIndex,
  type ApplicableExgPreset,
  type ExgResolution,
} from '../exg/index.js';
import { buildStreamSchema, type StreamSchemaBase } from './streamSchema.js';
import { CHANNEL_UNITS } from '../../core/units.js';
import { StreamTimeline, type TimelineState } from '../../core/StreamTimeline.js';
import { SettlingHold } from '../../core/SettlingHold.js';
import { ArrivalLog } from '../../core/ArrivalLog.js';
import { UNIX_TIMESTAMP_NAME } from '../calibration/streamChannels.js';
import {
  ADC_BITS,
  ADC_VREF_VOLTS,
  calibrateStreamFrame,
  type StreamCalibrationInfo,
  type StreamCalibrationSource,
  type StreamCalibrationState,
} from '../calibration/streamChannels.js';
import { selectDumpCalibrations, type DumpCalibrationsByGroup } from '../calibration/sensorIds.js';
import {
  STALE_LN_ACCEL_DEFAULT_WARNING,
  isStaleKxtc9DefaultCalibration,
} from '../calibration/staleDefaults.js';
import { summariseExgBanks } from '../exg/calibration.js';
import { clearExgVref4V } from '../exg/registers.js';
import {
  GyroOnTheFlyCal,
  gyroOnTheFlyInfo,
  isGyroOnTheFlyEnabled,
} from '../calibration/gyroOnTheFly.js';
import type { ExgBanks } from '../exg/knobs.js';
import { parsePressureCalibrationResponse, type PressureCalibration } from '../pressure/index.js';
import {
  concatU8,
  u16le,
  u16be,
  u24le,
  u24be,
  sign16,
  sign24,
  hex2,
  parseShimmer3StatusBytes,
  statusPayloadBytesFor,
  type Shimmer3DeviceStatus,
} from './protocol.js';
import {
  msToRtcBytesLE,
  parseBatteryStatus,
  parseExpansionBoard,
  type WiredBatteryStatus,
} from '../dock/protocol.js';
import {
  buildShimmerSrIdPage,
  formatShimmerSrCode,
  isSameShimmerSrBoard,
  parseBluetoothModuleVersion,
  srReadBackError,
  type BluetoothModuleVersion,
  type ShimmerSrBoard,
} from '../identity.js';
import {
  FactoryTestCapture,
  FactoryTestError,
  type FactoryTestRunOptions,
  type FactoryTestState,
} from '../factoryTest/capture.js';
import {
  buildSetFactoryTestCommand,
  classifyLiteProtocolAck,
  requireShimmer3FactoryTestType,
  shimmer3FactoryTestRefusal,
} from './factoryTest.js';
import {
  parseShimmer3DeviceVersionResponse,
  shimmer3ImuRanges,
  shimmer3RebootOnDisconnectRefusal,
  shimmer3SupportsRebootOnDisconnect,
  shimmer3SupportsSetFeature,
  shimmer3SupportsStatusRequest,
  shimmer3RMayRecordAudio,
  shimmer3RRecordsAudio,
  type Shimmer3DeviceVersion,
  type Shimmer3FwVersion,
} from '../shimmer3/protocol.js';
import { samplingRateToDivisor } from '../shimmer3/samplingRate.js';
import {
  shimmer3ImuFamily,
  shimmer3ImuGenerationOfBoard,
  type Shimmer3ImuGeneration,
} from '../shimmer3/imu.js';
import { HW_ID } from '../infomem/layout.js';
import { WebBluetoothTransport } from '../../core/transport/WebBluetoothTransport.js';
import {
  IF820_OTA_SERVICE_UUIDS,
  acquireIf820OtaDeviceLease,
  runIf820OtaUpdateUnderLease,
  whenIf820OtaDeviceIdle,
  if820OtaSensorSupport,
  If820OtaError,
  type If820OtaOptions,
  type If820OtaResult,
} from './if820Ota.js';
import type { ShimmerTransport, Unsubscribe } from '../../core/transport/types.js';
import { unnamedLink } from '../../core/transport/linkNoun.js';
import { NEED_MORE, RESYNC, drainByteStream } from '../../core/framing.js';
import {
  EVENT_CHANNEL_STATUS_LENGTH,
  eventFrameLength,
  parseEventChannelStatus,
  parseEventFrame,
  type EventChannelStatus,
  type EventRecord,
} from '../events/record.js';
import { AUDIO_STATUS_LENGTH, parseAudioStatus, type AudioStatus } from '../audio/status.js';
import {
  shimmer3rControlMessageLength,
  messageCarriesLinkCrc,
  DECLARED_LENGTH_RESPONSE_CAPS,
  inquiryNumChannelsOffset,
} from './streamFraming.js';
import {
  parseKinematicCalibBlock,
  getGroupDefaults,
  getDefaultCalibration,
  parseCalibDump,
  MAX_CALIB_DUMP_BYTES,
  type StreamingImuRanges,
  type InertialGroup,
  type ImuFamily,
  type KinematicCalibration,
  type CalibDump,
} from '../calibration/index.js';
import { MAC_LENGTH, INVALID_MAC_IDS } from '../infomem/layout.js';
import {
  resolveInfoMemLayout,
  parseInfoMem,
  generateInfoMem,
  deviceWriteDivergentRanges,
  compareInfoMemExcluding,
  INFOMEM_SIZE,
  INFOMEM_PAGE_SIZE,
  type InfoMemContext,
  type InfoMemDeviceConfig,
} from '../infomem/index.js';
import {
  SD_TRANSFER_OPCODES,
  SD_TRANSFER_MIN_FIRMWARE,
  SD_STATUS,
  SD_LIST_MAX_ENTRIES,
  SD_BLOCK_PAYLOAD_DEFAULT,
  SD_ABORT_WAIT_MS,
  SD_XFER,
  SdTransferError,
  sdStatusToString,
  buildListDirCmd,
  buildStatCmd,
  buildDeleteCmd,
  buildFreeSpaceCmd,
  buildAbortCmd,
  buildReadCmd,
  parseListDirRsp,
  parseStatRsp,
  parseFreeSpaceRsp,
  parseDeleteRsp,
  tryExtractSdMessage,
  type SdDirEntry,
  type SdFileStat,
  type SdCardSpace,
  type SdDataFrame,
  type SdStatusFrame,
} from './sdTransfer/protocol.js';

// ---------------------------------------------------------------------------
// InfoMem constants
// ---------------------------------------------------------------------------

// InfoMem (device config memory) MAC location, mirroring ConfigByteLayoutShimmer3
// in the Shimmer Java driver: idxMacAddress = 128+96 (=224), length 6 bytes.
// 224+6 stays within one 128-byte InfoMem segment, so a single read suffices.
const INFOMEM_MAC_OFFSET = 224;

/**
 * Bytes per InfoMem / calibration-dump write chunk, over BLE and over a byte
 * stream alike: one whole 128-byte InfoMem page, so a 384-byte image goes out
 * as three chunks at 0, 128 and 256. Overridable per call via `opts.chunkBytes`.
 *
 * Whole, page-aligned chunks are load-bearing. Shimmer3 and Shimmer3R
 * LogAndStream firmware up to v1.01.027 copies the config-byte calibration
 * into its calibration dump only for a SET_INFOMEM chunk that starts at offset
 * 0 or 128, and after every chunk copies the dump back over the config bytes
 * (DEV-1562). Calibration sent in a chunk that starts anywhere else is
 * reverted, and the chunk is still ACKed. With the 64-byte BLE chunks this
 * client used to send, the chunk at 64 left the gyro block (55-75) half old
 * and the mag (76-96) and wide-range accel (97-117) blocks old. The firmware
 * fix only reaches units that update; whole pages protect the rest (DEV-1564).
 *
 * The 64-byte BLE default cited DEV-802, but that was a Verisense receive
 * buffer (102 bytes), not a Shimmer3/3R limit. This firmware takes 128-byte
 * payloads for both commands (`MAX_COMMAND_ARG_SIZE` 131, plus the opcode), the
 * IF820 negotiates a 517-byte ATT MTU so the 132-byte command is one write,
 * and a 128-byte page written over BLE stored exactly on a Shimmer3R on
 * v1.01.027 (unit 5307, IF820 v1.4.16.16).
 *
 * Through this client and a browser's Web Bluetooth (headless Chrome, the
 * same unit and firmware), the default sent three 132-byte GATT writes at 0,
 * 128 and 256, and every calibration block read back exactly, in the config
 * bytes and in the dump. `chunkBytes: 64` on the same link reproduced the
 * DEV-1562 mix.
 *
 * HARDWARE-VERIFY: nothing has tried an RN4678 Shimmer3 over BLE or an IF820
 * test build.
 */
const INFOMEM_WRITE_CHUNK_BYTES = INFOMEM_PAGE_SIZE;

/**
 * Bytes per calibration-dump READ. Reads are safe at the firmware's full 128
 * regardless of transport — the reply is reassembled across notifications by
 * `_readLengthPrefixedResponse`, and the size limit that motivates the smaller
 * BLE write chunk is a limit on what the device can receive, not on what it can
 * send. `ShimCalib_ramRead` caps a request at 128
 * (`Calibration/shimmer_calibration.c:372-380`).
 */
const CALIB_DUMP_CHUNK_BYTES = 128;

// ---------------------------------------------------------------------------
// Inquiry response layout
// ---------------------------------------------------------------------------

/**
 * Where an inquiry response's channel count sits, and how long its header is,
 * both opcode included, for the device that answered.
 *
 * The header is `[opcode][samplingRateTicks:2][config][numChannels][bufferSize]`,
 * matching the `INQUIRY_COMMAND` case of `ShimBt_processCmd`
 * (`log-and-stream-common/Comms/shimmer_bt_uart.c`). The config word is the
 * one part whose width differs: 7 bytes on a Shimmer3R, so the header is 12
 * bytes, and 4 on a Shimmer3, so it is 9 (`inquiryNumChannelsOffset`).
 *
 * The full response is `headerBytes + numChannels` bytes — 18 for a typical
 * six-channel Shimmer3R configuration. Unlike every other multi-byte response
 * it carries **no length byte**, so its size is only knowable after the header
 * has arrived, which is why it needs a reader of its own rather than
 * {@link Shimmer3RClient._readLengthPrefixedResponse}. The channel count is the
 * one byte that has to be in hand before the total length can be computed.
 */
function inquiryResponseLayout(generation: ShimmerGeneration): {
  numChannelsOffset: number;
  headerBytes: number;
} {
  const numChannelsOffset = inquiryNumChannelsOffset(generation);
  return { numChannelsOffset, headerBytes: numChannelsOffset + 2 };
}

// ---------------------------------------------------------------------------
// Stream alignment acquisition
// ---------------------------------------------------------------------------

/**
 * How many frame intervals a timestamp step may span and still be accepted as
 * evidence of correct alignment.
 *
 * The stream parser locks on by finding a preamble one frame apart, but a frame
 * layout is periodic: a channel resting at zero puts a `0x00` at a fixed offset
 * in every frame, so a *wrong* offset can satisfy that check on every frame of
 * the session. The timestamp step is what separates the two — at the true
 * alignment it is one sampling interval, while a shifted view reads data bytes
 * as a timestamp and steps by something else.
 *
 * Deliberately small. A misalignment by a whole byte multiplies the apparent
 * step by 256, which is an exact multiple of the interval, so accepting any
 * multiple would accept the very alignment this exists to reject. A few
 * intervals is enough to tolerate frames genuinely dropped by the link while
 * the parser is acquiring.
 */
const STREAM_ALIGN_MAX_SKIP = 4;

/** Fractional tolerance on that comparison, for jitter in the device clock. */
const STREAM_ALIGN_TICK_TOLERANCE = 0.1;

/**
 * Candidates the timestamp check may reject before it stands down.
 *
 * The check compares against the rate the inquiry reported, so it is only as
 * good as that agreeing with what the device is actually sending. If it does
 * not, every candidate is rejected and the stream yields NOTHING - which is a
 * worse failure than the misalignment the check exists to prevent, because at
 * least misaligned data is visibly wrong. After this many rejections the
 * lenient double-preamble lock is accepted instead, and the reason is logged.
 */
const STREAM_ALIGN_MAX_REJECTS = 256;

/**
 * Longest a frame interval can be: one second of device ticks.
 *
 * Not a guess. The driver clamps the sampling rate to at least 1 Hz
 * (`ShimmerDevice.correctSamplingRate`) and the firmware stores it as a divider
 * of the same 32768 Hz clock, so no valid configuration steps further than this
 * between frames.
 *
 * Its value is that it needs no rate from anywhere. A stream locked to the
 * wrong byte offset reads its "timestamp" out of neighbouring payload bytes,
 * and those produce steps in the millions - a bench capture of exactly that
 * gave a rock-steady 4194304 - so a bound this loose still rejects them
 * outright. That matters most where the reported rate is unusable, because
 * that is where nothing else is checking.
 */
const STREAM_MAX_FRAME_TICKS = 32768;

/**
 * How long the link must stay quiet after a data-rate test's stop before its
 * end is checked for the stop's ACK packet - `0xFF`, plus the CRC trailer when a
 * link CRC is on - in a position the stream's structure rules out as test data
 * (see `_dataRateStopAckEndsStream`). The ACK follows the last test byte within
 * milliseconds (bench: 22 ms after the stop, classic SPP), so this only has to
 * outlast the gap between two arrivals.
 */
const DATA_RATE_STOP_ACK_QUIET_MS = 50;

/**
 * Raw bytes kept from the end of a data-rate test stream: the stop's ACK packet
 * (up to 3 bytes with a 2-byte CRC), a cut packet (up to 4) and the two
 * complete packets before it (10) that fix the alignment, with room to spare.
 */
const DATA_RATE_TAIL_BYTES = 24;

/**
 * The longest a stop waits for its own ACK before it hands the link back to
 * commands anyway ({@link Shimmer3RClient} `_drainStreamTail`), and how often
 * it looks for a link reset meanwhile. The same cap as the Shimmer3 client's
 * stop. On a bench Shimmer3R the last packet, the stop's ACK and the status
 * push that closes a log all arrived within 200 ms of the stop, over classic
 * Bluetooth and BLE. Until 0.5.45 the stop ended once the link had been quiet
 * for 300 ms instead (DEV-1693).
 */
const STOP_DRAIN_MAX_MS = 3000;
const STOP_DRAIN_POLL_MS = 50;

/**
 * The payload of GET_VBATT's reply, `[0x8A][0x94][adc lo][adc hi][charger]`:
 * the firmware's `BattStatusRaw` (`Battery/shimmer_battery.h`).
 */
const VBATT_PAYLOAD_BYTES = 3;

// ---------------------------------------------------------------------------
// Stray-ACK tolerance
// ---------------------------------------------------------------------------

/**
 * A control message with a leading ACK byte stepped over, so a waiter matches
 * on the opcode the firmware composed rather than on framing sitting in front
 * of it.
 *
 * Needed because `_expectingAck` is a COUNT, not a queue: any ACK satisfies any
 * outstanding expectation. The two stop commands write without registering one
 * ({@link Shimmer3RClient.stopStreaming},
 * {@link Shimmer3RClient.stopStreamingAndLogging}) and yet the firmware ACKs
 * them, so a host that asks for something straight after a stop has that stray
 * ACK counted as its own command's — and its command's REAL reply then arrives
 * with the count already back at zero, unconsumed by the ACK branch of
 * {@link Shimmer3RClient._handleFramedChunk}. Over BLE the module packs that
 * reply in behind its own ACK, so what reaches the waiters is
 * `[0xFF][0x8A][0x71]…` with the ACK still on the front. A waiter that matches
 * at offset 0 alone misses it and times out on a reply that did arrive.
 *
 * Stepping over the byte here, rather than balancing the count by waiting for
 * the stop's ACK at the stop, is what keeps that deliberate no-ACK-wait intact
 * — see {@link Shimmer3RClient.stopStreaming} for why waiting there is the
 * worse trade. It costs nothing when the count was right all along: no message
 * the firmware composes begins with an ACK of its own, and a lone ACK is left
 * alone so the waiters go on ignoring it.
 *
 * A byte stream does not strictly need this — `_extractUnframedMessages` has
 * already split the ACK into its own message — but it is applied on both paths
 * so the two transports agree on what a waiter accepts.
 */
function withoutLeadingAck(msg: Uint8Array): Uint8Array {
  return msg.length > 1 && msg[0] === OPCODES.ACK_COMMAND_PROCESSED ? msg.subarray(1) : msg;
}

/**
 * The sensor refused to start an SD log: it NACKed START_LOGGING_COMMAND (0x92)
 * or START_SDBT_COMMAND (0x70).
 *
 * The firmware starts a log only when the sensor is undocked, off USB power,
 * has a card with no file error and has logging on in configuration byte 232
 * (`ShimSens_checkStartLoggingConditions`). Firmware released so far ACKs a
 * start it cannot carry out and does nothing (START_SDBT then streams alone),
 * so there this error never comes and the status bits are what tell. Firmware
 * with FEATURE_LOG_START_NACK NACKs such a start instead, for a connection that
 * opted in ({@link Shimmer3RClient.setLogStartNack}, at connect by default),
 * and starts nothing, not even the stream.
 */
export class LogStartRefusedError extends Error {
  constructor(readonly command: 'START_LOGGING' | 'START_SDBT') {
    super(
      `The sensor refused to start an SD log (${command} NACKed). It logs only when undocked, ` +
        'off USB power, with an SD card and no SD file error, and with logging turned on in its ' +
        'configuration.',
    );
    this.name = 'LogStartRefusedError';
  }
}

/** A NACK of a log start as {@link LogStartRefusedError}; anything else as it was. */
function asLogStartRefusal(e: unknown, command: LogStartRefusedError['command']): unknown {
  return e instanceof Error && e.message === 'NACK received'
    ? new LogStartRefusedError(command)
    : e;
}

/** True for an ACK (0xFF) or a NACK (0xFE): every reply to a command starts with one. */
function isAckOrNack(b: number | undefined): boolean {
  return b === OPCODES.ACK_COMMAND_PROCESSED || b === OPCODES.NACK_COMMAND_PROCESSED;
}

/** A firmware version as the release tags spell it, e.g. `v1.00.011`. */
function firmwareTag(major: number, minor: number, internal: number): string {
  return `v${major}.${String(minor).padStart(2, '0')}.${String(internal).padStart(3, '0')}`;
}

/**
 * How long {@link Shimmer3RClient.supportsAudio} waits for the audio status
 * probe's ACK. Firmware with audio answers at once; firmware without it never
 * does, so this is what the probe costs there, once per link.
 */
const AUDIO_PROBE_TIMEOUT_MS = 1000;

/** {@link Shimmer3RClient.setCrcMode}'s refusal while a stream is running. */
const CRC_CHANGE_MID_STREAM =
  'Cannot change the CRC mode while streaming: it would move every frame boundary.';

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

type StreamSchema = StreamSchemaBase;

/** The SD command awaiting its response: the single slot `_sdCommand` fills. */
interface SdExpectation {
  opcode: number;
  resolve: (body: Uint8Array) => void;
  reject: (err: Error) => void;
}

/** {@link Shimmer3RClient.idleKeepAliveMs}, refused when it is not a time. */
function checkedKeepAliveMs(ms: number): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`idleKeepAliveMs must be 0 or more milliseconds, not ${String(ms)}`);
  }
  return ms;
}

// ---------------------------------------------------------------------------
// Constructor options
// ---------------------------------------------------------------------------

export interface Shimmer3RClientOptions extends ShimmerClientOptions {
  /** BLE service UUID override (default: Shimmer3R service UUID). */
  serviceUUID?: string;
  /** Write characteristic UUID override. */
  rxUUID?: string;
  /** Notify characteristic UUID override. */
  txUUID?: string;
  /**
   * Force a specific timestamp width.
   * Shimmer3R firmware ≥ v1.0.22 uses 24-bit timestamps.
   * @default 'u24'
   */
  timestampFmt?: TimestampFmt;
  /**
   * Inject a transport (byte pipe) instead of the default Web Bluetooth one. Lets
   * non-browser runtimes (React Native, Bluetooth Classic) or tests drive the
   * client. When omitted, `connect()` builds a {@link WebBluetoothTransport} over
   * the configured service/characteristic UUIDs, so browser usage is unchanged.
   */
  transport?: ShimmerTransport;
  /**
   * Emit calibrated (`'cal'`) inertial channel values alongside the raw ones.
   * Default true. Set false to keep the pre-calibration behaviour (raw only).
   */
  emitCalibratedInertial?: boolean;
  /**
   * Extra GATT services to grant at `requestDevice` time, on top of the
   * Shimmer3R service and the Bluetooth module's OTA update services
   * ({@link IF820_OTA_SERVICE_UUIDS}), which are always requested so that
   * {@link Shimmer3RClient.updateBtModuleFirmware} can run on the existing
   * connection. Web Bluetooth only lets a page reach services listed here.
   */
  optionalServices?: string[];
  /**
   * How long a byte-stream link (Web Serial: Bluetooth Classic, or USB) may
   * carry nothing before the client sends a command to keep it awake, in ms.
   * 0 turns the keep-alive off. Never used over BLE. Default
   * {@link BYTE_STREAM_LINK}.KEEP_ALIVE_IDLE_MS (5000). See
   * {@link Shimmer3RClient.idleKeepAliveMs}.
   */
  idleKeepAliveMs?: number;
  /**
   * A classic Shimmer3's IMU generation, when the host knows it: `'old'`
   * (LSM303DLHC) or `'new'` (LSM303AHTR). It wins over what
   * {@link Shimmer3RClient.readSrBoard} reads, as `Shimmer3ClientOptions`'s
   * option of the same name does. Ignored on a Shimmer3R, which has one IMU.
   *
   * Usually left out: reading the board decides it (see
   * {@link Shimmer3RClient.imuGeneration}).
   */
  imuGeneration?: Shimmer3ImuGeneration;
  /**
   * Ask the firmware, on every connect, to NACK a log start it cannot carry
   * out (SET_FEATURE / FEATURE_LOG_START_NACK, DEV-1701), so that
   * {@link Shimmer3RClient.startLogging} and
   * {@link Shimmer3RClient.startStreamingAndLogging} throw
   * {@link LogStartRefusedError} instead of resolving on a start that did
   * nothing. Default true. See {@link Shimmer3RClient.setLogStartNack}.
   */
  logStartNack?: boolean;
}

// ---------------------------------------------------------------------------
// Shimmer3RClient
// ---------------------------------------------------------------------------

/**
 * Web Bluetooth client for the Shimmer3R sensor platform.
 *
 * Implements the ACK-first command flow used by Shimmer3R firmware ≥ v1.0.22:
 * every configuration command awaits an ACK (0xFF) before resolving.
 * Streaming data frames are framed with a DATA preamble (0x00).
 *
 * @example
 * ```ts
 * const client = new Shimmer3RClient({ timestampFmt: 'u24', debug: true });
 * client.onStatus = (msg) => console.log(msg);
 * client.onStreamFrame = (oc) => {
 *   const gz = oc.get('GYRO_Z', 'raw')?.value;
 *   console.log('gz =', gz);
 * };
 *
 * await client.connect();
 * await client.setSamplingRate(51.2);
 * await client.setSensors(SensorBitmapShimmer3.SENSOR_GYRO);
 * await client.startStreaming();
 * ```
 */
export class Shimmer3RClient extends BaseShimmerClient {
  // BLE UUIDs (used to build the default Web Bluetooth transport)
  private serviceUUID: string;
  private rxUUID: string;
  private txUUID: string;

  /**
   * The selected `BluetoothDevice` when connected over the default Web Bluetooth
   * transport; `null` for injected transports (React Native / loopback).
   */
  device: BluetoothDevice | null = null;

  // Transport (byte pipe). Injected via options/connect, or a WebBluetoothTransport by default.
  private _injectedTransport: ShimmerTransport | null = null;
  private readonly _extraOptionalServices: string[];
  private _transport: ShimmerTransport | null = null;
  private _notifyUnsub: Unsubscribe | null = null;
  private _disconnectUnsub: Unsubscribe | null = null;

  // Protocol state
  private _rxBuf: Uint8Array = new Uint8Array(0);
  private readonly _temps = new HandlerSet<Uint8Array>((e) => this._log('temp handler error', e));
  private schema: StreamSchema | null = null;
  private forceTimestampFmt: TimestampFmt;
  private _lastAckRemainder: Uint8Array | null = null;
  private _expectingAck = 0;
  private _streaming = false;
  private _lastTs = 0;

  /**
   * Whether the stream parser has confirmed its frame alignment against the
   * device clock. False until a candidate passes the timestamp-step check, and
   * cleared again whenever the buffer stops looking frame-aligned, so a
   * re-acquisition is held to the same evidence as the first one.
   */
  private _streamAligned = false;
  /**
   * True from when the stream plane opens until the parser first decodes a
   * packet or drops a byte: until then the buffer starts where the stream
   * started, which is a packet boundary too. Used only to find a stop's ACK
   * sent before any packet ({@link _parseBySchema}).
   */
  private _streamPristine = false;
  /** Set by {@link _streamRepliesLength}: the run it measured ends at a stop's ACK. */
  private _repliesReachStopAck = false;

  /**
   * CRC bytes the firmware is appending to every message, 0 when off.
   *
   * Host-side mirror of the firmware's `btCrcMode`. There is no command to read
   * it back, so this tracks what {@link setCrcMode} last set.
   *
   * Reset to off wherever a link begins or ends, by
   * {@link _resetLinkProtocolState}, as the firmware resets its own on every
   * disconnect (`Comms/shimmer_bt_uart.c:2624`). Off is still assumed rather
   * than known: old Shimmer3 firmware, or a link the firmware never saw drop,
   * can start a link with the device's CRC on (see `CRC_MODE.OFF`), and off is
   * the direction that fails safe. The host's standing request lives in
   * {@link _desiredCrcMode} and is re-established on connect.
   */
  private _crcMode: CrcMode = CRC_MODE.OFF;

  /**
   * True while {@link runDataRateTest} owns the link. Every received chunk then
   * goes to the test's byte counter and nowhere else, except an ACK that a
   * command is waiting for, which still takes the normal path so the start and
   * stop ACKs are recognised.
   *
   * Without this, a framed transport (BLE) delivered the test stream exactly as
   * the module cut it into notifications, and since the counter's high bytes
   * are 0x00 most notifications started with the DATA_PACKET opcode. Once a
   * stream schema existed they were handed to the stream aligner: it flooded
   * "Frame timing does not match" (about 130 times in a 5 s test on the bench)
   * and could deliver test bytes to onStreamFrame as samples. A reframed link -
   * classic, or BLE with a link CRC on - was never affected, because there the
   * framer hands over whole 0xA5 test packets.
   *
   * It belongs to the link the test started on: {@link _resetLinkProtocolState}
   * clears it, so a reconnect is never diverted by a test from the old link.
   */
  private _dataRateTestActive = false;

  /**
   * When the last byte arrived while a data-rate test owned the link. The test
   * hands the link back only once this has gone quiet: see
   * {@link runDataRateTest}. Kept at the transport entry,
   * {@link _handleNotify}, so it sees every byte, including those a reframing
   * accumulator is still holding.
   */
  private _dataRateTestLastRxAt = 0;

  /**
   * Chunks received while a data-rate test owned the link. The stop's ACK wait
   * asks whether this has moved since the stop went out, rather than comparing
   * arrival times: `Date.now()` counts whole milliseconds, and the ACK can land
   * in the one the stop was sent in.
   */
  private _dataRateTestRxCount = 0;

  /**
   * The last {@link DATA_RATE_TAIL_BYTES} raw bytes received while a data-rate
   * test owned the link, CRC trailers included. Enough to see the stream's last
   * test packets and the stop's ACK packet behind them: see
   * {@link _dataRateStopAckEndsStream}.
   */
  private _dataRateTestTail: number[] = [];

  /**
   * Bumped by every {@link _resetLinkProtocolState}, so work that outlives a
   * link - a data-rate test waiting out its duration - can tell the link it
   * started on is gone.
   */
  private _linkGeneration = 0;

  /** How to fail each waiter registered by {@link _onLinkTemp}, until it settles. */
  private readonly _linkWaiters = new Set<() => void>();

  /** Candidate alignments the timestamp check has rejected since the last lock. */
  private _streamAlignRejects = 0;

  /** Frames whose CRC failed since streaming last started. */
  private _crcFailures = 0;

  /**
   * CRC mode to (re-)establish on connect.
   *
   * Kept across a disconnect precisely because the device does not keep it: a
   * host that asked for a CRC once means it for the next link too, and the
   * firmware clears its own mode on every disconnect
   * (`Comms/shimmer_bt_uart.c:2624`), apart from the exceptions listed under
   * `CRC_MODE.OFF`. {@link _crcMode} tracks what the device is actually doing;
   * this tracks what was asked for.
   */
  private _desiredCrcMode: CrcMode = CRC_MODE.OFF;
  /** True while the active transport is a byte stream with no message framing. */
  private _unframed = false;
  /**
   * True once this link has asked for event record frames
   * ({@link setEventStream}), and from then on until the link ends: a frame
   * queued before an opt-out still arrives after it. While set, inbound bytes
   * are re-framed even over BLE with no CRC ({@link _reframing}).
   */
  private _eventFramesPossible = false;
  /** {@link Shimmer3RClientOptions.logStartNack}: opt in at every connect. */
  private readonly _wantLogStartNack: boolean;
  /**
   * Whether this link is opted in to the refused-log-start NACK: true once the
   * firmware ACKed `[0xB7][4][1]`, false when it was not asked, NACKed it or
   * was opted out. The firmware clears it on connect and disconnect.
   */
  private _logStartNack = false;
  /** Re-framing accumulator, used only while {@link _reframing}. */
  private _ctrlBuf: Uint8Array = new Uint8Array(0);
  /** A stop's drain of the stream tail, while one runs; commands wait for it. */
  private _streamTailDrain: Promise<void> | null = null;
  /**
   * Set only for the last parse of a stream tail whose stop's ACK never came
   * ({@link _drainStreamTail}). Nothing more is coming, so a reply that ends
   * the buffer ends the transmission, which is as good as the next packet's
   * preamble for telling where it stops.
   */
  private _streamTailQuiet = false;
  /**
   * Where a stop's ACK stands ({@link _stopStreamPlane}): `awaited` from just
   * before the stop is written, `taken` once the stream parser has found it at
   * a packet boundary, until {@link _endStreamAtStopAck} ends the stream plane
   * there. `none` otherwise. See {@link _stopAckDue} for which ACK is the
   * stop's.
   */
  private _stopAck: 'none' | 'awaited' | 'taken' = 'none';
  /** Wakes {@link _drainStreamTail} when the stop's ACK has ended the stream plane. */
  private _stopAckWake: (() => void) | null = null;
  /**
   * ACKs owed, while streaming, to commands written without waiting for one
   * ({@link toggleLed}). The firmware answers commands in order, so the next
   * ACKs between packets are theirs, and one of them must not be taken for a
   * stop's that follows them.
   */
  private _streamUnclaimedAcks = 0;
  /**
   * How many bytes a STATUS_RESPONSE payload carries: 2 on a Shimmer3R running
   * LogAndStream v1.00.024 or later, 1 on anything else
   * ({@link statusPayloadBytesFor}). `null` until the versions that decide it
   * have been read: the hardware version, and on a Shimmer3R the firmware
   * version too. {@link _settleStatusWidth} sets it as each read lands.
   *
   * Handed to the framer, through {@link _frameLength} only, so a byte stream
   * splits the message in the right place. While it is `null` the framer sizes
   * a status from the byte after it instead of assuming a width.
   */
  private _statusPayloadBytes: 1 | 2 | null = null;
  /**
   * What {@link supportsAudio} learnt on this link: `null` until it has asked.
   * Cleared with the version caches at connect, since a reconnect may reach a
   * different sensor.
   */
  private _audioSupport: boolean | null = null;
  /**
   * The version reads {@link getStatus} has in flight to learn
   * {@link _statusPayloadBytes}, shared so that status reads made together
   * read the versions once. Resolves to why they failed, or `null`. Cleared
   * when they settle, so the next status read tries again after a failure,
   * and with the version caches at connect.
   */
  private _statusWidthReads: Promise<Error | null> | null = null;
  /**
   * Non-zero while a {@link getStatus} round trip is outstanding, so its answer
   * is not also reported as an unsolicited push. Counted rather than flagged:
   * two callers may be awaiting at once.
   */
  private _statusReadsInFlight = 0;

  /** See {@link idleKeepAliveMs}. */
  private _idleKeepAliveMs: number;
  /**
   * The link the keep-alive watches: set by {@link connect} on a byte-stream
   * link and cleared with the rest of the link's state, so a timer left from
   * an earlier link never fires on the next one.
   */
  private _keepAliveLink: number | null = null;
  /** The keep-alive's next look at the link, while one is scheduled. */
  private _keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The keep-alive's command while it is in flight. Every other command waits
   * for it ({@link _keepAliveIdle}) before it is counted or written, so the two
   * never share the link. Never rejects.
   */
  private _keepAliveRun: Promise<void> | null = null;
  /** When the link last carried a byte, either way: `Date.now()`. */
  private _lastLinkActivityAt = 0;
  /**
   * The last status this link reported, as its raw bytes joined, from a push,
   * {@link getStatus} or the keep-alive; `null` until it reports one. The
   * keep-alive compares against it: see {@link _keepLinkAwake}.
   */
  private _lastStatusKey: string | null = null;
  /**
   * Whether the sensor is logging to its SD card, as far as this link has
   * heard: from a log start or stop it sent, or the `sdLogging` bit of the
   * last status. The keep-alive stays quiet while it is set.
   */
  private _deviceLogging = false;

  /**
   * The in-flight factory-test capture, or null when none is running.
   *
   * Non-null for the whole time the link is unusable — from the write until the
   * report ends, INCLUDING the drain after a cancelled or timed-out run, because
   * the firmware has no abort command and keeps printing regardless. Every
   * command write is refused while it is set; see {@link runFactoryTest}.
   */
  private _factoryTest: FactoryTestCapture | null = null;

  /**
   * How many status payload bytes a STATUS_RESPONSE must carry before it is
   * worth parsing.
   *
   * Once the versions have settled {@link _statusPayloadBytes}, it is a
   * contract — the firmware sends exactly that many — so a shorter message is
   * a truncated one, not a shorter status. Parsing it anyway would report
   * `usbPluggedIn: null`, which means "this firmware has no such field" and NOT
   * "the byte did not arrive"; the caller cannot tell those apart, so the
   * shorter message must not be surfaced as a status at all.
   *
   * Until then one byte is enough. The hardware version alone does not settle
   * it: a Shimmer3R on LogAndStream v1.00.023 or earlier sends one byte too, so
   * demanding two from every Shimmer3R timed out on those releases' replies
   * and dropped their pushes.
   */
  private get _minStatusPayloadBytes(): 1 | 2 {
    return this._statusPayloadBytes ?? 1;
  }

  // Cached device configuration
  enabledSensors = 0x000000;
  samplingRateHz = 0;
  gsrRangeSetting = 0;
  ExpPower = 0;

  /**
   * Inertial-sensor hardware ranges, refreshed from each inquiry's config word.
   * Used to select the default calibration for streaming inertial channels.
   *
   * Read with the meanings of the device that answered ({@link generation}).
   * On a classic Shimmer3 `wrAccel` is the LSM303 accel, `gyro` the MPU9x50
   * gyro, `mag` the LSM303 mag, and the other three are 0, as
   * `Shimmer3Client.imuRanges` has them (DEV-1515).
   */
  imuRanges: StreamingImuRanges = {
    lnAccel: 0,
    wrAccel: 0,
    gyro: 0,
    mag: 0,
    altAccel: 0,
    altMag: 0,
  };
  /** When false, inertial channels are emitted raw-only (no `'cal'` field). Default true. */
  emitCalibratedInertial = true;

  /**
   * Whether the gyro on-the-fly offset calibration runs while streaming — the
   * Java driver's `GyroOnTheFlyCalModule`, which Consensys runs when
   * derived-sensor bit 29 (`GYRO_ON_THE_FLY_CAL`) is set. While the sensor lies
   * still, the mean of the last round(fs) raw gyro samples replaces the gyro
   * offset (`devices/calibration/gyroOnTheFly.ts`).
   *
   * Set from the configuration whenever {@link readInfoMemConfig} reads it or
   * {@link writeInfoMemConfig} writes it, and a host may set it itself.
   * Turning it off drops every estimate, so the stored offset is back in force
   * from the next sample.
   */
  get gyroOnTheFlyCal(): boolean {
    return this._gyroOnTheFlyEnabled;
  }
  set gyroOnTheFlyCal(on: boolean) {
    if (!on) this._gyroOnTheFly.reset();
    this._gyroOnTheFlyEnabled = on;
  }
  private _gyroOnTheFlyEnabled = false;
  private readonly _gyroOnTheFly = new GyroOnTheFlyCal();
  /**
   * The kinematic calibration actually applied to each streamed inertial group:
   * whichever of the dump and the per-sensor commands won, at the range now
   * configured. Recomputed by {@link _reselectDeviceCalibrations}; a group
   * absent here streams against its range-selected default.
   */
  private _deviceCalibrations: Partial<Record<InertialGroup, KinematicCalibration>> = {};

  /**
   * Every usable block from the calibration dump, by group and range
   * ({@link applyCalibDump}). Kept whole rather than flattened because the
   * configured range changes while a host is connected, and the dump covers
   * ranges that are not currently selected.
   */
  private _dumpCalibrations: DumpCalibrationsByGroup = {};

  /**
   * The dump {@link applyCalibDump} adopted, and the IMU family its blocks
   * were sorted into groups for. A dump names its blocks by sensor ID, and the
   * IDs differ between families, so if the family changes afterwards (a
   * version or board read that lands later) {@link _reselectDeviceCalibrations}
   * sorts it again.
   */
  private _adoptedDump: { dump: CalibDump; family: ImuFamily } | null = null;

  /**
   * Whether this link has already warned that a Shimmer3's low-noise accel
   * calibration is the pre-2025 KXTC9-2050 default (DEV-1528): once per link,
   * however often the calibration is re-picked.
   */
  private _staleLnAccelWarned = false;

  /** `imuGeneration` as the caller gave it; it wins over a board read. */
  private readonly _imuGenerationOption: Shimmer3ImuGeneration | undefined;

  /**
   * What {@link readSrBoard} last read on this link (`board` is null for a
   * blank id page), or null when it has not been read. Kept as read rather
   * than as a generation, so that the version read may land before it or
   * after.
   */
  private _srBoardRead: { board: ShimmerSrBoard | null } | null = null;

  /**
   * Blocks fetched by {@link readCalibration}, with the range each was read at.
   *
   * The per-sensor commands answer for the *currently configured* range only
   * and do not say which that was, so the range in force at read time is
   * recorded with them. Once a range setter runs, a block read at the old range
   * no longer describes the sensor and is dropped rather than misapplied.
   */
  private _btCommandCalibrations: Partial<
    Record<InertialGroup, { cal: KinematicCalibration; range: number }>
  > = {};

  /**
   * Both ExG chips' register banks, when a host has read them. The millivolt
   * conversion needs the PGA gain and the reference voltage out of these; with
   * `null` the chip defaults are assumed (gain 6, 2.42 V).
   */
  private _exgBanks: ExgBanks | null = null;

  /** Where {@link _exgBanks} came from, for {@link calibrationInfo}. */
  private _exgBanksSource: 'device' | 'infomem' | null = null;

  /**
   * The fitted pressure part and its factory trim
   * ({@link readPressureCalibration}). Without it PRESSURE and TEMPERATURE
   * stream raw-only — a Bosch compensation against a blank block returns a
   * confident, wrong pressure.
   */
  private _pressureCalibration: PressureCalibration | null = null;

  /**
   * Configured pressure oversampling, 0-3, from the inquiry's config word.
   * Only the BMP180 uses it, and there it is part of the pressure maths rather
   * than a scale applied afterwards.
   */
  pressureOversampling = 0;

  /**
   * Unwraps the sample counter and, once anchored, places every sample on a
   * wall clock. See `core/StreamTimeline.ts`.
   *
   * On a Shimmer3R the anchor is exact: the packet timestamp is the low 24 bits
   * of the same counter `GET_RWC` reads, so one clock reading pins the whole
   * stream to the tick.
   *
   * Constructed at 24 bits, which is what a Shimmer3R sends; the width is set
   * again from `timestampFmt` at every stream start, because that option can
   * ask for the 16-bit format.
   */
  private _timeline = new StreamTimeline({ timestampBits: 24 });

  /**
   * Holds a stream's first frames while an estimated anchor settles: only a
   * Shimmer3 (`generation === 'shimmer3'`) after {@link getRtcTime}, whose
   * stream is placed by its fastest packet in the first half-second
   * (DEV-1646). A Shimmer3R's exact anchor and a host anchor never settle, so
   * their frames go straight through. See {@link SettlingHold}.
   */
  private _streamHold = new SettlingHold<ObjectCluster>(
    this._timeline,
    (oc, shiftMs) => this._giveStreamFrame(oc, shiftMs),
    { onError: (e) => this._log('onStreamFrame handler error (held frames)', e) },
  );

  /** When each byte in {@link _rxBuf} arrived, so a packet is timed by its arrival. */
  private readonly _rxArrivals = new ArrivalLog();

  /**
   * Whether {@link startStreaming} reads the real-world clock first, to place
   * samples on a wall clock. Default true; one round trip.
   */
  anchorStreamClock = true;

  /** Minimum valid GSR conductance in µS (below this, connectivity = "Disconnected"). */
  readonly LIMIT_MIN_VALID_USIEMENS = 0.03;

  // Callbacks
  onInquiry:
    ((info: ReturnType<Shimmer3RClient['_interpretInquiryResponseShimmer3R']>) => void) | null =
    null;
  onExpPowerChanged: ((expPower: number) => void) | null = null;

  /**
   * Invoked for a STATUS_RESPONSE the host did not ask for. The firmware pushes
   * one whenever docking, SD logging, streaming or the USB rail changes
   * (`ShimBt_instreamStatusRespSend`, log-and-stream-common
   * `Comms/shimmer_bt_uart.c:2445-2469`), so this is how a host learns the user
   * pressed the button or seated the sensor in a dock.
   *
   * The answer to a {@link getStatus} call is NOT delivered here — that would
   * report every state twice.
   *
   * Once the status length is known, a push whose payload is short of it is
   * dropped (with a debug log) rather than parsed. So `usbPluggedIn: null` here
   * means "a Shimmer3, or a Shimmer3R on LogAndStream before v1.00.024, neither
   * of which sends the field", never "the byte went missing". The length
   * follows from the hardware and firmware versions, read by
   * {@link readDeviceVersion} and {@link readFwVersion}, or by
   * {@link getStatus}, which reads them itself. Until both are known a
   * one-byte push is reported as it is, because it may be complete.
   *
   * **While streaming too.** The firmware queues a push between two packets, and
   * the stream parser takes it there once it knows the status length (the
   * versions are read at connect): with a link CRC it is checked by the CRC,
   * without one by the packet that follows it. So a host sees SD logging,
   * docking and the audio bits change during a stream as it does when idle. A
   * push that lands while the parser is still finding the packet boundary, at
   * the start of a stream, can still be lost.
   */
  onDeviceStatus: ((status: Shimmer3DeviceStatus) => void) | null = null;

  /**
   * Invoked for each event channel record the device streams: a button press
   * or release, a TTL edge, lost edges, and first the inputs' state at the
   * opt-in (DEV-971; log-and-stream-common
   * `docs/SHIMMER3_BT_COMMUNICATION_PROTOCOL.md` §7.15).
   *
   * Nothing arrives until {@link setEventStream} opts this connection in. Each
   * frame carries its own CRC and is delivered only once it checks out, whether
   * it arrives idle or between stream data packets. Frames can arrive after
   * packets sampled later than their edge, so order by `ticks`, whose low 24
   * bits line up with a packet's timestamp.
   *
   * HARDWARE-VERIFY: built from the firmware source and its doc's example
   * frame; no device has streamed a record to this client yet.
   */
  onEventRecord: ((record: EventRecord) => void) | null = null;

  /**
   * Invoked whenever {@link factoryTestState} changes, synchronously. A host uses
   * it to hold its own "the link is busy" gate through the whole run — including
   * the `draining` phase after a cancel, when the sensor is still printing and no
   * other command will be accepted.
   */
  onFactoryTestStateChange: ((state: FactoryTestState) => void) | null = null;

  constructor(opts: Shimmer3RClientOptions = {}) {
    super(opts);
    this.serviceUUID = opts.serviceUUID ?? SHIMMER3R_DEFAULTS.SERVICE_UUID;
    this.rxUUID = opts.rxUUID ?? SHIMMER3R_DEFAULTS.CHAR_RX_UUID;
    this.txUUID = opts.txUUID ?? SHIMMER3R_DEFAULTS.CHAR_TX_UUID;
    this.forceTimestampFmt = opts.timestampFmt ?? 'u24';
    this._injectedTransport = opts.transport ?? null;
    this.emitCalibratedInertial = opts.emitCalibratedInertial ?? true;
    this._extraOptionalServices = opts.optionalServices ?? [];
    this._idleKeepAliveMs = checkedKeepAliveMs(
      opts.idleKeepAliveMs ?? BYTE_STREAM_LINK.KEEP_ALIVE_IDLE_MS,
    );
    this._imuGenerationOption = opts.imuGeneration;
    this._wantLogStartNack = opts.logStartNack ?? true;
  }

  /**
   * How long a byte-stream link may carry nothing before the client sends a
   * command to keep it awake, in ms; 0 means never. Default 5000
   * ({@link BYTE_STREAM_LINK}).
   *
   * A Bluetooth Classic link left quiet for a while answers its next command
   * late: about 1.8 s after 10-20 s of quiet (shimmer-host-core), and on a
   * Shimmer3 over Web Serial (DEV-1516) late enough that most battery reads a
   * minute apart timed out. So on a byte-stream link (Web Serial, whether it
   * reaches a Bluetooth Classic COM port or USB) the client reads the device's
   * status once the link has been quiet this long, as the Java driver's status
   * timer and shimmer-host-core do. Until it knows how long a status reply is,
   * it reads the hardware and firmware versions instead, which tell it. Over
   * BLE it sends nothing.
   *
   * The keep-alive stays out of everyone's way:
   *
   * - **Nothing alongside it.** It goes only while no command is in flight,
   *   and a command issued while it is in flight waits for it first.
   * - **Paused** while streaming or starting a stream, while the sensor is
   *   logging to its SD card, during an SD file transfer, the data-rate test,
   *   a factory test or a Bluetooth module update.
   * - **Silent.** It writes nothing to {@link onStatus}, and its status read
   *   is not reported on {@link onDeviceStatus} unless the status changed
   *   since the last one this link reported. A push that lands while the read
   *   is in flight is taken for its answer, or dropped, as one landing in a
   *   {@link getStatus} is; reporting a change is what keeps the news it
   *   carried, from this read or the next. That needs a status to compare
   *   with, so a push lost in the link's first status read stays lost.
   * - **Per link.** It stops when the link ends, and starts again with the
   *   next {@link connect}.
   *
   * Set it at any time; the change applies at once.
   *
   * Run on a Shimmer3 (A615, LogAndStream v1.01.009, RN4678) over Bluetooth
   * Classic, from Chrome on Windows, on 20 Nov 2026 (DEV-1516).
   *
   * HARDWARE-VERIFY: not yet run on a Shimmer3R over Bluetooth Classic, nor
   * over USB.
   *
   * @throws RangeError for a negative or non-finite value
   */
  get idleKeepAliveMs(): number {
    return this._idleKeepAliveMs;
  }

  set idleKeepAliveMs(ms: number) {
    this._idleKeepAliveMs = checkedKeepAliveMs(ms);
    this._scheduleKeepAlive();
  }

  /**
   * The name the link reported, or `null` when it reported none. Never invented.
   *
   * Read off the transport rather than off `this.device`: for a
   * {@link WebBluetoothTransport} the two are the same string (`device` returns
   * the same `BluetoothDevice` whose `name` `deviceName` reads), so preferring
   * the field buys nothing and costs correctness — it is the one source that can
   * be left over from an earlier link.
   *
   * An empty or whitespace name counts as none. A transport that reports `''`
   * has told us nothing, and both callers below need to agree on that.
   */
  private _reportedDeviceName(): string | null {
    const name = this._transport?.deviceName?.trim();
    return name ? name : null;
  }

  /**
   * Stable, non-null identifier for {@link ObjectCluster.deviceId}, which every
   * streamed frame carries.
   *
   * The generation name is the fallback because a frame must always be
   * attributable to something — and that is precisely why it must never be
   * printed as though it were a name the link supplied. Status text uses
   * {@link _reportedDeviceName} instead; keeping the two apart is the whole
   * point of there being two methods.
   */
  private _deviceId(): string {
    return this._reportedDeviceName() ?? 'Shimmer3R';
  }

  /** Build the default Web Bluetooth transport over the configured UUIDs. */
  private _makeWebTransport(): WebBluetoothTransport {
    return new WebBluetoothTransport({
      serviceUUID: this.serviceUUID,
      // Shimmer3R: the RX characteristic is the host→device write pipe; TX is the
      // device→host notify pipe. Writes are acknowledged (write-with-response),
      // matching the previous `rx.writeValue(...)` behaviour.
      writeCharUUID: this.rxUUID,
      notifyCharUUID: this.txUUID,
      // CYSPP's Unacknowledged Data characteristic (the default `txUUID`) is
      // notify-capable, so device→host payloads do not pay a confirmation
      // round trip. Fall back to the Acknowledged Data characteristic, which
      // is indicate-only, for anything that does not expose the former.
      notifyCharUUIDFallback: SHIMMER3R_DEFAULTS.CHAR_TX_ACKED_UUID,
      // Observational only - the values are surfaced and logged, not used to
      // gate writes. See WebBluetoothTransportOptions.rxFlowCharUUID.
      rxFlowCharUUID: SHIMMER3R_DEFAULTS.CHAR_RX_FLOW_UUID,
      requestDeviceOptions: {
        filters: [{ services: [this.serviceUUID] }],
        optionalServices: this.requestedOptionalServices(),
      },
      defaultWriteWithResponse: true,
      debug: this.debug,
      logTag: '[Shimmer3R:ble]',
    });
  }

  protected override _log(...args: unknown[]): void {
    if (this.debug) console.log('[Shimmer3R]', ...args);
  }

  // ---------------------------------------------------------------------------
  // Connection management
  // ---------------------------------------------------------------------------

  /**
   * Open a connection. In a browser this triggers the Web Bluetooth device
   * picker (unchanged behaviour). Pass a {@link ShimmerTransport} to drive the
   * client over a different pipe (React Native, Bluetooth Classic, tests); it
   * takes precedence over any transport supplied to the constructor.
   */
  override async connect(transport?: ShimmerTransport): Promise<void> {
    const t = transport ?? this._injectedTransport ?? this._makeWebTransport();
    this._transport = t;
    /* Before anything is read over the new link. This clears the CRC mode among
     * the rest, which matters here rather than only on teardown: a link that
     * dropped under us never cleared it, and _reestablishCrcMode's own
     * readDeviceVersion below would then be framed expecting a trailer the
     * device is not appending. Also clears the SD session counter, which
     * restarts with the connection, and the stream buffer, so bytes stranded by
     * a dropped link cannot be parsed as part of the new session's stream. */
    this._resetLinkProtocolState();
    const link = this._linkGeneration;
    // A byte-stream transport needs its message boundaries rebuilt; BLE gets
    // them from the notification boundaries and takes the untouched path.
    this._unframed = t.capabilities.framed === false;
    /* Both version caches describe the device at the far end, and the schema
     * describes its channel layout, so a reconnect - possibly to a DIFFERENT
     * sensor - must not inherit any of them. Nor anything else the old
     * device's inquiry set: it is the old device's until an inquiry here. */
    this._resetInquiredConfig();
    this._fwVersionCache = null;
    this._deviceVersionCache = null;
    // The board read, and the IMU generation it decides, are the old sensor's too.
    this._srBoardRead = null;
    this._audioSupport = null;
    this._statusPayloadBytes = null;
    this._statusWidthReads = null;
    /* `device` describes the far end exactly as the version caches do, so it
     * belongs in this reset. It is only ever ASSIGNED for a Web Bluetooth
     * transport (below) and only ever cleared in disconnect(), which a caller
     * need not call after a drop - so without this, a BLE session followed by a
     * serial reconnect left the previous peripheral here, and its name reached
     * both the connect log and every frame's deviceId. Clearing it also makes
     * the field's own docblock true for injected transports. */
    this.device = null;
    /* So do the previous transport's subscriptions. After a drop nothing else
     * removes them, and a late notification or disconnect event from that
     * transport would be taken as this link's. */
    this._notifyUnsub?.();
    this._disconnectUnsub?.();
    this._armDisconnectNotification();
    this._notifyUnsub = t.onNotify(this._handleNotify);
    this._disconnectUnsub = t.onDisconnect(this._handleTransportDisconnect);

    /*
     * Status text follows the transport rather than assuming BLE. These four
     * messages used to be emitted unconditionally, so a Classic-Bluetooth session
     * reported "GATT connected", "RX/TX obtained" and "Notifications started" -
     * none of which exist on an RFCOMM link, which has no GATT server, no
     * characteristics and no notifications.
     *
     * That is not cosmetic. Debugging a Shimmer3R that would not appear in
     * Android's Classic-Bluetooth picker, this log read as proof the button had
     * silently fallen back to BLE; only port.getInfo() reporting an SPP service
     * class showed the link was in fact correct and the words were wrong. A log
     * that misreports the mechanism costs more than one with less detail.
     */
    const overBle = t.kind === 'ble';
    this._emitStatus(overBle ? 'Requesting Bluetooth device…' : `Opening ${t.kind} link…`);
    await t.connect();
    if (t instanceof WebBluetoothTransport) this.device = t.device;
    /* Once the link is open, and only if it is still this call's: a disconnect
     * or another connect begun during t.connect() has moved the generation. */
    if (this._unframed && this._linkGeneration === link) {
      this._keepAliveLink = link;
      this._lastLinkActivityAt = Date.now();
      this._scheduleKeepAlive();
    }
    /* The name the link reported, and NO invented one where it reported none.
     * `_deviceId()` is not usable here - its fallback is the generation string,
     * which every frame needs and which read as a chooser name in this line. */
    this._emitStatus(`Selected: ${this._reportedDeviceName() ?? unnamedLink(t.kind)}`);
    if (overBle) {
      this._emitStatus('GATT connected');
      this._emitStatus('RX/TX obtained');
      this._emitStatus('Notifications started');
    } else {
      /* Naming the framing is worth a line: it is the one behavioural difference
       * between these transports inside this client, and the drain is where an
       * unframed link goes wrong. */
      this._emitStatus(
        `Connected over ${t.kind} (${this._unframed ? 'byte stream, re-framing' : 'framed'})`,
      );
    }
    await this._reestablishCrcMode();
    if (this._wantLogStartNack && this._linkGeneration === link) await this._optInLogStartNack();
  }

  /**
   * Opt this link in to the refused-log-start NACK at connect
   * ({@link setLogStartNack}). A failure is reported and the link goes on
   * without it, never thrown: a refused start is then ACKed, as it is by every
   * firmware without the feature, and the status bits still tell. A link lost
   * while the opt-in is in flight reports nothing: the disconnect has said so,
   * and there is no longer a link for a log start to be refused on.
   */
  private async _optInLogStartNack(): Promise<void> {
    const link = this._linkGeneration;
    try {
      await this.setLogStartNack(true);
    } catch (e) {
      if (this._linkGeneration !== link) return;
      this._emitStatus(
        `Could not opt in to the refused-log-start NACK (${(e as Error).message}); ` +
          'a refused log start will be ACKed.',
      );
    }
  }

  /**
   * Re-apply a CRC the caller asked for on an earlier link.
   *
   * Done here so a reconnect does not silently come back unchecked — the
   * firmware clears its mode on every disconnect, and a host that asked once
   * means it for the next link too. It also brings back into step a device
   * whose CRC was still on (see `CRC_MODE.OFF`): whatever width that device was
   * left at, the confirmed SET_CRC_COMMAND puts both ends on the same one.
   *
   * A failure is reported and left off, never thrown: the link itself is fine
   * without a CRC, and turning a working connection into a failed one over a
   * diagnostic would be the wrong trade. `_crcMode` only advances on success,
   * so the parser cannot end up expecting bytes the device is not sending.
   */
  private async _reestablishCrcMode(): Promise<void> {
    if (this._desiredCrcMode === CRC_MODE.OFF) return;
    const want = this._desiredCrcMode;
    /* setCrcMode reads the device and firmware versions first. Both caches are
     * cleared on connect, so this link is judged on its own device: one whose
     * firmware drops the CRC when sensing stops is refused here, reported
     * below, and the request is kept for the next device. Two bytes on a
     * release whose status push they would overrun turn the push's ACK prefix
     * off again first, since the firmware turned it back on at the disconnect
     * (`_turnPushAckPrefixOff`). */
    try {
      await this.setCrcMode(want);
    } catch (e) {
      this._emitStatus(
        `Could not re-enable the ${want}-byte CRC on this link (${(e as Error).message}); ` +
          `continuing without it.`,
      );
    }
  }

  /**
   * Forget everything an inquiry set: the schema and every setting read from
   * the device's config word. They describe the device at the far end, so a
   * link to the next device - perhaps a different sensor - starts from the
   * declared defaults until it inquires. An inquiry stores them before its
   * last status line, so a reconnect made from that line relies on this too.
   */
  private _resetInquiredConfig(): void {
    this.schema = null;
    this.enabledSensors = 0x000000;
    this.samplingRateHz = 0;
    this.gsrRangeSetting = 0;
    this.ExpPower = 0;
    this.imuRanges = { lnAccel: 0, wrAccel: 0, gyro: 0, mag: 0, altAccel: 0, altMag: 0 };
    this.pressureOversampling = 0;
  }

  override async disconnect(): Promise<void> {
    // Application-initiated teardown is not a fault, so `onDisconnect` stays
    // silent — including when this call is the cleanup that follows a drop.
    this._suppressDisconnectNotification();
    // Fail an in-flight capture BEFORE the transport goes: no further bytes are
    // coming, so there is nothing left to drain, and a caller awaiting the
    // report must be told rather than left on a timer for the whole budget.
    this._failFactoryTest('Disconnected while the factory self-test was running.');
    /* The link ends first, and the transport closes after, as in
       Shimmer3Client.disconnect. Closing can take a while - a BLE transport
       awaits stopNotifications - and until the link ended, an operation whose
       callback started this disconnect passed its link checks and went on as
       if the link were current. Every reset happens before the await, so a
       connect() begun during it has nothing of its own cleared afterwards. */
    const t = this._transport;
    this._notifyUnsub?.();
    this._disconnectUnsub?.();
    this._notifyUnsub = this._disconnectUnsub = null;
    this._transport = null;
    this.device = null;
    this._resetLinkProtocolState();
    const ended = this._linkGeneration;
    this._unframed = false;
    this._resetInquiredConfig();
    this._deviceCalibrations = {};
    try {
      await t?.disconnect();
    } catch {
      /* ignore */
    }
    // Not over a connect() begun meanwhile, which is not disconnected
    if (this._linkGeneration === ended) this._emitStatus('Disconnected');
  }

  /**
   * Protocol state that belongs to ONE link, cleared wherever a link ends or
   * a new one begins.
   *
   * Exists because there are three such places — {@link connect},
   * {@link disconnect} and {@link _handleTransportDisconnect} — and they had
   * drifted. Only the explicit disconnect cleared the CRC mode, so a link that
   * dropped under us left it set; `connect` did not clear it either, despite
   * {@link _crcMode}'s docblock saying it did. The reconnect's very first
   * exchange is `readDeviceVersion` inside {@link _reestablishCrcMode}, framed
   * expecting a trailer the device is no longer appending, because the firmware
   * cleared its mode when the link dropped.
   *
   * `_desiredCrcMode` deliberately does NOT reset: that is the host's standing
   * request, and re-establishing it is the whole point of surviving a
   * reconnect.
   */
  private _resetLinkProtocolState(): void {
    /* Frames held while a Shimmer3's anchor settled came over this link and
       are real: they go out before the link's end is reported, placed by the
       fastest packet so far. */
    this._streamHold.release();
    /* The keep-alive watches one link. Its command in flight, if any, fails
     * with the waiters below; a command waiting on it is let go at once
     * rather than when it settles, and finds its link gone. */
    this._keepAliveLink = null;
    this._cancelKeepAliveTimer();
    this._keepAliveRun = null;
    // What the old link said about the sensor is not news on the next one
    this._lastStatusKey = null;
    this._deviceLogging = false;
    this._timeline.setClockSet(null);
    this._rxBuf = new Uint8Array(0);
    this._ctrlBuf = new Uint8Array(0);
    // The firmware clears the opt-ins on every connect and disconnect
    this._eventFramesPossible = false;
    this._logStartNack = false;
    this._streaming = false;
    this._streamAligned = false;
    this._streamAlignRejects = 0;
    this._lastTs = 0;
    /* Off matches what the firmware does on every disconnect
     * (`Comms/shimmer_bt_uart.c:2624`). Where a link starts with the CRC still
     * on (old Shimmer3 firmware, or a link the firmware never saw drop; see
     * `CRC_MODE.OFF`), off is also the assumption that fails safe: a width the
     * device is not appending misplaces every frame boundary, while expecting
     * none when there is one costs a resync. */
    this._crcMode = CRC_MODE.OFF;
    this._crcFailures = 0;
    this._sdKnownSession = null;
    this._resetCalibrationState();
    this._timeline.reset();
    /* A data-rate test is the old link's: diverting the next link's traffic -
     * stream data included - to it would hide that link from everything else.
     * runDataRateTest sees the generation move and gives up. */
    this._dataRateTestActive = false;
    /* ACK accounting is per link as well. A command pending when the link went
     * has no ACK coming on the next one, and a count or remainder left over
     * from it would be taken as the next link's: the count starts again from
     * zero, and the command's waiter is failed below. */
    this._expectingAck = 0;
    this._lastAckRemainder = null;
    // And a stop's ACK, and the ACKs owed to unwaited commands, are the old link's
    this._stopAck = 'none';
    this._streamUnclaimedAcks = 0;
    /* And the count of status reads in flight: one stranded on the old link
     * would keep the next link's status pushes from being reported. */
    this._statusReadsInFlight = 0;
    /* So is SD work. A command or read window in flight was answering the old
     * link: fail it now, rather than let the next link's replies complete it or
     * leave its slot refusing every new SD command until it timed out. */
    const sdExpect = this._sdExpect;
    this._sdExpect = null;
    sdExpect?.reject(this._linkResetError('the SD response'));
    this._sdWindowFail?.(this._linkResetError('SD data'));
    this._sdRx = new Uint8Array(0);
    this._linkGeneration++;
    /* Last, every waiter on the temp plane (see _onLinkTemp). Each was
     * registered for the old link, and the reply it is waiting for is not
     * coming on this one. Left to fail at the next link's traffic, or at their
     * own timeouts, they kept `_temps` non-empty, which runFactoryTest reads as
     * a command still in flight. */
    const waiters = [...this._linkWaiters];
    this._linkWaiters.clear();
    for (const fail of waiters) fail();
  }

  /**
   * Forget everything read off the device about how to calibrate it.
   *
   * Per link, and in the same place as the rest of the per-link state: a
   * calibration belongs to the device that answered, and carrying one across a
   * reconnect would calibrate a different sensor's data with it. The
   * configured ranges are deliberately NOT reset here — they are refreshed by
   * the next inquiry, which every connect performs.
   */
  private _resetCalibrationState(): void {
    this._deviceCalibrations = {};
    this._dumpCalibrations = {};
    this._adoptedDump = null;
    this._staleLnAccelWarned = false;
    this._btCommandCalibrations = {};
    this._exgBanks = null;
    this._exgBanksSource = null;
    this._pressureCalibration = null;
    // Its estimates are of the old device's gyro, against the old calibration.
    this._gyroOnTheFly.reset();
  }

  /** Handle an unexpected transport disconnect (the link dropped under us). */
  private _handleTransportDisconnect = (reason?: Error): void => {
    /* The transport itself is deliberately left in place: this is a
     * notification, and a caller may still call disconnect() to tear down. Only
     * the protocol state goes. */
    this._resetLinkProtocolState();
    this._failFactoryTest('The link dropped during the factory self-test.');
    this._emitStatus('Device disconnected');
    this._emitDisconnect(reason);
  };

  /**
   * Abandon an in-flight factory-test capture because the link has gone. No
   * drain: draining exists only to keep a still-arriving report out of the
   * framer, and nothing is arriving on a link that is closed.
   */
  private _failFactoryTest(message: string): void {
    this._factoryTest?.fail(new FactoryTestError('disconnected', message));
  }

  // ---------------------------------------------------------------------------
  // Notify handler (fed raw notification chunks by the transport)
  // ---------------------------------------------------------------------------

  /**
   * Transport entry point. A framed transport (BLE) delivers one firmware
   * message per call and goes straight to {@link _handleFramedChunk}; an
   * unframed one (Web Serial over USB or over a Classic-Bluetooth COM port)
   * is re-framed first, then funnelled through the very same handler.
   *
   * A running factory test is served FIRST, before either path. Its report is
   * bare ASCII with no opcode, no length and no CRC, so the framer would treat
   * every line as garbage and resync through it one byte at a time — and the
   * temp handlers, which only ever see whole framed messages, would never see it
   * at all. What the capture hands back is what was NOT report traffic (a status
   * push glued after `TEST END`, a late ACK), and that continues down the normal
   * path.
   */
  /**
   * Whether inbound bytes go through the length-aware byte-stream framer.
   *
   * True for a byte-stream transport, and **also true whenever a CRC is on** —
   * even on BLE. Verifying a CRC means knowing where the packet ends, and a
   * notification is not reliably one packet: the module's packetization does
   * not respect message boundaries, so a 132-byte InfoMem reply spans several
   * notifications and a short reply can share one. Checking per notification
   * would fail every long response. The framer already sizes each message from
   * its opcode and length, and already accumulates across reads, so a CRC just
   * turns on a path that splits correctly.
   *
   * **And true once the link has opted in to event records.** A record frame is
   * 21 bytes sent whenever an input changes, with no regard for the replies
   * around it, so a notification can cut one in two or carry it behind a reply
   * or in front of an ACK. Read a notification at a time, the first loses the
   * record and the others the reply or the ACK a command is waiting for.
   */
  private get _reframing(): boolean {
    return this._unframed || this._crcMode !== CRC_MODE.OFF || this._eventFramesPossible;
  }

  private _handleNotify = (chunk: Uint8Array): void => {
    if (this._keepAliveLink !== null) this._lastLinkActivityAt = Date.now();
    let bytes = chunk;
    if (this._dataRateTestActive && bytes.length > 0) {
      this._dataRateTestLastRxAt = Date.now();
      this._dataRateTestRxCount++;
      const tail = this._dataRateTestTail;
      for (let i = Math.max(0, bytes.length - DATA_RATE_TAIL_BYTES); i < bytes.length; i++) {
        tail.push(bytes[i]);
      }
      if (tail.length > DATA_RATE_TAIL_BYTES) tail.splice(0, tail.length - DATA_RATE_TAIL_BYTES);
    }
    if (this._factoryTest) {
      const rest = this._factoryTest.feed(bytes);
      if (!rest || rest.length === 0) return;
      bytes = rest;
    }
    if (this._reframing) {
      this._handleUnframedChunk(bytes);
      return;
    }
    this._handleFramedChunk(bytes);
  };

  private _handleFramedChunk = (chunk: Uint8Array): void => {
    this._log('Notify len=', chunk.length, 'data=', chunk);

    // A data-rate test owns the link: see _dataRateTestActive.
    if (
      this._dataRateTestActive &&
      !(chunk[0] === OPCODES.ACK_COMMAND_PROCESSED && (this._expectingAck ?? 0) > 0)
    ) {
      this._emitTemp(chunk);
      return;
    }

    /* Check and strip the packet's CRC before anything above sees the message.
     * One place, because every whole control message arrives here - from the
     * framer on a reframed link, or straight from a framed transport.
     *
     * An ACK is NOT exempt, and must not be: `messageCarriesLinkCrc` returns
     * true for it, because `[ACK][response][CRC]` carries ONE CRC over the
     * whole packet and that packet arrives here starting with the ACK byte.
     * Skipping it would leave the response behind it unverified.
     *
     * What the `chunk.length > 1` test skips is a BARE one-byte ACK, which has
     * no trailer in the chunk to check - either the link has no CRC, or the
     * framer already verified `[ACK][CRC]` and handed the ACK on alone. So a
     * lone ACK is checked exactly once, and never here. The exempt set is for
     * message types the firmware genuinely does not CRC at all: the data-rate
     * test, SD sync and the SD-transfer frames. */
    const trailer = crcTrailerBytes(this._crcMode);
    if (trailer > 0 && chunk.length > 1 && messageCarriesLinkCrc(chunk)) {
      if (!verifyCrc(chunk, this._crcMode)) {
        /* Discarded, not passed on. A failed CRC means these bytes are not
         * what the firmware composed, and acting on them is worse than losing
         * them: the waiter times out and the caller retries, where a corrupt
         * reply could set a range or a name to something nobody asked for. */
        this._crcFailures++;
        this._log(
          `CRC check failed on a 0x${chunk[0].toString(16)} message (${this._crcFailures} so far); discarding`,
        );
        /* Throttled hard. An un-exempt message type that the firmware does not
         * actually CRC produces one of these per packet, which buried a whole
         * log at 2300 lines - and a fault that floods its own evidence out of
         * view is worse than one that reports itself once. */
        if (this._crcFailures <= 3 || this._crcFailures === 10 || this._crcFailures % 100 === 0) {
          this._emitStatus(
            `Discarded a reply whose CRC did not check out (${this._crcFailures} so far).`,
          );
        }
        return;
      }
      chunk = chunk.subarray(0, chunk.length - trailer);
    }

    // 1) Consume an expected ACK
    if (
      chunk.length >= 1 &&
      chunk[0] === OPCODES.ACK_COMMAND_PROCESSED &&
      (this._expectingAck ?? 0) > 0 &&
      this._chunkIsCredibleAck(chunk)
    ) {
      this._log('ACK detected at start of notify (expected)');
      this._expectingAck = Math.max(0, this._expectingAck - 1);

      let remainder = chunk.slice(1);
      /* While streaming, a read's reply is the read's, and what follows it in
         the same notification is not. A stop sent behind the read is answered
         straight after the reply, and the module can carry both in one
         notification: on a bench Shimmer3R over BLE with no CRC, a battery
         reading and the stop's ACK came as `ff 8a 94 34 0b 40 ff` (DEV-1700).
         Handed to the read whole, the stop's ACK went with it, and the stop ran
         to its drain's cap (3 of 3); a packet there was lost the same way. So
         the reply is cut at its length, and the rest goes back through this
         handler below, as the notification of its own it would otherwise have
         been. On the same unit since, battery and status reads with a stop
         behind them: 6 of 6 stops ended at their ACK, in 68 to 120 ms. */
      let after: Uint8Array | null = null;
      if (
        this._streaming &&
        remainder.length > 2 &&
        remainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
        (remainder[1] === OPCODES.VBATT_RESPONSE || remainder[1] === OPCODES.STATUS_RESPONSE)
      ) {
        const len = this._frameLength(remainder);
        if (len > 0 && len < remainder.length) {
          after = remainder.slice(len);
          remainder = remainder.slice(0, len);
        }
      }
      /* An event record frame is never a command's reply, but on a byte stream
         it can be framed onto the ACK a command is waiting for - the opt-in's
         own ACK and the first record, say. Deliver it, rather than let the
         command take it as its response and drop it. */
      if (
        remainder.length >= 2 &&
        remainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
        remainder[1] === OPCODES.EVENT_RECORD_RESPONSE
      ) {
        this._maybeEmitEventRecords(remainder);
        remainder = new Uint8Array(0);
      }
      /* Nor is a status push, unless a status read is waiting for one. Without
         a CRC, BLE delivers the firmware's `[ACK][0x8A][0x71][status]` push as
         this shape, and it cannot be told from a command's ACK with a push
         behind it, so the ACK is taken as the command's. The status still has
         to reach onDeviceStatus, rather than be handed to a command that does
         not read it. */
      if (
        remainder.length >= 2 &&
        remainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
        remainder[1] === OPCODES.STATUS_RESPONSE &&
        this._statusReadsInFlight === 0 &&
        // Test traffic is never a status push, whatever its first bytes (below).
        !this._dataRateTestActive
      ) {
        this._maybeEmitDeviceStatus(remainder);
        remainder = new Uint8Array(0);
      }
      this._lastAckRemainder = remainder.length ? remainder : null;

      this._emitTemp(new Uint8Array([OPCODES.ACK_COMMAND_PROCESSED]));

      if (this._lastAckRemainder) {
        if (this._streaming && this._lastAckRemainder[0] === OPCODES.DATA_PACKET) {
          this._log('Appending DATA remainder after ACK to stream buffer');
          this._appendRx(this._lastAckRemainder);
        } else if (this._dataRateTestActive) {
          /* Test packets behind the start ACK, or behind a counter byte taken
           * for the stop ACK. Test traffic, never a status push, whatever its
           * first byte. */
          this._emitTemp(this._lastAckRemainder);
        } else {
          this._log('Forwarding non-DATA remainder to control handlers');
          this._emitTemp(this._lastAckRemainder);
          this._maybeEmitDeviceStatus(this._lastAckRemainder);
        }
        this._lastAckRemainder = null;
      }
      if (after) this._handleFramedChunk(after);
      return;
    }

    /* 1b) A lone NACK while a command waits for its answer, even with the
     *     stream plane open. A framed start opens the plane before it writes
     *     the command (_beginStreamPlane), so a NACKed START_SDBT would
     *     otherwise go to the stream buffer and the start would time out
     *     instead of saying it was refused. The count is the waiter's to take
     *     back, as for any NACK (_writeExpectingAck). */
    if (
      this._streaming &&
      chunk.length === 1 &&
      chunk[0] === OPCODES.NACK_COMMAND_PROCESSED &&
      (this._expectingAck ?? 0) > 0
    ) {
      this._emitTemp(chunk);
      return;
    }

    // 2) During streaming, all bytes are data-plane, bar the bare ACKs and NACKs
    //    the stream parser finds between packets
    if (this._streaming) {
      this._appendRx(chunk);
    } else {
      this._emitTemp(chunk);
      this._maybeEmitDeviceStatus(chunk);
      this._maybeEmitEventRecords(chunk);
      if (chunk.length && chunk[0] === OPCODES.DATA_PACKET) {
        this._appendRx(chunk);
      }
    }

    // 3) Try parsing if schema is available
    if (this.schema) {
      try {
        this._parseBySchema();
      } catch (e) {
        this._log('parseBySchema error:', e);
      }
    }
  };

  /**
   * Whether a chunk beginning with 0xFF is really the ACK being waited for,
   * rather than a sample byte that happens to be 0xFF.
   *
   * The ambiguity is confined to the stream plane. `startStreaming` opens it
   * BEFORE writing the command - it has to, because the firmware streams as
   * soon as it processes one and a notification does not respect frame
   * boundaries - so for up to the ACK timeout there are stream bytes arriving
   * while an ACK is expected. 0xFF is common in at-rest inertial data (a small
   * negative reading is `…0xFF`), and a notification can begin on any byte, so
   * "first byte is 0xFF" is not on its own evidence of an ACK. Taken wrongly it
   * spends the ACK the start command is waiting on and diverts that
   * notification's samples to the control handlers.
   *
   * On the control plane, where nothing else is in flight, the old rule is kept
   * exactly: an expected ACK is an expected ACK.
   *
   * @param chunk a whole message, already CRC-stripped, starting with 0xFF
   * @returns false only when the chunk is better explained as stream data
   */
  private _chunkIsCredibleAck(chunk: Uint8Array): boolean {
    if (!this._streaming) return true;
    /* A lone ACK notification. With a CRC on this is also the only shape that
       can get here, since the whole packet had to verify first - which is why
       this hazard is specific to an un-CRC'd link. */
    if (chunk.length === 1) return true;
    // `[ACK][frames…]`, which the branch below already handles.
    if (chunk[1] === OPCODES.DATA_PACKET) return true;
    /* Otherwise the remainder has to start like something this framer knows -
       an in-stream status push, say. Arbitrary sample bytes do not, and RESYNC
       is exactly the framer saying so. */
    return this._frameLength(chunk.subarray(1)) !== RESYNC;
  }

  /**
   * Surface a STATUS_RESPONSE nobody asked for on {@link onDeviceStatus}.
   *
   * Called for control-plane messages only, so it never sees stream data — and
   * so a push that lands mid-stream is lost to the schema parser instead, as
   * {@link onDeviceStatus} documents.
   *
   * Remembered whether or not anyone is listening: the keep-alive pauses while
   * a push says the sensor is logging, and compares its own reads with it.
   */
  private _maybeEmitDeviceStatus(chunk: Uint8Array): void {
    // A push carries the ACK prefix when the firmware's
    // `useAckPrefixForInstreamResponses` flag is on
    // (SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE, 0xA3), and a stray ACK can be
    // sitting in front of it besides; `withoutLeadingAck` covers both. Both
    // shapes happen: the flag is on by default, and setCrcMode(2) turns it off
    // on the releases whose push a 2-byte CRC would otherwise overrun.
    const msg = withoutLeadingAck(chunk);
    if (msg[0] !== OPCODES.INSTREAM_CMD_RESPONSE) return;
    if (msg[1] !== OPCODES.STATUS_RESPONSE) return;
    // Somebody's answer, not news: `getStatus` reports it to its own caller.
    if (this._statusReadsInFlight > 0) return;
    // The payload must be ALL there, not merely started. A guard of three
    // bytes let a push with one status byte through from a two-byte firmware,
    // and the parser then reported `usbPluggedIn: null` — indistinguishable, to
    // the caller, from a firmware that has no such field.
    const need = this._minStatusPayloadBytes;
    if (msg.length < 2 + need) {
      // Dropped rather than surfaced: nobody asked for this message, so there
      // is no caller waiting to be failed, and inventing a status is worse than
      // missing one the firmware will push again on the next change. Logged
      // because a short push means the framing is wrong, which is exactly the
      // kind of thing whoever turned `debug` on is looking for.
      this._log('Dropping truncated STATUS push:', msg.length - 2, 'payload byte(s), need', need);
      return;
    }
    const status = parseShimmer3StatusBytes(msg.subarray(2, 2 + (this._statusPayloadBytes ?? 2)));
    this._rememberStatus(status);
    if (!this.onDeviceStatus) return;
    try {
      this.onDeviceStatus(status);
    } catch (e) {
      this._log('onDeviceStatus handler error', e);
    }
  }

  /**
   * Note a status this link reported, from a push or a read.
   *
   * @returns whether it differs from the one before it on this link; false
   *   for the first.
   */
  private _rememberStatus(status: Shimmer3DeviceStatus): boolean {
    const key = Array.from(status.raw).join(',');
    const changed = this._lastStatusKey !== null && this._lastStatusKey !== key;
    this._lastStatusKey = key;
    this._deviceLogging = status.sdLogging;
    // A clock never set anchors no stream (StreamTimeline.setClockSet)
    this._timeline.setClockSet(status.rtcSet);
    return changed;
  }

  /**
   * Deliver the event record frames a control-plane chunk carries on
   * {@link onEventRecord}. A notification can hold several back to back - the
   * firmware sends up to eight a pass - and a stray ACK may sit in front.
   */
  private _maybeEmitEventRecords(chunk: Uint8Array): void {
    let msg = withoutLeadingAck(chunk);
    if (msg.length < 2 || msg[0] !== OPCODES.INSTREAM_CMD_RESPONSE) return;
    if (msg[1] !== OPCODES.EVENT_RECORD_RESPONSE) return;
    while (msg.length > 0) {
      const n = eventFrameLength(msg, 0);
      if (n <= 0) {
        this._log('Event frame failed its CRC or was cut short; dropped', msg.length, 'byte(s)');
        return;
      }
      this._emitEventRecord(msg.subarray(0, n));
      msg = msg.subarray(n);
    }
  }

  /** Decode one whole, CRC-checked event frame and hand it to {@link onEventRecord}. */
  private _emitEventRecord(frame: Uint8Array): void {
    const rec = parseEventFrame(frame);
    if (!rec || !this.onEventRecord) return;
    try {
      this.onEventRecord(rec);
    } catch (e) {
      this._log('onEventRecord handler error', e);
    }
  }

  // ---------------------------------------------------------------------------
  // Unframed (byte-stream) transports
  // ---------------------------------------------------------------------------

  /**
   * Re-frame an unframed transport's read into whole firmware messages, then
   * replay them through {@link _handleFramedChunk} so every command, waiter and
   * SD handler above behaves exactly as it does over BLE.
   *
   * Without this a serial read can split a response down the middle (the waiter
   * resolves with a truncated buffer) or carry two messages at once (the second
   * is swallowed as the first's ACK remainder).
   */
  private _handleUnframedChunk(chunk: Uint8Array): void {
    this._log('Serial rx len=', chunk.length, 'data=', chunk);

    // While a stream is live every byte is schema-defined stream data, whose
    // length this protocol layer cannot know — hand it straight to the parser,
    // which accumulates and so is already fragmentation-proof. The parser also
    // takes the bare ACKs and NACKs the firmware queues between packets, status
    // replies and pushes, battery replies, and event records
    // (`_streamReplyLength`), though no other reply with more in it.
    if (this._streaming) {
      this._appendRx(chunk);
      this._parseStreamIfPossible();
      return;
    }

    this._ctrlBuf = concatU8(this._ctrlBuf, chunk);
    /* Dispatch as extracted, not in a batch afterwards: _coalesceAckWithResponse
     * reads `_expectingAck`, which _handleFramedChunk decrements synchronously
     * when it consumes an ACK. Batching would evaluate the coalescing decision
     * for a second ACK+response pair in the same read against a stale count. */
    const { rest, stopped } = drainByteStream(this._ctrlBuf, {
      messageLength: this._controlMessageLength,
      onMessage: (msg) => this._handleFramedChunk(msg),
      // DATA_PACKET belongs to the stream plane even before `_streaming` is set
      // (the window between START_STREAMING and its ACK). Its length comes from
      // the schema, so stop framing and let the stream parser own the rest.
      // Not during a data-rate test, which owns the link: there a leading 0x00
      // is a counter byte - a previous test's leftovers arriving mid-packet -
      // and stopping would hand them to the stream parser past the test's
      // guard in _handleFramedChunk. Framing instead resyncs over them.
      inspect: (buf) =>
        buf[0] === OPCODES.DATA_PACKET && !this._dataRateTestActive ? 'stop' : 'frame',
      coalesce: this._coalesceAckWithResponse,
      onDrop: (byte) =>
        this._log(`serial resync: dropping unframeable byte 0x${byte.toString(16)}`),
    });

    if (stopped) {
      this._ctrlBuf = new Uint8Array(0);
      this._appendRx(rest);
      this._parseStreamIfPossible();
    } else {
      this._ctrlBuf = rest;
    }
  }

  /**
   * The framer, told how wide this device's status response is.
   *
   * Only STATUS_RESPONSE's length depends on that — one byte on a Shimmer3 and
   * on Shimmer3R firmware before v1.00.024, two after — and only this client
   * knows which is answering. Every caller of the framer goes through here
   * rather than passing the option itself: the drain, the coalescing check,
   * the message behind an ACK under a CRC, and the stream plane's ACK check.
   * Supplying the option in one place and forgetting it in another is not a
   * hypothetical: it made a complete Shimmer3 status look perpetually one byte
   * short, so the ACK and its response were never coalesced and the waiter
   * timed out.
   *
   * While the width is unknown the framer is told so, and sizes a status from
   * the byte after it rather than from a guess. A guess of two ate the ACK after
   * every one-byte status; a guess of one left a two-byte status's second byte
   * to be framed as a message, and 0x00 there would end framing for the read.
   *
   * The inquiry reply's layout depends on the device too, through
   * {@link generation}: a Shimmer3's config word is 4 bytes and a Shimmer3R's
   * 7, so the channel count that sizes the reply sits at a different offset
   * (DEV-1514).
   */
  private _frameLength(buf: Uint8Array): number {
    return shimmer3rControlMessageLength(buf, {
      statusPayloadBytes: this._statusPayloadBytes ?? 'unknown',
      generation: this.generation,
    });
  }

  /**
   * The length of the packet at the head of `buf`: {@link _frameLength}'s
   * message, plus the link CRC where the firmware appends one.
   */
  private _controlMessageLength = (buf: Uint8Array): number => {
    const base = this._frameLength(buf);
    /* A CRC rides after the PACKET the firmware transmits, not after each
     * message in it - and a packet can hold two. `ShimBt_processCmd` stages the
     * ACK byte into the front of the same `resPacket` as the response
     * (`Comms/shimmer_bt_uart.c:1844`) and appends one CRC over the whole thing
     * (`:2422`), so `[ACK][response][CRC]` is one packet with ONE CRC.
     *
     * So the trailer is deliberately NOT added for an ACK or NACK. Adding it
     * there would consume the first bytes of the response behind it as if they
     * were a CRC, which is worse than not framing the CRC at all. The response
     * that follows gets its own trailer through this same function when
     * `_coalesceAckWithResponse` measures it, so the coalesced pair comes out
     * as 1 + base + trailer - exactly the packet.
     *
     * An ACK transmitted alone is `[ACK][CRC]`, and telling that case apart
     * from `[ACK][response]…` needs the CRC itself to decide the framing. That
     * is what the ACK branch at the end of this function does: it verifies a
     * CRC taken over the ACK byte alone and, when that checks out, consumes the
     * trailer with it. Nothing is left for the resync to drop. */
    const trailer = crcTrailerBytes(this._crcMode);
    if (trailer === 0 || base === NEED_MORE || base === RESYNC) return base;

    /* An exempt type is sized as the firmware sent it: no trailer to add, and
     * adding one would swallow the bytes of whatever follows. This is the same
     * fact as the verification exemption and has to agree with it - a message
     * measured with a trailer it does not have cannot then verify. */
    if (!messageCarriesLinkCrc(buf.subarray(0, Math.min(buf.length, 2)))) {
      return base;
    }

    const isAck =
      buf[0] === OPCODES.ACK_COMMAND_PROCESSED || buf[0] === OPCODES.NACK_COMMAND_PROCESSED;
    if (!isAck) {
      const total = base + trailer;
      return buf.length < total ? NEED_MORE : total;
    }

    /* An ACK is the one case where the CRC has to decide the framing, because
     * the firmware may or may not have put a response in the same packet
     * (`shimmer_bt_uart.c:1844` stages the ACK into the front of the response's
     * own buffer, and `:2422` appends ONE CRC over whatever ended up there).
     *
     * So `[ACK][CRC]` and `[ACK][response][CRC]` are both possible and cannot
     * be told apart by length alone. Emitting the ACK eagerly loses the packet:
     * its CRC covers the response too, and once the ACK has been handed up
     * there is nothing left to verify the rest against. */
    if (
      buf.length >= 1 + trailer &&
      buf[1] !== OPCODES.ACK_COMMAND_PROCESSED &&
      verifyCrc(buf.subarray(0, 1 + trailer), this._crcMode)
    ) {
      // A lone ACK: the CRC over just this byte checks out, so nothing follows
      // it inside the packet. Consume its trailer with it.
      return 1 + trailer;
    }

    /* Otherwise the ACK shares its packet with the message behind it. Measure
     * that message and return the WHOLE packet, so it is verified and stripped
     * as one and the ACK branch above sees the response as its remainder -
     * exactly as it does on a link with no CRC. */
    const after = this._frameLength(buf.subarray(1));
    if (after === NEED_MORE) return NEED_MORE;
    if (after === RESYNC) {
      // Not a message this framer knows. Waiting for a lone-ACK CRC that has
      // already failed would stall, so fall back to the bare ACK and let the
      // resync deal with whatever follows.
      return 1;
    }
    const total = 1 + after + trailer;
    return buf.length < total ? NEED_MORE : total;
  };

  /**
   * Merge a bare ACK with the message that follows it, emulating BLE: the module
   * packs an ACK and the response the firmware wrote straight after it into ONE
   * notification, and the waiters rely on that — `_waitForAck` hands the
   * remainder over synchronously via `_lastAckRemainder`. Emitted as two
   * separate messages, the response would arrive before the caller's `await`
   * continuation had registered its response handler, and be dropped.
   *
   * Two ACKs are never merged: the second would masquerade as the first's
   * response body. The message is measured by {@link _controlMessageLength},
   * the drain's own function, so the two agree on where a status ends.
   */
  private _coalesceAckWithResponse = (msg: Uint8Array, rest: Uint8Array): number => {
    if (msg.length !== 1 || msg[0] !== OPCODES.ACK_COMMAND_PROCESSED) return 0;
    if (this._expectingAck <= 0) return 0;
    if (rest.length === 0 || rest[0] === OPCODES.ACK_COMMAND_PROCESSED) return 0;
    const nextLen = this._controlMessageLength(rest);
    if (nextLen === NEED_MORE || nextLen === RESYNC || rest.length < nextLen) return 0;
    return nextLen;
  };

  /** Run the schema parser if one has been built, swallowing parse errors. */
  private _parseStreamIfPossible(): void {
    if (!this.schema) {
      this._takeStopAckBeforeAnyPacket();
      return;
    }
    try {
      this._parseBySchema();
    } catch (e) {
      this._log('parseBySchema error:', e);
    }
  }

  /**
   * With no schema to frame packets by, take only what {@link _parseBySchema}
   * takes at the start of a stream nothing has been parsed from: the replies
   * there while a stop's ACK is due, and that ACK, which ends the stream
   * (DEV-1693). Anything else waits, as it always has, for the stop's cap.
   */
  private _takeStopAckBeforeAnyPacket(): void {
    let buf = this._rxBuf;
    while (
      this._streaming &&
      this._streamPristine &&
      this._stopAckDue() &&
      buf.length > 0 &&
      (isAckOrNack(buf[0]) || buf[0] === OPCODES.INSTREAM_CMD_RESPONSE)
    ) {
      const n = this._streamReplyLength(buf, 0);
      if (n === NEED_MORE || n === RESYNC) break;
      this._takeStreamReply(buf[0], buf.subarray(0, n));
      buf = buf.subarray(n);
    }
    this._rxBuf = buf;
    if (this._stopAck === 'taken') this._endStreamAtStopAck();
  }

  // ---------------------------------------------------------------------------
  // Configuration commands
  // ---------------------------------------------------------------------------

  /**
   * Control the internal expansion power rail (required for ExG/EMG/ECG).
   * @param expPower 0 = disable, 1 = enable.
   */
  async setInternalExpPower(
    expPower: 0 | 1,
  ): Promise<{ expPower: number; ackRemainder: Uint8Array | null }> {
    if (expPower !== 0 && expPower !== 1) throw new Error('expPower must be 0 (off) or 1 (on)');
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const cmd = new Uint8Array([OPCODES.SET_INTERNAL_EXP_POWER_ENABLE_COMMAND, expPower]);
    this._emitStatus(
      `SET_INTERNAL_EXP_POWER_ENABLE_CMD → ${expPower ? 'ON' : 'OFF'} waiting for ACK…`,
    );
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    this._emitStatus(`Expansion power ${expPower ? 'enabled' : 'disabled'} (ACK received).`);
    this.ExpPower = expPower;
    try {
      this.onExpPowerChanged?.(expPower);
    } catch (e) {
      this._log('onExpPowerChanged handler error', e);
    }
    return { expPower, ackRemainder };
  }

  /**
   * Set the GSR measurement range.
   * @param gsrRange 0 = 8–63 kΩ, 1 = 63–220 kΩ, 2 = 220–680 kΩ, 3 = 680–4700 kΩ, 4 = Auto.
   */
  async setGSRRange(
    gsrRange: number,
  ): Promise<{ gsrRange: number; ackRemainder: Uint8Array | null }> {
    if (!Number.isInteger(gsrRange) || gsrRange < 0 || gsrRange > 4) {
      throw new Error('gsrRange must be 0–4');
    }
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const cmd = new Uint8Array([OPCODES.SET_GSR_RANGE_COMMAND, gsrRange & 0xff]);
    this._emitStatus('SET_GSR_RANGE → waiting for ACK…');
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('SET_GSR_RANGE (ACK received).');
    this.gsrRangeSetting = gsrRange;
    return { gsrRange, ackRemainder };
  }

  /**
   * Set the wide-range accelerometer (LIS2DW12) range.
   *
   * Also updates {@link imuRanges} so streaming calibration picks the matching
   * sensitivity straight away. An inquiry would refresh it from the config word
   * anyway, but callers are free to set the range after their last inquiry.
   *
   * @param wrAccelRange 0 = ±2 g, 1 = ±4 g, 2 = ±8 g, 3 = ±16 g.
   */
  async setWrAccelRange(
    wrAccelRange: number,
  ): Promise<{ wrAccelRange: number; ackRemainder: Uint8Array | null }> {
    if (!Number.isInteger(wrAccelRange) || wrAccelRange < 0 || wrAccelRange > 3) {
      throw new Error('wrAccelRange must be 0–3 (±2/4/8/16 g)');
    }
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const cmd = new Uint8Array([OPCODES.SET_WR_ACCEL_RANGE_COMMAND, wrAccelRange & 0xff]);
    this._emitStatus('SET_WR_ACCEL_RANGE → waiting for ACK…');
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('SET_WR_ACCEL_RANGE (ACK received).');
    this.imuRanges = { ...this.imuRanges, wrAccel: wrAccelRange };
    return { wrAccelRange, ackRemainder };
  }

  /**
   * Set the gyroscope (LSM6DSV) range.
   *
   * Also updates {@link imuRanges}, as {@link setWrAccelRange} does.
   *
   * Note the firmware splits this setting across two config-setup bits when it
   * reports back in an inquiry (LSB pair plus one MSB bit), but the command
   * itself takes the full 0–5 index in one byte.
   *
   * @param gyroRange 0 = ±125, 1 = ±250, 2 = ±500, 3 = ±1000, 4 = ±2000,
   *   5 = ±4000 dps. (Shimmer3 supports only 0–3: ±250/500/1000/2000 dps.)
   */
  async setGyroRange(
    gyroRange: number,
  ): Promise<{ gyroRange: number; ackRemainder: Uint8Array | null }> {
    if (!Number.isInteger(gyroRange) || gyroRange < 0 || gyroRange > 5) {
      throw new Error('gyroRange must be 0–5 (±125/250/500/1000/2000/4000 dps)');
    }
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const cmd = new Uint8Array([OPCODES.SET_GYRO_RANGE_COMMAND, gyroRange & 0xff]);
    this._emitStatus('SET_GYRO_RANGE → waiting for ACK…');
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('SET_GYRO_RANGE (ACK received).');
    this.imuRanges = { ...this.imuRanges, gyro: gyroRange };
    this._reselectDeviceCalibrations();
    return { gyroRange, ackRemainder };
  }

  /**
   * Set the alternative magnetometer (LIS3MDL) range on a Shimmer3R.
   *
   * The command is `SET_MAG_GAIN` (0x37) — the same opcode a Shimmer3 uses for
   * its own magnetometer range, which the Shimmer3R firmware routes to
   * `altMagRange` (`Comms/shimmer_bt_uart.c`, the `SET_MAG_GAIN` case). The
   * setting reads back in the inquiry's ConfigSetupByte2 bits 5-7.
   *
   * Worth having for calibration rather than for configuration: the LIS3MDL's
   * four ranges have sensitivities 6842/3421/2281/1711 LSB/gauss, so streaming
   * an alt-mag channel against the wrong one is out by up to a factor of four.
   *
   * @param range 0 = ±4, 1 = ±8, 2 = ±12, 3 = ±16 gauss.
   */
  async setAltMagRange(
    range: number,
  ): Promise<{ altMagRange: number; ackRemainder: Uint8Array | null }> {
    if (!Number.isInteger(range) || range < 0 || range > 3) {
      throw new Error('altMagRange must be 0–3 (±4/8/12/16 Ga)');
    }
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const cmd = new Uint8Array([OPCODES.SET_MAG_GAIN_COMMAND, range & 0xff]);
    this._emitStatus('SET_MAG_GAIN (alt mag range) → waiting for ACK…');
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('SET_MAG_GAIN (ACK received).');
    this.imuRanges = { ...this.imuRanges, altMag: range };
    this._reselectDeviceCalibrations();
    return { altMagRange: range, ackRemainder };
  }

  /**
   * Read the fitted pressure sensor's identity and its factory trim
   * coefficients, so PRESSURE and TEMPERATURE can be streamed in kPa and °C.
   *
   * `GET_PRESSURE_CALIBRATION_COEFFICIENTS` (0xA7) answers
   * `[0xA6][1 + n][sensorId][coeffs × n]`
   * (`log-and-stream-common/Comms/shimmer_bt_uart.c:2064-2099`). One round trip,
   * and the answer cannot change while the link is up — the part is soldered
   * down — so a host calls this once, on connect.
   *
   * **A refusal is not an error.** Firmware older than the command NACKs it, and
   * older still does not answer at all; either way the honest outcome is that
   * these two channels stream raw-only, which this reports through
   * {@link onStatus} and by returning `null`. Throwing would make a host choose
   * between failing a whole connect over an optional capability and swallowing
   * every pressure fault alike. A BMP581 answering with its id and no
   * coefficients is a **success**: it compensates on-chip, and the firmware
   * sends the id in-band precisely so a host can tell that from a NACK.
   *
   * The reply shape is read from the firmware source and pinned by tests
   * against a scripted device, not from a captured exchange.
   *
   * @throws Error only when not connected.
   */
  async readPressureCalibration(timeoutMs = 2000): Promise<PressureCalibration | null> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const link = this._linkGeneration;
    try {
      const payload = await this._readLengthPrefixedResponse(
        new Uint8Array([OPCODES.GET_PRESSURE_CALIBRATION_COEFFICIENTS_COMMAND]),
        OPCODES.PRESSURE_CALIBRATION_COEFFICIENTS_RESPONSE,
        'declared',
        'Pressure calibration read',
        1,
        1500,
        timeoutMs,
      );
      const calibration = parsePressureCalibrationResponse(payload);
      this._pressureCalibration = calibration;
      this._emitStatus(
        calibration.calibrated
          ? `Pressure sensor ${calibration.sensor}: ${
              calibration.coefficients
                ? 'coefficients loaded'
                : 'pre-compensated, no coefficients needed'
            }.`
          : `Pressure sensor ${calibration.sensor} returned a blank coefficient block; ` +
              'PRESSURE and TEMPERATURE stream raw-only.',
      );
      return calibration;
    } catch (err: unknown) {
      /* A reset under the read says nothing about the firmware, and the
       * calibration held now, if any, is the next device's. */
      if (this._linkGeneration !== link) return null;
      this._pressureCalibration = null;
      this._emitStatus(
        'This firmware does not serve GET_PRESSURE_CALIBRATION_COEFFICIENTS (0xA7), so ' +
          `PRESSURE and TEMPERATURE stream raw-only (${(err as Error).message}).`,
      );
      return null;
    }
  }

  getInternalExpPower(): number {
    return this.ExpPower;
  }

  getEnabledSensors(): number {
    return this.enabledSensors;
  }

  /**
   * Enable sensors via a 24-bit bitmask.
   * Automatically performs an Inquiry after ACK to rebuild the stream schema.
   */
  async setSensors(
    sensors: number,
  ): Promise<{ sensors: number; ackRemainder: Uint8Array | null; enabledSensors: number }> {
    return this._setSensors(sensors, this._linkGeneration);
  }

  /**
   * {@link setSensors} on `link`, the link its operation began on: the
   * re-inquiry goes to the device that took the SET, or nowhere.
   */
  private async _setSensors(
    sensors: number,
    link: number,
  ): Promise<{ sensors: number; ackRemainder: Uint8Array | null; enabledSensors: number }> {
    if (!Number.isFinite(sensors)) throw new Error('sensors must be a finite number');
    if (!this._transport) throw new Error('Not connected (RX missing)');

    sensors = (sensors >>> 0) & 0xffffff;
    const b1 = sensors & 0xff;
    const b2 = (sensors >>> 8) & 0xff;
    const b3 = (sensors >>> 16) & 0xff;
    const cmd = new Uint8Array([OPCODES.SET_SENSORS_COMMAND, b1, b2, b3]);

    this._emitStatus(
      `SET_SENSORS_CMD → bitmask=0x${sensors.toString(16).toUpperCase().padStart(6, '0')} waiting for ACK…`,
    );
    const ackRemainder = await this._writeExpectingAck(cmd, 1500, link);
    this._emitStatus(
      `Sensors ACK received. Bitmask 0x${sensors.toString(16).toUpperCase().padStart(6, '0')} applied.`,
    );

    try {
      this._emitStatus('Performing automatic inquiry to refresh schema…');
      const info = await this._inquiry(link);
      /* Again here: an onInquiry that called disconnect() resets the link only
         after its own await, so _inquiry's check can pass while the reset is
         still to come. The old device's bitmap must not land after it. */
      if (this._linkGeneration !== link) throw this._linkResetError('the sensors to be applied');
      this.enabledSensors = info.schema.enabledSensors;
      this._emitStatus(
        `Inquiry complete. Enabled sensors: 0x${this.enabledSensors.toString(16).toUpperCase()}`,
      );
    } catch (err: unknown) {
      /* A reset is not a failed refresh: the schema held now is the next
         link's business, so fail the call rather than report it as set. */
      if (this._linkGeneration !== link) throw err;
      this._emitStatus(`Inquiry after setSensors failed: ${(err as Error).message}`);
    }
    // Either status line runs onStatus, which can end the link too
    if (this._linkGeneration !== link) throw this._linkResetError('the sensors to be applied');

    return { sensors, ackRemainder, enabledSensors: this.enabledSensors };
  }

  /**
   * Set the sampling rate. The firmware takes a 16-bit divisor; this writes
   * the one the Java driver writes for the rate ({@link samplingRateToDivisor},
   * DEV-1631), so 100 Hz gives 327 and runs at 100.21 Hz. `appliedHz` is the
   * rate the device will sample at.
   */
  async setSamplingRate(rateHz: number): Promise<{
    requestedHz: number;
    appliedHz: number;
    divisor: number;
    ackRemainder: Uint8Array | null;
  }> {
    if (!Number.isFinite(rateHz) || rateHz <= 0) {
      throw new Error('Sampling rate must be a positive number (Hz)');
    }
    if (!this._transport) throw new Error('Not connected (RX missing)');

    const divisor = samplingRateToDivisor(rateHz);

    const lsb = divisor & 0xff;
    const msb = (divisor >> 8) & 0xff;
    const cmd = new Uint8Array([OPCODES.SET_SAMPLING_RATE_COMMAND, lsb, msb]);

    this._emitStatus(
      `Set sampling rate → ${rateHz.toFixed(3)} Hz (divisor=${divisor}) — waiting for ACK…`,
    );
    const ackRemainder = await this._writeExpectingAck(cmd, 1500);
    const appliedHz = 32768 / divisor;
    this.samplingRateHz = appliedHz;
    this._emitStatus(`Sampling rate ACKed. Applied ≈ ${this.samplingRateHz.toFixed(3)} Hz`);
    return { requestedHz: rateHz, appliedHz, divisor, ackRemainder };
  }

  // ---------------------------------------------------------------------------
  // Inquiry
  // ---------------------------------------------------------------------------

  /** Send INQUIRY_CMD and parse the response to build the stream schema. */
  async inquiry() {
    return this._inquiry(this._linkGeneration);
  }

  /** {@link inquiry} on `link`, the link its operation began on. */
  private async _inquiry(link: number) {
    this._emitStatus('INQUIRY_CMD → waiting for ACK then RSP…');
    const remainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.INQUIRY_COMMAND]),
      1500,
      link,
    );
    const rsp = await this._readInquiryResponse(remainder, 2000, link);
    this._emitStatus(`Inquiry RSP (${rsp.length} bytes)`);
    const info = this._interpretInquiryResponseShimmer3R(rsp, link);
    this.onInquiry?.(info);
    /* The callback can itself drop or replace the link. The answer is then the
       old device's, and a caller such as setSensors must not apply it to the
       next one. */
    if (this._linkGeneration !== link) throw this._linkResetError('the inquiry response');
    return info;
  }

  /**
   * Read an inquiry response, reassembling it across notifications.
   *
   * A framed transport surfaces one notification per chunk, and the module
   * decides those boundaries, so a response can arrive split at any point —
   * including after its first byte. Every other multi-byte response is
   * accumulated against its length byte by
   * {@link Shimmer3RClient._readLengthPrefixedResponse}; this one has no length
   * byte (see {@link INQUIRY_RSP_HEADER_BYTES}), so completeness is judged in
   * two steps: collect the header, then collect the channel list it sizes.
   *
   * Firmware writes the logical response contiguously, so fragments simply
   * concatenate in order.
   *
   * @param seed the post-ACK remainder, when the module packed the start of the
   *   response in behind its own ACK; otherwise the response is awaited
   */
  private async _readInquiryResponse(
    seed: Uint8Array | null,
    timeoutMs: number,
    link = this._linkGeneration,
  ): Promise<Uint8Array> {
    /* Taken before the wait, so the whole response is judged on one layout,
       the same one the framer and the parser use. */
    const { numChannelsOffset, headerBytes } = inquiryResponseLayout(this.generation);
    let acc =
      seed && seed[0] === OPCODES.INQUIRY_RESPONSE
        ? seed
        : await this._waitForResponse(OPCODES.INQUIRY_RESPONSE, timeoutMs, link);

    const isComplete = (buf: Uint8Array): boolean =>
      buf.length >= headerBytes && buf.length >= headerBytes + buf[numChannelsOffset];

    if (isComplete(acc)) return acc;

    const settled = new Promise<Uint8Array>((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        /* Reject rather than parse what did arrive: a truncated inquiry
         * response is indistinguishable from a valid one describing fewer
         * channels, and guessing wrong costs the whole streaming session. */
        reject(
          new Error(
            `Inquiry response truncated: ${acc.length} bytes received` +
              (acc.length >= headerBytes
                ? `, ${headerBytes + acc[numChannelsOffset]} expected.`
                : `, at least ${headerBytes} expected.`),
          ),
        );
      }, timeoutMs);

      const handler = (chunk: Uint8Array): void => {
        if (!chunk || chunk.length === 0) return;
        /* Every chunk from here is continuation payload — deliberately NOT
         * filtering a lone 0xFF as a stray ACK, because a channel id can be
         * 0xFF and dropping it would misalign every later channel. This
         * command's ACK was consumed by the caller before this handler was
         * registered, and commands are issued one at a time. */
        acc = concatU8(acc, chunk);
        if (isComplete(acc)) {
          clearTimeout(t);
          off();
          resolve(acc);
        }
      };
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError('the inquiry response'));
      });
    });
    return this._settledOnLink(settled, link, 'the inquiry response');
  }

  // ---------------------------------------------------------------------------
  // InfoMem
  // ---------------------------------------------------------------------------

  /**
   * Read a block from the device's InfoMem (config memory).
   * Request layout is [cmd, length, addrLSB, addrMSB] (address is little-endian
   * 16-bit), matching readMem()/GET_INFOMEM_COMMAND in the Shimmer Java driver.
   * @returns the raw bytes read
   */
  /**
   * Issue a command and read back a length-prefixed response
   * (`[opcode][len][data...]`), reassembling it across BLE notifications.
   *
   * A notification carries at most one ATT payload — around 42 bytes at the
   * MTU the CYW20820 negotiates — and the transport surfaces one notification
   * per chunk, so any response longer than that arrives split. Firmware writes
   * the logical response contiguously, so the fragments simply concatenate in
   * order: accumulate until `want` data bytes have arrived instead of
   * assuming the first chunk holds the whole response.
   *
   * Firmware always emits the length byte after the opcode, but its absence is
   * tolerated (older/variant firmware) by treating the first byte as a prefix
   * only when it equals the requested length.
   *
   * `headerBytes` is how many bytes sit between the opcode and the payload:
   * 1 for the `[len]` of an InfoMem or daughter-card read, 3 for the
   * `[len][offsetLo][offsetHi]` a calibration-dump reply echoes back
   * (`Comms/shimmer_bt_uart.c:2119-2127`). The whole header is recognised — and
   * skipped — on the same condition either way, that its first byte is the
   * length that was asked for, so a response with no header at all still
   * reaches the caller intact.
   */
  /**
   * Accumulate temp-plane chunks onto `acc` until it holds at least `n` bytes.
   *
   * Resolves at once when it already does, so the common case costs nothing.
   * Registers no handler in that case either, which matters: the caller
   * carries straight on into its own handler with no gap in between, and
   * chunks arrive as transport tasks rather than microtasks, so nothing can
   * slip through the join.
   */
  private _awaitAtLeastBytes(
    acc: Uint8Array,
    n: number,
    timeoutMs: number,
    timeoutMessage: string,
    link = this._linkGeneration,
  ): Promise<Uint8Array> {
    if (acc.length >= n)
      return this._settledOnLink(Promise.resolve(acc), link, 'the rest of a response');
    const settled = new Promise<Uint8Array>((resolve, reject) => {
      let buf = acc;
      const t = setTimeout(() => {
        off();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      const handler = (chunk: Uint8Array): void => {
        if (!chunk || chunk.length === 0) return;
        buf = concatU8(buf, chunk);
        if (buf.length >= n) {
          clearTimeout(t);
          off();
          resolve(buf);
        }
      };
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError('the rest of a response'));
      });
    });
    return this._settledOnLink(settled, link, 'the rest of a response');
  }

  private async _readLengthPrefixedResponse(
    cmd: Uint8Array,
    respOpcode: number,
    expectedLen: number | 'declared',
    label: string,
    headerBytes = 1,
    ackTimeoutMs = 1500,
    responseTimeoutMs = 2000,
    expectedOffset?: number,
    // Defaulted before the write, so a reset at any later await is seen (see _waitForAck)
    link = this._linkGeneration,
  ): Promise<Uint8Array> {
    const remainder = await this._writeExpectingAck(cmd, ackTimeoutMs, link);
    const first =
      remainder && remainder[0] === respOpcode
        ? remainder
        : await this._waitForResponse(respOpcode, responseTimeoutMs, link);

    /* Bytes after the response opcode. */
    let acc = first[0] === respOpcode ? first.subarray(1) : first;

    /* `'declared'` is for the responses whose length the host cannot know in
     * advance because the firmware measures it — the Bluetooth module version
     * string is `strlen()` of whatever the module replied
     * (`Comms/shimmer_bt_uart.c:2092-2099`). The length byte is consumed here
     * and the header machinery below is then switched off, since the only
     * header there was has already been read. */
    let want: number;
    if (expectedLen === 'declared') {
      /* The length byte does not have to arrive with the opcode.
       * `_waitForResponse` resolves as soon as it sees the expected opcode,
       * and a BLE notification can be exactly `[opcode]` with everything else
       * following — a fragmentation case the continuation logic below handles
       * perfectly well once the length is known. Throwing here instead made
       * that case fail outright, so wait for the byte and only give up if it
       * never comes. */
      acc = await this._awaitAtLeastBytes(
        acc,
        1,
        responseTimeoutMs,
        `${label} response carried no length byte.`,
        link,
      );
      want = acc[0];
      /* Checked against the same cap the byte-stream framer uses, and for the
       * same reason: a length beyond what the firmware can produce means the
       * byte was not a length. Without this the two transports fail
       * differently — the framer refuses it outright, while a framed link
       * would sit waiting for bytes that cannot arrive and only give up on
       * the timeout. */
      const cap = DECLARED_LENGTH_RESPONSE_CAPS[respOpcode];
      if (cap !== undefined && want > cap) {
        throw new Error(
          `${label} declared ${want} bytes, more than the ${cap} this response can carry.`,
        );
      }
      acc = acc.subarray(1);
      headerBytes = 0;
      expectedOffset = undefined;
    } else {
      want = expectedLen;
    }

    /* Whether a header is present is decided by reading it, because a response
     * without one is a case this client supports (see the loopback test for an
     * InfoMem reply with no length byte). That check is unavoidably a guess for
     * a one-byte header: `[6][six bytes]` and `[six bytes beginning 0x06]` are
     * not distinguishable, and guessing wrong slices real data off the front.
     *
     * The three-byte calibration header is not in that position, so it is not
     * treated as if it were. Its two offset bytes echo the offset that was
     * requested, and checking them alongside the length turns a coincidence on
     * one byte into a coincidence on three. Previously only `buf[0]` was
     * examined and the offset bytes were ignored entirely. */
    const hasHeader = (buf: Uint8Array): boolean => {
      if (buf.length < headerBytes || buf[0] !== want) return false;
      if (headerBytes >= 3 && expectedOffset !== undefined) {
        return (buf[1] | (buf[2] << 8)) === expectedOffset;
      }
      return true;
    };
    const dataOf = (buf: Uint8Array): Uint8Array =>
      hasHeader(buf) ? buf.subarray(headerBytes) : buf;

    if (dataOf(acc).length >= want) {
      return dataOf(acc).slice(0, want);
    }

    /* Response is fragmented — collect the continuation chunks, which carry
     * raw payload bytes with no opcode of their own. */
    const settled = new Promise<Uint8Array>((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(
          new Error(
            `${label} returned ${dataOf(acc).length} of ${want} bytes (response truncated).`,
          ),
        );
      }, responseTimeoutMs);

      const handler = (chunk: Uint8Array): void => {
        if (!chunk || chunk.length === 0) return;
        /* Every chunk from here is continuation payload — deliberately NOT
         * filtering a lone 0xFF as a stray ACK, because a payload byte can be
         * 0xFF and dropping it would silently corrupt the record. The ACK for
         * this command was already consumed before this handler was registered,
         * and commands are issued one at a time, so no other ACK can arrive
         * mid-response. */
        acc = concatU8(acc, chunk);
        const data = dataOf(acc);
        if (data.length >= want) {
          clearTimeout(t);
          off();
          resolve(data.slice(0, want));
        }
      };
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError(`the rest of the ${label} response`));
      });
    });
    return this._settledOnLink(settled, link, `the rest of the ${label} response`);
  }

  async readInfoMem(address: number, length: number): Promise<Uint8Array> {
    return this._readInfoMem(address, length, this._linkGeneration);
  }

  /** {@link readInfoMem} on `link`, the link its operation began on. */
  private async _readInfoMem(address: number, length: number, link: number): Promise<Uint8Array> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
      throw new Error('InfoMem address must be an integer in 0..65535.');
    }
    if (!Number.isInteger(length) || length < 1 || length > 128) {
      throw new Error('InfoMem read length must be an integer in 1..128.');
    }

    this._emitStatus(`GET_INFOMEM ${length}B @ ${address} → waiting for ACK then RSP…`);
    const cmd = new Uint8Array([
      OPCODES.GET_INFOMEM_COMMAND,
      length & 0xff,
      address & 0xff,
      (address >> 8) & 0xff,
    ]);

    /* Response is [INFOMEM_RSP][length][data...]. The opcode is required (a raw
     * opcode-less chunk could be an unrelated notification, e.g. a 0x00-preamble
     * data frame, and must not be mis-captured as InfoMem payload); the length
     * byte is optional. Reads longer than one BLE notification are reassembled. */
    return this._readLengthPrefixedResponse(
      cmd,
      OPCODES.INFOMEM_RESPONSE,
      length,
      'InfoMem read',
      1,
      1500,
      2000,
      undefined,
      link,
    );
  }

  /**
   * Arm a one-shot soft reboot that the device performs as soon as this host
   * disconnects (SET_FEATURE / FEATURE_REBOOT_ON_DISCONNECT).
   *
   * Settings that firmware only reads at boot - notably the EEPROM brand
   * record's advertising names - otherwise need a manual power-cycle. The
   * reboot cannot happen while still connected, because the link has to drop
   * for the Bluetooth module to re-read its name; so the sequence is: write
   * settings, call this, then {@link disconnect}.
   *
   * Firmware skips the reboot while sensing so that it can never truncate an
   * active SD recording, and clears the request either way - it is strictly
   * one-shot and never carries into a later disconnect.
   *
   * Needs the release that brought the names record: LogAndStream v1.01.004
   * on a Shimmer3, v1.01.009 on a Shimmer3R
   * (`shimmer3SupportsRebootOnDisconnect`). On older firmware this throws
   * without sending anything. Firmware that has SET_FEATURE but not this
   * feature would NACK it, and firmware older than SET_FEATURE would run the
   * bytes as commands and ACK them.
   */
  async setRebootOnDisconnect(enabled: boolean): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const refusal = await this._rebootOnDisconnectRefusal();
    if (refusal) throw new Error(refusal);
    this._emitStatus(`SET_FEATURE reboot-on-disconnect=${enabled ? 1 : 0} → waiting for ACK…`);
    await this._writeExpectingAck(
      new Uint8Array([OPCODES.SET_FEATURE, BT_FEATURE.REBOOT_ON_DISCONNECT, enabled ? 1 : 0]),
      1500,
    );
    this._emitStatus(`Reboot-on-disconnect ${enabled ? 'armed' : 'cleared'}`);
  }

  /**
   * Why this firmware can't arm a reboot on disconnect, or null if it can
   * (`shimmer3SupportsRebootOnDisconnect`: LogAndStream v1.01.004 on a
   * Shimmer3, v1.01.009 on a Shimmer3R). A version that can't be read counts
   * as can't.
   *
   * As in {@link _hasSetFeature}, the device's hardware version is read only
   * where it decides, between the two thresholds, so firmware from v1.01.009
   * costs no extra round trip.
   */
  private async _rebootOnDisconnectRefusal(): Promise<string | null> {
    let fw: Shimmer3FwVersion | null = null;
    try {
      const v = await this.readFwVersion();
      fw = { firmwareIdentifier: v.fwId, major: v.major, minor: v.minor, internal: v.patch };
      if (shimmer3SupportsRebootOnDisconnect(fw, HW_ID.SHIMMER_3R)) return null;
      if (shimmer3SupportsRebootOnDisconnect(fw, HW_ID.SHIMMER_3)) {
        const { hardwareVersion } = await this.readDeviceVersion();
        if (shimmer3SupportsRebootOnDisconnect(fw, hardwareVersion)) return null;
      }
    } catch {
      // Refused below, with whatever version was read
    }
    return shimmer3RebootOnDisconnectRefusal(fw);
  }

  /**
   * Opt this connection in to (or out of) the event channel's records
   * (SET_FEATURE / FEATURE_EVENT_STREAM, DEV-971). Once in, every button and
   * TTL record arrives on {@link onEventRecord}, starting with the inputs'
   * state at the opt-in, whether or not the device is streaming or logging.
   *
   * It lasts for this connection only: the firmware clears it on connect and
   * on disconnect, so call it again after every reconnection. It enables no
   * input - configuration byte 232 decides which are recorded - but it does
   * arm an enabled TTL input outside a logging session.
   *
   * @returns false when the firmware NACKs feature 3, which is how firmware
   *   without the event channel answers, or is older than SET_FEATURE itself
   *   and so is not asked (`_hasSetFeature`); true once it is ACKed
   */
  async setEventStream(enabled: boolean): Promise<boolean> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!(await this._hasSetFeature())) {
      this._emitStatus('Event stream not supported by this firmware (older than SET_FEATURE)');
      return false;
    }
    this._emitStatus(`SET_FEATURE event-stream=${enabled ? 1 : 0} → waiting for ACK…`);
    /* Before the write, not after the ACK: the firmware sends the inputs' state
     * straight after its ACK, often in the same notification. */
    if (enabled) this._eventFramesPossible = true;
    try {
      await this._writeExpectingAck(
        new Uint8Array([OPCODES.SET_FEATURE, BT_FEATURE.EVENT_STREAM, enabled ? 1 : 0]),
        1500,
      );
    } catch (e) {
      if (e instanceof Error && e.message === 'NACK received') {
        this._emitStatus('Event stream not supported by this firmware (feature 3 NACKed)');
        return false;
      }
      throw e;
    }
    this._emitStatus(`Event stream ${enabled ? 'on' : 'off'}`);
    return true;
  }

  /**
   * Opt this connection in to (or out of) the NACK for a log start the
   * firmware cannot carry out (SET_FEATURE / FEATURE_LOG_START_NACK,
   * DEV-1701). Opted in, a START_LOGGING or START_SDBT sent while the sensor
   * is docked, on USB power, without a card, with an SD file error or with
   * logging off in byte 232 is NACKed and starts nothing, and
   * {@link startLogging} and {@link startStreamingAndLogging} throw
   * {@link LogStartRefusedError}. Without it the firmware ACKs such a start
   * and does nothing.
   *
   * {@link connect} calls this unless
   * {@link Shimmer3RClientOptions.logStartNack} is false. It lasts for this
   * connection only: the firmware clears it on connect and on disconnect.
   *
   * @returns false when the firmware is older than SET_FEATURE and so is not
   *   asked (`_hasSetFeature`: it would run the bytes as commands), or NACKs
   *   feature 4, which is how firmware without the opt-in answers; true once
   *   it is ACKed
   */
  async setLogStartNack(enabled: boolean): Promise<boolean> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const link = this._linkGeneration;
    if (!(await this._hasSetFeature())) {
      this._emitStatus('Log-start NACK not supported by this firmware (older than SET_FEATURE)');
      return false;
    }
    this._emitStatus(`SET_FEATURE log-start-nack=${enabled ? 1 : 0} → waiting for ACK…`);
    try {
      await this._writeExpectingAck(
        new Uint8Array([OPCODES.SET_FEATURE, BT_FEATURE.LOG_START_NACK, enabled ? 1 : 0]),
        1500,
      );
    } catch (e) {
      if (e instanceof Error && e.message === 'NACK received') {
        if (this._linkGeneration === link) this._logStartNack = false;
        this._emitStatus('Log-start NACK not supported by this firmware (feature 4 NACKed)');
        return false;
      }
      throw e;
    }
    if (this._linkGeneration === link) this._logStartNack = enabled;
    this._emitStatus(`Log-start NACK ${enabled ? 'on' : 'off'}`);
    return true;
  }

  /**
   * Whether this connection is opted in to the refused-log-start NACK
   * ({@link setLogStartNack}): if not, a log start the firmware cannot carry
   * out is ACKed, and only {@link getStatus} tells that no log started.
   */
  get logStartNack(): boolean {
    return this._logStartNack;
  }

  /**
   * Ask the device whether its firmware has the event channel, and with it
   * configuration byte 232 (DEV-971): {@link setEventStream} with `false`,
   * which firmware with SET_FEATURE answers - ACK with the event channel, NACK
   * without - and which changes nothing, since a connection starts opted out.
   * Firmware older than SET_FEATURE is not asked, and has no event channel.
   *
   * Pass the answer to the InfoMem context as `eventChannel`, which is what
   * brings byte 232 into the layout and the field schema. The version alone
   * cannot say: the builds that have it report the release before them.
   */
  async supportsEventChannel(): Promise<boolean> {
    return this.setEventStream(false);
  }

  /**
   * Whether the firmware has SET_FEATURE (0xB7) and NACKs a feature it does
   * not know: it came with log-and-stream-common, in LogAndStream_Shimmer3R
   * v1.00.052 and LogAndStream_Shimmer3 v1.00.017 (`shimmer3SupportsSetFeature`,
   * the Java driver's `ShimmerVerObject.isSupportedSetFeature`). Older firmware
   * drops the 0xB7 byte unanswered and runs the two bytes after it as
   * commands, and ACKs them, so a SET_FEATURE there would read as accepted.
   *
   * The device's own hardware version decides which threshold applies
   * (DEV-1631): this client drives a Shimmer3 too, and gating every device at
   * the Shimmer3R's v1.00.052 refused a Shimmer3 on any release it has. It is
   * read only where it decides, between the two thresholds, so firmware from
   * v1.00.052 costs no extra round trip.
   */
  private async _hasSetFeature(): Promise<boolean> {
    try {
      const v = await this.readFwVersion();
      const fw = { firmwareIdentifier: v.fwId, major: v.major, minor: v.minor, internal: v.patch };
      if (shimmer3SupportsSetFeature(fw, HW_ID.SHIMMER_3R)) return true;
      if (!shimmer3SupportsSetFeature(fw, HW_ID.SHIMMER_3)) return false;
      const { hardwareVersion } = await this.readDeviceVersion();
      return shimmer3SupportsSetFeature(fw, hardwareVersion);
    } catch {
      return false;
    }
  }

  /**
   * Read the event channel's status (GET_EVENT_CHANNEL_STATUS_COMMAND 0xB9 →
   * `[ACK][0xBA][9 bytes]`): which inputs the configuration enables, whether
   * this connection is opted in, whether an event file is open or has failed,
   * whether the TTL input is armed or throttled, each input's state, and the
   * link's counters.
   *
   * Firmware without the event channel does not answer, so this times out
   * there.
   *
   * HARDWARE-VERIFY: from the firmware source (`ShimEvt_buildStatus`) only.
   */
  async getEventChannelStatus(): Promise<EventChannelStatus> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const link = this._linkGeneration;
    const remainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.GET_EVENT_CHANNEL_STATUS_COMMAND]),
      1500,
    );
    const rsp =
      remainder && remainder[0] === OPCODES.EVENT_CHANNEL_STATUS_RESPONSE
        ? remainder
        : await this._waitForResponse(OPCODES.EVENT_CHANNEL_STATUS_RESPONSE, 1500, link);
    if (
      rsp[0] !== OPCODES.EVENT_CHANNEL_STATUS_RESPONSE ||
      rsp.length < 1 + EVENT_CHANNEL_STATUS_LENGTH
    ) {
      throw new Error(`Malformed event channel status (${rsp.length} bytes).`);
    }
    return parseEventChannelStatus(rsp.subarray(1, 1 + EVENT_CHANNEL_STATUS_LENGTH));
  }

  /**
   * Ask the device whether its firmware records audio (DEV-99): configuration
   * byte 233, status byte 1's audio bits, and `GET_AUDIO_STATUS_COMMAND`.
   * Pass the answer to the InfoMem context as `audio`, which is what brings
   * byte 233 into the layout and the field schema.
   *
   * LogAndStream_Shimmer3R v1.01.026 is the first release with audio, but the
   * development builds before it that have audio report v1.01.025, the
   * release they were cut from. So the version answers for every release, and
   * the device is asked only on v1.01.025:
   *
   * 1. Firmware older than v1.01.025, or not LogAndStream, is ruled out by its
   *    version ({@link shimmer3RMayRecordAudio}) and is sent nothing.
   * 2. v1.01.026 or later records audio ({@link shimmer3RRecordsAudio}), and
   *    is sent nothing either.
   * 3. On v1.01.025 this sends `GET_AUDIO_STATUS_COMMAND` (0xBC) and waits a
   *    second (`AUDIO_PROBE_TIMEOUT_MS`): a status reply is yes, silence no.
   *
   * The probe is safe on firmware without audio, which SET_FEATURE was not:
   * 0xBC was never a command before DEV-99, and it takes no arguments, so
   * older firmware drops the one byte unanswered and there is nothing after
   * it to run as a command. The cost is the timeout, once per link: the
   * answer is cached until the next connect.
   *
   * Not while streaming ({@link getAudioStatus}); ask at connect.
   *
   * HARDWARE-VERIFY: from the firmware source. Neither answer has been seen
   * from a unit: not the reply from a DEV-99 build, nor the silence from an
   * older one.
   */
  async supportsAudio(): Promise<boolean> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._audioSupport !== null) return this._audioSupport;
    const link = this._linkGeneration;
    const byVersion = await this._audioByVersion();
    let answer = byVersion === 'yes';
    if (byVersion === 'ask') {
      try {
        await this.getAudioStatus(AUDIO_PROBE_TIMEOUT_MS);
        answer = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        /* Silence is firmware without the command. Anything else - a link
           reset, the link busy, a reply that would not parse - says nothing
           about the firmware, so it is not remembered. */
        if (msg !== 'ACK timeout' && msg !== 'NACK received') throw e;
        this._emitStatus('Audio recording not supported by this firmware (0xBC unanswered)');
      }
    }
    if (this._linkGeneration === link) this._audioSupport = answer;
    return answer;
  }

  /**
   * What the firmware's version says about audio: 'yes' from v1.01.026
   * ({@link shimmer3RRecordsAudio}), 'ask' on v1.01.025
   * ({@link shimmer3RMayRecordAudio}), 'no' otherwise.
   */
  private async _audioByVersion(): Promise<'yes' | 'ask' | 'no'> {
    try {
      const v = await this.readFwVersion();
      const fw = { firmwareIdentifier: v.fwId, major: v.major, minor: v.minor, internal: v.patch };
      if (shimmer3RRecordsAudio(fw, HW_ID.SHIMMER_3R)) return 'yes';
      return shimmer3RMayRecordAudio(fw, HW_ID.SHIMMER_3R) ? 'ask' : 'no';
    } catch {
      return 'no';
    }
  }

  /**
   * Read the audio recorder's status (GET_AUDIO_STATUS_COMMAND 0xBC →
   * `[ACK][0xBD][32 bytes]`, DEV-99): the mode configured, the recorder's
   * state and first fault, and this session's counters.
   *
   * Firmware without audio does not answer, so this times out there; ask
   * {@link supportsAudio} first. The firmware answers while streaming too, but
   * between packets this client's stream parser takes only bare replies, event
   * frames and status pushes, so it refuses while streaming rather than lose
   * the reply. The status bits ({@link onDeviceStatus}) follow a recording
   * while streaming.
   *
   * HARDWARE-VERIFY: from the firmware source (`PlatAudio_buildStatus`) only.
   *
   * @param timeoutMs how long to wait for the ACK, and then the reply
   */
  async getAudioStatus(timeoutMs = 1500): Promise<AudioStatus> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Cannot read the audio status while streaming');
    const link = this._linkGeneration;
    const remainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.GET_AUDIO_STATUS_COMMAND]),
      timeoutMs,
    );
    const rsp =
      remainder && remainder[0] === OPCODES.AUDIO_STATUS_RESPONSE
        ? remainder
        : await this._waitForResponse(OPCODES.AUDIO_STATUS_RESPONSE, timeoutMs, link);
    if (rsp[0] !== OPCODES.AUDIO_STATUS_RESPONSE || rsp.length < 1 + AUDIO_STATUS_LENGTH) {
      throw new Error(`Malformed audio status (${rsp.length} bytes).`);
    }
    return parseAudioStatus(rsp.subarray(1, 1 + AUDIO_STATUS_LENGTH));
  }

  /**
   * Read the board's SR identity — `{boardId, boardRev, specialRev}`, the
   * first three bytes of the daughter-card id page
   * (GET_DAUGHTER_CARD_ID_COMMAND 0x66 → `[0x65][length][bytes…]`,
   * `Comms/shimmer_bt_uart.c:1308-1317, 2268-2277`).
   *
   * This is the page the firmware caches at boot, not a live EEPROM read, so
   * it answers even on a board whose EEPROM has since gone away. Returns null
   * when the page holds either "nothing here" pattern — all zeroes, never
   * written, or all 0xFF, erased — which {@link parseExpansionBoard} decides
   * through {@link isShimmerSrBoardValid}.
   *
   * Despite the name there is no separate expansion board on a Shimmer3R: the
   * page carries the SR code of the board itself, drawn from the same table
   * the Shimmer3 uses. Pair it with {@link describeShimmerHardware} to get a
   * line like `Shimmer3R GSR+ (SR48-3-0)`.
   *
   * On a classic Shimmer3 the board also decides {@link imuGeneration}, and
   * with it the default calibrations for the inertial channels and the old
   * IMU's big-endian mag. That is `Shimmer3Client.readExpansionBoard`'s rule,
   * and a blank page means the old IMU there too. Call it before
   * {@link inquiry}, which builds the schema, and after
   * {@link readDeviceVersion}, which says whether the device is a Shimmer3.
   * Shimmer Capture Web does both on connect.
   */
  async readSrBoard(): Promise<ShimmerSrBoard | null> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const link = this._linkGeneration;
    this._emitStatus('GET_DAUGHTER_CARD_ID → waiting for ACK then RSP…');
    const payload = await this._readLengthPrefixedResponse(
      new Uint8Array([OPCODES.GET_DAUGHTER_CARD_ID_COMMAND, 3, 0]),
      OPCODES.DAUGHTER_CARD_ID_RESPONSE,
      3,
      'Daughter-card id read',
    );
    const board = parseExpansionBoard(payload);
    /* Stored before the status line, which runs onStatus and can end the link,
       and only for the link it was read on: the next sensor's IMU is not this
       one's. */
    if (this._linkGeneration === link) {
      this._srBoardRead = { board };
      this._reselectDeviceCalibrations();
    }
    const imu =
      this.generation === 'shimmer3' && this._linkGeneration === link
        ? ` → ${this.imuGeneration ?? 'old'} IMU` +
          (this._imuGenerationOption !== undefined
            ? ` (imuGeneration option '${this._imuGenerationOption}' kept)`
            : '')
        : '';
    this._emitStatus(
      (board ? `SR board ${formatShimmerSrCode(board)}` : 'SR board id page is blank') + imu,
    );
    return board;
  }

  /**
   * Program the board's SR identity — the counterpart of {@link readSrBoard},
   * and what Consensys's factory "Program Exp. Board ID" does over a dock.
   *
   * Writes the whole 16-byte identity page, `[boardId, boardRev, specialRev,
   * 0xFF × 13]` ({@link buildShimmerSrIdPage}), with SET_DAUGHTER_CARD_ID_COMMAND
   * (0x64, `[0x64][16][offset 0][page…]` → ACK; `Comms/shimmer_bt_uart.c`,
   * `SET_DAUGHTER_CARD_ID_COMMAND`), then reads the page back and returns what
   * it read. A read-back that differs from what was written throws: the ACK
   * alone proves nothing, because the firmware acknowledges an out-of-range
   * write without writing anything.
   *
   * The firmware writes the EEPROM and its cached copy of the page together,
   * so the read-back sees the new board at once. What the firmware decided
   * from the old board at boot (which sensors are fitted, which pressure
   * chip, whether ExG is there) does not change until the sensor restarts,
   * so a host should have the sensor rebooted before it is used as the new
   * board.
   *
   * Refused while streaming here, and by the firmware while it is sensing
   * (`ShimBt_isCmdBlockedWhileSensing`), as every SET is.
   *
   * HARDWARE-VERIFY: the command and the read-back follow the firmware
   * source; no Shimmer3R has been reprogrammed over this client yet.
   */
  async writeSrBoard(board: ShimmerSrBoard): Promise<ShimmerSrBoard> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Cannot program the SR number while streaming');
    const page = buildShimmerSrIdPage(board);
    const link = this._linkGeneration;
    const code = formatShimmerSrCode(board);
    this._emitStatus(`SET_DAUGHTER_CARD_ID ${code} → waiting for ACK…`);
    const cmd = new Uint8Array(3 + page.length);
    cmd[0] = OPCODES.SET_DAUGHTER_CARD_ID_COMMAND;
    cmd[1] = page.length;
    cmd[2] = 0;
    cmd.set(page, 3);
    await this._writeExpectingAck(cmd, 1500, link);
    if (link !== this._linkGeneration) {
      throw new Error('The link was reset before the SR number could be read back');
    }
    const readBack = await this.readSrBoard();
    if (!readBack || !isSameShimmerSrBoard(readBack, board)) {
      throw srReadBackError(board, readBack);
    }
    this._emitStatus(`SR number programmed: ${code}`);
    return readBack;
  }

  /**
   * Read what the Bluetooth module says its own version is
   * (GET_BT_VERSION_STR_COMMAND 0xA1 → `[0xA2][length][ASCII…]`,
   * `Comms/shimmer_bt_uart.c:2092-2099`).
   *
   * The length is the firmware's `strlen()` of the module's reply, so the host
   * cannot know it in advance — and the Shimmer3R's reply is around seventy
   * characters, more than one BLE notification carries, so the reassembly in
   * the read helper is load-bearing here.
   *
   * What comes back differs by platform, which is why the result is parsed
   * rather than returned as a string: a Shimmer3 forwards the RN module's own
   * banner (minus the `CMD>` prompt the firmware strips), while a Shimmer3R
   * returns a line the Shimmer firmware composes from the CYW20820's binary
   * version record. {@link parseBluetoothModuleVersion} covers both and keeps
   * the raw text either way.
   *
   * An empty reply is not an error: `btVerStrResponse` starts zeroed and is
   * only filled once the module has answered the firmware's own query, so a
   * sensor asked early enough — or one whose module never replied — reports a
   * zero length. That arrives as `family: 'unknown'` with the label
   * `'not reported'`.
   */
  async readBtModuleVersion(): Promise<BluetoothModuleVersion> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._emitStatus('GET_BT_VERSION_STR → waiting for ACK then RSP…');
    const payload = await this._readLengthPrefixedResponse(
      new Uint8Array([OPCODES.GET_BT_VERSION_STR_COMMAND]),
      OPCODES.BT_VERSION_STR_RESPONSE,
      'declared',
      'Bluetooth module version read',
    );
    const parsed = parseBluetoothModuleVersion(payload);
    this._emitStatus(`Bluetooth module: ${parsed.label}`);
    return parsed;
  }

  /**
   * The `optionalServices` this client requests when it opens the Web
   * Bluetooth picker: the Shimmer3R service, the Bluetooth module's OTA
   * update services, and any {@link Shimmer3RClientOptions.optionalServices}.
   * A host that builds its own `requestDevice` options must request the same
   * list, or {@link updateBtModuleFirmware} cannot run on that connection.
   */
  requestedOptionalServices(): string[] {
    return [
      ...new Set([this.serviceUUID, ...IF820_OTA_SERVICE_UUIDS, ...this._extraOptionalServices]),
    ];
  }

  /**
   * Update the Bluetooth module's (IF820) firmware over this BLE connection.
   * `image` is the module's `.ota.bin`. See {@link runIf820OtaUpdate} for the
   * protocol.
   *
   * Refused while streaming, and only possible over Web Bluetooth — the
   * module is updated by its own GATT service, which a Bluetooth Classic or
   * USB link cannot reach.
   *
   * Deliberately does NOT arm reboot-on-disconnect. After VERIFY the module
   * resets and spends a moment switching to the new image; on the transparent
   * data path (every fielded v1.4.16.16 module) the MCU sees that reset as a
   * disconnect at once, and an armed reboot then cuts the module's power
   * mid-switch, so it comes back on the OLD image although VERIFY succeeded
   * (bench, 15BC, SWO-logged, 2026-10-11). Firmware with DEV-1164's
   * unexpected-module-boot handling reboots the MCU itself once the module
   * has come back, and so reports the new version; older firmware keeps the
   * old version string, and possibly a dead module link, until the sensor is
   * power-cycled.
   *
   * Resolves once the module has accepted the image; expect a disconnect
   * shortly after. Reconnect with a {@link WebBluetoothTransport} given the
   * same {@link device} to avoid a second picker.
   *
   * Refused unless the sensor is a Shimmer3R on LogAndStream
   * {@link IF820_OTA_MIN_SENSOR_FIRMWARE} or later (see
   * {@link if820OtaSensorSupport}).
   *
   * A second call while an update is running on this connection is refused
   * ({@link runIf820OtaUpdate} allows one per device).
   *
   * HARDWARE-VERIFY: run end to end on a Shimmer3R from Chrome; the fallback
   * that reconnects after a stalled 512-byte write has not been, on hardware —
   * see the note in `if820Ota.ts`.
   */
  async updateBtModuleFirmware(
    image: ArrayBuffer | Uint8Array,
    opts: If820OtaOptions = {},
  ): Promise<If820OtaResult> {
    const t = this._transport;
    if (!t) throw new Error('Not connected');
    if (!(t instanceof WebBluetoothTransport) || !t.device) {
      throw new Error(
        'The Bluetooth module can only be updated over a BLE (Web Bluetooth) connection.',
      );
    }
    if (this._streaming || this._streamStarting > 0) {
      throw new Error('Stop streaming before updating the Bluetooth module firmware.');
    }
    /* Taken before the version reads below, not just inside
     * runIf820OtaUpdate: a second call must not get as far as putting its own
     * reads on the link alongside the first's. */
    if (this._btModuleUpdateRunning) {
      throw new If820OtaError('A Bluetooth module update is already running on this device');
    }
    if (this._btModuleReconnect) {
      throw new If820OtaError(
        "The previous Bluetooth module update's reconnect is still in progress; try again shortly.",
      );
    }
    /* The per-device lease too, before any link traffic: another client, or
     * a direct runIf820OtaUpdate, on this same device must not be mid-update
     * while this one sends its version reads, nor get past them alongside. */
    const releaseLease = acquireIf820OtaDeviceLease(t.device);
    this._btModuleUpdateDevice = t.device;
    const abandoned: Promise<unknown>[] = [];
    this._btModuleUpdateRunning = true;
    try {
      /* Both reads are cached after the first on a link, so this normally
       * costs nothing: a host reads them on connect. */
      const hw = await this.readDeviceVersion();
      const fw = await this.readFwVersion();
      const support = if820OtaSensorSupport({
        hardwareVersion: hw.hardwareVersion,
        firmwareId: fw.fwId,
        major: fw.major,
        minor: fw.minor,
        internal: fw.patch,
      });
      if (!support.supported) throw new Error(support.message);
      /* Again, after the reads: startStreaming refuses once the guard above is
       * set, but a stream started just before it is only visible now. */
      if (this._streaming || this._streamStarting > 0) {
        throw new Error('Stop streaming before updating the Bluetooth module firmware.');
      }
      /* A fallback reconnect goes through this client, on the same transport
       * and so the same device (no picker), so the client's own link is
       * rebuilt with it rather than left holding the dropped connection's
       * handles. */
      return await runIf820OtaUpdateUnderLease(
        t.device,
        image,
        {
          ...opts,
          reconnect: opts.reconnect ?? (() => this._reconnectForBtModuleUpdate(t)),
        },
        (work) => abandoned.push(work),
      );
    } finally {
      this._btModuleUpdateRunning = false;
      /* Link work still in flight keeps the device leased until it settles:
       * this client's own fallback reconnect, and anything the update gave up
       * on (a caller's own reconnect, an unanswered write) - any of it may
       * still change the link, which no other update on the device may
       * share. */
      // Re-read: the update may have set it since the check at the top.
      const pending = this._btModuleReconnect as Promise<void> | null;
      if (pending) abandoned.push(pending);
      if (abandoned.length) {
        void Promise.allSettled(abandoned).then(releaseLease);
      } else {
        releaseLease();
      }
    }
  }

  /**
   * Resolves once no Bluetooth module update holds this connection's device:
   * at once if none does, or when the link is not Web Bluetooth. A failed or
   * cancelled {@link updateBtModuleFirmware} can keep the device for a while
   * after it rejects, until link work it gave up on has settled; a host that
   * locks its UI during the update waits on this before unlocking.
   */
  whenBtModuleUpdateIdle(): Promise<void> {
    /* The device the last update ran on, as well as the current link's: a
     * host that disconnected or switched link after a failed update must
     * still wait for the device that update is holding. */
    const devices = new Set<BluetoothDevice>();
    if (this._btModuleUpdateDevice) devices.add(this._btModuleUpdateDevice);
    const t = this._transport;
    if (t instanceof WebBluetoothTransport && t.device) devices.add(t.device);
    return Promise.all([...devices].map((d) => whenIf820OtaDeviceIdle(d))).then(() => {});
  }

  /** The device {@link updateBtModuleFirmware} last ran on. */
  private _btModuleUpdateDevice: BluetoothDevice | null = null;

  /** Set for the whole of {@link updateBtModuleFirmware}. */
  private _btModuleUpdateRunning = false;
  /** The update's fallback reconnect while it is in flight; see below. */
  private _btModuleReconnect: Promise<void> | null = null;

  /**
   * The module update's fallback reconnect, one at a time. The update gives
   * up on an attempt that runs past its timeout, but connect() itself cannot
   * be stopped, and a second one started alongside it would leave the two
   * resetting this client's link and protocol state over each other. So a
   * later attempt waits on the same connect rather than starting another,
   * and a new update is refused until it has settled; a late one that
   * completes after the update has ended just leaves the client connected.
   */
  private _reconnectForBtModuleUpdate(t: ShimmerTransport): Promise<void> {
    if (!this._btModuleReconnect) {
      this._btModuleReconnect = this.connect(t).finally(() => {
        this._btModuleReconnect = null;
      });
    }
    return this._btModuleReconnect;
  }
  /** Stream starts still waiting for their ACK, before `_streaming` is set. */
  private _streamStarting = 0;

  /** Streaming would share the link with the module update's transfer. */
  private _refuseWhileBtModuleUpdating(what: string): void {
    if (this._btModuleUpdateRunning) {
      throw new Error(`${what} is not possible while the Bluetooth module firmware is updating.`);
    }
  }

  /**
   * Read from the daughter-card (expansion board) EEPROM memory. `offset` is a
   * HOST offset — firmware maps it past the first (HW details) EEPROM page, so
   * host offsets 0..2031 cover absolute EEPROM bytes 16..2047.
   */
  async readDaughterCardMem(offset: number, length: number): Promise<Uint8Array> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!Number.isInteger(offset) || offset < 0 || offset > 2031) {
      throw new Error('Daughter-card mem offset must be an integer in 0..2031.');
    }
    if (!Number.isInteger(length) || length < 1 || length > 128 || offset + length > 2032) {
      throw new Error('Daughter-card mem read must be 1..128 bytes within 0..2031.');
    }

    this._emitStatus(`GET_DAUGHTER_CARD_MEM ${length}B @ ${offset} → waiting for ACK then RSP…`);
    const cmd = new Uint8Array([
      OPCODES.GET_DAUGHTER_CARD_MEM_COMMAND,
      length & 0xff,
      offset & 0xff,
      (offset >> 8) & 0xff,
    ]);

    /* Response is [DAUGHTER_CARD_MEM_RSP][length][data...] — same framing
     * rationale as readInfoMem() above. The 64-byte brand record exceeds one
     * BLE notification, so the reassembly in the helper is load-bearing here. */
    return this._readLengthPrefixedResponse(
      cmd,
      OPCODES.DAUGHTER_CARD_MEM_RESPONSE,
      length,
      'Daughter-card mem read',
    );
  }

  /**
   * Write to the daughter-card (expansion board) EEPROM memory. `offset` is a
   * HOST offset (see {@link readDaughterCardMem}). Max 128 bytes per write.
   */
  async writeDaughterCardMem(offset: number, data: Uint8Array): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!Number.isInteger(offset) || offset < 0 || offset > 2031) {
      throw new Error('Daughter-card mem offset must be an integer in 0..2031.');
    }
    if (data.length < 1 || data.length > 128 || offset + data.length > 2032) {
      throw new Error('Daughter-card mem write must be 1..128 bytes within 0..2031.');
    }

    this._emitStatus(`SET_DAUGHTER_CARD_MEM ${data.length}B @ ${offset} → waiting for ACK…`);
    const cmd = new Uint8Array(4 + data.length);
    cmd[0] = OPCODES.SET_DAUGHTER_CARD_MEM_COMMAND;
    cmd[1] = data.length & 0xff;
    cmd[2] = offset & 0xff;
    cmd[3] = (offset >> 8) & 0xff;
    cmd.set(data, 4);
    await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('Daughter-card mem write ACKed');
  }

  /**
   * Read the device's MAC address from InfoMem and return it as 12 uppercase hex
   * characters (e.g. "2601140185B8") — byte order as stored, matching the
   * identifier format used by Verisense.
   */
  async getMacAddress(): Promise<string> {
    const bytes = await this.readInfoMem(INFOMEM_MAC_OFFSET, MAC_LENGTH);
    const mac = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();

    if (INVALID_MAC_IDS.includes(mac)) {
      throw new Error(`Device reported an unprovisioned MAC (${mac}).`);
    }
    this._emitStatus(`Device MAC: ${mac}`);
    return mac;
  }

  // ---------------------------------------------------------------------------
  // InfoMem configuration over the radio
  // ---------------------------------------------------------------------------

  /**
   * Write one chunk of the device's InfoMem (SET_INFOMEM_COMMAND 0x8C, args
   * `[len][offsetLo][offsetHi][data…]`), resolving on the firmware's ACK — the
   * counterpart of {@link readInfoMem}, and the primitive that made configuring
   * a sensor over the radio possible at all: until this existed the client could
   * read the configuration image a page at a time and had no way to put one
   * back.
   *
   * `data` is at most 128 bytes, the firmware's own ceiling for the command
   * (`Comms/shimmer_bt_uart.c:1322-1327`, which also requires
   * `offset + len <= NV_NUM_RWMEM_BYTES`, 512 on this firmware); a longer chunk
   * or an out-of-range offset is NACKed rather than truncated. Most callers want
   * {@link writeInfoMemBytes} or {@link writeInfoMemConfig}, which chunk a whole
   * image for them; this is the byte-level escape hatch.
   *
   * The firmware refuses every SET while it is sensing
   * (`ShimBt_isCmdBlockedWhileSensing`, 0x8C included), so a write during
   * streaming or SD logging comes back as a NACK.
   *
   * The command layout is the Java driver's and the firmware's. Whole images in
   * 128-byte chunks have gone through it over classic Bluetooth to a Shimmer3R
   * (LogAndStream v1.01.032) and a Shimmer3 (v1.01.016), each read back as
   * written apart from what the firmware corrects: byte 230, the SD-config
   * delay flag, which it sets after the write, and an LSM6DSV rate too low for
   * the sampling rate, which it raised (21 Dec 2026).
   *
   * HARDWARE-VERIFY: not yet run over BLE, nor with chunks of other sizes or
   * starting away from a page base.
   */
  async writeInfoMem(address: number, data: Uint8Array): Promise<void> {
    return this._writeInfoMem(address, data, this._linkGeneration);
  }

  /** {@link writeInfoMem} on `link`, the link its operation began on. */
  private async _writeInfoMem(address: number, data: Uint8Array, link: number): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
      throw new Error('InfoMem address must be an integer in 0..65535.');
    }
    if (data.length < 1 || data.length > INFOMEM_PAGE_SIZE) {
      throw new Error(`InfoMem write must be 1..${INFOMEM_PAGE_SIZE} bytes.`);
    }
    this._emitStatus(`SET_INFOMEM ${data.length}B @ ${address} → waiting for ACK…`);
    const cmd = new Uint8Array(4 + data.length);
    cmd[0] = OPCODES.SET_INFOMEM_COMMAND;
    cmd[1] = data.length & 0xff;
    cmd[2] = address & 0xff;
    cmd[3] = (address >> 8) & 0xff;
    cmd.set(data, 4);
    await this._writeExpectingAck(cmd, 1500, link);
    this._emitStatus('InfoMem write ACKed');
  }

  /**
   * Read the whole {@link INFOMEM_SIZE}-byte configuration image in 128-byte
   * page reads (D → C → B), reassembled in order.
   *
   * The page addresses sent depend on the firmware and hardware — legacy MSP430
   * absolute 0x1800/0x1880/0x1900 versus flat 0/128/256 — and are resolved by
   * {@link resolveInfoMemLayout} from the device's own version replies, never
   * hard-coded here. A Shimmer3 on old firmware genuinely addresses its InfoMem
   * differently from a Shimmer3R, and this client talks to both, so the version
   * reads that {@link _infoMemCtx} performs are load-bearing rather than
   * defensive.
   */
  async readInfoMemBytes(): Promise<Uint8Array> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    // Every page from one device: a reconnect between pages must not mix two
    const link = this._linkGeneration;
    return this._readInfoMemBytesImpl(await this._infoMemCtx(), link);
  }

  /**
   * Write a whole {@link INFOMEM_SIZE}-byte configuration image, chunked, each
   * chunk resolving on its own ACK.
   *
   * `opts.chunkBytes` defaults to **128 on every transport**, so the image goes
   * out as whole pages at 0, 128 and 256: the dock path's page-at-a-time write,
   * and what Consensys sends. 128 is also the firmware's ceiling for the
   * command.
   *
   * Pass a smaller `chunkBytes` only for a device whose firmware has the
   * DEV-1562 fix, or for a test. Firmware up to v1.01.027 keeps calibration
   * from a chunk only when the chunk starts at 0 or 128, so 64-byte chunks
   * silently revert the gyro, mag and wide-range accel calibration there. See
   * {@link INFOMEM_WRITE_CHUNK_BYTES}.
   *
   * The firmware does its own bookkeeping on a chunk that starts exactly at a
   * page base: writing offset 0 makes it regenerate the calibration dump from
   * config bytes, and writing offset 128 makes it overwrite the MAC bytes and
   * (on a Shimmer3R) regenerate the dump again
   * (`Comms/shimmer_bt_uart.c:1322-1360`). It also runs `checkAndCorrectConfig`
   * after every chunk, so between pages the image is briefly part old and part
   * new, the same window the dock write has.
   *
   * Refuses while this client believes it is streaming: the firmware NACKs a
   * SET mid-stream, and a NACK partway through would leave a half-written image
   * on the device, which is far worse than not starting.
   */
  async writeInfoMemBytes(bytes: Uint8Array, opts: { chunkBytes?: number } = {}): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (bytes.length !== INFOMEM_SIZE) {
      throw new Error(`writeInfoMemBytes expects ${INFOMEM_SIZE} bytes, got ${bytes.length}`);
    }
    this._assertNotSensingForConfigWrite('InfoMem write');
    // Every chunk to one device: a reconnect must not finish the image on another
    const link = this._linkGeneration;
    return this._writeInfoMemBytesImpl(
      await this._infoMemCtx(),
      bytes,
      this._infoMemChunkBytes(opts.chunkBytes),
      link,
    );
  }

  /**
   * Read and decode the device's configuration — {@link readInfoMemBytes}
   * followed by {@link parseInfoMem} against the same resolved layout, so every
   * field arrives named rather than as an offset a caller has to know.
   */
  async readInfoMemConfig(): Promise<InfoMemDeviceConfig> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const link = this._linkGeneration;
    const ctx = await this._infoMemCtx();
    const config = parseInfoMem(await this._readInfoMemBytesImpl(ctx, link), ctx);
    // Not the old device's settings over the next link's, after a reset since
    if (this._linkGeneration !== link) throw this._linkResetError('the configuration');
    this._adoptConfigForCalibration(config);
    return config;
  }

  /**
   * Take from a configuration image the few settings the streaming conversion
   * depends on.
   *
   * A side effect on a read, which is worth justifying: without it a host that
   * reads the image — which every connect does — still converts ExG counts
   * against the chip's default gain, because the stored banks are the only
   * statement of it available before a stream starts and `readExgConfig`
   * cannot run during one. The values are the device's own; nothing here
   * overrides something a host set more recently, because the image IS what the
   * host would have set.
   *
   * The ExG banks are marked as coming from the image rather than the chip:
   * the firmware forces some bits at sensing start (`CLK_EN` where the clock
   * lines are tied), so a bank read back from the chip can differ from the
   * stored one, and {@link calibrationInfo} says which a host is looking at.
   */
  private _adoptConfigForCalibration(config: InfoMemDeviceConfig): void {
    this.gyroOnTheFlyCal = isGyroOnTheFlyEnabled(config.derivedSensors);
    if (config.exg1?.length === EXG_BANK_LENGTH && config.exg2?.length === EXG_BANK_LENGTH) {
      // A bank read from the chip itself is the better source; do not demote it.
      if (this._exgBanksSource !== 'device') {
        this._exgBanks = { exg1: config.exg1, exg2: config.exg2 };
        this._exgBanksSource = 'infomem';
      }
    }
  }

  /**
   * Encode and write a configuration to the device over the radio — the
   * radio-side counterpart of `WiredShimmerClient.writeInfoMemConfig`, with the
   * same ordering and the same verify semantics, so a host can offer one
   * configuration screen for a docked and a connected sensor.
   *
   * The image is generated with device-write finalization: the MAC is forced to
   * all-0xFF and the config-file-creation flag is set, so the firmware re-reads
   * its MAC from the Bluetooth transceiver and regenerates its SD configuration.
   *
   * When `opts.setRtc` (default `true`, matching both the dock client and
   * desktop Consensys), the real-world clock is written FIRST from the host
   * time and only then the InfoMem — the order desktop
   * `CallableWriteConfig.call()` uses (BasicDock.java:1556-1587). An RTC failure
   * ABORTS the config write rather than being tolerated: the InfoMem write is
   * not attempted, matching the Java rethrow. The clock is written as a plain
   * Unix epoch; {@link setRtcTime} carries the detail.
   *
   * `opts.verify` (default `true`) re-reads the image afterwards and byte-
   * compares it against what was sent, EXCLUDING the ranges a device write
   * legitimately diverges in — the MAC the firmware overwrites and the
   * config-delay/config-file-creation flag byte it rewrites
   * ({@link deviceWriteDivergentRanges}). Returns `{ verified: boolean }`, or
   * `{ verified: null }` when verification was not attempted.
   *
   * Refuses before writing anything if this client believes it is streaming.
   *
   * HARDWARE-VERIFY: that the device accepts the write, applies it, and
   * regenerates its SD configuration can only be confirmed on real hardware.
   */
  async writeInfoMemConfig(
    config: InfoMemDeviceConfig,
    opts: { verify?: boolean; setRtc?: boolean } = {},
  ): Promise<{ verified: boolean | null }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._assertNotSensingForConfigWrite('Configuration write');
    // The clock, every chunk and the read-back on one device
    const link = this._linkGeneration;
    const ctx = await this._infoMemCtx();
    // (1) RTC first, exactly as desktop CallableWriteConfig orders it. A
    //     rejection here propagates, so nothing is written to the InfoMem.
    if (opts.setRtc ?? true) await this._setRtcTime(Date.now(), link);
    // (2) the chunked image write.
    const bytes = generateInfoMem(config, ctx, { base: config.raw, forDeviceWrite: true });
    await this._writeInfoMemBytesImpl(ctx, bytes, this._infoMemChunkBytes(), link);
    // What the device now runs with, the on-the-fly gyro bit included
    this._adoptConfigForCalibration(config);
    if (!(opts.verify ?? true)) return { verified: null };
    const readback = await this._readInfoMemBytesImpl(ctx, link);
    const verified = compareInfoMemExcluding(bytes, readback, deviceWriteDivergentRanges(ctx));
    this._emitStatus(`Configuration write ${verified ? 'verified' : 'MISMATCHED on read-back'}`);
    return { verified };
  }

  /**
   * Ask the firmware to regenerate its SD-card configuration file from the
   * current InfoMem (UPD_SDLOG_CFG_COMMAND 0x9C, no arguments, ACK only).
   *
   * A configuration write updates the InfoMem the firmware samples with; the
   * text configuration file on the SD card, which a later offline analysis
   * reads to learn what the recording was configured as, is only rewritten when
   * the firmware is told to. Call this after {@link writeInfoMemConfig} when the
   * sensor will record to its card, so the card and the InfoMem agree.
   *
   * NACKed while sensing, like every other SET.
   */
  async updateSdLogConfig(): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._assertNotSensingForConfigWrite('SD configuration update');
    this._emitStatus('UPD_SDLOG_CFG → waiting for ACK…');
    await this._writeExpectingAck(new Uint8Array([OPCODES.UPD_SDLOG_CFG_COMMAND]), 1500);
    this._emitStatus('SD log configuration regenerated from InfoMem');
  }

  /**
   * Ask the firmware to apply its in-RAM calibration dump to its configuration
   * bytes and SD header, and to persist it (UPD_CALIB_DUMP_COMMAND 0x9B, no
   * arguments, ACK only).
   *
   * This is what makes a {@link writeCalibDump} take effect. The firmware also
   * applies a dump by itself the moment the bytes it has received add up to the
   * length the dump's own header declared
   * (`ShimCalib_ramWrite`, `Calibration/shimmer_calibration.c:330-370`), so on a
   * complete write this is a re-apply rather than the only trigger — which is
   * exactly why it is worth sending: it is also the way to apply a dump whose
   * declared length the host did not finish delivering.
   *
   * NACKed while sensing.
   */
  async updateCalibDump(): Promise<void> {
    return this._updateCalibDump(this._linkGeneration);
  }

  /** {@link updateCalibDump} on `link`, the link its operation began on. */
  private async _updateCalibDump(link: number): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._assertNotSensingForConfigWrite('Calibration dump update');
    this._emitStatus('UPD_CALIB_DUMP → waiting for ACK…');
    await this._writeExpectingAck(new Uint8Array([OPCODES.UPD_CALIB_DUMP_COMMAND]), 1500, link);
    this._emitStatus('Calibration dump applied to configuration bytes');
  }

  /**
   * Build the InfoMem layout context from the device's own version replies.
   *
   * Both reads are cached on the client (and cleared on reconnect), so asking
   * for it costs at most one round trip each per connection — cheap enough that
   * every InfoMem entry point can ask rather than making callers remember to
   * call {@link readDeviceVersion} first, which is the dock client's contract
   * only because a dock caches an identity for a slot.
   */
  private async _infoMemCtx(): Promise<InfoMemContext> {
    const dv = await this.readDeviceVersion();
    const fv = await this.readFwVersion();
    return {
      hardwareVersion: dv.hardwareVersion,
      firmwareId: fv.fwId,
      // `patch` is the Java driver's `firmwareVersionInternal` — the third
      // component of the version, not a separate field.
      firmwareVersion: { major: fv.major, minor: fv.minor, internal: fv.patch },
    };
  }

  /**
   * Chunk size for an InfoMem or calibration-dump write: the caller's value
   * when given, else one whole 128-byte page on every transport. See
   * {@link INFOMEM_WRITE_CHUNK_BYTES} for why it is not smaller over BLE.
   */
  private _infoMemChunkBytes(requested?: number): number {
    if (requested !== undefined) {
      if (!Number.isInteger(requested) || requested < 1 || requested > INFOMEM_PAGE_SIZE) {
        throw new Error(`chunkBytes must be an integer in 1..${INFOMEM_PAGE_SIZE}.`);
      }
      return requested;
    }
    return INFOMEM_WRITE_CHUNK_BYTES;
  }

  /**
   * Refuse a configuration write while this client believes it is streaming.
   *
   * The firmware would NACK it (`ShimBt_isCmdBlockedWhileSensing`), and a NACK
   * arriving partway through a chunked write leaves a half-written image on the
   * device. A named refusal also reads far better than the ACK timeout the same
   * situation used to produce.
   *
   * The guard is **only** as good as `_streaming`, which tracks the streams
   * this client started. The firmware blocks configuration writes for anything
   * it considers sensing, SD logging included, and this client holds no local
   * SD-logging flag — {@link getStatus} is the only way to learn about a log
   * started before it connected or by another host. So a write can still be
   * refused by the device after passing this check; that refusal arrives as a
   * NACK and is reported as one. The message says as much rather than implying
   * the check covers both.
   */
  /**
   * Refuse a configuration write the firmware would reject anyway.
   *
   * Covers what this client started, streaming or streaming-plus-SD-logging,
   * since both set the same flag. It cannot cover a recording the client did
   * not start — one begun with the sensor's own button, or by a scheduled
   * trial — because no local flag is set for those; there the device NACKs the
   * write, which surfaces as a failure rather than as this refusal.
   * {@link getStatus} reports the sensor's actual sensing and SD-logging state
   * for a caller that wants to know before trying.
   */
  private _assertNotSensingForConfigWrite(what: string): void {
    if (this._streaming) {
      throw new Error(
        `${what} is unavailable while this client is streaming — the firmware ` +
          'refuses every configuration write while the sensor is sensing. Call ' +
          'stopStreaming(), or stopStreamingAndLogging() if the recording was ' +
          'started with startStreamingAndLogging(), which sets the same flag.',
      );
    }
  }

  /** Paged InfoMem read (D → C → B) against an already-resolved context. */
  private async _readInfoMemBytesImpl(ctx: InfoMemContext, link: number): Promise<Uint8Array> {
    const layout = resolveInfoMemLayout(ctx);
    const pageAddrs = [layout.addrD, layout.addrC, layout.addrB];
    const out = new Uint8Array(INFOMEM_SIZE);
    for (let i = 0; i < pageAddrs.length; i++) {
      const chunk = await this._readInfoMem(pageAddrs[i], INFOMEM_PAGE_SIZE, link);
      if (chunk.length < INFOMEM_PAGE_SIZE) {
        throw new Error(
          `InfoMem page ${i} short read: expected ${INFOMEM_PAGE_SIZE} bytes, got ${chunk.length}`,
        );
      }
      out.set(chunk.subarray(0, INFOMEM_PAGE_SIZE), i * INFOMEM_PAGE_SIZE);
    }
    return out;
  }

  /**
   * Chunked InfoMem write against an already-resolved context.
   *
   * Addresses advance flat from the D-page base rather than being taken per
   * page, which is correct for both address bases because the three pages are
   * contiguous in each (0/128/256, and 0x1800/0x1880/0x1900). With the default
   * 128-byte chunk this reproduces the dock client's page-at-a-time write
   * exactly.
   */
  private async _writeInfoMemBytesImpl(
    ctx: InfoMemContext,
    bytes: Uint8Array,
    chunkBytes: number,
    link: number,
  ): Promise<void> {
    const base = resolveInfoMemLayout(ctx).addrD;
    for (let off = 0; off < INFOMEM_SIZE; off += chunkBytes) {
      const end = Math.min(off + chunkBytes, INFOMEM_SIZE);
      await this._writeInfoMem(base + off, bytes.subarray(off, end), link);
    }
    this._emitStatus(`InfoMem image written (${INFOMEM_SIZE}B in ${chunkBytes}B chunks)`);
  }

  // ---------------------------------------------------------------------------
  // Real-world clock (RWC)
  // ---------------------------------------------------------------------------

  /**
   * Read the device's real-world clock (GET_RWC_COMMAND).
   *
   * The response payload is the current RTC value as a 64-bit little-endian
   * tick count at 32768 Hz since the Unix epoch (the same unit SET_RWC writes:
   * `ticks = ms * 32.768`). Intended for RTC drift measurement (DEV-844 /
   * DEV-866): pair the returned time with a host timestamp taken at the
   * midpoint of the round-trip and feed {@link RtcDriftMonitor}.
   *
   * @returns the raw tick count plus the conversion to Unix milliseconds.
   */
  async getRtcTime(): Promise<{ ticks: bigint; unixMs: number }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const hostBeforeMs = Date.now();
    const link = this._linkGeneration;
    const remainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.GET_RWC_COMMAND]),
      1500,
    );
    const rsp =
      remainder && remainder[0] === OPCODES.RWC_RESPONSE
        ? remainder
        : await this._waitForResponse(OPCODES.RWC_RESPONSE, 2000, link);

    // Response is [RWC_RSP][8 bytes LSB-first]. Deliberately opcode-framed
    // ONLY (the firmware always opcode-frames the RWC response, and both paths
    // above select on the opcode): an opcode-less 8-byte chunk could be an
    // unrelated notification and must not be mis-read as a clock value — the
    // same policy as readInfoMem.
    if (rsp[0] !== OPCODES.RWC_RESPONSE || rsp.length < 9) {
      throw new Error(`Malformed RWC response (${rsp.length} bytes).`);
    }
    let ticks = 0n;
    for (let i = 8; i >= 1; i--) {
      ticks = (ticks << 8n) | BigInt(rsp[i]);
    }
    const unixMs = Number(ticks) / 32.768;
    /* Anchor the stream timeline on the way past. The midpoint of the exchange
       is the best single estimate of when the device composed its reply, and
       the round trip is the uncertainty — neither matters for the aligned case,
       where the sample's own counter value carries the answer, but both are
       recorded so `timelineState` can report honestly either way. */
    const hostAfterMs = Date.now();
    this._timeline.anchorToRwc(ticks, (hostBeforeMs + hostAfterMs) / 2, {
      rttMs: hostAfterMs - hostBeforeMs,
      // The Shimmer3R's packet timestamp IS the low 24 bits of this counter
      // (`Sensing/shimmer_sensing.c:445-476`, `RTC/shimmer_rtc.h:25-28`).
      aligned: this.generation === 'shimmer3r',
    });
    await this._learnClockSet(link);
    return { ticks, unixMs };
  }

  /**
   * Read the status once a link, after a clock read, if no status has said
   * yet whether the clock was ever set: a clock never set anchors no stream,
   * exact or estimated, which is then placed on this host's clock (see
   * `StreamTimeline.setClockSet`). Every status this link reports keeps it
   * current after that ({@link _rememberStatus}), and a clock write sets it.
   *
   * Best-effort: a read that fails leaves it unknown, and the clock read is
   * used, as it always was. shimmer-host-core reads the status in its
   * handshake for the same purpose.
   */
  private async _learnClockSet(link: number): Promise<void> {
    if (this._timeline.clockSet !== null || this._linkGeneration !== link) return;
    try {
      await this.getStatus();
    } catch (e) {
      this._log('getRtcTime: status not read; the clock read is used as it is', e);
    }
  }

  /**
   * Set the device's real-world clock (SET_RWC_COMMAND) to the given Unix
   * millisecond time, encoded as 64-bit little-endian 32768 Hz ticks via the
   * same {@link msToRtcBytesLE} helper as the dock path (truncating, matching
   * the Java driver's `(long)(ms * 32.768)`). Call with `Date.now()` to sync
   * the device clock to the host before a drift run.
   * The value is a plain Unix epoch: desktop Consensys and the Java dock
   * driver both write `System.currentTimeMillis() * 32.768`, and hardware set
   * by either reads back as UTC. (The Verisense console's local-civil
   * convention is that product's, not this one's — do not carry it across.)
   * For drift measurement only the rate matters, not the epoch.
   */
  async setRtcTime(unixMs: number): Promise<void> {
    return this._setRtcTime(unixMs, this._linkGeneration);
  }

  /** {@link setRtcTime} on `link`, the link its operation began on. */
  private async _setRtcTime(unixMs: number, link: number): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!Number.isFinite(unixMs)) {
      throw new Error('setRtcTime: unixMs must be a finite number.');
    }
    const cmd = new Uint8Array(9);
    cmd[0] = OPCODES.SET_RWC_COMMAND;
    cmd.set(msToRtcBytesLE(unixMs), 1);
    await this._writeExpectingAck(cmd, 1500, link);
    /* The write steps the very counter the samples are timed by, so any anchor
       taken before it is now void. Dropped rather than adjusted: the host knows
       what it asked for but not what the device rounded it to, and a re-read is
       one round trip. */
    this._timeline.clearAnchor();
    // Set now, whatever the last status said: a clock read after this anchors a stream.
    this._timeline.setClockSet(true);
    this._emitStatus('RWC set');
  }

  // ---------------------------------------------------------------------------
  // ExG (ADS1292R) live configuration — GET / SET / preset apply
  //
  // Codec-driven port of the Java ExG BT command flow
  // (ShimmerBluetooth.readEXGConfigurations / writeEXGConfiguration, :4014-4226),
  // replacing the hardcoded 16-bit-only preset instruction arrays this section
  // used to carry. The register banks now come from the shared, transport-free
  // codec in `../exg/` and the GET/SET framing from `../exg/live.ts`, so
  // Shimmer3R and classic Shimmer3 share one definition of both.
  // ---------------------------------------------------------------------------

  /**
   * Read both ExG chips' 10-byte register banks over the radio
   * (GET_EXG_REGS ×2 → EXG_REGS_RESPONSE decode). Ported from
   * ShimmerBluetooth.readEXGConfigurations, which issues one GET for CHIP1 then
   * one for CHIP2 (ShimmerBluetooth.java:4014-4018).
   *
   * @throws Error when not connected, or while streaming — the read-back needs
   *   the control plane, which the data plane owns for the duration of a stream.
   */
  async readExgConfig(timeoutMs = 2000): Promise<{ exg1: Uint8Array; exg2: Uint8Array }> {
    return this._readExgConfig(timeoutMs, this._linkGeneration);
  }

  /**
   * {@link readExgConfig} on `link`, the link its operation began on: both
   * banks come from one device.
   */
  private async _readExgConfig(
    timeoutMs: number,
    link: number,
  ): Promise<{ exg1: Uint8Array; exg2: Uint8Array }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Cannot read ExG registers while streaming');
    const exg1 = await this._readExgChip(EXG_CHIP1, timeoutMs, link);
    const exg2 = await this._readExgChip(EXG_CHIP2, timeoutMs, link);
    // A disconnect() begun meanwhile may have reset the link since the read settled
    if (this._linkGeneration !== link) throw this._linkResetError('the ExG registers');
    /* Cache for the streaming conversion: the millivolt factor needs the PGA
       gain and the reference voltage, and this is the authoritative answer for
       both — the chip's own registers rather than what the stored image says
       they should be. */
    this._exgBanks = { exg1, exg2 };
    this._exgBanksSource = 'device';
    return { exg1, exg2 };
  }

  /**
   * Read one chip's bank. EXG_REGS_RESPONSE is `[0x62][count][reg0..reg9]` — the
   * byte after the opcode is the register COUNT the firmware is returning, which
   * it echoes from the request (`*(resPacket + packet_length++) = exgLength`,
   * `log-and-stream-common/Comms/shimmer_bt_uart.c:2227-2229`). That is the same
   * length-prefixed shape as an InfoMem or daughter-card read, so this reuses
   * {@link _readLengthPrefixedResponse} and inherits its ACK-piggyback handling,
   * notification reassembly, and tolerance of firmware that omits the prefix.
   */
  private async _readExgChip(
    chip: ExgChipIndex,
    timeoutMs: number,
    link: number,
  ): Promise<Uint8Array> {
    return this._readLengthPrefixedResponse(
      buildGetExgRegsCommand(chip),
      OPCODES.EXG_REGS_RESPONSE,
      EXG_BANK_LENGTH,
      `ExG chip ${chip + 1} register read`,
      1,
      1500,
      timeoutMs,
      undefined,
      link,
    );
  }

  /**
   * Write both ExG chips' 10-byte register banks over the radio
   * (SET_EXG_REGS ×2), then read them back and verify.
   *
   * Ports ShimmerBluetooth.writeEXGConfiguration (:4222-4226) — one 14-byte
   * instruction per chip — with the Shimmer3R-specific oversampling-ratio
   * injection into REG1 (see {@link _injectOversamplingRatio}), and with
   * CONFIG2 bit 4 (VREF_4V) always sent clear: the 4.033 V reference needs a
   * 5 V analog supply that no Shimmer board has (TI SBAS502C, section 8.3.6;
   * DEV-1692), as the Java driver's `writeEXGConfiguration` does.
   *
   * WRITE-SAFETY DEVIATION FROM JAVA: the Java driver fires SET_EXG_REGS and does
   * not verify, relying on a timeout→disconnect failsafe if the write silently
   * fails (ShimmerBluetooth.java:4212-4216; the register array is cached
   * driver-side on the bare ACK, :2132). The safer flow is ported instead:
   * SET → await ACK → GET read-back → compare, ignoring only the read-only REG8
   * status byte → throw on mismatch. A bad or no-op write therefore surfaces here
   * rather than as a puzzling disconnect later.
   *
   * @throws Error when not connected, while streaming, or on a read-back mismatch.
   * @throws RangeError when either bank is not exactly 10 bytes.
   */
  async writeExgConfig(exg1: Uint8Array, exg2: Uint8Array): Promise<void> {
    return this._writeExgConfig(exg1, exg2, this._linkGeneration);
  }

  /**
   * {@link writeExgConfig} on `link`, the link its operation began on. Both
   * banks and the read-back go to one device: chip 2's bank must not go to
   * whatever replaced it, nor the replacement's registers pass the verify.
   */
  private async _writeExgConfig(exg1: Uint8Array, exg2: Uint8Array, link: number): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Cannot write ExG registers while streaming');
    if (exg1.length !== EXG_BANK_LENGTH || exg2.length !== EXG_BANK_LENGTH) {
      throw new RangeError(
        `ExG register banks must be exactly ${EXG_BANK_LENGTH} bytes each, got ${exg1.length}/${exg2.length}.`,
      );
    }

    const b1 = clearExgVref4V(this._injectOversamplingRatio(exg1));
    const b2 = clearExgVref4V(this._injectOversamplingRatio(exg2));

    await this._writeExpectingAck(buildSetExgRegsCommand(EXG_CHIP1, b1), 1500, link);
    await this._writeExpectingAck(buildSetExgRegsCommand(EXG_CHIP2, b2), 1500, link);

    const readBack = await this._readExgConfig(2000, link);
    if (
      !exgBanksEqualIgnoringStatus(b1, readBack.exg1) ||
      !exgBanksEqualIgnoringStatus(b2, readBack.exg2)
    ) {
      throw new Error(
        'ExG write read-back mismatch: device registers do not match what was written',
      );
    }
    this._emitStatus('ExG registers written and verified.');
  }

  /**
   * Overwrite REG1's (bank byte 0) low 3 bits, the ADS1292R data rate, with the
   * setting for the current sampling rate, as the previous `_writeExgPages` did
   * (`exg[4] = ((exg[4] >> 3) << 3) | ratio`, byte 4 of the old 14-byte
   * instruction being register byte 0).
   *
   * The setting is `exgRateSettingFromFreq`, the Java driver's
   * `setExGRateFromFreq` (`ShimmerObject.java:8374-8396`), which shimmer-host-core
   * follows too (`configure.rs` `exg_rate`). The driver writes the banks verbatim
   * (`ShimmerBluetooth.writeEXGConfiguration`, :5049-5052) with the rate
   * setExGRateFromFreq put in them when the preset was built (`setDefaultExgCommon`,
   * `ShimmerObject.java:7606`), and no Java path keeps 8 kHz above 8 kHz. Until
   * 0.5.42 this used `getOversamplingRatioADS1292R` (calibration.ts), which does: the client's
   * rates are 32768/divider, so the two differed only at dividers 1-4 (8192 Hz and
   * up), where it wrote 8 kHz and the driver writes 500 Hz (DEV-1654).
   */
  private _injectOversamplingRatio(bank: Uint8Array): Uint8Array {
    const ratio = exgRateSettingFromFreq(this.samplingRateHz);
    const out = new Uint8Array(bank);
    out[0] = (((out[0] >> 3) << 3) | ratio) & 0xff;
    return out;
  }

  /**
   * Apply an ExG preset live: derive the register banks and the enabled-sensors
   * bitmap from the client's current inquiry state (sampling rate, enabled
   * sensors) via the codec's `applyExgPreset`, write the registers, then update
   * the bitmap.
   *
   * ORDER: ExG registers first, enabled sensors LAST. The desktop write flow
   * marks `writeEnabledSensors(...)` "this should always be the last command"
   * (ShimmerBluetooth.java:2732,2735) and runs `writeEXGConfiguration()` earlier
   * in the same flow (:2670). {@link setSensors} re-inquires, so the streaming
   * schema and `enabledSensors` end up reflecting the new preset.
   *
   * Every step runs on the link the preset began on: a drop part-way fails the
   * call rather than finish the preset on whatever device reconnects.
   *
   * HARDWARE-VERIFY: that binding - here and in {@link setSensors},
   * {@link readExgConfig}, {@link writeExgConfig}, {@link readCalibration}, the
   * chunked InfoMem reads and writes ({@link readInfoMemBytes},
   * {@link writeInfoMemBytes}, {@link readInfoMemConfig},
   * {@link writeInfoMemConfig}) and the calibration dump ({@link readCalibDump},
   * {@link writeCalibDump}) - has only been run against a scripted loopback
   * device that drops and reconnects between steps. No real Shimmer3R link has
   * dropped part-way through one of them.
   */
  async applyExgPresetLive(preset: ApplicableExgPreset, resolution: ExgResolution): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Cannot configure ExG while streaming');
    // Every step on one link: a preset half-applied must not finish on the next device
    const link = this._linkGeneration;

    // 'off' — LIVE disable. Java never pushes zeroed register banks at the chip:
    // the ADS1292R forces its must-be bits on write (CONFIG2 bit7 = 1 etc.,
    // ExGConfigBytesDetails.java:507-525), so a zeroed SET would read back
    // non-zero and fail the verify in writeExgConfig. The disable is done purely
    // by dropping the ExG bits from the enabled-sensors bitmap
    // (writeEnabledSensors, ShimmerBluetooth.java:2732,2735; the ExG register
    // read/write only run while ExG stays enabled, :2670,4014-4018). The DOCKED
    // path (`applyExgPreset('off')`) does zero the InfoMem banks — InfoMem is
    // passive storage, and that is what detectExgPreset keys 'off' off.
    if (preset === 'off') {
      await this._setSensors(clearExgResolutionFlags(this.enabledSensors), link);
      if (this._linkGeneration !== link) throw this._linkResetError('the preset to be applied');
      this._emitStatus("ExG preset 'off' applied (ExG chips disabled). Schema updated.");
      return;
    }

    // Seeded from the device's current banks so that the oscillator-clock
    // PRESERVE path is honoured on hardware whose joined-clock state cannot be
    // inferred from the hardware id (a classic Shimmer3 with a rev >= 4 unified
    // ExG board). On a Shimmer3R the banks are fully determined by the preset.
    const current = await this._readExgConfig(2000, link);
    const result = applyExgPreset(
      {
        exg1: current.exg1,
        exg2: current.exg2,
        enabledSensors: this.enabledSensors,
        samplingRateHz: this.samplingRateHz,
        hardwareVersion: HW_ID.SHIMMER_3R,
      },
      preset,
      resolution,
    );

    await this._writeExgConfig(result.exg1, result.exg2, link);
    // Enabled sensors last; setSensors re-inquires and refreshes the schema.
    await this._setSensors(result.enabledSensors, link);
    if (this._linkGeneration !== link) throw this._linkResetError('the preset to be applied');
    this._emitStatus(`ExG preset '${preset}' (${resolution}) applied. Schema updated.`);
  }

  /**
   * Enable EMG (ADS1292R) in 16-bit mode.
   *
   * Thin wrapper over {@link applyExgPresetLive} so the preset bytes have exactly
   * one source (`EXG_PRESET_ARRAYS` in `../exg/presets.ts`). NOTE that, following
   * the Java driver, the EMG preset powers chip 2 down and so enables the chip-1
   * resolution flag ONLY (SensorEXG.setExgChannelBitsPerMode, :2162-2182); the
   * hardcoded version of this helper enabled both chips' 16-bit flags and
   * streamed two channels of powered-down noise.
   */
  async enableEMG16Bit(): Promise<void> {
    await this.applyExgPresetLive('emg', '16bit');
  }

  /**
   * Enable the ExG test signal in 16-bit mode (useful for verifying ExG hardware).
   * Thin wrapper over {@link applyExgPresetLive} — see {@link enableEMG16Bit}.
   */
  async enableEXGTestSignal16Bit(): Promise<void> {
    await this.applyExgPresetLive('test-signal', '16bit');
  }

  /**
   * Enable ECG in 16-bit mode on EXG1 & EXG2.
   * Thin wrapper over {@link applyExgPresetLive} — see {@link enableEMG16Bit}.
   */
  async enableECG16Bit(): Promise<void> {
    await this.applyExgPresetLive('ecg', '16bit');
  }

  // ---------------------------------------------------------------------------
  // Calibration fetch (opt-in)
  // ---------------------------------------------------------------------------

  /**
   * Fetch the device's per-sensor kinematic calibration over the radio and
   * upgrade the active streaming calibration to use it (overriding the
   * range-selected defaults). Opt-in and non-fatal: any group that times out or
   * NACKs is skipped and keeps its default.
   *
   * Uses the per-sensor GET calibration commands, each of which answers with
   * `[responseOpcode][21-byte kinematic block]`
   * (ShimmerBluetooth: ACCEL/GYRO/MAG/LSM303DLHC_ACCEL_CALIBRATION_RESPONSE are
   * all 21-byte payloads). Chosen over the 0x9A GET_CALIB_DUMP because the
   * per-sensor commands + 21-byte responses are unambiguous in the Java oracle,
   * whereas the chunked dump read sequence is not verifiable for this transport.
   *
   * Run on a Shimmer3R (LogAndStream v1.01.017, SR48-8-2) over classic SPP,
   * with the link CRC off, one byte and two: all six replies framed, and the
   * lnAccel, gyro, mag and wrAccel blocks were the ones the device sent. Its
   * altAccel and altMag replies were all zeros, which is what the firmware sends
   * when its calibration dump holds no record for that sensor at that range
   * (`ShimCalib_singleSensorRead`, `Calibration/shimmer_calibration.c:288-313`).
   * Those two groups rightly kept their defaults.
   *
   * HARDWARE-VERIFY: two things that run did not cover. No real altAccel or
   * altMag block has been adopted, and BLE has not been run, with or without a
   * link CRC.
   *
   * @returns the set of groups whose calibration was successfully read.
   */
  async readCalibration(timeoutMs = 1500): Promise<InertialGroup[]> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    // Every group from one device: the next link's blocks are not this one's
    const link = this._linkGeneration;
    const plan: Array<{ group: InertialGroup; get: number; resp: number }> = [
      {
        group: 'lnAccel',
        get: OPCODES.GET_LN_ACCEL_CALIBRATION_COMMAND,
        resp: OPCODES.LN_ACCEL_CALIBRATION_RESPONSE,
      },
      {
        group: 'gyro',
        get: OPCODES.GET_GYRO_CALIBRATION_COMMAND,
        resp: OPCODES.GYRO_CALIBRATION_RESPONSE,
      },
      {
        group: 'mag',
        get: OPCODES.GET_MAG_CALIBRATION_COMMAND,
        resp: OPCODES.MAG_CALIBRATION_RESPONSE,
      },
      {
        group: 'wrAccel',
        get: OPCODES.GET_WR_ACCEL_CALIBRATION_COMMAND,
        resp: OPCODES.WR_ACCEL_CALIBRATION_RESPONSE,
      },
      {
        group: 'altAccel',
        get: OPCODES.GET_ALT_ACCEL_CALIBRATION_COMMAND,
        resp: OPCODES.ALT_ACCEL_CALIBRATION_RESPONSE,
      },
      {
        group: 'altMag',
        get: OPCODES.GET_ALT_MAG_CALIBRATION_COMMAND,
        resp: OPCODES.ALT_MAG_CALIBRATION_RESPONSE,
      },
    ];
    const done: InertialGroup[] = [];
    for (const { group, get, resp } of plan) {
      try {
        const cal = await this._readOneCalibration(group, get, resp, timeoutMs, link);
        if (cal) {
          /* With the range it was read at: these commands answer for the
             CONFIGURED range and do not say which that was, so the block stops
             applying the moment a range setter runs. */
          this._btCommandCalibrations[group] = { cal, range: this.imuRanges[group] };
          done.push(group);
        }
      } catch (err: unknown) {
        /* A reset is not a missing calibration: skipping on would return a
           partial result and reselect against the next link's ranges. */
        if (this._linkGeneration !== link) throw err;
        this._emitStatus(`readCalibration(${group}) skipped: ${(err as Error).message}`);
      }
    }
    /* The skip's status line runs onStatus, which can end the link after the
       last group, with no further step left to notice. */
    if (this._linkGeneration !== link) throw this._linkResetError('the calibration reads');
    this._reselectDeviceCalibrations();
    return done;
  }

  private async _readOneCalibration(
    group: InertialGroup,
    getOpcode: number,
    respOpcode: number,
    timeoutMs: number,
    link: number,
  ): Promise<KinematicCalibration | null> {
    const remainder = await this._writeExpectingAck(new Uint8Array([getOpcode]), timeoutMs, link);
    const rsp =
      remainder && remainder[0] === respOpcode
        ? remainder
        : await this._waitForResponse(respOpcode, timeoutMs, link);
    if (rsp.length < 22) return null; // opcode + 21-byte block
    const block = rsp.subarray(1, 22);
    const scale = getGroupDefaults(this._imuFamily, group)?.sensitivityScale ?? 1;
    return parseKinematicCalibBlock(block, { sensitivityScale: scale });
  }

  // ---------------------------------------------------------------------------
  // Calibration dump over the radio
  // ---------------------------------------------------------------------------

  /**
   * Read the device's whole calibration dump (GET_CALIB_DUMP_COMMAND 0x9A →
   * `[0x99][len][offsetLo][offsetHi][data…]`), paged, and return both the raw
   * bytes and the parsed {@link CalibDump}.
   *
   * The dump is the device's own record of every per-sensor calibration it
   * holds — sensor id, range, when it was calibrated, and the 21-byte block
   * itself — which is more than {@link readCalibration} can learn from the
   * per-sensor GET commands: those return a block with no provenance, so a host
   * cannot tell a factory calibration from a default the firmware seeded.
   *
   * The dump's own length is the first thing read: the first two payload bytes
   * at offset 0 are a little-endian u16 and the total size is that value **+ 2**
   * (the length field is not counted in it), so this reads 128 bytes, takes the
   * total from the header, and pages the remainder. A length of 0 or one beyond
   * {@link MAX_CALIB_DUMP_BYTES} is rejected rather than paged after — an
   * unprovisioned or corrupt header would otherwise ask the host to walk 64 kB
   * of nothing.
   *
   * The chunked read sequence is ported from the Java driver's
   * `readMem(GET_CALIB_DUMP_COMMAND…)` (ShimmerBluetooth.java:4450-4453) and
   * matches the firmware handler. It has run over classic Bluetooth on a
   * Shimmer3R (LogAndStream v1.01.032, a 670-byte dump) and a Shimmer3
   * (v1.01.016), each read many times, with every record read back as written
   * (21 Dec 2026).
   *
   * HARDWARE-VERIFY: not yet run over BLE. {@link readCalibration} still prefers
   * the per-sensor commands for streaming calibration.
   */
  async readCalibDump(): Promise<{ bytes: Uint8Array; dump: CalibDump }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    // Every chunk from one device: a reconnect between them must not mix two dumps
    const link = this._linkGeneration;
    const head = await this._readCalibDumpChunk(0, CALIB_DUMP_CHUNK_BYTES, link);
    if (head.length < 2) {
      throw new Error(`Calibration dump header too short (${head.length} bytes).`);
    }
    // +2: the u16 length field counts the bytes AFTER itself
    // (`ShimCalib_ramWrite`, Calibration/shimmer_calibration.c:346-349).
    const total = u16le(head, 0) + 2;
    if (total <= 2 || total > MAX_CALIB_DUMP_BYTES) {
      throw new Error(
        `Calibration dump reports an implausible length (${total} bytes); ` +
          `expected 3..${MAX_CALIB_DUMP_BYTES}. The device's calibration memory ` +
          'is probably unprovisioned.',
      );
    }
    const bytes = new Uint8Array(total);
    bytes.set(head.subarray(0, Math.min(head.length, total)), 0);
    for (let off = head.length; off < total; off += CALIB_DUMP_CHUNK_BYTES) {
      const len = Math.min(CALIB_DUMP_CHUNK_BYTES, total - off);
      const chunk = await this._readCalibDumpChunk(off, len, link);
      if (chunk.length < len) {
        throw new Error(
          `Calibration dump short read at offset ${off}: expected ${len} bytes, got ${chunk.length}`,
        );
      }
      bytes.set(chunk.subarray(0, len), off);
    }
    const dump = parseCalibDump(bytes);
    this._emitStatus(`Calibration dump: ${total}B, ${dump.records.length} record(s)`);
    return { bytes, dump };
  }

  /**
   * Write a calibration dump (SET_CALIB_DUMP_COMMAND 0x98, args
   * `[len][offsetLo][offsetHi][data…]`), chunked from offset 0, each chunk
   * resolving on its ACK, then — unless `opts.update` is `false` — apply it with
   * {@link updateCalibDump}.
   *
   * Writing must start at offset 0 and run forward: the firmware takes the
   * total length from the header bytes of the FIRST chunk and counts the
   * remainder in ("starting with offset > 2 is not accepted",
   * `Calibration/shimmer_calibration.c:343-346`), so an out-of-order write is
   * silently discarded — and discarded without a NACK, since the handler
   * ignores `ShimCalib_ramWrite`'s failure return. Chunks default to 128 bytes
   * on every transport, as {@link writeInfoMemBytes} does, and 128 is the most
   * `ShimCalib_ramWrite` takes. The dump has no alignment rule of its own; it
   * shares the InfoMem default because the 64-byte BLE size both used came from
   * a Verisense limit ({@link INFOMEM_WRITE_CHUNK_BYTES}).
   *
   * A dump written here is NOT the last word on the device's calibration: the
   * firmware regenerates its dump FROM the configuration bytes whenever InfoMem
   * page D (or, on a Shimmer3R, page C) is written
   * (`Comms/shimmer_bt_uart.c:1345-1360`), so a later
   * {@link writeInfoMemConfig} supersedes it. Write the dump after the
   * configuration, not before.
   *
   * Refuses while streaming; the firmware NACKs a SET while sensing.
   *
   * Run over classic Bluetooth on a Shimmer3R (LogAndStream v1.01.032) and a
   * Shimmer3 (v1.01.016), whole dumps in 128-byte chunks followed by the update
   * (21 Dec 2026). Each read back the same as written except byte 9, the
   * firmware version in the dump's header, which the firmware sets to its own.
   *
   * HARDWARE-VERIFY: not yet run over BLE, nor with `update: false` or a dump
   * whose declared length is not delivered.
   */
  async writeCalibDump(
    bytes: Uint8Array,
    opts: { update?: boolean; chunkBytes?: number } = {},
  ): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (bytes.length < 3 || bytes.length > MAX_CALIB_DUMP_BYTES) {
      throw new Error(
        `Calibration dump must be 3..${MAX_CALIB_DUMP_BYTES} bytes, got ${bytes.length}.`,
      );
    }
    this._assertNotSensingForConfigWrite('Calibration dump write');
    // Every chunk, and the apply, to one device
    const link = this._linkGeneration;
    const chunkBytes = this._infoMemChunkBytes(opts.chunkBytes);
    for (let off = 0; off < bytes.length; off += chunkBytes) {
      const chunk = bytes.subarray(off, Math.min(off + chunkBytes, bytes.length));
      const cmd = new Uint8Array(4 + chunk.length);
      cmd[0] = OPCODES.SET_CALIB_DUMP_COMMAND;
      cmd[1] = chunk.length & 0xff;
      cmd[2] = off & 0xff;
      cmd[3] = (off >> 8) & 0xff;
      cmd.set(chunk, 4);
      this._emitStatus(`SET_CALIB_DUMP ${chunk.length}B @ ${off} → waiting for ACK…`);
      await this._writeExpectingAck(cmd, 1500, link);
    }
    this._emitStatus(`Calibration dump written (${bytes.length}B in ${chunkBytes}B chunks)`);
    if (opts.update ?? true) await this._updateCalibDump(link);
  }

  /**
   * One GET_CALIB_DUMP round trip. The reply carries a 3-byte
   * `[len][offsetLo][offsetHi]` header before its payload — the firmware echoes
   * the request back — so the shared length-prefixed reader is told to skip
   * three rather than one.
   */
  private async _readCalibDumpChunk(
    offset: number,
    length: number,
    link: number,
  ): Promise<Uint8Array> {
    const cmd = new Uint8Array([
      OPCODES.GET_CALIB_DUMP_COMMAND,
      length & 0xff,
      offset & 0xff,
      (offset >> 8) & 0xff,
    ]);
    this._emitStatus(`GET_CALIB_DUMP ${length}B @ ${offset} → waiting for ACK then RSP…`);
    return this._readLengthPrefixedResponse(
      cmd,
      OPCODES.RSP_CALIB_DUMP_COMMAND,
      length,
      'Calibration dump read',
      3,
      1500,
      2000,
      offset,
      link,
    );
  }

  // ---------------------------------------------------------------------------
  // Streaming
  // ---------------------------------------------------------------------------

  /**
   * Turn the Bluetooth link's CRC on or off (SET_CRC_COMMAND 0x8B).
   *
   * With it on, firmware appends 1 or 2 CRC bytes to every message it sends —
   * `calculateCrcAndInsert` over the whole packet including its header, seeded
   * `0xB0CA` with an odd-length zero pad, LSB first
   * (log-and-stream-common `CRC/shimmer_swCrc.c`). The stream parser then
   * verifies each frame and reports the result on
   * {@link ObjectCluster.crcOk}, which is what separates "the link corrupted
   * these bytes" from "the host decoded them wrongly" — indistinguishable
   * otherwise, since a wrong value looks exactly like a wrong parse.
   *
   * **Set it before streaming starts.** The frame grows by the CRC width, so
   * changing it mid-stream moves every frame boundary; this refuses to do that
   * rather than corrupt an in-flight session.
   *
   * Two bytes is the useful setting. One byte still catches gross corruption
   * but lets roughly 1 in 256 bad frames through, and the saving is a single
   * byte per frame.
   *
   * Note this is a property of the link, not of streaming alone: command
   * responses carry the CRC too. Trailing bytes are ignored by the response
   * readers here, which parse by opcode and declared length rather than by
   * total length, so it is safe to leave on — but it is off by default, and
   * the firmware turns it off again on every disconnect
   * (`Comms/shimmer_bt_uart.c:2624`), apart from the exceptions listed under
   * `CRC_MODE.OFF`. A CRC this call turned on is asked for again on each later
   * {@link connect}.
   *
   * It can be turned down or off again on the same link. When the device
   * refuses (a NACK) or does not answer, this throws and the client keeps the
   * width the device last confirmed.
   *
   * **Refused on Shimmer3R firmware older than LogAndStream v1.00.011**
   * ({@link SHIMMER3R_LINK_CRC_MIN_FIRMWARE}), and nothing is sent. Those
   * releases turn the CRC off by themselves whenever streaming or logging
   * stops, so the reply after every stop would be lost; see
   * {@link keepsLinkCrcWhenSensingStops}. To check, turning a CRC on first reads
   * the device and firmware versions (each cached for the link), and it is
   * refused as well when the firmware version cannot be read. Turning the CRC
   * off is never refused and asks nothing first.
   *
   * **Two bytes on Shimmer3R LogAndStream v1.00.024 to v1.00.049 first turn
   * the status push's ACK prefix off** (SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE,
   * 0xA3). Those releases hardfault when an unsolicited status push carries the
   * prefix and a 2-byte CRC together, because the push then overruns its buffer
   * by a byte (DEV-621, fixed in v1.00.050; see
   * {@link twoByteCrcOverrunsStatusPush}). Without the prefix it fits. When the
   * device refuses that or does not answer, the 2-byte CRC is refused and
   * SET_CRC is not sent. A 1-byte CRC never needs it.
   */
  async setCrcMode(mode: CrcMode): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (!isCrcMode(mode)) {
      throw new Error(`Invalid CRC mode ${String(mode)} (expected 0, 1 or 2)`);
    }
    if (this._streaming) throw new Error(CRC_CHANGE_MID_STREAM);
    if (mode !== CRC_MODE.OFF) {
      const { hardwareVersion, fw } = await this._assertFirmwareKeepsLinkCrc();
      // Again: a stream may have started while the versions were being read.
      if (this._streaming) throw new Error(CRC_CHANGE_MID_STREAM);
      if (mode === CRC_MODE.TWO_BYTE && twoByteCrcOverrunsStatusPush(hardwareVersion, fw)) {
        await this._turnPushAckPrefixOff(fw);
        // And again after that round trip.
        if (this._streaming) throw new Error(CRC_CHANGE_MID_STREAM);
      }
    }
    const label = mode === CRC_MODE.OFF ? 'off' : `${mode} byte${mode === 1 ? '' : 's'}`;
    this._emitStatus(`SET_CRC ${label} → waiting for ACK…`);
    /* The reply to this command is the one message whose framing the host
     * cannot know in advance, so while it is in flight this client frames for
     * the NARROWER of the two widths. The firmware sets its mode while
     * processing these arguments (`shimmer_bt_uart.c:944`) and composes the ACK
     * afterwards from the NEW mode (`:2422`). A NACK skips the switch, so it
     * carries the OLD mode's CRC.
     *
     * Narrower survives either answer. A reply wider than expected leaves a
     * trailer byte or two behind it, which the control handlers ignore: no
     * waiter matches them, and a byte-stream link resyncs past them. A reply
     * narrower than expected is lost. The framer waits for trailer bytes that
     * are not coming, the ACK is never delivered, and this client is left
     * framing a width behind a device that has already switched, so every
     * later command times out too, until a reconnect. Turning a CRC off used
     * to do exactly that, on a Shimmer3R over classic SPP.
     *
     * Widening (off -> 1 or 2 bytes, 1 -> 2) records the mode only after the
     * ACK, whose new trailer arrives as those ignorable bytes. One-byte mode
     * appends the low byte of the same CRC-16, so 1 -> 2 still finds a trailer
     * that verifies where it looks. Recording the mode first instead would
     * parse that ACK correctly but stall for the whole ACK timeout on firmware
     * that does not implement the command at all, because its bare NACK would
     * be missing the trailer this client had just started expecting. Two
     * ignorable bytes on the supported path beats a timeout on the unsupported
     * one.
     *
     * Narrowing (1 or 2 bytes -> off, 2 -> 1) records the mode before the
     * write, so the ACK is framed exactly as the device sends it. That
     * unsupported firmware cannot be on this path: a CRC is only ever on
     * because this command turned it on. A NACK in the old, wider framing is
     * still recognised, and whatever is left of its CRC (`0xC5 0x56`) is not an
     * opcode the framer knows, so it resyncs past it.
     *
     * "Ignorable" is load-bearing and was once wrong. A reader that takes RAW
     * inbound bytes sees them — the factory-test capture is fed ahead of this
     * client's CRC handling, on purpose, because a report is unframed ASCII
     * that must not reach the framer. That reader now accounts for the trailer
     * itself (`classifyLiteProtocolAck`); everything else on the control plane
     * genuinely does ignore an unmatched byte.
     *
     * HARDWARE-VERIFY: run on a Shimmer3R (LogAndStream v1.01.017) over classic
     * SPP only, switching between all three widths with a command after each.
     * Not yet over BLE, where turning the CRC off also turns the framer off for
     * the ACK, and not a NACK, which the firmware sends only with SD sync
     * enabled or truncated arguments. Both rest on firmware source and a
     * scripted device. */
    const previous = this._crcMode;
    const link = this._linkGeneration;
    if (crcTrailerBytes(mode) < crcTrailerBytes(previous)) this._crcMode = mode;
    try {
      await this._writeExpectingAck(new Uint8Array([OPCODES.SET_CRC_COMMAND, mode]), 1500);
    } catch (e) {
      /* Refused, or unanswered: keep framing for the width the device last
       * confirmed. After a NACK that is certainly what it still sends; after a
       * timeout it is the best guess there is, since the mode cannot be read
       * back. Not if the link has been reset meanwhile, though: that already
       * put the mode to off, and a reconnect may have set its own since. */
      if (this._linkGeneration === link) this._crcMode = previous;
      throw e;
    }
    /* Both, and in this order: the wish is recorded only once the device has
     * agreed, so a mode it refused is not re-attempted on every reconnect. */
    this._crcMode = mode;
    this._desiredCrcMode = mode;
    this._emitStatus(`Link CRC ${label}`);
  }

  /**
   * Throw unless this device's firmware keeps a link CRC once it is on, which
   * Shimmer3R firmware before {@link SHIMMER3R_LINK_CRC_MIN_FIRMWARE} does not.
   *
   * Refusing is the only answer that covers every stop. The client could drop
   * its own expectation after {@link stopStreaming}, but the device also stops
   * on its own (the user button and docking end SD logging), and nothing tells
   * the host that the CRC went with it. See {@link keepsLinkCrcWhenSensingStops}
   * for the firmware side.
   *
   * @returns the versions it judged by, for {@link setCrcMode}'s check of the
   *   status push. Both were read from the device; a failed read throws.
   */
  private async _assertFirmwareKeepsLinkCrc(): Promise<{
    hardwareVersion: number;
    fw: { fwId: number; major: number; minor: number; patch: number };
  }> {
    /* The device version first, which the protocol document requires of any
     * host before SET_CRC_COMMAND (`SHIMMER3_BT_COMMUNICATION_PROTOCOL.md`
     * §8.2, constraint 3). It matters twice over here. A CRC turns on the
     * length-aware framer, whose STATUS_RESPONSE span is 1 byte on a Shimmer3
     * and on Shimmer3R firmware before v1.00.024, against 2 after: the two
     * reads here settle it (`_settleStatusWidth`). And Shimmer3 and Shimmer3R
     * version numbers overlap, so the firmware version below means nothing
     * without it. Both caches are cleared on connect, so each costs a round trip
     * once per link.
     *
     * So a hardware version that cannot be read refuses the CRC, as a firmware
     * version does. Without it the width stays unknown, and the framer would
     * size each status from the byte after its first, which under a CRC can be
     * the CRC's own. Every firmware that implements SET_CRC_COMMAND answers
     * GET_DEVICE_VERSION_COMMAND too (shimmer3-firmware from LogAndStream
     * v0.8.0, and every Shimmer3R release), so this refuses only a read that
     * failed. */
    const hardwareVersion = await this.readDeviceVersion().then(
      (v) => v.hardwareVersion,
      (e: unknown) => {
        throw new Error(
          `Cannot turn the link CRC on: the hardware version could not be read ` +
            `(${(e as Error).message}). The firmware version cannot be judged without it, ` +
            `and a status reply under a CRC could not be sized.`,
        );
      },
    );
    const min = SHIMMER3R_LINK_CRC_MIN_FIRMWARE;
    const minTag = firmwareTag(min.major, min.minor, min.internal);
    const fw = await this.readFwVersion().catch((e: unknown) => {
      /* Refused rather than risked: an unknown version may be one of the
       * releases that drop the CRC, and on those the cost is the reply after
       * every stop. */
      throw new Error(
        `Cannot turn the link CRC on: the firmware version could not be read ` +
          `(${(e as Error).message}), and Shimmer3R firmware before LogAndStream ` +
          `${minTag} turns the CRC off by itself whenever streaming or logging stops.`,
      );
    });
    if (!keepsLinkCrcWhenSensingStops(hardwareVersion, fw)) {
      throw new Error(
        `Cannot turn the link CRC on: Shimmer3R LogAndStream ` +
          `${firmwareTag(fw.major, fw.minor, fw.patch)} turns it off by itself whenever ` +
          `streaming or logging stops, without telling the host, so the reply after every ` +
          `stop would be lost. Update to LogAndStream ${minTag} or later to use a CRC.`,
      );
    }
    return { hardwareVersion, fw };
  }

  /**
   * Turn the ACK prefix off on the firmware's unsolicited status pushes
   * (SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE 0xA3, argument 0), which a 2-byte
   * CRC needs on Shimmer3R LogAndStream v1.00.024 to v1.00.049. With the
   * prefix on, the CRC's second byte overruns the push's buffer and the sensor
   * hardfaults (DEV-621; see {@link twoByteCrcOverrunsStatusPush}).
   *
   * Throws when the device refuses or does not answer, and the caller then
   * sends nothing more. The prefix may still be on, and a 2-byte CRC on top of
   * it is the overrun itself.
   *
   * Nothing has to be undone afterwards. The firmware turns the prefix back on
   * in one place, `ShimBt_resetBtResponseVars`, called at startup and on every
   * disconnect (`ShimBt_btCommsProtocolInit` and
   * `ShimBt_handleBtRfCommStateChange`, `Comms/shimmer_bt_uart.c:140,2351` at
   * f39be8c1f). Each call comes straight after the CRC has been set to off
   * (`:108,2349`). So the prefix cannot return while the CRC is on, and the next
   * link's {@link _reestablishCrcMode} sends this again before its SET_CRC, as
   * the protocol document asks of a host that relies on the prefix being off
   * (`SHIMMER3_BT_COMMUNICATION_PROTOCOL.md` §5.4, rule 3). Turning the CRC down
   * or off later leaves the prefix off until the link ends. That is harmless,
   * because this client reads a push with or without it.
   */
  private async _turnPushAckPrefixOff(fw: {
    major: number;
    minor: number;
    patch: number;
  }): Promise<void> {
    const tag = firmwareTag(fw.major, fw.minor, fw.patch);
    const fix = SHIMMER3R_STATUS_PUSH_BUFFER_FIX_FIRMWARE;
    const fixTag = firmwareTag(fix.major, fix.minor, fix.internal);
    this._emitStatus(
      `SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE off (a 2-byte CRC behind the prefix ` +
        `overruns LogAndStream ${tag}'s status push) → waiting for ACK…`,
    );
    try {
      await this._writeExpectingAck(
        new Uint8Array([OPCODES.SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE, 0]),
        1500,
      );
    } catch (e) {
      throw new Error(
        `Cannot turn the 2-byte link CRC on: Shimmer3R LogAndStream ${tag} hardfaults when ` +
          `a status push carries a 2-byte CRC behind its ACK prefix, and turning the prefix ` +
          `off failed (${(e as Error).message}). Use a 1-byte CRC, or update to ` +
          `LogAndStream ${fixTag} or later.`,
        { cause: e },
      );
    }
  }

  /** The CRC width currently in force, as last set by {@link setCrcMode}. */
  get crcMode(): CrcMode {
    return this._crcMode;
  }

  /**
   * Inbound packets whose CRC did not check out, **stream frames and control
   * replies alike**.
   *
   * Not only frames: `_handleFramedChunk` discards any un-exempt message whose
   * CRC fails and counts it here, so a corrupt inquiry reply moves this as
   * surely as a corrupt data packet does. That is deliberate — both mean the
   * link is delivering bytes the firmware did not compose, which is the one
   * thing worth knowing — but it does mean the number is not per-plane and
   * cannot be read as a frame loss rate.
   *
   * Zeroed wherever a stream starts ({@link startStreaming}) and wherever a
   * link begins or ends, NOT by {@link setCrcMode}. Turning the CRC off leaves
   * the count standing on purpose: a caller inspecting it afterwards is asking
   * what happened while checking was on, and answering 0 would destroy the only
   * record of it.
   *
   * A zero therefore means "nothing failed", which on a link with no CRC means
   * "nothing was checked" rather than "nothing went wrong". Read it beside
   * {@link crcMode}.
   */
  get crcFailures(): number {
    return this._crcFailures;
  }

  override async startStreaming(): Promise<void> {
    this._refuseWhileBtModuleUpdating('Streaming');
    this._streamStarting++;
    try {
      await this._startStreaming();
    } finally {
      this._streamStarting--;
    }
  }

  private async _startStreaming(): Promise<void> {
    /* Before the stream plane is prepared: the keep-alive's reply belongs to
       the control plane. `_streamStarting` already keeps the next one away. */
    if (this._keepAliveRun) await this._keepAliveIdle();
    if (!this.schema) this._emitStatus('Starting stream without schema (not recommended).');
    this._prepareStreamTimeline();
    this._emitStatus('START_STREAM → waiting for ACK…');
    const link = this._linkGeneration;
    this._beginStreamPlane();
    try {
      const remainder = await this._writeExpectingAck(
        new Uint8Array([OPCODES.START_STREAMING_COMMAND]),
        1500,
      );
      this._streaming = true;
      if (remainder?.length) {
        if (remainder[0] === OPCODES.DATA_PACKET) {
          this._appendRx(remainder);
        } else {
          this._emitTemp(remainder);
        }
      }
    } catch (e) {
      // Not across a link reset, which closed this plane already: the stream
      // plane is the next link's now
      if (this._linkGeneration === link) this._endStreamPlane();
      throw e;
    }
    this._emitStatus('START_STREAM ACK received; frames should follow');
  }

  /**
   * Open the stream plane *before* the start command goes out, so that frames
   * arriving before its ACK are accumulated whole.
   *
   * The firmware starts streaming the moment it processes the command, so data
   * can arrive before the ACK's `await` continuation has run. With `_streaming`
   * still false, {@link _handleFramedChunk} routes those notifications through
   * its control branch, which appends one to the stream buffer only when the
   * notification *starts* with a preamble — so the tail of a frame split across
   * two notifications was dropped while its head was kept, leaving a truncated
   * frame at the front of the buffer and every byte after it one frame boundary
   * out.
   *
   * That mattered far more than a few lost bytes: the frame layout is periodic,
   * so a wrong alignment that satisfies the resync check once satisfies it
   * forever (a channel resting at zero puts a `0x00` at a fixed offset in every
   * frame), and the parser stayed locked to it for the whole session, emitting
   * plausible numbers decoded from the wrong bytes.
   *
   * A byte-stream transport never had the problem: its framer stops at the
   * first preamble and hands the whole remainder over, continuity intact.
   */
  private _beginStreamPlane(): void {
    this._rxBuf = new Uint8Array(0);
    this._lastTs = 0;
    this._streamAligned = false;
    this._streamPristine = true;
    this._streamAlignRejects = 0;
    this._crcFailures = 0;
    this._stopAck = 'none';
    this._streamUnclaimedAcks = 0;
    /* Framed transports only. A byte stream carries the ACK in the same read as
     * the data and its framer already separates the two, so opening the stream
     * plane early there would route the ACK itself into the stream buffer and
     * the start command would wait for an ACK that had already been eaten. */
    if (!this._reframing) this._streaming = true;
  }

  /** Undo {@link _beginStreamPlane} when the start command never took. */
  private _endStreamPlane(): void {
    // A stream that ends inside its first half-second still gives out what it held
    this._streamHold.release();
    this._streaming = false;
    this._rxBuf = new Uint8Array(0);
    this._streamAligned = false;
  }

  /**
   * Stop streaming (STOP_STREAMING_COMMAND 0x20). What arrives after the
   * command is parsed as stream data until the stop's own ACK, which the stream
   * parser finds at a packet boundary; the stop ends there, and what follows
   * the ACK goes to the control plane ({@link _stopStreamPlane}). With no ACK
   * found, it ends after {@link STOP_DRAIN_MAX_MS} instead.
   *
   * Not waiting for the ACK as a command's reply is deliberate. Stream packets
   * keep arriving for hundreds of ms after the stop, and the framed path routes
   * a notification to its ACK branch on the first byte alone — so with an ACK
   * outstanding a residual frame that happened to begin 0xFF would be taken for
   * the ACK and its tail forwarded to the control plane, which is how a stray
   * 0xFE fabricates a NACK and a stray 0x02 frames a bogus inquiry. A
   * notification is not frame-aligned, which is why the stream parser resyncs
   * on a double preamble, so that first byte can be anything. That holds over
   * BLE too: a bench Shimmer3R split 24-byte packets across two notifications
   * and sent the stop's ACK as the last byte of a notification that began
   * part-way through a packet. So the stop drains the tail through the stream
   * parser on every link, as `Shimmer3Client.stopStreaming` does, and the ACK
   * and the status push behind it are taken there.
   *
   * Should the ACK come only after the cap has ended the drain, it is still in
   * flight when the next command goes out, and `_expectingAck` counts rather
   * than queues, so it is spent on that command. {@link withoutLeadingAck} is
   * what keeps that from costing the command its own reply.
   */
  override async stopStreaming(): Promise<void> {
    this._emitStatus('STOP_STREAM → sending; the stream ends at its ACK…');
    await this._stopStreamPlane(OPCODES.STOP_STREAMING_COMMAND, (err) => {
      if (err) this._emitStatus(`STOP_STREAM write failed: ${err.message}`);
      else this._emitStatus('STOP_STREAM command sent.');
    });
    this._emitStatus('Streaming stopped.');
  }

  /**
   * Write a stop, `op`, and end the stream plane at the stop's ACK, once the
   * stream's tail before it has been parsed ({@link _drainStreamTail}), on
   * every link. That once excluded
   * BLE with no CRC, on the view that a notification there is one whole
   * message. It is not: on a bench Shimmer3R the read sent straight after a
   * stop took the status push that ends a log as its own reply, so it reported
   * the sensor still streaming, and its real reply and the push were both lost.
   *
   * Every other command waits from before the stop is written until the plane
   * has ended ({@link _write}). Held only from after the write, a command sent
   * alongside the stop could go out first and have its reply land among the
   * last packets, where it is lost.
   *
   * `_endStreamPlane`, not the two fields by hand. It also clears
   * `_streamAligned`, and leaving that set is not cosmetic: `_parseBySchema` is
   * gated on `schema`, NOT on `_streaming`, and a chunk starting with
   * DATA_PACKET is still appended to `_rxBuf` while not streaming. So frames
   * already in flight when the stop was sent got parsed with alignment still
   * claimed, skipping acquisition entirely and accepting whatever offset they
   * happened to land on. Not across a link reset, as in startStreaming.
   *
   * @param written told once the write has settled: with its error, if it failed
   */
  private async _stopStreamPlane(op: number, written: (err?: Error) => void): Promise<void> {
    const link = this._linkGeneration;
    let release = (): void => {};
    const gate = this._streaming
      ? new Promise<void>((resolve) => {
          release = resolve;
        })
      : null;
    if (gate) {
      this._streamTailDrain = gate;
      /* Before the write, so an ACK that lands while the write is still being
         awaited is already looked for. */
      this._stopAck = 'awaited';
    }
    try {
      try {
        /* A stop sent with no stream running still gets an ACK, which would
           be taken for the keep-alive's. While streaming there is none. */
        if (!gate && this._keepAliveRun) await this._keepAliveIdle();
        await this._writeOnLink(new Uint8Array([op]), link, true);
        written();
      } catch (err: unknown) {
        written(err as Error);
      }
      if (this._linkGeneration !== link) return;
      if (!gate) this._endStreamPlane();
      else if (this._streaming) await this._drainStreamTail(link);
      // else the stop's ACK came while the write was awaited, and ended the plane
    } finally {
      release();
      if (gate && this._streamTailDrain === gate) this._streamTailDrain = null;
      // Not across a link reset, which has cleared it for the next link already
      if (gate && this._linkGeneration === link) this._stopAck = 'none';
    }
  }

  /**
   * Keep parsing what arrives after a stop as stream data until the stream
   * parser finds the stop's ACK at a packet boundary, which ends the stream
   * plane there ({@link _endStreamAtStopAck}), or until
   * {@link STOP_DRAIN_MAX_MS} has passed without it (DEV-1693).
   *
   * Packets go on arriving for a while after the stop, and with them the stop's
   * ACK and the status push the firmware sends when the log closes. Ending the
   * plane at once handed that tail to the control framer, part-way through a
   * packet. Its first byte is any sample byte, and
   * one that reads as a reply opcode with a length field swallows everything
   * behind it: on a bench Shimmer3R the tail began 0xC1, an SD directory
   * listing 2,840 bytes long by its own header, so the push was lost and the
   * next command timed out. The stream parser knows where the packets end, so
   * it takes the tail instead, as the Shimmer3 client's stop does. The bytes
   * after the stop's ACK are no longer stream, as shimmer-host-core's framer
   * takes them too, so the parser stops there. Until 0.5.45 the drain ran until the
   * link had been quiet for 300 ms instead, so a stop always took at least
   * that long, and a pause in the link longer than that ended it early.
   *
   * At the cap, the tail is parsed one last time with {@link _streamTailQuiet}
   * set, so a packet or reply that ends the transmission is taken without the
   * next packet behind it. Whatever is left is discarded. Not across a link
   * reset: that has ended the plane already, and the bytes are the next link's.
   *
   * HARDWARE-VERIFY: the stop's ACK ending the stream has been run against a
   * scripted device only, with no CRC, a 1-byte and a 2-byte CRC, over a byte
   * stream and BLE-shaped notifications. No Shimmer3R has been stopped
   * against it.
   */
  private async _drainStreamTail(link: number): Promise<void> {
    const start = Date.now();
    const acked = new Promise<void>((resolve) => {
      this._stopAckWake = resolve;
    });
    try {
      for (;;) {
        if (this._linkGeneration !== link) return;
        // The stop's ACK has ended the stream plane (_endStreamAtStopAck)
        if (!this._streaming) return;
        if (Date.now() - start >= STOP_DRAIN_MAX_MS) break;
        await Promise.race([acked, new Promise<void>((r) => setTimeout(r, STOP_DRAIN_POLL_MS))]);
      }
    } finally {
      this._stopAckWake = null;
    }
    this._log('stop drain: no ACK for the stop after', STOP_DRAIN_MAX_MS, 'ms; ending the stream');
    // From here on an ACK is taken as it was before a stop
    this._stopAck = 'none';
    this._streamTailQuiet = true;
    try {
      this._parseStreamIfPossible();
    } finally {
      this._streamTailQuiet = false;
    }
    if (this._rxBuf.length) {
      this._log('stop drain: discarding', this._rxBuf.length, 'residual byte(s)');
    }
    this._endStreamPlane();
  }

  /** Start streaming AND SD card logging simultaneously. */
  async startStreamingAndLogging(): Promise<void> {
    this._refuseWhileBtModuleUpdating('Streaming');
    this._streamStarting++;
    try {
      await this._startStreamingAndLogging();
    } finally {
      this._streamStarting--;
    }
  }

  private async _startStreamingAndLogging(): Promise<void> {
    if (!this.schema) this._emitStatus('Starting stream without schema (not recommended).');
    this._prepareStreamTimeline();
    this._emitStatus('START_BT_STREAM_SD_LOGGING → waiting for ACK…');
    const link = this._linkGeneration;
    this._beginStreamPlane();
    try {
      const remainder = await this._writeExpectingAck(
        new Uint8Array([OPCODES.START_SDBT_COMMAND]),
        1500,
      );
      this._streaming = true;
      if (remainder?.length) {
        if (remainder[0] === OPCODES.DATA_PACKET) {
          this._appendRx(remainder);
        } else {
          this._emitTemp(remainder);
        }
      }
    } catch (e) {
      // Not across a link reset, which closed this plane already: the stream
      // plane is the next link's now
      if (this._linkGeneration === link) this._endStreamPlane();
      throw asLogStartRefusal(e, 'START_SDBT');
    }
    // No status push follows a start by command; see startLogging
    if (this._linkGeneration === link) this._deviceLogging = true;
    this._emitStatus('START_BT_STREAM_SD_LOGGING ACK received; frames should follow');
  }

  /**
   * Start SD card logging only (START_LOGGING_COMMAND 0x92), without streaming.
   *
   * Allowed while streaming as well: the firmware then adds a log to the
   * running stream, and its ACK comes between two packets. The log goes on
   * after the link closes, until {@link stopLogging}, the button, the dock or
   * the configured duration ends it.
   *
   * The ACK says the command ran, not that a log started: firmware released so
   * far ACKs a start it cannot carry out (docked, on USB power, no card, an SD
   * file error, logging off in byte 232) and does nothing. Confirm with
   * {@link getStatus} (`sdLogging`) or the next status push. Firmware with
   * FEATURE_LOG_START_NACK, on a connection opted in ({@link setLogStartNack},
   * at connect by default), NACKs such a start, and this throws instead.
   *
   * @throws LogStartRefusedError when the firmware NACKs the start
   */
  async startLogging(): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._refuseWhileBtModuleUpdating('Logging');
    this._emitStatus('START_LOGGING → waiting for ACK…');
    const link = this._linkGeneration;
    let remainder: Uint8Array | null;
    try {
      remainder = await this._writeExpectingAck(
        new Uint8Array([OPCODES.START_LOGGING_COMMAND]),
        1500,
      );
    } catch (e) {
      throw asLogStartRefusal(e, 'START_LOGGING');
    }
    /* Taken as logging, which keeps the keep-alive quiet. The firmware pushes
     * no status for a start it was sent (`ShimBt_instreamStatusRespSendIfNotBtCmd`),
     * so this ACK is all the news there is. A start it ACKs and does not carry
     * out is corrected by the next status read. */
    if (this._linkGeneration === link) this._deviceLogging = true;
    if (remainder?.length) this._emitTemp(remainder);
    this._emitStatus('START_LOGGING ACK received.');
  }

  /**
   * Stop SD card logging only (STOP_LOGGING_COMMAND 0x93). A stream that is
   * running goes on; its ACK then comes between two packets. To end both at
   * once use {@link stopStreamingAndLogging}.
   */
  async stopLogging(): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._emitStatus('STOP_LOGGING → waiting for ACK…');
    const link = this._linkGeneration;
    const remainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.STOP_LOGGING_COMMAND]),
      1500,
    );
    // As for startLogging: no push follows a stop by command
    if (this._linkGeneration === link) this._deviceLogging = false;
    if (remainder?.length) this._emitTemp(remainder);
    this._emitStatus('STOP_LOGGING ACK received.');
  }

  /**
   * Stop streaming AND SD card logging (STOP_SDBT_COMMAND 0x97), best-effort
   * and without waiting for its ACK, for the reasons {@link stopStreaming}
   * gives.
   */
  async stopStreamingAndLogging(): Promise<void> {
    this._emitStatus('STOP_BT_STREAM_SD_LOGGING → sending…');
    await this._stopStreamPlane(OPCODES.STOP_SDBT_COMMAND, (err) => {
      if (err) this._emitStatus(`STOP_BT_STREAM_SD_LOGGING write failed: ${err.message}`);
      // As for stopLogging, once the stop has gone out
      else this._deviceLogging = false;
    });
    this._emitStatus('Streaming + logging stopped.');
  }

  // ---------------------------------------------------------------------------
  // Inquiry response / schema building
  // ---------------------------------------------------------------------------

  private _interpretInquiryResponseShimmer3R(u8: Uint8Array, link: number) {
    /* The status line just before this runs onStatus, which can end the link:
       the old device's answer must not then be stored over the next link's. */
    if (this._linkGeneration !== link) throw this._linkResetError('the inquiry to be applied');
    /* Whether the opcode byte is present, decided on the byte alone. It used
       to also require `u8.length >= 2`, which made a lone `[0x02]` chunk look
       headerless: the offsets below then described a different layout than the
       buffer actually had, and the minimum-length error under-reported by one.
       The length checks that follow are what make the extra condition
       unnecessary — nothing is read before they pass. */
    const base = u8[0] === OPCODES.INQUIRY_RESPONSE ? 1 : 0;

    /* Refuse a short buffer instead of degrading into a plausible-looking
     * configuration. The channel count and the channel ids below used to fall
     * back to zero/empty on a truncated response, and an empty channel list
     * parses all the way through to enabledSensors = 0x000000 and a
     * timestamp-only 4-byte frame — which the device then contradicts with
     * every real 16/24-byte frame it sends. The only visible symptom was 100%
     * packet loss at a believable data rate, with nothing pointing at the
     * inquiry.
     *
     * Both lengths are checked here, before any of the parsing below assigns to
     * `this`, so a rejected response leaves the previous configuration intact
     * rather than half-replacing it.
     *
     * The layout is the answering device's. A Shimmer3's config word is 4
     * bytes, not 7, so its channel count sits three bytes earlier. Reading a
     * Shimmer3's reply as a Shimmer3R's took a channel ID for the count and
     * built a one-channel schema (DEV-1514). The config bytes a Shimmer3 does
     * not send read as zero below. */
    const layout = inquiryResponseLayout(this.generation);
    // Within `u8`, which may lack the opcode: the layout counts it.
    const numChIndex = base - 1 + layout.numChannelsOffset;
    const configBytes = numChIndex - (base + 2);
    const headerEnd = numChIndex + 2;
    if (u8.length < headerEnd) {
      throw new Error(
        `Inquiry response too short: ${u8.length} bytes, need at least ${headerEnd}.`,
      );
    }
    const numCh = u8[numChIndex];
    if (u8.length < headerEnd + numCh) {
      throw new Error(
        `Inquiry response truncated: ${u8.length} bytes, need ${headerEnd + numCh} ` +
          `for the ${numCh} channels it declares.`,
      );
    }

    const adcRaw = u16le(u8, base + 0);
    const samplingRateHz = 32768 / adcRaw;
    this.samplingRateHz = samplingRateHz;

    // Little-endian, 7 bytes on a Shimmer3R and 4 on a Shimmer3.
    let cfg = 0n;
    for (let i = 0; i < configBytes; i++) cfg |= BigInt(u8[base + 2 + i]) << BigInt(8 * i);

    const internalExpPower = Number((cfg >> 24n) & 0x1n);
    const gsrRange = Number((cfg >> 25n) & 0x7n);
    this.ExpPower = internalExpPower;
    this.gsrRangeSetting = gsrRange;

    // Inertial ranges from the config setup bytes, with the answering device's
    // meanings. On a Shimmer3R (ConfigByteLayoutShimmer3):
    //   WR accel (LIS2DW12): setup0 bits 2-3  → cfg bits 2-3
    //   gyro (LSM6DSV): LSB setup2 bits 0-1 (cfg bits 16-17) + MSB setup4 bit 2
    //     (cfg bit 34) → 6 ranges (0-5)
    //   LN accel (LSM6DSV): setup3 bits 6-7 → cfg bits 30-31
    //   alt mag (LIS3MDL): setup2 bits 5-7 → cfg bits 21-23
    // The LIS2MDL magnetometer and the ADXL371 high-g accel are single-range
    // parts, so 0 is not a placeholder for them — it is their only range.
    //
    // A Shimmer3 gives some of the same bits other meanings: setup2 bits 5-7
    // are its LSM303 magnetometer's range, so `mag` and not `altMag`, and setup3
    // bits 6-7 its MPU9x50 accel's, not a low-noise accel range (its Kionix has
    // one). Reading them as a Shimmer3R's calibrated its mag at the wrong range
    // (DEV-1515). `shimmer3ImuRanges` is what `Shimmer3Client` reads them with.
    if (this.generation === 'shimmer3') {
      this.imuRanges = shimmer3ImuRanges(Number(cfg & 0xffffffffn));
    } else {
      const gyroLsb = Number((cfg >> 16n) & 0x3n);
      const gyroMsb = Number((cfg >> 34n) & 0x1n);
      this.imuRanges = {
        lnAccel: Number((cfg >> 30n) & 0x3n),
        wrAccel: Number((cfg >> 2n) & 0x3n),
        gyro: gyroLsb | (gyroMsb << 2),
        mag: 0,
        altAccel: 0,
        altMag: Number((cfg >> 21n) & 0x7n),
      };
    }
    /* Pressure oversampling: ConfigSetupByte3 bits 4-5 → cfg bits 28-29, plus
       the MSB at ConfigSetupByte4 bit 0 → cfg bit 32 for the BMP390/BMP581's
       wider ladder (schema keys `pressureOversampling.bmpX80` and
       `.bmp390_581`). The BMP180 is the only part whose compensation consumes
       it, and there it is part of the maths rather than a later scale. */
    this.pressureOversampling = Number((cfg >> 28n) & 0x3n) | (Number((cfg >> 32n) & 0x1n) << 2);
    // The ranges just moved, so re-pick which stored block applies to each group.
    this._reselectDeviceCalibrations();

    const bufSize = u8[numChIndex + 1];
    const channelIds = [...u8.slice(headerEnd, headerEnd + numCh)];

    const schema = this._buildSchemaFromChannels(channelIds, this.forceTimestampFmt ?? 'u24', link);
    this.schema = schema;

    this._log(
      `Schema built: timestampFmt=${schema.timestampFmt}, fields=${schema.fields.length}, enabledSensors=0x${schema.enabledSensors.toString(16)}`,
    );
    this._emitStatus(`Expansion power ${this.ExpPower ? 'enabled' : 'disabled'} (ACK received).`);

    return {
      opcode: u8[0],
      adcRaw,
      samplingRateHz,
      numChannels: numCh,
      bufferSize: bufSize,
      channelIds,
      schema,
      bytes: u8.slice(0),
    };
  }

  /**
   * Which generation's channel table this client uses to decode a packet.
   *
   * Read from the cached DEVICE_VERSION_RESPONSE when the host has asked for it
   * ({@link readDeviceVersion}); `'shimmer3r'` otherwise, because that is what
   * this client is named for and what its default transport connects to.
   *
   * The default is not always harmless. This client also drives a classic
   * Shimmer3 over an RFCOMM byte stream (the two platforms share this command
   * set), and the two generations disagree about the width of the
   * pressure/temperature channels — a Shimmer3 sends 2 big-endian bytes of
   * temperature where a Shimmer3R sends 3 little-endian ones, and reverses the
   * order of the pair. They disagree about the inquiry reply itself too: its
   * config word is 4 bytes on a Shimmer3 and 7 on a Shimmer3R. Without the
   * version a Shimmer3's reply is read as a Shimmer3R's, so its channel list is
   * wrong, and on a byte stream or under a link CRC it is cut short and the
   * replies after it misframed (DEV-1514). So call `readDeviceVersion()` before
   * `inquiry()` on any link that might be a Shimmer3; `inquiry()` deliberately
   * does not send that
   * command itself, to keep the schema rebuild after `setSensors()` a single
   * round trip. When the generation is assumed *and* the channel list contains a
   * channel that depends on it, the schema says so (`trusted === false`) and a
   * status message names the channels.
   */
  get generation(): ShimmerGeneration {
    return generationFromHardwareVersion(this._deviceVersionCache?.hardwareVersion) ?? 'shimmer3r';
  }

  /** True when {@link generation} is this SDK's default rather than the device's answer. */
  get generationIsAssumed(): boolean {
    return generationFromHardwareVersion(this._deviceVersionCache?.hardwareVersion) === null;
  }

  /**
   * A classic Shimmer3's IMU generation, as this client decodes and
   * calibrates it: the `imuGeneration` option when given, else what
   * {@link readSrBoard} read on this link, else null (not read). The rule
   * `Shimmer3Client.imuGeneration` follows.
   *
   * It matters only when {@link generation} is `'shimmer3'`. There it picks
   * the inertial channels' default calibrations, `'shimmer3-new'` for new and
   * `'shimmer3-old'` otherwise, null included, as `Shimmer3Client` and the
   * Java driver do. An old IMU's mag streams big-endian, and the schema
   * decodes it so; null keeps little-endian, as `buildShimmer3Schema` does,
   * so that a skipped board read never flips the byte order of the boards
   * made since. A Shimmer3R has one IMU and ignores this.
   *
   * HARDWARE-VERIFY: exercised against scripted Shimmer3s only (DEV-1515). The
   * rule is `Shimmer3Client`'s, which has run on Shimmer3 hardware, but no
   * Shimmer3 has yet streamed calibrated inertial data through this client,
   * nor has an old-IMU board's big-endian mag.
   */
  get imuGeneration(): Shimmer3ImuGeneration | null {
    if (this._imuGenerationOption !== undefined) return this._imuGenerationOption;
    if (!this._srBoardRead) return null;
    return shimmer3ImuGenerationOfBoard(
      this._deviceVersionCache?.hardwareVersion ?? HW_ID.SHIMMER_3,
      this._srBoardRead.board,
    );
  }

  /**
   * Whose default inertial calibrations, and whose calibration-dump sensor
   * IDs, apply to this device: the Shimmer3R's, or on a Shimmer3 those of its
   * IMU generation. Until {@link readDeviceVersion} has answered the device is
   * taken for a Shimmer3R, as {@link generation} takes it.
   */
  private get _imuFamily(): ImuFamily {
    return this.generation === 'shimmer3' ? shimmer3ImuFamily(this.imuGeneration) : 'shimmer3r';
  }

  private _buildSchemaFromChannels(
    channelIds: number[],
    timestampFmt: TimestampFmt,
    link: number,
  ): StreamSchema {
    const schema = buildStreamSchema(channelIds, timestampFmt, {
      generation: this.generation,
      generationAssumed: this.generationIsAssumed,
      dataPreambleByte: 0x00,
      // Schema problems have to reach the host, not just the schema object: a
      // guessed width shifts every later channel in the frame, and the decode
      // fails silently rather than throwing.
      onProblem: (m) => this._emitStatus(`⚠️ ${m}`),
      // An old-IMU Shimmer3's LSM303DLHC sends its mag big-endian, as
      // `buildShimmer3Schema` decodes it (see `imuGeneration`).
      formatOverrides:
        this.generation === 'shimmer3' && this.imuGeneration === 'old'
          ? SHIMMER3_OLD_IMU_MAG_FORMATS
          : undefined,
    });
    // Each problem ran onStatus, which can end the link before the schema lands
    if (this._linkGeneration !== link) throw this._linkResetError('the inquiry to be applied');
    this.enabledSensors = schema.enabledSensors;
    return schema;
  }

  // ---------------------------------------------------------------------------
  // Streaming calibration
  // ---------------------------------------------------------------------------

  /**
   * `'Timestamp_Unix'` — Unix milliseconds per sample, when the timeline is
   * anchored.
   *
   * Named for Consensys's own column so a CSV from this SDK and one from the
   * desktop describe the same thing with the same header.
   */
  static readonly UNIX_TIMESTAMP_NAME = UNIX_TIMESTAMP_NAME;

  /**
   * Get the stream timeline ready, and anchor it if asked.
   *
   * Called before a stream starts, which is the right moment for two reasons:
   * the counter's unwrap has to begin from this stream's first sample, and a
   * clock reading taken now is as close as a host can get to the data it will
   * time. One round trip, and a failure is not fatal — the timeline falls back
   * to the host's own clock, which is what Consensys uses always.
   */
  private _prepareStreamTimeline(): void {
    /* The counter width, before anything else. It is a per-client choice here
       rather than a firmware property (`timestampFmt`, default `'u24'`), and a
       timeline left at 24 bits while the parser reads two bytes never sees a
       wrap: every 2 s the unwrapped value drops back and an anchored stream
       sawtooths for its whole length. `Shimmer3Client` has always done this;
       this client had the same option and did not. */
    this._timeline.setTimestampBits(this.forceTimestampFmt === 'u16' ? 16 : 24);
    /* And the rate, which sizes the reorder window: eight sample periods is
       what separates a pair of packets delivered out of order from a dropout
       that happens to span the counter's wrap point. Without it the window
       falls back to an eighth of the modulo, which on the 16-bit counter is
       0.25 s and reads an ordinary 1.8 s gap as a reorder. Zero means the
       inquiry has not run, and `null` says so rather than passing it on. */
    this._timeline.setSamplingRateHz(this.samplingRateHz > 0 ? this.samplingRateHz : null);
    // Nothing is held by now - the stream plane's end gives held frames out - but never across a reset.
    this._streamHold.release();
    this._timeline.reset();
    /* The on-the-fly gyro window is round(fs) samples, sized when a stream
       starts (Java's initializeAlgorithms). What it already holds is kept, as
       DescriptiveStatistics.setWindowSize keeps it. */
    this._gyroOnTheFly.setSamplingRate(this.samplingRateHz);
    if (!this.anchorStreamClock || this._timeline.hasAnchorRequest) return;
    /* Nobody has read the sensor's clock, so fall back to this host's — the
       Consensys method, `SystemTimestampPlot.java:19-42`: the first sample is
       taken to have happened now and the device's counter carries time forward
       from there.

       Deliberately NOT a `getRtcTime()` call. Spending a round trip inside
       `startStreaming` would delay every stream, and on firmware that does not
       answer the command it would delay it by a whole timeout — a cost the host
       never asked for. A host that wants the sensor's own clock as the
       reference calls `getRtcTime()` once, which anchors the timeline for the
       rest of the session; reading the clock on connect, as a host generally
       does anyway, is enough. */
    this._timeline.anchorToHost(Date.now());
    this._emitStatus(
      "Stream clock anchored to this host's clock. Read the sensor's real-world " +
        'clock (getRtcTime) for times taken from the sensor itself.',
    );
  }

  /** Where the streamed wall-clock times come from, and how well. */
  get timelineState(): TimelineState {
    return this._timeline.state;
  }

  /**
   * Give one decoded frame to {@link onStreamFrame}, its wall-clock time moved
   * by `shiftMs` — non-zero only for a frame held while a Shimmer3's estimated
   * anchor settled ({@link _streamHold}).
   *
   * @returns false when the handler ended the link, so nothing more of it is
   *   given out.
   */
  private _giveStreamFrame(oc: ObjectCluster, shiftMs: number): boolean {
    const link = this._linkGeneration;
    if (shiftMs !== 0) {
      const unix = oc.get(UNIX_TIMESTAMP_NAME, 'cal');
      if (unix) unix.value += shiftMs;
    }
    this.onStreamFrame?.(oc);
    return this._linkGeneration === link;
  }

  /**
   * Append bytes to the stream buffer, noting when they arrived. Every append
   * goes through here, so {@link _rxArrivals} can time any byte still
   * buffered. A remainder held back from an earlier read is timed now, a few
   * microtasks after it came.
   */
  private _appendRx(bytes: Uint8Array): void {
    this._rxArrivals.append(bytes.length, Date.now(), this._rxBuf.length);
    this._rxBuf = concatU8(this._rxBuf, bytes);
  }

  /** The calibration state one decoded frame is converted against. */
  private _streamCalibrationState(): StreamCalibrationState {
    return {
      generation: this.generation,
      family: this._imuFamily,
      ranges: this.imuRanges,
      device: this._deviceCalibrations,
      emitInertial: this.emitCalibratedInertial,
      gyroOnTheFly: this._gyroOnTheFlyEnabled ? this._gyroOnTheFly : null,
      gsrRange: this.gsrRangeSetting,
      exg: this._exgBanks,
      pressure: this._pressureCalibration,
      pressureOversampling: this.pressureOversampling,
    };
  }

  /**
   * Add a calibrated field, with a unit, for every channel in the frame this
   * SDK can convert. See `devices/calibration/streamChannels.ts` for the
   * per-channel table and where each formula comes from.
   */
  private _calibrateData(oc: ObjectCluster): void {
    calibrateStreamFrame(oc, this._streamCalibrationState());
  }

  /**
   * Re-pick which stored calibration applies to each inertial group, now.
   *
   * Runs whenever the inputs move: an inquiry (which refreshes every range), a
   * range setter, a dump adoption, or a per-sensor calibration read. The dump
   * wins over the per-sensor commands where both cover a group, which is the
   * calibration source-priority ladder's own ordering
   * (`CALIB_READ_SOURCE`: `RADIO_DUMP` outranks `LEGACY_BT_COMMAND`).
   *
   * A block read by the per-sensor commands is dropped once the range moves
   * away from the one it was read at: those commands answer for the configured
   * range without saying which it was, so after a range change the block
   * describes a scale the sensor is no longer using. Falling back to that
   * range's default is the safer of the two wrong answers, and the only honest
   * one.
   */
  private _reselectDeviceCalibrations(): void {
    /* A version or board read since the dump was adopted can move the family,
       and with it which sensor ID names which group's blocks. */
    const family = this._imuFamily;
    if (this._adoptedDump && this._adoptedDump.family !== family) {
      this._adoptedDump = { dump: this._adoptedDump.dump, family };
      this._dumpCalibrations = selectDumpCalibrations(this._adoptedDump.dump, family);
    }
    const next: Partial<Record<InertialGroup, KinematicCalibration>> = {};
    const groups = Object.keys(this.imuRanges) as InertialGroup[];
    for (const group of groups) {
      const range = this.imuRanges[group];
      const fromDump = this._dumpCalibrations[group]?.[range];
      if (fromDump) {
        next[group] = fromDump;
        continue;
      }
      const fromCommand = this._btCommandCalibrations[group];
      if (fromCommand && fromCommand.range === range) next[group] = fromCommand.cal;
    }
    this._deviceCalibrations = next;
    this._warnIfStaleLnAccelCalibration();
  }

  /**
   * True when a Shimmer3's low-noise accel is being calibrated against the
   * pre-2025 KXTC9-2050 default record (offset 2253, sensitivity 92), which
   * reads about 17 % high. See `isStaleKxtc9DefaultCalibration`.
   */
  private _lnAccelCalibrationIsStaleDefault(): boolean {
    return (
      this.generation === 'shimmer3' &&
      isStaleKxtc9DefaultCalibration(this._deviceCalibrations.lnAccel)
    );
  }

  /**
   * Say so, once per link, when the calibration now in force is that stale
   * record (DEV-1528). It stays in force: substituting the corrected defaults
   * would change a user's calibrated output partway through their use, so the
   * output is left exactly as it was and the user is told to recalibrate.
   */
  private _warnIfStaleLnAccelCalibration(): void {
    if (this._staleLnAccelWarned || !this._lnAccelCalibrationIsStaleDefault()) return;
    this._staleLnAccelWarned = true;
    this._emitStatus(STALE_LN_ACCEL_DEFAULT_WARNING);
  }

  /**
   * Take the calibration a device just handed over as a dump and use it for
   * streaming.
   *
   * `readCalibDump()` returns the bytes and the parsed records but changes no
   * client state, because a dump is also the thing a host edits and writes
   * back — adopting every dump that passed through would mean a host could not
   * inspect one without changing how its data is calibrated. So adoption is
   * this separate step, and a host calls it for a dump that came off the
   * device it is streaming from (not for one loaded from a file, which is a
   * candidate for writing rather than a statement about this sensor).
   *
   * Blocks the dump holds for ranges other than the configured ones are kept,
   * so a later range change re-selects without another read.
   *
   * The dump's blocks are sorted into groups by the sensor IDs of this
   * device's IMU family: the Shimmer3R's, or a Shimmer3's old or new IMU
   * ({@link imuGeneration}). A {@link readDeviceVersion} or
   * {@link readSrBoard} that lands later and changes the family sorts them
   * again.
   *
   * @returns the groups this dump supplied a usable block for, at any range.
   */
  applyCalibDump(dump: CalibDump): InertialGroup[] {
    const family = this._imuFamily;
    this._adoptedDump = { dump, family };
    this._dumpCalibrations = selectDumpCalibrations(dump, family);
    this._reselectDeviceCalibrations();
    const groups = Object.keys(this._dumpCalibrations) as InertialGroup[];
    this._emitStatus(
      groups.length
        ? `Streaming calibration now follows the dump for: ${groups.join(', ')}.`
        : 'The calibration dump held no usable inertial block; defaults stay in force.',
    );
    return groups;
  }

  /** Both ExG chips' register banks as last read, or `null`. */
  get exgBanks(): ExgBanks | null {
    return this._exgBanks;
  }

  /** The fitted pressure part and its trim, or `null` if never read. */
  get pressureCalibration(): PressureCalibration | null {
    return this._pressureCalibration;
  }

  /**
   * What every streamed channel is being calibrated against, right now.
   *
   * The point of this is provenance rather than the numbers: a host showing
   * "gyro ±500 dps (radio dump)" against "gyro ±500 dps (default)" is telling
   * a user whether they are looking at this sensor's own calibration or the
   * factory seed for its part, and those differ by percent. Computed on
   * demand — nothing here belongs on a per-frame field, at 1 kHz.
   */
  get calibrationInfo(): StreamCalibrationInfo {
    const inertial: StreamCalibrationInfo['inertial'] = {};
    const family = this._imuFamily;
    const groups = Object.keys(this.imuRanges) as InertialGroup[];
    for (const group of groups) {
      const range = this.imuRanges[group];
      const defaults = getDefaultCalibration(family, group, range);
      if (!defaults) continue;
      const fromDump = this._dumpCalibrations[group]?.[range];
      const fromCommand = this._btCommandCalibrations[group];
      const source: StreamCalibrationSource = fromDump
        ? 'radio-dump'
        : fromCommand && fromCommand.range === range
          ? 'bt-command'
          : 'default';
      inertial[group] = {
        range,
        source,
        usingDefaultCalibration: source === 'default',
        unit: defaults.unit,
        staleDefault: group === 'lnAccel' && this._lnAccelCalibrationIsStaleDefault(),
      };
    }
    const gyroBase =
      this._deviceCalibrations.gyro ??
      getDefaultCalibration(family, 'gyro', this.imuRanges.gyro)?.calibration ??
      null;
    return {
      inertial,
      gyroOnTheFly: gyroOnTheFlyInfo(this._gyroOnTheFly, this._gyroOnTheFlyEnabled, gyroBase),
      gsr: { range: this.gsrRangeSetting },
      exg: { source: this._exgBanksSource ?? 'default', ...summariseExgBanks(this._exgBanks) },
      pressure: {
        sensor: this._pressureCalibration?.sensor ?? null,
        calibrated: this._pressureCalibration?.calibrated ?? false,
        oversampling: this.pressureOversampling,
      },
      adc: { vrefVolts: ADC_VREF_VOLTS, bits: ADC_BITS },
    };
  }

  // ---------------------------------------------------------------------------
  // Stream frame parser
  // ---------------------------------------------------------------------------

  /**
   * Ticks the device clock should advance between consecutive frames, or 0 when
   * the rate is not known (streaming started without an inquiry), in which case
   * only the rate-free band below applies.
   */
  private _expectedFrameTicks(): number {
    const hz = this.samplingRateHz;
    if (!Number.isFinite(hz) || hz <= 0) return 0;
    return Math.round(32768 / hz);
  }

  /**
   * Whether a timestamp step could belong to ANY valid configuration.
   *
   * The weak test, and the only one available when no interval is known or the
   * known one has already been contradicted by everything on the wire. It
   * cannot tell 320 ticks from 640, but it does reject the millions-of-ticks
   * steps a wrong byte offset produces, which is what the fallback used to
   * accept without looking.
   */
  private _frameDeltaInPlausibleBand(dt: number): boolean {
    return dt >= 1 && dt <= STREAM_MAX_FRAME_TICKS * STREAM_ALIGN_MAX_SKIP;
  }

  /**
   * Whether a timestamp step is consistent with correct frame alignment: one
   * sampling interval, or a few of them if the link dropped frames.
   *
   * The strong test. Falls back to {@link _frameDeltaInPlausibleBand} when no
   * interval is known, rather than accepting anything.
   */
  private _plausibleFrameDelta(dt: number, expectedTicks: number): boolean {
    if (expectedTicks <= 0) return this._frameDeltaInPlausibleBand(dt);
    for (let k = 1; k <= STREAM_ALIGN_MAX_SKIP; k++) {
      const want = k * expectedTicks;
      if (Math.abs(dt - want) <= Math.max(2, want * STREAM_ALIGN_TICK_TOLERANCE)) return true;
    }
    return false;
  }

  /**
   * The length of the bare ACK or NACK at `buf[at]`, a whole reply with nothing
   * in it but the acknowledgement: `1 +` the link CRC. `RESYNC` when `buf[at]`
   * is not one, `NEED_MORE` when the buffer ends before that can be told.
   *
   * With a CRC on, the CRC is what tells. The firmware appends one over the
   * whole reply (`ShimBt_sendRsp`, `Comms/shimmer_bt_uart.c`), so a bare ACK is
   * `FF F4 65` and a bare NACK `FE C5 56`, each without its last byte under a
   * 1-byte CRC. An ACK with a response behind it fails the check, since its CRC
   * covers the response too, and no response can pass it either: no response
   * opcode is 0xF4 in any Shimmer3 or Shimmer3R firmware.
   *
   * With no CRC, a NACK is always bare, because it replaces the whole reply. An
   * ACK is bare when what follows it cannot be a response: the next packet, or
   * another ACK or NACK. While a stop's ACK is due ({@link _stopAckDue}), an
   * ACK is bare whatever follows it but 0x8A, which makes it a status push's
   * prefix, and one that ends the buffer is taken without waiting for the byte
   * after it: the stop's ACK ends the stream, so what follows it is the control
   * plane's and says nothing about it. shimmer-host-core's framer takes a
   * stop's ACK the same way (DEV-1693).
   *
   * HARDWARE-VERIFY: derived from the firmware source (`ShimBt_sendRsp`, and
   * replies sharing the transmit ring with the packets) and run against a
   * scripted device only. No sensor has been streamed against it with a command
   * in flight, in any CRC mode or over any link.
   */
  private _streamReplyLength(buf: Uint8Array, at: number, acksBefore = 0): number {
    const instream = this._streamInstreamReplyLength(buf, at, acksBefore);
    if (instream !== RESYNC) return instream;
    const op = buf[at];
    /* An event record frame, which the firmware queues into the same ring. It
       carries its own CRC whatever the link's mode, so it vouches for itself as
       a CRC'd reply does. */
    if (op === OPCODES.INSTREAM_CMD_RESPONSE) return eventFrameLength(buf, at);
    if (!isAckOrNack(op)) return RESYNC;
    const trailer = crcTrailerBytes(this._crcMode);
    if (trailer > 0) {
      if (buf.length < at + 1 + trailer) return NEED_MORE;
      return verifyCrc(buf.subarray(at, at + 1 + trailer), this._crcMode) ? 1 + trailer : RESYNC;
    }
    if (op === OPCODES.NACK_COMMAND_PROCESSED) return 1;
    const stopAckDue = this._stopAckDue(acksBefore);
    /* A last ACK at the end of a drained tail: nothing is coming after it. Nor
       after a stop's ACK, so that is taken at once. */
    if (buf.length < at + 2) return this._streamTailQuiet || stopAckDue ? 1 : NEED_MORE;
    const after = buf[at + 1];
    if (after === OPCODES.DATA_PACKET || isAckOrNack(after)) return 1;
    return stopAckDue && after !== OPCODES.INSTREAM_CMD_RESPONSE ? 1 : RESYNC;
  }

  /**
   * Whether the next bare ACK between packets is a stop's: a stop is waiting
   * for its ACK ({@link _stopStreamPlane}), and no command written before it is
   * still owed one, counted ({@link _expectingAck}) or not
   * ({@link _streamUnclaimedAcks}). The firmware answers commands in the order
   * they arrive, so those ACKs come first.
   *
   * @param acksBefore bare ACKs ahead of this one, in a run of replies not yet
   *   taken, which those commands will claim first
   */
  private _stopAckDue(acksBefore = 0): boolean {
    return (
      this._stopAck === 'awaited' && this._expectingAck + this._streamUnclaimedAcks === acksBefore
    );
  }

  /**
   * End the stream plane at the stop's ACK, which the stream parser has just
   * taken at a packet boundary (DEV-1693), and give what came after it to the
   * control plane: the stream ended with the ACK, so those bytes are replies,
   * such as the status push that closes a log. Then wake the stop's drain
   * ({@link _drainStreamTail}), which has nothing left to wait for.
   */
  private _endStreamAtStopAck(): void {
    const rest = this._rxBuf;
    this._stopAck = 'none';
    this._endStreamPlane();
    this._log(
      rest.length
        ? `stop: its ACK ended the stream; ${rest.length} byte(s) after it go to the control plane`
        : 'stop: its ACK ended the stream',
    );
    if (rest.length) {
      if (this._reframing) this._handleUnframedChunk(rest);
      else this._handleFramedChunk(rest);
    }
    const wake = this._stopAckWake;
    this._stopAckWake = null;
    wake?.();
  }

  /**
   * The length of the status or battery message at `buf[at]`, behind the
   * shared 0x8A prefix, and the link CRC: `RESYNC` when `buf[at]` does not
   * start one, `NEED_MORE` when the buffer ends before that can be told. The
   * firmware queues both into the same transmit ring as the packets, so while
   * streaming they land between two of them.
   *
   * - **A status**, `[ACK][0x8A][0x71][status]`. GET_STATUS's reply, and the
   *   push the firmware sends whenever docking, logging, streaming, the USB
   *   rail or the audio bits change, streaming or not
   *   (`ShimBt_instreamStatusRespSend`, `Comms/shimmer_bt_uart.c`). On a push
   *   the ACK is there only while the in-stream ACK prefix is on, which is the
   *   default. Its width is 1 or 2 bytes ({@link statusPayloadBytesFor}); until
   *   the versions are read it is unknown, and nothing is taken.
   * - **A battery reading**, `[ACK][0x8A][0x94][adc lo][adc hi][charger]`.
   *   GET_VBATT's reply, and never sent unasked. `ShimBt_processCmd` stages
   *   the command's ACK in front of every reply, whatever the in-stream ACK
   *   prefix is set to, so one without it is not taken. Until this was taken
   *   here, the parser resynced through it as junk, with the packet in front of
   *   it, and a battery read while streaming timed out (DEV-1700).
   *
   * The CRC, when the link has one, covers every byte from the ACK.
   *
   * With a CRC, the CRC tells, as for a bare ACK. With none, the message says
   * nothing for itself, so it is taken only where the byte after it starts a
   * data packet or another reply, and it never vouches for the packet in front
   * of it: that packet's end is still found by the timestamp test.
   *
   * Run live on a Shimmer3R with DEV-99 firmware, over classic Bluetooth and
   * BLE with no CRC, a 1-byte and a 2-byte CRC: in every log, the push that
   * starts audio recording arrived between two packets about a second in, and
   * the one that ends it in the stop's tail.
   *
   * The battery reply has run on a Shimmer3R (LogAndStream v1.01.030,
   * 51.2 Hz), a read 1 s into each stream over classic Bluetooth and BLE, with
   * no CRC, a 1-byte and a 2-byte CRC, three reads in each: all 18 answered, in
   * 8 to 120 ms, with no packet lost and no CRC failure (DEV-1700). Before,
   * the same reads failed over classic Bluetooth in every CRC mode, and over
   * BLE with a CRC, each losing the packet in front of the reply.
   */
  private _streamInstreamReplyLength(buf: Uint8Array, at: number, acksBefore = 0): number {
    let i = at;
    const acked = buf[i] === OPCODES.ACK_COMMAND_PROCESSED;
    if (acked) {
      /* An ACK that ends the buffer may yet start a status or a battery
         reading. Not while a stop's ACK is due on a link with no CRC: it is
         taken as that ACK instead, without waiting for the byte after it
         (_streamReplyLength). */
      if (buf.length < i + 2) {
        return crcTrailerBytes(this._crcMode) === 0 && this._stopAckDue(acksBefore)
          ? RESYNC
          : NEED_MORE;
      }
      i++;
    }
    if (buf[i] !== OPCODES.INSTREAM_CMD_RESPONSE) return RESYNC;
    if (buf.length < i + 2) return NEED_MORE;
    let payload: number;
    if (buf[i + 1] === OPCODES.STATUS_RESPONSE) {
      const width = this._statusPayloadBytes;
      if (width === null) return RESYNC;
      payload = width;
    } else if (buf[i + 1] === OPCODES.VBATT_RESPONSE && acked) {
      payload = VBATT_PAYLOAD_BYTES;
    } else {
      return RESYNC;
    }
    const trailer = crcTrailerBytes(this._crcMode);
    const len = i - at + 2 + payload + trailer;
    if (buf.length < at + len) return NEED_MORE;
    if (trailer > 0) return verifyCrc(buf.subarray(at, at + len), this._crcMode) ? len : RESYNC;
    // At the end of a drained tail, the end of the transmission tells instead.
    if (buf.length < at + len + 1) {
      return this._streamTailQuiet && buf.length === at + len ? len : NEED_MORE;
    }
    const after = buf[at + len];
    return after === OPCODES.DATA_PACKET ||
      isAckOrNack(after) ||
      after === OPCODES.INSTREAM_CMD_RESPONSE
      ? len
      : RESYNC;
  }

  /**
   * How many bytes of bare replies run from `buf[at]`, each as
   * {@link _streamReplyLength} measures it. The run ends at a stop's ACK, which
   * ends the stream: what follows it is the control plane's
   * ({@link _endStreamAtStopAck}), and {@link _repliesReachStopAck} says so.
   *
   * The commands written before the stop are answered first, so their ACKs
   * are counted on the way to it. That is a bare ACK, and the ACK in front of
   * a reply {@link _takeStreamReply} gives to a read: a battery reading, which
   * is always GET_VBATT's, and while status reads are in flight, the first
   * status for each, ACK prefix and all. Counting only bare ACKs left a stop
   * sent behind a battery or status read unrecognised, so over a link with no
   * CRC the packet in front waited for the drain's cap, and the read timed out
   * first (DEV-1700).
   */
  private _streamRepliesLength(buf: Uint8Array, at: number): number {
    const bareAck = 1 + crcTrailerBytes(this._crcMode);
    let end = at;
    let acks = 0;
    let statusReplies = 0;
    this._repliesReachStopAck = false;
    for (;;) {
      const n = this._streamReplyLength(buf, end, acks);
      if (n === NEED_MORE) return NEED_MORE;
      if (n === RESYNC) return end - at;
      if (buf[end] === OPCODES.ACK_COMMAND_PROCESSED && n === bareAck) {
        if (this._stopAckDue(acks)) {
          this._repliesReachStopAck = true;
          return end + n - at;
        }
        acks++;
      } else if (
        buf[end] === OPCODES.ACK_COMMAND_PROCESSED &&
        buf[end + 1] === OPCODES.INSTREAM_CMD_RESPONSE
      ) {
        if (buf[end + 2] === OPCODES.VBATT_RESPONSE) acks++;
        else if (
          buf[end + 2] === OPCODES.STATUS_RESPONSE &&
          statusReplies < this._statusReadsInFlight
        ) {
          statusReplies++;
          acks++;
        }
      }
      end += n;
    }
  }

  /**
   * Hand a bare ACK or NACK found between stream packets to the command waiting
   * for it, as {@link _handleFramedChunk} does with one that arrives on its own.
   * An ACK goes first to a command waiting for it, then to one sent without
   * waiting ({@link toggleLed} while streaming), then to STOP_STREAMING while
   * {@link _stopStreamPlane} awaits it; one that none of them is counting on is
   * dropped.
   */
  private _takeStreamReply(op: number, frame?: Uint8Array): void {
    /* Frames held while a Shimmer3's anchor settles came before this reply,
       and go out before it, so a status, an event record or an ACK is never
       seen ahead of the samples it followed. The stream is placed by the
       fastest packet so far. */
    this._streamHold.release();
    const msg = frame ? withoutLeadingAck(frame) : null;
    if (frame && msg && msg.length >= 2 && msg[0] === OPCODES.INSTREAM_CMD_RESPONSE) {
      const reply = frame.subarray(0, frame.length - crcTrailerBytes(this._crcMode));
      /* A status: the answer to a status read in flight, or else a push, whose
         ACK prefix acknowledges no command. A push is reported as an idle one
         is, and never counted against a command waiting for its ACK. */
      if (msg[1] === OPCODES.STATUS_RESPONSE) {
        if (this._statusReadsInFlight > 0) this._takeStreamCommandReply(reply, 'Status');
        else this._maybeEmitDeviceStatus(reply);
        return;
      }
      // A battery reading, which is only ever GET_VBATT's answer (DEV-1700)
      if (msg[1] === OPCODES.VBATT_RESPONSE) {
        this._takeStreamCommandReply(reply, 'Battery');
        return;
      }
    }
    if (op === OPCODES.INSTREAM_CMD_RESPONSE) {
      if (frame) this._emitEventRecord(frame);
      return;
    }
    if (op === OPCODES.NACK_COMMAND_PROCESSED) {
      // _waitForAck rejects on it, and its caller gives the count back
      this._log('NACK between stream packets');
      this._emitTemp(new Uint8Array([op]));
      return;
    }
    if (this._expectingAck > 0) {
      this._log('ACK between stream packets (expected)');
      this._expectingAck--;
      this._lastAckRemainder = null;
      this._emitTemp(new Uint8Array([op]));
      return;
    }
    if (this._streamUnclaimedAcks > 0) {
      // toggleLed's, which nothing waits for while streaming
      this._streamUnclaimedAcks--;
      this._log('ACK between stream packets for a command that does not wait for it');
      return;
    }
    if (this._stopAck === 'awaited') {
      // the stream ends here; _parseBySchema stops at it and hands the rest on
      this._stopAck = 'taken';
      this._log("ACK between stream packets: the stop's");
      return;
    }
    this._log('ACK between stream packets, with no command waiting for it; dropped');
  }

  /**
   * Hand a reply found between stream packets to the read in flight, as
   * {@link _handleFramedChunk} hands over one that arrives in a notification of
   * its own: a status to {@link getStatus}, a battery reading to
   * {@link getBattery}.
   *
   * The firmware answers GET_STATUS with `[ACK][0x8A][0x71][status]` and
   * GET_VBATT with `[ACK][0x8A][0x94][adc lo][adc hi][charger]`, staging the
   * ACK at the front of the reply whatever the in-stream ACK prefix is set to
   * (`ShimBt_processCmd`, `Comms/shimmer_bt_uart.c`). A status push with the
   * prefix on is the same bytes as a status reply, so while a status read is in
   * flight the first status to land is taken as its answer, as it is over BLE.
   * Before this, the stream parser gave every status to the push path, which
   * drops one while a read is in flight because it is that read's answer, and
   * nothing handed it to the read: over a byte stream, or with a link CRC on, a
   * status read while streaming failed with "ACK timeout" although its reply
   * had arrived (DEV-1698). A battery reading was not taken at all, and the
   * read failed the same way (DEV-1700).
   *
   * An ACK in front, while a command waits for one, is the read's ACK, and the
   * reply behind it goes over as that ACK's remainder, synchronously, as
   * {@link _waitForAck} expects. Otherwise the read has had its ACK already, so
   * the reply goes to its {@link _waitForInstreamResponse}. The ACK it had was
   * then one owed to a command that does not wait for it ({@link toggleLed}
   * while streaming), counted as the read's because the count is not a queue,
   * so this ACK settles that command's. Left owing, it would make a stop's ACK
   * look like that command's, and the stop would wait for its cap instead of
   * ending at its ACK.
   *
   * The status hand-over has run on a Shimmer3R (LogAndStream v1.01.030,
   * 51.2 Hz) over classic Bluetooth and BLE, with no CRC, a 1-byte and a
   * 2-byte CRC, three reads in each: every read answered, in 7 to 127 ms, with
   * no packet lost (DEV-1698).
   *
   * The battery hand-over has run on the same unit, in the same modes, three
   * reads in each: all 18 answered, in 8 to 120 ms. So has a stop sent as soon
   * as a battery read's command had gone, in each mode, over both links: every
   * read answered and every stop ended at its ACK, in 9 to 94 ms (DEV-1700).
   *
   * Settling an ACK owed to {@link toggleLed} has run on a Shimmer3R
   * (LogAndStream v1.01.032) with no CRC, five times over classic Bluetooth and
   * five over BLE: an LED toggle, a battery read and a second toggle while
   * streaming, then a stop. Every read answered, every stop ended at its ACK,
   * and no ACK was left owed (DEV-1700, 21 Dec 2026).
   *
   * HARDWARE-VERIFY: settling an ACK owed to {@link toggleLed} with a 1- or
   * 2-byte CRC has run against a scripted device only.
   *
   * @param reply the whole message, CRC stripped, ACK prefix or not
   * @param what for the log
   */
  private _takeStreamCommandReply(reply: Uint8Array, what: string): void {
    let rsp = reply;
    if (reply[0] === OPCODES.ACK_COMMAND_PROCESSED) {
      if (this._expectingAck > 0) {
        this._log(`${what} reply between stream packets (expected)`);
        this._expectingAck--;
        rsp = reply.slice(1);
        this._lastAckRemainder = rsp;
        this._emitTemp(new Uint8Array([OPCODES.ACK_COMMAND_PROCESSED]));
        // Taken with the ACK, as a reply coalesced behind one always is
        if (this._lastAckRemainder === null) return;
        this._lastAckRemainder = null;
      } else if (this._streamUnclaimedAcks > 0) {
        this._streamUnclaimedAcks--;
        this._log(`${what} reply between stream packets, after its read had taken an earlier ACK`);
      }
    }
    this._emitTemp(withoutLeadingAck(rsp));
  }

  private _parseBySchema(): void {
    const sch = this.schema!;
    const preamble = sch.dataPreambleByte;
    const frameBytes = sch.frameBytes >>> 0;
    const tsBytes = sch.timestampFmt === 'u16' ? 2 : 3;
    const TS_MOD = tsBytes === 3 ? 16777216 : 65536;
    const expectedTicks = this._expectedFrameTicks();
    /* The firmware appends the CRC to the packet it just built, so the frame ON
     * THE WIRE is this much wider than the schema's payload. Everything that
     * steps between frames - the resync stride, the second preamble, the second
     * timestamp - has to use the wire width, while decoding uses the payload
     * width. Conflating the two moves every boundary as soon as a CRC is on. */
    const crcBytes = crcTrailerBytes(this._crcMode);
    const wireBytes = frameBytes + crcBytes;

    let buf = this._rxBuf;
    let frames = 0;
    let drops = 0;
    let anomalies = 0;

    for (;;) {
      /* A bare ACK or NACK at a packet boundary. The firmware queues replies
       * into the same transmit ring as the packets (protocol doc §6.3), so the
       * reply to a command sent mid-stream lands between two of them. Taken
       * here only where a boundary is known, after a packet or another reply,
       * and never from bytes the parser has yet to place, which could be
       * anything. A packet with replies behind it, below, leaves them here.
       * The start of a stream that nothing has been parsed from is a boundary
       * too, for a stop's ACK that comes before any packet. */
      const atBoundary =
        this._streamAligned || (this._streamPristine && frames === 0 && drops === 0);
      if (
        this._streaming &&
        (this._streamAligned || (atBoundary && this._stopAckDue())) &&
        (isAckOrNack(buf[0]) || buf[0] === OPCODES.INSTREAM_CMD_RESPONSE)
      ) {
        const n = this._streamReplyLength(buf, 0);
        if (n === NEED_MORE) break;
        if (n !== RESYNC) {
          this._takeStreamReply(buf[0], buf.subarray(0, n));
          buf = buf.subarray(n);
          // the stop's ACK ends the stream; what follows it is not stream data
          if (this._stopAck === 'taken') break;
          continue;
        }
      }

      /* Where the next packet starts: straight after this one, or past the
       * replies queued at this boundary. Replies used to fail the second
       * preamble test, and took this packet with them.
       *
       * A reply whose own CRC checks out, behind a packet at a known boundary,
       * says by itself where that packet ends, so the packet is taken without
       * waiting for the next one: at the slowest rates that wait is a second,
       * most of the reply's ACK timeout. With no CRC to check, or while
       * acquiring, the next packet has to be found past the replies and its
       * timestamp has to pass the test below. */
      let next = wireBytes;
      let vouched = false;
      this._repliesReachStopAck = false;
      if (
        this._streaming &&
        buf[0] === preamble &&
        buf.length > wireBytes &&
        buf[wireBytes] !== preamble
      ) {
        /* An event frame's own CRC vouches for it on any link, as a reply's
           does on a CRC'd one. A status or battery reading has no CRC of its
           own, so it vouches only on a CRC'd link
           (_streamInstreamReplyLength). A battery reading always has its ACK
           in front, so it never starts 0x8A here. */
        const eventFrame =
          buf[wireBytes] === OPCODES.INSTREAM_CMD_RESPONSE &&
          buf[wireBytes + 1] !== OPCODES.STATUS_RESPONSE;
        const vouchable = (crcBytes > 0 || eventFrame) && this._streamAligned;
        const replies = vouchable
          ? this._streamReplyLength(buf, wireBytes)
          : this._streamRepliesLength(buf, wireBytes);
        if (replies === NEED_MORE) break;
        vouched = vouchable && replies !== RESYNC;
        if (!vouched) next += replies;
      }
      /* The last parse of a drained tail (_streamTailQuiet): a packet at a
         known boundary with nothing behind it, or only replies running exactly
         to the end, ends the transmission. There is no next packet to test its
         timestamp against, and none is coming. Nor behind a stop's ACK, which
         ends the transmission as surely (DEV-1693): a packet at a known
         boundary with replies behind it that run to that ACK is taken at once,
         whatever follows the ACK, which is the control plane's. */
      if (
        !vouched &&
        buf[0] === preamble &&
        ((this._streamTailQuiet && this._streamAligned && next === buf.length) ||
          (atBoundary && this._repliesReachStopAck))
      ) {
        vouched = true;
      }
      if (!vouched && buf.length < Math.max(wireBytes * 2, next + 1 + tsBytes)) break;

      if (buf[0] === preamble && (vouched || buf[next] === preamble)) {
        if (!vouched) {
          let ts1: number, ts2: number;
          try {
            ts1 = tsBytes === 2 ? u16le(buf, 1) : u24le(buf, 1);
            ts2 = tsBytes === 2 ? u16le(buf, next + 1) : u24le(buf, next + 1);
          } catch {
            buf = buf.subarray(1);
            drops++;
            continue;
          }

          const dt = (((ts2 - ts1) % TS_MOD) + TS_MOD) % TS_MOD;
          if (dt === 0) {
            buf = buf.subarray(1);
            drops++;
            this._streamAligned = false;
            continue;
          }

          /* Two preambles a frame apart are not proof of alignment on a
           * periodic layout - see STREAM_ALIGN_MAX_SKIP. Until the device clock
           * agrees, keep sliding. Only the acquisition is gated: once aligned, a
           * real gap in the link must not be mistaken for a bad lock. The
           * exception is replies in between, which are tested even once
           * aligned: with no CRC on them, this timestamp is the only evidence
           * that they are replies and not a slip in the stream. */
          /* Two tiers. While the expected interval is still credible a
           * candidate must match it; once every candidate has been rejected
           * that many times it is the expectation that is wrong, so the test
           * drops to the rate-free band rather than off altogether. Dropping it
           * off altogether is what used to let a wrong byte offset lock - its
           * "timestamp" stepping by millions of ticks - and then look for all
           * the world like a working stream. */
          const strictTier = this._streamAlignRejects < STREAM_ALIGN_MAX_REJECTS;
          if (
            (!this._streamAligned || next > wireBytes) &&
            !(strictTier
              ? this._plausibleFrameDelta(dt, expectedTicks)
              : this._frameDeltaInPlausibleBand(dt))
          ) {
            buf = buf.subarray(1);
            drops++;
            this._streamAligned = false;
            if (strictTier) {
              this._streamAlignRejects++;
              if (this._streamAlignRejects === STREAM_ALIGN_MAX_REJECTS) {
                /* Said once, at full volume: the reported rate does not
                 * describe what is arriving, and that is the thing to fix. */
                this._emitStatus(
                  `Frame timing does not match the reported ${expectedTicks}-tick ` +
                    `interval; accepting any interval a valid configuration could produce.`,
                );
              }
            }
            if (this.debug && drops % 64 === 1) {
              this._log(
                strictTier
                  ? `align: rejecting candidate, Δt=${dt} ticks is not ~1-${STREAM_ALIGN_MAX_SKIP}× ` +
                      `the ${expectedTicks}-tick frame interval`
                  : `align: rejecting candidate, Δt=${dt} ticks is outside any valid frame interval`,
              );
            }
            continue;
          }
        }

        const frame = buf.subarray(0, frameBytes);
        /* Checked before decoding so a corrupt frame is reported as corrupt
         * rather than as whatever its bytes happen to decode to. It is still
         * emitted, with crcOk false: dropping it silently would hide the very
         * corruption the CRC was turned on to find. */
        const crcOk = crcBytes > 0 ? verifyCrc(buf.subarray(0, wireBytes), this._crcMode) : null;
        if (crcOk === false) this._crcFailures++;
        try {
          let cursor = 1;
          const oc = new ObjectCluster(this._deviceId());
          oc.crcOk = crcOk;

          const ts = tsBytes === 2 ? u16le(frame, cursor) : u24le(frame, cursor);
          cursor += tsBytes;
          oc.add('TIMESTAMP', ts, CHANNEL_UNITS.TICKS, 'raw');
          /* The raw counter wraps every 512 s; the timeline unwraps it and, when
             anchored, places it on a wall clock. Both go on the frame as
             calibrated fields so a plot and a CSV can use them like any other. */
          /* Decoded now, but it arrived with the read that carried its last
             byte, up to a sample period ago: on a link with no CRC a packet is
             decoded only once the next one's preamble is in. A Shimmer3's
             estimated anchor judges delay by the arrival (DEV-1646). */
          const now = Date.now();
          const arrival = this._rxArrivals.at(buf.length, wireBytes - 1) ?? now;
          const stamped = this._timeline.stamp(ts, now, arrival);
          oc.timestampValid = !stamped.invalid;
          oc.add('TIMESTAMP', stamped.deviceMs, CHANNEL_UNITS.MILLISECONDS, 'cal');
          if (stamped.unixMs !== null) {
            oc.add(UNIX_TIMESTAMP_NAME, stamped.unixMs, CHANNEL_UNITS.MILLISECONDS, 'cal');
          }

          for (const f of sch.fields) {
            if (cursor + f.sizeBytes > frame.length) {
              throw new Error(`short frame: need ${f.sizeBytes} @${cursor}, have ${frame.length}`);
            }
            let v: number;
            switch (f.fmt) {
              case 'i16':
                v = f.endian === 'be' ? sign16(u16be(frame, cursor)) : sign16(u16le(frame, cursor));
                break;
              case 'u16':
                v = f.endian === 'be' ? u16be(frame, cursor) : u16le(frame, cursor);
                break;
              case 'i24':
                v = f.endian === 'be' ? sign24(u24be(frame, cursor)) : sign24(u24le(frame, cursor));
                break;
              case 'u24':
                v = f.endian === 'be' ? u24be(frame, cursor) : u24le(frame, cursor);
                break;
              case 'i12*': {
                const msb = frame[cursor] & 0xff;
                const lsb = frame[cursor + 1] & 0xff;
                const raw12 = (msb << 4) | (lsb >> 4);
                v = raw12 & 0x800 ? raw12 - 0x1000 : raw12;
                break;
              }
              case 'u8':
                v = frame[cursor];
                break;
              default:
                v = u16le(frame, cursor);
            }
            cursor += f.sizeBytes;
            oc.add(f.name, v, CHANNEL_UNITS.NO_UNITS, 'raw');
          }

          if (this._lastTs) {
            const dLast = (((ts - this._lastTs) % TS_MOD) + TS_MOD) % TS_MOD;
            if (dLast === 0) {
              anomalies++;
              this._log(`⚠️ Timestamp anomaly#${anomalies}: ts=${ts}, last=${this._lastTs}, Δ=0`);
            }
          }
          this._lastTs = ts;
          this._streamAligned = true;
          this._streamAlignRejects = 0;
          this._calibrateData(oc);
          // Held, while a Shimmer3's estimated anchor settles; otherwise given out now.
          this._streamHold.offer(oc, stamped);
          frames++;
          buf = buf.subarray(wireBytes);
        } catch (e: unknown) {
          this._log('⚠️ frame decode error → sliding 1 byte', (e as Error).message);
          buf = buf.subarray(1);
          drops++;
          this._streamAligned = false;
        }
        continue;
      }
      buf = buf.subarray(1);
      drops++;
      this._streamAligned = false;
      if (this.debug && drops % 64 === 1) {
        this._log(`resync: dropped ${drops} byte(s) so far; bufLen=${buf.length}`);
      }
    }

    this._rxBuf = buf;
    this._streamPristine = this._streamPristine && frames === 0 && drops === 0;

    if (drops && drops % 512 === 0) this._lastTs = 0;
    if (this.debug && (frames || drops)) {
      this._log(`parse: frames=${frames}, drops=${drops}, leftover=${this._rxBuf.length}`);
    }
    if (this._stopAck === 'taken') this._endStreamAtStopAck();
  }

  // ---------------------------------------------------------------------------
  // Low-level transport helpers
  // ---------------------------------------------------------------------------

  /** Resolve once no stop is ending the stream plane ({@link _stopStreamPlane}). */
  private async _afterStopDrain(): Promise<void> {
    while (this._streamTailDrain) await this._streamTailDrain;
  }

  /**
   * @param isStop the stop that holds the other commands back while it ends the
   *   stream plane ({@link _stopStreamPlane}), which must not wait for itself
   */
  private async _write(u8: Uint8Array, isStop = false): Promise<void> {
    /* A stop is ending the stream plane: what this command gets back would
       land among the last packets, where only bare ACKs and status pushes are
       taken. */
    if (!isStop) await this._afterStopDrain();
    if (!this._transport) throw new Error('Not connected (RX missing)');
    /*
     * Nothing may be written while a factory test holds the link. The firmware's
     * main loop is blocked for the whole suite (`shimmer_taskList.c:164`), so a
     * command sent now is not merely unanswered — it sits in the RX buffer and is
     * acted on minutes later, and its ACK lands in the middle of somebody's
     * report. Refusing here is what makes the report trustworthy.
     *
     * {@link runFactoryTest} writes its own command through the transport
     * directly, so this guard cannot lock out the very command that arms it.
     */
    if (this._factoryTest) {
      throw new FactoryTestError(
        'busy',
        'A factory test is running, or its report is still draining — ' +
          'await whenFactoryTestIdle() before sending another command.',
      );
    }
    this._log('Write', u8);
    if (this._keepAliveLink !== null) this._lastLinkActivityAt = Date.now();
    await this._transport.write(u8);
  }

  /**
   * {@link _write} on the link `link`, failing at once if that link is reset
   * before the write settles. A transport can hold a write as its link goes
   * down, and one that settled only when the old transport let go resumed its
   * caller's cleanup against whatever link had replaced it by then: a held
   * START_STREAMING ended the next link's stream.
   */
  private _writeOnLink(u8: Uint8Array, link: number, isStop = false): Promise<void> {
    const gone = (): Error => new Error('The link was reset while the command was being sent');
    if (link !== this._linkGeneration) return Promise.reject(gone());
    return new Promise<void>((resolve, reject) => {
      const onReset = (): void => reject(gone());
      this._linkWaiters.add(onReset);
      this._write(u8, isStop).then(
        () => {
          this._linkWaiters.delete(onReset);
          resolve();
        },
        (e: unknown) => {
          this._linkWaiters.delete(onReset);
          reject(e);
        },
      );
    });
  }

  /**
   * @param ackTimeoutMs how long to wait for the ACK; on a byte-stream link,
   *   never less than {@link BYTE_STREAM_LINK}.MIN_ACK_WAIT_MS, since the
   *   first command after a quiet spell is answered late there.
   * @param link the link the command belongs to: by default the current one,
   *   or, for one step of a multi-step operation, the link the operation began
   *   on - which fails the step at once if that link has since been reset.
   * @param keepAlive true only for the keep-alive's own command, which must not
   *   wait for itself.
   */
  private async _writeExpectingAck(
    u8: Uint8Array,
    ackTimeoutMs = 1000,
    link = this._linkGeneration,
    keepAlive = false,
  ): Promise<Uint8Array | null> {
    /* Before it is counted: the stop's own ACK, among the last packets, would
       otherwise be spent on this command. */
    await this._afterStopDrain();
    /* Nor alongside the keep-alive, whose ACK any waiter would take: the count
       is a count, not a queue. Checked after the drain, and nothing is awaited
       between here and the count, so none can start in between: a keep-alive
       starts only from its timer. */
    if (!keepAlive && this._keepAliveRun) await this._keepAliveIdle();
    /* A step of an operation whose link has already been replaced: refused
       before it is counted, since the count is now the next link's and the
       catch below leaves it alone across a reset. */
    if (link !== this._linkGeneration) {
      throw new Error('The link was reset while the command was being sent');
    }
    const ackWaitMs = this._unframed
      ? Math.max(ackTimeoutMs, BYTE_STREAM_LINK.MIN_ACK_WAIT_MS)
      : ackTimeoutMs;
    this._expectingAck++;
    try {
      /* The write is asynchronous, and the link can be reset while it is
       * pending: the command then went to a link that is gone, and no ACK for
       * it is coming on the next one. */
      await this._writeOnLink(u8, link);
      return await this._waitForAck(ackWaitMs, link);
    } catch (e) {
      // Not across a link reset, which has already zeroed the count: what is
      // counted now belongs to the next link's commands
      if (this._linkGeneration === link) this._expectingAck = Math.max(0, this._expectingAck - 1);
      throw e;
    }
  }

  /**
   * @param link the link generation the command was written on, from the
   *   caller: read here instead, after an awaited write, it could already be
   *   the next link's.
   */
  private _waitForAck(timeoutMs = 1000, link = this._linkGeneration): Promise<Uint8Array | null> {
    const settled = new Promise<Uint8Array | null>((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error('ACK timeout'));
      }, timeoutMs);

      const handler = (chunk: Uint8Array): void => {
        if (!chunk || chunk.length === 0) return;
        // A NACK is the firmware's answer, so stop waiting for one that is not
        // coming. Several commands are refused outright while the device is
        // sensing (`ShimBt_isCmdBlockedWhileSensing`), and "NACK received" says
        // that; "ACK timeout" a second and a half later reads as a dead link.
        // Only reachable while a command is in flight — this handler is
        // registered for exactly that window — so a stray 0xFE cannot fabricate
        // one. Stream bytes reach the control fan-out only as a bare NACK the
        // stream parser found at a packet boundary (`_streamReplyLength`).
        if (chunk[0] === OPCODES.NACK_COMMAND_PROCESSED) {
          clearTimeout(t);
          off();
          reject(new Error('NACK received'));
          return;
        }
        if (chunk.length === 1 && chunk[0] === OPCODES.ACK_COMMAND_PROCESSED) {
          clearTimeout(t);
          off();
          const rem = this._lastAckRemainder;
          this._lastAckRemainder = null;
          resolve(rem ?? null);
          return;
        }
        if (chunk[0] === OPCODES.ACK_COMMAND_PROCESSED && chunk.length > 1) {
          clearTimeout(t);
          off();
          resolve(chunk.slice(1));
        }
      };
      /* Bound to its link. A waiter left over from a link since reset used to
       * take the next link's ACK - and with it the response coalesced behind,
       * which the remainder hand-off above gives to whichever waiter runs
       * first - and starve that link's own waiter: a readFwVersion straight
       * after a reconnect timed out. */
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError('the ACK'));
      });
    });
    return this._settledOnLink(settled, link, 'the ACK');
  }

  /** @param link as for {@link Shimmer3RClient._waitForAck}: read before the command's write. */
  private _waitForResponse(
    expectedOpcode: number,
    timeoutMs = 1500,
    link = this._linkGeneration,
  ): Promise<Uint8Array> {
    // On a link already gone, before the next link's remainder can be taken
    if (link !== this._linkGeneration) {
      return Promise.reject(this._linkResetError('the response'));
    }
    if (this._lastAckRemainder && this._lastAckRemainder[0] === expectedOpcode) {
      const rem = this._lastAckRemainder;
      this._lastAckRemainder = null;
      return this._settledOnLink(Promise.resolve(rem), link, 'the response');
    }
    const settled = new Promise<Uint8Array>((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error('Response timeout'));
      }, timeoutMs);

      const handler = (chunk: Uint8Array): void => {
        if (!chunk || chunk.length === 0) return;
        // The expected opcode first, so a reply is never mistaken for framing;
        // then the same message with a stray ACK stepped over. Resolving with
        // the stripped buffer is what lets every caller keep reading its reply
        // from offset 0.
        const msg = chunk[0] === expectedOpcode ? chunk : withoutLeadingAck(chunk);
        if (msg[0] === expectedOpcode) {
          clearTimeout(t);
          off();
          resolve(msg);
        }
      };
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError('the response'));
      });
    });
    return this._settledOnLink(settled, link, 'the response');
  }

  /**
   * Await an instream response — one of the messages the firmware answers
   * behind the shared `[0x8A]` prefix, where the byte after it selects the
   * message rather than the leading opcode.
   *
   * @param subOpcode   The byte after 0x8A (STATUS_RESPONSE, VBATT_RESPONSE …).
   * @param payloadLen  Minimum payload the message must carry to count, so a
   *   truncated one is waited past rather than parsed. A *minimum*, not an
   *   exact length: a Shimmer3 sends one status byte where a Shimmer3R sends
   *   two, and a caller that has not yet asked which it is talking to must not
   *   time out on the shorter answer.
   * @param link as for {@link Shimmer3RClient._waitForAck}: read before the command's write.
   */
  private _waitForInstreamResponse(
    subOpcode: number,
    payloadLen: number,
    timeoutMs = 1500,
    link = this._linkGeneration,
  ): Promise<Uint8Array> {
    const matches = (c: Uint8Array): boolean =>
      c.length >= 2 + payloadLen && c[0] === OPCODES.INSTREAM_CMD_RESPONSE && c[1] === subOpcode;
    /** The instream message a chunk carries, past any stray ACK in front. */
    const message = (c: Uint8Array): Uint8Array =>
      c[0] === OPCODES.INSTREAM_CMD_RESPONSE ? c : withoutLeadingAck(c);

    // On a link already gone, before the next link's remainder can be taken
    if (link !== this._linkGeneration) {
      return Promise.reject(this._linkResetError(`instream response 0x${hex2(subOpcode)}`));
    }

    // BLE packs [0xFF][0x8A][0x71]… into a single notification, so the reply may
    // already be sitting in the ACK's remainder — the same synchronous hand-over
    // `_waitForResponse` performs for a plain opcode. Without this the message
    // has been and gone by the time the waiter registers.
    const rem = this._lastAckRemainder;
    if (rem && matches(rem)) {
      this._lastAckRemainder = null;
      return this._settledOnLink(
        Promise.resolve(rem),
        link,
        `instream response 0x${hex2(subOpcode)}`,
      );
    }

    const settled = new Promise<Uint8Array>((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error(`Instream response 0x${hex2(subOpcode)} timeout`));
      }, timeoutMs);

      const handler = (chunk: Uint8Array): void => {
        if (!chunk) return;
        const msg = message(chunk);
        if (!matches(msg)) return;
        clearTimeout(t);
        off();
        resolve(msg);
      };
      const off = this._onLinkTemp(link, handler, () => {
        clearTimeout(t);
        reject(this._linkResetError(`instream response 0x${hex2(subOpcode)}`));
      });
    });
    return this._settledOnLink(settled, link, `instream response 0x${hex2(subOpcode)}`);
  }

  /**
   * What a waiter fails with when its link is reset under it: a command
   * stranded by a drop must not acknowledge, or answer, the next link's
   * commands. See {@link _onLinkTemp}.
   */
  private _linkResetError(what: string): Error {
    return new Error(`The link was reset while waiting for ${what}`);
  }

  /**
   * `p`, but failed instead if the link `link` has been reset by the time its
   * result would reach the caller. A waiter settles, and leaves
   * {@link _linkWaiters}, inside the notification that completes it; when the
   * transport then reports the link down in that same turn, before any
   * continuation has run, the reset cannot see it. Its result would then reach
   * its caller after the next link had begun - a coalesced firmware-version
   * reply refilled the version cache that connect() had just cleared.
   */
  private async _settledOnLink<T>(p: Promise<T>, link: number, what: string): Promise<T> {
    const value = await p;
    if (this._linkGeneration !== link) throw this._linkResetError(what);
    return value;
  }

  /**
   * Register `handler` on the temp plane for the link `link`. When that link
   * is reset, {@link _resetLinkProtocolState} removes the handler and calls
   * `fail`, which must clear the waiter's timer and reject it. A waiter whose
   * link has already gone fails at once.
   *
   * @returns the waiter's own unregister, for its other settle paths.
   */
  private _onLinkTemp(
    link: number,
    handler: (chunk: Uint8Array) => void,
    fail: () => void,
  ): () => void {
    if (link !== this._linkGeneration) {
      fail();
      return () => undefined;
    }
    const onReset = (): void => {
      this._offTemp(handler);
      fail();
    };
    this._onTemp(handler);
    this._linkWaiters.add(onReset);
    return () => {
      this._offTemp(handler);
      this._linkWaiters.delete(onReset);
    };
  }

  private _onTemp(fn: (chunk: Uint8Array) => void): void {
    this._temps.add(fn);
  }
  private _offTemp(fn: (chunk: Uint8Array) => void): void {
    this._temps.delete(fn);
  }
  private _emitTemp(buf: Uint8Array): void {
    this._temps.emit(buf);
  }

  // ---------------------------------------------------------------------------
  // Firmware version (feature gating)
  // ---------------------------------------------------------------------------

  private _fwVersionCache: { fwId: number; major: number; minor: number; patch: number } | null =
    null;
  private _deviceVersionCache: Shimmer3DeviceVersion | null = null;

  /**
   * Read (and cache) the hardware version via GET_DEVICE_VERSION_COMMAND
   * (0x3F → `[0x25][hw]`). 3 = Shimmer3, 10 = Shimmer3R.
   *
   * Worth asking even though this client is named for the Shimmer3R: the two
   * platforms share this firmware and this command set, so a Shimmer3 reached
   * over Classic Bluetooth answers here too — and answers some commands with
   * fewer bytes than a Shimmer3R does (see {@link getStatus}). Cached, so the
   * gating call sites can ask freely.
   */
  async readDeviceVersion(): Promise<Shimmer3DeviceVersion> {
    if (this._deviceVersionCache) return this._deviceVersionCache;
    // The keep-alive may be reading it right now (see _keepLinkAwake)
    if (this._keepAliveRun) await this._keepAliveIdle();
    if (this._deviceVersionCache) return this._deviceVersionCache;
    return this._askDeviceVersion(this._linkGeneration, false);
  }

  /**
   * The round trip behind {@link readDeviceVersion}, without its cache check,
   * on `link`. `keepAlive` as for {@link _writeExpectingAck}.
   */
  private async _askDeviceVersion(
    link: number,
    keepAlive: boolean,
  ): Promise<Shimmer3DeviceVersion> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const cmd = new Uint8Array([OPCODES.GET_DEVICE_VERSION_COMMAND]);
    const ackRemainder = await this._writeExpectingAck(cmd, 1500, link, keepAlive);
    const rsp =
      ackRemainder && ackRemainder[0] === OPCODES.DEVICE_VERSION_RESPONSE
        ? ackRemainder
        : await this._waitForResponse(OPCODES.DEVICE_VERSION_RESPONSE, 1500, link);
    if (rsp.length < 2) throw new Error('short DEVICE_VERSION_RESPONSE');
    this._deviceVersionCache = parseShimmer3DeviceVersionResponse(rsp);
    this._settleStatusWidth();
    // A Shimmer3's answer moves the IMU family, and a dump adopted before it.
    this._reselectDeviceCalibrations();
    return this._deviceVersionCache;
  }

  /**
   * Set {@link _statusPayloadBytes} from whichever versions have been read, as
   * each read lands. A Shimmer3's hardware version settles it alone. A
   * Shimmer3R's needs the firmware version as well, because LogAndStream sent
   * one status byte there until v1.00.024 ({@link statusPayloadBytesFor}).
   *
   * Getting it wrong in either direction costs more than the status: a framer
   * waiting for a second byte that is never coming swallows the ACK that
   * follows the status instead, and one that expects a single byte leaves the
   * second to be framed as a message of its own.
   */
  private _settleStatusWidth(): void {
    this._statusPayloadBytes = statusPayloadBytesFor(
      this._deviceVersionCache?.hardwareVersion,
      this._fwVersionCache,
    );
  }

  /**
   * Read what the status width still depends on, when it is not known yet: the
   * hardware version, and on a Shimmer3R the firmware version too. Both are
   * cached once read, so this costs a round trip each once per link, and
   * nothing once the width is known.
   *
   * Not while streaming. Both replies would have to get past the stream parser.
   * Over BLE with no CRC a status read there does without the width, since its
   * reply shares a notification with the ACK. Elsewhere the stream parser
   * needs it to find where the reply ends, and {@link getStatus} refuses
   * without it.
   *
   * A read that fails leaves the width unknown, and its error is returned for
   * {@link getStatus} to decide what that costs. The next status read tries
   * again ({@link _statusWidthReads}): a timeout, or a refusal while a factory
   * test holds the link, remembered for the rest of the link would leave every
   * later status read without the width. Real firmware answers both reads. A
   * link reset is the exception: the read that failed with it was the old
   * link's, so it is thrown, failing the caller too.
   *
   * @returns why the width could not be learnt, or `null` when it is known or
   *   was not asked for.
   */
  private async _learnStatusWidth(): Promise<Error | null> {
    if (this._statusPayloadBytes !== null || this._streaming) return null;
    if (!this._statusWidthReads) {
      const reads = this._readStatusWidth().finally(() => {
        if (this._statusWidthReads === reads) this._statusWidthReads = null;
      });
      this._statusWidthReads = reads;
    }
    return this._statusWidthReads;
  }

  /** The reads behind {@link _learnStatusWidth}. */
  private async _readStatusWidth(): Promise<Error | null> {
    const link = this._linkGeneration;
    try {
      await this.readDeviceVersion();
      if (this._statusPayloadBytes === null) await this.readFwVersion();
      return null;
    } catch (e) {
      if (this._linkGeneration !== link) throw e;
      this._log('Status width not learnt:', (e as Error).message);
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  // ---------------------------------------------------------------------------
  // Keeping a byte-stream link awake (see idleKeepAliveMs)
  // ---------------------------------------------------------------------------

  /** Resolves once no keep-alive command is in flight. */
  private async _keepAliveIdle(): Promise<void> {
    while (this._keepAliveRun) await this._keepAliveRun;
  }

  private _cancelKeepAliveTimer(): void {
    if (this._keepAliveTimer !== null) {
      clearTimeout(this._keepAliveTimer);
      this._keepAliveTimer = null;
    }
  }

  /**
   * Schedule the keep-alive's next look at the link: for when the link will
   * have been quiet for {@link idleKeepAliveMs}, or after `delayMs`. Nothing
   * is scheduled while the keep-alive is off or no byte-stream link is open,
   * nor while its command is in flight, which schedules the next look itself
   * when it ends.
   */
  private _scheduleKeepAlive(delayMs?: number): void {
    this._cancelKeepAliveTimer();
    const idleMs = this._idleKeepAliveMs;
    const link = this._keepAliveLink;
    if (idleMs <= 0 || link === null || link !== this._linkGeneration || this._keepAliveRun) {
      return;
    }
    const wait = delayMs ?? Math.max(0, this._lastLinkActivityAt + idleMs - Date.now());
    const timer = setTimeout(this._keepAliveTick, wait);
    // Never what keeps a Node or Electron process alive
    (timer as { unref?: () => void }).unref?.();
    this._keepAliveTimer = timer;
  }

  private _keepAliveTick = (): void => {
    this._keepAliveTimer = null;
    const idleMs = this._idleKeepAliveMs;
    const link = this._keepAliveLink;
    if (idleMs <= 0 || link === null || link !== this._linkGeneration) return;
    // Traffic since the timer was set: look again once that has gone quiet
    if (Date.now() - this._lastLinkActivityAt < idleMs) {
      this._scheduleKeepAlive();
      return;
    }
    if (!this._linkFreeForKeepAlive()) {
      this._scheduleKeepAlive(BYTE_STREAM_LINK.KEEP_ALIVE_RETRY_MS);
      return;
    }
    const run: Promise<void> = this._keepLinkAwake(link)
      .catch((e: unknown) => {
        /* Nobody to tell. A link that has gone is reported by the transport,
           and one that is only slow is the next command's to find out. */
        this._log('Keep-alive unanswered:', e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (this._keepAliveRun === run) this._keepAliveRun = null;
        if (this._linkGeneration === link) this._scheduleKeepAlive();
      });
    this._keepAliveRun = run;
  };

  /**
   * Whether nothing else holds the link, or is about to take it, and the
   * sensor is not doing anything the keep-alive should stay out of.
   *
   * `_expectingAck` covers a command whose ACK has not landed and `_temps` one
   * still waiting for its reply, or an SD transfer, whose handler stays
   * attached throughout. The rest are the operations that own the link, and
   * an SD log: the sensor's own work, left alone. Staying quiet costs only a
   * late answer to the first command after it, which the byte-stream ACK
   * wait covers.
   */
  private _linkFreeForKeepAlive(): boolean {
    return (
      this._transport !== null &&
      this._keepAliveRun === null &&
      this._expectingAck === 0 &&
      this._temps.size === 0 &&
      this._lastAckRemainder === null &&
      this._statusReadsInFlight === 0 &&
      this._statusWidthReads === null &&
      !this._streaming &&
      this._streamStarting === 0 &&
      this._streamTailDrain === null &&
      !this._dataRateTestActive &&
      this._factoryTest === null &&
      this._sdUsers === 0 &&
      this._sdExpect === null &&
      !this._btModuleUpdateRunning &&
      this._btModuleReconnect === null &&
      !this._deviceLogging
    );
  }

  /**
   * One keep-alive round trip on `link`, with nothing written to
   * {@link onStatus}.
   *
   * GET_STATUS, the read the Java driver's status timer and shimmer-host-core
   * make, once this link knows how long a status reply is. Until then, the
   * version reads that tell it, one per round trip, cached as
   * {@link readDeviceVersion} and {@link readFwVersion} cache them. On
   * firmware without GET_STATUS, the firmware version again: any round trip
   * keeps the link awake.
   *
   * The status read is claimed, as {@link getStatus} claims its own, so its
   * answer is not reported as a push. But a push that lands while it is in
   * flight is taken as its answer, as it would be by {@link getStatus}, and the
   * keep-alive runs every few seconds for as long as the link is idle. So a
   * status that differs from the last one this link reported is passed to
   * {@link onDeviceStatus}: that is news, whichever message carried it. One
   * that does not is not news, and a host that logs every push stays quiet.
   */
  private async _keepLinkAwake(link: number): Promise<void> {
    const hw = this._deviceVersionCache;
    if (!hw) {
      await this._askDeviceVersion(link, true);
      return;
    }
    const fw = this._fwVersionCache;
    if (!fw) {
      await this._askFwVersion(link, true);
      return;
    }
    const width = this._statusPayloadBytes;
    const answersStatus = shimmer3SupportsStatusRequest(
      { firmwareIdentifier: fw.fwId, major: fw.major, minor: fw.minor, internal: fw.patch },
      hw.hardwareVersion,
    );
    if (width === null || !answersStatus) {
      await this._askFwVersion(link, true);
      return;
    }
    let status: Shimmer3DeviceStatus;
    this._statusReadsInFlight++;
    try {
      const ackRemainder = await this._writeExpectingAck(
        new Uint8Array([OPCODES.GET_STATUS_COMMAND]),
        BYTE_STREAM_LINK.MIN_ACK_WAIT_MS,
        link,
        true,
      );
      const rsp =
        ackRemainder &&
        ackRemainder.length >= 2 + width &&
        ackRemainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
        ackRemainder[1] === OPCODES.STATUS_RESPONSE
          ? ackRemainder
          : await this._waitForInstreamResponse(OPCODES.STATUS_RESPONSE, width, 1500, link);
      status = parseShimmer3StatusBytes(rsp.subarray(2, 2 + width));
    } finally {
      // Not across a link reset, which has already zeroed the count
      if (this._linkGeneration === link) this._statusReadsInFlight--;
    }
    if (this._linkGeneration !== link) return;
    if (this._rememberStatus(status) && this.onDeviceStatus) {
      try {
        this.onDeviceStatus(status);
      } catch (e) {
        this._log('onDeviceStatus handler error', e);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Device status and battery
  // ---------------------------------------------------------------------------

  /**
   * Ask what the sensor is doing: docked, sensing, logging, streaming, SD card
   * present, RTC set (GET_STATUS_COMMAND 0x72 → `[0x8A][0x71][status0]…`).
   *
   * This is the only way to learn several of those. An inquiry reports the
   * *configuration*; only the status bytes say whether a recording is actually
   * running, whether the clock has been set since the sensor last lost power,
   * or whether the firmware failed to open its SD file.
   *
   * How many status bytes come back depends on the device and its firmware:
   * one from a Shimmer3, and from a Shimmer3R before LogAndStream v1.00.024;
   * two from a Shimmer3R from v1.00.024 ({@link statusPayloadBytesFor}). Over a
   * byte stream, or with a link CRC on, the framer has to know which before it
   * can split the reply, and getting it wrong consumes the ACK that follows or
   * leaves a byte behind. So when the width is not known yet, this reads the
   * hardware version first, and on a Shimmer3R the firmware version too. Both
   * are cached per link once read, as {@link readDeviceVersion} and
   * {@link readFwVersion} cache them, so that costs a round trip each once per
   * link.
   *
   * With the width known, an answer shorter than it is a truncated message,
   * and this rejects on timeout rather than returning a status whose
   * `usbPluggedIn` is `null`.
   *
   * When the version reads fail, a link that splits replies by length rejects
   * at once with their error, and sends nothing. That means a byte stream, or a
   * link with a CRC on. There a one-byte reply cannot be told from the first
   * byte of a two-byte one until the byte after it arrives, and nothing would
   * follow a reply this method waits for: it would time out, and its bytes
   * would reach {@link onDeviceStatus} as a push when the next command's
   * reply arrived. Over BLE without a CRC each reply arrives whole, so the
   * status is read anyway, and a one-byte answer is accepted because it may be
   * complete.
   *
   * While streaming the versions are not read, since their replies would have
   * to get past the stream parser. The reply lands between two packets, and
   * the stream parser hands it over. Over BLE without a CRC that works with the
   * width unknown, as above. On a link that splits replies by length the
   * parser needs the width to find where the reply ends, so there, if the
   * versions were not read before the stream started, this rejects at once and
   * sends nothing. Setting a link CRC reads them, so in practice that is a
   * byte stream with no CRC.
   */
  async getStatus(): Promise<Shimmer3DeviceStatus> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    /* Nor claimed while a stop drains the stream's tail: the push that closes
     * a log comes in it, and is news, not this read's answer. */
    await this._afterStopDrain();
    const link = this._linkGeneration;
    /* Before the read is claimed below, so a push that lands during the version
     * reads is still reported as one. */
    const unlearnt = await this._learnStatusWidth();
    if (this._linkGeneration !== link) throw this._linkResetError('the status');
    if (unlearnt && this._statusPayloadBytes === null && this._reframing) {
      throw new Error(
        `Cannot read the status: reading the versions that set its length failed ` +
          `(${unlearnt.message}), and without them this link cannot tell where a status ` +
          `reply ends.`,
      );
    }
    if (this._streaming && this._statusPayloadBytes === null && this._reframing) {
      /* The reply would be lost to the stream parser, with the packet in
       * front of it, and the read would time out (DEV-1698). */
      throw new Error(
        'Cannot read the status while streaming: the versions that set its length were not ' +
          'read before the stream started, and without them this link cannot tell where a ' +
          'status reply ends. Read them (readDeviceVersion, readFwVersion) before starting it.',
      );
    }
    // Claimed before the write, not after the ACK: the reply can arrive while
    // this method is still between awaits, and it must not be mistaken for an
    // unsolicited push in that window.
    this._statusReadsInFlight++;
    try {
      this._emitStatus('GET_STATUS → waiting for ACK then RSP…');
      const ackRemainder = await this._writeExpectingAck(
        new Uint8Array([OPCODES.GET_STATUS_COMMAND]),
        1500,
      );
      // Read once, so the ACK-remainder shortcut and the waiter that backs it
      // up agree on what counts as a whole message even if another caller
      // learns the width mid-await.
      const need = this._minStatusPayloadBytes;
      const rsp =
        ackRemainder &&
        ackRemainder.length >= 2 + need &&
        ackRemainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
        ackRemainder[1] === OPCODES.STATUS_RESPONSE
          ? ackRemainder
          : await this._waitForInstreamResponse(OPCODES.STATUS_RESPONSE, need, 1500, link);
      const status = parseShimmer3StatusBytes(rsp.subarray(2, 2 + (this._statusPayloadBytes ?? 2)));
      if (this._linkGeneration === link) this._rememberStatus(status);
      this._emitStatus(
        `Status: docked=${status.docked} sensing=${status.sensing} ` +
          `logging=${status.sdLogging} streaming=${status.streaming} ` +
          `sdPresent=${status.sdPresent} rtcSet=${status.rtcSet}`,
      );
      return status;
    } finally {
      // Not across a link reset, which has already zeroed the count
      if (this._linkGeneration === link) this._statusReadsInFlight--;
    }
  }

  /**
   * Read the battery ADC and charger state (GET_VBATT_COMMAND 0x95 →
   * `[0x8A][0x94][raw x3]`).
   *
   * The three payload bytes are the firmware's own `BattStatusRaw` union
   * (`Battery/shimmer_battery.h:60-74`): a little-endian 12-bit ADC reading
   * followed by the charger chip's STAT1/STAT2 bits. That is the same record the
   * dock UART carries, so this reuses {@link parseBatteryStatus} rather than
   * adding a second reading of the same bytes — including its voltage curve and
   * the percentage it declines to report when the reading is out of range.
   *
   * While streaming, the reply lands between two packets, and the stream
   * parser hands it over (DEV-1700).
   */
  async getBattery(): Promise<WiredBatteryStatus> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    this._emitStatus('GET_VBATT → waiting for ACK then RSP…');
    const link = this._linkGeneration;
    const ackRemainder = await this._writeExpectingAck(
      new Uint8Array([OPCODES.GET_VBATT_COMMAND]),
      1500,
    );
    const rsp =
      ackRemainder &&
      ackRemainder.length >= 2 + VBATT_PAYLOAD_BYTES &&
      ackRemainder[0] === OPCODES.INSTREAM_CMD_RESPONSE &&
      ackRemainder[1] === OPCODES.VBATT_RESPONSE
        ? ackRemainder
        : await this._waitForInstreamResponse(
            OPCODES.VBATT_RESPONSE,
            VBATT_PAYLOAD_BYTES,
            1500,
            link,
          );
    const batt = parseBatteryStatus(rsp.subarray(2, 2 + VBATT_PAYLOAD_BYTES));
    const pct = batt.percentage === null ? 'n/a' : `${batt.percentage.toFixed(1)}%`;
    this._emitStatus(
      `Battery: ${batt.voltage.toFixed(3)} V (${pct}), charger ${batt.chargingStatus}`,
    );
    return batt;
  }

  /** Read (and cache) the firmware version via GET_FW_VERSION_COMMAND. */
  async readFwVersion(): Promise<{ fwId: number; major: number; minor: number; patch: number }> {
    if (this._fwVersionCache) return this._fwVersionCache;
    // The keep-alive may be reading it right now (see _keepLinkAwake)
    if (this._keepAliveRun) await this._keepAliveIdle();
    if (this._fwVersionCache) return this._fwVersionCache;
    return this._askFwVersion(this._linkGeneration, false);
  }

  /**
   * The round trip behind {@link readFwVersion}, without its cache check, on
   * `link`. `keepAlive` as for {@link _writeExpectingAck}.
   */
  private async _askFwVersion(
    link: number,
    keepAlive: boolean,
  ): Promise<{ fwId: number; major: number; minor: number; patch: number }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const cmd = new Uint8Array([OPCODES.GET_FW_VERSION_COMMAND]);
    const ackRemainder = await this._writeExpectingAck(cmd, 1500, link, keepAlive);
    const rsp =
      ackRemainder && ackRemainder[0] === OPCODES.FW_VERSION_RESPONSE
        ? ackRemainder
        : await this._waitForResponse(OPCODES.FW_VERSION_RESPONSE, 1500, link);
    if (rsp.length < 7) throw new Error('short FW_VERSION_RESPONSE');
    this._fwVersionCache = {
      fwId: rsp[1] | (rsp[2] << 8),
      major: rsp[3] | (rsp[4] << 8),
      minor: rsp[5],
      patch: rsp[6],
    };
    this._settleStatusWidth();
    return this._fwVersionCache;
  }

  /**
   * True when the connected sensor serves the SD file-transfer commands AND
   * transfers files intact. That takes the generation as well as the version,
   * because the Shimmer3 and the Shimmer3R number their LogAndStream releases
   * separately ({@link SD_TRANSFER_MIN_FIRMWARE} has the reasons):
   *
   * - **Shimmer3R:** LogAndStream_Shimmer3R v1.01.011 or later. v1.01.009 and
   *   v1.01.010 serve the commands but shift every 512-byte block 3 bytes, and
   *   the frame CRC covers the damage, so nothing on the host could detect it.
   * - **Shimmer3:** never. No LogAndStream_Shimmer3 release serves the
   *   commands, and it must not be sent them: its parser skips an unknown
   *   opcode a byte at a time and reads the arguments behind it as commands.
   * - **Hardware this SDK does not recognise:** never.
   *
   * Reads the hardware version ({@link readDeviceVersion}) and, on a
   * Shimmer3R, the firmware version ({@link readFwVersion}); both are cached
   * for the connection, so this costs at most two round trips once. False when
   * either read fails. Firmware without the commands ignores them rather than
   * refusing them, so the versions are the only reliable probe.
   */
  async supportsSdTransfer(): Promise<boolean> {
    return (await this._sdTransferRefusal()) === null;
  }

  /**
   * Why {@link supportsSdTransfer} answers false, as a sentence for the error
   * the SD entry points throw; null when it answers true.
   */
  private async _sdTransferRefusal(): Promise<string | null> {
    let hardwareVersion: number;
    try {
      hardwareVersion = (await this.readDeviceVersion()).hardwareVersion;
    } catch {
      return 'SD file transfer was refused: the sensor did not report its hardware version, and only Shimmer3R firmware serves it';
    }
    const generation = generationFromHardwareVersion(hardwareVersion);
    if (generation === null) {
      return `SD file transfer is served only by Shimmer3R firmware, and this sensor reports hardware version ${hardwareVersion}`;
    }
    const name = generation === 'shimmer3r' ? 'Shimmer3R' : 'Shimmer3';
    const min = SD_TRANSFER_MIN_FIRMWARE[generation];
    if (min === null) {
      return `A ${name} cannot transfer SD files over Bluetooth: no LogAndStream_${name} release serves the file-transfer commands`;
    }
    let fw: { major: number; minor: number; patch: number };
    try {
      fw = await this.readFwVersion();
    } catch {
      return 'SD file transfer was refused: the sensor did not report its firmware version';
    }
    const code = (v: { major: number; minor: number; patch: number }): number =>
      v.major * 1_000_000 + v.minor * 1_000 + v.patch;
    if (code(fw) >= code(min)) return null;
    // LogAndStream_Shimmer3R v1.01.009 first served the commands, corrupting them
    const servesButCorrupts = generation === 'shimmer3r' && code(fw) >= 1_001_009;
    return (
      `SD file transfer requires LogAndStream_${name} ${firmwareTag(min.major, min.minor, min.patch)} or later, ` +
      `and this sensor runs ${firmwareTag(fw.major, fw.minor, fw.patch)}` +
      (servesButCorrupts
        ? ': v1.01.009 and v1.01.010 serve it but corrupt every block they send'
        : ', which does not serve it')
    );
  }

  /**
   * Measure raw link throughput with the firmware's data-rate test
   * (SET_DATA_RATE_TEST): the device free-runs 5-byte counter packets as
   * fast as the link drains them and we count received bytes for
   * `durationMs`. This measures the pipe itself (BLE connection interval and
   * MTU, or RFCOMM/serial buffering) independent of the SD/file-transfer
   * protocol, so it gives an upper bound for transfer rates on a given
   * host/adapter/OS — and a direct BLE-vs-Classic-Bluetooth comparison.
   * The device must be idle (the firmware NACKs the test while sensing).
   */
  async runDataRateTest(
    durationMs = 5000,
    onProgress?: (bytesSoFar: number, elapsedMs: number) => void,
  ): Promise<{ bytesReceived: number; durationMs: number; kBps: number }> {
    /* The test takes every byte from the moment it is set up, so a keep-alive
       reply still on its way would be counted as test traffic. Nothing is
       awaited between here and that set-up, and `_dataRateTestActive` keeps
       the next keep-alive away. */
    if (this._keepAliveRun) await this._keepAliveIdle();
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) throw new Error('Data-rate test unavailable while streaming');

    let counting = false;
    let bytes = 0;
    const counter = (chunk: Uint8Array): void => {
      if (counting) bytes += chunk.length;
    };
    const link = this._linkGeneration;
    // A reset removes it at once; the loop below then sees the generation move
    const offCounter = this._onLinkTemp(link, counter, () => undefined);
    // Before the start command: bytes a previous test left behind (a classic
    // link can hold its last chunk until the host next sends) must not reach
    // the stream parser either.
    const linkGone = (): Error => new Error('The link was reset during the data-rate test');
    this._dataRateTestActive = true;
    this._dataRateTestLastRxAt = Date.now();
    this._dataRateTestTail = [];
    try {
      await this._writeExpectingAck(new Uint8Array([OPCODES.SET_DATA_RATE_TEST, 1]), 2000);
      if (this._linkGeneration !== link) throw linkGone();
      const startedAt = Date.now();
      counting = true;
      let elapsed = 0;
      while (elapsed < durationMs) {
        await new Promise((r) => setTimeout(r, Math.min(250, durationMs - elapsed)));
        // A drop and reconnect while waiting: the count is not this link's,
        // and this test must not go on to stop, or clear, the new one
        if (this._linkGeneration !== link) throw linkGone();
        elapsed = Date.now() - startedAt;
        onProgress?.(bytes, elapsed);
      }
      counting = false;
      const measuredMs = Date.now() - startedAt;
      return {
        bytesReceived: bytes,
        durationMs: measuredMs,
        kBps: measuredMs > 0 ? bytes / 1024 / (measuredMs / 1000) : 0,
      };
    } finally {
      offCounter();
      /* On a link that has since been reset there is nothing to stop or hand
       * back: the reset already cleared the flag, and the buffers now belong to
       * the new link. */
      if (this._linkGeneration === link) {
        await this._stopDataRateTest(link);
        /* Hand the link back only once test traffic has stopped arriving, not
         * at the ACK. Which 0xFF ended the wait above cannot be trusted: a
         * counter byte of 0xFF can begin a notification, and the real ACK need
         * not sit on a packet boundary, because stopping aborts the transfer in
         * flight. Reopened at a false ACK, the packets still behind it reached
         * the stream parser. Quiet also covers a stop ACK that never came.
         *
         * HARDWARE-VERIFY: the quiet window - 150 ms with no test bytes, at most
         * 1 s in all - was sized from the bench's stop tails on a Shimmer3R,
         * which ended 15-190 ms after the stop. This hand-back has run on a
         * Shimmer3R over classic SPP, where the stop ACK is held back and the
         * window opens at once, and over BLE through Windows' own Bluetooth
         * stack, where it matters: in 19 tests across the three CRC modes no
         * test byte reached the stream parser. Not yet through a browser's Web
         * Bluetooth. */
        const quietMs = 150;
        const waitStart = Date.now();
        while (
          this._linkGeneration === link &&
          Date.now() - this._dataRateTestLastRxAt < quietMs &&
          Date.now() - waitStart < 1000
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (this._linkGeneration === link) {
          // Drop any test bytes still sitting in the re-framing accumulator on
          // an unframed transport, then hand the link back.
          this._rxBuf = new Uint8Array(0);
          this._ctrlBuf = new Uint8Array(0);
          this._dataRateTestActive = false;
        }
      }
    }
  }

  /**
   * Stop a data-rate test and wait for the stop's ACK, which the normal ACK
   * path often cannot see.
   *
   * Stopping aborts the firmware's transfer in flight, so the stream usually
   * ends part-way through a 5-byte test packet, and the ACK follows straight
   * after. A reframing link then takes the ACK as that packet's next byte -
   * bench, Shimmer3R over classic SPP: the stream ended `a5 26 d4 00 ff`, framed
   * as one test packet - and on BLE it can arrive at the end of a notification
   * rather than the start. Either way the wait timed out, and every classic
   * speed test took 2 s longer than it needed to.
   *
   * The ACK packet is always the last thing on the link, though. So once the
   * link has gone quiet after the stop, and the stream's structure shows its
   * end is the ACK packet rather than test data
   * ({@link _dataRateStopAckEndsStream}), the wait is completed the way the ACK
   * path would have completed it. When the structure cannot tell - or no ACK
   * comes, a module holding it back - the wait still runs to its timeout.
   *
   * Run on a Shimmer3R (module v1.4.16.16) with the link CRC off, one-byte and
   * two-byte: over classic SPP (transparent bridge), and over BLE (ATT MTU 517)
   * through Windows' own Bluetooth stack. There none of 15 stop ACKs started a
   * notification, and each was taken here, 186-273 ms after the test's
   * duration against 2 s without this.
   *
   * HARDWARE-VERIFY: not yet through a browser's Web Bluetooth.
   */
  private async _stopDataRateTest(link: number): Promise<void> {
    const rxAtStop = this._dataRateTestRxCount;
    let settled = false;
    const ack = this._writeExpectingAck(new Uint8Array([OPCODES.SET_DATA_RATE_TEST, 0]), 2000).then(
      () => undefined,
      () => undefined, // a timeout or a NACK: carry on to the hand-back either way
    );
    void ack.then(() => {
      settled = true;
    });
    while (!settled && this._linkGeneration === link) {
      await new Promise((r) => setTimeout(r, 20));
      if (
        !settled &&
        this._expectingAck > 0 &&
        this._dataRateTestRxCount > rxAtStop &&
        Date.now() - this._dataRateTestLastRxAt >= DATA_RATE_STOP_ACK_QUIET_MS &&
        this._dataRateStopAckEndsStream()
      ) {
        this._log('Data-rate test: the stop ACK ended the stream inside a test packet; taking it');
        this._expectingAck = Math.max(0, this._expectingAck - 1);
        this._lastAckRemainder = null;
        this._emitTemp(new Uint8Array([OPCODES.ACK_COMMAND_PROCESSED]));
        break;
      }
    }
    await ack;
  }

  /**
   * Whether the data-rate test stream, as received, ends in the stop's ACK
   * packet rather than in test data.
   *
   * The stream's last bytes have to be exactly the ACK packet this link's CRC
   * mode sends: `0xFF`, then its CRC when one is on. Test packets carry no CRC,
   * so with a CRC on the last raw byte is the ACK's CRC, not `0xFF`.
   *
   * That alone is not proof. A cut packet's counter bytes can also be `0xFF`
   * (`a5 ff` is a valid aborted tail), so the candidate `0xFF` has to sit where
   * test data could not have put one. Test packets are `0xA5` followed by a
   * little-endian counter that steps by one per packet. So the last complete
   * packet predicts every byte of the one after it, once the packet alignment
   * is known. Two complete packets in sequence fix it. One does not, since
   * `0xA5` also occurs inside counters, and a packet misread from there can
   * predict a `0xFF` at the candidate. A misaligned pair cannot step by exactly
   * one: the counter's low byte, which changes every packet, lands in a higher
   * byte of the misread value.
   *
   * - **The candidate starts a packet** (the stream ended on a packet boundary).
   *   Only `0xA5` can be data there, so it is the ACK.
   * - **The candidate falls inside a cut packet.** The cut packet's received
   *   bytes must be the predicted counter's, and the candidate is the ACK only
   *   when the predicted byte at its position is not `0xFF`. When it is, data
   *   and ACK look alike, and this returns false: the wait then runs out its
   *   timeout, as it always did.
   *
   * Anything that does not fit this structure - garbage, or too few packets to
   * check against - also returns false.
   */
  private _dataRateStopAckEndsStream(): boolean {
    const t = this._dataRateTestTail;
    const ackPacket = appendCrc(new Uint8Array([OPCODES.ACK_COMMAND_PROCESSED]), this._crcMode);
    const ack = t.length - ackPacket.length; // where the candidate ACK byte sits
    if (ack < 0) return false;
    for (let i = 0; i < ackPacket.length; i++) {
      if (t[ack + i] !== ackPacket[i]) return false;
    }
    const TP = OPCODES.DATA_RATE_TEST_RESPONSE;
    const counterAt = (i: number): number | null =>
      i >= 0 && i + 4 < ack && t[i] === TP
        ? (t[i + 1] | (t[i + 2] << 8) | (t[i + 3] << 16) | (t[i + 4] << 24)) >>> 0
        : null;
    const byteOf = (c: number, k: number): number => (c >>> (8 * k)) & 0xff;

    let fits = false;
    // cut = how many bytes of the last packet arrived before the candidate:
    // 0 means it ended on a packet boundary
    for (let cut = 0; cut <= 4; cut++) {
      const last = ack - (cut === 0 ? 5 : cut); // start of the last packet seen
      const before = last - 5; // the complete packet before it
      if (cut === 0) {
        const a = counterAt(before);
        const b = counterAt(last);
        if (a === null || b === null || b !== (a + 1) >>> 0) continue;
        fits = true; // only 0xA5 can start a packet: the candidate is the ACK
        continue;
      }
      const prev = counterAt(before);
      const prev2 = counterAt(before - 5);
      if (prev === null || prev2 === null || prev !== (prev2 + 1) >>> 0 || t[last] !== TP) {
        continue;
      }
      const next = (prev + 1) >>> 0;
      let matches = true;
      for (let j = 1; j < cut; j++) {
        if (t[last + j] !== byteOf(next, j - 1)) matches = false;
      }
      if (!matches) continue;
      // The data byte that would sit where the candidate is
      if (byteOf(next, cut - 1) === OPCODES.ACK_COMMAND_PROCESSED) return false;
      fits = true;
    }
    return fits;
  }

  // ---------------------------------------------------------------------------
  // Factory self-test (SET_FACTORY_TEST 0xA8) and the red-LED override
  // ---------------------------------------------------------------------------

  /**
   * What the factory-test runner is doing: `idle` when the link is free,
   * `running` while the report is being captured, `draining` while a cancelled
   * or timed-out report is still being swallowed.
   */
  get factoryTestState(): FactoryTestState {
    return this._factoryTest?.state ?? 'idle';
  }

  /**
   * Resolve when the link is free again. Never rejects — a failed run still
   * releases the link, and this is the wait a host needs after cancelling one.
   */
  whenFactoryTestIdle(): Promise<void> {
    return this._factoryTest?.idle ?? Promise.resolve();
  }

  /**
   * Run the sensor's built-in factory self-test and return its report.
   *
   * `SET_FACTORY_TEST` (0xA8) with one type byte
   * (`Comms/shimmer_bt_uart.c:1285-1293`) makes the firmware ACK and then print
   * the same report it prints on the production line — as raw ASCII on this very
   * link, with no framing and no CRC (`Test/shimmer_test.c:22-61`). The
   * {@link FactoryTestCapture} owns those bytes for the duration; see its
   * docblock for the phases and the tail handoff.
   *
   * Three things about this command are unlike every other one here:
   * - **It cannot be stopped.** The firmware has no abort; its main loop is
   *   blocked for the whole suite (`shimmer_taskList.c:164`). `opts.signal`
   *   stops this client *listening*, and the link stays busy until the report
   *   ends — {@link whenFactoryTestIdle} is how a host waits that out.
   * - **Nothing else may be written meanwhile.** Every other command rejects
   *   with a {@link FactoryTestError} of reason `busy` until the capture is idle.
   * - **It is refused while sensing.** `ShimBt_isCmdBlockedWhileSensing`
   *   (`Comms/shimmer_bt_uart.c:2985`) NACKs it while streaming or logging, and
   *   also when SD sync is enabled.
   *
   * @param type 0 MAIN, 1 LEDS, 2 ICS, 3 LED_STATES (`Test/shimmer_test.h:21-27`).
   * @param opts see {@link FactoryTestRunOptions}; `timeoutMs` defaults to the
   *   type's own entry in `SHIMMER3_FACTORY_TEST_TYPES`.
   * @returns the report text, CRLF line endings intact.
   * @throws RangeError for a type the firmware would ACK and then print nothing
   *   for; {@link FactoryTestError} with reason `nack` (sensing), `busy`
   *   (another run), `no-response`, `timeout` or `disconnected`; or a
   *   `DOMException` named `AbortError` when `opts.signal` fires.
   *
   * HARDWARE-VERIFY: no real Shimmer3 or Shimmer3R has run this path yet.
   */
  async runFactoryTest(type: number, opts: FactoryTestRunOptions = {}): Promise<string> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    // Validated before anything is written, so an out-of-range type costs the
    // caller an exception rather than a minute of silence.
    const info = requireShimmer3FactoryTestType(type);
    /* A suite the firmware does not have is acknowledged and then prints
       nothing, so it is refused here rather than waited out (DEV-1637). From
       the versions this connection has already read (connecting reads both),
       so the check sends nothing; with either unknown the run goes ahead, as
       only the sensor can say then. */
    const device = this._deviceVersionCache;
    const fw = this._fwVersionCache;
    const refusal =
      device && fw
        ? shimmer3FactoryTestRefusal(info.value, {
            hardwareVersion: device.hardwareVersion,
            firmwareId: fw.fwId,
            firmwareVersion: { major: fw.major, minor: fw.minor, internal: fw.patch },
          })
        : null;
    if (refusal) throw new FactoryTestError('unsupported', refusal);
    /* A keep-alive in flight is not "another command" to refuse over: it
       settles within its ACK wait, and the link is the test's after it. */
    if (this._keepAliveRun) await this._keepAliveIdle();
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._factoryTest) {
      throw new FactoryTestError(
        'busy',
        'A factory test is already running, or its report is still draining — ' +
          'await whenFactoryTestIdle() first.',
      );
    }
    if (this._streaming) {
      throw new FactoryTestError(
        'nack',
        'The sensor is streaming, and the firmware refuses a factory self-test while it is. ' +
          'Stop the stream first.',
      );
    }
    /*
     * Nothing else may be mid-conversation. Once the capture is armed it owns
     * every inbound byte, so another command's response would be swallowed as
     * report text and its waiter would sit there until it timed out — and the
     * buffer flush below would take that command's partial response with it.
     * Both signals are needed: `_expectingAck` covers a command whose ACK has
     * not landed, and `_temps` covers one that has been acknowledged and is
     * still waiting for its payload (or an SD transfer, whose handler stays
     * attached for the whole transfer).
     */
    if (this._expectingAck > 0 || this._temps.size > 0) {
      throw new FactoryTestError(
        'busy',
        'Another command is still waiting for its response. A factory test takes over the whole ' +
          'link, so it cannot start until that one has finished.',
      );
    }
    if (opts.signal?.aborted) {
      throw new DOMException('Factory test aborted', 'AbortError');
    }

    /*
     * Preflight: ask what the sensor is doing so a refusal can say "it is
     * sensing" instead of arriving as a bare 0xFE two seconds later — the button
     * on the sensor can have started an SD recording this host knows nothing
     * about. Deliberately NOT fatal when the status read itself fails: an old or
     * busy firmware that will happily run the test must not be blocked by a
     * diagnostic.
     */
    if (opts.preflight ?? true) {
      try {
        const status = await this.getStatus();
        if (status.sensing) {
          throw new FactoryTestError(
            'nack',
            'The sensor is sensing — streaming, or recording to its SD card — and the firmware ' +
              'refuses a factory self-test while it is. Stop the stream or the SD recording first.',
          );
        }
      } catch (err) {
        if (err instanceof FactoryTestError) throw err;
        this._emitStatus(
          `Factory-test preflight status read failed (${(err as Error).message}); running anyway.`,
        );
      }
    }
    const transport = this._transport;
    if (!transport) throw new Error('Not connected (RX missing)');

    // Nothing left over from before may be mistaken for the first report line.
    this._rxBuf = new Uint8Array(0);
    this._ctrlBuf = new Uint8Array(0);

    /* The classifier is told the CRC width because the capture sees the raw
       notification, ahead of this client's CRC handling — so the ACK it
       consumes carries its trailer with it. Bound at run time rather than at
       construction: the mode cannot change during a run (`setCrcMode` refuses
       while sensing, and a run holds the link), but reading it here keeps the
       one source of truth. */
    const crcBytes = crcTrailerBytes(this._crcMode);
    const capture = new FactoryTestCapture((buf) => classifyLiteProtocolAck(buf, crcBytes), {
      ...opts,
      timeoutMs: opts.timeoutMs ?? info.defaultTimeoutMs,
      onStateChange: (state) => {
        /* The release runs BEFORE the host is told, so a host that issues its
         * next command straight out of this callback is not refused by the busy
         * guard the run it was just told had ended. */
        if (state === 'idle') this._releaseFactoryTest();
        /* …and the host is told on a MICROTASK, not from inside `feed()`.
         * The capture is called from the notify handler, which has not yet
         * routed the tail bytes `feed()` just handed back — a late ACK, or a
         * status push glued to the TEST END banner. A host that sent its next
         * command straight out of a synchronous callback could have that
         * command's acknowledgement satisfied by the test's own leftovers.
         * Deferring by one microtask puts the callback after the routing and
         * before anything else, which is also where `whenFactoryTestIdle()`
         * already resolves. */
        queueMicrotask(() => {
          try {
            this.onFactoryTestStateChange?.(state);
          } catch (e) {
            this._log('onFactoryTestStateChange handler error', e);
          }
        });
      },
    });

    this._factoryTest = capture;
    capture.start();
    this._emitStatus(`SET_FACTORY_TEST ${info.name} → the sensor will print its report…`);
    try {
      // Straight to the transport: `_write` refuses everything while a capture
      // exists, and that guard must not lock out the command that arms it.
      await transport.write(buildSetFactoryTestCommand(info.value));
    } catch (err) {
      capture.fail(
        new FactoryTestError(
          'disconnected',
          `Could not send the factory-test command: ${(err as Error).message}`,
        ),
      );
    }
    return capture.result;
  }

  /**
   * Let go of the link at the end of a run: clear the capture, then drop
   * anything the report left in the accumulators. Called from the capture's own
   * `idle` transition, so it happens before the tail bytes it hands back are
   * routed through the framer.
   */
  private _releaseFactoryTest(): void {
    this._factoryTest = null;
    this._rxBuf = new Uint8Array(0);
    this._ctrlBuf = new Uint8Array(0);
    this._emitStatus('Factory test finished — the link is free again');
  }

  /**
   * Flip the firmware's red-LED override (`TOGGLE_LED_COMMAND` 0x06,
   * `Comms/shimmer_bt_uart.c:603, :910-914`).
   *
   * The command toggles `shimmerStatus.toggleLedRedCmd`, and while it is set the
   * LED manager holds the LOWER LED solid red (`LEDs/shimmer_leds.c:425-428`) —
   * above the SD-error and battery indications, below a button press. That makes
   * it the "which sensor is this one" aid.
   *
   * Two things to know: the flag is **never cleared by the firmware**, so it
   * survives a disconnect and stays lit until it is toggled again or the sensor
   * loses power; and it is readable back as status bit 7
   * (`ShimBt_assembleStatusBytes`, `:2920-2932`) — {@link Shimmer3DeviceStatus}
   * `redLedOn` — which is what {@link setRedLed} uses to make "on"/"off" mean
   * something.
   *
   * While streaming this writes without waiting for the ACK. That began as a
   * way round the stream parser, which used to drop the ACK as junk, along with
   * the packet in front of it, so the wait timed out on a command the firmware
   * did in fact run. The parser now takes the ACK between the two packets and
   * keeps the packet, so the ACK the firmware sends costs nothing either way.
   *
   * HARDWARE-VERIFY: that the lower LED visibly lights, and that the flag really
   * does survive a disconnect, want confirming on a sensor.
   */
  async toggleLed(): Promise<void> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    const cmd = new Uint8Array([OPCODES.TOGGLE_LED_COMMAND]);
    // after any stop in progress, so its ACK is not counted against the stop's
    await this._afterStopDrain();
    if (this._streaming) {
      /* Its ACK lands between packets, ahead of a stop's sent after it: counted,
         so the stream parser does not take it for the stop's (DEV-1693). */
      this._streamUnclaimedAcks++;
      try {
        await this._write(cmd);
      } catch (e) {
        this._streamUnclaimedAcks = Math.max(0, this._streamUnclaimedAcks - 1);
        throw e;
      }
      this._emitStatus('TOGGLE_LED written (no ACK wait — streaming)');
      return;
    }
    await this._writeExpectingAck(cmd, 1500);
    this._emitStatus('TOGGLE_LED ACKed');
  }

  /**
   * Drive the red-LED override to a definite state rather than flipping it.
   *
   * The firmware offers only a toggle, so this is a read-modify-verify:
   * {@link getStatus} for the current bit, {@link toggleLed} only if it differs,
   * then a second read to confirm. Calling it twice with the same argument
   * writes nothing the second time.
   *
   * @returns the LED state read back from the sensor.
   * @throws when the sensor is streaming (the status reads are unavailable), or
   *   when the read-back does not match — which means something else moved the
   *   flag between the two reads, and silently reporting success would be worse
   *   than saying so.
   */
  async setRedLed(on: boolean): Promise<boolean> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) {
      throw new Error(
        'The red LED cannot be set while streaming: the state read it needs is lost in the ' +
          'stream data. Use toggleLed() if a blind flip will do.',
      );
    }
    const before = await this.getStatus();
    if (before.redLedOn === on) {
      this._emitStatus(`Red LED already ${on ? 'on' : 'off'}`);
      return on;
    }
    await this.toggleLed();
    const after = await this.getStatus();
    if (after.redLedOn !== on) {
      throw new Error(
        `Red LED did not follow: asked for ${on ? 'on' : 'off'}, the sensor reports ` +
          `${after.redLedOn ? 'on' : 'off'}.`,
      );
    }
    this._emitStatus(`Red LED ${on ? 'on' : 'off'}`);
    return after.redLedOn;
  }

  // ---------------------------------------------------------------------------
  // SD-card file transfer (Shimmer3R FW >= v1.01.011, never a Shimmer3; see
  // supportsSdTransfer)
  //
  // A dedicated, self-resynchronising RX pipeline: while any SD operation is
  // active, a persistent temp handler accumulates notification chunks and
  // extracts length-delimited SD messages from them (multi-notification
  // reassembly). Unknown bytes are skipped one at a time so interleaved
  // traffic (e.g. unsolicited instream status responses) cannot jam it.
  // ---------------------------------------------------------------------------

  private _sdRx: Uint8Array = new Uint8Array(0);
  private _sdUsers = 0;
  private _sdHandlerAttached = false;
  private _sdExpect: SdExpectation | null = null;
  /** Fails the SD read window in flight, if there is one: see _resetLinkProtocolState. */
  private _sdWindowFail: ((err: Error) => void) | null = null;
  /** Aborts the SD read window in flight, if there is one: see sdAbortTransfer. */
  private _sdWindowAbort: (() => Promise<void>) | null = null;
  private _sdFrameListener: ((frame: SdDataFrame | SdStatusFrame) => void) | null = null;
  private _sdCrcErrorListener: (() => void) | null = null;
  private _sdKnownSession: number | null = null;

  private _sdAcquire(): void {
    this._sdUsers++;
    if (!this._sdHandlerAttached) {
      this._onTemp(this._sdChunkHandler);
      this._sdHandlerAttached = true;
    }
  }

  private _sdRelease(): void {
    this._sdUsers = Math.max(0, this._sdUsers - 1);
    if (this._sdUsers === 0 && this._sdHandlerAttached) {
      this._offTemp(this._sdChunkHandler);
      this._sdHandlerAttached = false;
      this._sdRx = new Uint8Array(0);
    }
  }

  private _sdChunkHandler = (chunk: Uint8Array): void => {
    // Lone ACKs are consumed by the command flow, not the SD pipeline
    if (chunk.length === 1 && chunk[0] === OPCODES.ACK_COMMAND_PROCESSED) return;
    this._sdRx = concatU8(this._sdRx, chunk);
    for (;;) {
      const r = tryExtractSdMessage(this._sdRx);
      if (r.crcError) {
        try {
          this._sdCrcErrorListener?.();
        } catch (e) {
          this._log('sd crc listener error', e);
        }
      }
      if (r.consumed === 0) break;
      this._sdRx = this._sdRx.slice(r.consumed);
      const m = r.msg;
      if (!m) continue;
      if (m.kind === 'oneshot') {
        if (this._sdExpect && m.opcode === this._sdExpect.opcode) {
          const e = this._sdExpect;
          this._sdExpect = null;
          e.resolve(m.body);
        }
      } else {
        try {
          this._sdFrameListener?.(m);
        } catch (e) {
          this._log('sd frame listener error', e);
        }
      }
    }
  };

  /**
   * Enforce the {@link supportsSdTransfer} gate on every SD entry point, so a
   * caller that skips the advisory check can neither pull silently-corrupted
   * data off a Shimmer3R at v1.01.009/.010 nor send SD commands to a Shimmer3,
   * which would read their arguments as commands of its own. Must complete
   * BEFORE the synchronous single-slot checks (`_sdExpect`,
   * `_sdFrameListener`): those are check-then-set atomically only while no
   * await sits between them. (The first call costs a GET_DEVICE_VERSION and a
   * GET_FW_VERSION round trip; both are cached for the rest of the connection.)
   */
  private async _ensureSdTransferSupported(): Promise<void> {
    const refusal = await this._sdTransferRefusal();
    if (refusal !== null) {
      throw new SdTransferError(refusal, SD_STATUS.UNSUPPORTED_FW);
    }
  }

  /** Send an SD command and await its reassembled one-shot response. */
  private async _sdCommand(
    cmd: Uint8Array,
    rspOpcode: number,
    timeoutMs = 5000,
  ): Promise<Uint8Array> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) {
      throw new SdTransferError('SD transfer is unavailable while streaming', SD_STATUS.BUSY);
    }
    await this._ensureSdTransferSupported();
    if (this._sdExpect) {
      // A shared expectation slot: concurrent SD commands would race on it,
      // so refuse deterministically — callers are expected to sequence
      throw new SdTransferError('another SD command is already in flight', SD_STATUS.BUSY);
    }
    const link = this._linkGeneration;
    this._sdAcquire();
    try {
      const settled = new Promise<Uint8Array>((resolve, reject) => {
        /* Cleared only while it is still this command's slot. A link reset
         * rejects this command and empties the slot, but cannot cancel its
         * write: one that fails after the next link's SD command has taken the
         * slot would otherwise clear that command's expectation, and its
         * response would be ignored until it timed out. */
        const clearSlot = (): void => {
          if (this._sdExpect === expectation) this._sdExpect = null;
        };
        const t = setTimeout(() => {
          clearSlot();
          reject(new Error(`SD response 0x${rspOpcode.toString(16)} timeout`));
        }, timeoutMs);
        const expectation: SdExpectation = {
          opcode: rspOpcode,
          resolve: (b) => {
            clearTimeout(t);
            resolve(b);
          },
          reject: (e) => {
            clearTimeout(t);
            reject(e);
          },
        };
        this._sdExpect = expectation;
        this._writeExpectingAck(cmd, timeoutMs)
          .then((ackRemainder) => {
            // When the ACK and the response share a notification the command
            // flow consumes the remainder — feed it back into the SD pipeline
            if (ackRemainder && ackRemainder.length) this._sdChunkHandler(ackRemainder);
          })
          .catch((e) => {
            clearTimeout(t);
            clearSlot();
            reject(e);
          });
      });
      return await this._settledOnLink(settled, link, 'the SD response');
    } finally {
      this._sdRelease();
    }
  }

  /**
   * List a directory on the SD card, transparently following the firmware's
   * startIdx paging. Path example: `'data'` or
   * `'data/DefaultTrial_123/Shimmer_ABCD-000'`.
   */
  async sdListDir(path: string, opts: { maxEntriesPerPage?: number } = {}): Promise<SdDirEntry[]> {
    const entries: SdDirEntry[] = [];
    let startIdx = 0;
    for (;;) {
      const body = await this._sdCommand(
        buildListDirCmd(path, startIdx, opts.maxEntriesPerPage ?? SD_LIST_MAX_ENTRIES),
        SD_TRANSFER_OPCODES.LIST_DIR_RESPONSE,
      );
      const page = parseListDirRsp(body);
      if (page.status !== SD_STATUS.OK) {
        throw new SdTransferError(`list '${path}': ${sdStatusToString(page.status)}`, page.status);
      }
      entries.push(...page.entries);
      if (!page.hasMore) return entries;
      if (page.entries.length === 0) {
        throw new Error(`list '${path}': paging made no progress at index ${startIdx}`);
      }
      startIdx += page.entries.length;
    }
  }

  /** Stat one file or directory on the SD card. */
  async sdStatFile(path: string): Promise<SdFileStat> {
    const body = await this._sdCommand(buildStatCmd(path), SD_TRANSFER_OPCODES.FILE_STAT_RESPONSE);
    const { status, stat } = parseStatRsp(body);
    if (status !== SD_STATUS.OK) {
      throw new SdTransferError(`stat '${path}': ${sdStatusToString(status)}`, status);
    }
    return stat;
  }

  /** Query free/total space on the SD card (in KB). */
  async sdGetFreeSpace(): Promise<SdCardSpace> {
    // First call on a large FAT32 card can scan the FAT — allow extra time
    const body = await this._sdCommand(
      buildFreeSpaceCmd(),
      SD_TRANSFER_OPCODES.FREE_SPACE_RESPONSE,
      15000,
    );
    const { status, space } = parseFreeSpaceRsp(body);
    if (status !== SD_STATUS.OK) {
      throw new SdTransferError(`free space: ${sdStatusToString(status)}`, status);
    }
    return space;
  }

  /**
   * Delete one file (or empty directory) on the SD card. The firmware only
   * permits paths strictly under `data/`.
   */
  async sdDeletePath(path: string): Promise<void> {
    const body = await this._sdCommand(buildDeleteCmd(path), SD_TRANSFER_OPCODES.DELETE_RESPONSE);
    const { status } = parseDeleteRsp(body);
    if (status !== SD_STATUS.OK) {
      throw new SdTransferError(`delete '${path}': ${sdStatusToString(status)}`, status);
    }
  }

  /** Ask the firmware to abandon the in-flight read window, if any.
   * Deliberately NOT gated on {@link supportsSdTransfer}: it runs in cleanup
   * paths (abort signals, disconnects) where an extra version probe could
   * fail, and old firmware just ignores the unknown opcode.
   *
   * With a window in flight this is that window's abort (see
   * {@link sdReadFileWindow}): it sends SD_TRANSFER_ABORT once, however often
   * it is called, and resolves when the window has ended. Otherwise it sends
   * the abort and waits for its ACK. */
  async sdAbortTransfer(): Promise<void> {
    if (!this._transport) return;
    if (this._sdWindowAbort) {
      await this._sdWindowAbort();
      return;
    }
    await this._writeExpectingAck(buildAbortCmd(), SD_ABORT_WAIT_MS);
  }

  /**
   * Read one window of a file. The firmware streams the window as CRC'd
   * blocks; `onBlock` is invoked for each verified block in order. Resolves
   * with the closing status frame. Rejects on stall, CRC failure or sequence
   * gap — the caller re-requests from its last good offset (the firmware is
   * stateless, so a fresh window is always a valid resume).
   *
   * **The window keeps the link until the device has finished with it**
   * (DEV-1630, as shimmer-host-core does since DEV-1605). The firmware ACKs
   * SD_FILE_READ and SD_TRANSFER_ABORT on its command path and sends the
   * window's frames from its transfer task, so an ACK can come after the
   * window's closing frame. An abort's usually does: when the device has
   * already sent the whole window, up to 37 KB on BLE, it ACKs the abort only
   * after that frame. An ACK left over like that would be taken by the next
   * command as its own, because `_expectingAck` is a count, not a queue. So
   * the window settles only once its closing frame has come and no ACK is
   * outstanding, or {@link SD_ABORT_WAIT_MS} after its last command, whichever
   * is first.
   *
   * **On an abort** (`signal`, or {@link sdAbortTransfer} while the window is
   * in flight) SD_TRANSFER_ABORT is sent once. Blocks the device had already
   * sent are still delivered while they come in order and verified. A bad
   * frame or a gap is not an error, and nothing is asked for again: the
   * device has stopped. Then:
   * - with `signal`, it rejects with an `AbortError`;
   * - through {@link sdAbortTransfer}, it resolves with
   *   {@link SD_XFER.HOST_ABORT} and the offset after the last block
   *   delivered. If the device had finished the window first and every
   *   block of it was delivered, it resolves with that window's own status.
   */
  async sdReadFileWindow(
    path: string,
    offset: number,
    windowLen: number,
    opts: {
      blockPayloadLen?: number;
      stallTimeoutMs?: number;
      signal?: AbortSignal;
      onBlock?: (payload: Uint8Array, absOffset: number) => void;
    } = {},
  ): Promise<{ status: number; nextOffset: number; bytesReceived: number }> {
    if (!this._transport) throw new Error('Not connected (RX missing)');
    if (this._streaming) {
      throw new SdTransferError('SD transfer is unavailable while streaming', SD_STATUS.BUSY);
    }
    await this._ensureSdTransferSupported();
    if (this._sdFrameListener) {
      // The frame/CRC listeners are single-slot instance fields, so a second
      // overlapping window would hijack the first one's frames. Refuse
      // deterministically; the firmware serves one window at a time anyway.
      throw new SdTransferError('another SD read window is already in flight', SD_STATUS.BUSY);
    }
    const blockLen = opts.blockPayloadLen ?? SD_BLOCK_PAYLOAD_DEFAULT;
    const stallTimeoutMs = opts.stallTimeoutMs ?? 6000;

    const link = this._linkGeneration;
    this._sdAcquire();
    try {
      const settled = new Promise<{ status: number; nextOffset: number; bytesReceived: number }>(
        (resolve, reject) => {
          let session: number | null = null;
          let expectedSeq = 0;
          let bytesReceived = 0;
          let stallTimer: ReturnType<typeof setTimeout> | null = null;
          let settled = false;
          /** When this window last wrote a command (its read, then its abort). */
          let lastCommandAt = Date.now();
          /** The window's closing status frame, once it has come. */
          let closing: { status: number; nextOffset: number } | null = null;
          /** Ends the wait for an ACK still outstanding, or for an abort's end. */
          let waitTimer: ReturnType<typeof setTimeout> | null = null;
          let ackWatch: ((chunk: Uint8Array) => void) | null = null;
          /** How the abort was asked for, once it has been. */
          let aborting: 'signal' | 'call' | null = null;
          /** The abort's own ACK wait has settled (its ACK came, or it gave up). */
          let abortAnswered = false;
          /** A bad frame or a gap while aborting: no later block is delivered. */
          let deliveryStopped = false;
          /**
           * A frame failed its CRC while aborting. The SD lane then passes over
           * its bytes one at a time, and a payload byte can read as the start of
           * a message longer than anything still to come, which holds the
           * closing frame behind it. So the window no longer waits for that
           * frame: the abort's ACK, which the device sends after the frames it
           * had queued, ends it.
           */
          let closingMayBeLost = false;
          /** Callers of sdAbortTransfer waiting for this window to end. */
          const abortWaiters: Array<() => void> = [];

          const cleanup = (): void => {
            if (stallTimer) clearTimeout(stallTimer);
            if (waitTimer) clearTimeout(waitTimer);
            if (ackWatch) this._offTemp(ackWatch);
            ackWatch = null;
            this._sdFrameListener = null;
            this._sdCrcErrorListener = null;
            this._sdWindowFail = null;
            this._sdWindowAbort = null;
            opts.signal?.removeEventListener('abort', onAbort);
            for (const done of abortWaiters.splice(0)) done();
          };
          const fail = (err: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };
          const succeed = (status: number, nextOffset: number): void => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ status, nextOffset, bytesReceived });
          };
          const kickStall = (): void => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(
              () => fail(new Error(`SD read stalled (no frames for ${stallTimeoutMs} ms)`)),
              stallTimeoutMs,
            );
          };
          /** The window's result once it has ended, after an abort. */
          const endAborted = (): void => {
            if (aborting === 'signal') {
              fail(new DOMException('SD read aborted', 'AbortError'));
              return;
            }
            const held = offset + bytesReceived;
            const finished =
              closing !== null &&
              (closing.status === SD_XFER.EOF || closing.status === SD_XFER.WINDOW_COMPLETE) &&
              closing.nextOffset === held;
            succeed(finished && closing ? closing.status : SD_XFER.HOST_ABORT, held);
          };
          /** Ends the window if everything it waits for has come. */
          const settleIfDone = (): void => {
            if (settled) return;
            if (aborting) {
              if ((closing || closingMayBeLost) && abortAnswered && this._expectingAck === 0) {
                endAborted();
              }
              return;
            }
            if (closing && this._expectingAck === 0) succeed(closing.status, closing.nextOffset);
          };
          /** Watch the ACKs, and stop waiting `SD_ABORT_WAIT_MS` after the last command. */
          const awaitOutstanding = (): void => {
            if (!ackWatch) {
              ackWatch = (chunk) => {
                if (chunk.length === 1 && chunk[0] === OPCODES.ACK_COMMAND_PROCESSED) {
                  settleIfDone();
                }
              };
              this._onTemp(ackWatch);
            }
            if (waitTimer) clearTimeout(waitTimer);
            waitTimer = setTimeout(
              () => {
                if (aborting) endAborted();
                else if (closing) succeed(closing.status, closing.nextOffset);
              },
              Math.max(0, lastCommandAt + SD_ABORT_WAIT_MS - Date.now()),
            );
          };
          /** Send SD_TRANSFER_ABORT, once; resolves when the window has ended. */
          const abort = (how: 'signal' | 'call'): Promise<void> => {
            const ended = new Promise<void>((done) => {
              if (settled) done();
              else abortWaiters.push(done);
            });
            if (settled || aborting) return ended;
            aborting = how;
            if (closing) {
              // The device has finished the window: nothing to stop, only an
              // ACK still to wait for, as shimmer-host-core sends nothing then
              abortAnswered = true;
              settleIfDone();
              return ended;
            }
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = null;
            lastCommandAt = Date.now();
            awaitOutstanding();
            this._writeExpectingAck(buildAbortCmd(), SD_ABORT_WAIT_MS, link)
              .catch((e) => this._log('SD abort: no ACK', e))
              .finally(() => {
                abortAnswered = true;
                settleIfDone();
              });
            return ended;
          };
          const onAbort = (): void => {
            void abort('signal');
          };

          this._sdWindowFail = fail;
          this._sdWindowAbort = () => abort('call');
          this._sdCrcErrorListener = () => {
            if (aborting) {
              deliveryStopped = true;
              closingMayBeLost = true;
              settleIfDone();
              return;
            }
            fail(new Error('SD data frame failed CRC check'));
          };
          this._sdFrameListener = (frame) => {
            // Adopt the first session id that is not a leftover of the
            // previous window (late data frames or a SUPERSEDED/closing status
            // still draining from the firmware's TX ring). The tracker resets
            // on connect/disconnect; the residual 1-in-256 wrap collision
            // (new window randomly assigned the previous id) is recovered by
            // the stall watchdog + the caller's re-read retry, which advances
            // the firmware's session counter.
            if (session === null) {
              if (this._sdKnownSession !== null && frame.sessionId === this._sdKnownSession) return;
              session = frame.sessionId;
              this._sdKnownSession = frame.sessionId;
            }
            if (frame.sessionId !== session) return;
            if (closing) return;
            if (!aborting) kickStall();
            if (frame.kind === 'data') {
              if (deliveryStopped) return;
              if (frame.seq !== expectedSeq) {
                if (aborting) {
                  deliveryStopped = true;
                  return;
                }
                fail(
                  new Error(`SD block sequence gap (expected ${expectedSeq}, got ${frame.seq})`),
                );
                return;
              }
              expectedSeq++;
              try {
                opts.onBlock?.(frame.payload, offset + bytesReceived);
              } catch (e) {
                fail(e instanceof Error ? e : new Error(String(e)));
                return;
              }
              bytesReceived += frame.payload.length;
            } else {
              if (stallTimer) clearTimeout(stallTimer);
              stallTimer = null;
              closing = { status: frame.status, nextOffset: frame.nextOffset };
              settleIfDone();
              if (!settled && !aborting) awaitOutstanding();
            }
          };

          if (opts.signal) {
            if (opts.signal.aborted) {
              // Nothing sent yet, so nothing to stop
              fail(new DOMException('SD read aborted', 'AbortError'));
              return;
            }
            opts.signal.addEventListener('abort', onAbort, { once: true });
          }

          kickStall();
          lastCommandAt = Date.now();
          this._writeExpectingAck(buildReadCmd(path, offset, windowLen, blockLen), 3000)
            .then((ackRemainder) => {
              // The ACK can coalesce with the first data frame in one notification
              if (ackRemainder && ackRemainder.length) this._sdChunkHandler(ackRemainder);
              settleIfDone();
            })
            .catch((e) => {
              // Once aborting, the read's own outcome no longer decides anything
              if (aborting) settleIfDone();
              else fail(e instanceof Error ? e : new Error(String(e)));
            });
        },
      );
      return await this._settledOnLink(settled, link, 'SD data');
    } finally {
      this._sdRelease();
    }
  }
}
