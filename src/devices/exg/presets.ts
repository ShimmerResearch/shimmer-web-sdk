/**
 * ADS1292R (EXG) preset detection and resolution derivation.
 *
 * Pure port of the Java oracle:
 *   - preset register arrays : what the driver writes when an ExG sensor is
 *     enabled on a Shimmer3 or Shimmer3R — ShimmerObject's own preset setters
 *     (setDefaultECGConfiguration and the rest), NOT the commented-out byte
 *     arrays above SensorEXG's setters. See {@link EXG_PRESET_ARRAYS}.
 *   - preset detection       : SensorEXG.isEXGUsingDefault*
 *     (SensorEXG.java:2680-2763), invoked in the order
 *     Respiration → ECG → EMG → TestSignal → ThreeUnipolar → Custom
 *     (ShimmerObject.internalCheckExgModeAndUpdateSensorMap, :8398-8460)
 *   - resolution ↔ bitmap    : ShimmerObject.checkExgResolutionFromEnabledSensorsVar
 *     (ShimmerObject.java:7255-7279), using the ConfigByteLayoutShimmer3
 *     sensor-bitmap masks (ConfigByteLayoutShimmer3.java:300-303).
 */

import { EXG_BANK_LENGTH, type ExgReferenceMode } from './registers.js';

/** A recognised EXG preset, or 'custom' / 'off'. */
export type ExgPreset =
  'ecg' | 'emg' | 'test-signal' | 'respiration' | 'three-unipolar' | 'custom' | 'off';

/** EXG resolution derived from the sensor bitmap. */
export type ExgResolution = '16bit' | '24bit';

/**
 * Canonical per-chip register arrays for each preset: the bytes the Java driver
 * writes when the preset's sensor is enabled, as decimal values. The register
 * bytes are identical for the 16-bit and 24-bit variants of a preset — only the
 * sensor bitmap differs (see {@link exgResolutionFromSensors}).
 *
 * WHERE THEY COME FROM. Enabling a sensor runs
 * `ShimmerDevice.setSensorEnabledStateCommon` → `setDefaultConfigForSensor`,
 * which `ShimmerObject` overrides (ShimmerObject.java:6250, Shimmer-Java-Android-API
 * master a29481fe) and never hands an ExG sensor on to `SensorEXG`. ShimmerObject
 * has its own copy of each preset setter, and each one sets all four channel gains
 * at once with `setExGGainSetting(int)` (:7946):
 *   - ECG, respiration, custom, three unipolar inputs: GAIN_4 (:7415, :7516, :7570, :7589)
 *   - EMG: GAIN_12 (:7449) — chip 2's powered-down channels included
 *   - test signal: GAIN_1 (:7483)
 * ShimmerObject's custom setter also leaves the CH1 input selection commented out
 * (:7572), so CH1 stays at normal input and only CH2 is RLDIN-to-negative.
 *
 * The `//`-commented byte arrays above SensorEXG's setters (SensorEXG.java:1782,
 * 1813, 1845, 1872, 1921) are NOT what the driver writes: they carry gain 6 for
 * the test signal and custom presets, gain 6 on EMG's chip 2, and an
 * RLDIN-to-negative CH2 on respiration's chip 2. This SDK copied them until
 * DEV-1607.
 *
 * Each array is the driver's output for a board whose chip clocks are separate
 * (a Shimmer3 on an SR47-3 ExG board) at a sampling rate in the 500 SPS bucket,
 * such as 256 Hz: byte0's data-rate bits are 2 and chip 1's oscillator-clock bit
 * is clear. `applyExgPreset` (apply.ts) rewrites both from the real sampling rate and
 * board, as the driver's `setDefaultExgCommon` does (:7602). The driver's output
 * at every sampling rate, on six boards, is pinned in
 * tests/fixtures/java_exg_presets.txt.
 */
export const EXG_PRESET_ARRAYS = Object.freeze({
  /** ShimmerObject.setDefaultECGConfiguration (:7401): gain 4, chip 2 CH2 RLDIN-to-negative. */
  ecg: {
    exg1: Object.freeze([2, 160, 16, 64, 64, 45, 0, 0, 2, 3]),
    exg2: Object.freeze([2, 160, 16, 64, 71, 0, 0, 0, 2, 1]),
  },
  /** ShimmerObject.setDefaultEMGConfiguration (:7435): gain 12, chip 2 powered down and shorted. */
  emg: {
    exg1: Object.freeze([2, 160, 16, 105, 96, 32, 0, 0, 2, 3]),
    exg2: Object.freeze([2, 160, 16, 225, 225, 0, 0, 0, 2, 1]),
  },
  /** ShimmerObject.setEXGTestSignal (:7471): gain 1, 1 Hz square-wave test signal on all four channels. */
  'test-signal': {
    exg1: Object.freeze([2, 163, 16, 21, 21, 0, 0, 0, 2, 1]),
    exg2: Object.freeze([2, 163, 16, 21, 21, 0, 0, 0, 2, 1]),
  },
  /** ShimmerObject.setDefaultRespirationConfiguration (:7502): gain 4, chip 2 modulation + demodulation on. */
  respiration: {
    exg1: Object.freeze([2, 160, 16, 64, 64, 32, 0, 0, 2, 3]),
    exg2: Object.freeze([2, 160, 16, 64, 64, 0, 0, 0, 234, 1]),
  },
  /** ShimmerObject.setEXGCustom (:7555): gain 4, CH2 RLDIN-to-negative on both chips, test signal on. */
  custom: {
    exg1: Object.freeze([2, 163, 16, 64, 71, 0, 0, 0, 2, 1]),
    exg2: Object.freeze([2, 163, 16, 64, 71, 0, 0, 0, 2, 1]),
  },
  /**
   * ShimmerObject.setExgThreeUnipolarInput (:7579), Consensys's "Three Unipolar Inputs": gain 4;
   * chip 1's two channels and chip 2's channel 2 RLDIN-to-negative, chip 2's channel 1 shorted;
   * chip 1's RLD buffer on, its reference at half the supply. Three channels, both chips enabled.
   */
  'three-unipolar': {
    exg1: Object.freeze([2, 160, 16, 71, 71, 32, 0, 0, 2, 3]),
    exg2: Object.freeze([2, 160, 16, 65, 71, 0, 0, 0, 2, 1]),
  },
} as const);

// Sensor-bitmap masks (ConfigByteLayoutShimmer3.java:300-303 == SensorBitmapShimmer3).
const MASK_EXG1_24BIT = 0x000010;
const MASK_EXG2_24BIT = 0x000008;
const MASK_EXG1_16BIT = 0x100000;
const MASK_EXG2_16BIT = 0x080000;

interface ResolutionFlags {
  exg1_16: boolean;
  exg2_16: boolean;
  exg1_24: boolean;
  exg2_24: boolean;
}

function resolutionFlags(enabledSensors: number): ResolutionFlags {
  const es = enabledSensors >>> 0;
  return {
    exg1_24: (es & MASK_EXG1_24BIT) !== 0,
    exg2_24: (es & MASK_EXG2_24BIT) !== 0,
    exg1_16: (es & MASK_EXG1_16BIT) !== 0,
    exg2_16: (es & MASK_EXG2_16BIT) !== 0,
  };
}

/**
 * Derive EXG resolution from the enabled-sensors bitmap. Resolution is not a
 * register field — it lives entirely in the sensor bitmap. Mirrors
 * ShimmerObject.checkExgResolutionFromEnabledSensorsVar (:7255-7279): the
 * 16-bit flags take precedence over the 24-bit flags.
 *
 * @returns '16bit' | '24bit', or null when no EXG chip is enabled.
 */
export function exgResolutionFromSensors(enabledSensors: number): ExgResolution | null {
  const f = resolutionFlags(enabledSensors);
  if (f.exg1_16 || f.exg2_16) return '16bit';
  if (f.exg1_24 || f.exg2_24) return '24bit';
  return null;
}

function allZero(bank: Uint8Array): boolean {
  for (const b of bank) if (b !== 0) return false;
  return true;
}

/**
 * Detect which preset a pair of register banks represents.
 *
 * Detection is TOLERANT, exactly as the Java oracle's isEXGUsingDefault*
 * checks (SensorEXG.java:2680-2763): it keys only off the CH1/CH2
 * input-selection nibbles (byte3/byte4 low nibble) plus the chip-2 respiration
 * modulation/demodulation bits, and — when {@link enabledSensors} is supplied
 * — the resolution flags. (Respiration is the exception: it keys off the
 * respiration bits and the resolution flags only, never the nibbles — see
 * below.) It does NOT compare the full byte arrays, so the
 * fields the firmware rewrites (the data-rate/oversampling bits in byte0, the
 * oscillator-clock bit in byte1, PGA gain, etc.) do not affect the result.
 * This is why the 16-bit-only hardcoded 3R preset arrays — which differ from
 * the Java reference arrays in byte1 (oscillator-clock bit) and the rate bits —
 * still detect correctly.
 *
 * The resolution gate mirrors Java: ECG/TestSignal/Respiration require both
 * chips at the same resolution; EMG requires chip 1 only. When
 * {@link enabledSensors} is omitted the resolution gate is relaxed (detection
 * proceeds purely on the input-selection/respiration fields), and empty banks
 * report 'off'.
 *
 * Evaluation order is Respiration → ECG → EMG → TestSignal → ThreeUnipolar →
 * Custom (ShimmerObject.internalCheckExgModeAndUpdateSensorMap, :8398-8460):
 * respiration shares the ECG input selections and is distinguished only by its
 * modulation/demodulation bits, so it must be tested first. Three unipolar
 * inputs ({@link isExgThreeUnipolar}) come after the test signal, as in the
 * driver; before 0.5.43 this function called them 'custom'.
 *
 * **Respiration is detected on those two bits alone**, without looking at the
 * input-selection nibbles — so a bank that enables the respiration circuitry
 * over some other input selection is reported as 'respiration' rather than
 * 'custom'. That is deliberate, and it is what the oracle does: the driver's
 * `isEXGUsingDefaultRespirationConfiguration` (SensorEXG.java:1871-1884) tests
 * both chips' resolution flags and the chip-2 modulation and demodulation bits,
 * and the line that would also have required the ECG input selections is
 * commented out in its source. Tightening it here would be worse than the
 * looseness: a sensor that Consensys calls a respiration configuration would
 * then be called 'custom' by this SDK, and the point of this codec is that the
 * two agree about the same device.
 *
 * @throws RangeError when either bank is not exactly 10 bytes.
 */
export function detectExgPreset(
  exg1: Uint8Array,
  exg2: Uint8Array,
  enabledSensors?: number,
): ExgPreset {
  if (exg1.length !== EXG_BANK_LENGTH || exg2.length !== EXG_BANK_LENGTH) {
    throw new RangeError(
      `EXG register banks must be exactly ${EXG_BANK_LENGTH} bytes each, got ${exg1.length}/${exg2.length}.`,
    );
  }

  const flags = enabledSensors != null ? resolutionFlags(enabledSensors) : null;
  const bothChips = flags
    ? (flags.exg1_16 && flags.exg2_16) || (flags.exg1_24 && flags.exg2_24)
    : true;
  const chip1Only = flags
    ? (flags.exg1_16 && !flags.exg2_16) || (flags.exg1_24 && !flags.exg2_24)
    : true;
  const anyExg = flags
    ? flags.exg1_16 || flags.exg2_16 || flags.exg1_24 || flags.exg2_24
    : !(allZero(exg1) && allZero(exg2));

  if (!anyExg) return 'off';

  const c1ch1 = exg1[3] & 0x0f;
  const c1ch2 = exg1[4] & 0x0f;
  const c2ch1 = exg2[3] & 0x0f;
  const c2ch2 = exg2[4] & 0x0f;
  // Chip-2 REG9: demod (bit7) and mod (bit6) circuitry on (SensorEXG.java:2733-2734).
  const respirationOn = ((exg2[8] >> 7) & 1) === 1 && ((exg2[8] >> 6) & 1) === 1;

  // NORMAL=0, SHORTED=1, TEST_SIGNAL=5, RLDIN_TO_NEG=7, ROUTE_CH3_TO_CH1=9
  // (ExGConfigBytesDetails.java:196-234).
  if (bothChips && respirationOn) return 'respiration';
  if (bothChips && c1ch1 === 0 && c1ch2 === 0 && c2ch1 === 0 && c2ch2 === 7) return 'ecg';
  if (chip1Only && c1ch1 === 9 && c1ch2 === 0 && c2ch1 === 1 && c2ch2 === 1) return 'emg';
  if (bothChips && c1ch1 === 5 && c1ch2 === 5 && c2ch1 === 5 && c2ch2 === 5) return 'test-signal';
  if (isExgThreeUnipolar(exg1, exg2, enabledSensors)) return 'three-unipolar';
  return 'custom';
}

/**
 * The mode that decides which reference electrodes the Java driver offers
 * (`ShimmerObject.checkWhichExgRefElectrodeValuesToUse`, `ShimmerObject.java:8502-8542`,
 * DEV-1635): respiration, ECG, EMG, test signal, three unipolar inputs, else
 * custom, in that order. It is {@link detectExgPreset}, which has made the
 * driver's three-unipolar check ({@link isExgThreeUnipolar}) itself since
 * 0.5.43, except that banks with nothing enabled are custom, as in
 * shimmer-host-core (`exg_mode`).
 *
 * @param enabledSensors as for {@link detectExgPreset}: without it the
 *   resolution gate is relaxed and the registers alone decide.
 */
export function detectExgReferenceMode(
  exg1: Uint8Array,
  exg2: Uint8Array,
  enabledSensors?: number,
): ExgReferenceMode {
  const preset = detectExgPreset(exg1, exg2, enabledSensors);
  return preset === 'off' ? 'custom' : preset;
}

/**
 * Whether the chips hold three unipolar inputs: the Java driver's
 * `isEXGUsingDefaultThreeUnipolarConfiguration` (`ShimmerObject.java:8329-8339`),
 * both chips enabled at one resolution, chip 1's two channels and chip 2's
 * channel 2 with RLDIN to the negative input, and chip 2's channel 1 shorted.
 * It reads those registers alone and checks no other mode first, so banks that
 * also have respiration on still count, as in shimmer-host-core
 * (`is_three_unipolar`).
 *
 * @param enabledSensors as for {@link detectExgPreset}: without it the
 *   resolution gate is relaxed and the registers alone decide.
 */
export function isExgThreeUnipolar(
  exg1: Uint8Array,
  exg2: Uint8Array,
  enabledSensors?: number,
): boolean {
  const flags = enabledSensors != null ? resolutionFlags(enabledSensors) : null;
  const bothChips = flags
    ? (flags.exg1_16 && flags.exg2_16) || (flags.exg1_24 && flags.exg2_24)
    : true;
  // RLDIN_TO_NEG=7, SHORTED=1 (ExGConfigBytesDetails.java:196-234).
  return (
    bothChips &&
    (exg1[3] & 0x0f) === 7 &&
    (exg1[4] & 0x0f) === 7 &&
    (exg2[3] & 0x0f) === 1 &&
    (exg2[4] & 0x0f) === 7
  );
}

/** Human-readable label for a detected preset (for read-only display). */
export function exgPresetLabel(preset: ExgPreset): string {
  switch (preset) {
    case 'ecg':
      return 'ECG';
    case 'emg':
      return 'EMG';
    case 'test-signal':
      return 'ExG Test Signal';
    case 'respiration':
      return 'Respiration';
    case 'three-unipolar':
      return 'Three Unipolar Inputs';
    case 'custom':
      return 'Custom';
    case 'off':
      return 'Off';
  }
}
