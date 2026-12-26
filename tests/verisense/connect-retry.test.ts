import { describe, it, expect, vi, type MockedFunction } from 'vitest';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';

// connectWithRetry() makes one try after another with _connectBle(); stub that (and
// the GATT cleanup helper, which touches Web Bluetooth objects) so the retry
// policy itself can be exercised without a browser BLE stack.
//
// Both mocks carry the real signatures rather than `ReturnType<typeof vi.fn>`,
// which is effectively `any`: a stub that drifted from what the class declares
// would then sail through the very typecheck gate this suite now runs under.
// Both are private, so their signatures cannot be indexed off the class and are
// restated here — keep them in step with VerisenseClient.ts if those change.
type Stubbed = Pick<VerisenseBleDevice, 'connectWithRetry' | 'disconnect'> & {
  _connectBle: MockedFunction<(opts: object, isLatest: () => boolean) => Promise<boolean>>;
  _cleanupFailedBleConnectAttempt: MockedFunction<(retrySettleMs: number) => Promise<void>>;
};

function makeClient(): Stubbed {
  const v = new VerisenseBleDevice({ debug: false }) as unknown as Stubbed;
  v._cleanupFailedBleConnectAttempt = vi.fn(async () => {});
  return v;
}

const GATT_DROP = 'GATT Server is disconnected. Cannot retrieve services.';

describe('VerisenseBleDevice.connectWithRetry cancel-on-disconnect', () => {
  it('retries a transient GATT drop during bootstrap (baseline behaviour)', async () => {
    const v = makeClient();
    let attempts = 0;
    v._connectBle = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error(GATT_DROP);
      return true;
    });
    const onRetry = vi.fn();

    await expect(v.connectWithRetry({ maxRetries: 2, retrySettleMs: 0, onRetry })).resolves.toBe(
      true,
    );

    expect(v._connectBle).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0][0].reason).toBe('gatt-disconnected');
  });

  it('does NOT retry when the user disconnects mid-attempt', async () => {
    const v = makeClient();
    v._connectBle = vi.fn(async () => {
      // User clicks Disconnect while the connect attempt is hanging; the
      // teardown then surfaces as the same GATT-drop error a transient link
      // loss would produce.
      await v.disconnect({ reason: 'ui' });
      throw new Error(GATT_DROP);
    });
    const onRetry = vi.fn();

    await expect(v.connectWithRetry({ maxRetries: 2, retrySettleMs: 0, onRetry })).rejects.toThrow(
      /connect cancelled/i,
    );

    expect(v._connectBle).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('a disconnect from a previous session does not cancel a fresh retry loop', async () => {
    const v = makeClient();
    await v.disconnect({ reason: 'ui' });

    let attempts = 0;
    v._connectBle = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error(GATT_DROP);
      return true;
    });

    await expect(v.connectWithRetry({ maxRetries: 2, retrySettleMs: 0 })).resolves.toBe(true);
    expect(v._connectBle).toHaveBeenCalledTimes(2);
  });
});
