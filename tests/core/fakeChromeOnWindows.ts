import { vi } from 'vitest';

/** Chrome's own words for a lookup on a link that has gone. */
export const GATT_LOST = 'GATT Server is disconnected. Cannot retrieve services.';

/** How long Windows takes to let a link go once Chrome has: 3.1 to 3.5 s, measured. */
export const WINDOWS_RELEASE_MS = 3500;

/** How soon after a link is up a disconnect leaves Windows holding it. Within
 * 6 ms of it did, about every other time; 500 ms after it never did. */
const TOO_SOON_MS = 100;

export interface FakeChromeOptions {
  /** How many of the page's connections, from the first, drop as they open. Default 1. */
  drops?: number;
  /** These of the page's connections drop once up, the first being 1: the letting go's, say. */
  dropsAgain?: number[];
  /** Windows already holds the link, from before this page looked. */
  held?: boolean;
  /** How long `getPrimaryService` takes on a good link. Read at each lookup. */
  findMs?: number;
  /** How long `connect()` takes to open a link. On one that Windows holds it takes no time.
   * Read at each connection. */
  connectMs?: number;
  /**
   * How long Windows takes to end the link once Chrome has let go of it, each time
   * in turn, the last one repeated. Default 3500. Longer where another program has
   * a paired device open: 5 to 57 s (DEV-1878).
   */
  releaseMs?: number | number[];
  /** How long `connect()` takes on a link that is about to end. Default 0; it took
   * 4 to 430 ms right after Chrome had let go of the link. Read at each connection. */
  endingConnectMs?: number;
  /** How long `connect()` takes on a link that Windows holds. Default 0; it took 196 ms
   * once. Read at each connection. */
  heldConnectMs?: number;
  /** The device's answer to a write, sent as one notification. */
  answer?: (bytes: Uint8Array) => Uint8Array | null;
}

/**
 * A device in Chrome on Windows that misses the start of a connection, as
 * measured on an SR61-6 on 2026-12-22, for shimmer-host-core (DEV-1842) and
 * through this SDK (DEV-1844). The connection drops before its services are
 * found. Windows opens it again by itself and holds it, although the page has
 * been told it is disconnected. From then on `connect()` resolves at once,
 * `getPrimaryService` never settles, and `disconnect()` does nothing until the
 * page is connected again. Once it does something, Windows takes a few seconds
 * to let go, and a lookup meanwhile ends in another drop. But a disconnect made
 * as soon as the link is up leaves Windows holding it, and later lookups work.
 * Until the link ends, `connect()` still resolves at once, as Chrome believes the
 * device is connected, and a lookup is answered only by the end of the link.
 *
 * Windows sometimes does the same with a link that had been up for seconds:
 * {@link drop}, which was 3 of 24 on that sensor (DEV-1848).
 *
 * `calls` is what the page asked for, in order. Runs on vitest's fake timers.
 */
export function fakeChromeOnWindows(opts: FakeChromeOptions = {}) {
  const { drops = 1, dropsAgain = [], answer } = opts;
  const releases = [opts.releaseMs ?? WINDOWS_RELEASE_MS].flat();
  const calls: string[] = [];
  const target = new EventTarget();
  let connected = false;
  let held = opts.held ?? false;
  // The page's lookups never settle: from a drop until it has disconnected.
  let deaf = held;
  let upAt = 0;
  let connects = 0;
  let goneAt = 0;
  let knownOn = 0;
  let inRange = true;
  let waiting: { go: () => void; refuse: (e: Error) => void }[] = [];
  const refusals: Error[] = [];

  const lost = () => Object.assign(new Error(GATT_LOST), { name: 'NetworkError' });
  const refused = (message = 'Connection attempt failed.') =>
    Object.assign(new Error(message), { name: 'NetworkError' });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const down = () => {
    if (!connected) return;
    connected = false;
    target.dispatchEvent(new Event('gattserverdisconnected'));
  };

  const characteristic = () =>
    Object.assign(new EventTarget(), {
      properties: { notify: true, write: true },
      value: null as DataView | null,
      startNotifications: async () => undefined,
      stopNotifications: async () => undefined,
    });
  const notifyChar = characteristic();
  const write = async (value: ArrayBuffer | ArrayBufferView): Promise<void> => {
    if (!connected) throw lost();
    const bytes = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
      : new Uint8Array(value).slice();
    const reply = answer?.(bytes);
    if (!reply) return;
    setTimeout(() => {
      notifyChar.value = new DataView(reply.slice().buffer);
      notifyChar.dispatchEvent(new Event('characteristicvaluechanged'));
    }, 1);
  };
  const writeChar = Object.assign(characteristic(), {
    writeValue: write,
    writeValueWithoutResponse: write,
  });

  const lookups = new Set<(e: Error) => void>();
  /** The link itself ends, and with it the page's connection and every lookup pending. */
  const linkEnds = () => {
    down();
    for (const refuse of lookups) refuse(lost());
    lookups.clear();
  };
  /**
   * Settles as a lookup does: found on a good link, and refused as the link ends. Until
   * then it stays pending, on a link that is ending or held, and after the page has
   * closed its own side.
   */
  const look = (): Promise<void> => {
    if (!connected) return Promise.reject(lost());
    const n = connects;
    return new Promise<void>((found, refuse) => {
      lookups.add(refuse);
      if (deaf || Date.now() < goneAt || n <= drops || dropsAgain.includes(n)) return;
      // Chrome looks once for each connection, and then knows.
      const looked = opts.findMs && n !== knownOn ? sleep(opts.findMs) : Promise.resolve();
      void looked.then(() => {
        if (!connected || n !== connects || !lookups.delete(refuse)) return;
        knownOn = n;
        found();
      });
    });
  };

  const gatt = {
    get connected() {
      return connected;
    },
    async connect() {
      calls.push('connect');
      const refusal = refusals.shift();
      if (refusal) throw refusal;
      if (!inRange) {
        await new Promise<void>((go, refuse) => waiting.push({ go, refuse }));
      }
      if (connected) return gatt;
      const ending = Date.now() < goneAt;
      const takes = ending ? opts.endingConnectMs : held ? opts.heldConnectMs : opts.connectMs;
      if (takes) await sleep(takes);
      if (connected) return gatt; // another connect() was waiting too
      const n = ++connects;
      connected = true;
      upAt = Date.now();
      if (n <= drops || dropsAgain.includes(n)) {
        setTimeout(() => {
          held = deaf = inRange;
          linkEnds();
        }, 5);
      }
      return gatt;
    },
    disconnect() {
      calls.push(connected ? 'disconnect' : 'disconnect, ignored');
      if (!connected) {
        // The page's calls are cancelled. Chrome goes on with its connection, which a later
        // call joins (measured on an SR68-10 that was switched off, DEV-1878). A call to a
        // device in reach is left to finish: cancelling one of those was not measured.
        const was = waiting;
        waiting = [];
        for (const { refuse } of was)
          refuse(new DOMException('The GATT connect attempt was cancelled.', 'AbortError'));
        return;
      }
      deaf = false;
      // Windows keeps a good link up for as long, once Chrome has closed it. One that
      // is ending already ends no later for being closed again.
      const good = !held && goneAt <= Date.now() && isWindows();
      if (good || (held && Date.now() - upAt >= TOO_SOON_MS)) {
        const at = Date.now() + (releases.length > 1 ? releases.shift()! : releases[0]);
        goneAt = at;
        held = false;
        setTimeout(() => goneAt === at && linkEnds(), at - Date.now());
      }
      down();
      if (!isWindows()) linkEnds();
    },
    async getPrimaryServices() {
      calls.push('watch');
      await look();
      return [];
    },
    async getPrimaryService() {
      await look();
      calls.push('found');
      return {
        getCharacteristic: async (uuid: string) => (uuid === 'write' ? writeChar : notifyChar),
      };
    },
  };

  const device = Object.assign(target, {
    id: 'fake',
    name: 'Verisense-00-FAKE',
    gatt,
  }) as unknown as BluetoothDevice;

  return {
    device,
    calls,
    writeChar,
    notifyChar,
    /** Windows holds the link, whatever the page has been told. */
    held: () => held,
    /**
     * The device ends a link that is up. With `held`, Windows opens it again and
     * holds it; the page's lookups on it never settle, unless it `answers`.
     */
    drop: (after: { held?: boolean; answers?: boolean } = {}) => {
      held = after.held ?? false;
      deaf = held && !after.answers;
      goneAt = 0;
      linkEnds();
    },
    /** The device goes out of reach: `connect()` stays pending until it is back. */
    leave: () => {
      inRange = false;
      held = deaf = false;
      goneAt = 0;
      linkEnds();
    },
    comeBack: () => {
      inRange = true;
      const was = waiting;
      waiting = [];
      was.forEach(({ go }) => go());
    },
    /** Chrome gives up on the `connect()` that has waited longest, or else on the next one. */
    refuse: (message?: string) => {
      const oldest = waiting.shift();
      if (oldest) oldest.refuse(refused(message));
      else refusals.push(refused(message));
    },
  };
}

const isWindows = (): boolean =>
  (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform === 'Windows';

/** Makes the browser say it runs on `platform`. Undo with `vi.unstubAllGlobals()`. */
export function runOn(platform: 'Windows' | 'macOS'): void {
  vi.stubGlobal('navigator', { userAgentData: { platform } });
}
