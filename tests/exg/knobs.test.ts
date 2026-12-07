import { describe, it, expect } from 'vitest';
import {
  EXG_KNOBS,
  updateExgSetting,
  applyExgKnobEdits,
  exgKnobOptions,
  exgReferenceElectrodeOptions,
  detectExgReferenceMode,
  respirationPhaseOptions,
  isExgRespirationEnabled,
  readExgKnobs,
  decodeExgRegisters,
  applyExgMustBeBits,
  EXG_PRESET_ARRAYS,
  UnknownExgKnobError,
  ExgKnobValueError,
  ExgRespirationLockedError,
  type ExgBanks,
  type ExgKnobField,
} from '../../src/devices/exg/index.js';

const u8 = (a: readonly number[]): Uint8Array => new Uint8Array(a);

/** ECG preset banks (both chips, must-be already satisfied) — a realistic base. */
const ecgBanks = (): ExgBanks => ({
  exg1: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS.ecg.exg1])),
  exg2: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS.ecg.exg2])),
});

/** Respiration preset banks (chip-2 respiration on). */
const respBanks = (): ExgBanks => ({
  exg1: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS.respiration.exg1])),
  exg2: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS.respiration.exg2])),
});

/** A preset's banks, must-be bits applied. */
const presetBanks = (name: keyof typeof EXG_PRESET_ARRAYS): ExgBanks => ({
  exg1: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS[name].exg1])),
  exg2: applyExgMustBeBits(u8([...EXG_PRESET_ARRAYS[name].exg2])),
});

/** Three unipolar inputs: RLDIN to the negative input, chip 2's channel 1 shorted. */
const threeUnipolarBanks = (): ExgBanks => {
  const b = presetBanks('custom');
  b.exg1[3] = (b.exg1[3] & 0xf0) | 7;
  b.exg1[4] = (b.exg1[4] & 0xf0) | 7;
  b.exg2[3] = (b.exg2[3] & 0xf0) | 1;
  b.exg2[4] = (b.exg2[4] & 0xf0) | 7;
  return b;
};

/** All must-be bits present in a bank (so a knob edit never drops them). */
function expectMustBe(bank: Uint8Array) {
  expect(bank[1] & 0x80).toBe(0x80); // CONFIG2 bit7
  expect(bank[1] & 0x04).toBe(0); // CONFIG2 bit2 clear
  expect(bank[2] & 0x10).toBe(0x10); // LOFF bit4
  expect(bank[8] & 0x02).toBe(0x02); // RESP1 bit1
  expect(bank[9] & 0x01).toBe(0x01); // RESP2 bit0
}

const ALL_FIELDS = Object.keys(EXG_KNOBS) as ExgKnobField[];

describe('EXG knob table', () => {
  it('every knob exposes a label, at least one option, and a bank set', () => {
    for (const field of ALL_FIELDS) {
      const spec = EXG_KNOBS[field];
      expect(spec.label.length).toBeGreaterThan(0);
      expect(spec.banks.length).toBeGreaterThan(0);
      const opts = exgKnobOptions(field, respBanks());
      expect(opts.length).toBeGreaterThan(0);
    }
  });
});

describe('updateExgSetting — every knob round-trips and preserves other bits', () => {
  // Walk ALL knobs programmatically: for each legal value, set it and confirm
  // decode reflects it, must-be bits survive, and untouched banks are untouched.
  for (const field of ALL_FIELDS) {
    it(`${field}: each option applies and reads back`, () => {
      // Respiration freq/phase need respiration ON — use the respiration preset.
      const base = EXG_KNOBS[field].requiresRespiration ? respBanks() : ecgBanks();
      const options = exgKnobOptions(field, base);
      for (const opt of options) {
        const next = updateExgSetting(base, field, opt.value);
        // Input not mutated.
        expect(next.exg1).not.toBe(base.exg1);
        // Must-be bits intact on both banks.
        expectMustBe(next.exg1);
        expectMustBe(next.exg2);
        // The knob's read-back reflects the value (respirationFrequency also
        // remaps phase, so read via readExgKnobs which handles the coupling).
        const knobs = readExgKnobs(next);
        if (field === 'respirationFrequency') {
          expect(knobs.respirationFrequency).toBe(opt.value);
        } else if (field === 'leadOffDetection') {
          expect(knobs.leadOffDetection).toBe(opt.value);
        } else {
          expect(knobs[field]).toBe(opt.value);
        }
      }
    });
  }

  it('a chip-1-only knob (exg1Ch1Gain) never touches the chip-2 bank', () => {
    const base = ecgBanks();
    const next = updateExgSetting(base, 'exg1Ch1Gain', 5); // gain "8"
    expect(Array.from(next.exg2)).toEqual(Array.from(base.exg2));
    expect(decodeExgRegisters(next.exg1).ch1.gain.value).toBe(5);
    // chip-1 CH2 gain unchanged.
    expect(decodeExgRegisters(next.exg1).ch2.gain.value).toBe(
      decodeExgRegisters(base.exg1).ch2.gain.value,
    );
  });

  it('a chip-2-only knob (respirationPhase) never touches the chip-1 bank', () => {
    const base = respBanks();
    const next = updateExgSetting(base, 'respirationPhase', 3);
    expect(Array.from(next.exg1)).toEqual(Array.from(base.exg1));
    expect(decodeExgRegisters(next.exg2).respiration.phase.value).toBe(3);
  });

  it('data-rate writes BOTH chips', () => {
    const base = ecgBanks();
    const next = updateExgSetting(base, 'dataRate', 4); // 2 kHz
    expect(decodeExgRegisters(next.exg1).dataRate.value).toBe(4);
    expect(decodeExgRegisters(next.exg2).dataRate.value).toBe(4);
  });

  it('reference-electrode maps the value onto the CHIP1 REG6 nibble', () => {
    const base = ecgBanks();
    // Inverse Wilson CT = 13 (0b1101): CH2 neg + CH1 neg + CH1 pos, CH2 pos off.
    const next = updateExgSetting(base, 'referenceElectrode', 13);
    expect(next.exg1[5] & 0x0f).toBe(13);
    expect(Array.from(next.exg2)).toEqual(Array.from(base.exg2));
  });
});

describe('phase-by-frequency lists (SensorEXG.java:143-146)', () => {
  it('32 kHz → 16 options (values 0-15)', () => {
    const opts = respirationPhaseOptions(0);
    expect(opts.map((o) => o.value)).toEqual([...Array(16).keys()]);
    expect(opts[0].label).toBe('0°');
    expect(opts[10].label).toBe('112.5°');
    expect(opts[15].label).toBe('168.75°');
  });
  it('64 kHz → 8 options (values 0-7)', () => {
    const opts = respirationPhaseOptions(1);
    expect(opts.map((o) => o.value)).toEqual([...Array(8).keys()]);
    expect(opts[0].label).toBe('0°');
    expect(opts[7].label).toBe('157.5°');
  });
  it('exgKnobOptions(respirationPhase) follows the current frequency', () => {
    const base = respBanks(); // respiration preset defaults to 32 kHz
    expect(exgKnobOptions('respirationPhase', base).length).toBe(16);
    const at64 = updateExgSetting(base, 'respirationFrequency', 1);
    expect(exgKnobOptions('respirationPhase', at64).length).toBe(8);
  });
});

describe('respiration frequency-flip auto-remaps the phase (SensorEXG.java:2618-2628)', () => {
  it('flip to 64 kHz forces phase = 157.5° (reg value 7)', () => {
    const base = respBanks();
    const at64 = updateExgSetting(base, 'respirationFrequency', 1);
    expect(decodeExgRegisters(at64.exg2).respiration.frequency.value).toBe(1);
    expect(decodeExgRegisters(at64.exg2).respiration.phase.value).toBe(7);
  });
  it('flip to 32 kHz forces phase = 112.5° (reg value 10)', () => {
    // Start at 64 kHz, then flip to 32 kHz.
    const at64 = updateExgSetting(respBanks(), 'respirationFrequency', 1);
    const at32 = updateExgSetting(at64, 'respirationFrequency', 0);
    expect(decodeExgRegisters(at32.exg2).respiration.frequency.value).toBe(0);
    expect(decodeExgRegisters(at32.exg2).respiration.phase.value).toBe(10);
  });
  it('a formerly-illegal phase (15 @32 kHz) is legal after the flip forces a default', () => {
    // Set phase 15 at 32 kHz, then flip to 64 kHz where 15 would be illegal.
    const p15 = updateExgSetting(respBanks(), 'respirationPhase', 15);
    const at64 = updateExgSetting(p15, 'respirationFrequency', 1);
    // Phase is now 7 (a legal 64 kHz value), not the stale 15.
    expect(decodeExgRegisters(at64.exg2).respiration.phase.value).toBe(7);
  });
});

describe('illegal phase-for-frequency is rejected', () => {
  it('phase 15 at 64 kHz throws ExgKnobValueError', () => {
    const at64 = updateExgSetting(respBanks(), 'respirationFrequency', 1);
    expect(() => updateExgSetting(at64, 'respirationPhase', 15)).toThrow(ExgKnobValueError);
    expect(() => updateExgSetting(at64, 'respirationPhase', 8)).toThrow(ExgKnobValueError);
  });
  it('phase 15 at 32 kHz is accepted', () => {
    const next = updateExgSetting(respBanks(), 'respirationPhase', 15);
    expect(decodeExgRegisters(next.exg2).respiration.phase.value).toBe(15);
  });
});

describe('respiration gating (locked unless enabled)', () => {
  it('ECG banks report respiration disabled', () => {
    expect(isExgRespirationEnabled(ecgBanks())).toBe(false);
  });
  it('respirationFrequency edit throws when respiration is off', () => {
    expect(() => updateExgSetting(ecgBanks(), 'respirationFrequency', 1)).toThrow(
      ExgRespirationLockedError,
    );
  });
  it('respirationPhase edit throws when respiration is off', () => {
    expect(() => updateExgSetting(ecgBanks(), 'respirationPhase', 2)).toThrow(
      ExgRespirationLockedError,
    );
  });
  it('respirationEnable is NOT gated and unlocks the others in a batch', () => {
    // Enable respiration then set a phase, in one batch, from an ECG base.
    const next = applyExgKnobEdits(ecgBanks(), [
      { field: 'respirationEnable', value: 1 },
      { field: 'respirationPhase', value: 4 },
    ]);
    expect(isExgRespirationEnabled(next)).toBe(true);
    expect(decodeExgRegisters(next.exg2).respiration.phase.value).toBe(4);
  });
  it('respirationEnable = 0 turns both demod + mod off', () => {
    const off = updateExgSetting(respBanks(), 'respirationEnable', 0);
    expect(isExgRespirationEnabled(off)).toBe(false);
  });
});

describe('lead-off detection macro (SensorEXG.setEXGLeadOffCurrentMode)', () => {
  it('DC Current enables comparators + RLD sense on chip 1', () => {
    const dc = updateExgSetting(ecgBanks(), 'leadOffDetection', 1);
    const d1 = decodeExgRegisters(dc.exg1);
    expect(d1.leadOff.detectionEnabled).toBe(true);
    expect(d1.rld.leadOffSenseFunction.value).toBe(1);
    expect(d1.leadOff.current.value).toBe(1); // 22 nA
    expect(d1.leadOff.comparatorThreshold.value).toBe(2); // Pos90/Neg10
  });
  it('Off disables the comparators again', () => {
    const dc = updateExgSetting(ecgBanks(), 'leadOffDetection', 1);
    const off = updateExgSetting(dc, 'leadOffDetection', 0);
    expect(decodeExgRegisters(off.exg1).leadOff.detectionEnabled).toBe(false);
    expect(decodeExgRegisters(off.exg2).leadOff.detectionEnabled).toBe(false);
  });
});

// DEV-1654: ShimmerObject.setEXGLeadOffCurrentMode(1) (ShimmerObject.java:8121-8150;
// SensorEXG.java:2508-2545 the same) senses chip 1's CH2 positive, CH1 positive
// and CH1 negative inputs, and chip 2's CH2 positive, except that with three
// unipolar inputs (isEXGUsingDefaultThreeUnipolarConfiguration, :8329-8339) it
// leaves chip 1's CH1 negative off: there it is RLDIN. shimmer-host-core
// set_lead_off_detection does the same. Until 0.5.42 the SDK sensed it in every
// mode.
describe('lead-off detection with three unipolar inputs (DEV-1654)', () => {
  /** LOFF_SENS (bank byte 6) bits 3-0: CH2 negative, CH2 positive, CH1 negative, CH1 positive. */
  const sensed = (bank: Uint8Array): number => bank[6] & 0x0f;

  it('leaves chip 1’s CH1 negative input unsensed, and sets the rest as the driver does', () => {
    const base = threeUnipolarBanks();
    expect(detectExgReferenceMode(base.exg1, base.exg2)).toBe('three-unipolar');
    const dc = updateExgSetting(base, 'leadOffDetection', 1);

    expect(sensed(dc.exg1)).toBe(0b0101); // CH2 positive, CH1 positive
    expect(sensed(dc.exg2)).toBe(0b0100); // CH2 positive
    for (const bank of [dc.exg1, dc.exg2]) {
      const d = decodeExgRegisters(bank);
      expect(d.leadOff.detectionEnabled).toBe(true); // comparators on
      expect(d.leadOff.frequency.value).toBe(0); // DC
      expect(d.leadOff.current.value).toBe(1); // 22 nA
      expect(d.leadOff.comparatorThreshold.value).toBe(2); // Pos90/Neg10
    }
    expect(decodeExgRegisters(dc.exg1).rld.leadOffSenseFunction.value).toBe(1);
    expect(readExgKnobs(dc).leadOffDetection).toBe(1);

    const off = updateExgSetting(dc, 'leadOffDetection', 0);
    expect([sensed(off.exg1), sensed(off.exg2)]).toEqual([0, 0]);
    expect(readExgKnobs(off).leadOffDetection).toBe(0);
  });

  it('still senses chip 1’s CH1 negative input in every other mode', () => {
    for (const name of ['ecg', 'emg', 'test-signal', 'respiration', 'custom'] as const) {
      const dc = updateExgSetting(presetBanks(name), 'leadOffDetection', 1);
      expect(sensed(dc.exg1), name).toBe(0b0111);
      expect(sensed(dc.exg2), name).toBe(0b0100);
    }
  });

  it('goes by the input registers alone, as the driver does, so respiration on does not change it', () => {
    const b = threeUnipolarBanks();
    b.exg2[8] |= 0xc0; // chip 2 respiration demodulation and modulation on
    expect(detectExgReferenceMode(b.exg1, b.exg2)).toBe('respiration');
    expect(sensed(updateExgSetting(b, 'leadOffDetection', 1).exg1)).toBe(0b0101);
  });
});

describe('validation errors', () => {
  it('unknown field name throws UnknownExgKnobError', () => {
    expect(() => updateExgSetting(ecgBanks(), 'nope' as ExgKnobField, 0)).toThrow(
      UnknownExgKnobError,
    );
  });
  it('out-of-range value throws ExgKnobValueError', () => {
    expect(() => updateExgSetting(ecgBanks(), 'dataRate', 7)).toThrow(ExgKnobValueError); // 0-6
    expect(() => updateExgSetting(ecgBanks(), 'exg1Ch1Gain', 9)).toThrow(ExgKnobValueError); // 0-6
    expect(() => updateExgSetting(ecgBanks(), 'referenceElectrode', 1)).toThrow(ExgKnobValueError); // {0,3,7,13}
  });
  it('wrong bank length throws RangeError', () => {
    const short: ExgBanks = { exg1: new Uint8Array(9), exg2: new Uint8Array(10) };
    expect(() => updateExgSetting(short, 'dataRate', 0)).toThrow(RangeError);
  });
});

describe('applyExgKnobEdits — batch, later edits win', () => {
  it('applies a mixed batch in order', () => {
    const next = applyExgKnobEdits(ecgBanks(), [
      { field: 'exg1Ch1Gain', value: 6 }, // gain "12"
      { field: 'exg2Ch2Gain', value: 2 }, // gain "2"
      { field: 'dataRate', value: 3 },
      { field: 'leadOffDetection', value: 1 },
    ]);
    const k = readExgKnobs(next);
    expect(k.exg1Ch1Gain).toBe(6);
    expect(k.exg2Ch2Gain).toBe(2);
    expect(k.dataRate).toBe(3);
    expect(k.leadOffDetection).toBe(1);
  });
  it('later edit of the same field wins', () => {
    const next = applyExgKnobEdits(ecgBanks(), [
      { field: 'dataRate', value: 1 },
      { field: 'dataRate', value: 5 },
    ]);
    expect(readExgKnobs(next).dataRate).toBe(5);
  });
  it('empty batch returns an equal copy', () => {
    const base = ecgBanks();
    const next = applyExgKnobEdits(base, []);
    expect(Array.from(next.exg1)).toEqual(Array.from(base.exg1));
    expect(next.exg1).not.toBe(base.exg1);
  });
});

describe('readExgKnobs round-trips through updateExgSetting', () => {
  it('reading then re-setting each knob is idempotent', () => {
    const base = respBanks();
    const k = readExgKnobs(base);
    for (const field of ALL_FIELDS) {
      // Re-apply the current value; banks should be unchanged.
      const next = updateExgSetting(base, field, k[field]);
      expect(Array.from(next.exg1)).toEqual(Array.from(base.exg1));
      expect(Array.from(next.exg2)).toEqual(Array.from(base.exg2));
    }
  });
});

// DEV-1635: the reference electrodes offered depend on how the chips are
// configured, as the Java driver offers them
// (ShimmerObject.checkWhichExgRefElectrodeValuesToUse, the lists at
// SensorEXG.java:119-130; shimmer-host-core exg.rs REFERENCE_ELECTRODE).
// Until 0.5.33 the "All" list was offered in every mode.
describe('reference electrodes by ExG mode (DEV-1635)', () => {
  const preset = presetBanks;
  const threeUnipolar = threeUnipolarBanks;
  const values = (b: ExgBanks): number[] =>
    exgKnobOptions('referenceElectrode', b).map((o) => o.value);

  it('offers each mode the driver’s list, in the driver’s order', () => {
    expect(exgKnobOptions('referenceElectrode', preset('ecg'))).toEqual([
      { value: 13, label: 'Inverse Wilson CT' },
      { value: 0, label: 'Fixed Potential' },
    ]);
    expect(exgKnobOptions('referenceElectrode', preset('emg'))).toEqual([
      { value: 0, label: 'Fixed Potential' },
      { value: 3, label: 'Inverse of Ch1' },
    ]);
    expect(exgKnobOptions('referenceElectrode', preset('test-signal'))).toEqual([
      { value: 0, label: 'Test Signal' },
    ]);
    expect(exgKnobOptions('referenceElectrode', preset('respiration'))).toEqual([
      { value: 0, label: 'Fixed Potential' },
    ]);
    expect(exgKnobOptions('referenceElectrode', threeUnipolar())).toEqual([
      { value: 0, label: 'Fixed Potential' },
      { value: 5, label: 'Inverse of Ch1+Ch2' },
    ]);
    expect(values(preset('custom'))).toEqual([0, 3, 13, 7]);
  });

  it('is the "All" list when nothing is enabled, as shimmer-host-core’s exg_mode', () => {
    expect(exgReferenceElectrodeOptions(preset('ecg'), 0).map((o) => o.value)).toEqual([
      0, 3, 13, 7,
    ]);
    expect(detectExgReferenceMode(threeUnipolar().exg1, threeUnipolar().exg2, 0)).toBe('custom');
  });

  it('refuses a value the mode does not offer', () => {
    expect(() => updateExgSetting(preset('ecg'), 'referenceElectrode', 3)).toThrow(
      ExgKnobValueError,
    );
    expect(() => updateExgSetting(preset('test-signal'), 'referenceElectrode', 13)).toThrow(
      ExgKnobValueError,
    );
    expect(() => updateExgSetting(preset('emg'), 'referenceElectrode', 7)).toThrow(
      ExgKnobValueError,
    );
    const unipolar = updateExgSetting(threeUnipolar(), 'referenceElectrode', 5);
    expect(unipolar.exg1[5] & 0x0f).toBe(5);
  });

  it('every preset’s own reference electrode is one its mode offers', () => {
    for (const name of ['ecg', 'emg', 'test-signal', 'respiration', 'custom'] as const) {
      const b = preset(name);
      expect(values(b), name).toContain(b.exg1[5] & 0x0f);
    }
  });
});

// DEV-1635 item 2, checked and found already right: an edit leaves each bank
// it touches as the Java driver's generateExgByteArray makes it from the
// settings (ExGConfigBytesDetails.java:487-525), which shimmer-host-core writes
// as (register & KEPT) | MUST_BE_ON (exg.rs). Every bit no setting covers is
// one the must-be rule forces on or clears, so keeping the other bits and
// re-applying the must-be bits is the same thing. This pins that, from banks
// full of stray bits.
//
// DEV-1692: CONFIG2 bit 4 (VREF_4V) is no longer kept, since the 4.033 V
// reference needs a 5 V analog supply that no Shimmer board has (TI SBAS502C,
// section 8.3.6). KEPT[1] was 0x7b. The Java driver clears the bit too, and
// shimmer-host-core does from DEV-1694.
describe('a knob edit leaves the banks it touches as the driver regenerates them', () => {
  const KEPT = [0x87, 0x6b, 0xed, 0xff, 0xff, 0xff, 0x3f, 0x40, 0xfd, 0x86];
  const MUST_BE_ON = [0x00, 0x80, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01];
  const regenerated = (bank: Uint8Array): number[] =>
    Array.from(bank, (r, i) => (r & KEPT[i]) | MUST_BE_ON[i]);

  it('for every knob and option', () => {
    for (const field of ALL_FIELDS) {
      const stray = respBanks();
      for (let i = 0; i < 10; i++) {
        stray.exg1[i] |= ~KEPT[i] & 0xff;
        stray.exg2[i] |= ~KEPT[i] & 0xff;
      }
      for (const opt of exgKnobOptions(field, stray)) {
        const next = updateExgSetting(stray, field, opt.value);
        for (const chip of ['exg1', 'exg2'] as const) {
          if (EXG_KNOBS[field].banks.includes(chip)) {
            expect(Array.from(next[chip]), `${field}=${opt.value} ${chip}`).toEqual(
              regenerated(next[chip]),
            );
          } else {
            expect(Array.from(next[chip]), `${field} leaves ${chip}`).toEqual(
              Array.from(stray[chip]),
            );
          }
        }
      }
    }
  });
});
