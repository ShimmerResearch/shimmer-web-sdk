import { toArrayBuffer } from '../arrayBuffer.js';
import type {
  ShimmerTransport,
  ShimmerTransportKind,
  TransportCapabilities,
  TransportWriteOptions,
  Unsubscribe,
} from './types.js';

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
   * unset. `true` → `writeValue`, which a browser sends with response where
   * the characteristic takes that and without response where it takes only
   * that; `false` → write-without-response when the characteristic supports
   * it, else `writeValue`.
   */
  defaultWriteWithResponse?: boolean;
  /**
   * The most bytes one GATT write may carry, whatever the link's MTU allows.
   * A longer {@link WebBluetoothTransport.write} goes out as pieces of at most
   * this many bytes, in order, each awaited before the next. The device reads
   * them as one byte stream.
   *
   * Omitted, each write goes out whole, as one GATT write. Set it when the
   * peripheral cannot take what the MTU says it can: a Shimmer3R's IF820 on
   * module firmware v1.4.16.16 never answers a write of 64 bytes or more
   * (`SHIMMER3R_DEFAULTS.BLE_MAX_WRITE_BYTES`).
   */
  maxWriteBytes?: number;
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
  private readonly _maxWriteBytes: number | null;
  /** The writes, one after another, so the pieces of two never interleave. */
  private _writing: Promise<unknown> = Promise.resolve();
  private readonly _debug: boolean;
  private readonly _logTag: string;

  private _device: BluetoothDevice | null = null;
  private _server: BluetoothRemoteGATTServer | null = null;
  private _service: BluetoothRemoteGATTService | null = null;
  private _writeChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _notifyChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _rxFlowChar: BluetoothRemoteGATTCharacteristic | null = null;
  private _notifyIsAcknowledged = false;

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
    if (
      opts.maxWriteBytes !== undefined &&
      !(Number.isInteger(opts.maxWriteBytes) && opts.maxWriteBytes > 0)
    ) {
      throw new RangeError(
        `maxWriteBytes must be a whole number above 0, not ${opts.maxWriteBytes}`,
      );
    }
    this._maxWriteBytes = opts.maxWriteBytes ?? null;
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

  async connect(): Promise<void> {
    if (!this._device) {
      const requestOpts: RequestDeviceOptions = this._requestDeviceOptions ?? {
        filters: [{ services: [this._serviceUUID] }],
        optionalServices: [this._serviceUUID],
      };
      this._device = await navigator.bluetooth.requestDevice(requestOpts);
    }

    // Register the link-drop listener before connecting so an immediate drop is
    // never missed.
    this._device.addEventListener('gattserverdisconnected', this._onGattServerDisconnected);

    this._server = await this._device.gatt!.connect();
    this._service = await this._server.getPrimaryService(this._serviceUUID);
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
      this._device.name ?? '(unnamed)',
      this._notifyIsAcknowledged ? '(acknowledged/indicate subscription)' : '(notify subscription)',
    );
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

  async disconnect(): Promise<void> {
    try {
      if (this._notifyChar) {
        try {
          await this._notifyChar.stopNotifications();
        } catch {
          /* ignore */
        }
        this._notifyChar.removeEventListener(
          'characteristicvaluechanged',
          this._onCharacteristicChanged,
        );
      }
      if (this._rxFlowChar) {
        try {
          await this._rxFlowChar.stopNotifications();
        } catch {
          /* ignore */
        }
        this._rxFlowChar.removeEventListener('characteristicvaluechanged', this._onFlowChanged);
      }
      if (this._device) {
        this._device.removeEventListener('gattserverdisconnected', this._onGattServerDisconnected);
      }
      if (this._device?.gatt?.connected) this._device.gatt.disconnect();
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

  /**
   * Send `data` to the write characteristic.
   *
   * Writes go out one after another, in the order they were called: a write
   * starts once the one before it has finished, failed or not, so the pieces
   * of two writes never interleave. With
   * {@link WebBluetoothTransportOptions.maxWriteBytes} set, a longer write goes
   * as pieces of at most that many bytes, each awaited before the next. A piece
   * that fails fails the write, and the pieces after it are not sent.
   */
  write(data: Uint8Array, opts?: TransportWriteOptions): Promise<void> {
    if (!this._writeChar) {
      return Promise.reject(new Error('Not connected (write characteristic missing)'));
    }
    const withResponse = opts?.withResponse ?? this._defaultWriteWithResponse;
    // Copied now: the write may wait for the one before it, and the caller may
    // reuse its buffer meanwhile.
    const bytes = data.slice();
    this._log('write', bytes);
    const send = async (): Promise<void> => {
      const max = this._maxWriteBytes;
      if (max === null || bytes.length <= max) {
        await this._writeOne(bytes, withResponse);
        return;
      }
      for (let at = 0; at < bytes.length; at += max) {
        await this._writeOne(bytes.subarray(at, at + max), withResponse);
      }
    };
    const done = this._writing.then(send, send);
    this._writing = done.catch(() => {});
    return done;
  }

  /** One GATT write. */
  private async _writeOne(data: Uint8Array, withResponse: boolean): Promise<void> {
    const char = this._writeChar;
    if (!char) throw new Error('Not connected (write characteristic missing)');
    const buf = toArrayBuffer(data);
    if (withResponse) {
      await char.writeValue(buf);
      return;
    }
    const ext = char as BluetoothRemoteGATTCharacteristic & {
      writeValueWithoutResponse?(value: BufferSource): Promise<void>;
    };
    if (ext.writeValueWithoutResponse) {
      await ext.writeValueWithoutResponse(buf);
    } else {
      await char.writeValue(buf);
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
    for (const cb of this._disconnectCbs) {
      try {
        cb();
      } catch (e) {
        this._log('disconnect handler error', e);
      }
    }
  };
}
