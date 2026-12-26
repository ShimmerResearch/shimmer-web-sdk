import { toArrayBuffer } from '../arrayBuffer.js';
import { atMost } from '../atMost.js';
import {
  closeIfUnwanted,
  closeLink,
  comeTo,
  connectGatt,
  letGo,
  linkClosing,
  linkDropped,
  linkGood,
  type Turn,
  untilLinkEnds,
} from './heldLink.js';
import type {
  ShimmerTransport,
  ShimmerTransportKind,
  TransportCapabilities,
  TransportWriteOptions,
  Unsubscribe,
} from './types.js';

/**
 * How long a connected device's service may take to be found. It takes a second
 * or two, or never settles at all where Windows holds a link the page knows
 * nothing of. As long as `VerisenseBleDevice.connectWithRetry` allows a user to
 * type a passkey, so that it cannot cut a pairing short.
 */
const FIND_SERVICE_TIMEOUT_MS = 45000;

/**
 * The same, on a connection that looks like one Windows holds after a drop
 * (DEV-1848). On a good link after a drop they took 0.5 to 0.71 s, 117 times. If
 * such a link is good after all but slower than this, the next one has the full
 * time.
 */
const FIND_SERVICE_IF_HELD_TIMEOUT_MS = 3000;

/**
 * How long `disconnect()` waits for the notifications to stop before it closes the link. A
 * sensor took about 15 ms. On a link that is stuck it never happens.
 */
const STOP_NOTIFICATIONS_LIMIT_MS = 1000;

/** One {@link WebBluetoothTransport.connect}, which a `disconnect()` ends. */
interface Opening {
  ended: boolean;
  /** False while the user chooses a device, or an earlier link is let go of or closed. */
  begun: boolean;
  /** Whether a later try, through another transport, has begun to use the device. */
  overtaken(): boolean;
  end(): void;
  /** Rejects when the connection is ended; never resolves. */
  readonly whenEnded: Promise<never>;
}

function newOpening(): Opening {
  let reject!: (e: Error) => void;
  const whenEnded = new Promise<never>((_resolve, r) => (reject = r));
  // Not always waited on: an end nobody waits for is no unhandled rejection.
  whenEnded.catch(() => {});
  return {
    ended: false,
    begun: false,
    overtaken: () => false,
    whenEnded,
    end() {
      this.ended = true;
      reject(new Error('The transport was disconnected while it was connecting'));
    },
  };
}

/** Constructor options for {@link WebBluetoothTransport}. */
export interface WebBluetoothTransportOptions {
  /** Primary GATT service UUID the write/notify characteristics live under. */
  serviceUUID: string;
  /** Characteristic the host writes command frames to (host → device). */
  writeCharUUID: string;
  /** Characteristic the host receives notifications from (device → host). */
  notifyCharUUID: string;
  /**
   * Optional second choice for the device → host subscription.
   *
   * The rule is **notify beats candidate order**, not "only when the first is
   * missing". Both UUIDs are tried in order and the first NOTIFY-capable one
   * wins; an indicate-only characteristic is held back and used only if
   * neither candidate can notify. So this fallback is chosen when
   * {@link notifyCharUUID} is absent, unsubscribable, *or* indicate-only while
   * this one can notify.
   *
   * That ordering exists because the two can differ in *kind*: CYSPP's
   * Unacknowledged Data characteristic is notify-capable (no confirmation per
   * payload) while its Acknowledged Data characteristic is indicate-only.
   * Preferring notify is a large throughput win — indicate costs a
   * confirmation round trip per payload, roughly halving it — and keeping
   * indicate as a last resort means a device offering only that still
   * connects. {@link notifyIsAcknowledged} reports which kind was taken.
   *
   * A characteristic with no `properties` at all (some polyfills, and test
   * doubles) counts as notify-capable rather than being rejected.
   */
  notifyCharUUIDFallback?: string;
  /**
   * Optional flow-control characteristic to subscribe to (indications), for
   * devices that expose one - CYSPP's RX Flow characteristic, which the module
   * uses to signal that it can no longer safely receive new data.
   *
   * Subscribing is observational: values are reported through
   * {@link WebBluetoothTransport.onFlowControl} and logged, and writes are NOT
   * gated on them. The guide documents the characteristic's purpose but not its
   * value encoding, so gating is deliberately left until real values have been
   * observed on hardware - guessing the polarity would risk blocking all
   * writes. Subscribing also tells the module the client honours flow control.
   */
  rxFlowCharUUID?: string;
  /**
   * Options passed straight to `navigator.bluetooth.requestDevice`. When omitted
   * a filter on `serviceUUID` is used. Ignored when {@link device} is supplied.
   */
  requestDeviceOptions?: RequestDeviceOptions;
  /**
   * A pre-selected device (skips the `requestDevice` picker). Useful for
   * reconnect flows that already hold a `BluetoothDevice`.
   */
  device?: BluetoothDevice | null;
  /**
   * Default acknowledgement mode for {@link write} when the per-write option is
   * unset. `true` → write-with-response (`writeValue`); `false` →
   * write-without-response when the characteristic supports it, else
   * `writeValue`.
   */
  defaultWriteWithResponse?: boolean;
  /** Enable verbose console logging. */
  debug?: boolean;
  /** Log tag prefix. Defaults to `[WebBluetoothTransport]`. */
  logTag?: string;
}

/**
 * A {@link ShimmerTransport} over the Web Bluetooth GATT API.
 *
 * Parameterised by service / write-characteristic / notify-characteristic UUIDs
 * so it serves both Shimmer3R and Verisense (which use different UUIDs, and
 * mirror-image write/notify roles). It performs no protocol interpretation: each
 * `characteristicvaluechanged` notification is forwarded verbatim to
 * `onNotify`, preserving chunk boundaries.
 *
 * The concrete GATT handles ({@link device}, {@link server},
 * {@link writeCharacteristic}, {@link notifyCharacteristic}) are exposed so a
 * client can reach adjacent services on the same connection (e.g. Verisense's
 * Nordic buttonless-DFU control point) without the transport having to model
 * them.
 */
export class WebBluetoothTransport implements ShimmerTransport {
  readonly kind: ShimmerTransportKind = 'ble';
  readonly capabilities: TransportCapabilities = { framed: true };

  private readonly _serviceUUID: string;
  private readonly _writeCharUUID: string;
  private readonly _notifyCharUUID: string;
  private readonly _notifyCharUUIDFallback?: string;
  private readonly _rxFlowCharUUID?: string;
  private readonly _requestDeviceOptions?: RequestDeviceOptions;
  private readonly _defaultWriteWithResponse: boolean;
  private readonly _debug: boolean;
  private readonly _logTag: string;

  private _device: BluetoothDevice | null = null;
  private _server: BluetoothRemoteGATTServer | null = null;
  private _service: BluetoothRemoteGATTService | null = null;
  private _writeChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _notifyChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _rxFlowChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _notifyIsAcknowledged = false;
  /** The `connect()` now running, if any. */
  private _opening: Opening | null = null;
  /** Every connect() that is running: a second one does not end the first. */
  private readonly _openings = new Set<Opening>();
  /** The last connect()'s, from when it has a device. */
  private _turn: Turn | null = null;
  /** Every connect()'s that still wants a link, or has one. */
  private readonly _turns = new Set<Turn>();
  /** The link was lost, or the last `connect()` left it to be let go of, or to a later
   * try: whatever connection the page has now is not this transport's to close. */
  private _linkGivenUp = false;

  private readonly _notifyCbs = new Set<(data: Uint8Array) => void>();
  private readonly _flowCbs = new Set<(data: Uint8Array) => void>();
  private readonly _disconnectCbs = new Set<(reason?: Error) => void>();

  constructor(opts: WebBluetoothTransportOptions) {
    this._serviceUUID = opts.serviceUUID;
    this._writeCharUUID = opts.writeCharUUID;
    this._notifyCharUUID = opts.notifyCharUUID;
    this._notifyCharUUIDFallback = opts.notifyCharUUIDFallback;
    this._rxFlowCharUUID = opts.rxFlowCharUUID;
    this._requestDeviceOptions = opts.requestDeviceOptions;
    this._device = opts.device ?? null;
    this._defaultWriteWithResponse = opts.defaultWriteWithResponse ?? false;
    this._debug = opts.debug ?? false;
    this._logTag = opts.logTag ?? '[WebBluetoothTransport]';
  }

  /** The selected `BluetoothDevice`, once chosen. */
  get device(): BluetoothDevice | null {
    return this._device;
  }
  /** The connected GATT server, once connected. */
  get server(): BluetoothRemoteGATTServer | null {
    return this._server;
  }
  /** The write characteristic (host → device), once discovered. */
  get writeCharacteristic(): BluetoothRemoteGATTCharacteristic | null {
    return this._writeChar;
  }
  /** The notify characteristic (device → host), once discovered. */
  get notifyCharacteristic(): BluetoothRemoteGATTCharacteristic | null {
    return this._notifyChar;
  }
  /** The flow-control characteristic, when one was configured and found. */
  get rxFlowCharacteristic(): BluetoothRemoteGATTCharacteristic | null {
    return this._rxFlowChar;
  }
  /**
   * True when the device → host subscription had to fall back to an
   * indicate-only characteristic, which costs a confirmation round trip per
   * payload and so caps throughput. Useful for diagnosing an unexpectedly slow
   * link.
   */
  get notifyIsAcknowledged(): boolean {
    return this._notifyIsAcknowledged;
  }
  get deviceName(): string | undefined {
    return this._device?.name ?? undefined;
  }

  private _log(...args: unknown[]): void {
    if (this._debug) console.log(this._logTag, ...args);
  }

  /**
   * Choose the device if there is none yet, connect to it and subscribe.
   *
   * A connection that drops before its service is found fails at once. In
   * Chrome on Windows it is then let go of, and the next `connect()` to the same
   * device, through any transport, waits for the link to end: about 3 s, or up to
   * a minute with a paired device that another program has open. It gives up on
   * that link after 75 s, and fails if it loses three new ones after it. See
   * `heldLink.ts`. A service still not found after 45 s fails the
   * connection too, and is let go of in the same way. After a link that was up
   * drops, that is 3 s for a connection that Windows looks to be holding.
   * There, a `connect()` soon after {@link disconnect} waits in the same way for
   * the link that was closed to end, and lets go of one still up after 4 s.
   * {@link disconnect} ends a `connect()` that is running, and one to the same device that
   * comes while it runs, through any transport, waits for it.
   */
  async connect(): Promise<void> {
    const opening = (this._opening = newOpening());
    this._openings.add(opening);
    try {
      await this._open(opening);
    } finally {
      this._openings.delete(opening);
      if (this._opening === opening) this._opening = null;
    }
  }

  private async _open(opening: Opening): Promise<void> {
    if (!this._device) {
      const requestOpts: RequestDeviceOptions = this._requestDeviceOptions ?? {
        filters: [{ services: [this._serviceUUID] }],
        optionalServices: [this._serviceUUID],
      };
      this._device = await navigator.bluetooth.requestDevice(requestOpts);
    }

    const device = this._device;
    const turn = (this._turn = comeTo(device));
    this._turns.add(turn);
    try {
      await this._takeTurn(device, opening, turn);
    } catch (e) {
      this._turns.delete(turn);
      turn.leave();
      // A connect() that this one overtook can have made a link all the same.
      if (opening.ended || this._linkGivenUp) closeIfUnwanted(device);
      throw e;
    }
  }

  private async _takeTurn(device: BluetoothDevice, opening: Opening, turn: Turn): Promise<void> {
    await Promise.race([opening.whenEnded, turn.whenFree]);
    const isLatestTry = turn.begin();
    opening.begun = true;
    opening.overtaken = () => !isLatestTry();
    this._linkGivenUp = false;
    this._service = null;
    try {
      await this._openLink(device, opening, isLatestTry);
    } catch (e) {
      // The link is the later try's, and a disconnect() to clean up after this one
      // must leave it alone.
      if (opening.overtaken() && this._opening === opening) this._linkGivenUp = true;
      throw e;
    }
    // Nor is it this one's where it opened all the same.
    if (opening.overtaken() && this._opening === opening) this._linkGivenUp = true;
  }

  private async _openLink(
    device: BluetoothDevice,
    opening: Opening,
    isLatestTry: () => boolean,
  ): Promise<void> {
    // Before listening for drops: the end of that link is no drop of this one.
    await untilLinkEnds(device, isLatestTry, opening.whenEnded).catch((e: unknown): never => {
      // It has closed the link, or is having it let go of.
      if (this._opening === opening) this._linkGivenUp = true;
      throw e;
    });

    // Register the link-drop listener before connecting so an immediate drop is
    // never missed.
    device.addEventListener('gattserverdisconnected', this._onGattServerDisconnected);

    const { server, maybeHeld } = await connectGatt(device, isLatestTry).catch(
      (e: unknown): never => {
        // Refused, so any link or drop from now on is another connection's. Not where
        // a later connect() of this transport is listening.
        if (this._opening === opening) {
          this._linkGivenUp = true;
          device.removeEventListener('gattserverdisconnected', this._onGattServerDisconnected);
        }
        throw e;
      },
    );
    // Connected after disconnect(), which had no link to close: connect() does it.
    if (opening.ended) {
      if (isLatestTry()) closeLink(device);
      return opening.whenEnded;
    }
    this._linkGivenUp = false;
    this._server = server;
    this._service = await this._findService(
      device,
      server,
      opening,
      maybeHeld ? FIND_SERVICE_IF_HELD_TIMEOUT_MS : FIND_SERVICE_TIMEOUT_MS,
    );
    linkGood(device);
    this._writeChar = await this._service.getCharacteristic(this._writeCharUUID);
    this._notifyChar = await this._resolveNotifyCharacteristic();

    await this._notifyChar.startNotifications();
    this._notifyChar.addEventListener('characteristicvaluechanged', this._onCharacteristicChanged);

    // Optional and best-effort: a device that does not expose the flow-control
    // characteristic, or refuses the subscription, still has a working link.
    if (this._rxFlowCharUUID) {
      try {
        this._rxFlowChar = await this._service.getCharacteristic(this._rxFlowCharUUID);
        await this._rxFlowChar.startNotifications();
        this._rxFlowChar.addEventListener('characteristicvaluechanged', this._onFlowChanged);
        this._log('flow-control characteristic subscribed');
      } catch (e) {
        this._rxFlowChar = null;
        this._log('flow-control characteristic unavailable (continuing)', e);
      }
    }

    this._log(
      'connected',
      device.name ?? '(unnamed)',
      this._notifyIsAcknowledged ? '(acknowledged/indicate subscription)' : '(notify subscription)',
    );
  }

  /** The service, or the connection failed and closed if it is not to be found. */
  private async _findService(
    device: BluetoothDevice,
    server: BluetoothRemoteGATTServer,
    opening: Opening,
    timeoutMs: number,
  ): Promise<BluetoothRemoteGATTService> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`The device's services were not found within ${timeoutMs / 1000} s`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        server.getPrimaryService(this._serviceUUID),
        timeout,
        opening.whenEnded,
      ]);
    } catch (e) {
      // Not after disconnect(), which closes the link itself; nor for a device
      // on a live link that does not have the service.
      if (!opening.ended && (timedOut || !server.connected)) {
        // This connection is over, and the letting go makes one of its own.
        device.removeEventListener('gattserverdisconnected', this._onGattServerDisconnected);
        this._linkGivenUp = true;
        if (!opening.overtaken()) letGo(device);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Pick the device → host characteristic, preferring one that can notify.
   *
   * Selection is by advertised capability rather than by UUID alone, so the
   * faster path is chosen whenever the device offers it and a device that only
   * exposes an indicate-only characteristic still works. An indicate-only
   * choice is recorded in {@link notifyIsAcknowledged} and logged, because it
   * halves the achievable throughput and is otherwise invisible.
   */
  private async _resolveNotifyCharacteristic(): Promise<BluetoothRemoteGATTCharacteristic> {
    const service = this._service!;
    const candidates = this._notifyCharUUIDFallback
      ? [this._notifyCharUUID, this._notifyCharUUIDFallback]
      : [this._notifyCharUUID];

    let firstError: unknown;
    const indicateOnly: BluetoothRemoteGATTCharacteristic[] = [];

    for (const uuid of candidates) {
      let char: BluetoothRemoteGATTCharacteristic;
      try {
        char = await service.getCharacteristic(uuid);
      } catch (e) {
        firstError ??= e;
        continue;
      }
      // `properties` is absent in some polyfills and test doubles; treat that
      // as "unknown, assume subscribable" rather than rejecting outright.
      if (!char.properties || char.properties.notify) {
        this._notifyIsAcknowledged = false;
        return char;
      }
      if (char.properties.indicate) indicateOnly.push(char);
      // Anything else (e.g. a write-only characteristic that happens to sit at
      // this UUID) cannot be subscribed to at all, so it is not a candidate.
    }

    if (indicateOnly[0]) {
      this._notifyIsAcknowledged = true;
      this._log(
        'no notify-capable characteristic; subscribing to an indicate-only one -',
        'each payload costs a confirmation round trip, roughly halving throughput',
      );
      return indicateOnly[0];
    }
    throw (
      firstError ??
      new Error(`No subscribable device → host characteristic (tried ${candidates.join(', ')})`)
    );
  }

  /** Whether another connection to the device has come since this one's, through any transport. */
  get overtaken(): boolean {
    return this._turn?.overtaken() ?? false;
  }

  /**
   * Leave the link to a later connection to the device: {@link disconnect} then closes it only
   * if that one does not want it any more.
   */
  leaveLink(): void {
    this._linkGivenUp = true;
  }

  /** Close the link. That takes some milliseconds, or up to 1 s where the link is stuck. */
  async disconnect(): Promise<void> {
    const closed = this._close();
    if (this._device) linkClosing(this._device, closed);
    await closed;
  }

  private _leave(turns: Turn[]): void {
    for (const turn of turns) {
      turn.leave();
      this._turns.delete(turn);
    }
  }

  private async _close(): Promise<void> {
    const opening = this._opening;
    const turns = [...this._turns]; // not that of a connect() that comes meanwhile
    this._openings.forEach((o) => o.end());
    // Nor is a link this transport's to close where a later try began before it was up,
    // or its notifications to stop: Chrome gives both tries the same characteristic. And
    // one that waits to begin has no link: any there is may be one that is being let go of.
    const hasNone = this._opening?.begun === false && !this._server;
    const isOurs = () => !hasNone && !this._linkGivenUp && !opening?.overtaken();
    try {
      const chars = [this._notifyChar, this._rxFlowChar].filter((c) => c !== null);
      let closing = false;
      const stop = async () => {
        for (const char of chars) {
          if (!closing && isOurs()) await char.stopNotifications().catch(() => {});
        }
      };
      // Closing the link ends one that is stuck.
      if (chars.length) await atMost(stop, STOP_NOTIFICATIONS_LIMIT_MS);
      closing = true;
      this._notifyChar?.removeEventListener(
        'characteristicvaluechanged',
        this._onCharacteristicChanged,
      );
      this._rxFlowChar?.removeEventListener('characteristicvaluechanged', this._onFlowChanged);
      this._device?.removeEventListener('gattserverdisconnected', this._onGattServerDisconnected);
      this._leave(turns);
      if (this._device) {
        if (isOurs()) closeLink(this._device);
        // Left to a later connect(), which can have been refused, or given up on.
        else closeIfUnwanted(this._device);
      }
    } finally {
      this._server = null;
      this._service = null;
      this._writeChar = null;
      this._notifyChar = null;
      this._rxFlowChar = null;
      this._notifyIsAcknowledged = false;
      // Keep `_device` so a caller can reconnect to the same peripheral.
    }
  }

  async write(data: Uint8Array, opts?: TransportWriteOptions): Promise<void> {
    if (!this._writeChar) throw new Error('Not connected (write characteristic missing)');
    const withResponse = opts?.withResponse ?? this._defaultWriteWithResponse;
    const buf = toArrayBuffer(data);
    this._log('write', data);

    if (withResponse) {
      await this._writeChar.writeValue(buf);
      return;
    }
    const ext = this._writeChar as BluetoothRemoteGATTCharacteristic & {
      writeValueWithoutResponse?(value: BufferSource): Promise<void>;
    };
    if (ext.writeValueWithoutResponse) {
      await ext.writeValueWithoutResponse(buf);
    } else {
      await this._writeChar.writeValue(buf);
    }
  }

  onNotify(cb: (data: Uint8Array) => void): Unsubscribe {
    this._notifyCbs.add(cb);
    return () => this._notifyCbs.delete(cb);
  }

  /**
   * Subscribe to flow-control values from the device, when
   * {@link WebBluetoothTransportOptions.rxFlowCharUUID} was configured and the
   * characteristic was found.
   *
   * Values are delivered verbatim and are NOT interpreted here: the CYSPP
   * guide documents the characteristic's purpose but not its value encoding,
   * so callers get the raw bytes. Writes are not gated on them.
   */
  onFlowControl(cb: (data: Uint8Array) => void): Unsubscribe {
    this._flowCbs.add(cb);
    return () => this._flowCbs.delete(cb);
  }

  onDisconnect(cb: (reason?: Error) => void): Unsubscribe {
    this._disconnectCbs.add(cb);
    return () => this._disconnectCbs.delete(cb);
  }

  private _onCharacteristicChanged = (evt: Event): void => {
    const dv = (evt.target as BluetoothRemoteGATTCharacteristic | null)?.value;
    if (!dv) return;
    // Copy the exact notification bytes (preserving chunk boundaries). No
    // protocol interpretation happens here.
    const bytes = new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength));
    for (const cb of this._notifyCbs) {
      try {
        cb(bytes);
      } catch (e) {
        this._log('notify handler error', e);
      }
    }
  };

  private _onFlowChanged = (evt: Event): void => {
    const dv = (evt.target as BluetoothRemoteGATTCharacteristic | null)?.value;
    if (!dv) return;
    const bytes = new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength));
    this._log('flow-control', bytes);
    for (const cb of this._flowCbs) {
      try {
        cb(bytes);
      } catch (e) {
        this._log('flow-control handler error', e);
      }
    }
  };

  private _onGattServerDisconnected = (): void => {
    // This link is over. The browser reports every drop of the device here, and
    // those to come are of other connections. connect() listens again. While one
    // is running and has not found the service, `_findService` sees to it.
    if (this._device && (this._service || !this._opening)) {
      if (this._service) linkDropped(this._device);
      if (!this._device.gatt?.connected) this._linkGivenUp = true;
      this._device.removeEventListener('gattserverdisconnected', this._onGattServerDisconnected);
      if (!this._opening) this._leave([...this._turns]);
    }
    for (const cb of this._disconnectCbs) {
      try {
        cb();
      } catch (e) {
        this._log('disconnect handler error', e);
      }
    }
  };
}
