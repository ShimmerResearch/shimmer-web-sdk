import { BaseShimmerClient } from '../../core/BaseShimmerClient.js';
import { isUniformByteArray } from '../../core/arrayBuffer.js';
import {
  ASM_COMMAND,
  ASM_PROPERTY,
  BLE_LINK_MIN_FW,
  HUB_FW_UPLOAD_STREAM_MIN_FW,
  DEBUG_COMMAND_ID,
  HUB_FW_UPLOAD_STAGE,
  MSBL,
  STREAM_MODE,
  type AsmCommand,
  type AsmProperty,
  type DebugCommandId,
  type TestModeId,
  NUS_SERVICE,
  NUS_TX,
  NUS_RX,
  NORDIC_DFU_SERVICE,
  NORDIC_DFU_BUTTONLESS_WITHOUT_BONDS,
  NORDIC_DFU_BUTTONLESS_WITH_BONDS,
  NORDIC_DFU_OP_ENTER_BOOTLOADER,
} from './constants.js';
import {
  parseCalibrationBlob,
  SC_GLOBAL_HEADER_BYTES,
  type CalibrationSet,
} from './calibration.js';
import { classifyPpgLedTestFailure, resolveHardwarePpgSupport } from './ppgLedTest.js';
import {
  buildHeader,
  buildMessage,
  parseHeader,
  scanStreamFrame,
  STREAM_FRAME_MAX_PAYLOAD,
  normalizeBytePayload,
  parsePendingEvents,
  type VerisenseMessage,
  u16le_at,
  u24le,
  nowMillis,
  localCivilUnixSecondsNow,
  computeCrcLikeCSharp,
  getOriginalCrcLE,
  parseStatusPayload,
  asmRtcBytesToUnixSeconds,
  unixSecondsToAsmRtcBytes,
  parseEventLogPayload,
  parsePayloadCrcErrorBankIndexes,
  parseRecordBufferDetailsPayload,
  parseSchedulerDebugPayload,
  parseBleLinkDebugPayload,
  compareVerisenseFirmwareVersion,
  formatVerisenseFirmwareVersion,
  normalizeOperationalConfig,
  parseProductionConfigPayload,
  enforceVerisenseCommsChannelInterlock,
  enforceVerisenseBluetoothOffFirmwareGuard,
  isVerisenseBluetoothEnabled,
  VERISENSE_OP_CONFIG_BYTE_SIZE,
  type ProductionConfig,
  type VerisenseFirmwareVersion,
  type VerisenseBleLinkDebugPayload,
  type VerisenseEventLogEntry,
  type VerisenseRecordBufferDetails,
  type VerisenseSchedulerDebugPayload,
  type VerisenseStatusPayload,
} from './protocol.js';
import { SensorBase } from './sensors/SensorBase.js';
import { SensorADC } from './sensors/SensorADC.js';
import { SensorLIS2DW12 } from './sensors/SensorLIS2DW12.js';
import { SensorLSM6DS3 } from './sensors/SensorLSM6DS3.js';
import { SensorLSM6DSV } from './sensors/SensorLSM6DSV.js';
import { SensorPPG, VERISENSE_PPG_STREAM_LED_CURRENT_BYTES } from './sensors/SensorPPG.js';
import { SensorVD6283 } from './sensors/SensorVD6283.js';
import { SensorMAX32674 } from './sensors/SensorMAX32674.js';
import { SensorMLX90632 } from './sensors/SensorMLX90632.js';
import { isVerisenseSecondGenerationHardware } from './hardwareModels.js';
import { VERISENSE_DEFAULT_CALIBRATION_WARNING } from './calibrationDefaults.js';
import { toArrayBuffer } from '../../core/arrayBuffer.js';
import { atMost } from '../../core/atMost.js';
import { closeLink, linkClosing, wasRefusedSoon } from '../../core/transport/heldLink.js';
import { WebBluetoothTransport } from '../../core/transport/WebBluetoothTransport.js';
import { WebSerialTransport } from '../../core/transport/WebSerialTransport.js';
import type { ShimmerTransport, Unsubscribe } from '../../core/transport/types.js';
import { unnamedLink } from '../../core/transport/linkNoun.js';
import { StreamStatsTracker, type StreamStatsSnapshot } from '../../core/StreamStats.js';
import {
  defaultAcceptedCommands,
  toCommandResponse,
  validatePendingResponse,
} from './requestValidation.js';
import type {
  BleLinkAutoOptimizeOptions,
  BleLinkAutoOptimizeResult,
  ThroughputTestOptions,
  ThroughputTestResult,
  DeviceMode,
  VerisenseConnectRetryInfo,
  VerisenseConnectWithRetryOptions,
  PendingCommandRequest,
  RunHardwareTestReportOptions,
  SensorMap,
  StreamPacket,
  SyncSession,
  TransferLoggedDataOptions,
  TransferLoggedDataResult,
  TransportKind,
  VerisenseClientOptions,
  VerisenseCommandResponse,
} from './VerisenseTypes.js';
export type {
  BleLinkAutoOptimizeSample,
  BleLinkAutoOptimizeOptions,
  BleLinkAutoOptimizeResult,
  BleLinkAutoOptimizeStopReason,
  ThroughputTestOptions,
  ThroughputTestResult,
  BleThroughputTestOptions,
  BleThroughputTestResult,
  DeviceMode,
  VerisenseConnectRetryInfo,
  VerisenseConnectWithRetryOptions,
  RunHardwareTestReportOptions,
  SensorMap,
  StreamPacket,
  TransferLoggedDataOptions,
  TransferLoggedDataResult,
  TransportKind,
  VerisenseClientOptions,
  VerisenseCommandResponse,
} from './VerisenseTypes.js';
import { describePlatformSupport, transportAdvice } from '../../core/platformSupport.js';

// Thrown by connectWithRetry() when disconnect() is called while a connect
// attempt is in flight. Must NOT match any of the retryable-error patterns
// (request timeout / gatt server is disconnected / unexpected response
// property) so it always aborts the retry loop.
const CONNECT_CANCELLED_MESSAGE = 'Connect cancelled: disconnect requested during connect attempt.';

/** How long a stream has to stop as the link is closed: it is one write, which a link that is
 * stuck never takes. */
const STOP_STREAM_LIMIT_MS = 1000;
/** How long a new connection waits for a transport to close. WebBluetoothTransport takes up to
 * 1 s, and WebSerialTransport 2 s with a port that is still opening. */
const CLOSE_LIMIT_MS = 3000;
/**
 * How many promise steps an application has to answer that its link is closed: see
 * {@link VerisenseBleDevice._tell}. Each `await` between the client and the application's handler
 * takes one to three. Not a timer, which a page in the background gets a second late or more.
 */
const TIDYING_STEPS = 50;

/**
 * How long a stream's start and a write of the operational configuration wait
 * for their ACK. The firmware queues it behind the sensors' start (main.c runs
 * TASK_CONFIG_OPER_PARSE and TASK_CONFIG_OPER_WRITE before TASK_SEND_RESPONSE),
 * so it comes only once they are up. On a Pulse+ (SR68-10, v2.02.000), whose
 * algorithm hub takes most of it, that was 2.7 s, 3.1 s with its IMU on as
 * well, and 3.8 s after a session of the firmware's own PPG (DEV-1784). Every
 * other request keeps the usual 3 s.
 */
const SENSORS_START_TIMEOUT_MS = 10000;

/** A NUL-padded ASCII field of a .msbl header, up to its first NUL, with any
 * unprintable byte shown as `\xNN` so a wrong file reads clearly in an error. */
function msblAscii(img: Uint8Array, off: number, len: number): string {
  let s = '';
  for (const b of img.subarray(off, off + len)) {
    if (b === 0) break;
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`;
  }
  return s;
}

/** Whether a later connection, another client's or a DFU among them, has come to use the device
 * that `transport` does. */
const isOvertaken = (transport: ShimmerTransport | null): transport is WebBluetoothTransport =>
  transport instanceof WebBluetoothTransport && transport.overtaken;

// ---------------------------------------------------------------------------
// VerisenseBleDevice
// ---------------------------------------------------------------------------

/**
 * Web Bluetooth client for the Verisense sensor platform.
 *
 * Extends {@link BaseShimmerClient} and adds an event-emitter API
 * (on/off/emit) for the richer event model the Verisense protocol needs.
 *
 * Supports:
 * - BLE streaming (accel, ADC/GSR, gyro, PPG)
 * - Web Serial (USB COM port) as an alternative transport
 * - Logged-data download (`transferLoggedData`)
 * - Operational config read/write
 *
 * Events:
 * - `"connected"` — `{ name?: string; id?: string; kind?: string }`
 * - `"disconnected"` — `{ kind: TransportKind }`
 * - `"streaming"` — `{ on: boolean }`
 * - `"streamPacket"` / `"data"` — `StreamPacket`
 * - `"streamStats"` — `StreamStatsSnapshot` (throttled ~3 Hz live throughput/loss)
 * - `"opConfig"` — `{ op: Uint8Array }`
 * - `"productionConfig"` — `ProductionConfig`
 * - `"commandPayload"` — `{ payload: Uint8Array }`
 */
export class VerisenseBleDevice extends BaseShimmerClient {
  // Single source of truth for the max frame size, shared with the CRC-gated
  // streaming scanner so both framing paths accept the same large (fragmented)
  // payloads. See STREAM_FRAME_MAX_PAYLOAD.
  private static readonly MAX_FRAME_PAYLOAD_LEN = STREAM_FRAME_MAX_PAYLOAD;
  private static readonly MAX_DEBUG_FRAME_PAYLOAD_LEN = 0xffff;
  // Static NUS UUIDs
  static readonly NUS_SERVICE = NUS_SERVICE;
  static readonly NUS_TX = NUS_TX;
  static readonly NUS_RX = NUS_RX;

  // Event emitter state
  private readonly _evMap = new Map<string, Set<(data: unknown) => void>>();

  on<T = unknown>(ev: string, fn: (data: T) => void): () => void {
    if (!this._evMap.has(ev)) this._evMap.set(ev, new Set());
    this._evMap.get(ev)!.add(fn as (d: unknown) => void);
    return () => this.off(ev, fn as (d: unknown) => void);
  }

  off(ev: string, fn: (data: unknown) => void): void {
    this._evMap.get(ev)?.delete(fn);
  }

  emit(ev: string, data?: unknown): void {
    const s = this._evMap.get(ev);
    if (s) for (const fn of s) fn(data);
  }

  // Transport handles
  private _transportKind: TransportKind = null;
  // Byte pipe. Injected (RN / tests) or a web transport built at connect time.
  private _injectedTransport: ShimmerTransport | null = null;
  private _transport: ShimmerTransport | null = null;
  private _notifyUnsub: Unsubscribe | null = null;
  private _disconnectUnsub: Unsubscribe | null = null;
  // GATT handles mirrored from the active WebBluetoothTransport so the web-only
  // paths (Nordic DFU, connectWithRetry) keep reaching the live connection.
  // They stay null for injected (non-web) transports.
  device: BluetoothDevice | null = null;
  private server: BluetoothRemoteGATTServer | null = null;
  private service: BluetoothRemoteGATTService | null = null;
  tx: BluetoothRemoteGATTCharacteristic | null = null;
  rx: BluetoothRemoteGATTCharacteristic | null = null;
  port: SerialPort | null = null;
  // The transports that are still opening their link, replaced ones among them. A drop
  // then fails connect(), which is what reports it.
  private readonly _opening = new Set<ShimmerTransport>();

  // Protocol state
  private _mode: DeviceMode = 'idle';
  private _rxStreamBuf = new Uint8Array(0);
  private _pending: PendingCommandRequest | null = null;
  private _loggedChain: Promise<void> = Promise.resolve();
  private _sync: SyncSession | null = null;
  private _testReportMode = false; // Flag to capture raw streaming bytes for test reports
  private _throughputTestMode = false; // Flag to count raw bytes during a throughput test
  // Ends the running test report or throughput test with an error. Set while
  // one runs, so a disconnect or link drop can end it rather than leave its
  // capture refusing every request on the next connection (DEV-1513).
  // `linkGone`: nothing can be sent, so a report sends the device no stop.
  private _endCapture: ((err: Error, linkGone: boolean) => void) | null = null;
  // An object, so that a call of connectWithRetry() clears only its own.
  private _bootstrapRequestTimeoutOverride: { ms: number } | null = null;
  // While the link is being closed. A new connection waits for it: see _closeLink().
  private _linkClosing: Promise<void> | null = null;
  // Changes when a link begins and when it ends, or its stream is given up on.
  private _linkNumber = 0;
  // Counts the calls that connect or disconnect: see _beginCall().
  private _calls = 0;
  // While the application hears that its link is closed: how many times at once, and which was
  // the latest call then. See _tell().
  private _telling = 0;
  private _toldIn = 0;
  private _isSecondGenerationHw = false;

  // Live stream statistics (throughput / packet-loss). Reset on stream start.
  private readonly _streamStats = new StreamStatsTracker();
  private _lastStreamStatsEmitMillis = 0;

  readonly stripStreamCrc: boolean;
  readonly hardwareIdentifier: string;

  // Sensor map
  readonly sensors: SensorMap;

  // Cached configs
  operationalConfig: Uint8Array | null = null;
  productionConfig: Uint8Array | null = null;

  // Debug flags
  debugSync = false;
  private _syncRxCount = 0;
  private _syncPayloadCount = 0;

  constructor(opts: VerisenseClientOptions = {}) {
    super({ debug: opts.debug ?? true });
    this.hardwareIdentifier = opts.hardwareIdentifier ?? 'VERISENSE_PULSE_PLUS';
    this.stripStreamCrc = opts.stripStreamCrc ?? true;
    this._injectedTransport = opts.transport ?? null;

    this.sensors = {
      1: new SensorADC(),
      2: new SensorLIS2DW12(),
      3: new SensorLSM6DS3(),
      4: new SensorPPG(),
      6: new SensorLSM6DSV(),
      7: new SensorVD6283(),
      8: new SensorMAX32674(),
      9: new SensorMLX90632(),
    };

    this.sensors[1].setHardwareIdentifier(this.hardwareIdentifier);
    // A Pulse+ before firmware 2.2.0 streams green on PD3 as "IR" and IR on
    // PD2 as "red" (DEV-1619): say so once per connection, on the first block.
    this.ppg.onLegacyHubColumns = (warning) => this._emitStatus(warning);
    // The IMU defaults changed in SDK 0.5.36 (DEV-1633): say so once per
    // connection, on the first sample calibrated with them.
    const onDefault = (): void => {
      if (this._defaultCalibrationWarned) return;
      this._defaultCalibrationWarned = true;
      this._emitStatus(VERISENSE_DEFAULT_CALIBRATION_WARNING);
    };
    this.sensors[2].onDefaultCalibration = onDefault;
    this.sensors[6].onDefaultCalibration = onDefault;
  }

  /**
   * Whether {@link VERISENSE_DEFAULT_CALIBRATION_WARNING} has been raised on
   * this connection. Re-armed by every connect.
   */
  private _defaultCalibrationWarned = false;

  protected override _log(...args: unknown[]): void {
    if (this.debug) console.log('[Verisense]', ...args);
  }

  // Quick accessors
  get adc(): SensorADC {
    return this.sensors[1];
  }
  get accel1(): SensorLIS2DW12 {
    return this.sensors[2];
  }
  get gyroAccel2(): SensorLSM6DS3 | SensorLSM6DSV {
    return this._isSecondGenerationHw ? this.sensors[6] : this.sensors[3];
  }
  get gyroAccel2Lsm6ds3(): SensorLSM6DS3 {
    return this.sensors[3];
  }
  get gyroAccel2Lsm6dsv(): SensorLSM6DSV {
    return this.sensors[6];
  }
  get ppg(): SensorPPG {
    return this.sensors[4];
  }

  private _setOperationalConfigErasedFallback(lengthHint?: number): Uint8Array {
    const fallbackLen =
      lengthHint ?? this.operationalConfig?.length ?? VERISENSE_OP_CONFIG_BYTE_SIZE;
    const op = new Uint8Array(fallbackLen);
    op.fill(0xff);
    this.operationalConfig = op;
    this.emit('opConfigErased', { raw: new Uint8Array(op) });
    this.emit('opConfig', { op: new Uint8Array(op), erased: true });
    return op;
  }

  private async _bootstrapConfigsAfterConnect(): Promise<void> {
    this._defaultCalibrationWarned = false;
    await this.readProductionConfigFromDevice();
    try {
      await this.readOpConfigFromDevice();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const invalidOp = /Invalid operational config returned from device/i.test(msg);
      const productionErased = this._isUninitializedBlob(this.productionConfig);

      if (invalidOp && productionErased) {
        console.warn(
          '[opcfg] invalid operational config during bootstrap; treating as erased because production config is uninitialized',
          { payloadLengthHint: this.operationalConfig?.length ?? VERISENSE_OP_CONFIG_BYTE_SIZE },
        );
        this._setOperationalConfigErasedFallback();
        return;
      }

      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // BLE connect / disconnect
  // ---------------------------------------------------------------------------

  /** Build the default Web Bluetooth transport over the NUS service. */
  private _makeWebBleTransport(opts: {
    device?: BluetoothDevice | null;
    filters?: BluetoothLEScanFilter[];
    optionalServices?: BluetoothServiceUUID[];
  }): WebBluetoothTransport {
    return new WebBluetoothTransport({
      serviceUUID: NUS_SERVICE,
      // Verisense: the host writes command frames to NUS_TX and receives
      // notifications on NUS_RX (mirror image of Shimmer3R). Normal commands use
      // write-without-response; callers request write-with-response explicitly.
      writeCharUUID: NUS_TX,
      notifyCharUUID: NUS_RX,
      requestDeviceOptions: {
        filters: opts.filters ?? [{ services: [NUS_SERVICE] }],
        // NORDIC_DFU_SERVICE must be granted at requestDevice() time so the
        // buttonless DFU control point is reachable from rebootToDfuBootloader().
        optionalServices: opts.optionalServices ?? [NUS_SERVICE, NORDIC_DFU_SERVICE],
      },
      device: opts.device ?? null,
      defaultWriteWithResponse: false,
      debug: this.debug,
      logTag: '[Verisense:ble]',
    });
  }

  /**
   * Begin a call that connects or disconnects. The client's link is the latest one's: any
   * before it stops where it is, and leaves the link and the client's state alone.
   *
   * @returns whether the call is still the latest
   */
  private _beginCall(): () => boolean {
    const call = ++this._calls;
    return () => this._calls === call;
  }

  /** Has a new connection wait, until the function returned is called. */
  private _holdConnections(): { held: Promise<void>; release: () => void } {
    let resolve!: () => void;
    const held = new Promise<void>((r) => (resolve = r));
    this._linkClosing = held;
    const release = () => {
      if (this._linkClosing === held) this._linkClosing = null;
      resolve();
    };
    return { held, release };
  }

  /** For a new connection: closes the link it replaces, if `there` is one, or waits for that
   * where it is being closed already. */
  private async _makeWay(there: boolean): Promise<void> {
    // No `disconnected` for one that was never `connected`.
    const quiet = this._isOpening();
    // Whatever a `disconnected` handler throws.
    if (there && !this._linkClosing) void this._closeLink({}, quiet).catch(() => {});
    while (this._linkClosing) await this._linkClosing;
  }

  /**
   * Opens the link over `transport` and reads the configurations. For a call that another ends
   * meanwhile, it fails with "Connect cancelled".
   */
  private async _openLink(
    transport: ShimmerTransport,
    isLatest: () => boolean,
    announce: () => void,
  ): Promise<true> {
    for (const other of this._opening) {
      if (this._isReplacedBy(other, transport)) void this._shut(other);
    }
    this._wireTransport(transport);
    this._opening.add(transport);
    try {
      try {
        await transport.connect();
      } finally {
        this._opening.delete(transport);
      }
      if (!isLatest()) throw new Error(CONNECT_CANCELLED_MESSAGE);
      this._toldIn = 0; // a disconnect() from now on means this link
      this._mirrorTransportHandles();
      announce();
      await this._bootstrapConfigsAfterConnect();
      if (!isLatest()) throw new Error(CONNECT_CANCELLED_MESSAGE);
      return true;
    } catch (e) {
      if (!isLatest()) throw await this._cancelled(transport, e);
      this._toldIn = 0; // as where it is up
      throw e;
    }
  }

  /**
   * What a connection fails with that another call has ended. Its link is closed by that call
   * where that is disconnect(), and here where a later connection has replaced it. If that one
   * or another client has come to use the device, the link is theirs.
   */
  private async _cancelled(transport: ShimmerTransport | null, cause: unknown): Promise<Error> {
    if (transport && transport !== this._transport) {
      if (isOvertaken(transport)) transport.leaveLink();
      await this._shut(transport);
    }
    return new Error(CONNECT_CANCELLED_MESSAGE, { cause });
  }

  /** Whether the client's transport is still opening its link. */
  private _isOpening(): boolean {
    return this._transport !== null && this._opening.has(this._transport);
  }

  /**
   * Whether `other`, which is still opening its link, is to stop now that `transport` begins.
   * Not where both are to one sensor, or can be while the user has yet to choose it: they
   * share the link, and to close it would cut a pairing short. One that is not over
   * Bluetooth closes its link once it has opened: see {@link _cancelled}.
   */
  private _isReplacedBy(other: ShimmerTransport, transport: ShimmerTransport): boolean {
    if (other === transport || !(other instanceof WebBluetoothTransport)) return false;
    if (!(transport instanceof WebBluetoothTransport)) return true;
    return transport.device !== null && transport.device !== other.device;
  }

  private _shut(transport: ShimmerTransport): Promise<void> {
    return atMost(() => transport.disconnect(), CLOSE_LIMIT_MS);
  }

  /** Subscribe to a transport's notify/disconnect streams. */
  private _wireTransport(transport: ShimmerTransport): void {
    // A new link starts with nothing using it. A stream, sync or capture left
    // over from the last one, never told its link went, would otherwise refuse
    // every request on this one, the bootstrap's included (DEV-1513).
    const replaced = new Error('The link was replaced by a new connection');
    this._endAll(() => {
      this._endCapture?.(replaced, true);
      if (this._sync) this._abortSync(replaced);
      this._rejectPending(replaced);
    });
    this._mode = 'idle';
    this._transport = transport;
    this._linkNumber++;
    /* Arm the base class's `onDisconnect` for this connection as well as this
       client's own `disconnected` event. Both exist for a reason: the event is
       what every Verisense consumer here listens to, while `onDisconnect` is
       part of the shared client contract, and a caller written against that
       contract was previously handed a callback that could never fire. */
    this._armDisconnectNotification();
    this._notifyUnsub = transport.onNotify((bytes) => this._feedStreamBytes(bytes));
    this._disconnectUnsub = transport.onDisconnect((reason) =>
      this._handleTransportDisconnect(reason),
    );
  }

  /** Drop the current transport's notify/disconnect subscriptions. */
  private _unwireTransport(): void {
    try {
      this._notifyUnsub?.();
    } catch {
      /* ignore */
    }
    try {
      this._disconnectUnsub?.();
    } catch {
      /* ignore */
    }
    this._notifyUnsub = null;
    this._disconnectUnsub = null;
  }

  /** Handle an unexpected / requested transport disconnect (link drop). */
  private _handleTransportDisconnect(reason?: Error): void {
    const kind: TransportKind = this._transportKind === 'serial' ? 'serial' : 'ble';
    this._mode = 'idle';
    // A running test report or throughput test ends with the link. A pending
    // request is left to time out: connectWithRetry() retries on that. Not one
    // that waits for the sensors: for its longer wait it would refuse every
    // other request, the next connection's among them.
    this._endCapture?.(reason ?? new Error('Disconnected'), true);
    if (this._pending?.endsWithLink) this._rejectPending(reason ?? new Error('Disconnected'));
    this._transportKind = null;
    if (this._isOpening()) {
      // A link lost before it opened is not a fault for either channel: no
      // `connected` was emitted for it, and a host that dropped the client on
      // `disconnected` would miss the link that connectWithRetry() then opens
      // (DEV-1844).
      this._suppressDisconnectNotification();
      return;
    }
    this.emit('disconnected', { kind });
    /* The transport's own error, not a synthesised one: it is the only thing
       that says WHY the link went, and the other clients forward it. The
       `disconnected` event keeps its existing shape. */
    this._emitDisconnect(reason);
  }

  /**
   * Mirror the active WebBluetoothTransport's GATT handles onto the legacy
   * public fields so the web-only paths (Nordic DFU, connectWithRetry) can reach
   * the live connection. Injected (non-web) transports leave them null.
   */
  private _mirrorTransportHandles(): void {
    const t = this._transport;
    /* Clear first, so this MIRRORS the live transport instead of accumulating
     * across links. Without it the branches below only ever assign: a BLE
     * session followed by a serial (or injected) reconnect kept the previous
     * peripheral in `device`, and the connect log and the `connected` event
     * then reported a name belonging to a sensor that was no longer on the
     * other end. A drop does not clear these either - `_unwireTransport()`
     * only drops the subscriptions - and a caller need not call disconnect()
     * after one. This is what the field comment above already promises: they
     * stay null for a transport that cannot supply them. */
    this.device = null;
    this.server = null;
    this.tx = null;
    this.rx = null;
    this.port = null;
    if (t instanceof WebBluetoothTransport) {
      this.device = t.device;
      this.server = t.server;
      this.tx = t.writeCharacteristic;
      this.rx = t.notifyCharacteristic;
    } else if (t instanceof WebSerialTransport) {
      this.port = t.port;
    }
  }

  override async connect(
    opts: {
      device?: BluetoothDevice | null;
      filters?: BluetoothLEScanFilter[];
      optionalServices?: BluetoothServiceUUID[];
      transport?: ShimmerTransport;
    } = {},
  ): Promise<boolean> {
    return this._connectBle(opts, this._beginCall());
  }

  /**
   * One try of a call of connect() or connectWithRetry(), which `isLatest` is of.
   *
   * @param begun gets the transport it uses
   */
  private async _connectBle(
    opts: NonNullable<Parameters<VerisenseBleDevice['connect']>[0]>,
    isLatest: () => boolean,
    begun?: (transport: ShimmerTransport) => void,
  ): Promise<boolean> {
    const there = this._transportKind === 'serial' || this.port !== null;
    if (there || this._linkClosing) await this._makeWay(there);
    if (!isLatest()) throw new Error(CONNECT_CANCELLED_MESSAGE);

    this._transportKind = 'ble';

    // Tear down any leftover wiring before building a fresh transport.
    this._unwireTransport();

    const transport = opts.transport ?? this._injectedTransport ?? this._makeWebBleTransport(opts);
    begun?.(transport);
    return this._openLink(transport, isLatest, () => {
      /* The name the link reported, and no invented one where it reported none:
       * `Connected: Verisense` read as the name from the chooser and was a
       * constant. `_makeWebBleTransport` filters on the service UUID rather than
       * a name prefix, so a peripheral advertising no local name reaches here. */
      const name = transport.deviceName?.trim() || null;
      this._emitStatus(`Connected: ${name ?? unnamedLink(transport.kind)}`);
      this.emit('connected', { name: this.device?.name, id: this.device?.id });
    });
  }

  /** For a try that failed, of the latest call. */
  private async _cleanupFailedBleConnectAttempt(retrySettleMs: number): Promise<void> {
    this._unwireTransport();
    const transport = this._transport;
    // Before any wait, in which a new connection can begin.
    this._transport = null;
    this._linkNumber++;

    this.tx = null;
    this.rx = null;
    this.service = null;
    this.server = null;
    this._pending = null;
    this._mode = 'idle';
    this._transportKind = null;

    if (transport) {
      const { release } = this._holdConnections();
      await this._shut(transport);
      release();
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, retrySettleMs)));
  }

  private async _retryBootstrapInPlaceWithBudget(
    totalBudgetMs: number,
    perAttemptTimeoutMs: number,
    override: { ms: number },
    stopped: () => boolean,
  ): Promise<boolean> {
    const budgetMs = Math.max(1000, Math.trunc(totalBudgetMs));
    const attemptTimeoutBaseMs = Math.max(1000, Math.trunc(perAttemptTimeoutMs));
    const deadline = Date.now() + budgetMs;

    while (Date.now() < deadline) {
      if (stopped()) {
        throw new Error(CONNECT_CANCELLED_MESSAGE);
      }
      const remainingMs = Math.max(1000, deadline - Date.now());
      override.ms = Math.min(attemptTimeoutBaseMs, remainingMs);

      try {
        this._pending = null;
        this._resetAssembler();
        await this._bootstrapConfigsAfterConnect();
        return true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const retryable =
          /Unexpected response property/i.test(msg) ||
          /A request is already pending/i.test(msg) ||
          /request timeout/i.test(msg);

        if (!retryable || Date.now() + 100 >= deadline) {
          throw e;
        }

        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    }

    return false;
  }

  async connectWithRetry(opts: VerisenseConnectWithRetryOptions = {}): Promise<boolean> {
    const {
      bootstrapTimeoutMs = 3000,
      pairingBootstrapTimeoutMs = 45000,
      maxRetries = 2,
      retrySettleMs = 250,
      retryOnUnexpectedProperty = true,
      onRetry = null,
      ...connectOpts
    } = opts;

    const clampedDefaultTimeoutMs = Math.max(1000, Math.trunc(bootstrapTimeoutMs));
    const clampedPairingTimeoutMs = Math.max(
      clampedDefaultTimeoutMs,
      Math.trunc(pairingBootstrapTimeoutMs),
    );
    const clampedMaxRetries = Math.max(0, Math.trunc(maxRetries));

    let lastError: unknown = null;
    const isLatest = this._beginCall();
    const stopped = () => !isLatest();

    for (let attempt = 0; attempt <= clampedMaxRetries; attempt += 1) {
      if (stopped()) {
        throw new Error(CONNECT_CANCELLED_MESSAGE);
      }

      const attemptTimeoutMs = clampedDefaultTimeoutMs;

      const override = { ms: attemptTimeoutMs };
      this._bootstrapRequestTimeoutOverride = override;
      const used: { transport: ShimmerTransport | null } = { transport: null };

      try {
        return await this._connectBle(connectOpts, isLatest, (t) => (used.transport = t));
      } catch (e) {
        lastError = e;

        // Ended by a disconnect(), which is no link drop to try again after, or by another
        // connection.
        if (stopped()) throw await this._cancelled(used.transport, e);

        // The device chosen is the one to try again, with no second chooser.
        if (!connectOpts.device && this._transport instanceof WebBluetoothTransport) {
          connectOpts.device = this._transport.device;
        }

        const msg = e instanceof Error ? e.message : String(e);
        const isRequestTimeout = /request timeout/i.test(msg);
        // The second is WebBluetoothTransport giving up on a link that is up but
        // whose services are never found; it has closed the link. The last is Chrome
        // refusing the link at once, the sensor having missed the start of it. One that
        // is off takes 8 s to be refused, and is not tried again (DEV-1878).
        const isGattDisconnected =
          /gatt server is disconnected|services were not found within/i.test(msg) ||
          wasRefusedSoon(e);
        const isUnexpectedResponseProperty =
          retryOnUnexpectedProperty && /Unexpected response property/i.test(msg);

        const shouldRetry =
          (isRequestTimeout || isGattDisconnected || isUnexpectedResponseProperty) &&
          attempt < clampedMaxRetries;

        if (!shouldRetry) {
          await this._cleanupFailedBleConnectAttempt(retrySettleMs);
          throw e;
        }

        // If pairing/passkey entry is still in progress, a request timeout can occur
        // while the BLE link itself remains up. In that case, retry bootstrap in-place
        // first to avoid forcing a disconnect that interrupts Windows bonding UX.
        if (isRequestTimeout && this.device?.gatt?.connected && this.tx && this.rx) {
          onRetry?.({
            attempt,
            maxRetries: clampedMaxRetries,
            bootstrapTimeoutMs: attemptTimeoutMs,
            nextBootstrapTimeoutMs: clampedPairingTimeoutMs,
            reason: 'request-timeout',
            error: msg,
          });

          try {
            await this._retryBootstrapInPlaceWithBudget(
              clampedPairingTimeoutMs,
              clampedDefaultTimeoutMs,
              override,
              stopped,
            );
            return true;
          } catch (bootstrapRetryError) {
            if (stopped()) throw await this._cancelled(used.transport, bootstrapRetryError);
            lastError = bootstrapRetryError;
          }
        }

        let reason: VerisenseConnectRetryInfo['reason'];
        if (isRequestTimeout) {
          reason = 'request-timeout';
        } else if (isGattDisconnected) {
          reason = 'gatt-disconnected';
        } else {
          reason = 'unexpected-response-property';
        }

        onRetry?.({
          attempt,
          maxRetries: clampedMaxRetries,
          bootstrapTimeoutMs: attemptTimeoutMs,
          nextBootstrapTimeoutMs: clampedPairingTimeoutMs,
          reason,
          error: msg,
        });
        // It may have called disconnect(), or begun another connection.
        if (stopped()) throw await this._cancelled(used.transport, e);

        await this._cleanupFailedBleConnectAttempt(retrySettleMs);
        // Another client, or a DFU, has come to use the device: it is left to that one.
        if (!stopped() && isOvertaken(used.transport)) throw e;
      } finally {
        if (this._bootstrapRequestTimeoutOverride === override) {
          this._bootstrapRequestTimeoutOverride = null;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error('BLE connect failed');
  }

  // --- Web Serial (USB COM port) connect ---
  async connectSerial(
    opts: {
      port?: SerialPort | null;
      baudRate?: number;
      dataBits?: number;
      stopBits?: number;
      parity?: ParityType;
      flowControl?: FlowControlType;
      filters?: SerialPortFilter[] | null;
      transport?: ShimmerTransport;
    } = {},
  ): Promise<boolean> {
    const injected = opts.transport ?? this._injectedTransport;
    /*
     * Snapshot first: testing `navigator` directly throws with no global
     * navigator (Node, React Native), which would make the descriptive error
     * below unreachable. Verisense docks over a wired USB serial port, never
     * RFCOMM, so the advice is the wired one.
     */
    const serialSupport = describePlatformSupport();
    if (!injected && !serialSupport.webSerial) {
      throw new Error(
        transportAdvice(serialSupport, 'wiredSerial') ?? 'Web Serial is not available.',
      );
    }

    const isLatest = this._beginCall();
    const there =
      (this._transportKind === 'ble' && !!this.device?.gatt?.connected) ||
      // One that is still opening has the port too.
      (this._transportKind === 'serial' && (this.port !== null || this._isOpening()));
    if (there || this._linkClosing) await this._makeWay(there);
    if (!isLatest()) throw new Error(CONNECT_CANCELLED_MESSAGE);

    this._transportKind = 'serial';
    this._mode = 'idle';
    this._resetAssembler();
    this._unwireTransport();

    const transport =
      injected ??
      new WebSerialTransport({
        port: opts.port ?? null,
        baudRate: opts.baudRate,
        dataBits: opts.dataBits,
        stopBits: opts.stopBits,
        parity: opts.parity,
        flowControl: opts.flowControl,
        filters: opts.filters ?? null,
        debug: this.debug,
      });
    return this._openLink(transport, isLatest, () => {
      this._emitStatus('Connected via USB Serial');
      this.emit('connected', { kind: 'serial' });
    });
  }

  /**
   * Close the link, and end a connection that is still being made.
   *
   * Many applications call this to tidy up, as they hear that a link is closed: from an event, or
   * from a request or a sync that failed. It then leaves alone the connection that the link was
   * closed for. So to end that one, do not wait for an earlier link's request or sync first.
   */
  override async disconnect(opts: { reason?: string } = {}): Promise<boolean> {
    if (this._telling > 0 && this._toldIn === this._calls) {
      // The application tidies up after a link that is being closed, for a new connection
      // perhaps. It does not mean that one.
      await this._linkClosing;
      return true;
    }
    // Ends a connection that is being made, and a connectWithRetry() with it.
    this._beginCall();
    await this._closeLink(opts);
    return true;
  }

  /**
   * Runs `work`, which tells the application that its link is closed: by an event, or by failing
   * what it had asked for. A disconnect() that comes in answer, in `work` or in the promise
   * steps after it, is only its tidying up, unless another connection is up by then.
   */
  private _tell(work: () => void): void {
    this._toldIn = this._calls;
    // From the next step, before any of what waits for what fails. Not at once: the present
    // caller may go on to call disconnect() itself, and mean it.
    void (async () => {
      await null;
      this._telling++;
      for (let step = 0; step < TIDYING_STEPS; step++) await null;
      this._telling--;
    })();
    this._telling++;
    try {
      work();
    } finally {
      this._telling--;
    }
  }

  /** Runs `end`, which fails whatever the application has asked for: see {@link _tell}. */
  private _endAll(end: () => void): void {
    if (this._sync || this._endCapture || this._pending) this._tell(end);
  }

  /**
   * Closes the client's link, if any. A connection that comes meanwhile waits until the client
   * is done with it. A stream has 1 s to stop, and the transport 3 s to close, so that one that
   * is stuck does not keep the client from another connection.
   */
  private async _closeLink(opts: { reason?: string } = {}, quiet = false): Promise<void> {
    const kind = this._transportKind === 'serial' ? 'serial' : 'ble';
    const earlier = this._linkClosing;
    const { held, release } = this._holdConnections();
    try {
      if (this._mode === 'streaming') {
        // For another client's connection to the device, which would join the link and lose it.
        if (this._transport instanceof WebBluetoothTransport && this._transport.device) {
          linkClosing(this._transport.device, held);
        }
        await atMost(() => this.stopStreaming(), STOP_STREAM_LIMIT_MS);
        if (this._isStreaming()) {
          this._linkNumber++; // the stop can still end, and has nothing more to do
          try {
            this._streamStopped();
          } catch {
            /* a handler's, as where the stop ends in time */
          }
        }
      }

      this._endAll(() => {
        if (this._sync) {
          try {
            this._abortSync(new Error(opts.reason ?? 'Disconnected'));
          } catch {
            /* ignore */
          }
        }

        // A test report or throughput test cannot go on without the link, and a
        // request still waiting for its reply will not get one: end them now
        // rather than leave their callers to wait out their timeouts. The report
        // sends its best-effort stop first, while the link is still open.
        this._endCapture?.(new Error(opts.reason ?? 'Disconnected'), false);
        this._rejectPending(new Error(opts.reason ?? 'Disconnected'));
      });

      if (this._transportKind !== 'serial') {
        // Best-effort courtesy notification; swallow the rejection when the BLE
        // transport is not up (e.g. disconnect clicked mid-connect, tx not set).
        // Issued before teardown so it rides the still-open transport.
        void this.writeBytes(buildMessage(ASM_COMMAND.WRITE, ASM_PROPERTY.DEVICE_DISCONNECT), {
          withResponse: false,
        }).catch(() => {});
      }

      // Tear the transport down, unsubscribed first since we emit our own
      // 'disconnected' below (preserving the previous single emit).
      this._unwireTransport();
      const transport = this._transport;
      // And those of connections that were replaced, but share its link.
      const others = [...this._opening].filter((t) => t !== transport);
      const closed = (async () => {
        await Promise.all([earlier, ...others.map((t) => this._shut(t)), transport?.disconnect()]);
      })().catch(() => {});
      await atMost(() => closed, CLOSE_LIMIT_MS);

      this._linkNumber++;
      this._transport = null;
      this._mode = 'idle';
      this._transportKind = null;
      this.port = null;
      this.tx = this.rx = null;
      this.service = this.server = this.device = null;

      if (!quiet) this._tell(() => this.emit('disconnected', { kind }));
      release();
      await closed;
    } finally {
      release();
    }
  }

  // ---------------------------------------------------------------------------
  // Streaming
  // ---------------------------------------------------------------------------

  override async startStreaming(): Promise<void> {
    // Clear live throughput / packet-loss stats for the new streaming session.
    this._streamStats.reset();
    this._lastStreamStatsEmitMillis = 0;
    await this.setStreamingMode(true);
    this._mode = 'streaming';
    this.emit('streaming', { on: true });
  }

  override async stopStreaming(): Promise<void> {
    // Stop is best-effort. The application-level ACK for STREAM_MODE-disable rides
    // on BLE notifications, which are unacknowledged and can be dropped under
    // high-throughput streaming; the in-flight stream tail is also parsed by the
    // command path (not the CRC-gated stream scanner) once we leave streaming
    // mode, so the small ACK frame is easily lost or mis-framed. We confirm
    // delivery of the disable command via a write-with-response, then reconcile
    // local state regardless — a missing ACK must never leave the client wedged
    // in 'streaming' (which locks the UI). This mirrors the best-effort stop used
    // by Shimmer3RClient and the DEVICE_DISCONNECT path in disconnect().
    const link = this._linkNumber;
    try {
      await this.writeBytes(
        buildMessage(ASM_COMMAND.WRITE, ASM_PROPERTY.STREAM_MODE, [STREAM_MODE.DISABLE]),
        { withResponse: true },
      );
    } catch (e) {
      this._log('stopStreaming: disable write failed; reconciling state anyway:', e);
    } finally {
      // disconnect() does not wait for a write that is stuck, and the client can have
      // another link by the time it ends.
      if (this._linkNumber === link) this._streamStopped();
    }
  }

  /** Not `_mode === 'streaming'`: TypeScript takes the mode to be as it was before an await. */
  private _isStreaming(): boolean {
    return this._mode === 'streaming';
  }

  private _streamStopped(): void {
    this._mode = 'idle';
    this._resetAssembler();
    const tell = () => this.emit('streaming', { on: false });
    if (this._linkClosing) this._tell(tell);
    else tell();
  }

  // ---------------------------------------------------------------------------
  // Logged data transfer
  // ---------------------------------------------------------------------------

  async transferLoggedData(
    opts: TransferLoggedDataOptions = {},
  ): Promise<TransferLoggedDataResult> {
    const {
      fileHandle = null,
      timeoutMs = 1000,
      maxNack = 5,
      maxCrcNack = 5,
      onProgress = null,
    } = opts;

    const bleOk = !!(this.rx && this.tx);
    const serOk = !!this.port;
    if (!bleOk && !serOk) throw new Error('Not connected');
    if (this._mode === 'streaming') throw new Error('Stop streaming before TransferLoggedData');
    if (this._mode === 'logged') throw new Error('Already syncing logged data');
    // The sync takes over how incoming bytes are routed, so it must not start
    // under a request waiting for its reply or a running capture (DEV-1513).
    if (this._pending)
      throw new Error('A request is pending: wait for it before TransferLoggedData');
    const busy = this._linkBusyReason();
    if (busy) throw new Error(`Cannot start TransferLoggedData while ${busy}`);

    let writable: FileSystemWritableFileStream | null = null;
    const chunks: Uint8Array[] = [];

    if (fileHandle) writable = await fileHandle.createWritable();

    const link = this._linkNumber;
    this._mode = 'logged';
    this._resetAssembler();
    this._loggedChain = Promise.resolve();
    this._syncRxCount = 0;
    this._syncPayloadCount = 0;

    const sync: SyncSession = {
      receiving: true,
      lastReply: 'NONE',
      emptyAckCount: 0,
      nackCount: 0,
      nackCrcCount: 0,
      maxNack,
      maxCrcNack,
      lastRxAt: Date.now(),
      timeoutMs,
      bytesWritten: 0,
      lastPayloadIndex: 0,
      resolve: null!,
      reject: null!,
      timer: null,
      writable,
      chunks,
      onProgress: onProgress ?? null,
    };
    this._sync = sync;

    const donePromise = new Promise<{ ok: boolean; bytesWritten: number; payloadIndex: number }>(
      (resolve, reject) => {
        sync.resolve = resolve;
        sync.reject = reject;
      },
    );

    let watchdogRunning = false;
    sync.timer = setInterval(
      async () => {
        if (watchdogRunning) return;
        watchdogRunning = true;
        try {
          if (!this._sync?.receiving) return;
          const age = Date.now() - this._sync.lastRxAt;
          if (age < this._sync.timeoutMs) return;

          try {
            if (this._sync.lastReply === 'NONE') {
              await this.writeBytes(buildMessage(ASM_COMMAND.READ, ASM_PROPERTY.DATA), {
                withResponse: true,
              });
            } else {
              this._clearSyncRxBuffers('timeout-nack');
              await this.writeBytes(buildMessage(ASM_COMMAND.NACK_GENERIC, ASM_PROPERTY.DATA));
              this._sync.nackCount++;
              this._sync.lastReply = 'NACK';
              if (this._sync.nackCount >= this._sync.maxNack)
                throw new Error('Too many NACK timeouts');
            }
            this._sync.lastRxAt = Date.now();
          } catch (e) {
            this._abortSync(e instanceof Error ? e : new Error(String(e)));
          }
        } finally {
          watchdogRunning = false;
        }
      },
      Math.max(250, Math.floor(timeoutMs / 2)),
    );

    try {
      await this.writeBytes(buildMessage(ASM_COMMAND.READ, ASM_PROPERTY.DATA), {
        withResponse: true,
      });
      const result = await donePromise;
      await (this._loggedChain ?? Promise.resolve());

      if (!fileHandle) {
        const blob = new Blob(chunks.map(toArrayBuffer), { type: 'application/octet-stream' });
        return { ...result, blob };
      }

      return result;
    } finally {
      if (sync.timer) {
        clearInterval(sync.timer);
        sync.timer = null;
      }

      if (writable) {
        try {
          await writable.close();
        } finally {
          // The caller hears only now that the sync failed. If the link is closed by then, its
          // disconnect() is still only its tidying up.
          if (this._linkClosing || this._linkNumber !== link) this._tell(() => {});
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Request / response helpers
  // ---------------------------------------------------------------------------

  async writeBytes(
    bytes: Uint8Array | number[],
    opts: { withResponse?: boolean } = {},
  ): Promise<void> {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

    // Route through the active transport (web or injected). The transport applies
    // the correct write-with/without-response semantics.
    if (this._transport) {
      await this._transport.write(u8, { withResponse: opts.withResponse });
      return;
    }

    // Legacy fallback: a fake write characteristic injected directly onto `tx`
    // (used by unit tests that exercise the command path without a transport).
    if (!this.tx) throw new Error('Not connected');

    if (opts.withResponse) {
      await this.tx.writeValue(toArrayBuffer(u8));
      return;
    }

    const txExt = this.tx as BluetoothRemoteGATTCharacteristic & {
      writeValueWithoutResponse?(v: BufferSource): Promise<void>;
    };
    if (txExt.writeValueWithoutResponse) {
      await txExt.writeValueWithoutResponse(toArrayBuffer(u8));
    } else {
      await this.tx.writeValue(toArrayBuffer(u8));
    }
  }

  /**
   * What is using the link right now, as a phrase for an error message, or
   * null when nothing is. A request sent then would take over how incoming
   * bytes are routed: stream frames would be read as its reply and decoding
   * would stop, a sync would lose its frames, and a test report's or throughput
   * test's raw capture would be parsed as frames and lost (DEV-1513).
   */
  private _linkBusyReason(): string | null {
    if (this._mode === 'streaming') return 'streaming (call stopStreaming() first)';
    if (this._mode === 'logged') return 'logged data is being transferred';
    if (this._testReportMode) return 'a hardware test report is running';
    if (this._throughputTestMode) return 'a throughput test is running';
    return null;
  }

  /**
   * Refuse a request that would corrupt what is using the link. During a test
   * report the only request allowed is a TEST_MODE write: the report's own
   * start, or the exit that stops it ({@link stopTestMode}). During a
   * throughput test the only one is the data-transfer loop that starts it.
   */
  private _assertRequestAllowed(
    command: AsmCommand,
    property: AsmProperty,
    payloadBytes: number[] | Uint8Array,
  ): void {
    const isWrite = command === ASM_COMMAND.WRITE;
    if (this._testReportMode && isWrite && property === ASM_PROPERTY.TEST_MODE) return;
    if (
      this._throughputTestMode &&
      isWrite &&
      property === ASM_PROPERTY.DEBUG_COMMAND &&
      payloadBytes[0] === DEBUG_COMMAND_ID.TEST_DATA_TRANSFER_LOOP
    ) {
      return;
    }
    const busy = this._linkBusyReason();
    if (busy) throw new Error(`Cannot send a request while ${busy}`);
  }

  /** Reject the pending request now rather than leaving it to time out. */
  private _rejectPending(err: Error): void {
    const pending = this._pending;
    if (!pending) return;
    if (this._mode === 'command') this._mode = 'idle';
    pending.reject(err);
  }

  private async _requestByCommand(
    command: AsmCommand,
    property: AsmProperty,
    payloadBytes: number[] | Uint8Array = [],
    timeoutMs = 3000,
    acceptedCommands?: ReadonlySet<AsmCommand>,
    acceptedProperties?: ReadonlySet<AsmProperty>,
    endsWithLink = false,
  ): Promise<VerisenseCommandResponse> {
    if (this._pending) throw new Error('A request is already pending');
    // Before anything changes: a refused request must leave the stream, sync or
    // capture that is using the link exactly as it was.
    this._assertRequestAllowed(command, property, payloadBytes);
    this._mode = 'command';
    this._resetAssembler();

    const req = buildMessage(command, property, payloadBytes);
    const accepted = acceptedCommands ?? defaultAcceptedCommands(command);

    let pending!: PendingCommandRequest;
    const pendingPromise = new Promise<VerisenseCommandResponse>((resolve, reject) => {
      // Clear _pending only while it is still this request: a stale timer must
      // not clear a newer request (the bootstrap retry drops _pending and sends
      // again while the old request's timer is still running).
      const settle = () => {
        clearTimeout(t);
        if (this._pending === pending) this._pending = null;
      };
      const t = setTimeout(() => {
        settle();
        reject(new Error('Request timeout'));
      }, timeoutMs);

      pending = {
        expectedProperty: property,
        acceptedCommands: accepted,
        acceptedProperties,
        endsWithLink,
        resolve: (resp) => {
          settle();
          resolve(resp);
        },
        reject: (e) => {
          settle();
          reject(e);
        },
      };
    });
    this._pending = pending;
    // A reply that arrives during the write below can settle the request
    // before the caller holds the promise (DEV-1086), and a failed write
    // rejects it here. Neither is an unhandled rejection: the caller still
    // receives the outcome from the promise returned below.
    pendingPromise.catch(() => {});

    try {
      await this.writeBytes(req);
    } catch (e) {
      // Nothing was sent, so nothing will answer: free the link now, rather than
      // leaving every other request refused as "already pending" until the
      // timeout (DEV-1513).
      if (this._pending === pending && this._mode === 'command') this._mode = 'idle';
      pending.reject(e instanceof Error ? e : new Error(String(e)));
    }
    return pendingPromise;
  }

  async readProperty(property: AsmProperty, timeoutMs = 3000): Promise<VerisenseCommandResponse> {
    return this._requestByCommand(ASM_COMMAND.READ, property, [], timeoutMs);
  }

  async writeProperty(
    property: AsmProperty,
    payloadBytes: number[] | Uint8Array = [],
    timeoutMs = 3000,
  ): Promise<VerisenseCommandResponse> {
    return this._requestByCommand(ASM_COMMAND.WRITE, property, payloadBytes, timeoutMs);
  }

  /** A write whose ACK the firmware sends once the sensors are up
   * ({@link SENSORS_START_TIMEOUT_MS}). It ends with the link if that goes first. */
  private async _writeAndAwaitSensors(
    property: AsmProperty,
    payloadBytes: number[] | Uint8Array,
  ): Promise<void> {
    await this._requestByCommand(
      ASM_COMMAND.WRITE,
      property,
      payloadBytes,
      SENSORS_START_TIMEOUT_MS,
      undefined,
      undefined,
      true,
    );
  }

  async request(
    opcode: number,
    payloadBytes: number[] | Uint8Array = [],
    timeoutMs = 3000,
  ): Promise<{ payload: Uint8Array }> {
    const { command, property } = parseHeader(opcode & 0xff);
    const effectiveTimeoutMs =
      this._bootstrapRequestTimeoutOverride != null && timeoutMs === 3000
        ? this._bootstrapRequestTimeoutOverride.ms
        : timeoutMs;
    const rsp = await this._requestByCommand(command, property, payloadBytes, effectiveTimeoutMs);
    return { payload: rsp.payload };
  }

  // Convenience command methods (all protocol properties)
  readStatus() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.STATUS1);
  }

  async readStatusParsed(): Promise<VerisenseStatusPayload> {
    const { payload } = await this.readStatus();
    return parseStatusPayload(payload, 'status1');
  }

  readStatus2() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.STATUS2);
  }

  async readStatus2Parsed(): Promise<VerisenseStatusPayload> {
    const { payload } = await this.readStatus2();
    return parseStatusPayload(payload, 'status2');
  }

  readData() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.DATA);
  }
  readProductionConfig() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.PRODUCTION_CONFIGURATION);
  }
  readOperationalConfig() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.OPERATIONAL_CONFIGURATION);
  }
  readTime() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.TIME);
  }

  async readTimeUnixSeconds(): Promise<number> {
    const { payload } = await this.readTime();
    return asmRtcBytesToUnixSeconds(payload);
  }
  readPendingEvents() {
    return this.request(ASM_COMMAND.READ | ASM_PROPERTY.PENDING_EVENTS);
  }

  async readPendingEventsParsed(): Promise<AsmProperty[]> {
    const { payload } = await this.readPendingEvents();
    return parsePendingEvents(payload);
  }

  async writeProductionConfig(bytes: Uint8Array | number[]): Promise<void> {
    const payload = normalizeBytePayload(
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    );
    if (!payload || payload.length < 11 || payload.length > 56) {
      throw new Error('writeProductionConfig: payload length must be between 11 and 56 bytes');
    }
    await this.writeProperty(ASM_PROPERTY.PRODUCTION_CONFIGURATION, payload);
  }

  async writeOperationalConfig(bytes: Uint8Array | number[]): Promise<void> {
    const payload = normalizeBytePayload(
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    );
    if (!payload || payload.length < 50) {
      throw new Error('writeOperationalConfig: payload length must be at least 50 bytes');
    }
    // Safety interlock (mirrors firmware): never write a config with both
    // Bluetooth and USB disabled, or the device becomes unreachable for
    // reconfiguration. Apply to a copy so the caller's buffer is left untouched
    // (normalizeBytePayload returns the input reference for a Uint8Array).
    const corrected = new Uint8Array(payload);
    enforceVerisenseCommsChannelInterlock(corrected);
    // Nor Bluetooth off on firmware that loses USB with it (DEV-1096). The
    // version is looked up only for a write that turns Bluetooth off.
    if (!isVerisenseBluetoothEnabled(corrected)) {
      enforceVerisenseBluetoothOffFirmwareGuard(corrected, await this._reportedFirmwareVersion());
    }
    await this._writeAndAwaitSensors(ASM_PROPERTY.OPERATIONAL_CONFIGURATION, corrected);
  }

  async writeTime(rtc7: Uint8Array | number[]): Promise<void> {
    const payload = normalizeBytePayload(rtc7 instanceof Uint8Array ? rtc7 : new Uint8Array(rtc7));
    if (!payload || payload.length !== 7) {
      throw new Error('writeTime: payload must be exactly 7 bytes');
    }
    await this.writeProperty(ASM_PROPERTY.TIME, payload);
  }

  /**
   * Write a raw timestamp to the device RWC. NOTE: the Verisense time-sync
   * contract is that the RWC holds the base station's LOCAL civil time (unix
   * seconds with the local timezone offset baked in), not UTC - callers
   * syncing "now" should use {@link writeTimeLocalNow} rather than passing
   * `Date.now()/1000` here.
   */
  async writeTimeUnixSeconds(unixSeconds: number): Promise<void> {
    await this.writeTime(unixSecondsToAsmRtcBytes(unixSeconds));
  }

  /**
   * Synchronise the device RWC to the host's current LOCAL civil time - the
   * documented Verisense time-sync semantics ("the Base Station's local
   * time"). The downstream file parser relies on this domain for its
   * midnight/midday CSV splits and "Local =" header times.
   *
   * @returns the unix-seconds value written (local-civil domain).
   */
  async writeTimeLocalNow(): Promise<number> {
    const civilUnixSeconds = localCivilUnixSecondsNow();
    await this.writeTimeUnixSeconds(civilUnixSeconds);
    return civilUnixSeconds;
  }

  /**
   * Request the Verisense firmware to expose the Nordic Secure DFU service.
   *
   * Writes the ASM `DFU_MODE` property. The firmware treats this as a request
   * to enable the buttonless DFU service but does NOT reboot or expose the
   * service immediately — it enables it on the next BLE disconnect. The host
   * must therefore disconnect and reconnect before the Nordic DFU service (and
   * {@link rebootToDfuBootloader}) become available on the connection.
   */
  async enableDfuServiceOnNextDisconnect(): Promise<void> {
    await this.writeProperty(ASM_PROPERTY.DFU_MODE, []);
  }

  /**
   * Request a reboot straight into the DFU bootloader over the USB serial
   * transport.
   *
   * Writes the same ASM `DFU_MODE` property, but the firmware's USB handling
   * differs from BLE: it ACKs and resets into the bootloader ~300 ms later
   * (the delay lets the ACK drain), after which THIS serial port disappears
   * and the bootloader enumerates as its own USB CDC device (0x1915/0x521F,
   * "Verisense DFU" — see `VERISENSE_USB_DFU_PORT_FILTERS`). Expect the
   * transport to drop shortly after this resolves.
   *
   * Firmware running on a BLE-only (v2) bootloader NACKs instead of
   * rebooting (`isUsbDfuUnsupportedError` classifies the rejection); fall
   * back to the BLE DFU flow there. Only meaningful on a serial connection —
   * over BLE the same property write follows the
   * {@link enableDfuServiceOnNextDisconnect} semantics.
   */
  async requestUsbDfuBootloaderReboot(): Promise<void> {
    await this.writeProperty(ASM_PROPERTY.DFU_MODE, []);
  }

  /**
   * Reboot the device straight into the Nordic Secure DFU bootloader using the
   * buttonless DFU service.
   *
   * Requires the Nordic DFU service to already be active on the current BLE
   * connection — call {@link enableDfuServiceOnNextDisconnect}, then disconnect
   * and reconnect first. Writes the "Enter Bootloader" op-code (0x01) to the
   * buttonless DFU control-point characteristic; the device acknowledges via an
   * indication, then disconnects and resets into the bootloader.
   *
   * @param options.waitForDisconnect      Resolve only once the device drops the
   *   link (i.e. has begun rebooting). Default `true`.
   * @param options.disconnectAfterCommand Force a local GATT disconnect if the
   *   device has not dropped the link itself. Default `true`.
   * @param options.timeoutMs              Max time to wait for the device to
   *   disconnect after the command. Default `10000`.
   */
  async rebootToDfuBootloader(
    options: {
      waitForDisconnect?: boolean;
      disconnectAfterCommand?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<void> {
    const { waitForDisconnect = true, disconnectAfterCommand = true, timeoutMs = 10000 } = options;

    if (this._transportKind !== 'ble' || !this.server || !this.device?.gatt?.connected) {
      throw new Error('rebootToDfuBootloader: requires an active BLE connection');
    }

    let dfuService: BluetoothRemoteGATTService;
    try {
      dfuService = await this.server.getPrimaryService(NORDIC_DFU_SERVICE);
    } catch {
      throw new Error(
        'rebootToDfuBootloader: Nordic DFU service is not present on this connection. ' +
          'Call enableDfuServiceOnNextDisconnect(), then disconnect and reconnect first.',
      );
    }

    // The buttonless control point lives under one of two UUIDs depending on
    // whether the firmware shares its bonds with the bootloader.
    let controlPoint: BluetoothRemoteGATTCharacteristic | null = null;
    for (const uuid of [NORDIC_DFU_BUTTONLESS_WITHOUT_BONDS, NORDIC_DFU_BUTTONLESS_WITH_BONDS]) {
      try {
        controlPoint = await dfuService.getCharacteristic(uuid);
        break;
      } catch {
        /* try the next variant */
      }
    }
    if (!controlPoint) {
      throw new Error(
        'rebootToDfuBootloader: buttonless DFU control-point characteristic not found',
      );
    }

    // Start watching for the disconnect before issuing the command so we never
    // miss the event if the device reboots immediately.
    const disconnected = waitForDisconnect ? this._waitForGattDisconnect(timeoutMs) : null;

    // The buttonless control point delivers its response via indications;
    // subscribe so the firmware sends it before resetting. Some stacks reject a
    // duplicate subscription — the command write below still succeeds.
    try {
      await controlPoint.startNotifications();
    } catch {
      /* ignore — indication subscription is best-effort */
    }

    const cp = controlPoint as BluetoothRemoteGATTCharacteristic & {
      writeValueWithResponse?(value: BufferSource): Promise<void>;
    };
    const payload = Uint8Array.from([NORDIC_DFU_OP_ENTER_BOOTLOADER]);
    if (cp.writeValueWithResponse) {
      await cp.writeValueWithResponse(toArrayBuffer(payload));
    } else {
      await cp.writeValue(toArrayBuffer(payload));
    }

    if (disconnected) {
      const didDisconnect = await disconnected;
      if (!didDisconnect && disconnectAfterCommand && this.device?.gatt?.connected) {
        try {
          closeLink(this.device);
        } catch {
          /* ignore */
        }
      }
    } else if (disconnectAfterCommand && this.device?.gatt?.connected) {
      try {
        closeLink(this.device);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Resolve when the BLE link drops (`gattserverdisconnected`), or after
   * `timeoutMs`. Resolves `true` if the device disconnected, `false` on timeout.
   */
  private _waitForGattDisconnect(timeoutMs: number): Promise<boolean> {
    const device = this.device;
    if (!device || !device.gatt?.connected) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onDisconnect = () => finish(true);
      const finish = (didDisconnect: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          device.removeEventListener('gattserverdisconnected', onDisconnect);
        } catch {
          /* ignore */
        }
        resolve(didDisconnect);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      device.addEventListener('gattserverdisconnected', onDisconnect);
    });
  }

  async runTestMode(testPayload: Uint8Array | number[]): Promise<void> {
    const payload = normalizeBytePayload(
      testPayload instanceof Uint8Array ? testPayload : new Uint8Array(testPayload),
    );
    if (!payload || payload.length < 2) {
      throw new Error('runTestMode: payload must contain at least [testId, hwMajor]');
    }
    await this.writeProperty(ASM_PROPERTY.TEST_MODE, payload);
  }

  async runHardwareTest(
    testId: TestModeId,
    hwMajor: number,
    hwMinor = 0,
    hwInternal = 0,
  ): Promise<void> {
    const payload = new Uint8Array([
      testId & 0xff,
      hwMajor & 0xff,
      hwMinor & 0xff,
      hwInternal & 0xff,
      (hwInternal >> 8) & 0xff,
    ]);
    await this.runTestMode(payload);
  }

  /**
   * Ask the device to stop/exit any running test, including an in-progress
   * hardware test report (TEST_MODE "exit", id 0x00). The firmware acts on this
   * from interrupt context, so it aborts the blocking report promptly instead of
   * running it to completion against a connection no one is reading. Best-effort
   * and safe to call when no test is running.
   */
  async stopTestMode(hwMajor = 0, hwMinor = 0, hwInternal = 0): Promise<void> {
    await this.runTestMode([
      0x00,
      hwMajor & 0xff,
      hwMinor & 0xff,
      hwInternal & 0xff,
      (hwInternal >> 8) & 0xff,
    ]);
  }

  async runHardwareTestReport(
    hwMajor: number,
    hwMinor = 0,
    hwInternal = 0,
    opts: RunHardwareTestReportOptions = {},
  ): Promise<string> {
    const timeoutMs = Math.max(1000, Math.trunc(opts.timeoutMs ?? 120000));
    const completionIdleMs = Math.max(100, Math.trunc(opts.completionIdleMs ?? 1200));
    const marker = String(opts.marker ?? '').trim();
    const endMarker = String(
      opts.endMarker ??
        (marker.includes('TEST START') ? marker.replace('TEST START', 'TEST END') : ''),
    ).trim();
    const factoryTestType = Math.max(0, Math.min(0xff, Math.trunc(opts.factoryTestType ?? 0)));
    const abortSignal = opts.signal ?? null;
    const onChunk = typeof opts.onChunk === 'function' ? opts.onChunk : null;

    // Refuse before arming anything. A report refused later, from its start
    // request, would clear the capture flag of whatever holds the link and
    // send the device a stop on its behalf (DEV-1513).
    if (this._pending) throw new Error('A request is already pending');
    const busy = this._linkBusyReason();
    if (busy) throw new Error(`Cannot start a hardware test report while ${busy}`);

    const TEST_REPORT_MODE_ID = 0xfe;
    const payload = new Uint8Array([
      TEST_REPORT_MODE_ID,
      hwMajor & 0xff,
      hwMinor & 0xff,
      hwInternal & 0xff,
      (hwInternal >> 8) & 0xff,
      factoryTestType & 0xff,
    ]);

    return new Promise<string>((resolve, reject) => {
      let done = false;
      let aggregate = '';
      let decoder: TextDecoder;
      try {
        decoder = new TextDecoder('latin1');
      } catch {
        decoder = new TextDecoder();
      }
      let sawMarker = marker.length === 0;
      const effectiveIdleMs = Math.max(completionIdleMs, 10000);
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let off: (() => void) | null = null;
      let onAbort: (() => void) | null = null;

      const sanitizeChunk = (text: string): string => {
        // Drop control bytes that occasionally appear in factory stream noise
        // while preserving CR/LF/TAB for report formatting.
        // eslint-disable-next-line no-control-regex -- intentionally strips binary control bytes
        return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
      };

      const cleanup = () => {
        this._testReportMode = false;
        this._endCapture = null;
        if (off) {
          try {
            off();
          } catch {
            /* ignore */
          }
          off = null;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (abortSignal && onAbort) {
          try {
            abortSignal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
          onAbort = null;
        }
      };

      const finish = (err?: Error, sendStop = true) => {
        if (done) return;
        done = true;
        cleanup();
        if (err) {
          // Best-effort: tell the device to stop the in-progress test/report so it
          // doesn't keep running a blocking suite against a connection no one is
          // reading (dialog closed / aborted / timed out). The firmware acts on
          // this from interrupt context, so the report aborts promptly. Not when
          // the link has gone: the firmware ends the report itself then.
          if (sendStop) void this.stopTestMode(hwMajor, hwMinor, hwInternal).catch(() => {});
          reject(err);
          return;
        }
        const tail = decoder.decode();
        if (tail) {
          aggregate += tail;
        }
        resolve(aggregate);
      };

      const scheduleIdleFinish = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!sawMarker) return;
          finish();
        }, effectiveIdleMs);
      };

      // An inactivity timeout, not a cap on the whole report: re-armed by every
      // chunk, so a report that keeps streaming is never cut off part-way.
      const armTimeout = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        timeoutTimer = setTimeout(() => {
          finish(new Error(`runHardwareTestReport timeout: no report data for ${timeoutMs} ms`));
        }, timeoutMs);
      };

      off = this.on<Uint8Array>('testReportChunk', (rawChunk) => {
        if (done || !rawChunk?.length) return;
        armTimeout();

        const chunk = sanitizeChunk(decoder.decode(rawChunk, { stream: true }));
        if (!chunk.length) return;

        aggregate += chunk;
        if (!sawMarker && marker.length > 0 && aggregate.includes(marker)) {
          sawMarker = true;
        }

        const sawEndMarker =
          (endMarker.length > 0 && aggregate.includes(endMarker)) || /TEST END/.test(aggregate);

        if (sawEndMarker) {
          finish();
          return;
        }

        if (onChunk) {
          try {
            onChunk(chunk, aggregate);
          } catch {
            /* ignore callback errors */
          }
        }

        if (sawMarker) {
          scheduleIdleFinish();
        }
      });

      armTimeout();

      if (abortSignal) {
        if (abortSignal.aborted) {
          finish(new Error('runHardwareTestReport aborted'));
          return;
        }
        onAbort = () => finish(new Error('runHardwareTestReport aborted'));
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      // Enable test report mode before sending command
      this._endCapture = (err, linkGone) => finish(err, !linkGone);
      this._testReportMode = true;
      void this.runTestMode(payload).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        finish(new Error(`runHardwareTestReport failed to start test mode: ${msg}`));
      });
    });
  }

  private _buildDebugPayload(
    debugId: DebugCommandId,
    args: Uint8Array | number[] = [],
  ): Uint8Array {
    const argBytes = args instanceof Uint8Array ? args : new Uint8Array(args);
    const payload = new Uint8Array(1 + argBytes.length);
    payload[0] = debugId & 0xff;
    payload.set(argBytes, 1);
    return payload;
  }

  private _debugIndexArgs(index: number): number[] {
    const i = Math.max(0, Math.min(0xff, Math.trunc(index)));
    return i > 0 ? [i] : [];
  }

  private _waitForDebugResponse(timeoutMs = 3000): Promise<{ payload: Uint8Array }> {
    return new Promise((resolve, reject) => {
      let done = false;
      let off: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (off) {
          try {
            off();
          } catch {
            /* ignore */
          }
          off = null;
        }
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      off = this.on<{
        header: number;
        command: AsmCommand;
        property: AsmProperty;
        payload: Uint8Array;
      }>('commandPayload', (evt) => {
        if (done || !evt) return;
        if (evt.command !== ASM_COMMAND.RESPONSE || evt.property !== ASM_PROPERTY.DEBUG_COMMAND)
          return;
        done = true;
        cleanup();
        resolve({ payload: evt.payload ?? new Uint8Array(0) });
      });

      timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('Debug response timeout'));
      }, timeoutMs);
    });
  }

  async readDebugCommand(
    debugId: DebugCommandId,
    args: Uint8Array | number[] = [],
    timeoutMs = 3000,
  ): Promise<{ payload: Uint8Array }> {
    const payload = this._buildDebugPayload(debugId, args);
    const debugAcceptedProps = new Set<AsmProperty>([ASM_PROPERTY.DEBUG_COMMAND, 0 as AsmProperty]);

    // Python flow: WRITE DEBUG command, optional empty/transient frame, then RESPONSE DEBUG payload.
    const responsePromise = this._waitForDebugResponse(timeoutMs);
    try {
      await this._requestByCommand(
        ASM_COMMAND.WRITE,
        ASM_PROPERTY.DEBUG_COMMAND,
        payload,
        timeoutMs,
        undefined,
        debugAcceptedProps,
      );
      return await responsePromise;
    } catch (e) {
      void responsePromise.catch(() => {});
      const msg = e instanceof Error ? e.message : String(e);
      const isDebugNack = /NACK command=0x(?:50|60|70) property=0x9/i.test(msg);
      const isDebugAckPropertyZero = /Unexpected response property 0x0 \(expected 0x9\)/i.test(msg);
      if (isDebugNack || isDebugAckPropertyZero) {
        return this._waitForDebugResponse(timeoutMs);
      }
      throw e;
    }
  }

  async sendDebugCommand(
    debugId: DebugCommandId,
    args: Uint8Array | number[] = [],
    timeoutMs = 3000,
  ): Promise<{ payload: Uint8Array }> {
    const rsp = await this._requestByCommand(
      ASM_COMMAND.WRITE,
      ASM_PROPERTY.DEBUG_COMMAND,
      this._buildDebugPayload(debugId, args),
      timeoutMs,
    );
    return { payload: rsp.payload };
  }

  /**
   * Stream a MAX32674C algorithm-hub firmware image (.msbl) to the device and
   * flash it into the hub via the Maxim bootloader. This is a one-time factory
   * operation: it blocks the device for ~1-2 minutes while the hub flash is
   * erased and each page is written. Only SR68 Pulse+ hardware (the only board
   * carrying the hub) accepts it — other hardware NACKs the BEGIN stage.
   *
   * The image is refused, before anything is sent, unless its header says
   * `msbl` and names the hub's die, `MAX32670`. BEGIN erases the hub's
   * application and the device does not read the target, so an image for
   * another part, such as a MAX32664's (`MAX32660`), would leave the hub empty.
   * The C-keyed and development-keyed builds both name `MAX32670`, so this
   * cannot tell which key an image carries.
   *
   * @param msbl       raw .msbl file bytes
   * @param onProgress optional progress callback (pagesDone, totalPages)
   * @returns the hub application firmware version string read back after flashing
   */
  async uploadHubFirmware(
    msbl: Uint8Array | number[],
    onProgress?: (pagesDone: number, totalPages: number) => void,
  ): Promise<string> {
    const img = msbl instanceof Uint8Array ? msbl : new Uint8Array(msbl);
    if (img.length < MSBL.HEADER_SIZE) {
      throw new Error('uploadHubFirmware: file is too small to be a valid .msbl');
    }

    const magic = msblAscii(img, 0, MSBL.MAGIC.length);
    if (magic !== MSBL.MAGIC) {
      throw new Error(
        `uploadHubFirmware: not a .msbl image (header starts "${magic}", expected "${MSBL.MAGIC}"); nothing was sent`,
      );
    }
    const target = msblAscii(img, MSBL.OFF_TARGET, MSBL.TARGET_LEN);
    if (target !== MSBL.HUB_TARGET) {
      throw new Error(
        `uploadHubFirmware: this .msbl is built for "${target}", not the MAX32674C algorithm hub ` +
          `(expected "${MSBL.HUB_TARGET}"); nothing was sent and the hub was not erased`,
      );
    }

    const numPages = img[MSBL.OFF_NUMPAGES] | (img[MSBL.OFF_NUMPAGES + 1] << 8);
    const expectedLen = MSBL.HEADER_SIZE + numPages * MSBL.PAGE_FILE_BYTES;
    if (numPages === 0 || img.length < expectedLen) {
      throw new Error(
        `uploadHubFirmware: invalid .msbl (pages=${numPages}, length=${img.length}, expected>=${expectedLen})`,
      );
    }

    await this._assertHubUploadLinkSupported();

    // BEGIN: device enters bootloader, programs IV/auth/page-count, erases flash.
    try {
      await this._requestByCommand(
        ASM_COMMAND.WRITE,
        ASM_PROPERTY.DEBUG_COMMAND,
        this._buildHubUploadPayload(HUB_FW_UPLOAD_STAGE.BEGIN, img.subarray(0, MSBL.HEADER_SIZE)),
        15000,
      );
    } catch (e) {
      throw new Error(`Hub FW upload BEGIN failed: ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      });
    }

    // Pages: stream each page in order, awaiting ACK_NEXT_STAGE (page flashed).
    const MAX_PAGE_RETRIES = 5;
    for (let page = 0; page < numPages; page++) {
      const base = MSBL.HEADER_SIZE + page * MSBL.PAGE_FILE_BYTES;
      const pageBytes = img.subarray(base, base + MSBL.PAGE_FILE_BYTES);

      let attempt = 0;
      for (;;) {
        try {
          await this._sendHubPage(page, pageBytes);
          break;
        } catch (e) {
          if (++attempt >= MAX_PAGE_RETRIES) {
            await this._abortHubUpload();
            throw new Error(
              `Hub FW upload failed at page ${page + 1}/${numPages} after ${attempt} attempts: ${
                e instanceof Error ? e.message : String(e)
              }`,
              { cause: e },
            );
          }
        }
      }
      onProgress?.(page + 1, numPages);
    }

    // END: device resets the hub to application mode and returns its FW version.
    const endRsp = await this._requestByCommand(
      ASM_COMMAND.WRITE,
      ASM_PROPERTY.DEBUG_COMMAND,
      this._buildHubUploadPayload(HUB_FW_UPLOAD_STAGE.END),
      8000,
    );
    return new TextDecoder().decode(endRsp.payload).replace(/\0+$/, '').trim();
  }

  /**
   * Refuse a hub FW upload, before BEGIN erases the hub, over a byte-stream
   * link (USB) to firmware that cannot pace it. The mid-page chunks get no
   * reply: BLE's write response paces them, but a Web Serial write returns
   * once the bytes are buffered, and firmware before
   * {@link HUB_FW_UPLOAD_STREAM_MIN_FW} misframed back-to-back packets, so the
   * upload timed out at page 1 with the hub erased (DEV-1816). A sensor that
   * reports no firmware version is refused too.
   */
  private async _assertHubUploadLinkSupported(): Promise<void> {
    if (this._transport?.capabilities.framed !== false) return;
    const fw = await this._reportedFirmwareVersion();
    const min = HUB_FW_UPLOAD_STREAM_MIN_FW;
    if (fw && compareVerisenseFirmwareVersion(fw, min) >= 0) return;
    throw new Error(
      `uploadHubFirmware: over USB the hub upload needs firmware >= ${formatVerisenseFirmwareVersion(min)} ` +
        `(this sensor reports ${fw ? formatVerisenseFirmwareVersion(fw) : 'no firmware version'}); ` +
        'upload it over BLE instead. Nothing was sent and the hub was not erased',
    );
  }

  /** Build a debug payload `[HUB_FW_UPLOAD, stage, ...stageArgs]`. */
  private _buildHubUploadPayload(stage: number, stageArgs: Uint8Array | number[] = []): Uint8Array {
    const a = stageArgs instanceof Uint8Array ? stageArgs : new Uint8Array(stageArgs);
    const staged = new Uint8Array(1 + a.length);
    staged[0] = stage & 0xff;
    staged.set(a, 1);
    return this._buildDebugPayload(DEBUG_COMMAND_ID.HUB_FW_UPLOAD, staged);
  }

  /** Send one 8208-byte page as in-order <=64-byte chunks; await ACK_NEXT_STAGE. */
  private async _sendHubPage(page: number, pageBytes: Uint8Array): Promise<void> {
    const CHUNK = 64; // keep each packet within the device's ~96-byte RX buffer
    const total = pageBytes.length;

    for (let off = 0; off < total; off += CHUNK) {
      const end = Math.min(off + CHUNK, total);
      const isFinal = end >= total;

      const args = new Uint8Array(4 + (end - off));
      args[0] = page & 0xff;
      args[1] = (page >> 8) & 0xff;
      args[2] = off & 0xff;
      args[3] = (off >> 8) & 0xff;
      args.set(pageBytes.subarray(off, end), 4);
      const payload = this._buildHubUploadPayload(HUB_FW_UPLOAD_STAGE.PAGE_CHUNK, args);

      if (isFinal) {
        // Final chunk completes the page; the device flashes it (~0.7 s) and
        // replies ACK_NEXT_STAGE (or NACK on failure -> throws -> page retry).
        await this._requestByCommand(ASM_COMMAND.WRITE, ASM_PROPERTY.DEBUG_COMMAND, payload, 6000);
      } else {
        // Mid-page chunk: no application-level reply from the device. Over
        // BLE the write response paces it; over USB, which ignores
        // withResponse, the firmware's USB flow control does, from the version
        // _assertHubUploadLinkSupported() requires (DEV-1816).
        await this.writeBytes(
          buildMessage(ASM_COMMAND.WRITE, ASM_PROPERTY.DEBUG_COMMAND, payload),
          {
            withResponse: true,
          },
        );
      }
    }
  }

  /** Best-effort abort: tell the device to reset the hub back to application mode. */
  private async _abortHubUpload(): Promise<void> {
    try {
      await this._requestByCommand(
        ASM_COMMAND.WRITE,
        ASM_PROPERTY.DEBUG_COMMAND,
        this._buildHubUploadPayload(HUB_FW_UPLOAD_STAGE.ABORT),
        5000,
      );
    } catch {
      /* best effort */
    }
  }

  /** Read the flash lookup table. The read walks the whole flash on-device
   * and can time out on busy sensors, so `retries` re-issues the command
   * (total attempts = retries + 1) before giving up. Non-finite or negative
   * `retries` is treated as 0; rejections are always `Error` instances. */
  async readFlashLookupTable(
    index = 0,
    timeoutMs = 12000,
    retries = 0,
  ): Promise<{ payload: Uint8Array }> {
    const extraAttempts = Number.isFinite(retries) ? Math.max(0, Math.trunc(retries)) : 0;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= extraAttempts; attempt++) {
      try {
        return await this.readDebugCommand(
          DEBUG_COMMAND_ID.FLASH_LOOKUP_TABLE_READ,
          this._debugIndexArgs(index),
          timeoutMs,
        );
      } catch (e) {
        lastError = e;
      }
    }
    if (lastError instanceof Error) throw lastError;
    throw new Error(lastError == null ? 'readFlashLookupTable: read failed' : String(lastError));
  }

  async readRealWorldClockScheduler(index = 0): Promise<{ payload: Uint8Array }> {
    return this.readDebugCommand(DEBUG_COMMAND_ID.RWC_SCHEDULER_READ, this._debugIndexArgs(index));
  }

  async readRealWorldClockSchedulerParsed(index = 0): Promise<VerisenseSchedulerDebugPayload> {
    const { payload } = await this.readRealWorldClockScheduler(index);
    return parseSchedulerDebugPayload(payload);
  }

  async loadTestLookupTable(index = 0): Promise<{ payload: Uint8Array }> {
    return this.readDebugCommand(
      DEBUG_COMMAND_ID.LOAD_TEST_LOOKUP_TABLE,
      this._debugIndexArgs(index),
    );
  }

  async checkPayloadCrcErrors(index = 0): Promise<{ payload: Uint8Array }> {
    return this.readDebugCommand(
      DEBUG_COMMAND_ID.CHECK_PAYLOAD_CRC_ERRORS,
      this._debugIndexArgs(index),
    );
  }

  async checkPayloadCrcErrorsParsed(index = 0): Promise<number[]> {
    const { payload } = await this.checkPayloadCrcErrors(index);
    return parsePayloadCrcErrorBankIndexes(payload);
  }

  async readEventLog(index = 0): Promise<{ payload: Uint8Array }> {
    return this.readDebugCommand(DEBUG_COMMAND_ID.READ_EVENT_LOG, this._debugIndexArgs(index));
  }

  async readEventLogParsed(index = 0): Promise<VerisenseEventLogEntry[]> {
    const { payload } = await this.readEventLog(index);
    return parseEventLogPayload(payload);
  }

  async readRecordBufferDetails(index = 0): Promise<{ payload: Uint8Array }> {
    return this.readDebugCommand(
      DEBUG_COMMAND_ID.READ_RECORD_BUFFER_DETAILS,
      this._debugIndexArgs(index),
    );
  }

  async readRecordBufferDetailsParsed(index = 0): Promise<VerisenseRecordBufferDetails[]> {
    const { payload } = await this.readRecordBufferDetails(index);
    return parseRecordBufferDetailsPayload(payload);
  }

  async eraseOperationalConfig(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.ERASE_OPERATIONAL_CONFIG);
  }

  async eraseProductionConfig(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.ERASE_PRODUCTION_CONFIG);
  }

  async clearPendingEvents(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.CLEAR_PENDING_EVENTS);
  }

  async eraseAllLoggedData(timeoutMs = 12000): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.ERASE_FLASH_AND_LOOKUP_TABLE, [], timeoutMs);
  }

  /**
   * Low-level: ask the device to saturate the link with dummy data for
   * `durationMs` milliseconds (debug command 0x0B). The device ACKs immediately
   * and then blasts a fixed 244-byte buffer as fast as the link will accept it.
   *
   * This only starts the blast; it does not measure anything. Prefer
   * {@link runThroughputTest}, which sends this command and measures the
   * throughput actually received at the host.
   *
   * @param durationMs Blast duration in milliseconds (clamped to the protocol's 0..65535 range).
   */
  async testDataTransferLoop(durationMs: number): Promise<void> {
    const clamped = Math.max(0, Math.min(0xffff, Math.trunc(durationMs)));
    await this.sendDebugCommand(DEBUG_COMMAND_ID.TEST_DATA_TRANSFER_LOOP, [
      clamped & 0xff,
      (clamped >> 8) & 0xff,
    ]);
  }

  /**
   * Measure the maximum throughput of the link in use, independent of sensor
   * configuration. Asks the device to blast dummy data for `durationMs`
   * (see {@link testDataTransferLoop}) and measures the goodput actually
   * received at the host.
   *
   * Nothing here is BLE-specific: the blast is counted as it arrives on the
   * attached transport, so this measures a Web Serial link as readily as a
   * Web Bluetooth one. Over BLE the rate is governed by the negotiated PHY,
   * connection interval, MTU and packets per connection interval; over serial
   * by that link's own ceiling. Either way it is the real link that is
   * measured, not any sensor's sample rate.
   *
   * The measurement finishes when the device falls silent for `idleMs` after
   * the blast (or when the overall safety timeout elapses).
   *
   * @returns received byte/packet counts and the computed throughput.
   */
  async runThroughputTest(opts: ThroughputTestOptions = {}): Promise<ThroughputTestResult> {
    const durationMs = Math.max(100, Math.min(60000, Math.trunc(opts.durationMs ?? 5000)));
    const idleMs = Math.max(100, Math.min(5000, Math.trunc(opts.idleMs ?? 600)));
    const overallTimeoutMs = Math.max(
      durationMs + 1000,
      Math.trunc(opts.timeoutMs ?? durationMs + 5000),
    );
    const abortSignal = opts.signal ?? null;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    // Refuse before arming anything, for the same reason as a test report: a
    // test refused by its start request would clear the capture flag of
    // whatever holds the link (DEV-1513).
    if (this._pending) throw new Error('A request is already pending');
    const busy = this._linkBusyReason();
    if (busy) throw new Error(`Cannot start a throughput test while ${busy}`);

    return new Promise<ThroughputTestResult>((resolve, reject) => {
      let done = false;
      let bytes = 0;
      let packets = 0;
      let firstByteMs = 0;
      let lastByteMs = 0;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let off: (() => void) | null = null;
      let onAbort: (() => void) | null = null;

      const buildResult = (): ThroughputTestResult => {
        const elapsedMs =
          packets > 1 && lastByteMs > firstByteMs ? lastByteMs - firstByteMs : durationMs;
        const bps = elapsedMs > 0 ? (bytes * 1000) / elapsedMs : 0;
        return {
          bytesReceived: bytes,
          packetsReceived: packets,
          durationRequestedMs: durationMs,
          elapsedMs,
          throughputBytesPerSec: bps,
          throughputKBps: bps / 1000,
          throughputKbps: (bps * 8) / 1000,
        };
      };

      const cleanup = () => {
        this._throughputTestMode = false;
        this._endCapture = null;
        if (off) {
          try {
            off();
          } catch {
            /* ignore */
          }
          off = null;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (abortSignal && onAbort) {
          try {
            abortSignal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
          onAbort = null;
        }
      };

      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        cleanup();
        if (err) reject(err);
        else resolve(buildResult());
      };

      const scheduleIdleFinish = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          // Only finish on idle once data has actually started arriving.
          if (packets > 0) finish();
        }, idleMs);
      };

      off = this.on<number>('throughputChunk', (len) => {
        if (done || !len) return;
        const now = nowMillis();
        if (packets === 0) firstByteMs = now;
        lastByteMs = now;
        bytes += len;
        packets++;
        if (onProgress) {
          try {
            onProgress(buildResult());
          } catch {
            /* ignore callback errors */
          }
        }
        scheduleIdleFinish();
      });

      // Safety net: the device stops after durationMs, so the idle gap should
      // normally finish first. If it never does, finalize with what we have.
      timeoutTimer = setTimeout(() => finish(), overallTimeoutMs);

      if (abortSignal) {
        if (abortSignal.aborted) {
          finish(new Error('runThroughputTest aborted'));
          return;
        }
        onAbort = () => finish(new Error('runThroughputTest aborted'));
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      // Enable raw-count mode before sending so no blast bytes are missed. The
      // ACK is consumed by the normal command path (while _pending is set); the
      // dummy blast that follows is counted by the _feedStreamBytes branch.
      this._endCapture = (err) => finish(err);
      this._throughputTestMode = true;
      void this.testDataTransferLoop(durationMs).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        finish(new Error(`runThroughputTest failed to start: ${msg}`));
      });
    });
  }

  /**
   * @deprecated Renamed to {@link runThroughputTest}. The old name said BLE,
   * but the measurement counts whatever arrives on the attached transport and
   * is used over Web Serial too. Kept so existing callers — including the
   * consoles running an older vendored build — keep working; it forwards
   * unchanged.
   */
  async runBleThroughputTest(opts: ThroughputTestOptions = {}): Promise<ThroughputTestResult> {
    return this.runThroughputTest(opts);
  }

  async ledTest(ledIndex: number): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.LED_TEST, [ledIndex & 0xff]);
  }

  /**
   * Run the MAX86xxx PPG LED test — `start` lights the PPG LEDs, `!start`
   * turns them back off.
   *
   * Since DEV-973 (firmware commit `b98c113c3`) the device NACKs this command
   * when it cannot talk to the PPG chip, where it previously ACKed
   * unconditionally. A rejection therefore no longer means "unsupported": on
   * hardware known to carry a MAX86xxx it means the PPG bus is wedged, and the
   * LEDs are unlit *because the test never ran*. Callers must not present that
   * to an operator as a dead-LED fault — see {@link classifyPpgLedTestFailure}
   * for why the NACK cannot be disambiguated from the reply alone.
   *
   * @throws {@link VerisensePpgLedTestError} tagged with a `reason` — every
   *         failure of this command is re-thrown classified.
   */
  async max86xxxLedTest(start: boolean): Promise<void> {
    try {
      await this.sendDebugCommand(DEBUG_COMMAND_ID.MAX86XXX_LED_TEST, [start ? 0x01 : 0x00]);
    } catch (e) {
      throw classifyPpgLedTestFailure(e, {
        hardwarePpgSupport: this._cachedHardwarePpgSupport(),
      });
    }
  }

  /**
   * PPG support of the connected hardware, from the production config already
   * cached on this client. Deliberately does not read from the device: this is
   * called on a failure path where the unit may be in a bad state, and a
   * second round-trip could turn one classified failure into a timeout.
   */
  private _cachedHardwarePpgSupport(): boolean | null {
    const blob = this.productionConfig;
    if (!blob?.length || this._isErasedBlob(blob)) return null;
    try {
      return resolveHardwarePpgSupport(parseProductionConfigPayload(blob));
    } catch {
      return null;
    }
  }

  async startPowerProfilerTest(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.POWER_PROFILER_TEST);
  }

  async requestSystemReset(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.SYSTEM_RESET);
  }

  async startIcPowerConsumptionTest(loopCount: number, stageIntervalMs: number): Promise<void> {
    const clampedLoopCount = Math.max(0, Math.min(0xffff, Math.trunc(loopCount)));
    const clampedStageInterval = Math.max(0, Math.min(0xffff, Math.trunc(stageIntervalMs)));
    await this.sendDebugCommand(DEBUG_COMMAND_ID.IC_POWER_CONSUMPTION_TEST, [
      clampedLoopCount & 0xff,
      (clampedLoopCount >> 8) & 0xff,
      clampedStageInterval & 0xff,
      (clampedStageInterval >> 8) & 0xff,
    ]);
  }

  async deleteAllBonds(): Promise<void> {
    await this.sendDebugCommand(DEBUG_COMMAND_ID.DELETE_ALL_BONDS);
  }

  private async _assertBleLinkDebugSupported(): Promise<void> {
    let parsed: ProductionConfig | null;

    if (this.productionConfig?.length) {
      if (this._isErasedBlob(this.productionConfig)) {
        throw new Error(
          'BLE link debug commands require firmware >= 1.4.23, but production config is erased.',
        );
      }
      parsed = parseProductionConfigPayload(this.productionConfig);
    } else {
      parsed = await this.readProductionConfigFromDevice();
      if (this._isErasedBlob(this.productionConfig)) {
        throw new Error(
          'BLE link debug commands require firmware >= 1.4.23, but production config is erased.',
        );
      }
    }

    const current = {
      major: Number(parsed.revFwMajor),
      minor: Number(parsed.revFwMinor),
      internal: Number(parsed.revFwInternal),
    };
    if (
      !Number.isFinite(current.major) ||
      !Number.isFinite(current.minor) ||
      !Number.isFinite(current.internal)
    ) {
      throw new Error(
        'BLE link debug commands require firmware >= 1.4.23, but firmware version is unavailable.',
      );
    }

    const min = BLE_LINK_MIN_FW;
    if (compareVerisenseFirmwareVersion(current, min) < 0) {
      throw new Error(
        `BLE link debug commands require firmware >= ${formatVerisenseFirmwareVersion(min)} (current ${formatVerisenseFirmwareVersion(current)}).`,
      );
    }
  }

  async readBleLinkParams(): Promise<{ payload: Uint8Array }> {
    await this._assertBleLinkDebugSupported();
    return this.readDebugCommand(DEBUG_COMMAND_ID.BLE_LINK_PARAMS_READ);
  }

  async readBleLinkParamsParsed(): Promise<VerisenseBleLinkDebugPayload> {
    const { payload } = await this.readBleLinkParams();
    return parseBleLinkDebugPayload(payload);
  }

  async optimizeBleLink(): Promise<{ payload: Uint8Array }> {
    await this._assertBleLinkDebugSupported();
    return this.readDebugCommand(DEBUG_COMMAND_ID.BLE_LINK_OPTIMIZE);
  }

  async optimizeBleLinkParsed(): Promise<VerisenseBleLinkDebugPayload> {
    const { payload } = await this.optimizeBleLink();
    return parseBleLinkDebugPayload(payload);
  }

  private _bleLinkSignature(parsed: VerisenseBleLinkDebugPayload): string {
    return [
      parsed.attMtu,
      parsed.maxDataLength,
      parsed.connectionIntervalUnits,
      parsed.txPhy,
      parsed.rxPhy,
      parsed.isConnected ? 1 : 0,
    ].join('|');
  }

  private _bleLinkOptimizedEnough(
    parsed: VerisenseBleLinkDebugPayload,
    {
      targetConnectionIntervalUnits,
      targetPhy,
      minDataLength,
    }: {
      targetConnectionIntervalUnits: number;
      targetPhy: number;
      minDataLength: number;
    },
  ): boolean {
    const intervalOk = parsed.connectionIntervalUnits <= targetConnectionIntervalUnits;
    const phyOk = parsed.txPhy === targetPhy && parsed.rxPhy === targetPhy;
    const mtuBoundDataLength = Math.max(20, (parsed.attMtu || 23) - 3);
    const requiredDataLength = Math.min(minDataLength, mtuBoundDataLength);
    const dataLenOk = parsed.maxDataLength >= requiredDataLength;
    return intervalOk && phyOk && dataLenOk;
  }

  private _isAbortError(error: unknown): boolean {
    if ((error as { name?: string } | null)?.name === 'AbortError') return true;
    const msg = error instanceof Error ? error.message : String(error);
    return /abort/i.test(msg);
  }

  private _waitWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    if (signal?.aborted) {
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      const onAbort = (): void => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        const err = new Error('Operation aborted');
        err.name = 'AbortError';
        reject(err);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async autoOptimizeBleLink(
    opts: BleLinkAutoOptimizeOptions = {},
  ): Promise<BleLinkAutoOptimizeResult> {
    const startedAt = nowMillis();
    const pollIntervalMs = Math.max(100, Math.trunc(opts.pollIntervalMs ?? 700));
    const stableReadCount = Math.max(1, Math.trunc(opts.stableReadCount ?? 3));
    const maxDurationMs = Math.max(pollIntervalMs, Math.trunc(opts.maxDurationMs ?? 20000));
    const settleMode = opts.settleMode === 'stability' ? 'stability' : 'target-and-stability';
    const minSettleTimeMs = Math.max(
      0,
      Math.trunc(opts.minSettleTimeMs ?? (settleMode === 'stability' ? pollIntervalMs * 2 : 0)),
    );
    const forceOptimizeAttempts = Math.max(
      0,
      Math.trunc(opts.forceOptimizeAttempts ?? (settleMode === 'stability' ? 2 : 0)),
    );
    const targetConnectionIntervalUnits = Math.max(
      6,
      Math.trunc(opts.targetConnectionIntervalUnits ?? 6),
    );
    const targetPhy = Math.max(1, Math.min(4, Math.trunc(opts.targetPhy ?? 2)));
    const minDataLength = Math.max(20, Math.min(251, Math.trunc(opts.minDataLength ?? 251)));
    const signal = opts.signal ?? null;

    let iterations = 0;
    let optimizeAttempts = 0;
    let stableCount = 0;
    let lastSignature = '';
    let lastParsed: VerisenseBleLinkDebugPayload | null = null;

    const finish = (reason: BleLinkAutoOptimizeResult['reason']): BleLinkAutoOptimizeResult => ({
      reason,
      iterations,
      optimizeAttempts,
      stableCount,
      lastParsed,
      durationMs: Math.max(0, nowMillis() - startedAt),
    });

    if (this._transportKind !== 'ble') return finish('not-ble');
    if (signal?.aborted) return finish('aborted');

    while (nowMillis() - startedAt < maxDurationMs) {
      if (signal?.aborted) return finish('aborted');
      if (this._transportKind !== 'ble') return finish('not-ble');

      let parsed: VerisenseBleLinkDebugPayload;
      try {
        parsed = await this.readBleLinkParamsParsed();
      } catch (error) {
        if (this._isAbortError(error)) return finish('aborted');
        const msg = error instanceof Error ? error.message : String(error);
        if (
          /require firmware >=|unavailable on this firmware|firmware version is unavailable/i.test(
            msg,
          )
        ) {
          return finish('unsupported');
        }
        throw error;
      }

      iterations += 1;
      lastParsed = parsed;

      let signature = this._bleLinkSignature(parsed);
      stableCount = signature === lastSignature ? stableCount + 1 : 1;
      lastSignature = signature;

      let optimizedEnough = this._bleLinkOptimizedEnough(parsed, {
        targetConnectionIntervalUnits,
        targetPhy,
        minDataLength,
      });

      if (typeof opts.onSample === 'function') {
        opts.onSample({
          source: 'read',
          iteration: iterations,
          stableCount,
          parsed,
          signature,
          optimizedEnough,
        });
      }

      const shouldOptimize =
        settleMode === 'stability' ? optimizeAttempts < forceOptimizeAttempts : !optimizedEnough;

      if (shouldOptimize) {
        try {
          parsed = await this.optimizeBleLinkParsed();
        } catch (error) {
          if (this._isAbortError(error)) return finish('aborted');
          throw error;
        }

        optimizeAttempts += 1;
        lastParsed = parsed;
        signature = this._bleLinkSignature(parsed);
        stableCount = signature === lastSignature ? stableCount + 1 : 1;
        lastSignature = signature;

        optimizedEnough = this._bleLinkOptimizedEnough(parsed, {
          targetConnectionIntervalUnits,
          targetPhy,
          minDataLength,
        });

        if (typeof opts.onSample === 'function') {
          opts.onSample({
            source: 'optimize',
            iteration: iterations,
            stableCount,
            parsed,
            signature,
            optimizedEnough,
          });
        }
      }

      const elapsedMs = Math.max(0, nowMillis() - startedAt);
      const stableReady = stableCount >= stableReadCount && elapsedMs >= minSettleTimeMs;
      const settleReady = settleMode === 'stability' ? stableReady : stableReady && optimizedEnough;

      if (settleReady) {
        return finish('stabilized');
      }

      try {
        await this._waitWithAbort(pollIntervalMs, signal);
      } catch (error) {
        if (this._isAbortError(error)) return finish('aborted');
        throw error;
      }
    }

    return finish('timeout');
  }

  async setStreamingMode(enabled: boolean): Promise<void> {
    await this._writeAndAwaitSensors(ASM_PROPERTY.STREAM_MODE, [
      enabled ? STREAM_MODE.ENABLE : STREAM_MODE.DISABLE,
    ]);
  }

  async disconnectRequest(): Promise<{ payload: Uint8Array }> {
    try {
      return await this.request(ASM_COMMAND.WRITE | ASM_PROPERTY.DEVICE_DISCONNECT, [], 1500);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/timeout/i.test(msg)) return { payload: new Uint8Array(0) };
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Operational config helpers
  // ---------------------------------------------------------------------------

  async getOpConfig(): Promise<Uint8Array> {
    if (this.operationalConfig?.length) return new Uint8Array(this.operationalConfig);
    throw new Error('Operational config not cached. Call readOpConfigFromDevice() first.');
  }

  private _isErasedBlob(payload: Uint8Array | null | undefined): boolean {
    return isUniformByteArray(payload, 0xff);
  }

  private _isZeroBlob(payload: Uint8Array | null | undefined): boolean {
    return isUniformByteArray(payload, 0x00);
  }

  private _isUninitializedBlob(payload: Uint8Array | null | undefined): boolean {
    return this._isErasedBlob(payload) || this._isZeroBlob(payload);
  }

  /**
   * The firmware version the sensor reported in the production config last read,
   * or null when that holds none: nothing read yet, a config that is erased or
   * blank, or a major version of 0xFF. No release has one: it is the erased
   * EEPROM value, and the sentinel a production config is written with before
   * the firmware fills its own version in.
   */
  getReportedFirmwareVersion(): VerisenseFirmwareVersion | null {
    const blob = this.productionConfig;
    if (!blob?.length || this._isUninitializedBlob(blob)) return null;
    const parsed = parseProductionConfigPayload(blob);
    const fw = {
      major: Number(parsed.revFwMajor),
      minor: Number(parsed.revFwMinor),
      internal: Number(parsed.revFwInternal),
    };
    if (!Number.isFinite(fw.major) || !Number.isFinite(fw.minor) || !Number.isFinite(fw.internal)) {
      return null;
    }
    return fw.major === 0xff ? null : fw;
  }

  /** {@link getReportedFirmwareVersion}, reading the production config from the
   * sensor first if none is cached. Null, too, when that read fails. */
  private async _reportedFirmwareVersion(): Promise<VerisenseFirmwareVersion | null> {
    if (!this.productionConfig?.length) {
      try {
        await this.readProductionConfigFromDevice();
      } catch {
        return null;
      }
    }
    return this.getReportedFirmwareVersion();
  }

  async readProductionConfigFromDevice(): Promise<ProductionConfig> {
    const rsp = await this.readProductionConfig();
    const prod = normalizeOperationalConfig(rsp?.payload);
    if (!prod?.length) throw new Error('Invalid production config returned from device');

    const erased = this._isErasedBlob(prod);

    this.productionConfig = prod;
    const parsed = parseProductionConfigPayload(prod);

    if (!erased && typeof parsed.revHwMajor === 'number' && typeof parsed.revHwMinor === 'number') {
      const hwIdentifier = parsed.revHwMajor === 62 ? 'VERISENSE_GSR_PLUS' : 'VERISENSE_PULSE_PLUS';
      this.adc.setHardwareIdentifier(hwIdentifier);
      this.adc.setHardwareRevision(
        parsed.revHwMajor,
        parsed.revHwMinor,
        typeof parsed.revHwInternal === 'number' ? parsed.revHwInternal : 0,
      );
      this._isSecondGenerationHw = isVerisenseSecondGenerationHardware(
        parsed.revHwMajor,
        parsed.revHwMinor,
      );
      // On 2nd-gen hardware the raw PPG (id 4) is the MAX86176's green/IR/red
      // counts drained from the hub, not the 1st-gen named-channel layout.
      this.ppg.setHubMode(this._isSecondGenerationHw);
    }
    // The hub PPG block's layout, values and rate depend on the firmware: from
    // 2.2.0 it carries a count and only the enabled channels, as signed true
    // green/IR/red, and may run at 200 Hz (DEV-1593, DEV-1619, DEV-1612). Null,
    // read as older firmware, when none is reported. Re-arms the warning that
    // older firmware's "IR" and "red" are not IR and red.
    this.ppg.setFirmwareVersion(this.getReportedFirmwareVersion());

    if (erased) {
      this.emit('productionConfigErased', { raw: new Uint8Array(prod) });
    }

    this.emit('productionConfig', parsed);
    return parsed;
  }

  async readOpConfigFromDevice(): Promise<Uint8Array> {
    const rsp = await this.readOperationalConfig();
    const op = normalizeOperationalConfig(rsp?.payload);

    // Some firmware erase flows can return an empty payload for operational config.
    // Treat this as erased (all 0xFF) instead of invalid.
    if (!op?.length) {
      return this._setOperationalConfigErasedFallback();
    }

    if (this._isZeroBlob(op)) {
      console.warn('[opcfg] operational config payload is all 0x00; treating as erased');
      return this._setOperationalConfigErasedFallback(op.length);
    }

    const erased = this._isErasedBlob(op);
    if (!erased && op[0] !== 0x5a) {
      throw new Error('Invalid operational config returned from device');
    }

    this.operationalConfig = op;

    if (!erased) {
      try {
        this.applyOperationalConfig(op);
      } catch (e) {
        console.warn('[opcfg] apply after read failed:', e);
      }
    } else {
      this.emit('opConfigErased', { raw: new Uint8Array(op) });
    }

    this.emit('opConfig', { op, erased });
    return new Uint8Array(op);
  }

  /**
   * Push an operational config into every sensor decoder (rates, ranges,
   * channel enables) and cache it as the client's working config. Used
   * automatically after {@link readOpConfigFromDevice}; call it directly when
   * loading a config from a template/file without a device round-trip.
   */
  applyOperationalConfig(opConfigBytes: Uint8Array | number[]): void {
    const op = opConfigBytes instanceof Uint8Array ? opConfigBytes : new Uint8Array(opConfigBytes);
    this.operationalConfig = op;
    this.accel1.applyOperationalConfig(op);
    this.sensors[3].applyOperationalConfig(op);
    this.sensors[6].applyOperationalConfig(op);
    this.adc.applyOperationalConfig(op);
    this.ppg.applyOperationalConfig(op);
    this.sensors[7].applyOperationalConfig(op);
    this.sensors[8].applyOperationalConfig(op);
    this.sensors[9].applyOperationalConfig(op);
  }

  async writeOpConfig(opConfigBytes: Uint8Array | number[]): Promise<void> {
    const op = normalizeOperationalConfig(
      opConfigBytes instanceof Uint8Array ? opConfigBytes : new Uint8Array(opConfigBytes),
    );
    if (!op || op.length < 4) throw new Error('writeOpConfig: invalid opconfig');
    if (op[0] !== 0x5a) throw new Error('writeOpConfig: opconfig must start with 0x5A');

    await this.writeOperationalConfig(op);
    await this.readOpConfigFromDevice();
  }

  /** Per-device calibration last read from the device, or null. */
  private _calibration: CalibrationSet | null = null;

  /** The parsed calibration set last read via {@link readCalibrationParsed}, or null. */
  getCalibration(): CalibrationSet | null {
    return this._calibration;
  }

  /**
   * Read the raw calibration blob from the device (CMD_AR_CFG_CALIB). The whole
   * blob (~1 KB) arrives in one response, reassembled across BLE/USB fragments.
   * Requires FW v2.0.4+; older firmware NACKs or times out.
   */
  async readCalibration(timeoutMs = 8000): Promise<Uint8Array> {
    const rsp = await this.readProperty(ASM_PROPERTY.CALIBRATION, timeoutMs);
    const blob = rsp.payload;
    if (!blob || blob.length < SC_GLOBAL_HEADER_BYTES) {
      throw new Error('readCalibration: device returned no/short calibration blob');
    }
    return new Uint8Array(blob);
  }

  /**
   * Read + parse the calibration set, cache it, and push it into the IMU
   * decoders so subsequent samples calibrate from per-device values. Call before
   * a logged-data transfer and/or after connect (no-op on FW that lacks it —
   * the call rejects and the decoders keep the firmware's built-in default
   * calibration, with {@link VERISENSE_DEFAULT_CALIBRATION_WARNING} once per
   * connection).
   */
  async readCalibrationParsed(): Promise<CalibrationSet> {
    const blob = await this.readCalibration();
    const set = parseCalibrationBlob(blob);
    this._calibration = set;
    try {
      this.accel1.applyCalibration(set);
      this.sensors[6].applyCalibration(set);
    } catch (e) {
      console.warn('[calib] apply after read failed:', e);
    }
    return set;
  }

  /**
   * Write a calibration blob to the device (CMD_AR_CFG_CALIB), chunked in
   * <=128-byte pieces as [offset_lo, offset_hi, ...chunk]. The device reassembles
   * and commits on the final chunk. Requires FW v2.0.4+.
   */
  async writeCalibration(blob: Uint8Array, chunkSize = 128): Promise<void> {
    if (!blob || blob.length < SC_GLOBAL_HEADER_BYTES) {
      throw new Error('writeCalibration: invalid calibration blob');
    }
    const step = Math.max(1, Math.min(chunkSize, 128)); // firmware ramWrite caps chunks at 128
    for (let offset = 0; offset < blob.length; offset += step) {
      const chunk = blob.subarray(offset, Math.min(offset + step, blob.length));
      const payload = new Uint8Array(2 + chunk.length);
      payload[0] = offset & 0xff;
      payload[1] = (offset >> 8) & 0xff;
      payload.set(chunk, 2);
      await this.writeProperty(ASM_PROPERTY.CALIBRATION, payload);
    }
  }

  getSensor(name: string | number): SensorBase | null {
    const k = String(name ?? '').toLowerCase();
    if (!k) return null;
    if (k.includes('lis2dw12') || k.includes('accel1') || k === '2') return this.accel1;
    if (k.includes('lsm6dsv') || k === '6') return this.sensors[6];
    if (k.includes('lsm6') || k.includes('gyro') || k.includes('accel2') || k === '3')
      return this.gyroAccel2;
    if (k.includes('vbatt') || k.includes('batt') || k.includes('battery') || k.includes('adc'))
      return this.adc;
    if (k.includes('gsr') || k === '1') return this.adc;
    if (k.includes('ppg') || k === '4') return this.ppg;
    return null;
  }

  // ---------------------------------------------------------------------------
  // RX assembly and dispatch
  // ---------------------------------------------------------------------------

  private _abortSync(err: Error): void {
    const s = this._sync;
    if (!s) return;
    s.receiving = false;
    if (s.timer) clearInterval(s.timer);
    this._sync = null;
    this._mode = 'idle';
    s.reject(err);
  }

  private _finishSync(): void {
    const s = this._sync;
    if (!s) return;
    s.receiving = false;
    if (s.timer) clearInterval(s.timer);
    const bytesWritten = s.bytesWritten;
    const payloadIndex = s.lastPayloadIndex;
    this._sync = null;
    this._mode = 'idle';
    s.resolve({ ok: true, bytesWritten, payloadIndex });
  }

  private async _handleLoggedPayload(payloadU8: Uint8Array): Promise<void> {
    this._syncPayloadCount++;
    const s = this._sync;
    if (!s) return;

    const computed = computeCrcLikeCSharp(payloadU8);
    const original = getOriginalCrcLE(payloadU8);
    const crcOk = computed === original;
    const payloadIndex = u16le_at(payloadU8, 0);

    if (!crcOk) {
      s.lastReply = 'NACK';
      s.nackCrcCount++;
      this._clearSyncRxBuffers('crc-nack');
      await this.writeBytes(buildMessage(ASM_COMMAND.NACK_GENERIC, ASM_PROPERTY.DATA));
      if (s.nackCrcCount >= s.maxCrcNack) this._abortSync(new Error('Too many CRC failures'));
      s.onProgress?.({ payloadIndex, bytesWritten: s.bytesWritten, crcOk: false });
      return;
    }

    s.lastPayloadIndex = payloadIndex;

    if (s.writable) {
      await s.writable.write(toArrayBuffer(payloadU8));
    } else {
      s.chunks.push(new Uint8Array(payloadU8));
    }

    s.bytesWritten += payloadU8.length;
    s.emptyAckCount = 0;

    s.lastReply = 'ACK';
    s.nackCount = 0;
    s.nackCrcCount = 0;
    await this.writeBytes(buildMessage(ASM_COMMAND.ACK_NEXT_STAGE, ASM_PROPERTY.DATA), {
      withResponse: true,
    });
    s.onProgress?.({ payloadIndex, bytesWritten: s.bytesWritten, crcOk: true });
  }

  private _resetAssembler(): void {
    this._rxStreamBuf = new Uint8Array(0);
  }

  private _appendStreamBuf(chunk: Uint8Array): void {
    const merged = new Uint8Array(this._rxStreamBuf.length + chunk.length);
    merged.set(this._rxStreamBuf, 0);
    merged.set(chunk, this._rxStreamBuf.length);
    this._rxStreamBuf = merged;
  }

  private _clearSyncRxBuffers(reason = ''): void {
    this._rxStreamBuf = new Uint8Array(0);
    this._resetAssembler();
    if (this.debugSync) console.warn('[sync] cleared RX buffers', { reason });
  }

  private _isPlausibleHeaderByte(hdr: number): boolean {
    const command = hdr & 0xf0;
    const property = hdr & 0x0f;

    const validCommand =
      command === ASM_COMMAND.READ ||
      command === ASM_COMMAND.WRITE ||
      command === ASM_COMMAND.RESPONSE ||
      command === ASM_COMMAND.ACK ||
      command === ASM_COMMAND.NACK_BAD_HEADER_COMMAND ||
      command === ASM_COMMAND.NACK_BAD_HEADER_PROPERTY ||
      command === ASM_COMMAND.NACK_GENERIC ||
      command === ASM_COMMAND.ACK_NEXT_STAGE;

    if (!validCommand) return false;

    // Known properties are 0x01..0x0D; keep 0x00 permissive for transient frames.
    return (
      property === 0 || (property >= ASM_PROPERTY.STATUS1 && property <= ASM_PROPERTY.CALIBRATION)
    );
  }

  private _isPlausibleFrameStart(hdr: number, len: number): boolean {
    // Logged sync frames can be large and should be length-gated like the working single-file implementation.
    if (this._mode === 'logged') {
      return len <= VerisenseBleDevice.MAX_FRAME_PAYLOAD_LEN;
    }

    if (!this._isPlausibleHeaderByte(hdr)) return false;

    // Debug responses may carry large blobs (for example flash lookup tables),
    // while normal properties and streaming/logged payloads should stay bounded.
    // DEBUG and CALIBRATION responses can be large (lookup tables / the ~1 KB
    // calibration blob) and arrive across multiple fragments.
    const expectsLargeResponse =
      this._mode === 'command' &&
      (this._pending?.expectedProperty === ASM_PROPERTY.DEBUG_COMMAND ||
        this._pending?.expectedProperty === ASM_PROPERTY.CALIBRATION);
    const maxLen = expectsLargeResponse
      ? VerisenseBleDevice.MAX_DEBUG_FRAME_PAYLOAD_LEN
      : VerisenseBleDevice.MAX_FRAME_PAYLOAD_LEN;
    return len <= maxLen;
  }

  private _resolvePendingCommand(msg: VerisenseMessage): void {
    const pending = this._pending;
    if (pending) {
      // Some firmware/transport paths emit a transient empty 0x00/0x00 frame
      // immediately before the real command response; ignore and keep waiting.
      if (
        msg.command === (0 as AsmCommand) &&
        msg.property === (0 as AsmProperty) &&
        msg.payload.length === 0
      ) {
        return;
      }

      const err = validatePendingResponse(pending, msg);
      if (err) {
        this._pending = null;
        if (this._mode === 'command') this._mode = 'idle';
        pending.reject(err);
      } else {
        this._pending = null;
        if (this._mode === 'command') this._mode = 'idle';
        pending.resolve(toCommandResponse(msg));
      }
    } else {
      this._pending = null;
      if (this._mode === 'command') this._mode = 'idle';
    }

    this.emit('commandPayload', {
      header: msg.header,
      command: msg.command,
      property: msg.property,
      payload: msg.payload,
    });
  }

  private _feedStreamBytes(chunk: Uint8Array): void {
    if (this._mode === 'logged' && this._sync) this._sync.lastRxAt = Date.now();

    // Test report data is streamed as raw text bytes after the initial ACK.
    // Once the command pending state is cleared, bypass frame parsing entirely.
    if (this._testReportMode && !this._pending) {
      if (chunk?.length) this.emit('testReportChunk', chunk);
      return;
    }

    // Throughput-test data is raw dummy bytes streamed after the initial ACK.
    // The ACK itself is consumed by the normal frame path while _pending is set;
    // everything after is counted (not parsed) until the test finishes.
    if (this._throughputTestMode && !this._pending) {
      if (chunk?.length) this.emit('throughputChunk', chunk.length);
      return;
    }

    this._appendStreamBuf(chunk);

    for (;;) {
      // Streaming frames carry a CRC-16 trailer; use it to lock onto frame
      // boundaries. A candidate is accepted only when its CRC validates, so
      // after a weak link drops bytes we slide past the garbage and re-lock on
      // the next genuine frame instead of emitting misaligned (wrong sensor-id)
      // packets. Legacy firmware that streams without a CRC trailer
      // (stripStreamCrc=false) falls through to the length-only path below.
      if (this._mode === 'streaming' && this.stripStreamCrc) {
        const scan = scanStreamFrame(this._rxStreamBuf);
        if (scan.status === 'need-more') return;
        if (scan.status === 'invalid') {
          if (this.debugSync) {
            console.warn('[rx] stream resync: dropping byte', {
              dropped: this._rxStreamBuf[0],
              bufLen: this._rxStreamBuf.length,
            });
          }
          this._rxStreamBuf = this._rxStreamBuf.slice(1);
          this._streamStats.recordResyncDrop(1);
          continue;
        }
        this._rxStreamBuf = this._rxStreamBuf.slice(scan.consumed);
        this._handleStreamingPayload(scan.payload);
        continue;
      }

      if (this._rxStreamBuf.length < 3) return;

      const hdr = this._rxStreamBuf[0];
      const len = (this._rxStreamBuf[1] | (this._rxStreamBuf[2] << 8)) >>> 0;

      if (!this._isPlausibleFrameStart(hdr, len)) {
        if (this.debugSync) {
          console.warn('[rx] resync: dropping byte', {
            dropped: hdr,
            nextLen: len,
            bufLen: this._rxStreamBuf.length,
          });
        }
        this._rxStreamBuf = this._rxStreamBuf.slice(1);
        continue;
      }

      if (len === 0) {
        const header = hdr & 0xff;
        const decodedHeader = parseHeader(header);
        const msg: VerisenseMessage = {
          header,
          command: decodedHeader.command,
          property: decodedHeader.property,
          payloadLength: 0,
          payload: new Uint8Array(0),
        };
        this._rxStreamBuf = this._rxStreamBuf.slice(3);
        if (this._mode === 'logged' && hdr === buildHeader(ASM_COMMAND.ACK, ASM_PROPERTY.DATA)) {
          const s = this._sync;
          if (s && s.bytesWritten === 0 && s.emptyAckCount < 6) {
            s.emptyAckCount++;
            if (this.debugSync)
              console.log('[sync] empty ACK before payload; requesting next DATA chunk.');
            void this.writeBytes(buildMessage(ASM_COMMAND.READ, ASM_PROPERTY.DATA), {
              withResponse: true,
            }).catch((e: Error) => this._abortSync(e));
            continue;
          }

          if (this.debugSync) console.log('[sync] EOS received. Finishing.');
          this._finishSync();
          continue;
        }

        if (this._mode === 'command') {
          this._resolvePendingCommand(msg);
        }
        continue;
      }

      if (this._rxStreamBuf.length < 3 + len) return;

      const payload = this._rxStreamBuf.slice(3, 3 + len);
      this._rxStreamBuf = this._rxStreamBuf.slice(3 + len);
      const header = hdr & 0xff;
      const decodedHeader = parseHeader(header);
      const msg: VerisenseMessage = {
        header,
        command: decodedHeader.command,
        property: decodedHeader.property,
        payloadLength: payload.length,
        payload,
      };

      if (this._mode === 'logged') {
        this._loggedChain = (this._loggedChain ?? Promise.resolve())
          .then(() => this._handleLoggedPayload(msg.payload))
          .catch((e: Error) => this._abortSync(e));
        continue;
      }

      if (this._mode === 'streaming') {
        this._handleStreamingPayload(msg.payload);
        continue;
      }

      this._resolvePendingCommand(msg);
    }
  }

  private _handleStreamingPayload(payload: Uint8Array): void {
    if (payload.length < 4) return;

    let body = payload;
    let crcOk: boolean | null = null;

    if (this.stripStreamCrc && payload.length >= 6) {
      // Reached only for frames the CRC-gated scanner already validated (see
      // _feedStreamBytes), so the CRC is known good; just strip the 2-byte
      // trailer before decoding.
      body = payload.slice(0, payload.length - 2);
      crcOk = true;
    }

    const sensorId = body[0];
    const tick = u24le(body, 1);
    const sensorPayload = body.slice(4);

    /* A 1st-generation PPG stream frame carries the MAX86xxx's four LED-current
       settings after its samples (verisense-firmware `streamSensorData`); the
       block the decoder reads is the samples alone. Logged blocks and hub
       frames have none. Before SDK 0.5.36 they were decoded as samples
       (DEV-1633). */
    let blockBytes: Uint8Array | null = sensorPayload;
    if (sensorId === 4 && !this.ppg.hubMode) {
      if (sensorPayload.length < VERISENSE_PPG_STREAM_LED_CURRENT_BYTES) {
        this.ppg.refuseBlock(
          `PPG stream frame of ${sensorPayload.length} bytes after its header is too short ` +
            `for the ${VERISENSE_PPG_STREAM_LED_CURRENT_BYTES} bytes of LED currents it carries`,
        );
        blockBytes = null;
      } else {
        blockBytes = sensorPayload.subarray(
          0,
          sensorPayload.length - VERISENSE_PPG_STREAM_LED_CURRENT_BYTES,
        );
      }
    }

    const sensor = (this.sensors as unknown as Record<number, SensorBase | undefined>)[sensorId];
    const systemTsLastSampleMillis = nowMillis();

    let tsInfo: { shimmerMillis: number; systemOffsetFirstTime: number } | null = null;
    if (sensor) tsInfo = sensor.getTimestampUnwrappedMillis(tick, systemTsLastSampleMillis);

    let decodedSamples: unknown[] | null = null;
    if (sensor) decodedSamples = blockBytes ? sensor.parsePayload(blockBytes) : [];

    let samplesWithTime = decodedSamples;
    if (sensor && Array.isArray(decodedSamples) && decodedSamples.length > 0 && tsInfo) {
      // Per-stream-aware (sensors with interleaved FIFO streams override this).
      const tsArray = sensor.computeSampleTimestamps(decodedSamples, {
        tsLastSampleMillis: tsInfo.shimmerMillis,
        systemTsLastSampleMillis,
        systemOffsetFirstTime: tsInfo.systemOffsetFirstTime,
      });
      samplesWithTime = decodedSamples.map((s, i) => ({
        ...(s as object),
        timestamps: tsArray[i],
      }));
    }

    const packet: StreamPacket = {
      sensorId,
      tick_u24: tick,
      decoded: samplesWithTime,
      rawPayload: sensorPayload,
      crcOk,
    };

    // Live throughput / packet-loss accounting. Loss is derived from gaps in the
    // monotonic device clock (tsMillis) via getStreamContributions; throughput
    // uses the full BLE frame size and host receive time.
    const contributions =
      sensor && Array.isArray(samplesWithTime) && samplesWithTime.length
        ? sensor.getStreamContributions(
            samplesWithTime as Array<{ timestamps?: { tsMillis: number } }>,
            sensorId,
          )
        : [];
    this._streamStats.recordPacket({
      sensorId,
      byteLength: payload.length,
      crcOk,
      recvMillis: systemTsLastSampleMillis,
      contributions,
    });

    this.emit('streamPacket', packet);
    this.emit('data', packet);

    // Throttled stats push (~3 Hz) so the UI can subscribe instead of polling.
    if (systemTsLastSampleMillis - this._lastStreamStatsEmitMillis >= 333) {
      this._lastStreamStatsEmitMillis = systemTsLastSampleMillis;
      this.emit('streamStats', this._streamStats.snapshot(systemTsLastSampleMillis));
    }
  }

  /** Snapshot of live stream statistics (throughput / packet-loss). */
  getStreamStats(): StreamStatsSnapshot {
    return this._streamStats.snapshot(nowMillis());
  }
}
