import { describe, it, expect } from 'vitest';
import {
  decodeExgRegisters,
  encodeExgRegisters,
  applyExgMustBeBits,
  detectExgPreset,
  exgResolutionFromSensors,
  exgPresetLabel,
  EXG_PRESET_ARRAYS,
  GAIN_VALUES,
  VOLTAGE_REFERENCE_LABELS,
  readExgField,
  setExgFieldPreserving,
} from '../../src/devices/exg/index.js';
import { clearExgVref4V } from '../../src/devices/exg/registers.js';

// Sensor-bitmap masks (ConfigByteLayoutShimmer3.java:300-303).
const EXG1_24BIT = 0x000010;
const EXG2_24BIT = 0x000008;
const EXG1_16BIT = 0x100000;
const EXG2_16BIT = 0x080000;

const u8 = (a: readonly number[]): Uint8Array => new Uint8Array(a);

describe('decodeExgRegisters', () => {
  it('decodes the ECG chip-1 reference bank (SensorEXG.java:1782)', () => {
    const d = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.ecg.exg1));
    expect(d.dataRate).toEqual({ value: 2, label: '500 Hz' });
    expect(d.conversionMode.value).toBe(0);
    expect(d.referenceBuffer.value).toBe(1); // ON
    expect(d.voltageReference).toEqual({ value: 0, label: '2.42 V' });
    // byte3 = 64 = 0x40 → CH1 gain setting 4 (=gain 4), input NORMAL(0)
    expect(d.ch1.gain).toEqual({ value: 4, label: '4', gain: 4 });
    expect(d.ch1.inputSelection.value).toBe(0);
    expect(d.ch2.gain.gain).toBe(4);
    // byte5 = 45 = 0x2D → RLD buffer enabled + IN2N/IN2P/IN1P connected
    expect(d.rld.bufferPower.value).toBe(1);
    expect(d.rld.ch2.negInput.value).toBe(1);
    expect(d.rld.ch2.posInput.value).toBe(1);
    expect(d.rld.ch1.posInput.value).toBe(1);
    // byte9 = 3 → RLD reference = half of supply
    expect(d.rld.referenceSignal).toEqual({ value: 1, label: '(AVDD - AVSS) / 2' });
    expect(d.leadOff.detectionEnabled).toBe(false);
    expect(d.respiration.enabled).toBe(false);
    expect(d.raw).toEqual([...EXG_PRESET_ARRAYS.ecg.exg1]);
  });

  it('decodes the ECG chip-2 reference bank (CH2 input = RLDIN-to-neg)', () => {
    const d = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.ecg.exg2));
    // byte4 = 71 = 0x47 → CH2 gain 4, input 7 (RLDIN connected to neg input)
    expect(d.ch2.inputSelection.value).toBe(7);
    expect(d.ch2.gain.gain).toBe(4);
  });

  it('decodes the EMG reference banks (gain 12, ROUTE_CH3, power-down/shorted)', () => {
    const c1 = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.emg.exg1));
    expect(c1.ch1.gain.gain).toBe(12);
    expect(c1.ch1.inputSelection.value).toBe(9); // ROUTE_CH3_TO_CH1
    expect(c1.ch2.gain.gain).toBe(12);
    const c2 = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.emg.exg2));
    expect(c2.ch1.powerDown.value).toBe(1); // power-down
    expect(c2.ch1.inputSelection.value).toBe(1); // shorted
    expect(c2.ch2.powerDown.value).toBe(1);
    expect(c2.ch2.inputSelection.value).toBe(1);
    // The driver's setExGGainSetting sets all four channels, chip 2's too (0xE1).
    expect(c2.ch1.gain.gain).toBe(12);
    expect(c2.ch2.gain.gain).toBe(12);
  });

  it('decodes the test-signal reference bank (both channels = test signal, gain 1)', () => {
    const d = decodeExgRegisters(u8(EXG_PRESET_ARRAYS['test-signal'].exg1));
    expect(d.testSignal.enabled.value).toBe(1);
    expect(d.testSignal.frequency).toEqual({ value: 1, label: '1 Hz Square Wave' }); // SBAS502C Table 19
    expect(d.ch1.inputSelection.value).toBe(5);
    expect(d.ch2.inputSelection.value).toBe(5);
    expect(d.ch1.gain.gain).toBe(1);
    expect(d.ch2.gain.gain).toBe(1);
  });

  it('decodes the custom reference bank (gain 4, CH1 normal, CH2 RLDIN-to-neg)', () => {
    const d = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.custom.exg1));
    expect(d.ch1.gain.gain).toBe(4);
    expect(d.ch1.inputSelection.value).toBe(0);
    expect(d.ch2.gain.gain).toBe(4);
    expect(d.ch2.inputSelection.value).toBe(7);
  });

  it('decodes the respiration chip-2 reference bank (mod+demod on, phase 112.5°@32kHz)', () => {
    const d = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.respiration.exg2));
    expect(d.respiration.enabled).toBe(true);
    expect(d.respiration.demod.value).toBe(1);
    expect(d.respiration.mod.value).toBe(1);
    expect(d.respiration.frequency).toEqual({ value: 0, label: '32 kHz' });
    expect(d.respiration.phase).toEqual({ value: 10, label: '112.5°' });
  });

  it('selects the 64 kHz phase label list when the control frequency is 64 kHz', () => {
    // byte8 = phase 5 (bits2-5) + must-be bit1; byte9 bit2 = control freq 64 kHz.
    const bank = [2, 160, 16, 64, 71, 0, 0, 0, (5 << 2) | 0x02, 0x05];
    const d = decodeExgRegisters(u8(bank));
    expect(d.respiration.frequency.value).toBe(1); // 64 kHz
    expect(d.respiration.phase).toEqual({ value: 5, label: '112.5°' }); // 64 kHz index 5
  });

  it('reports gain values matching convertEXGGainSettingToValue', () => {
    expect([...GAIN_VALUES]).toEqual([6, 1, 2, 3, 4, 8, 12]);
  });

  it('rejects malformed bank lengths', () => {
    expect(() => decodeExgRegisters(u8([1, 2, 3]))).toThrow(RangeError);
    expect(() => decodeExgRegisters(new Uint8Array(11))).toThrow(RangeError);
  });
});

describe('encodeExgRegisters (round-trip against Java golden vectors)', () => {
  const cases = [
    ['ecg', 'exg1'],
    ['ecg', 'exg2'],
    ['emg', 'exg1'],
    ['emg', 'exg2'],
    ['test-signal', 'exg1'],
    ['test-signal', 'exg2'],
    ['respiration', 'exg1'],
    ['respiration', 'exg2'],
    ['custom', 'exg1'],
    ['custom', 'exg2'],
  ] as const;

  it.each(cases)('round-trips decode→encode for %s.%s', (preset, chip) => {
    const golden = EXG_PRESET_ARRAYS[preset][chip];
    const bank = u8(golden);
    const encoded = encodeExgRegisters(decodeExgRegisters(bank));
    expect([...encoded]).toEqual([...golden]);
  });
});

describe('applyExgMustBeBits (ExGConfigBytesDetails.java:507-525)', () => {
  it('forces every mandated constant bit from an all-zero bank', () => {
    const out = applyExgMustBeBits(new Uint8Array(10));
    expect(out[1] & 0x80).toBe(0x80); // CONFIG2 bit7 = 1
    expect(out[2] & 0x10).toBe(0x10); // LOFF bit4 = 1
    expect(out[8] & 0x02).toBe(0x02); // RESP1 bit1 = 1
    expect(out[9] & 0x01).toBe(0x01); // RESP2 bit0 = 1
  });

  it('clears the reserved / read-only bits it is required to clear', () => {
    const dirty = new Uint8Array(10).fill(0xff);
    const out = applyExgMustBeBits(dirty);
    expect(out[0] & 0x78).toBe(0); // CONFIG1 bits 3-6 cleared
    expect(out[1] & 0x04).toBe(0); // CONFIG2 bit2 cleared
    expect(out[2] & 0x02).toBe(0); // LOFF bit1 cleared
    expect(out[6] & 0xc0).toBe(0); // LOFF_SENS bits 6-7 cleared
    expect(out[7]).toBe(0x40); // LOFF_STAT: only bit6 (clock divider) survives
    expect(out[9] & 0x78).toBe(0); // RESP2 bits 3-6 cleared
  });

  it('encode always applies the must-be bits even when settings omit them', () => {
    // Decode an all-zero bank (no must-be bits), then re-encode: must-be reappears.
    const encoded = encodeExgRegisters(decodeExgRegisters(new Uint8Array(10)));
    expect(encoded[1] & 0x80).toBe(0x80);
    expect(encoded[2] & 0x10).toBe(0x10);
    expect(encoded[8] & 0x02).toBe(0x02);
    expect(encoded[9] & 0x01).toBe(0x01);
  });

  it('encode(decode(bank)) clears the read-only LOFF_STAT bits even when they were set', () => {
    // REG8 (LOFF_STAT, byte 7) is the read-only lead-off status register: the
    // chip reports live electrode state there, and setExgByteArrayConstants
    // clears every bit except bit6 (clock divider) on generate
    // (ExGConfigBytesDetails.java:507-525). Start from a valid ECG bank, set ALL
    // the status bits (as a live chip would echo them), and confirm the encode
    // round-trip strips them back down to just the clock-divider bit. This is why
    // read-back verification excludes REG8 (exgBanksEqualIgnoringStatus).
    const bank = u8(EXG_PRESET_ARRAYS.ecg.exg1);
    bank[7] = 0xff; // all status bits high, incl. clock-divider bit6
    const out = encodeExgRegisters(decodeExgRegisters(bank));
    expect(out[7]).toBe(0x40); // only bit6 (clock divider) survives; status bits cleared

    // With the clock-divider bit low it must clear to 0.
    const bank2 = u8(EXG_PRESET_ARRAYS.ecg.exg1);
    bank2[7] = 0xbf; // every status bit high EXCEPT clock-divider (bit6)
    const out2 = encodeExgRegisters(decodeExgRegisters(bank2));
    expect(out2[7]).toBe(0x00);
  });
});

// DEV-1692. CONFIG2 bit 4 (VREF_4V) selects the 4.033 V reference, which TI's
// ADS1292R datasheet allows only with a 5 V analog supply (SBAS502C, section
// 8.3.6 "Reference"; the bit is in section 8.6.1.3, Table 19). No Shimmer ExG
// board has one, so the codec reads the field as 2.42 V and never writes the bit.
describe('the ExG reference is locked at 2.42 V (DEV-1692)', () => {
  /** The ECG bank with CONFIG2 bit 4 set, as a unit written before the fix may hold it. */
  const with4V = (): Uint8Array => {
    const b = u8(EXG_PRESET_ARRAYS.ecg.exg1);
    b[1] |= 0x10;
    return b;
  };

  it('offers 2.42 V only', () => {
    expect([...VOLTAGE_REFERENCE_LABELS]).toEqual(['2.42 V']);
  });

  it('reads a bank holding the bit as 2.42 V, and keeps the raw byte as it was', () => {
    const b = with4V();
    expect(decodeExgRegisters(b).voltageReference).toEqual({ value: 0, label: '2.42 V' });
    expect(readExgField(b, 'voltageReference')).toBe(0);
    expect(decodeExgRegisters(b).raw[1] & 0x10).toBe(0x10);
  });

  it('must-be bits clear it, and leave the rest of CONFIG2 alone', () => {
    for (let v = 0; v < 256; v++) {
      const b = new Uint8Array(10);
      b[1] = v;
      applyExgMustBeBits(b);
      expect(b[1] & 0x10, `CONFIG2 0x${v.toString(16)}`).toBe(0);
      // bits 6, 5, 3, 1, 0 as written; bit 7 forced on, bit 2 forced off
      expect(b[1] & 0x6b).toBe(v & 0x6b);
    }
  });

  it('encode never writes it, whatever the settings say', () => {
    const settings = decodeExgRegisters(u8(EXG_PRESET_ARRAYS.ecg.exg1));
    const asked = { ...settings, voltageReference: { value: 1, label: '4.033 V' } };
    expect(encodeExgRegisters(asked)[1] & 0x10).toBe(0);
  });

  it('decode then encode clears it and changes nothing else', () => {
    const b = with4V();
    const out = encodeExgRegisters(decodeExgRegisters(b));
    expect([...out]).toEqual([...EXG_PRESET_ARRAYS.ecg.exg1]);
  });

  it('a field write never sets it, and clears it when it was set', () => {
    const b = u8(EXG_PRESET_ARRAYS.ecg.exg1);
    setExgFieldPreserving(b, 'voltageReference', 1);
    expect([...b]).toEqual([...EXG_PRESET_ARRAYS.ecg.exg1]);
    const c = with4V();
    setExgFieldPreserving(c, 'voltageReference', 1);
    expect([...c]).toEqual([...EXG_PRESET_ARRAYS.ecg.exg1]);
  });

  it('clearExgVref4V clears bit 4 of CONFIG2 alone, in place', () => {
    const b = new Uint8Array(10).fill(0xff);
    expect(clearExgVref4V(b)).toBe(b);
    expect([...b]).toEqual([0xff, 0xef, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  });

  it('no preset array holds the bit', () => {
    for (const [name, arrays] of Object.entries(EXG_PRESET_ARRAYS)) {
      expect(arrays.exg1[1] & 0x10, `${name} chip 1`).toBe(0);
      expect(arrays.exg2[1] & 0x10, `${name} chip 2`).toBe(0);
    }
  });
});

describe('detectExgPreset (tolerant, SensorEXG.java:2680-2763)', () => {
  const es = {
    both24: EXG1_24BIT | EXG2_24BIT,
    both16: EXG1_16BIT | EXG2_16BIT,
    chip1_24: EXG1_24BIT,
    chip1_16: EXG1_16BIT,
    none: 0,
  };

  it('detects each preset from its Java reference arrays (no bitmap → tolerant)', () => {
    expect(detectExgPreset(u8(EXG_PRESET_ARRAYS.ecg.exg1), u8(EXG_PRESET_ARRAYS.ecg.exg2))).toBe(
      'ecg',
    );
    expect(detectExgPreset(u8(EXG_PRESET_ARRAYS.emg.exg1), u8(EXG_PRESET_ARRAYS.emg.exg2))).toBe(
      'emg',
    );
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS['test-signal'].exg1),
        u8(EXG_PRESET_ARRAYS['test-signal'].exg2),
      ),
    ).toBe('test-signal');
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS.respiration.exg1),
        u8(EXG_PRESET_ARRAYS.respiration.exg2),
      ),
    ).toBe('respiration');
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS['three-unipolar'].exg1),
        u8(EXG_PRESET_ARRAYS['three-unipolar'].exg2),
      ),
    ).toBe('three-unipolar');
    expect(
      detectExgPreset(u8(EXG_PRESET_ARRAYS.custom.exg1), u8(EXG_PRESET_ARRAYS.custom.exg2)),
    ).toBe('custom');
  });

  // ShimmerObject.internalCheckExgModeAndUpdateSensorMap (:8398-8460) checks three
  // unipolar inputs after the test signal and before custom, with both chips at one
  // resolution (isEXGUsingDefaultThreeUnipolarConfiguration, :8329-8339). Before
  // 0.5.43 this SDK called these banks 'custom'.
  it('detects three unipolar inputs, with both chips at one resolution', () => {
    const tu = EXG_PRESET_ARRAYS['three-unipolar'];
    expect(detectExgPreset(u8(tu.exg1), u8(tu.exg2), es.both24)).toBe('three-unipolar');
    expect(detectExgPreset(u8(tu.exg1), u8(tu.exg2), es.both16)).toBe('three-unipolar');
    expect(detectExgPreset(u8(tu.exg1), u8(tu.exg2), es.chip1_24)).toBe('custom');
    expect(detectExgPreset(u8(tu.exg1), u8(tu.exg2), es.none)).toBe('off');
  });

  it('respects the resolution gate when enabledSensors is supplied', () => {
    // ECG requires both chips at the same resolution.
    expect(
      detectExgPreset(u8(EXG_PRESET_ARRAYS.ecg.exg1), u8(EXG_PRESET_ARRAYS.ecg.exg2), es.both24),
    ).toBe('ecg');
    // Same banks but only chip-1 enabled → ECG gate fails → falls through to custom.
    expect(
      detectExgPreset(u8(EXG_PRESET_ARRAYS.ecg.exg1), u8(EXG_PRESET_ARRAYS.ecg.exg2), es.chip1_24),
    ).toBe('custom');
    // EMG requires chip-1 only.
    expect(
      detectExgPreset(u8(EXG_PRESET_ARRAYS.emg.exg1), u8(EXG_PRESET_ARRAYS.emg.exg2), es.chip1_16),
    ).toBe('emg');
  });

  it('detects respiration before ECG (shares the same input selections)', () => {
    // Respiration banks have ECG input selections + resp mod/demod on.
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS.respiration.exg1),
        u8(EXG_PRESET_ARRAYS.respiration.exg2),
        es.both16,
      ),
    ).toBe('respiration');
  });

  it('does NOT report respiration when only chip 1 is enabled (both-chips gate)', () => {
    // Respiration mod/demod bits ARE set on chip 2, but respiration needs BOTH
    // chips enabled (SensorEXG.isEXGUsingDefaultRespirationConfiguration checks
    // both banks + the both-chips resolution flags, SensorEXG.java:2733-2734).
    // With only the chip-1 flag set the respiration gate must fail — it falls
    // through past ECG (also both-chips) and past the chip1-only EMG selections
    // (respiration uses ECG's, not EMG's) to 'custom'.
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS.respiration.exg1),
        u8(EXG_PRESET_ARRAYS.respiration.exg2),
        es.chip1_16,
      ),
    ).toBe('custom');
    expect(
      detectExgPreset(
        u8(EXG_PRESET_ARRAYS.respiration.exg1),
        u8(EXG_PRESET_ARRAYS.respiration.exg2),
        es.chip1_24,
      ),
    ).toBe('custom');
  });

  it('tolerates the 16-bit hardcoded 3R preset arrays (differ in byte1/rate bits)', () => {
    // 3R ECG-16 arrays from Shimmer3RClient.enableECG16Bit (payload only).
    const ecg3rC1 = [0x02, 0xa8, 0x10, 0x40, 0x40, 0x2d, 0x00, 0x00, 0x02, 0x03];
    const ecg3rC2 = [0x02, 0xa0, 0x10, 0x40, 0x47, 0x00, 0x00, 0x00, 0x02, 0x01];
    expect(detectExgPreset(u8(ecg3rC1), u8(ecg3rC2), es.both16)).toBe('ecg');
    // 3R EMG-16
    const emg3rC1 = [0x02, 0xa8, 0x10, 0x69, 0x60, 0x20, 0x00, 0x00, 0x02, 0x03];
    const emg3rC2 = [0x02, 0xa0, 0x10, 0xe1, 0xe1, 0x00, 0x00, 0x00, 0x02, 0x01];
    expect(detectExgPreset(u8(emg3rC1), u8(emg3rC2), es.chip1_16)).toBe('emg');
    // 3R Test-16
    const t3rC1 = [0x02, 0xab, 0x10, 0x15, 0x15, 0x00, 0x00, 0x00, 0x02, 0x01];
    const t3rC2 = [0x02, 0xa3, 0x10, 0x15, 0x15, 0x00, 0x00, 0x00, 0x02, 0x01];
    expect(detectExgPreset(u8(t3rC1), u8(t3rC2), es.both16)).toBe('test-signal');
  });

  it('reports off for empty banks / no enabled EXG bits', () => {
    expect(detectExgPreset(new Uint8Array(10), new Uint8Array(10))).toBe('off');
    expect(
      detectExgPreset(u8(EXG_PRESET_ARRAYS.ecg.exg1), u8(EXG_PRESET_ARRAYS.ecg.exg2), es.none),
    ).toBe('off');
  });

  it('rejects malformed bank lengths', () => {
    expect(() => detectExgPreset(new Uint8Array(9), new Uint8Array(10))).toThrow(RangeError);
  });
});

describe('exgResolutionFromSensors (ShimmerObject.java:7255-7279)', () => {
  it('derives 16-bit / 24-bit / null from the bitmap flags', () => {
    expect(exgResolutionFromSensors(EXG1_16BIT | EXG2_16BIT)).toBe('16bit');
    expect(exgResolutionFromSensors(EXG1_24BIT | EXG2_24BIT)).toBe('24bit');
    expect(exgResolutionFromSensors(EXG1_16BIT)).toBe('16bit');
    expect(exgResolutionFromSensors(EXG1_24BIT)).toBe('24bit');
    expect(exgResolutionFromSensors(0)).toBeNull();
    // Non-EXG sensor bit set → still null.
    expect(exgResolutionFromSensors(0x000080)).toBeNull();
  });

  it('gives 16-bit precedence when both flag families are set (Java checks 16 first)', () => {
    expect(exgResolutionFromSensors(EXG1_16BIT | EXG1_24BIT)).toBe('16bit');
  });
});

describe('exgPresetLabel', () => {
  it('maps each preset to a display label', () => {
    expect(exgPresetLabel('ecg')).toBe('ECG');
    expect(exgPresetLabel('test-signal')).toBe('ExG Test Signal');
    expect(exgPresetLabel('three-unipolar')).toBe('Three Unipolar Inputs');
    expect(exgPresetLabel('off')).toBe('Off');
  });
});
