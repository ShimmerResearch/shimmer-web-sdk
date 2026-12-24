/**
 * Getting Windows to let go of a BLE connection that dropped as it opened
 * (DEV-1844), or once it was up (DEV-1848).
 *
 * A device can miss the start of a connection, which then drops within about
 * 100 ms (HCI reason 0x3E). In Chrome on Windows, Windows opens the link again
 * by itself a few milliseconds later, and holds it for about half a minute, or
 * longer while the page waits on it.
 * The page has been told that the device is disconnected, so from then on:
 *
 * - `gatt.connect()` resolves at once, on the link Windows holds;
 * - `getPrimaryService()` never settles;
 * - `gatt.disconnect()` does nothing, because the page is not "connected".
 *
 * So every later try hangs. The cure is to connect, which makes the page
 * "connected", hold that for a moment, then disconnect, and give Windows time
 * to let go.
 *
 * A link that had been up can be held in the same way when it drops, but mostly
 * is not, and letting go costs over 5 s. So the next connection says which it
 * is: one that is there at once is Windows' own, and its services are given a
 * short time to be found before it is let go of. See {@link connectGatt}.
 *
 * Kept by device rather than by transport, because a client makes a new
 * transport for each try, and the DFU helpers have none.
 *
 * Measured on 2026-12-22 in Chrome 159 on Windows 11, with an SR61-6 asked over
 * USB to end the link as Chrome connected, and the radio traced. Windows let go
 * in 10 of 10, and the next try connected in 5 of 5. Without the cure it was
 * still pending after 45 s.
 *
 * Its live link was then dropped 80 times. Windows held it 11 times, and it was
 * let go of each time: back in 11.5 to 12.5 s, or 17.4 s once where the next
 * connection dropped as it opened. The others took 3.4 to 4.4 s, or 9.5 s where
 * that happened. No good link was cut short.
 *
 * Checked again on 2026-12-23 with a Shimmer3R, with drops while streaming, and
 * through the DFU helpers, both to the application and to the bootloader. Every
 * device was back within 17 s.
 *
 * Not so with a device paired with a passkey (DEV-1878). Windows ended an
 * unpaired SR61-6's link 3.1 s after Chrome let go. It kept a paired SR68-10's
 * for 3 s, about 11 s or over 40 s, so {@link LET_GO_MS} was often too short. The
 * next connection then joined the same link, and could wait 45 s on it.
 *
 * HARDWARE-VERIFY: not exercised with a device carried out of range. Not seen,
 * and not looked for, on another platform.
 *
 * Package-internal: not exported from the package.
 */

/** How long Windows is given to let the link go once Chrome has. With a device
 * that isn't paired it took 3.0 to 3.5 s, each time it was timed. With a paired
 * one it can take far longer (DEV-1878). */
const LET_GO_MS = 5000;

/** How long the connection made to let go may take, its hold included. Where
 * Windows holds the link it is there at once. */
const LET_GO_CONNECT_MS = 2000;

/** How long that connection is held. Disconnected within 6 ms of the link
 * coming up, Windows kept the link in 2 of 4 tries; after this long, in none
 * of 14. */
const HOLD_MS = 500;

/** How many connections are made to let go: such a one can drop too. */
const LET_GO_TRIES = 3;

/** A connection made in less than this was up already. After a drop, a held one
 * took 0 to 2 ms, 14 times, and one that Chrome had to open took 77 ms or more,
 * 123 times. Within about 0.2 s of the drop, a held one can still be coming up,
 * and is not told apart: `startAutoReconnect` waits longer than that. */
const AT_ONCE_MS = 30;

interface DeviceLink {
  /** Counts the tries that have begun to use the device. */
  tries: number;
  lettingGo: Promise<void> | null;
  /** A link that was up dropped, and none has been made good since. */
  dropped: boolean;
}

const links = new WeakMap<BluetoothDevice, DeviceLink>();

function linkOf(device: BluetoothDevice): DeviceLink {
  let link = links.get(device);
  if (!link) links.set(device, (link = { tries: 0, lettingGo: null, dropped: false }));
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

/** Resolves once nothing is being let go of on `device`: at once if nothing is. */
export function whenLetGo(device: BluetoothDevice): Promise<void> {
  return links.get(device)?.lettingGo ?? Promise.resolve();
}

/**
 * Say that a try is about to connect to `device`, once {@link whenLetGo} has
 * resolved. The function returned says whether it is still the latest, so that
 * one given up on does not close the link of the one after it.
 */
export function beginTry(device: BluetoothDevice): () => boolean {
  const link = linkOf(device);
  const n = ++link.tries;
  return () => link.tries === n;
}

/** Say that a link to `device` which was up has dropped, the host not having closed it. */
export function linkDropped(device: BluetoothDevice): void {
  linkOf(device).dropped = true;
}

/** Say that the services of a new connection to `device` were found. */
export function linkGood(device: BluetoothDevice): void {
  linkOf(device).dropped = false;
}

/**
 * Connect to `device`, and say whether the link looks like one that Windows
 * opened by itself after the last one dropped. Such a link can be good, so it is
 * only a reason to look for its services for less time.
 */
export async function connectGatt(
  device: BluetoothDevice,
): Promise<{ server: BluetoothRemoteGATTServer; maybeHeld: boolean }> {
  const gatt = device.gatt!;
  // Where the page is connected already, connect() is at once on any link.
  const suspect = onWindows() && linkOf(device).dropped && !gatt.connected;
  const asked = Date.now();
  const server = await gatt.connect();
  return { server, maybeHeld: suspect && Date.now() - asked < AT_ONCE_MS };
}

/**
 * Close a connection whose services were not found, whether it dropped or is
 * still up, and on Windows have it let go of. Not waited for by the try that
 * failed: the next one waits, with {@link whenLetGo}. It runs with no other try
 * to come as well, because a device that is held cannot be found again.
 *
 * Not for a link that the host itself closed.
 */
export function letGo(device: BluetoothDevice): void {
  const link = linkOf(device);
  const gatt = device.gatt;
  // The next connection is not cut short again, whatever comes of this.
  link.dropped = false;
  if (!gatt) return;
  if (!onWindows()) {
    if (gatt.connected) gatt.disconnect();
    return;
  }
  link.lettingGo ??= (async () => {
    const { tries } = link;
    // One that connects late is closed too, unless a later try has come to use it.
    const closed = (async () => {
      for (let n = 0; n < LET_GO_TRIES && !gatt.connected && link.tries === tries; n++) {
        await gatt.connect();
        await sleep(HOLD_MS);
      }
      if (gatt.connected && link.tries === tries) gatt.disconnect();
    })().catch(() => {});
    await Promise.race([closed, sleep(LET_GO_CONNECT_MS)]);
    await sleep(LET_GO_MS);
    link.lettingGo = null;
  })();
}
