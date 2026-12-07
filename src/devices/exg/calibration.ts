/**
 * ExG (ADS1292R) counts → millivolts.
 *
 * The conversion needs two things out of the chip's own register bank — the
 * per-channel PGA gain and the reference voltage — so it lives beside the
 * register codec rather than with the kinematic calibration, which is
 * per-device rather than per-configuration.
 *
 * **The 16-bit mode is not a 16-bit conversion, and this is the part that gets
 * ported wrongly.** The firmware builds the 16-bit sample from bits **22:7** of
 * the chip's 24-bit conversion — its own header says so, "drops 7 least
 * significant bits and most significant bit"
 * (`Shimmer_Driver/EXG/exg.h:134`; the bit-shuffle is `exg.c:288-291` for chip 1
 * and `:261-266` for chip 2). The word is therefore the 24-bit value over 128
 * with bit 22 as its sign, and the full-scale denominator has to account for
 * it. Using `2^15 - 1` alone reports values **exactly twice too large**. The
 * Java driver's live path gets this right by doubling the gain instead
 * (`ShimmerObject.java:1856`), which is the same arithmetic; note that
 * `SensorEXG.computeCalConstantForChannel` (:3121-3132) does **not** double,
 * and disagrees with it.
 *
 * A consequence worth knowing: 16-bit mode halves the usable input range to
 * ±V_REF / (2·gain). Past that, bit 22 no longer agrees with bit 23, and the
 * two chips wrap differently — chip 1 takes bit 22 as the sign while chip 2
 * keeps bit 23 and drops bit 22 — so a saturated CH1 reads differently on the
 * two chips for the same input.
 */

import { GAIN_VALUES, readExgField } from './registers.js';
import type { ExgBanks } from './knobs.js';

/**
 * The ADS1292R's reference voltage on every Shimmer ExG board: 2.42 V.
 *
 * The chip has a second reference, 4.033 V, selected by `CONFIG2` bit 4
 * (`VREF_4V`; TI ADS1292R datasheet SBAS502C, section 8.6.1.3, Table 19), but
 * section 8.3.6 "Reference" allows it only with a 5 V analog supply: "When
 * using a 3-V analog supply, the internal reference must be set to 2.42 V". No
 * Shimmer ExG board has a 5 V analog supply, so the reference is 2.42 V
 * whatever the bit says, and every conversion here uses it (DEV-1692). A unit
 * or an SD file written before the firmware cleared the bit may still hold it;
 * the register codec reads such a bank as 2.42 V and clears the bit on every
 * write.
 *
 * The datasheet rounds this to 2.4 V and the chip header follows it
 * (`Shimmer_Driver/EXG/ads1292.h:219,235-238`); the Java driver has always used
 * the unrounded 2.42 V in its conversion constants
 * (`ShimmerObject.java:721-724`), so this is the Java figure — a recording
 * from this SDK and one from Consensys agree to the last decimal.
 *
 * Until 0.5.45 this was the pair `[2.42, 4.033]`, and a bank with bit 4 set
 * was calibrated at 4.033 V.
 */
export const EXG_VREF_VOLTS = 2.42;

/** Which resolution the enabled ExG sensor bits selected. */
export type ExgSampleResolution = '24bit' | '16bit';

/** The chip's own default gain, assumed when the host has not read the bank. */
const DEFAULT_GAIN = 6;

/**
 * The gain for setting 7, which the chip does not define: -1, as the Java
 * driver's `convertEXGGainSettingToValue` answers (`SensorEXG.java:2637-2656`).
 */
const UNDEFINED_SETTING_GAIN = -1;

/**
 * The gain the bank selects for one channel, as the Java driver reads it:
 * setting 7 is -1 (DEV-1635). The driver divides by that in its conversion
 * (`ShimmerObject.buildMsg`, `ShimmerObject.java:1766-2012`), so a channel set
 * to 7 calibrates at gain 1 with its sign inverted. shimmer-host-core does the
 * same (`ExgChip::gain`, `exg_millivolts_per_count`). Until 0.5.33 this SDK
 * used the chip's default, 6, there instead, so its millivolts were a sixth of
 * Consensys's and the other way up.
 */
function gainFor(bank: Uint8Array, channel: 1 | 2): number {
  const setting = readExgField(bank, channel === 1 ? 'ch1Gain' : 'ch2Gain');
  return GAIN_VALUES[setting] ?? UNDEFINED_SETTING_GAIN;
}

/**
 * The millivolts-per-count factor for one ExG channel.
 *
 * The reference is always {@link EXG_VREF_VOLTS}, 2.42 V, whatever the bank's
 * `CONFIG2` bit 4 holds (DEV-1692).
 *
 * @param bank       That chip's 10-byte register bank, or `null` when the host
 *   has not read it. With `null` the chip's own default gain, 6, is assumed —
 *   what the firmware writes and what the Java driver hard-codes; a caller
 *   that cares should read the bank (`Shimmer3RClient.readExgConfig()`) and say
 *   so to its user.
 * @param channel    1 or 2.
 * @param resolution Which sample width the sensor bitmap selected.
 */
export function exgChannelMillivoltFactor(
  bank: Uint8Array | null,
  channel: 1 | 2,
  resolution: ExgSampleResolution,
): number {
  const gain = bank ? gainFor(bank, channel) : DEFAULT_GAIN;
  const vref = EXG_VREF_VOLTS;
  return resolution === '24bit'
    ? (vref * 1000) / gain / (2 ** 23 - 1)
    : (vref * 1000) / (2 * gain * (2 ** 15 - 1));
}

/**
 * Convert one ExG sample to millivolts.
 *
 * `sample` must already be sign-extended — the stream decoder does that from
 * the channel's own width.
 */
export function calibrateExgSample(
  sample: number,
  bank: Uint8Array | null,
  channel: 1 | 2,
  resolution: ExgSampleResolution,
): number {
  return sample * exgChannelMillivoltFactor(bank, channel, resolution);
}

/**
 * What a host should show about the ExG conversion in force: the reference
 * voltage and both channels' gains, per chip.
 */
export interface ExgCalibrationSummary {
  /** The reference voltage: always {@link EXG_VREF_VOLTS}, 2.42 V (DEV-1692). */
  vrefVolts: number;
  /** The channel's gain; -1 for the undefined setting 7, as the Java driver reads it. */
  gainCh1: number;
  /** The channel's gain; -1 for the undefined setting 7, as the Java driver reads it. */
  gainCh2: number;
}

/** Summarise one chip's bank; the chip defaults when `bank` is `null`. */
export function summariseExgCalibration(bank: Uint8Array | null): ExgCalibrationSummary {
  return {
    vrefVolts: EXG_VREF_VOLTS,
    gainCh1: bank ? gainFor(bank, 1) : DEFAULT_GAIN,
    gainCh2: bank ? gainFor(bank, 2) : DEFAULT_GAIN,
  };
}

/** Summarise both chips. */
export function summariseExgBanks(banks: ExgBanks | null): {
  chip1: ExgCalibrationSummary;
  chip2: ExgCalibrationSummary;
} {
  return {
    chip1: summariseExgCalibration(banks?.exg1 ?? null),
    chip2: summariseExgCalibration(banks?.exg2 ?? null),
  };
}
