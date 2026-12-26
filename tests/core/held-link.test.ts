import { describe, expect, it } from 'vitest';
import { comeTo, linkClosing } from '../../src/core/transport/heldLink.js';

/* DEV-1878: whose a device's link is, where several tries come to use it. */

const newDevice = () => ({ gatt: {} }) as unknown as BluetoothDevice;
function closing() {
  let end!: () => void;
  return { closed: new Promise<void>((resolve) => (end = resolve)), end };
}
/** Whether `work` has settled, some promise steps on. */
async function settled(work: Promise<unknown>) {
  let is = false;
  void work.then(() => (is = true));
  for (let k = 0; k < 20; k++) await null;
  return is;
}

describe('comeTo()', () => {
  it('waits for every closing, also one that begins as it waits', async () => {
    const device = newDevice();
    const [one, two, three] = [closing(), closing(), closing()];
    linkClosing(device, one.closed);
    linkClosing(device, two.closed);
    const { whenFree } = comeTo(device);
    two.end();
    expect(await settled(whenFree)).toBe(false);
    linkClosing(device, three.closed);
    one.end();
    expect(await settled(whenFree)).toBe(false);
    three.end();
    expect(await settled(whenFree)).toBe(true);
    expect(await settled(comeTo(device).whenFree)).toBe(true);
  });

  it('has the last to come be the latest, whichever begins last', () => {
    const device = newDevice();
    const [first, second] = [comeTo(device), comeTo(device)];
    expect([first.overtaken(), second.overtaken()]).toEqual([true, false]);
    const isSecondLatest = second.begin();
    const isFirstLatest = first.begin();
    expect([isFirstLatest(), isSecondLatest()]).toEqual([false, true]);
    expect([first.overtaken(), second.overtaken()]).toEqual([true, false]);
  });

  it("does not count one that was given up on, though the link is not the earlier one's again", () => {
    const device = newDevice();
    const first = comeTo(device);
    const isFirstLatest = first.begin();
    const second = comeTo(device);
    expect(first.overtaken()).toBe(true);
    second.leave();
    expect([first.overtaken(), isFirstLatest()]).toEqual([false, true]);
    const third = comeTo(device);
    third.begin();
    expect([first.overtaken(), isFirstLatest()]).toEqual([true, false]);
    third.leave();
    expect([first.overtaken(), isFirstLatest()]).toEqual([false, false]);
  });
});
