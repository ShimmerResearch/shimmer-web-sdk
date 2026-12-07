import { describe, expect, it } from 'vitest';
import {
  EXG_VREF_VOLTS,
  calibrateExgSample,
  exgChannelMillivoltFactor,
  summariseExgBanks,
  summariseExgCalibration,
} from '../../src/devices/exg/calibration.js';
import { setExgFieldPreserving } from '../../src/devices/exg/registers.js';

/** A zeroed bank, i.e. gain setting 0 (= gain 6) and CONFIG2 bit 4 clear (2.42 V). */
const bank = (): Uint8Array => new Uint8Array(10);

const withGain = (channel: 1 | 2, setting: number): Uint8Array => {
  const b = bank();
  setExgFieldPreserving(b, channel === 1 ? 'ch1Gain' : 'ch2Gain', setting);
  return b;
};

/**
 * A bank holding CONFIG2 bit 4 (VREF_4V), as a unit or SD file written before
 * the firmware cleared it may. Set on the raw byte: the codec never writes it.
 */
const with4V = (): Uint8Array => {
  const b = bank();
  b[1] |= 0x10;
  return b;
};

describe('ExG millivolt conversion', () => {
  // DEV-1692. The 4.033 V reference needs a 5 V analog supply (TI SBAS502C,
  // section 8.3.6) that no Shimmer ExG board has.
  it('states the one reference voltage a Shimmer board uses', () => {
    expect(EXG_VREF_VOLTS).toBe(2.42);
  });

  it('converts 24-bit samples at the default gain and reference', () => {
    // Full scale is V_REF / gain: 2.42 V / 6 = 403.33 mV.
    expect(calibrateExgSample(8388607, bank(), 1, '24bit')).toBeCloseTo(403.3333333, 6);
    expect(calibrateExgSample(1e6, bank(), 1, '24bit')).toBeCloseTo(48.0810859, 6);
    expect(calibrateExgSample(-1e6, bank(), 1, '24bit')).toBeCloseTo(-48.0810859, 6);
    expect(calibrateExgSample(0, bank(), 1, '24bit')).toBe(0);
  });

  it('halves the 16-bit full scale, because the word is bits 22:7', () => {
    // 201.67 mV, not 403.33: the firmware drops the top bit as well as the
    // bottom seven (exg.h:134). A port that used 2^15-1 alone would double it.
    expect(calibrateExgSample(32767, bank(), 1, '16bit')).toBeCloseTo(201.6666667, 6);
    expect(calibrateExgSample(1000, bank(), 1, '16bit')).toBeCloseTo(6.1545661, 6);
  });

  it('agrees between the two widths for the same physical input', () => {
    // A 16-bit sample is the 24-bit conversion over 128, so the same input has
    // to read the same millivolts either way — to within the 0.003% the two
    // full-scale denominators differ by (2^23-1 vs 128·(2^15-1)).
    const s24 = 1_048_576;
    const mv24 = calibrateExgSample(s24, bank(), 1, '24bit');
    const mv16 = calibrateExgSample(s24 / 128, bank(), 1, '16bit');
    expect(mv16 / mv24).toBeCloseTo(1, 4);
  });

  it('reads the gain per channel out of the bank', () => {
    // Setting 6 is gain 12 (GAIN_VALUES = [6,1,2,3,4,8,12]).
    const b = withGain(1, 6);
    expect(calibrateExgSample(8388607, b, 1, '24bit')).toBeCloseTo(2420 / 12, 6);
    // Channel 2 is untouched in that bank, so it keeps gain 6.
    expect(calibrateExgSample(8388607, b, 2, '24bit')).toBeCloseTo(2420 / 6, 6);
  });

  it('calibrates a bank holding the 4.033 V bit at 2.42 V (DEV-1692)', () => {
    // Until 0.5.45 these read 80.1285203 and 40.0642602, at 4.033 V.
    expect(calibrateExgSample(1e6, with4V(), 1, '24bit')).toBeCloseTo(48.0810859, 6);
    expect(calibrateExgSample(1e6, with4V(), 2, '24bit')).toBeCloseTo(48.0810859, 6);
    expect(calibrateExgSample(32767, with4V(), 1, '16bit')).toBeCloseTo(201.6666667, 6);
    const b = with4V();
    setExgFieldPreserving(b, 'ch1Gain', 6); // setting 6 = gain 12
    expect(calibrateExgSample(1e6, b, 1, '24bit')).toBeCloseTo(24.040543, 6);
    for (const resolution of ['24bit', '16bit'] as const) {
      expect(exgChannelMillivoltFactor(with4V(), 1, resolution)).toBe(
        exgChannelMillivoltFactor(bank(), 1, resolution),
      );
    }
  });

  it('assumes the chip defaults when the bank has not been read', () => {
    expect(exgChannelMillivoltFactor(null, 1, '24bit')).toBe(
      exgChannelMillivoltFactor(bank(), 1, '24bit'),
    );
    expect(exgChannelMillivoltFactor(null, 2, '16bit')).toBe(
      exgChannelMillivoltFactor(bank(), 2, '16bit'),
    );
  });

  // DEV-1635. Setting 7 is a gain the chip does not define. The Java driver
  // reads it as -1 (SensorEXG.convertEXGGainSettingToValue) and divides by it
  // in buildMsg (ShimmerObject.java:1766-2012): gain 1, inverted. shimmer-host-
  // core does the same (ExgChip::gain, exg_millivolts_per_count). Until 0.5.33
  // this test held the SDK's own fallback to gain 6 instead.
  it('reads the undefined setting 7 as gain -1, as the Java driver does', () => {
    const b = withGain(1, 7);
    const java24 = (raw: number, gain: number): number =>
      raw * ((2.42 * 1000) / gain / (Math.pow(2, 23) - 1));
    const java16 = (raw: number, gain: number): number =>
      raw * ((2.42 * 1000) / (gain * 2) / (Math.pow(2, 15) - 1));
    expect(calibrateExgSample(8388607, b, 1, '24bit')).toBeCloseTo(-2420, 9);
    for (const raw of [8388607, -8388608, 12345, -1, 0]) {
      expect(calibrateExgSample(raw, b, 1, '24bit')).toBeCloseTo(java24(raw, -1), 9);
    }
    for (const raw of [32767, -32768, 1234, -1]) {
      expect(calibrateExgSample(raw, b, 1, '16bit')).toBeCloseTo(java16(raw, -1), 9);
    }
    // The other channel keeps its own gain
    expect(calibrateExgSample(8388607, b, 2, '24bit')).toBeCloseTo(2420 / 6, 9);
    expect(summariseExgCalibration(b)).toEqual({ vrefVolts: 2.42, gainCh1: -1, gainCh2: 6 });
  });

  it('assumes the chip default, gain 6, only when the bank has not been read', () => {
    expect(exgChannelMillivoltFactor(null, 1, '24bit')).toBeCloseTo(2420 / 6 / (2 ** 23 - 1), 15);
  });
});

describe('summariseExgCalibration', () => {
  it('reports the reference and both gains', () => {
    expect(summariseExgCalibration(bank())).toEqual({
      vrefVolts: 2.42,
      gainCh1: 6,
      gainCh2: 6,
    });
    const b = withGain(2, 5); // setting 5 = gain 8
    expect(summariseExgCalibration(b)).toEqual({
      vrefVolts: 2.42,
      gainCh1: 6,
      gainCh2: 8,
    });
    // A bank holding the 4.033 V bit reports 2.42 V, the reference it is calibrated at (DEV-1692).
    expect(summariseExgCalibration(with4V()).vrefVolts).toBe(2.42);
  });

  it('summarises both chips, and defaults for an unread pair', () => {
    const banks = { exg1: withGain(1, 6), exg2: with4V() };
    expect(summariseExgBanks(banks)).toEqual({
      chip1: { vrefVolts: 2.42, gainCh1: 12, gainCh2: 6 },
      chip2: { vrefVolts: 2.42, gainCh1: 6, gainCh2: 6 },
    });
    expect(summariseExgBanks(null)).toEqual({
      chip1: { vrefVolts: 2.42, gainCh1: 6, gainCh2: 6 },
      chip2: { vrefVolts: 2.42, gainCh1: 6, gainCh2: 6 },
    });
  });
});
