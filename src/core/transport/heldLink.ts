/**
 * Getting Windows to let go of a BLE connection that dropped as it opened
 * (DEV-1844).
 *
 * A device can miss the start of a connection, which then drops within about
 * 100 ms (HCI reason 0x3E). In Chrome on Windows, Windows opens the link again
 * by itself a few milliseconds later, and holds it for up to half a minute.
 * The page has been told that the device is disconnected, so from then on:
 *
 * - `gatt.connect()` resolves at once, on the link Windows holds;
 * - `getPrimaryService()` never settles;
 * - `gatt.disconnect()` does nothing, because the page is not "connected".
 *
 * So every later try hangs. The cure is to connect, which makes the page
 * "connected", then disconnect, and give Windows time to let go.
 *
 * Kept by device rather than by transport, because a client makes a new
 * transport for each try, and the DFU helpers have none.
 *
 * Measured for shimmer-host-core, which has the same cure (DEV-1842), on Chrome
 * 159 with an SR61-6: 1 connection in 8 dropped this way, and with the cure the
 * next try connected each time.
 *
 * HARDWARE-VERIFY: through this SDK it is tested against a fake of that
 * behaviour only. Not seen, and not looked for, on another platform.
 *
 * Package-internal: not exported from the package.
 */

/** How long Windows is given to let the link go once Chrome has: it took 3.1 to
 * 3.5 s, the 11 times it was timed. */
const LET_GO_MS = 5000;

/** How long the connection made to let go may take. Where Windows holds the
 * link it is there at once. */
const LET_GO_CONNECT_MS = 2000;

interface DeviceLink {
  /** Counts the tries that have begun to use the device. */
  tries: number;
  lettingGo: Promise<void> | null;
}

const links = new WeakMap<BluetoothDevice, DeviceLink>();

function linkOf(device: BluetoothDevice): DeviceLink {
  let link = links.get(device);
  if (!link) links.set(device, (link = { tries: 0, lettingGo: null }));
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
  if (!gatt) return;
  if (!onWindows()) {
    if (gatt.connected) gatt.disconnect();
    return;
  }
  link.lettingGo ??= (async () => {
    const { tries } = link;
    // One that connects late is closed too, unless a later try has come to use it.
    const closed = (async () => {
      if (!gatt.connected) await gatt.connect();
      if (link.tries === tries) gatt.disconnect();
    })().catch(() => {});
    await Promise.race([closed, sleep(LET_GO_CONNECT_MS)]);
    await sleep(LET_GO_MS);
    link.lettingGo = null;
  })();
}
