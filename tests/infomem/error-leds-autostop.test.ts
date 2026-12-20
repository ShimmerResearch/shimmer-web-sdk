import { describe, expect, it } from 'vitest';
import {
  INFOMEM_SIZE,
  generateInfoMem,
  parseInfoMem,
  resolveInfoMemLayout,
  supportsLowBatteryAutoStop,
  supportsShowErrorLedsRtc,
  supportsShowErrorLedsSd,
  type InfoMemContext,
} from '../../src/devices/infomem/index.js';
import { CTX } from './fixtures.js';

/*
 * DEV-1799 item 7: the RTC error LEDs (byte 217 bit 4), the SD error LEDs
 * (217 bit 0) and the low-battery auto-stop (218 bit 0), gated as the Java
 * driver gates them (`ConfigByteLayoutShimmer3`'s `maskShowErrorLedsRwc` and
 * `maskShowErrorLedsSd`, `Configuration.Shimmer3.configOptionLowPowerAutoStop`)
 * and shimmer-host-core's RtcErrorLeds (0.5.12), SdErrorLeds (0.7.12) and
 * LowPowerAutostop (0.9.6) features.
 */

const ctx = (
  firmwareId: number,
  minor: number,
  internal: number,
  hardwareVersion = 3,
): InfoMemContext => ({
  hardwareVersion,
  firmwareId,
  firmwareVersion: { major: 0, minor, internal },
});
const LS = 3;
const SDLOG = 2;
const BTSTREAM = 1;

describe('which firmware has the bits', () => {
  it('RTC error LEDs: LogAndStream 0.5.12, SDLog 0.11.3, every Shimmer3R', () => {
    expect(supportsShowErrorLedsRtc(ctx(LS, 5, 11))).toBe(false);
    expect(supportsShowErrorLedsRtc(ctx(LS, 5, 12))).toBe(true);
    expect(supportsShowErrorLedsRtc(ctx(SDLOG, 11, 2))).toBe(false);
    expect(supportsShowErrorLedsRtc(ctx(SDLOG, 11, 3))).toBe(true);
    expect(supportsShowErrorLedsRtc(CTX.shimmer3R)).toBe(true);
    // Firmware that does not store the experiment bytes, whatever its version.
    expect(supportsShowErrorLedsRtc(ctx(BTSTREAM, 9, 0))).toBe(false);
  });

  it('SD error LEDs: LogAndStream 0.7.12, every Shimmer3R, no SDLog', () => {
    expect(supportsShowErrorLedsSd(ctx(LS, 7, 11))).toBe(false);
    expect(supportsShowErrorLedsSd(ctx(LS, 7, 12))).toBe(true);
    expect(supportsShowErrorLedsSd(ctx(SDLOG, 20, 0))).toBe(false);
    expect(supportsShowErrorLedsSd(CTX.shimmer3R)).toBe(true);
  });

  it('low-battery auto-stop: LogAndStream 0.9.6, SDLog 0.17.3, every Shimmer3R', () => {
    expect(supportsLowBatteryAutoStop(ctx(LS, 9, 5))).toBe(false);
    expect(supportsLowBatteryAutoStop(ctx(LS, 9, 6))).toBe(true);
    expect(supportsLowBatteryAutoStop(ctx(SDLOG, 17, 2))).toBe(false);
    expect(supportsLowBatteryAutoStop(ctx(SDLOG, 17, 3))).toBe(true);
    expect(supportsLowBatteryAutoStop(CTX.shimmer3R)).toBe(true);
  });

  it('puts them at 217 bit 4, 217 bit 0 and 218 bit 0, or leaves them out', () => {
    const r = resolveInfoMemLayout(CTX.shimmer3R);
    expect([r.idxShowErrorLedsRtc, r.idxShowErrorLedsSd, r.idxLowBatteryAutoStop]).toEqual([
      217, 217, 218,
    ]);
    const old = resolveInfoMemLayout(ctx(LS, 5, 0));
    expect([old.idxShowErrorLedsRtc, old.idxShowErrorLedsSd, old.idxLowBatteryAutoStop]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('parse and generate', () => {
  it('reads the three bits where the firmware has them', () => {
    const raw = new Uint8Array(INFOMEM_SIZE);
    raw[0] = 64;
    raw[217] = 0x11;
    raw[218] = 0x01;
    expect(parseInfoMem(raw, CTX.shimmer3R).trial).toMatchObject({
      showErrorLedsRtc: true,
      showErrorLedsSd: true,
      lowBatteryAutoStop: true,
    });
    raw[217] = 0x10;
    raw[218] = 0x00;
    expect(parseInfoMem(raw, CTX.shimmer3R).trial).toMatchObject({
      showErrorLedsRtc: true,
      showErrorLedsSd: false,
      lowBatteryAutoStop: false,
    });
  });

  it('reads them as off where the firmware has no such bit', () => {
    const raw = new Uint8Array(INFOMEM_SIZE);
    raw[0] = 64;
    raw[217] = 0xff;
    raw[218] = 0xff;
    expect(parseInfoMem(raw, ctx(LS, 5, 0)).trial).toMatchObject({
      showErrorLedsRtc: false,
      showErrorLedsSd: false,
      lowBatteryAutoStop: false,
    });
  });

  it('round-trips each bit on its own, touching no other bit of 217 or 218', () => {
    const base = new Uint8Array(INFOMEM_SIZE);
    base[0] = 64;
    const keys = ['showErrorLedsRtc', 'showErrorLedsSd', 'lowBatteryAutoStop'] as const;
    const at = {
      showErrorLedsRtc: [217, 0x10],
      showErrorLedsSd: [217, 0x01],
      lowBatteryAutoStop: [218, 0x01],
    };
    for (const key of keys) {
      const cfg = parseInfoMem(base, CTX.shimmer3R);
      cfg.trial = { ...cfg.trial, [key]: true };
      const bytes = generateInfoMem(cfg, CTX.shimmer3R, { forDeviceWrite: false });
      const [idx, bit] = at[key];
      expect(bytes[idx], key).toBe(bit);
      expect(bytes[idx === 217 ? 218 : 217] & (idx === 217 ? 0x01 : 0x11), key).toBe(0);
      const back = parseInfoMem(bytes, CTX.shimmer3R).trial;
      for (const k of keys) expect(back[k], `${key} -> ${k}`).toBe(k === key);
    }
  });

  it('clears a bit the configuration turns off', () => {
    const raw = new Uint8Array(INFOMEM_SIZE);
    raw[0] = 64;
    raw[217] = 0x11;
    raw[218] = 0x01;
    const cfg = parseInfoMem(raw, CTX.shimmer3R);
    cfg.trial = {
      ...cfg.trial,
      showErrorLedsRtc: false,
      showErrorLedsSd: false,
      lowBatteryAutoStop: false,
    };
    const bytes = generateInfoMem(cfg, CTX.shimmer3R, { forDeviceWrite: false });
    expect(bytes[217] & 0x11).toBe(0);
    expect(bytes[218] & 0x01).toBe(0);
  });

  it('writes nothing for a bit the firmware does not have', () => {
    const raw = new Uint8Array(INFOMEM_SIZE);
    raw[0] = 64;
    const c = ctx(LS, 5, 0);
    const cfg = parseInfoMem(raw, c);
    cfg.trial = {
      ...cfg.trial,
      showErrorLedsRtc: true,
      showErrorLedsSd: true,
      lowBatteryAutoStop: true,
    };
    const bytes = generateInfoMem(cfg, c, { forDeviceWrite: false });
    expect(bytes[217] & 0x11).toBe(0);
    expect(bytes[218] & 0x01).toBe(0);
  });
});
