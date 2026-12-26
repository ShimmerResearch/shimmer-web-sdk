/**
 * Getting Windows to let go of a BLE connection that dropped as it opened
 * (DEV-1844), or once it was up (DEV-1848).
 *
 * A device can miss the start of a connection, which then drops within about
 * 100 ms (HCI reason 0x3E). In Chrome on Windows, Windows opens the link again
 * by itself a few milliseconds later, and holds it for about half a minute, or
 * longer while the page waits on it. One was still held after 130 s that the page
 * had not asked for.
 * The page has been told that the device is disconnected, so from then on:
 *
 * - `gatt.connect()` resolves at once, on the link Windows holds;
 * - `getPrimaryService()` never settles;
 * - `gatt.disconnect()` does nothing, because the page is not "connected".
 *
 * So every later try hangs. The cure is to connect, which makes the page
 * "connected", hold that for a moment, then disconnect, and wait for the link to
 * end. See {@link letGo} and {@link untilLinkEnds}.
 *
 * A link that had been up can be held in the same way when it drops, but mostly
 * is not, and letting go costs over 5 s. So the next connection says which it
 * is: one that is there at once is Windows' own, and its services are given a
 * short time to be found before it is let go of. See {@link connectGatt}.
 *
 * A good link that the page closes stays up in Windows for as long as one that
 * was let go of, and a connection made meanwhile joins it and is refused when it
 * ends. So that is waited for too. See {@link closeLink}. A Verisense ends the link
 * itself when the client disconnects, and Windows can open it again then too: in 21 of
 * 135 cycles on the SR68-10 below, and in 3 of 26 on the SR61-6. Four of those were
 * still up 45 s later or more, and ended 2 to 7 s after they were let go of.
 *
 * Kept by device rather than by transport, because a client makes a new
 * transport for each try, and the DFU helpers have none.
 *
 * Why the lookup never settles: Chrome looks for services only on a handle of
 * its own, taken by `gatt.connect()`. It takes none while it believes the device
 * is connected, and it believes so from the moment Windows opens the link again.
 * `gatt.disconnect()` closes the handle but not the belief, which lasts until the
 * radio link ends (Chromium's `BluetoothDeviceWinrt::IsGattConnected`; seen in
 * the log of Chrome 159, DEV-1878).
 *
 * How long that takes is up to every program on the computer that has the device
 * open. With none, Windows ended the link 3.1 s after Chrome let go. A paired
 * device was kept for up to 58 s, and with no browser running too. Each of those
 * slow releases came 3 s after another program, which looks to open every paired
 * device whose link comes up, closed a batch of handles. A page cannot hurry
 * that, but it can hear the link end, and connect then. The fixed wait before
 * this, 5 s, was too short for that device and too long for any other.
 *
 * Measured in Chrome 159 on Windows 11, with the radio traced, on an SR61-6 that
 * is not paired, an SR68-10 paired with a passkey, and a Shimmer3R (DEV-1844,
 * DEV-1848, DEV-1847, DEV-1878). With the wait for the link's end, on the first two:
 * 21 of 21 links let go of were followed by a good one, 20 of them within 1.5 s of
 * the end. For the other, Windows did not ask the radio for a connection for 39 s.
 *
 * HARDWARE-VERIFY: the wait for the link's end has not run on a Shimmer3R, nor with
 * a passkey typed for the first time. Nothing here has been exercised with a device
 * carried out of range. Not seen, and not looked for, on another platform.
 *
 * Package-internal: not exported from the package.
 */

/** How long a link that Chrome has let go of may take to end. The longest
 * measured was 58 s, on a paired device that another program had open. */
const LINK_END_LIMIT_MS = 75000;

/** Between the end of that link and the next connection, so that links which end
 * as soon as they open are not asked for without a pause. */
const LINK_ENDED_PAUSE_MS = 50;

/** How long a link that the page closed may stay up before it is let go of. One that
 * Windows holds needs that. One that is ending does so 3.0 to 3.4 s after it was
 * closed, or later if another program has the device open, and is none the worse.
 * Only once in a try, until a new link is lost: a new one is seldom there at once (1 of
 * 590 on the bench), and then has {@link NEW_LINK_MS} the next time. */
const STILL_UP_MS = 4000;

/** The same for a connection that was not there at once. It can be a new link, on
 * which someone is typing a passkey: they have as long as on any other, past
 * {@link LINK_END_LIMIT_MS} if need be. One on a held link took 196 ms once, and waits
 * this long too. */
const NEW_LINK_MS = 45000;

/** How long the connection made to let go may take, its hold included. Where
 * Windows holds the link it is there at once. */
const LET_GO_CONNECT_MS = 2000;

/** How long that connection is held. Disconnected within 6 ms of the link
 * coming up, Windows kept the link in 2 of 4 tries; after this long, in none
 * of 14. */
const HOLD_MS = 500;

/** How many connections are made to let go: such a one can drop too. */
const LET_GO_TRIES = 3;

/** A connection made in less than this was up already. After a drop, one on a
 * link that Windows had opened took 0 to 21 ms, 51 times, and one that Chrome had
 * to open took 57 ms or more, 190 times, but for two of 23 and 29 ms. Within about
 * 0.2 s of the drop, a held one can still be coming up, and is not told apart:
 * `startAutoReconnect` waits longer than that. */
const AT_ONCE_MS = 30;

/** A new link that is lost within this dropped as it opened. Those took about 100 ms. */
const DROPS_AS_IT_OPENS_MS = 250;

/** How many new links a try may lose, soon or late, before it fails. */
const LOST_LIMIT = 3;

/** A connection refused within this was to a device that missed the start of it: 86 to
 * 325 ms, 33 of 33. One to a device that was off, or in its bootloader, was refused
 * in the same words after 7.7 to 8.0 s, 22 of 22. All in Chrome on Windows. */
const REFUSED_SOON_MS = 2000;

const refusedSoon = new WeakSet<object>();

/** What a try fails with where a later one has the device. */
const takenOver = (): Error => new Error('A later connect() to the device has taken over');

interface DeviceLink {
  /** Counts the tries that have come to use the device: see {@link comeTo}. */
  comers: number;
  /** Those that still wait to begin, by their number. */
  waiting: Set<number>;
  /** The latest that has begun, by its number. */
  begun: number;
  /** Those that have begun and still want a link, or have one. */
  live: Set<number>;
  /** The link that is up was made by a try's gatt.connect(). The page can have one of its own. */
  made: boolean;
  lettingGo: Promise<void> | null;
  /** While a link is being closed: see {@link linkClosing}. */
  closing: Promise<void> | null;
  /** A link that was up dropped, and none has been made good since. */
  dropped: boolean;
  /** The page's connection looks like one that Windows held after such a drop. */
  maybeHeld: boolean;
  /** Chrome has let go of a link, or closed or lost another, and is not known to have
   * opened a good one since. */
  ending: 'let go' | 'closed' | null;
  /** When it was last let go of. */
  letGoAt: number;
  /** The page's connection was not there at once: Chrome may have opened a new link. */
  opened: boolean;
}

const links = new WeakMap<BluetoothDevice, DeviceLink>();

function linkOf(device: BluetoothDevice): DeviceLink {
  let link = links.get(device);
  if (!link) {
    link = {
      comers: 0,
      waiting: new Set(),
      begun: 0,
      live: new Set(),
      made: false,
      lettingGo: null,
      closing: null,
      dropped: false,
      maybeHeld: false,
      ending: null,
      letGoAt: 0,
      opened: false,
    };
    links.set(device, link);
  }
  return link;
}

/** Whether the browser says it runs on Windows. False with no `navigator`. */
function onWindows(): boolean {
  const n = (
    globalThis as { navigator?: { userAgentData?: { platform?: string }; platform?: string } }
  ).navigator;
  return /^win/i.test(n?.userAgentData?.platform ?? n?.platform ?? '');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A try's turn at a device. A later try has the device, whichever begins first. */
export interface Turn {
  /**
   * Resolves once nothing is being let go of or closed on the device: at once if nothing is.
   * The link can still be up then: see {@link untilLinkEnds}.
   */
  readonly whenFree: Promise<void>;
  /**
   * Say that the try is about to connect, once {@link whenFree} has resolved. The function
   * returned says whether it is still the latest, so that one given up on does not close the
   * link of the one after it.
   */
  begin(): () => boolean;
  /**
   * Say that the try wants no link any more: it was given up on, or failed, or its link is
   * closed or lost. One that never began then counts for nothing.
   */
  leave(): void;
  /** Whether a later try has come that still wants a link, or has one. */
  overtaken(): boolean;
}

/** For a try that is to use `device`. */
export function comeTo(device: BluetoothDevice): Turn {
  const link = linkOf(device);
  const n = ++link.comers;
  link.waiting.add(n);
  const free = (): Promise<void> =>
    link.lettingGo || link.closing
      ? Promise.all([link.lettingGo, link.closing]).then(free)
      : Promise.resolve();
  return {
    whenFree: free(),
    begin() {
      link.waiting.delete(n);
      link.begun = Math.max(link.begun, n);
      link.live.add(n);
      return () => link.begun === n;
    },
    leave() {
      link.waiting.delete(n);
      link.live.delete(n);
    },
    overtaken: () => Math.max(0, ...link.live, ...link.waiting) > n,
  };
}

/**
 * Say that a transport is closing its link to `device`, or that its client is about to have
 * it do so. A try that comes before `closed` has resolved waits for it: it would join the
 * link, and lose it. So `closed` must not take for ever, whatever the link does.
 */
export function linkClosing(device: BluetoothDevice, closed: Promise<void>): void {
  const link = linkOf(device);
  const closing = Promise.allSettled([link.closing, closed]).then(() => {
    if (link.closing === closing) link.closing = null;
  });
  link.closing = closing;
}

/**
 * Whether `error` is Chrome refusing a connection so soon that the device is likely to
 * be there, so that another try is worth making. Not where a later try has begun.
 */
export function wasRefusedSoon(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedSoon.has(error);
}

async function openGatt(
  device: BluetoothDevice,
  gatt: BluetoothRemoteGATTServer,
  isLatestTry: () => boolean,
): Promise<BluetoothRemoteGATTServer> {
  const asked = Date.now();
  try {
    const link = linkOf(device);
    const joins = gatt.connected && !link.made; // the page's own
    const server = await gatt.connect();
    if (joins || !gatt.connected) return server;
    if (!link.made) {
      // Whoever ends it: Chrome says so of a disconnect() of the page's as well.
      const ended = () => void (link.made = false);
      device.addEventListener('gattserverdisconnected', ended, { once: true });
    }
    link.made = true;
    return server;
  } catch (e) {
    const soon = Date.now() - asked < REFUSED_SOON_MS;
    if (soon && isLatestTry() && e instanceof Error && /connection attempt failed/i.test(e.message))
      refusedSoon.add(e);
    throw e;
  }
}

/** Say that a link to `device` which was up has dropped, the host not having closed it. */
export function linkDropped(device: BluetoothDevice): void {
  linkOf(device).dropped = true;
}

/** Say that the services of a new connection to `device` were found. */
export function linkGood(device: BluetoothDevice): void {
  const link = linkOf(device);
  link.dropped = false;
  link.maybeHeld = false;
  link.ending = null;
}

/**
 * Close the page's link to `device`, if it is up. On Windows the link itself stays
 * up for about 3 s, or longer, as one that was let go of does, so the next
 * connection waits for its end: see {@link untilLinkEnds}.
 */
export function closeLink(device: BluetoothDevice, ending: 'let go' | 'closed' = 'closed'): void {
  const gatt = device.gatt;
  if (!gatt?.connected) return;
  if (onWindows()) {
    const link = linkOf(device);
    link.ending = ending;
    if (ending === 'let go') link.letGoAt = Date.now();
  }
  gatt.disconnect();
}

/**
 * Close a link to `device` that a try made and none wants, for one that is over. Of two
 * connections asked for at once, Chrome can refuse one and make the other: it did in 11 of 44
 * runs on the bench. If the one it made was given up on, it has left its link to the one that
 * was refused.
 */
export function closeIfUnwanted(device: BluetoothDevice): void {
  const link = linkOf(device);
  // The letting go makes a connection of its own, and closes it.
  if (link.made && !link.live.size && !link.lettingGo) closeLink(device);
}

/**
 * Where a link to `device` was let go of or closed, wait for Windows to end it.
 * For a try that has begun, before it connects. Resolves at once if there was
 * none, and otherwise with the page connected, on a link whose services were found.
 *
 * Until the link ends, a `gatt.connect()` is there at once and good for one
 * thing: a lookup on it fails when the link ends. It keeps nothing open, because
 * Chrome takes no handle for it.
 *
 * A link that Windows holds does not end by itself, and looks the same. So one that
 * the page closed, and that is still up after {@link STILL_UP_MS}, is let go of.
 *
 * Only the services show that a link is good. A lookup fails when the last link ends,
 * and when a new one is lost, which a try puts up with {@link LOST_LIMIT} times. Nor does the time a connection takes tell a new
 * link from the last one, which took 4 to 430 ms just after the page had closed its side.
 *
 * A page can also give up on the try by calling `gatt.disconnect()` itself, as the
 * `abandon` of `startAutoReconnect` can. The try then fails, and leaves the wait to the
 * next one: to go on would open a link that nobody wants. The lookup tells it from a
 * drop. It failed within 7 ms of a drop, 57 times of 57. After the page's own
 * disconnect it was still pending 0.7 s later, 88 times of 88, until the link ended.
 *
 * @param isLatestTry what {@link Turn.begin} returned
 * @param cancelled rejects if the try is given up on
 */
export async function untilLinkEnds(
  device: BluetoothDevice,
  isLatestTry: () => boolean,
  cancelled?: Promise<never>,
): Promise<void> {
  const link = linkOf(device);
  const gatt = device.gatt;
  if (!link.ending || !gatt) return;
  const orCancelled = <T>(...work: Promise<T>[]): Promise<T> =>
    Promise.race(cancelled ? [cancelled, ...work] : work);
  // From when the page is connected: a device out of reach can take any time to get there.
  let until = 0;
  let refused = false;
  let cutShort = false;
  let droppedAsItOpened = false;
  let lost = 0;
  // Let go of or closed now, the last link ends by itself. A newer one may be held.
  const endingIfClosed = () => (link.ending === 'let go' && !link.opened ? 'let go' : 'closed');
  for (;;) {
    // One can have come, and gone again, in the pause before this.
    if (!isLatestTry()) throw takenOver();
    const had = gatt.connected;
    const asked = Date.now();
    try {
      await openGatt(device, gatt, isLatestTry);
    } catch (e) {
      // The last link has ended, and the device missed the start of the new one before
      // Chrome could say it was connected. That was over in 0.3 s, and Windows did not
      // open it again, 3 times of 3. So once is no reason to fail.
      if (refused || !wasRefusedSoon(e)) throw e;
      refused = true;
      await orCancelled(sleep(LINK_ENDED_PAUSE_MS));
      continue;
    }
    const now = Date.now();
    until ||= now + LINK_END_LIMIT_MS;
    // Where the page was connected already, an earlier try made this connection.
    if (!had) link.opened = now - asked >= AT_ONCE_MS;
    // One let go of so long ago has ended, and Windows can have opened another since.
    if (now - link.letGoAt > LINK_END_LIMIT_MS) link.ending = 'closed';
    let wait = NEW_LINK_MS;
    if (link.ending === 'let go') {
      wait = link.opened ? Math.max(until - now, NEW_LINK_MS) : until - now;
    } else if (droppedAsItOpened) {
      wait = STILL_UP_MS; // held, however long it took: one took 161 ms
    } else if (!link.opened && !cutShort) {
      wait = STILL_UP_MS;
      cutShort = true;
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    const after = <T>(ms: number, what: T) =>
      new Promise<T>((resolve) => timers.push(setTimeout(() => resolve(what), ms)));
    let onDisconnected = () => {};
    const closedByPage = new Promise<'closed by the page'>((resolve) => {
      onDisconnected = () =>
        void after(LINK_ENDED_PAUSE_MS, 'closed by the page' as const).then((what) => {
          if (!gatt.connected || !isLatestTry()) resolve(what);
        });
    });
    device.addEventListener('gattserverdisconnected', onDisconnected);
    let failure: unknown;
    let outcome: 'answered' | 'not answered' | 'closed by the page';
    try {
      const looked = gatt.getPrimaryServices().then(
        () => 'answered' as const,
        (e: unknown) => {
          failure = e;
          return 'answered' as const;
        },
      );
      outcome = await orCancelled<typeof outcome>(
        looked,
        after(wait, 'not answered' as const),
        closedByPage,
      );
    } catch (e) {
      if (isLatestTry()) closeLink(device, endingIfClosed());
      throw e;
    } finally {
      timers.forEach(clearTimeout);
      device.removeEventListener('gattserverdisconnected', onDisconnected);
    }
    if (!isLatestTry()) throw takenOver();
    if (outcome === 'closed by the page') {
      link.ending = endingIfClosed();
      throw new Error('The device was disconnected while it was connecting');
    }
    if (outcome === 'answered' && gatt.connected) break;
    droppedAsItOpened = false;
    if (outcome === 'not answered') {
      closeLink(device, 'let go');
    } else {
      // The last link has ended, or a new one is lost. The next one there at once can be
      // one that Windows opened by itself and holds.
      droppedAsItOpened = link.opened && Date.now() - now < DROPS_AS_IT_OPENS_MS;
      // One that was let go of can take a while to join, and is no new one.
      if (droppedAsItOpened || (link.opened && link.ending === 'closed')) {
        cutShort = false;
        lost++;
      }
      link.ending = 'closed';
      if (lost === LOST_LIMIT) {
        letGo(device);
        throw failure;
      }
    }
    if (Date.now() >= until) {
      if (outcome !== 'not answered') letGo(device);
      throw new Error(
        `The device's services were not found within ${LINK_END_LIMIT_MS / 1000} s: ` +
          'the computer still holds the last connection',
      );
    }
    await orCancelled(sleep(LINK_ENDED_PAUSE_MS));
  }
  linkGood(device);
}

/**
 * Connect to `device`, and say whether the link looks like one that Windows
 * opened by itself after the last one dropped. Such a link can be good, so it is
 * only a reason to look for its services for less time. Where the page is connected
 * already, by an earlier try, that one's connection is the one meant.
 *
 * @param isLatestTry what {@link Turn.begin} returned
 */
export async function connectGatt(
  device: BluetoothDevice,
  isLatestTry: () => boolean,
): Promise<{ server: BluetoothRemoteGATTServer; maybeHeld: boolean }> {
  const gatt = device.gatt!;
  const link = linkOf(device);
  const had = gatt.connected;
  const suspect = onWindows() && link.dropped;
  const asked = Date.now();
  const server = await openGatt(device, gatt, isLatestTry);
  if (!had) link.maybeHeld = suspect && Date.now() - asked < AT_ONCE_MS;
  return { server, maybeHeld: link.maybeHeld };
}

/**
 * Close a connection whose services were not found, whether it dropped or is
 * still up, and on Windows have it let go of. Not waited for by the try that
 * failed: the next one waits, with {@link comeTo} and {@link untilLinkEnds}. It
 * runs with no other try to come as well, because a device that is held cannot be
 * found again.
 *
 * Not for a link that the host itself closed.
 */
export function letGo(device: BluetoothDevice): void {
  const link = linkOf(device);
  const gatt = device.gatt;
  // The next connection is not cut short again, whatever comes of this.
  link.dropped = false;
  link.maybeHeld = false;
  if (!gatt) return;
  if (!onWindows()) {
    closeLink(device);
    return;
  }
  link.opened = false;
  link.lettingGo ??= (async () => {
    const { begun } = link;
    // One that connects late is closed too, unless a later try has come to use it.
    const closed = (async () => {
      for (let n = 0; n < LET_GO_TRIES && !gatt.connected && link.begun === begun; n++) {
        await gatt.connect();
        await sleep(HOLD_MS);
      }
      if (link.begun === begun) closeLink(device, 'let go');
    })().catch(() => {});
    await Promise.race([closed, sleep(LET_GO_CONNECT_MS)]);
    link.lettingGo = null;
  })();
}
