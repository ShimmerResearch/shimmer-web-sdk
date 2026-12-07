import { BaseShimmerClient } from '../../core/BaseShimmerClient.js';
import { HandlerSet } from '../../core/handlerSet.js';
import { LinkGeneration, linkResetError } from '../../core/linkGeneration.js';
import { ObjectCluster } from '../../core/ObjectCluster.js';
import type { ShimmerClientOptions } from '../../core/types.js';
import type { ShimmerTransport, Unsubscribe } from '../../core/transport/types.js';
import { unnamedLink } from '../../core/transport/linkNoun.js';
import { drainByteStream, type DrainVerdict } from '../../core/framing.js';
import { OPCODES, BT_FEATURE, SHIMMER3_DEFAULTS } from './constants.js';
import type { TimestampFmt } from './constants.js';
import {} from '../shimmer3r/calibration.js';
import {
  parseKinematicCalibBlock,
  getGroupDefaults,
  getDefaultCalibration,
  type ImuFamily,
  type StreamingImuRanges,
  type InertialGroup,
  type KinematicCalibration,
  type CalibDump,
} from '../calibration/index.js';
import { CHANNEL_UNITS } from '../../core/units.js';
import { StreamTimeline, TICKS_PER_MS, type TimelineState } from '../../core/StreamTimeline.js';
import { SettlingHold } from '../../core/SettlingHold.js';
import { ArrivalLog } from '../../core/ArrivalLog.js';
import { UNIX_TIMESTAMP_NAME } from '../calibration/streamChannels.js';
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
  srReadBackError,
  type ShimmerSrBoard,
} from '../identity.js';
import { shimmer3ImuFamily, shimmer3ImuGenerationOfBoard } from './imu.js';
import { parseShimmer3StatusBytes, type Shimmer3DeviceStatus } from '../shimmer3r/protocol.js';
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
import { GyroOnTheFlyCal, gyroOnTheFlyInfo } from '../calibration/gyroOnTheFly.js';
import type { ExgBanks } from '../exg/knobs.js';
import { parsePressureCalibrationResponse, type PressureCalibration } from '../pressure/index.js';
import {
  resolveInfoMemLayout,
  INFOMEM_PAGE_SIZE,
  MAC_LENGTH,
  INVALID_MAC_IDS,
} from '../infomem/layout.js';
import {
  ACK,
  NACK,
  concatU8,
  u16le,
  u16be,
  u24le,
  u24be,
  sign16,
  sign24,
  interpretShimmer3InquiryResponse,
  shimmer3ImuRanges,
  parseShimmer3DeviceVersionResponse,
  parseShimmer3FwVersionResponse,
  shimmer3SupportsExg,
  deriveShimmer3FirmwareVersionCode,
  shimmer3UsesThreeByteTimestamp,
  shimmer3ControlMessageLength,
  shimmer3SupportsStatusRequest,
  shimmer3SupportsBatteryRequest,
  shimmer3SupportsRebootOnDisconnect,
  shimmer3RebootOnDisconnectRefusal,
  SHIMMER3_STATUS_PAYLOAD_BYTES,
  type Shimmer3InquiryResult,
  type Shimmer3StreamSchema,
  type Shimmer3DeviceVersion,
  type Shimmer3FwVersion,
} from './protocol.js';
import { samplingRateToDivisor } from './samplingRate.js';
import {
  EXG_BANK_LENGTH,
  EXG_CHIP1,
  EXG_CHIP2,
  buildGetExgRegsCommand,
  buildSetExgRegsCommand,
  decodeExgRegsResponse,
  exgBanksEqualIgnoringStatus,
  applyExgPreset,
  clearExgResolutionFlags,
  type ExgChipIndex,
  type ApplicableExgPreset,
  type ExgResolution,
} from '../exg/index.js';

/**
 * How long {@link Shimmer3Client.stopStreaming} waits for the stop's ACK before
 * it ends the stream without it, as Shimmer3RClient's stop does (DEV-1693).
 */
const STOP_ACK_MAX_MS = 3000;
/** How often that wait looks for a link reset. */
const STOP_ACK_POLL_MS = 50;

// ---------------------------------------------------------------------------
// Constructor options
// ---------------------------------------------------------------------------

export interface Shimmer3ClientOptions extends ShimmerClientOptions {
  /**
   * The RFCOMM/SPP byte pipe to the classic Shimmer3. **Required** — classic
   * Bluetooth is impossible in a browser, so unlike {@link Shimmer3RClient} this
   * client never builds a default transport. Supply one here or to
   * {@link Shimmer3Client.connect}.
   */
  transport?: ShimmerTransport;
  /**
   * Force a specific streaming timestamp width. When omitted the width is chosen
   * from the firmware version reported during the connect handshake (u24 for
   * firmware code ≥ 6, else u16 — ShimmerObject#updateTimestampByteLength).
   */
  timestampFmt?: TimestampFmt;
  /**
   * Send a best-effort STOP_STREAMING before the buffer-flush dummy read on
   * connect, so reconnecting to a device left mid-stream is clean. Default true.
   */
  stopStreamingOnConnect?: boolean;
  /**
   * IMU generation of the board. `'old'` = LSM303DLHC accel/mag + MPU9x50 gyro
   * (Shimmer3 SR<6); `'new'` = LSM303AHTR accel/mag (new-IMU boards). It
   * selects the default inertial calibration and, on an old-IMU board, decodes
   * the streamed mag big-endian (`SHIMMER3_OLD_IMU_MAG_FORMATS`).
   *
   * When omitted, the connect handshake decides it from the daughter-card id
   * on firmware code 5 and up, as the Java driver does
   * ({@link Shimmer3Client.readExpansionBoard}). Where the id is not read, or
   * the read fails, the default calibration is the old-IMU one, as before,
   * while the mag stays little-endian: a byte order is only flipped on a known
   * old-IMU board.
   */
  imuGeneration?: 'old' | 'new';
  /**
   * Emit calibrated (`'cal'`) inertial channel values alongside the raw ones.
   * Default true. Set false to keep the pre-calibration behaviour (raw only).
   */
  emitCalibratedInertial?: boolean;
}

// ---------------------------------------------------------------------------
// Shimmer3Client
// ---------------------------------------------------------------------------

/**
 * Client for the **Classic-Bluetooth (RFCOMM/SPP) Shimmer3**.
 *
 * Shimmer3 speaks the same LiteProtocol as the Shimmer3R (shared opcodes, sensor
 * bitmap, channel formats — all reused from `../shimmer3r/`), with two
 * differences this client owns:
 *
 * 1. **Unframed byte stream.** RFCOMM has no MTU and no message framing: bytes
 *    arrive split or coalesced arbitrarily. Rather than assume "one notification
 *    = one message" (as the BLE {@link Shimmer3RClient} does), this client
 *    accumulates inbound bytes and extracts complete control messages with a
 *    length-aware parser ({@link shimmer3ControlMessageLength}). This mirrors the
 *    Java driver's blocking `readBytes(n)` approach (ShimmerBluetooth) but as a
 *    non-blocking accumulator.
 * 2. **Inquiry-response layout.** Shimmer3's config word is 4 bytes vs
 *    Shimmer3R's 7 (see {@link interpretShimmer3InquiryResponse}).
 *
 * Transport injection is mandatory — `connect()` with no transport throws.
 *
 * @example
 * ```ts
 * const client = new Shimmer3Client({ transport: rfcommTransport });
 * client.onStatus = (m) => console.log(m);
 * await client.connect();               // handshake: flush → HW version → FW version
 * await client.setSamplingRate(51.2);
 * await client.setSensors(SensorBitmapShimmer3.SENSOR_GYRO);
 * await client.setGSRRange(2);
 * await client.startStreaming();
 * ```
 */
export class Shimmer3Client extends BaseShimmerClient {
  // Transport (byte pipe). Always injected — never built by this client.
  private _injectedTransport: ShimmerTransport | null = null;
  private _transport: ShimmerTransport | null = null;
  private _notifyUnsub: Unsubscribe | null = null;
  private _disconnectUnsub: Unsubscribe | null = null;

  // Protocol state
  private _rxBuf: Uint8Array = new Uint8Array(0);
  private readonly _temps = new HandlerSet<Uint8Array>((e) => this._log('temp handler error', e));
  private schema: Shimmer3StreamSchema | null = null;
  private _forceTimestampFmt: TimestampFmt | undefined;
  private _timestampFmt: TimestampFmt;
  private _stopStreamingOnConnect: boolean;
  private _streaming = false;
  private _streamStarting = false;
  private _lastTs = 0;
  /** Bumped once per inbound transport chunk — used for quiescence detection. */
  private _rxSeq = 0;
  /** While true, {@link _handleNotify} only accumulates; a drain loop owns `_rxBuf`. */
  private _drainingResidual = false;
  /**
   * STOP_STREAMING's ACK, while {@link stopStreaming} waits for it: `awaited`
   * from before the stop is written until the stream parser takes it at a
   * packet boundary (`taken`, which ends the stream there) or the cap ends the
   * wait (DEV-1693).
   */
  private _stopAck: 'none' | 'awaited' | 'taken' = 'none';
  /** Wakes {@link _awaitStopAck} once the stop's ACK has ended the stream. */
  private _stopAckWake: (() => void) | null = null;
  /**
   * Whether the stream buffer starts at a packet boundary: where the stream
   * started, or straight after a decoded packet or a reply taken there. Used
   * only to find a stop's ACK ({@link _parseStream}).
   */
  private _streamAtBoundary = false;
  /** Number of {@link _waitForResponse} calls currently awaiting an INQUIRY_RESPONSE. */
  private _awaitInq = 0;
  /**
   * Number of command handlers ({@link _waitForAck} / {@link _waitForResponse})
   * currently awaiting a response. Gates NACK framing in {@link _drainControl}
   * so a stray 0xFE arriving with no command in flight cannot fabricate a NACK.
   * Like `_awaitInq`, it counts the current link's waiters only.
   */
  private _awaitCmd = 0;
  /**
   * Which link the client is on. {@link _resetLinkProtocolState} moves it on
   * and fails every waiter registered for the old link. An operation captures
   * `_link.current` before its first write and passes it to each step, so a
   * drop strands the operation: it neither takes the next link's ACK or reply
   * nor goes on issuing commands over the next link.
   */
  private readonly _link = new LinkGeneration();

  /**
   * Whether the link in place is open: set once {@link connect}'s transport
   * has connected, cleared by every reset. A drop leaves the transport in
   * place for an explicit {@link disconnect}, so `_transport` alone said a
   * dropped link was still there, and a command issued before the next
   * `connect()` - from `onDisconnect`, say - took the new generation and was
   * written to the dead transport.
   */
  private _linkLive = false;
  /**
   * The chain the status and battery reads queue on, so they run one at a
   * time. See {@link _readInstream}.
   */
  private _instreamReads: Promise<unknown> = Promise.resolve();
  /**
   * True from just before a GET_STATUS is written until a status message
   * arrives or the read gives up. The status message that clears it is the
   * reply, which goes to {@link getStatus}'s caller. Any other status message
   * is a push, which goes to {@link onDeviceStatus}. Per link: cleared by
   * {@link _resetLinkProtocolState}.
   */
  private _statusReplyOwed = false;

  // Cached device info from the connect handshake
  deviceVersion: Shimmer3DeviceVersion | null = null;
  firmwareVersion: Shimmer3FwVersion | null = null;

  // Cached device configuration
  enabledSensors = 0x000000;
  samplingRateHz = 0;
  gsrRangeSetting = 0;
  ExpPower = 0;

  /** Inertial-sensor hardware ranges, refreshed from each inquiry's config word. */
  imuRanges: StreamingImuRanges = {
    lnAccel: 0, // Kionix KXRB LN accel is fixed-range on Shimmer3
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
   * This client does not decode the configuration, so a host that has read
   * it sets this from its derived sensors, with `isGyroOnTheFlyEnabled`.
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
  private _imuFamily: ImuFamily;
  /** `imuGeneration` as the caller gave it; it wins over a board read. */
  private readonly _imuGenerationOption: 'old' | 'new' | undefined;
  /** What {@link readExpansionBoard} found on this link, or null before it. */
  private _imuGenerationFromBoard: 'old' | 'new' | null = null;
  /**
   * The daughter-card id {@link readExpansionBoard} last read on this link, or
   * null when it has not been read or the id page is blank.
   */
  expansionBoard: ShimmerSrBoard | null = null;
  private _deviceCalibrations: Partial<Record<InertialGroup, KinematicCalibration>> = {};

  /**
   * Every usable block from a calibration dump, by group and range
   * ({@link applyCalibDump}).
   */
  private _dumpCalibrations: DumpCalibrationsByGroup = {};

  /**
   * Blocks fetched by {@link readCalibration}, with the range each was read at
   * — those commands answer for the configured range without saying which, so
   * a block stops applying once a range moves.
   */
  private _btCommandCalibrations: Partial<
    Record<InertialGroup, { cal: KinematicCalibration; range: number }>
  > = {};

  /** Both ExG chips' register banks, when read; `null` assumes chip defaults. */
  private _exgBanks: ExgBanks | null = null;

  /** Where {@link _exgBanks} came from, for {@link calibrationInfo}. */
  private _exgBanksSource: 'device' | 'infomem' | null = null;

  /** The fitted pressure part and its trim, or `null` when unread. */
  private _pressureCalibration: PressureCalibration | null = null;

  /**
   * Configured pressure oversampling, 0-3, from the inquiry's config word. The
   * BMP180 and BMP280 a Shimmer3 can carry both use it.
   */
  pressureOversampling = 0;

  /**
   * Unwraps the sample counter and, once anchored, places every sample on a
   * wall clock. The width follows the firmware: 16 bits — a 2-second wrap — on
   * anything older than LogAndStream 0.5.4.
   */
  private _timeline = new StreamTimeline({ timestampBits: 24 });

  /**
   * Holds a stream's first frames while an estimated anchor settles — the first
   * half-second after {@link getRtcTime} — and gives them out moved to the
   * fastest packet's placement (DEV-1646). Every other frame goes straight
   * through. See {@link SettlingHold}.
   */
  /** When each byte in {@link _rxBuf} arrived, so a packet is timed by its arrival. */
  private readonly _rxArrivals = new ArrivalLog();

  private _streamHold = new SettlingHold<ObjectCluster>(
    this._timeline,
    (oc, shiftMs) => this._giveStreamFrame(oc, shiftMs),
    { onError: (e) => this._log('onStreamFrame handler error (held frames)', e) },
  );

  /** Whether {@link startStreaming} reads the real-world clock first. */
  anchorStreamClock = true;

  /** Minimum valid GSR conductance in µS (below this, connectivity = "Disconnected"). */
  readonly LIMIT_MIN_VALID_USIEMENS = 0.03;

  // Callbacks
  onInquiry: ((info: Shimmer3InquiryResult) => void) | null = null;
  onExpPowerChanged: ((expPower: number) => void) | null = null;

  /**
   * Invoked for a STATUS_RESPONSE the host did not ask for. A Shimmer3 pushes
   * one when it is docked or undocked, and when sensing starts or stops for any
   * reason other than a host command, such as the button, the end of a trial,
   * or a low battery. This is how a host learns that the user pressed the
   * button or seated the sensor in its dock.
   *
   * The answer to a {@link getStatus} call is NOT delivered here, because that
   * would report every state twice.
   *
   * `usbPluggedIn` is always `null`. A Shimmer3 sends one status byte, and the
   * USB flag is the second byte, which only a Shimmer3R sends.
   *
   * **Only fires while idle.** Once streaming, every inbound byte belongs to
   * the stream parser, which cannot tell a push from sample bytes and skips it
   * while resynchronising. Do not rely on this callback to notice that a
   * recording stopped mid-stream. The one exception is a stop's tail: while
   * {@link stopStreaming} waits for its ACK, a push at a packet boundary is
   * reported, before the ACK or after it (DEV-1693).
   *
   * HARDWARE-VERIFY: exercised against a scripted device only. No Shimmer3 has
   * pushed a status to it.
   */
  onDeviceStatus: ((status: Shimmer3DeviceStatus) => void) | null = null;

  constructor(opts: Shimmer3ClientOptions = {}) {
    super(opts);
    this._injectedTransport = opts.transport ?? null;
    this._forceTimestampFmt = opts.timestampFmt;
    this._timestampFmt = opts.timestampFmt ?? SHIMMER3_DEFAULTS.TIMESTAMP_FMT;
    this._stopStreamingOnConnect = opts.stopStreamingOnConnect ?? true;
    this._imuGenerationOption = opts.imuGeneration;
    this._imuFamily = shimmer3ImuFamily(opts.imuGeneration ?? null);
    this.emitCalibratedInertial = opts.emitCalibratedInertial ?? true;
  }

  protected override _log(...args: unknown[]): void {
    if (this.debug) console.log('[Shimmer3]', ...args);
  }

  /**
   * The name the link reported, or `null` when it reported none. Never invented.
   *
   * An empty or whitespace name counts as none: a transport reporting `''` has
   * told us nothing, and both callers below need to agree on that.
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
    return this._reportedDeviceName() ?? 'Shimmer3';
  }

  /** The streaming timestamp width currently in effect. */
  get timestampFmt(): TimestampFmt {
    return this._timestampFmt;
  }

  // ---------------------------------------------------------------------------
  // Connection management + handshake
  // ---------------------------------------------------------------------------

  /**
   * Open the RFCOMM connection and run the classic-Shimmer3 connect handshake.
   *
   * A transport is REQUIRED (constructor option or this parameter): Web
   * Bluetooth cannot open an RFCOMM socket, so there is no default. In a browser
   * the working transport is a {@link WebSerialTransport} over the virtual COM
   * port the OS creates for a Shimmer paired over Classic Bluetooth. Calling
   * without one throws.
   *
   * Handshake (ported from ShimmerBluetooth#initialize → readShimmerVersionNew →
   * readFWVersion):
   *   1. best-effort STOP_STREAMING (safety on reconnect; opt-out via options),
   *   2. dummy GET_SAMPLING_RATE write + drain to flush the RFCOMM buffer,
   *   3. GET_DEVICE_VERSION_COMMAND (0x3F) → DEVICE_VERSION_RESPONSE (HW version),
   *   4. GET_FW_VERSION_COMMAND (0x2E) → FW_VERSION_RESPONSE (firmware version),
   *   5. on firmware code 5 and up, best effort, GET_DAUGHTER_CARD_ID_COMMAND
   *      (0x66) → DAUGHTER_CARD_ID_RESPONSE, which sets {@link imuGeneration}
   *      (ShimmerBluetooth.java:1606-1610; see {@link readExpansionBoard}),
   *   then the streaming timestamp width is derived from the firmware code.
   */
  override async connect(transport?: ShimmerTransport): Promise<void> {
    const t = transport ?? this._injectedTransport;
    if (!t) {
      throw new Error(
        'Shimmer3Client requires an injected transport: Web Bluetooth cannot open an ' +
          'RFCOMM/SPP socket. In a browser, pair the sensor over Classic Bluetooth and ' +
          'pass a WebSerialTransport over the COM port the OS creates for it ' +
          '(allowedBluetoothServiceClassIds: [SHIMMER3_SPP_UUID]); elsewhere pass any ' +
          'ShimmerTransport via the constructor ({ transport }) or connect(transport).',
      );
    }
    this._transport = t;
    /* Before anything is read over the new link: a command still waiting on
     * the previous one fails here, rather than take this link's ACK or reply. */
    this._resetLinkProtocolState();
    const link = this._link.current;
    /* The schema describes the old device's channel layout, and the settings
     * beside it were read from that device's config word: a reconnect -
     * possibly to a different sensor - inherits none of them until it
     * inquires. Same reset as Shimmer3RClient.connect. Nor its versions: a command
     * gated on them, run from a status callback before the handshake reads
     * the new device's, would be judged against the old one's, and a failed
     * handshake would leave them describing a device no longer connected. */
    this._resetInquiredConfig();
    this.deviceVersion = null;
    this.firmwareVersion = null;
    // Nor the old board's IMU generation.
    this._setBoard(null, null);
    /* And the previous transport's subscriptions go. After a drop nothing else
     * removes them, and a late notification or disconnect event from that
     * transport would be taken as this link's. */
    this._notifyUnsub?.();
    this._disconnectUnsub?.();
    this._armDisconnectNotification();
    this._notifyUnsub = t.onNotify(this._handleNotify);
    this._disconnectUnsub = t.onDisconnect(this._handleTransportDisconnect);

    this._emitStatus('Opening RFCOMM connection…');
    await t.connect();
    // Unless a disconnect or drop has already ended it during the await
    if (this._link.isCurrent(link)) this._linkLive = true;
    /* Same split as Shimmer3RClient: the name the link reported, and no
     * invented one where it reported none. `t` rather than `this._transport`,
     * so a disconnect() racing the await above cannot make this describe a
     * link other than the one it just opened. */
    this._emitStatus(`Connected: ${this._reportedDeviceName() ?? unnamedLink(t.kind)}`);

    await this._handshake(link);
  }

  /** @param link the link {@link connect} opened: every step runs on it alone. */
  private async _handshake(link: number): Promise<void> {
    /* The STOP and the dummy read are best effort, so their errors - a link
     * reset among them - are swallowed. The link is therefore checked before
     * each buffer flush: a handshake stranded by a drop must not empty the
     * next link's buffer, nor go on to ask the next device for its versions. */
    const gone = (): Error => new Error('The link was reset during the connect handshake');
    // 2) Flush the serial buffer with a dummy read (ShimmerBluetooth#dummyReadSamplingRate:
    //    "it actually acts to clear the write buffer"). A best-effort STOP first
    //    ensures a device left streaming from a previous session is quiesced.
    if (this._stopStreamingOnConnect) {
      try {
        await this._write(new Uint8Array([OPCODES.STOP_STREAMING_COMMAND]), link);
      } catch {
        /* ignore */
      }
    }
    this._link.throwIfReset(link, gone);
    this._rxBuf = new Uint8Array(0);
    this._emitStatus('Flushing RFCOMM buffer (dummy read)…');
    try {
      await this._write(new Uint8Array([OPCODES.GET_SAMPLING_RATE_COMMAND]), link);
    } catch {
      /* ignore */
    }
    // Fails at a reset, rather than flush the next link's buffer once it ends
    await this._link.run(
      link,
      () => new Promise<void>((r) => setTimeout(r, SHIMMER3_DEFAULTS.DUMMY_READ_DRAIN_MS)),
      gone,
    );
    this._rxBuf = new Uint8Array(0); // discard whatever the dummy read produced

    // 3) HW version. Responses may or may not be ACK-prefixed on classic firmware,
    //    so wait for the response opcode directly (any leading ACK is ignored).
    this._emitStatus('GET_DEVICE_VERSION → waiting for response…');
    await this._write(new Uint8Array([OPCODES.GET_DEVICE_VERSION_COMMAND]), link);
    const verBytes = await this._waitForResponse(
      OPCODES.DEVICE_VERSION_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );
    this.deviceVersion = parseShimmer3DeviceVersionResponse(verBytes);
    this._emitStatus(`HW version = ${this.deviceVersion.hardwareVersion}`);

    // 4) FW version.
    this._emitStatus('GET_FW_VERSION → waiting for response…');
    await this._write(new Uint8Array([OPCODES.GET_FW_VERSION_COMMAND]), link);
    const fwBytes = await this._waitForResponse(
      OPCODES.FW_VERSION_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );
    this.firmwareVersion = parseShimmer3FwVersionResponse(fwBytes);
    this._emitStatus(
      `FW version = ${this.firmwareVersion.major}.${this.firmwareVersion.minor}.${this.firmwareVersion.internal} (type ${this.firmwareVersion.firmwareIdentifier})`,
    );
    /* Each status line runs an application callback, which can end this link.
       The old device's firmware must not then set the next link's timestamp
       width, nor this connect() resolve as if it had succeeded. */
    this._link.throwIfReset(link, gone);
    const fw = this.firmwareVersion;

    /* 5) Daughter-card id, as the Java driver reads it here
     *    (ShimmerBluetooth.java:1606-1610): it decides the IMU generation, and
     *    so the old-IMU big-endian mag, before the host's first inquiry builds
     *    the schema. Best effort - a board that does not answer leaves the
     *    generation unknown (mag little-endian, as before this read existed)
     *    rather than fail the connect. A reset still fails it, as above. */
    if (deriveShimmer3FirmwareVersionCode(fw, this.deviceVersion.hardwareVersion) >= 5) {
      try {
        await this._readExpansionBoardOn(link);
      } catch (e) {
        this._link.throwIfReset(link, gone);
        this._setBoard(null, null);
        this._emitStatus(
          `Daughter-card id not read (${e instanceof Error ? e.message : String(e)}); ` +
            'IMU generation unknown.',
        );
        this._link.throwIfReset(link, gone);
      }
    }

    // Derive timestamp width from firmware unless the caller forced one.
    if (this._forceTimestampFmt === undefined) {
      this._timestampFmt = shimmer3UsesThreeByteTimestamp(fw) ? 'u24' : 'u16';
    }
    this._emitStatus(`Handshake complete (timestamp = ${this._timestampFmt}).`);
    this._link.throwIfReset(link, gone);
  }

  /**
   * Forget everything an inquiry set: the schema and every setting read from
   * the device's config word. They describe the device at the far end, so a
   * link to the next device - perhaps a different sensor - starts from the
   * declared defaults until it inquires. An inquiry stores them before its
   * status line and onInquiry run, so a reconnect made from either relies on
   * this too. Same reset as Shimmer3RClient's.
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
    /* The link ends first, and the transport closes after. Closing can take a
       while - a WebSerialTransport waits for its reader to cancel and its port
       to close - and until the link ended, the commands waiting on it stayed
       pending and new ones passed the live check and wrote to a closing port.
       Every reset happens before the await, so a connect() begun during it
       has nothing of its own cleared afterwards. */
    const t = this._transport;
    this._notifyUnsub?.();
    this._disconnectUnsub?.();
    this._notifyUnsub = this._disconnectUnsub = null;
    this._transport = null;
    this._resetLinkProtocolState();
    const ended = this._link.current;
    this._resetInquiredConfig();
    this._timeline.reset();
    try {
      await t?.disconnect();
    } catch {
      /* ignore */
    }
    // Not over a connect() begun meanwhile, which is not disconnected
    if (this._link.isCurrent(ended)) this._emitStatus('Disconnected');
  }

  /**
   * Protocol state that belongs to ONE link, cleared wherever a link ends or a
   * new one begins: {@link connect}, {@link disconnect} and
   * {@link _handleTransportDisconnect}.
   *
   * Last, it fails every command still waiting on the old link. Such a command
   * used to stay registered: every waiter sees every message, so on the next
   * link it took the first ACK or matching reply as its own, and an operation
   * stranded part-way - the connect handshake, a stop's drain - went on over
   * the next link.
   *
   * Failing the old link's commands here assumes nothing that answers them can
   * arrive over the next link, or nothing that the connect handshake's flush
   * does not discard. Run on hardware (bench-tools shimmer3-link-drop.mjs,
   * 2026-10-16): a Base6 reset dropped the link of a Shimmer3 on each shipped
   * radio (RN42 v4.77 and v6.15, RN4678 V1.00.5 and V1.23, LogAndStream
   * v1.01.006) with a command, a status read and a battery read stranded, and
   * the app's disconnect() and reconnect left nothing crossing over, 12 runs of
   * 12.
   *
   * HARDWARE-VERIFY: the reset reached from a transport-reported drop. Over a
   * Windows Bluetooth COM port the drop is never reported - writes still
   * succeed and the bridge sees no error - so that run reached this reset
   * through disconnect() alone. Web Serial in Chrome is untested.
   */
  private _resetLinkProtocolState(): void {
    /* Frames held while a Shimmer3's anchor settled came over this link and
       are real: they go out before the link's end is reported, placed by the
       fastest packet so far. A handler that ends the link from inside one
       stops the rest. */
    this._streamHold.release();
    // Whether the clock was ever set is the device's, and the next link may be another's
    this._timeline.setClockSet(null);
    this._rxBuf = new Uint8Array(0);
    this._streaming = false;
    this._streamStarting = false;
    this._stopAck = 'none';
    this._streamAtBoundary = false;
    /* A status or battery read stranded on the old link is failed below, and
     * owes nothing on the next: left set, this hid the next link's first
     * status push from onDeviceStatus. */
    this._statusReplyOwed = false;
    /* A residual drain belongs to the link it began on. Left set, it held back
     * every byte the next link delivered until that drain gave up. */
    this._drainingResidual = false;
    /* The gates count the current link's waiters. One stranded on the old link
     * kept a stray 0x02 or 0xFE framed on the next; the waiter is failed below,
     * and does not uncount what the next link has counted. */
    this._awaitInq = 0;
    this._awaitCmd = 0;
    this._linkLive = false;
    /* So does the device's calibration - its stored blocks, ExG banks and
       pressure trim. Cleared only by disconnect(), it was applied to the
       stream of whatever sensor a drop or a direct reconnect led to, even
       after that sensor's ranges were read. Same as Shimmer3RClient. */
    this._resetCalibrationState();
    this._link.reset();
  }

  /** Handle an unexpected transport disconnect (the link dropped under us). */
  private _handleTransportDisconnect = (reason?: Error): void => {
    /* The transport itself is left in place: this is a notification, and a
     * caller may still call disconnect() to tear down. The link's protocol
     * state goes, and every command still waiting on it fails. */
    this._resetLinkProtocolState();
    this._emitStatus('Device disconnected');
    this._emitDisconnect(reason);
  };

  // ---------------------------------------------------------------------------
  // Notify handler — accumulate + parse an UNFRAMED byte stream
  // ---------------------------------------------------------------------------

  private _handleNotify = (chunk: Uint8Array): void => {
    if (!chunk || chunk.length === 0) return;
    this._log('Notify len=', chunk.length, 'data=', chunk);
    this._rxSeq += 1; // for quiescence detection
    this._rxArrivals.append(chunk.length, Date.now(), this._rxBuf.length);
    this._rxBuf = concatU8(this._rxBuf, chunk);

    // While a residual-drain is in progress the drain loop owns the buffer:
    // just accumulate, so stale stream bytes never reach the control parser.
    if (this._drainingResidual) return;

    if (this._streaming) {
      this._parseStream();
    } else {
      this._drainControl();
    }
  };

  /**
   * Extract every complete control message currently buffered and dispatch each
   * to the temp handlers, then keep the incomplete tail for the next chunk. This
   * is what makes the unframed RFCOMM stream behave like framed BLE for the
   * ACK/response machinery below. A status push goes to {@link onDeviceStatus}
   * as well.
   */
  private _drainControl(): void {
    /* Dispatch each message as it is extracted, NOT in a batch afterwards: the
     * `_awaitInq`/`_awaitCmd` gates in _inspectControlHead are decremented
     * synchronously inside the waiter handlers that _emitTemp invokes. Draining
     * first and emitting later would inspect every head byte against the gate
     * state as it was before any response was delivered, so a stray 0x02 sharing
     * a read with a genuine INQUIRY_RESPONSE would still look awaited and get
     * framed - swallowing the ACK behind it.
     *
     * Bound to the link the bytes came over. A status push runs
     * onDeviceStatus synchronously, and a handler that disconnects or
     * reconnects resets the link mid-drain: the bytes still to come are the
     * old link's, so the drain stops there, and its remainder must not
     * overwrite the next link's buffer. */
    const link = this._link.current;
    const { rest } = drainByteStream(this._rxBuf, {
      messageLength: shimmer3ControlMessageLength,
      inspect: (buf) => (this._link.isCurrent(link) ? this._inspectControlHead(buf) : 'stop'),
      onMessage: (msg) => {
        this._emitTemp(msg);
        this._maybeEmitDeviceStatus(msg);
      },
      onDrop: (byte, reason) =>
        this._log(
          reason === 'resync'
            ? `resync: dropping unexpected control byte 0x${byte.toString(16)}`
            : `drainControl: dropping gated byte 0x${byte.toString(16)}`,
        ),
    });
    if (this._link.isCurrent(link)) this._rxBuf = rest;
  }

  /**
   * Gate the head byte before framing is attempted.
   *
   * Three bytes are only control traffic in the right context, and framing one
   * out of context would swallow the real control bytes behind it:
   *
   * - DATA_PACKET (0x00) while a stream is (about to be) live belongs to the
   *   stream parser — stop and leave it buffered.
   * - INQUIRY_RESPONSE (0x02) with no inquiry outstanding is a stray/stream
   *   byte; framing it would consume `9 + numChannels` bytes of garbage.
   * - NACK (0xFE) with no command outstanding is likewise dropped. This diverges
   *   from the Java driver (ShimmerObject processes every 0xFE unconditionally)
   *   but strictly reduces the risk of a leaked stream byte being read as a NACK.
   *   Defence-in-depth: a waiter only listens while it is counted in `_awaitCmd`,
   *   so an ungated stray 0xFE would emit to no listener anyway — this keeps that
   *   invariant explicit and survives refactors that add a longer-lived listener.
   */
  private _inspectControlHead(buf: Uint8Array): DrainVerdict {
    const head = buf[0];
    if ((this._streaming || this._streamStarting) && head === OPCODES.DATA_PACKET) return 'stop';
    if (head === OPCODES.INQUIRY_RESPONSE && this._awaitInq <= 0) return 'drop';
    if (head === NACK && this._awaitCmd <= 0) return 'drop';
    return 'frame';
  }

  // ---------------------------------------------------------------------------
  // Configuration commands
  // ---------------------------------------------------------------------------

  getEnabledSensors(): number {
    return this.enabledSensors;
  }

  getInternalExpPower(): number {
    return this.ExpPower;
  }

  /**
   * Enable sensors via a 24-bit bitmask (SET_SENSORS_COMMAND). Automatically
   * re-inquires after the ACK to rebuild the stream schema, matching
   * {@link Shimmer3RClient.setSensors}.
   */
  async setSensors(sensors: number): Promise<{ sensors: number; enabledSensors: number }> {
    return this._setSensors(sensors, this._link.current);
  }

  /**
   * {@link setSensors} on `link`, the link its operation began on: the
   * re-inquiry goes to the device that took the SET, or nowhere.
   */
  private async _setSensors(
    sensors: number,
    link: number,
  ): Promise<{ sensors: number; enabledSensors: number }> {
    if (!Number.isFinite(sensors)) throw new Error('sensors must be a finite number');
    if (!this._linkLive) throw new Error('Not connected');

    sensors = (sensors >>> 0) & 0xffffff;
    const cmd = new Uint8Array([
      OPCODES.SET_SENSORS_COMMAND,
      sensors & 0xff,
      (sensors >>> 8) & 0xff,
      (sensors >>> 16) & 0xff,
    ]);
    this._emitStatus(
      `SET_SENSORS → 0x${sensors.toString(16).toUpperCase().padStart(6, '0')} waiting for ACK…`,
    );
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    this._emitStatus('Sensors ACKed; re-inquiring to refresh schema…');

    try {
      const info = await this._inquiry(link);
      this.enabledSensors = info.schema.enabledSensors;
    } catch (err: unknown) {
      /* A reset is not a failed refresh: the schema held now is the next
         link's business, so fail the call rather than report it as set. */
      if (!this._link.isCurrent(link)) throw err;
      this._emitStatus(`Inquiry after setSensors failed: ${(err as Error).message}`);
    }
    return { sensors, enabledSensors: this.enabledSensors };
  }

  /**
   * Set the sampling rate (SET_SAMPLING_RATE_COMMAND). The firmware takes a
   * 16-bit divisor; this writes the one the Java driver writes for the rate
   * ({@link samplingRateToDivisor}, DEV-1631), so 100 Hz gives 327 and runs
   * at 100.21 Hz. `appliedHz` is the rate the device will sample at.
   */
  async setSamplingRate(
    rateHz: number,
  ): Promise<{ requestedHz: number; appliedHz: number; divisor: number }> {
    const link = this._link.current;
    if (!Number.isFinite(rateHz) || rateHz <= 0) {
      throw new Error('Sampling rate must be a positive number (Hz)');
    }
    if (!this._linkLive) throw new Error('Not connected');

    const divisor = samplingRateToDivisor(rateHz);
    const cmd = new Uint8Array([
      OPCODES.SET_SAMPLING_RATE_COMMAND,
      divisor & 0xff,
      (divisor >> 8) & 0xff,
    ]);
    this._emitStatus(`SET_SAMPLING_RATE → ${rateHz} Hz (divisor=${divisor}) waiting for ACK…`);
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    const appliedHz = 32768 / divisor;
    this.samplingRateHz = appliedHz;
    this._emitStatus(`Sampling rate ACKed. Applied ≈ ${appliedHz.toFixed(3)} Hz`);
    return { requestedHz: rateHz, appliedHz, divisor };
  }

  /**
   * Set the GSR measurement range (SET_GSR_RANGE_COMMAND).
   * @param gsrRange 0 = 8–63 kΩ, 1 = 63–220 kΩ, 2 = 220–680 kΩ, 3 = 680–4700 kΩ, 4 = Auto.
   */
  async setGSRRange(gsrRange: number): Promise<{ gsrRange: number }> {
    const link = this._link.current;
    if (!Number.isInteger(gsrRange) || gsrRange < 0 || gsrRange > 4) {
      throw new Error('gsrRange must be 0–4');
    }
    if (!this._linkLive) throw new Error('Not connected');

    const cmd = new Uint8Array([OPCODES.SET_GSR_RANGE_COMMAND, gsrRange & 0xff]);
    this._emitStatus('SET_GSR_RANGE → waiting for ACK…');
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    this.gsrRangeSetting = gsrRange;
    this._emitStatus('SET_GSR_RANGE (ACK received).');
    return { gsrRange };
  }

  /**
   * Control the internal expansion power rail (required for ExG/EMG/ECG).
   * @param expPower 0 = disable, 1 = enable.
   */
  async setInternalExpPower(expPower: 0 | 1): Promise<{ expPower: number }> {
    const link = this._link.current;
    if (expPower !== 0 && expPower !== 1) throw new Error('expPower must be 0 or 1');
    if (!this._linkLive) throw new Error('Not connected');

    const cmd = new Uint8Array([OPCODES.SET_INTERNAL_EXP_POWER_ENABLE_COMMAND, expPower]);
    this._emitStatus(`SET_INTERNAL_EXP_POWER → ${expPower ? 'ON' : 'OFF'} waiting for ACK…`);
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    this.ExpPower = expPower;
    try {
      this.onExpPowerChanged?.(expPower);
    } catch (e) {
      this._log('onExpPowerChanged handler error', e);
    }
    return { expPower };
  }

  // ---------------------------------------------------------------------------
  // ExG (ADS1292R) live configuration — GET / SET / preset apply
  //
  // The same LiteProtocol ExG command flow as Shimmer3R, ported from
  // ShimmerBluetooth.readEXGConfigurations / writeEXGConfiguration (:4014-4226)
  // and sharing the register codec and GET/SET framing in `../exg/`. Classic
  // Shimmer3 differs from the 3R in two respects: it writes the register banks
  // VERBATIM — the oversampling-ratio injection into REG1 is 3R-only, Java writes
  // reg[0] unchanged (:4224) — and its firmware range is wide enough that the
  // ExG command set has to be gated on the firmware version.
  // ---------------------------------------------------------------------------

  /**
   * Assert this device's firmware has the live ExG GET/SET commands, so an ExG
   * call on firmware without them fails immediately instead of hanging until the
   * response timeout. Applies the Java gate via {@link shimmer3SupportsExg}
   * (ShimmerBluetooth.java:4015,4026,4205,4223), which derives the firmware
   * version code from the parsed FW version plus the hardware id exactly as
   * ShimmerVerObject does. Old BtStream (code 1, or code 2 below internal 8) is
   * rejected up front.
   *
   * @throws Error when not connected, before the connect handshake has learned
   *   the versions, or on firmware without the ExG command set.
   */
  private _assertExgSupported(): void {
    if (!this._linkLive) throw new Error('Not connected');
    if (this.firmwareVersion == null || this.deviceVersion == null) {
      throw new Error('ExG requires a completed connect handshake (firmware version unknown)');
    }
    if (!shimmer3SupportsExg(this.firmwareVersion, this.deviceVersion.hardwareVersion)) {
      const { major, minor, internal } = this.firmwareVersion;
      const code = deriveShimmer3FirmwareVersionCode(
        this.firmwareVersion,
        this.deviceVersion.hardwareVersion,
      );
      throw new Error(
        `ExG register commands are not supported by this firmware ` +
          `(v${major}.${minor}.${internal}, firmware code ${code}). ` +
          `They need a firmware code of 3 or more — which every LogAndStream ` +
          `build, every Shimmer3R, BtStream 0.3.0 and later, and SDLog reach — ` +
          `or code 2 with an internal version of 8 or more (BtStream 0.2.8 to ` +
          `0.2.x).` +
          (code === -1
            ? ' A code of -1 means the reported version matched no known ' +
              'release, so it is refused whatever the firmware calls itself.'
            : ''),
      );
    }
  }

  /**
   * Read both ExG chips' 10-byte register banks (GET_EXG_REGS ×2 →
   * EXG_REGS_RESPONSE decode). Ported from
   * ShimmerBluetooth.readEXGConfigurations (:4014-4018): CHIP1 then CHIP2.
   *
   * @throws Error when the firmware lacks ExG support, when not connected, or
   *   while streaming (the control plane belongs to the stream parser then).
   */
  async readExgConfig(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<{ exg1: Uint8Array; exg2: Uint8Array }> {
    return this._readExgConfig(timeoutMs, this._link.current);
  }

  /** {@link readExgConfig} on `link`, the link its operation began on. */
  private async _readExgConfig(
    timeoutMs: number,
    link: number,
  ): Promise<{ exg1: Uint8Array; exg2: Uint8Array }> {
    this._assertExgSupported();
    if (this._streaming) throw new Error('Cannot read ExG registers while streaming');
    const exg1 = await this._readExgChip(EXG_CHIP1, timeoutMs, link);
    const exg2 = await this._readExgChip(EXG_CHIP2, timeoutMs, link);
    /* Cache for the streaming conversion: the millivolt factor needs the PGA
       gain and the reference voltage out of these registers. */
    this._exgBanks = { exg1, exg2 };
    this._exgBanksSource = 'device';
    return { exg1, exg2 };
  }

  // ---------------------------------------------------------------------------
  // Real-world clock
  // ---------------------------------------------------------------------------

  /**
   * True when this firmware serves the real-world-clock commands.
   *
   * The Java driver gates its own `readRealTimeClock` on LogAndStream with a
   * firmware version code of 6 or more (`ShimmerBluetooth.java:2847-2853`), and
   * this follows it. Older firmware answers nothing at all rather than NACKing,
   * so asking costs a timeout — worth avoiding when the version already says.
   */
  get supportsRealWorldClock(): boolean {
    if (this.firmwareVersion == null || this.deviceVersion == null) return false;
    return (
      deriveShimmer3FirmwareVersionCode(this.firmwareVersion, this.deviceVersion.hardwareVersion) >=
      6
    );
  }

  /**
   * Read the device's real-world clock (GET_RWC → RWC_RESPONSE).
   *
   * **What a Shimmer3's real-world clock is, and why it is not the stream's
   * timestamp.** The MSP430's counter cannot be set: it free-runs from boot.
   * Setting the clock stores an offset instead, and the reply to this command
   * is `rwcTimeDiff64 + RTC_get64()` — counter plus offset
   * (`Shimmer_Driver/5xx_HAL/hal_RTC.c:73-76,85`). The offset itself never goes
   * over Bluetooth, only into an SD-file header. So unlike a Shimmer3R, whose
   * packet timestamp is the low 24 bits of this very value, a Shimmer3 leaves a
   * host to estimate where the counter stood when the reply was composed. This
   * anchors the stream timeline accordingly — `rwc-estimated`, carrying half
   * the round trip as its uncertainty. Each stream after it is placed by its
   * packet with the least delay in the first half-second, so that much of it is
   * held and given out together (DEV-1646; `ESTIMATE_WINDOW_MS`).
   *
   * Run on real Shimmer3s on 1 Dec 2026 (DEV-1646, bench-tools
   * `shimmer/shimmer3-estimate-anchor.mjs`): B8B6 (RN42 v4.77, LogAndStream
   * v1.01.014), D1E8 (RN42 v6.15), 67A0 (RN4678 V1.00.5) and A615 (RN4678
   * V1.23), the last three on v1.01.013, over classic Bluetooth: twelve reads,
   * and twelve streams placed within their stated uncertainty. Until DEV-1135
   * this client's framer could not size
   * RWC_RESPONSE, so the call had never completed against a device before.
   *
   * @throws Error when not connected, while streaming, or when the firmware
   *   does not serve the command.
   */
  async getRtcTime(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<{ ticks: bigint; unixMs: number }> {
    if (!this._linkLive) throw new Error('Not connected');
    if (this._streaming) throw new Error('Cannot read the real-world clock while streaming');
    this._assertRwcSupported('read');

    const link = this._link.current;
    const hostBeforeMs = Date.now();
    await this._write(new Uint8Array([OPCODES.GET_RWC_COMMAND]), link);
    const rsp = await this._waitForResponse(OPCODES.RWC_RESPONSE, timeoutMs, link);
    if (rsp[0] !== OPCODES.RWC_RESPONSE || rsp.length < 9) {
      throw new Error(`Malformed RWC response (${rsp.length} bytes).`);
    }
    let ticks = 0n;
    for (let i = 8; i >= 1; i--) ticks = (ticks << 8n) | BigInt(rsp[i]);
    const hostAfterMs = Date.now();

    this._timeline.anchorToRwc(ticks, (hostBeforeMs + hostAfterMs) / 2, {
      rttMs: hostAfterMs - hostBeforeMs,
      // Never aligned on a Shimmer3: see the docblock above.
      aligned: false,
    });
    await this._learnClockSet(link);
    return { ticks, unixMs: Number(ticks) / TICKS_PER_MS };
  }

  /**
   * Read the status once a link, after a clock read, if no status has said
   * yet whether the clock was ever set: a clock never set anchors no stream,
   * which is then placed on this host's clock (see
   * `StreamTimeline.setClockSet`). Every status this link reports keeps it
   * current after that, and a clock write sets it.
   *
   * Best-effort: a read that fails leaves it unknown, and the clock read is
   * used, as it always was. shimmer-host-core reads the status in its
   * handshake for the same purpose.
   */
  private async _learnClockSet(link: number): Promise<void> {
    if (this._timeline.clockSet !== null || !this._link.isCurrent(link)) return;
    try {
      await this.getStatus();
    } catch (e) {
      this._log('getRtcTime: status not read; the clock read is used as it is', e);
    }
  }

  /**
   * Set the device's real-world clock (SET_RWC) to a Unix millisecond time,
   * encoded as 64-bit little-endian 32768 Hz ticks.
   *
   * A plain Unix epoch, as desktop Consensys and the dock driver both write.
   * The firmware stores it as an offset from its free-running counter, so the
   * stream's own timestamps do not move — but the mapping from them to wall
   * time does, which is why any existing anchor is dropped.
   */
  async setRtcTime(unixMs: number): Promise<void> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    if (!Number.isFinite(unixMs)) throw new Error('setRtcTime: unixMs must be a finite number.');
    this._assertRwcSupported('write');
    const cmd = new Uint8Array(9);
    cmd[0] = OPCODES.SET_RWC_COMMAND;
    cmd.set(msToRtcBytesLE(unixMs), 1);
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    this._timeline.clearAnchor();
    // Set now, whatever the last status said: a clock read after this anchors a stream.
    this._timeline.setClockSet(true);
    this._emitStatus('RWC set');
  }

  private _assertRwcSupported(verb: 'read' | 'write'): void {
    if (this.supportsRealWorldClock) return;
    if (this.firmwareVersion == null || this.deviceVersion == null) {
      throw new Error(
        `Cannot ${verb} the real-world clock before the handshake has read the ` +
          'firmware and device versions.',
      );
    }
    const { major, minor, internal } = this.firmwareVersion;
    throw new Error(
      `This firmware does not serve the real-world-clock commands ` +
        `(v${major}.${minor}.${internal}). They need a firmware version code of 6 ` +
        'or more — LogAndStream 0.5.0 and later.',
    );
  }

  /** Where the streamed wall-clock times come from, and how well. */
  get timelineState(): TimelineState {
    return this._timeline.state;
  }

  /**
   * Get the stream timeline ready, and anchor it if asked. See
   * `Shimmer3RClient._prepareStreamTimeline`; a Shimmer3's anchor is always the
   * estimated kind.
   */
  private _prepareStreamTimeline(): void {
    // The width is a firmware property the handshake has established by now:
    // 16 bits, wrapping every 2 s, on anything older than LogAndStream 0.5.4.
    this._timeline.setTimestampBits(this._timestampFmt === 'u16' ? 16 : 24);
    /* And the rate, which sizes the reorder window: eight sample periods is
       what separates a pair of packets delivered out of order from a dropout
       that happens to span the counter's wrap point. Without it the window
       falls back to an eighth of the modulo, which on the 16-bit counter is
       0.25 s and reads an ordinary 1.8 s gap as a reorder. Zero means the
       inquiry has not run, and `null` says so rather than passing it on. */
    this._timeline.setSamplingRateHz(this.samplingRateHz > 0 ? this.samplingRateHz : null);
    // Nothing is held by now - a stop gives held frames out - but never across a reset.
    this._streamHold.release();
    this._timeline.reset();
    /* The on-the-fly gyro window is round(fs) samples, sized when a stream
       starts (Java's initializeAlgorithms). What it already holds is kept, as
       DescriptiveStatistics.setWindowSize keeps it. */
    this._gyroOnTheFly.setSamplingRate(this.samplingRateHz);
    if (!this.anchorStreamClock || this._timeline.hasAnchorRequest) return;
    /* This host's clock, the Consensys method. No round trip is spent here —
       see `Shimmer3RClient._prepareStreamTimeline` for why. A host wanting the
       sensor's own clock as the reference calls {@link getRtcTime} once, which
       needs LogAndStream 0.5.0 or later ({@link supportsRealWorldClock}). */
    this._timeline.anchorToHost(Date.now());
    this._emitStatus(
      "Stream clock anchored to this host's clock" +
        (this.supportsRealWorldClock
          ? ". Read the sensor's real-world clock (getRtcTime) for times taken from the sensor itself."
          : ' — this firmware has no real-world clock.'),
    );
  }

  /**
   * Read the fitted pressure sensor's identity and factory trim, so PRESSURE and
   * TEMPERATURE can be streamed in kPa and °C.
   *
   * The modern command is `GET_PRESSURE_CALIBRATION_COEFFICIENTS` (0xA7),
   * answering `[0xA6][1 + n][sensorId][coeffs]`. A classic Shimmer3 running
   * older LogAndStream firmware serves only the two legacy commands instead —
   * `0xA0 → 0x9F` (BMP280, 24 bytes) and `0x59 → 0x58` (BMP180, 22 bytes) — and
   * that firmware has **no NACK at all**, so an unsupported command produces
   * silence rather than a refusal
   * (`ccs_workspace/FW_Shimmer3/LogAndStream/main.c`, whose command switch has
   * no `sendNack`). Both legacy paths are therefore tried after the modern one,
   * and the part they name is inferred from which answered — with one trap
   * handled in the parser: asked for BMP180 coefficients on a BMP280 board,
   * that firmware answers a full-length block of `0x01` filler rather than
   * declining, and compensating against it would yield a confident, wrong
   * pressure.
   *
   * **A refusal is not an error**: the channels stream raw-only and this
   * returns `null`, having said so through {@link onStatus}.
   *
   * @throws Error only when not connected.
   */
  async readPressureCalibration(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<PressureCalibration | null> {
    if (!this._linkLive) throw new Error('Not connected');
    if (this._streaming) throw new Error('Cannot read the pressure calibration while streaming');

    const attempts: Array<{ cmd: number; resp: number; label: string; legacy: 0 | 1 | null }> = [
      {
        cmd: OPCODES.GET_PRESSURE_CALIBRATION_COEFFICIENTS_COMMAND,
        resp: OPCODES.PRESSURE_CALIBRATION_COEFFICIENTS_RESPONSE,
        label: 'GET_PRESSURE_CALIBRATION_COEFFICIENTS (0xA7)',
        legacy: null,
      },
      {
        cmd: OPCODES.GET_BMP280_CALIBRATION_COEFFICIENTS_COMMAND,
        resp: OPCODES.BMP280_CALIBRATION_COEFFICIENTS_RESPONSE,
        label: 'GET_BMP280_CALIBRATION_COEFFICIENTS (0xA0)',
        legacy: 1,
      },
      {
        cmd: OPCODES.GET_BMP180_CALIBRATION_COEFFICIENTS_COMMAND,
        resp: OPCODES.BMP180_CALIBRATION_COEFFICIENTS_RESPONSE,
        label: 'GET_BMP180_CALIBRATION_COEFFICIENTS (0x59)',
        legacy: 0,
      },
    ];

    const link = this._link.current;
    for (const attempt of attempts) {
      try {
        await this._write(new Uint8Array([attempt.cmd]), link);
        const frame = await this._waitForResponse(attempt.resp, timeoutMs, link);
        /* The modern reply is length-prefixed and self-describing; the legacy
           ones are a bare fixed-length block, so the sensor id has to come from
           which command answered. */
        const payload =
          attempt.legacy === null
            ? frame.subarray(2)
            : Uint8Array.from([attempt.legacy, ...frame.subarray(1)]);
        const calibration = parsePressureCalibrationResponse(payload);
        this._pressureCalibration = calibration;
        this._emitStatus(
          calibration.calibrated
            ? `Pressure sensor ${calibration.sensor}: coefficients loaded.`
            : `Pressure sensor ${calibration.sensor} returned a blank coefficient block; ` +
                'PRESSURE and TEMPERATURE stream raw-only.',
        );
        if (calibration.calibrated) return calibration;
        // A blank block means this was the wrong command for the fitted part;
        // keep trying the others rather than settling for it.
      } catch {
        /* A reset under the read says nothing about the firmware, and the
           calibration held now, if any, is the next device's: leave both it
           and the status line alone, and ask the next device nothing. */
        if (!this._link.isCurrent(link)) return null;
        /* No answer, or an answer that was not what it claimed. Try the next. */
      }
    }

    this._pressureCalibration = null;
    this._emitStatus(
      'No pressure calibration is available from this firmware, so PRESSURE and ' +
        'TEMPERATURE stream raw-only.',
    );
    return null;
  }

  private async _readExgChip(
    chip: ExgChipIndex,
    timeoutMs: number,
    link: number,
  ): Promise<Uint8Array> {
    // GET is ACK-then-response, and _waitForResponse already tolerates the
    // optional ACK prefix (as inquiry() relies on), so register for the response
    // directly instead of awaiting the ACK first — no race if the device
    // coalesces the two into one RFCOMM chunk.
    await this._write(buildGetExgRegsCommand(chip), link);
    const frame = await this._waitForResponse(OPCODES.EXG_REGS_RESPONSE, timeoutMs, link);
    return decodeExgRegsResponse(frame);
  }

  /**
   * Write both ExG chips' 10-byte register banks (SET_EXG_REGS ×2), then read
   * them back and verify. The banks go out as given but for CONFIG2 bit 4
   * (VREF_4V), which is always sent clear: the 4.033 V reference needs a 5 V
   * analog supply that no Shimmer board has (TI SBAS502C, section 8.3.6;
   * DEV-1692), as the Java driver's `writeEXGConfiguration` does. The
   * oversampling-ratio injection is Shimmer3R-only.
   *
   * WRITE-SAFETY DEVIATION FROM JAVA: Java applies SET_EXG_REGS immediately and
   * does not verify, relying on a timeout→disconnect failsafe
   * (ShimmerBluetooth.java:4212-4216). The safer flow is ported instead: SET →
   * await ACK → GET read-back → compare, ignoring only the read-only REG8 status
   * byte → throw on mismatch.
   *
   * @throws Error when unsupported, not connected, streaming, or on a mismatch.
   * @throws RangeError when either bank is not exactly 10 bytes.
   */
  async writeExgConfig(exg1: Uint8Array, exg2: Uint8Array): Promise<void> {
    return this._writeExgConfig(exg1, exg2, this._link.current);
  }

  /**
   * {@link writeExgConfig} on `link`, the link its operation began on. Both
   * banks and the read-back go to one device: chip 2's bank must not go to
   * whatever replaced it, nor the replacement's registers pass the verify.
   */
  private async _writeExgConfig(exg1: Uint8Array, exg2: Uint8Array, link: number): Promise<void> {
    this._assertExgSupported();
    if (this._streaming) throw new Error('Cannot write ExG registers while streaming');
    if (exg1.length !== EXG_BANK_LENGTH || exg2.length !== EXG_BANK_LENGTH) {
      throw new RangeError(
        `ExG register banks must be exactly ${EXG_BANK_LENGTH} bytes each, got ${exg1.length}/${exg2.length}.`,
      );
    }

    const b1 = clearExgVref4V(new Uint8Array(exg1));
    const b2 = clearExgVref4V(new Uint8Array(exg2));
    await this._writeExpectingAck(
      buildSetExgRegsCommand(EXG_CHIP1, b1),
      SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS,
      link,
    );
    await this._writeExpectingAck(
      buildSetExgRegsCommand(EXG_CHIP2, b2),
      SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS,
      link,
    );

    const readBack = await this._readExgConfig(SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS, link);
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
   * Apply an ExG preset live: derive the register banks and the enabled-sensors
   * bitmap from the current inquiry state via the codec's `applyExgPreset`, write
   * the registers, then set the enabled sensors LAST — the desktop flow marks
   * `writeEnabledSensors(...)` "this should always be the last command"
   * (ShimmerBluetooth.java:2732,2735) and runs `writeEXGConfiguration()` earlier
   * (:2670).
   *
   * The device's own hardware version is passed through, so the joined-clock bit
   * follows `ShimmerVerObject.isSupportedExgChipClocksJoined` (:712-723) rather
   * than being forced on: a classic Shimmer3 keeps whatever bit it already had
   * (its unified-ExG board revision is not knowable from the hardware id), while
   * a Shimmer3R always gets it set.
   */
  async applyExgPresetLive(preset: ApplicableExgPreset, resolution: ExgResolution): Promise<void> {
    this._assertExgSupported();
    if (this._streaming) throw new Error('Cannot configure ExG while streaming');
    // Every step on one link: a preset half-applied must not finish on the next device
    const link = this._link.current;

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
      this._emitStatus("ExG preset 'off' applied (ExG chips disabled). Schema updated.");
      return;
    }

    const current = await this._readExgConfig(SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS, link);
    const result = applyExgPreset(
      {
        exg1: current.exg1,
        exg2: current.exg2,
        enabledSensors: this.enabledSensors,
        samplingRateHz: this.samplingRateHz,
        hardwareVersion: this.deviceVersion?.hardwareVersion,
        // Decides chip 1's oscillator-clock bit the Java way when the board has
        // been read; without it the bit the device already holds is kept.
        expansionBoard: this.expansionBoard,
      },
      preset,
      resolution,
    );

    await this._writeExgConfig(result.exg1, result.exg2, link);
    // Enabled sensors last; setSensors re-inquires and refreshes the schema.
    await this._setSensors(result.enabledSensors, link);
    this._emitStatus(`ExG preset '${preset}' (${resolution}) applied. Schema updated.`);
  }

  // ---------------------------------------------------------------------------
  // Inquiry
  // ---------------------------------------------------------------------------

  /**
   * Send INQUIRY_COMMAND and parse the (Shimmer3-layout) response, building the
   * stream schema. Tolerant of an optional leading ACK before the response.
   */
  async inquiry(): Promise<Shimmer3InquiryResult> {
    return this._inquiry(this._link.current);
  }

  /** {@link inquiry} on `link`, the link its operation began on. */
  private async _inquiry(link: number): Promise<Shimmer3InquiryResult> {
    if (!this._linkLive) throw new Error('Not connected');
    this._emitStatus('INQUIRY → waiting for response…');
    await this._write(new Uint8Array([OPCODES.INQUIRY_COMMAND]), link);
    const rsp = await this._waitForResponse(
      OPCODES.INQUIRY_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );
    // A channel ID this SDK cannot describe has to reach the host, not just the
    // schema: its width was guessed, so every later channel in the frame may be
    // decoding from the wrong offset (see `buildShimmer3Schema`).
    const info = interpretShimmer3InquiryResponse(
      rsp,
      this._timestampFmt,
      (m) => this._emitStatus(`⚠️ ${m}`),
      this.imuGeneration,
    );
    /* Each status line runs an application callback, which can end the link.
       The old device's inquiry must not then overwrite the next device's
       schema and settings, nor be returned as if it were current. */
    const gone = (): Error => linkResetError('the inquiry to be applied');
    this._link.throwIfReset(link, gone);
    this.schema = info.schema;
    this.samplingRateHz = info.samplingRateHz;
    this.enabledSensors = info.schema.enabledSensors;
    this.gsrRangeSetting = info.gsrRange;
    this.ExpPower = info.internalExpPower;
    // Inertial ranges from the config word: WR accel (LSM303), MPU gyro and
    // LSM303 mag. LN accel (Kionix) is fixed-range → 0. `Shimmer3RClient`
    // reads a Shimmer3's the same way.
    this.imuRanges = shimmer3ImuRanges(info.configByte0);
    this.pressureOversampling = info.pressureResolution;
    // The ranges just moved, so re-pick which stored block applies to each group.
    this._reselectDeviceCalibrations();
    this._emitStatus(
      `Inquiry: ${info.numChannels} ch, ${info.samplingRateHz.toFixed(2)} Hz, ` +
        `sensors=0x${info.schema.enabledSensors.toString(16).toUpperCase()}`,
    );
    try {
      this.onInquiry?.(info);
    } catch (e) {
      this._log('onInquiry handler error', e);
    }
    this._link.throwIfReset(link, gone);
    return info;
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
   * ({@link shimmer3SupportsRebootOnDisconnect}). On older firmware this
   * throws without sending anything. Firmware that has SET_FEATURE but not
   * this feature would NACK it, and firmware older than SET_FEATURE would run
   * the bytes as commands and ACK them.
   */
  async setRebootOnDisconnect(enabled: boolean): Promise<void> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    const fw = this.firmwareVersion;
    const hw = this.deviceVersion?.hardwareVersion;
    if (fw == null || hw == null || !shimmer3SupportsRebootOnDisconnect(fw, hw)) {
      throw new Error(shimmer3RebootOnDisconnectRefusal(fw));
    }
    this._emitStatus(`SET_FEATURE reboot-on-disconnect=${enabled ? 1 : 0} → waiting for ACK…`);
    await this._writeExpectingAck(
      new Uint8Array([OPCODES.SET_FEATURE, BT_FEATURE.REBOOT_ON_DISCONNECT, enabled ? 1 : 0]),
      SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS,
      link,
    );
    this._emitStatus(`Reboot-on-disconnect ${enabled ? 'armed' : 'cleared'}`);
  }

  // ---------------------------------------------------------------------------
  // Device status and battery
  //
  // Both replies come behind the 0x8A (INSTREAM_CMD_RESPONSE) prefix, which
  // `shimmer3ControlMessageLength` sizes by the byte after it. The status also
  // arrives unasked: see onDeviceStatus.
  // ---------------------------------------------------------------------------

  /**
   * Ask what the sensor is doing: docked, sensing, SD logging, streaming, SD
   * card present, RTC set, SD error, red LED (GET_STATUS_COMMAND 0x72 →
   * `[ACK][0x8A][0x71][status0]`).
   *
   * An inquiry reports the configuration. Only the status says whether a
   * recording is actually running, whether the clock has been set since the
   * sensor last lost power, or whether the firmware failed to open its SD file.
   *
   * `usbPluggedIn` is always `null`. A Shimmer3 sends one status byte, and the
   * USB flag is the second byte, which only a Shimmer3R sends.
   *
   * Calls made together run one after another, each with its own round trip,
   * so every caller gets a reply to its own request.
   *
   * HARDWARE-VERIFY: exercised against a scripted device only. No Shimmer3 has
   * answered it.
   *
   * @throws Error when not connected, while streaming (the stream parser owns
   *   every byte then), on firmware without the command, on timeout, or when
   *   the link closes before the reply arrives.
   */
  async getStatus(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<Shimmer3DeviceStatus> {
    const rsp = await this._readInstream('status', timeoutMs);
    const status = parseShimmer3StatusBytes(rsp.subarray(2, 2 + SHIMMER3_STATUS_PAYLOAD_BYTES));
    // A clock never set anchors no stream (StreamTimeline.setClockSet)
    this._timeline.setClockSet(status.rtcSet);
    this._emitStatus(
      `Status: docked=${status.docked} sensing=${status.sensing} ` +
        `logging=${status.sdLogging} streaming=${status.streaming} ` +
        `sdPresent=${status.sdPresent} rtcSet=${status.rtcSet}`,
    );
    return status;
  }

  /**
   * Read the battery voltage and charger state (GET_VBATT_COMMAND 0x95 →
   * `[ACK][0x8A][0x94][raw x3]`).
   *
   * The three bytes are the firmware's battery record: a 12-bit ADC reading,
   * little-endian, then the charger's STAT1 and STAT2 bits in bits 6 and 7.
   * Every Shimmer3 release sends it that way. It is the same record the dock
   * UART carries, so {@link parseBatteryStatus} decodes it, with the same
   * voltage curve and the same refusal to give a percentage for a reading out
   * of range.
   *
   * Calls made together run one after another, as {@link getStatus}'s do.
   *
   * HARDWARE-VERIFY: exercised against a scripted device only. No Shimmer3 has
   * answered it.
   *
   * @throws Error when not connected, while streaming, on firmware without the
   *   command, on timeout, or when the link closes before the reply arrives.
   */
  async getBattery(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<WiredBatteryStatus> {
    const rsp = await this._readInstream('battery', timeoutMs);
    const batt = parseBatteryStatus(rsp.subarray(2, 5));
    const pct = batt.percentage === null ? 'n/a' : `${batt.percentage.toFixed(1)}%`;
    this._emitStatus(
      `Battery: ${batt.voltage.toFixed(3)} V (${pct}), charger ${batt.chargingStatus}`,
    );
    return batt;
  }

  /**
   * Write GET_STATUS or GET_VBATT and return its reply, `[0x8A][0x71|0x94][…]`.
   *
   * - **One at a time.** Every waiter sees every message. Two reads in flight
   *   together would both take the first reply, and the second reply would
   *   then reach nobody, or be reported as a push. Queued on
   *   {@link _instreamReads}, each reply has exactly one waiter.
   * - **Waiter first.** The waiter is registered before the write, so a reply
   *   that lands while the write is still being awaited is not lost.
   * - **Bound to the link it was asked on.** The link is captured when the
   *   read is called, not when its turn comes, so a read queued behind another
   *   when the link goes fails at its turn instead of asking the next device.
   *   The reset of {@link disconnect} and of a transport drop fails the read
   *   in flight at once, so it cannot take the next link's status as its
   *   reply, and a reply that settles in the same turn as the drop does not
   *   reach the caller.
   *
   * The connection, streaming and firmware checks run when the read's turn
   * comes, not when it is queued, because any of them can change in between.
   */
  private _readInstream(what: 'status' | 'battery', timeoutMs: number): Promise<Uint8Array> {
    const [command, subOpcode, label] =
      what === 'status'
        ? [OPCODES.GET_STATUS_COMMAND, OPCODES.STATUS_RESPONSE, 'GET_STATUS']
        : [OPCODES.GET_VBATT_COMMAND, OPCODES.VBATT_RESPONSE, 'GET_VBATT'];
    const link = this._link.current;
    const read = async (): Promise<Uint8Array> => {
      this._link.throwIfReset(link, () => linkResetError(`the ${what} read's turn`));
      if (!this._linkLive) throw new Error('Not connected');
      if (this._streaming) throw new Error(`Cannot read the ${what} while streaming`);
      this._assertRequestSupported(what);
      // Only for a write that fails: a link reset fails the wait by itself.
      const abort = new AbortController();
      if (what === 'status') this._statusReplyOwed = true;
      try {
        this._emitStatus(`${label} → waiting for response…`);
        const reply = this._waitForResponse(OPCODES.INSTREAM_CMD_RESPONSE, timeoutMs, link, {
          subOpcode,
          signal: abort.signal,
        });
        try {
          await this._write(new Uint8Array([command]), link);
        } catch (e) {
          // Nothing will answer a command that never went out: stop waiting
          // now rather than at the timeout, and report the write's failure.
          reply.catch(() => undefined);
          abort.abort();
          throw e;
        }
        return await reply;
      } finally {
        // Answered, timed out or cancelled: no reply is owed any more - on
        // this link. A reset has already cleared it, and the next link's
        // state is not this read's to touch.
        if (this._link.isCurrent(link)) this._statusReplyOwed = false;
      }
    };
    const result = this._instreamReads.then(read);
    this._instreamReads = result.catch(() => undefined);
    return result;
  }

  /**
   * Refuse a status or battery read on firmware that does not serve it,
   * before anything is written. That firmware sends no answer, so asking would
   * cost the whole response timeout. The gates are the Java driver's: see
   * {@link shimmer3SupportsStatusRequest} and
   * {@link shimmer3SupportsBatteryRequest}.
   */
  private _assertRequestSupported(what: 'status' | 'battery'): void {
    const fw = this.firmwareVersion;
    const hw = this.deviceVersion?.hardwareVersion;
    if (fw == null || hw === undefined) {
      throw new Error(
        `Cannot read the ${what} before the handshake has read the firmware and ` +
          'device versions.',
      );
    }
    const supported =
      what === 'status'
        ? shimmer3SupportsStatusRequest(fw, hw)
        : shimmer3SupportsBatteryRequest(fw, hw);
    if (supported) return;
    throw new Error(
      `This firmware does not serve the ${what} command ` +
        `(v${fw.major}.${fw.minor}.${fw.internal}, firmware type ${fw.firmwareIdentifier}). ` +
        `It needs LogAndStream ${what === 'status' ? '0.5.2' : '0.5.9'} or later, ` +
        'or BtStream 0.8.1 or later.',
    );
  }

  /**
   * Report a STATUS_RESPONSE that nobody asked for on {@link onDeviceStatus}.
   *
   * This runs on control-plane messages only, so a push that lands mid-stream
   * is lost to the stream parser instead, as {@link onDeviceStatus} says. The
   * framer has already sized the message, so it is never short.
   *
   * While a GET_STATUS reply is owed, the next status message is taken as that
   * reply, and every other status message as a push. A push and a reply are
   * byte-for-byte identical. So a push that lands between a GET_STATUS and its
   * reply is taken for the reply, and the reply is then reported as the push.
   * Both carry the sensor's current state.
   *
   * The ACK that the firmware puts in front of a push arrives as a message of
   * its own. A command waiting for its ACK at that moment takes this one as its
   * own, and its real ACK then arrives with nothing waiting for it. Framing the
   * pair as one message would not prevent that, because the two bytes can
   * arrive in separate reads.
   */
  private _maybeEmitDeviceStatus(msg: Uint8Array): void {
    if (msg[0] !== OPCODES.INSTREAM_CMD_RESPONSE || msg[1] !== OPCODES.STATUS_RESPONSE) return;
    const status = parseShimmer3StatusBytes(msg.subarray(2, 2 + SHIMMER3_STATUS_PAYLOAD_BYTES));
    // A push says whether the clock is set as well as a read does
    this._timeline.setClockSet(status.rtcSet);
    // Somebody's answer, not news: getStatus reports it to its own caller.
    // Cleared here, as the reply goes past, so that a push right behind it in
    // the same read is still reported.
    if (this._statusReplyOwed) {
      this._statusReplyOwed = false;
      return;
    }
    if (!this.onDeviceStatus) return;
    try {
      this.onDeviceStatus(status);
    } catch (e) {
      // `drainByteStream`'s onMessage must not throw (core/framing.ts).
      this._log('onDeviceStatus handler error', e);
    }
  }

  // ---------------------------------------------------------------------------
  // Daughter-card (expansion board) id and EEPROM memory
  // ---------------------------------------------------------------------------

  /**
   * The board's IMU generation as this client will decode it: the
   * `imuGeneration` option when given, else what {@link readExpansionBoard}
   * found, else null (unknown).
   */
  get imuGeneration(): 'old' | 'new' | null {
    return this._imuGenerationOption ?? this._imuGenerationFromBoard;
  }

  private _setBoard(board: ShimmerSrBoard | null, fromBoard: 'old' | 'new' | null): void {
    this.expansionBoard = board;
    this._imuGenerationFromBoard = fromBoard;
    this._imuFamily = shimmer3ImuFamily(this.imuGeneration);
  }

  /**
   * Read the daughter-card id — `{boardId, boardRev, specialRev}`, the first
   * three bytes of the id page (GET_DAUGHTER_CARD_ID_COMMAND 0x66 →
   * `[0x65][length][bytes…]`) — and, unless the `imuGeneration` option was
   * given, take the board's IMU generation from it.
   *
   * The Java driver reads this while connecting, on firmware code 5 and up
   * (`ShimmerBluetooth.java:1606-1610`), and decides old- or new-IMU from it
   * (`isSupportedNewImuSensors`; here `sdlog/header.ts` `isNewImuSensors`, the
   * rule the SD-log decoder uses). On an old-IMU board that sets the mag
   * channels big-endian and selects the old-IMU default calibration. Call it
   * before {@link inquiry}: the schema is built from the generation known when
   * the inquiry is answered.
   *
   * Returns null when the page is blank (all 0x00 or all 0xFF), and the IMU
   * generation is then old, as Java's is for a board it cannot identify.
   *
   * The connect handshake already calls this on firmware code 5 and up, so a
   * host needs it only to re-read the board, or on older firmware.
   *
   * Run on the bench (21 Oct 2026, LogAndStream v1.01.006/v1.01.007) through
   * the connect handshake on one Shimmer3 per shipped radio: RN42 v6.15
   * (SR48-3-0, new IMU), RN4678 V1.23 (SR49-3-1, new), RN4678 V1.00.5
   * (SR31-9-1, new) and RN42 v4.77 (blank id page, so old IMU, whose mag then
   * decoded correctly big-endian). 26 connects reached the read and 24
   * answered it. The other two, on the RN4678 V1.23, timed out on a link that
   * then failed its inquiry too, and the connect still succeeded with the
   * generation unknown, as intended. No board with a real old-IMU id (such as
   * SR31-4) has been read.
   */
  async readExpansionBoard(): Promise<ShimmerSrBoard | null> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    return this._readExpansionBoardOn(link);
  }

  /** {@link readExpansionBoard} on `link`: also run by the connect handshake. */
  private async _readExpansionBoardOn(link: number): Promise<ShimmerSrBoard | null> {
    this._emitStatus('GET_DAUGHTER_CARD_ID → waiting for RSP…');
    await this._write(new Uint8Array([OPCODES.GET_DAUGHTER_CARD_ID_COMMAND, 3, 0]), link);
    const rsp = await this._waitForResponse(
      OPCODES.DAUGHTER_CARD_ID_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );
    // [0x65][length][id bytes…]
    const off = rsp[0] === OPCODES.DAUGHTER_CARD_ID_RESPONSE ? 2 : 1;
    if (rsp.length < off + 3) {
      throw new Error(
        `Daughter-card id read returned ${Math.max(0, rsp.length - off)} of 3 bytes.`,
      );
    }
    const board = parseExpansionBoard(rsp.subarray(off, off + 3));
    this._link.throwIfReset(link, () => linkResetError('the daughter-card id to be applied'));
    const newImu =
      shimmer3ImuGenerationOfBoard(this.deviceVersion?.hardwareVersion ?? 3, board) === 'new';
    this._setBoard(board, newImu ? 'new' : 'old');
    this._emitStatus(
      `Daughter card ${board ? `SR${board.boardId}-${board.boardRev}-${board.specialRev}` : 'id page is blank'}` +
        ` → ${newImu ? 'new' : 'old'} IMU` +
        (this._imuGenerationOption !== undefined
          ? ` (imuGeneration option '${this._imuGenerationOption}' kept)`
          : ''),
    );
    return board;
  }

  /**
   * Program the daughter-card id — the board's SR identity — and read it back.
   *
   * Writes the whole 16-byte identity page, `[boardId, boardRev, specialRev,
   * 0xFF × 13]` ({@link buildShimmerSrIdPage}, the page Consensys writes), with
   * SET_DAUGHTER_CARD_ID_COMMAND (0x64, `[0x64][16][offset 0][page…]` → ACK;
   * log-and-stream-common `Comms/shimmer_bt_uart.c`). Then
   * {@link readExpansionBoard} reads it back, which also takes the new board's
   * IMU generation into this client, and a read-back that differs from what
   * was written throws: the firmware acknowledges an out-of-range write
   * without writing anything, so the ACK alone proves nothing.
   *
   * The sensor keeps what it decided from the old board at boot (its sensors,
   * its pressure chip, whether ExG is fitted) until it restarts, so have it
   * rebooted before it is used as the new board.
   *
   * Refused while streaming here, and by the firmware while it is sensing.
   *
   * HARDWARE-VERIFY: follows the firmware source; no Shimmer3 has been
   * reprogrammed over this client yet.
   */
  async writeExpansionBoard(board: ShimmerSrBoard): Promise<ShimmerSrBoard> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    if (this._streaming) throw new Error('Cannot program the SR number while streaming');
    const page = buildShimmerSrIdPage(board);
    const code = formatShimmerSrCode(board);
    this._emitStatus(`SET_DAUGHTER_CARD_ID ${code} → waiting for ACK…`);
    const cmd = new Uint8Array(3 + page.length);
    cmd[0] = OPCODES.SET_DAUGHTER_CARD_ID_COMMAND;
    cmd[1] = page.length;
    cmd[2] = 0;
    cmd.set(page, 3);
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    const readBack = await this._readExpansionBoardOn(link);
    if (!readBack || !isSameShimmerSrBoard(readBack, board)) {
      throw srReadBackError(board, readBack);
    }
    this._emitStatus(`SR number programmed: ${code}`);
    return readBack;
  }

  /**
   * Read from the daughter-card EEPROM memory. `offset` is a HOST offset —
   * firmware maps it past the first (HW details) EEPROM page, so host offsets
   * 0..2031 cover absolute EEPROM bytes 16..2047.
   */
  async readDaughterCardMem(offset: number, length: number): Promise<Uint8Array> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    if (!Number.isInteger(offset) || offset < 0 || offset > 2031) {
      throw new Error('Daughter-card mem offset must be an integer in 0..2031.');
    }
    if (!Number.isInteger(length) || length < 1 || length > 128 || offset + length > 2032) {
      throw new Error('Daughter-card mem read must be 1..128 bytes within 0..2031.');
    }

    this._emitStatus(`GET_DAUGHTER_CARD_MEM ${length}B @ ${offset} → waiting for RSP…`);
    const cmd = new Uint8Array([
      OPCODES.GET_DAUGHTER_CARD_MEM_COMMAND,
      length & 0xff,
      offset & 0xff,
      (offset >> 8) & 0xff,
    ]);
    await this._write(cmd, link);
    const rsp = await this._waitForResponse(
      OPCODES.DAUGHTER_CARD_MEM_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );

    /* Response is [DAUGHTER_CARD_MEM_RSP][length][data...]; the opcode and
     * length bytes are skipped when present and consistent. */
    let off = 0;
    if (rsp[off] === OPCODES.DAUGHTER_CARD_MEM_RESPONSE) off++;
    if (rsp.length > off && rsp[off] === length && rsp.length >= off + 1 + length) off++;

    const data = rsp.slice(off, off + length);
    if (data.length < length) {
      throw new Error(`Daughter-card mem read returned ${data.length} of ${length} bytes.`);
    }
    return data;
  }

  /**
   * Read the device configuration memory (InfoMem) via GET_INFOMEM_COMMAND.
   *
   * `address` is a **wire** address, not an index into the 384-byte InfoMem
   * image: older firmware addresses the D/C/B pages at 0x1800/0x1880/0x1900
   * while newer firmware and all Shimmer3Rs use a flat 0/128/256. Use
   * {@link resolveInfoMemLayout} to pick the right page base for the connected
   * device — {@link getMacAddress} shows the pattern. Max 128 bytes per read
   * (one page), which the firmware enforces too.
   */
  async readInfoMem(address: number, length: number): Promise<Uint8Array> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
      throw new Error('InfoMem address must be an integer in 0..65535.');
    }
    if (!Number.isInteger(length) || length < 1 || length > 128) {
      throw new Error('InfoMem read length must be an integer in 1..128.');
    }
    /* One read must stay inside one page, or the firmware returns
     * page-boundary-dependent junk for the overhang. Every page base is
     * 128-aligned in both addressing modes (legacy 0x1800/0x1880/0x1900 and
     * flat 0/128/256), so the offset within the page is just address % 128
     * regardless of which mode the connected firmware uses. */
    if ((address % INFOMEM_PAGE_SIZE) + length > INFOMEM_PAGE_SIZE) {
      throw new Error(
        `InfoMem read ${length}B @ ${address} crosses a ${INFOMEM_PAGE_SIZE}-byte page ` +
          'boundary; split it into one read per page.',
      );
    }

    this._emitStatus(`GET_INFOMEM ${length}B @ ${address} → waiting for RSP…`);
    const cmd = new Uint8Array([
      OPCODES.GET_INFOMEM_COMMAND,
      length & 0xff,
      address & 0xff,
      (address >> 8) & 0xff,
    ]);
    await this._write(cmd, link);
    const rsp = await this._waitForResponse(
      OPCODES.INFOMEM_RESPONSE,
      SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
      link,
    );

    /* Response is [INFOMEM_RSP][length][data...]; the opcode and length bytes
     * are skipped when present and consistent. No reassembly needed — the
     * byte-stream framer already delivers the whole response as one message. */
    let off = 0;
    if (rsp[off] === OPCODES.INFOMEM_RESPONSE) off++;
    if (rsp.length > off && rsp[off] === length && rsp.length >= off + 1 + length) off++;

    const data = rsp.slice(off, off + length);
    if (data.length < length) {
      throw new Error(`InfoMem read returned ${data.length} of ${length} bytes.`);
    }
    return data;
  }

  /**
   * Read the device's Bluetooth MAC as a 12-char uppercase hex string.
   *
   * The MAC lives in InfoMem rather than behind a command of its own, so this
   * resolves the layout for the connected device first: `idxMacAddress` (224) is
   * an index into the InfoMem image, which only equals the wire address on
   * firmware that uses flat page addressing. Older firmware needs the C-page
   * base instead, hence the page/offset split below.
   *
   * Requires a completed {@link connect} handshake — the layout depends on the
   * hardware and firmware version it reads.
   */
  async getMacAddress(): Promise<string> {
    const fw = this.firmwareVersion;
    const hw = this.deviceVersion?.hardwareVersion;
    if (!fw || hw === undefined) {
      throw new Error('getMacAddress requires a completed connect handshake.');
    }

    const layout = resolveInfoMemLayout({
      hardwareVersion: hw,
      firmwareId: fw.firmwareIdentifier,
      firmwareVersion: { major: fw.major, minor: fw.minor, internal: fw.internal },
    });
    const pageBases = [layout.addrD, layout.addrC, layout.addrB];
    const page = Math.floor(layout.idxMacAddress / INFOMEM_PAGE_SIZE);
    const address = pageBases[page] + (layout.idxMacAddress % INFOMEM_PAGE_SIZE);

    const bytes = await this.readInfoMem(address, MAC_LENGTH);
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

  /**
   * Write to the daughter-card EEPROM memory. `offset` is a HOST offset (see
   * {@link readDaughterCardMem}). Max 128 bytes per write.
   */
  async writeDaughterCardMem(offset: number, data: Uint8Array): Promise<void> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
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
    await this._writeExpectingAck(cmd, SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS, link);
    this._emitStatus('Daughter-card mem write ACKed');
  }

  // ---------------------------------------------------------------------------
  // Streaming
  // ---------------------------------------------------------------------------

  override async startStreaming(): Promise<void> {
    const link = this._link.current;
    if (!this._linkLive) throw new Error('Not connected');
    /* Both status lines run onStatus, which can end the link: the timeline
       is the next link's then, and must not be prepared for this start. */
    const gone = (): Error => linkResetError('the stream to start');
    if (!this.schema) this._emitStatus('Starting stream without schema (not recommended).');
    this._link.throwIfReset(link, gone);
    this._prepareStreamTimeline();
    this._link.throwIfReset(link, gone);
    // Stale buffered bytes (e.g. residual post-stop stream data) would desync
    // the ACK wait for START — drain to quiescence and discard them first. A
    // clean state (empty buffer) skips this entirely.
    if (this._rxBuf.length > 0) {
      this._drainingResidual = true;
      try {
        await this._drainQuiescent(300, 2000, link);
      } finally {
        // Not across a link reset, which has cleared it: the flag is the next link's now
        if (this._link.isCurrent(link)) this._drainingResidual = false;
      }
      // Nor go on to discard the next link's bytes and start its stream
      this._link.throwIfReset(link, () => linkResetError('the residual stream to drain'));
      this._log('start: discarded', this._rxBuf.length, 'stale byte(s) pre-START');
      this._rxBuf = new Uint8Array(0);
    }
    this._streamStarting = true;
    this._lastTs = 0;
    this._emitStatus('START_STREAMING → waiting for ACK…');
    try {
      await this._writeExpectingAck(
        new Uint8Array([OPCODES.START_STREAMING_COMMAND]),
        SHIMMER3_DEFAULTS.ACK_TIMEOUT_MS,
        link,
      );
    } catch (e) {
      // Not across a link reset, which has cleared it: it is the next link's now
      if (this._link.isCurrent(link)) this._streamStarting = false;
      throw e;
    }
    this._streaming = true;
    this._streamStarting = false;
    // The control drain stopped at the first packet's preamble: a boundary
    this._streamAtBoundary = true;
    this._stopAck = 'none';
    // Bytes that arrived after the ACK are the first data — parse them now.
    this._parseStream();
    // onStreamFrame may have ended the link: a stream that has gone is not started
    this._link.throwIfReset(link, gone);
    this._emitStatus('START_STREAMING ACK received; frames should follow.');
    this._link.throwIfReset(link, gone);
  }

  /**
   * Stop streaming (STOP_STREAMING_COMMAND 0x20).
   *
   * In-flight stream packets keep arriving for hundreds of ms after the stop.
   * Flipping to control mode at once would let them hit {@link _drainControl},
   * where a stray 0xFE fabricates a NACK and a stray 0x02 swallows real bytes,
   * ACKs included. So the stream parser keeps the tail until the stop's own
   * ACK, which it takes at a packet boundary: the stream ends there, and what
   * follows the ACK goes to the control plane (DEV-1693). A status push at a
   * boundary in that tail is reported, whether before the ACK or after it, and
   * its leading ACK is never taken for the stop's. With no ACK found within
   * {@link STOP_ACK_MAX_MS}, the stream ends then and the rest is discarded.
   * shimmer-host-core's framer takes a stop's ACK the same way. Until 0.5.45
   * the tail ran until the link had been quiet for 300 ms instead, so a stop
   * always took at least that long, and the last packet, with no preamble
   * behind it, was discarded.
   *
   * Not streaming (quiescing a device left streaming unattended, say), the
   * bytes are only accumulated until the link has been quiet for 300 ms, and
   * then discarded, as before.
   *
   * None of it once the link has been reset, before the wait or during it: the
   * reset has already left the stream and emptied the buffer, and what arrives
   * from then on is the next link's to parse.
   *
   * HARDWARE-VERIFY: the stop's ACK ending the stream has been run against a
   * scripted device only. No Shimmer3 has been stopped against it, over
   * classic Bluetooth or BLE.
   */
  override async stopStreaming(): Promise<void> {
    const link = this._link.current;
    const streaming = this._streaming;
    this._emitStatus(
      streaming
        ? 'STOP_STREAMING → sending; the stream ends at its ACK…'
        : 'STOP_STREAMING → sending, then draining residual stream…',
    );
    // Before the write, so an ACK that lands while it is awaited is looked for
    if (streaming) this._stopAck = 'awaited';
    try {
      await this._write(new Uint8Array([OPCODES.STOP_STREAMING_COMMAND]), link);
    } catch (err: unknown) {
      this._emitStatus(`STOP_STREAMING write failed: ${(err as Error).message}`);
    }
    if (!this._link.isCurrent(link)) return;
    this._streamStarting = false;
    if (streaming) {
      try {
        await this._awaitStopAck(link);
      } finally {
        // Not across a link reset, which has cleared it for the next link already
        if (this._link.isCurrent(link)) this._stopAck = 'none';
      }
      if (!this._link.isCurrent(link)) return;
      if (!this._streaming) {
        // Its ACK ended the stream (_endStreamAtStopAck)
        this._emitStatus('Streaming stopped.');
        return;
      }
      this._log('stop: no ACK for the stop after', STOP_ACK_MAX_MS, 'ms; ending the stream');
    } else {
      this._drainingResidual = true;
      try {
        await this._drainQuiescent(300, 3000, link);
      } finally {
        if (this._link.isCurrent(link)) this._drainingResidual = false;
      }
      if (!this._link.isCurrent(link)) return;
    }
    if (this._rxBuf.length) {
      this._log('stop drain: discarding', this._rxBuf.length, 'residual byte(s)');
    }
    /* A stream stopped inside its first half-second still gives out what it
       held, before it is reported stopped. */
    this._streamHold.release();
    if (!this._link.isCurrent(link)) return;
    this._streaming = false;
    this._rxBuf = new Uint8Array(0);
    this._emitStatus('Streaming stopped.');
  }

  /**
   * Resolve once the stop's ACK has ended the stream ({@link _endStreamAtStopAck}),
   * after {@link STOP_ACK_MAX_MS} without it, or once `link` has been reset.
   */
  private async _awaitStopAck(link: number): Promise<void> {
    const start = Date.now();
    const acked = new Promise<void>((resolve) => {
      this._stopAckWake = resolve;
    });
    try {
      while (
        this._link.isCurrent(link) &&
        this._streaming &&
        Date.now() - start < STOP_ACK_MAX_MS
      ) {
        await Promise.race([acked, new Promise<void>((r) => setTimeout(r, STOP_ACK_POLL_MS))]);
      }
    } finally {
      this._stopAckWake = null;
    }
  }

  /**
   * End the stream at the stop's ACK, which {@link _parseStream} has just taken
   * at a packet boundary, and give what came after it to the control plane: the
   * stream ended with the ACK, so those bytes are replies, such as a status
   * push. Then wake {@link _awaitStopAck}.
   */
  private _endStreamAtStopAck(): void {
    const link = this._link.current;
    this._stopAck = 'none';
    // A stream stopped inside its first half-second still gives out what it held
    this._streamHold.release();
    if (!this._link.isCurrent(link)) return;
    this._streaming = false;
    this._log(
      this._rxBuf.length
        ? `stop: its ACK ended the stream; ${this._rxBuf.length} byte(s) after it go to the control plane`
        : 'stop: its ACK ended the stream',
    );
    if (this._rxBuf.length) this._drainControl();
    const wake = this._stopAckWake;
    this._stopAckWake = null;
    wake?.();
  }

  /**
   * Resolve once no bytes have arrived for `quietMs` (checked every 50 ms via
   * the `_rxSeq` counter bumped in {@link _handleNotify}), or `maxMs` overall,
   * or once `link` has been reset: the bytes arriving after that are the next
   * link's, and they would keep a drain of the old one going.
   *
   * Used where no stream is being parsed: before a start, and for a stop sent
   * with no stream running. A running stream's stop ends at its ACK instead
   * ({@link stopStreaming}).
   *
   * HEURISTIC (hardware QA, please probe): with nothing parsing the bytes, the
   * end of a stray stream can only be judged by the link going quiet, so the
   * 300 ms quiet window / 3 s cap are tuned guesses, not protocol guarantees.
   * Too short and a late residual frame leaks into the next command's control
   * parsing; too long and the caller stalls. Values may need adjusting against
   * real BT latency/buffering.
   */
  private async _drainQuiescent(quietMs: number, maxMs: number, link: number): Promise<void> {
    const start = Date.now();
    let lastSeq = this._rxSeq;
    let quietSince = Date.now();
    for (;;) {
      await new Promise<void>((r) => setTimeout(r, 50));
      if (!this._link.isCurrent(link)) return;
      if (this._rxSeq !== lastSeq) {
        lastSeq = this._rxSeq;
        quietSince = Date.now();
      }
      if (Date.now() - quietSince >= quietMs) return;
      if (Date.now() - start >= maxMs) {
        this._log('drainQuiescent: max wait reached with pipe still active');
        return;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stream frame parser (schema-driven; double-preamble resync)
  // ---------------------------------------------------------------------------
  //
  // Minimal v1 parser — the streaming data path is a later phase, but building a
  // working parser here proves the schema and keeps streaming from being
  // precluded. The frame layout (0x00 preamble + timestamp + channels) is
  // identical to Shimmer3R (ShimmerObject#interpretDataPacketFormat), so this
  // follows the same double-preamble sync as Shimmer3RClient.

  private _parseStream(): void {
    const sch = this.schema;
    // With no schema, packets cannot be framed: only a stop's ACK before any is found
    if (!sch && this._stopAck !== 'awaited') return;
    /* onStreamFrame runs synchronously, and a handler that disconnects or
       reconnects resets the link between frames. What is left is the old
       link's: decode none of it, and leave the next link's buffer alone. */
    const link = this._link.current;
    const preamble = sch?.dataPreambleByte ?? 0;
    const frameBytes = sch ? sch.frameBytes >>> 0 : 0;
    const tsBytes = sch?.timestampFmt === 'u16' ? 2 : 3;

    let buf = this._rxBuf;
    for (;;) {
      /* A stop's tail (DEV-1693). While the stop waits for its ACK, an ACK at
         a packet boundary is that ACK, or the prefix of a status push,
         [ACK][0x8A][0x71][status], which is reported and never taken for it.
         An ACK that ends what has arrived is the stop's, without waiting for
         the byte after it: the stream ends at the stop's ACK, so what follows
         is the control plane's. shimmer-host-core's framer does the same. */
      const stopTail = this._stopAck === 'awaited' && this._streamAtBoundary;
      if (stopTail && buf.length > 0 && buf[0] === ACK) {
        if (buf.length >= 2 && buf[1] === OPCODES.INSTREAM_CMD_RESPONSE) {
          if (buf.length < 3) break;
          if (buf[2] !== OPCODES.STATUS_RESPONSE) {
            // An in-stream reply nothing asked for: resync past it
            buf = buf.subarray(1);
            this._streamAtBoundary = false;
            continue;
          }
          const pushBytes = 3 + SHIMMER3_STATUS_PAYLOAD_BYTES;
          if (buf.length < pushBytes) break;
          // The frames held while the anchor settles came before it, and go out first
          this._streamHold.release();
          if (!this._link.isCurrent(link)) return;
          this._maybeEmitDeviceStatus(buf.subarray(1, pushBytes));
          if (!this._link.isCurrent(link)) return;
          buf = buf.subarray(pushBytes);
          continue;
        }
        buf = buf.subarray(1);
        this._stopAck = 'taken';
        break;
      }
      if (!sch) break;
      /* A packet at a boundary with an ACK behind it, in a stop's tail: the ACK
         says where the packet ends, so it is taken without the next preamble,
         which may never come. Until 0.5.45 the last packet was discarded. */
      const endsAtAck = stopTail && buf.length > frameBytes && buf[frameBytes] === ACK;
      if (buf.length < frameBytes * 2 && !endsAtAck) break;
      if (buf[0] === preamble && (buf[frameBytes] === preamble || endsAtAck)) {
        try {
          const frame = buf.subarray(0, frameBytes);
          let cursor = 1;
          const oc = new ObjectCluster(this._deviceId());
          const ts = tsBytes === 2 ? u16le(frame, cursor) : u24le(frame, cursor);
          cursor += tsBytes;
          oc.add('TIMESTAMP', ts, CHANNEL_UNITS.TICKS, 'raw');
          /* Unwrap the counter — every 2 s on older firmware, every 512 s on
             newer — and place it on a wall clock when anchored. */
          /* Decoded now, but it arrived with the read that carried its last
             byte, up to a sample period ago: a packet is decoded only once
             the next one's preamble is in. A Shimmer3's estimated anchor
             judges delay by the arrival (DEV-1646). */
          const now = Date.now();
          const arrival = this._rxArrivals.at(buf.length, frameBytes - 1) ?? now;
          const stamped = this._timeline.stamp(ts, now, arrival);
          oc.timestampValid = !stamped.invalid;
          oc.add('TIMESTAMP', stamped.deviceMs, CHANNEL_UNITS.MILLISECONDS, 'cal');
          if (stamped.unixMs !== null) {
            oc.add(UNIX_TIMESTAMP_NAME, stamped.unixMs, CHANNEL_UNITS.MILLISECONDS, 'cal');
          }

          for (const f of sch.fields) {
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
                const raw12 = ((frame[cursor] & 0xff) << 4) | ((frame[cursor + 1] & 0xff) >> 4);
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

          this._lastTs = ts;
          this._calibrateData(oc);
          // Held, while a Shimmer3's estimated anchor settles; otherwise given out now.
          this._streamHold.offer(oc, stamped);
          if (!this._link.isCurrent(link)) return;
          buf = buf.subarray(frameBytes);
          this._streamAtBoundary = true;
        } catch (e) {
          // A handler that ended the link and then threw: the rest is the old link's too
          if (!this._link.isCurrent(link)) return;
          this._log('frame decode error → sliding 1 byte', (e as Error).message);
          buf = buf.subarray(1);
          this._streamAtBoundary = false;
        }
        continue;
      }
      buf = buf.subarray(1); // resync
      this._streamAtBoundary = false;
    }
    this._rxBuf = buf.length ? new Uint8Array(buf) : new Uint8Array(0);
    if (this._stopAck === 'taken') this._endStreamAtStopAck();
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
    const link = this._link.current;
    if (shiftMs !== 0) {
      const unix = oc.get(UNIX_TIMESTAMP_NAME, 'cal');
      if (unix) unix.value += shiftMs;
    }
    this.onStreamFrame?.(oc);
    return this._link.isCurrent(link);
  }

  /** The calibration state one decoded frame is converted against. */
  private _streamCalibrationState(): StreamCalibrationState {
    return {
      generation: 'shimmer3',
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
   * Add a calibrated field, with a unit, for every channel this SDK can
   * convert — the same registry the Shimmer3R client uses
   * (`devices/calibration/streamChannels.ts`), so the two platforms cannot
   * drift apart on a formula.
   */
  private _calibrateData(oc: ObjectCluster): void {
    calibrateStreamFrame(oc, this._streamCalibrationState());
  }

  /** Forget everything read off the device about how to calibrate it. */
  private _resetCalibrationState(): void {
    this._deviceCalibrations = {};
    this._dumpCalibrations = {};
    this._btCommandCalibrations = {};
    this._exgBanks = null;
    this._exgBanksSource = null;
    this._pressureCalibration = null;
    this._staleLnAccelWarned = false;
    // Its estimates are of the old device's gyro, against the old calibration.
    this._gyroOnTheFly.reset();
  }

  /** Whether this link has already warned of a stale LN accel record (DEV-1528). */
  private _staleLnAccelWarned = false;

  /**
   * True when the low-noise accel is being calibrated against the pre-2025
   * KXTC9-2050 default record (offset 2253, sensitivity 92), which reads about
   * 17 % high. See `isStaleKxtc9DefaultCalibration`.
   */
  private _lnAccelCalibrationIsStaleDefault(): boolean {
    return isStaleKxtc9DefaultCalibration(this._deviceCalibrations.lnAccel);
  }

  /**
   * Say so, once per link, when the calibration now in force is that stale
   * record (DEV-1528). It stays in force; see the Shimmer3R client's method of
   * the same name for why.
   */
  private _warnIfStaleLnAccelCalibration(): void {
    if (this._staleLnAccelWarned || !this._lnAccelCalibrationIsStaleDefault()) return;
    this._staleLnAccelWarned = true;
    this._emitStatus(STALE_LN_ACCEL_DEFAULT_WARNING);
  }

  /**
   * Re-pick which stored calibration applies to each inertial group at the
   * ranges now configured. See the Shimmer3R client's method of the same name
   * for why a per-sensor block is dropped once its range moves.
   */
  private _reselectDeviceCalibrations(): void {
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
   * Take a calibration dump this device just produced and use it for streaming.
   * See `Shimmer3RClient.applyCalibDump`.
   */
  applyCalibDump(dump: CalibDump): InertialGroup[] {
    this._dumpCalibrations = selectDumpCalibrations(dump, this._imuFamily);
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

  /** What every streamed channel is being calibrated against, right now. */
  get calibrationInfo(): StreamCalibrationInfo {
    const inertial: StreamCalibrationInfo['inertial'] = {};
    const groups = Object.keys(this.imuRanges) as InertialGroup[];
    for (const group of groups) {
      const range = this.imuRanges[group];
      const defaults = getDefaultCalibration(this._imuFamily, group, range);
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
      getDefaultCalibration(this._imuFamily, 'gyro', this.imuRanges.gyro)?.calibration ??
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

  /**
   * Fetch the device's per-sensor kinematic calibration over RFCOMM and upgrade
   * the active streaming calibration (overriding the range-selected defaults).
   * Opt-in and non-fatal: a group that times out or NACKs keeps its default.
   *
   * Uses the per-sensor GET calibration commands (each answers with
   * `[responseOpcode][21-byte block]`), chosen over the 0x9A GET_CALIB_DUMP
   * because the per-sensor path is unambiguous in the Java oracle.
   *
   * HARDWARE-VERIFY: no real Shimmer3 radio has exercised this path.
   *
   * @returns the groups whose calibration was successfully read.
   */
  async readCalibration(
    timeoutMs: number = SHIMMER3_DEFAULTS.RESPONSE_TIMEOUT_MS,
  ): Promise<InertialGroup[]> {
    if (!this._linkLive) throw new Error('Not connected');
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
    ];
    const done: InertialGroup[] = [];
    const link = this._link.current;
    for (const { group, get, resp } of plan) {
      try {
        await this._write(new Uint8Array([get]), link);
        const rsp = await this._waitForResponse(resp, timeoutMs, link);
        if (rsp.length < 22) continue; // opcode + 21-byte block
        const scale = getGroupDefaults(this._imuFamily, group)?.sensitivityScale ?? 1;
        const cal = parseKinematicCalibBlock(rsp.subarray(1, 22), { sensitivityScale: scale });
        if (cal) {
          this._btCommandCalibrations[group] = { cal, range: this.imuRanges[group] };
          done.push(group);
        }
      } catch (err: unknown) {
        /* A reset is not a missing calibration: skipping on would return a
           partial result and reselect against the next link's ranges. */
        if (!this._link.isCurrent(link)) throw err;
        this._emitStatus(`readCalibration(${group}) skipped: ${(err as Error).message}`);
      }
    }
    this._reselectDeviceCalibrations();
    return done;
  }

  // ---------------------------------------------------------------------------
  // Low-level transport + ACK/response helpers
  // ---------------------------------------------------------------------------

  /**
   * Write `u8` over the link `link`, the one the calling operation began on.
   * Refused once that link has been reset, and failed at the reset if the
   * transport is still holding the write then. Writing through
   * `this._transport` regardless let an operation stranded by a drop go on
   * over the next link, and a held write's failure ran its caller's cleanup
   * against that link once the old transport let go.
   */
  private _write(u8: Uint8Array, link: number): Promise<void> {
    return this._link.run(
      link,
      async () => {
        if (!this._transport || !this._linkLive) throw new Error('Not connected');
        this._log('Write', u8);
        await this._transport.write(u8);
      },
      () => new Error('The link was reset while the command was being sent'),
    );
  }

  /**
   * @param link the link the operation began on, captured before its first
   *   await or callback. Required: read here, the link in place could already
   *   be the next one, since any status line can run a handler that ends it.
   */
  private async _writeExpectingAck(
    u8: Uint8Array,
    ackTimeoutMs: number,
    link: number,
  ): Promise<void> {
    await this._write(u8, link);
    await this._waitForAck(ackTimeoutMs, link);
  }

  /**
   * Resolve on the next ACK control message; reject on NACK, on timeout, or
   * when `link` is reset.
   *
   * @param link the link the command was written on, from the caller: read
   *   here instead, after an awaited write, it could already be the next link's.
   */
  private _waitForAck(timeoutMs: number, link: number): Promise<void> {
    const settled = new Promise<void>((resolve, reject) => {
      // Mark a command in flight so _drainControl frames NACK (0xFE) only while
      // this window is open; balanced on every settle path below. Counted on
      // its own link only: a reset zeroes the count, and a waiter it fails must
      // not then uncount the next link's commands.
      if (this._link.isCurrent(link)) this._awaitCmd += 1;
      const settle = (): void => {
        if (this._link.isCurrent(link)) this._awaitCmd = Math.max(0, this._awaitCmd - 1);
      };
      const t = setTimeout(() => {
        settle();
        off();
        reject(new Error('ACK timeout'));
      }, timeoutMs);
      const handler = (msg: Uint8Array): void => {
        if (msg.length === 0) return;
        if (msg[0] === ACK) {
          clearTimeout(t);
          settle();
          off();
          resolve();
        } else if (msg[0] === NACK) {
          clearTimeout(t);
          settle();
          off();
          reject(new Error('NACK received'));
        }
      };
      /* Bound to its link. Every waiter sees every message, so one left over
       * from a dropped link took the next link's first ACK as its own. */
      const off = this._link.listen(this._temps, link, handler, () => {
        clearTimeout(t);
        settle();
        reject(linkResetError('the ACK'));
      });
    });
    return this._link.settled(settled, link, () => linkResetError('the ACK'));
  }

  /**
   * Resolve on the next control message whose opcode matches `expectedOpcode`.
   * Leading ACKs are ignored (classic firmware may or may not ACK-prefix a
   * response); a NACK rejects, and so does a reset of `link`.
   *
   * @param link as for {@link _waitForAck}: read before the command's write.
   * @param opts.subOpcode for a reply behind the 0x8A (INSTREAM_CMD_RESPONSE)
   *   prefix, the byte after it. That byte, not the prefix, says which message
   *   this is, and a status push shares the prefix with every such reply.
   * @param opts.signal stops the wait early: it rejects at once and stops
   *   taking messages. A link reset needs no signal; it fails the wait itself.
   */
  private _waitForResponse(
    expectedOpcode: number,
    timeoutMs: number,
    link: number,
    opts: { subOpcode?: number; signal?: AbortSignal } = {},
  ): Promise<Uint8Array> {
    const { subOpcode, signal } = opts;
    const what =
      `opcode 0x${expectedOpcode.toString(16)}` +
      (subOpcode === undefined ? '' : ` 0x${subOpcode.toString(16)}`);
    const settled = new Promise<Uint8Array>((resolve, reject) => {
      // Track that an INQUIRY_RESPONSE is genuinely awaited so _drainControl
      // only frames 0x02 while this window is open. _awaitCmd (bumped for every
      // command) gates NACK framing the same way. Both on this link only, as in
      // _waitForAck.
      if (this._link.isCurrent(link)) {
        if (expectedOpcode === OPCODES.INQUIRY_RESPONSE) this._awaitInq += 1;
        this._awaitCmd += 1;
      }
      const settleInq = (): void => {
        signal?.removeEventListener('abort', onAbort);
        if (!this._link.isCurrent(link)) return;
        if (expectedOpcode === OPCODES.INQUIRY_RESPONSE) {
          this._awaitInq = Math.max(0, this._awaitInq - 1);
        }
        this._awaitCmd = Math.max(0, this._awaitCmd - 1);
      };
      const t = setTimeout(() => {
        settleInq();
        off();
        reject(new Error(`Response timeout (${what})`));
      }, timeoutMs);
      const onAbort = (): void => {
        clearTimeout(t);
        settleInq();
        off();
        reject(new Error(`The link closed while waiting for the response (${what})`));
      };
      const handler = (msg: Uint8Array): void => {
        if (msg.length === 0) return;
        if (msg[0] === ACK) return; // tolerate optional ACK prefix
        if (msg[0] === NACK) {
          clearTimeout(t);
          settleInq();
          off();
          reject(new Error('NACK received'));
          return;
        }
        if (msg[0] === expectedOpcode && (subOpcode === undefined || msg[1] === subOpcode)) {
          clearTimeout(t);
          settleInq();
          off();
          resolve(msg);
        }
      };
      // Bound to its link, as in _waitForAck. On a link already reset the
      // failure runs at once and the handler is never added.
      const off = this._link.listen(this._temps, link, handler, () => {
        clearTimeout(t);
        settleInq();
        reject(linkResetError(`the response (${what})`));
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort);
    });
    return this._link.settled(settled, link, () => linkResetError(`the response (${what})`));
  }

  private _emitTemp(buf: Uint8Array): void {
    this._temps.emit(buf);
  }
}
