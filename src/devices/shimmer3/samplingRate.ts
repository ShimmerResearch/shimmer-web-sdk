/**
 * A Shimmer3 or Shimmer3R sampling rate and the divider the firmware stores
 * for it, as the Java driver works them out (DEV-1631).
 *
 * The firmware samples at `32768 / divider` Hz, the divider a 16-bit field
 * (InfoMem bytes 0-1, SET_SAMPLING_RATE_COMMAND's two bytes). The Java driver
 * corrects a rate asked for before it writes one
 * (`ShimmerDevice.correctSamplingRate`): clamped to 1-2048 Hz, the clock over
 * the next divider up if that is within 0.05 of exact, else over the one below,
 * rounded to two decimals. It then writes `Math.round(32768 / rate)`
 * (`convertSamplingRateFreqToBytes`). shimmer-host-core does the same
 * (`configure.rs`, `corrected_sampling_rate`) and is tested against 36 rates
 * the Java driver wrote.
 *
 * Until 0.5.32 the SDK had two other rules: the InfoMem writer rounded the
 * divider (100 Hz wrote 328, 99.90 Hz, where Java writes 327, 100.21 Hz), and
 * `setSamplingRate` and {@link samplingRateToDivisor} floored it (10 Hz gave
 * 3276 where Java gives 3277). All three now take Java's.
 *
 * One deliberate difference: a rate that is already the clock over a whole
 * divider keeps that divider. That is what a configuration read from a device
 * holds, so writing it back never moves it. Java's two-decimal rounding moves
 * some of those below about 18 Hz (13.1072 Hz, divider 2500, becomes 13.11 Hz
 * and is written as 2499), and a divider below 16 (above 2048 Hz) it would
 * clamp.
 */

/** The clock the divider counts: 32768 Hz. */
export const SHIMMER_SAMPLING_CLOCK_HZ = 32768;

/** The fastest rate the Java driver sets on a Shimmer3 or Shimmer3R (`calcMaxSamplingRate`). */
export const SHIMMER_MAX_SAMPLING_RATE_HZ = 2048;

/** Java's `Math.round`: halves up, and a value that is not a number to 0. */
function javaRound(x: number): number {
  return Number.isNaN(x) ? 0 : Math.floor(x + 0.5);
}

/**
 * The rate the Java driver sets when asked for `rateHz`
 * (`ShimmerDevice.correctSamplingRate`): clamped to 1-2048 Hz, the clock over
 * the next divider up if that is within 0.05 of exact, else over the one below,
 * rounded to two decimals. 100 Hz gives 100.21 Hz. A rate that is not a number
 * passes both clamps and rounds to 0, as in Java.
 */
export function correctShimmerSamplingRate(rateHz: number): number {
  let rate = rateHz;
  if (rate < 1) rate = 1;
  else if (rate > SHIMMER_MAX_SAMPLING_RATE_HZ) rate = SHIMMER_MAX_SAMPLING_RATE_HZ;
  const ticks = SHIMMER_SAMPLING_CLOCK_HZ / rate;
  const divider = Math.ceil(ticks) - ticks < 0.05 ? Math.ceil(ticks) : Math.floor(ticks);
  return javaRound((SHIMMER_SAMPLING_CLOCK_HZ / divider) * 100) / 100;
}

/**
 * The divider a rate is a whole divider of the clock for, or null: what a rate
 * read from a device always is.
 */
function exactDivider(rateHz: number): number | null {
  const ticks = SHIMMER_SAMPLING_CLOCK_HZ / rateHz;
  const whole = Math.round(ticks);
  return whole >= 1 && whole <= 0xffff && Math.abs(ticks - whole) <= 1e-9 * whole ? whole : null;
}

/**
 * The 16-bit divider written for a sampling rate: the rate's own divider if it
 * is already the clock over a whole one, else what the Java driver writes for
 * it, `Math.round(32768 / correctShimmerSamplingRate(rateHz))`. 100 Hz gives
 * 327, 10 Hz 3277, 1000 Hz 32 (1024 Hz), and anything above 2048 Hz 16. Run the
 * result through {@link divisorToSamplingRate} to tell a user the rate the
 * device will actually sample at.
 *
 * @throws for a rate that is not a positive number
 */
export function samplingRateToDivisor(rateHz: number): number {
  if (!Number.isFinite(rateHz) || rateHz <= 0) {
    throw new Error('Sampling rate must be a positive number (Hz)');
  }
  const exact = exactDivider(rateHz);
  if (exact !== null) return exact;
  const divider = javaRound(SHIMMER_SAMPLING_CLOCK_HZ / correctShimmerSamplingRate(rateHz));
  return Math.max(1, Math.min(0xffff, divider));
}

/** The rate a given divisor actually produces: `32768 / divisor`. */
export function divisorToSamplingRate(divisor: number): number {
  if (!Number.isFinite(divisor) || divisor <= 0) {
    throw new Error('Sampling-rate divisor must be a positive number');
  }
  return SHIMMER_SAMPLING_CLOCK_HZ / divisor;
}
