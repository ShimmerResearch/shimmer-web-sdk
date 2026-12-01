/**
 * Second-generation hub PPG: what the Verisense PPG block (sensor id 4) carries
 * on a Pulse+ whose MAX86176 is read through the MAX32674C algorithm hub
 * (SR68-9/10), and at what rate (DEV-1593, DEV-1612).
 *
 * | Firmware   | Block data (after the sensor id and the 3-byte end tick) |
 * |------------|-----------------------------------------------------------|
 * | >= 2.2.0   | `[count:u8]`, then `count` samples, each an **i24** LE for every **enabled** channel of green, IR, red, in that order (3, 6 or 9 bytes) |
 * | >= 2.2.0 with `PPG_BOTH_PDS` | the same, but **two** i24 per enabled channel, its first photodiode then its second (6, 12 or 18 bytes; DEV-1629, below) |
 * | <  2.2.0   | `N` samples x 9 bytes (three u24 LE words), no count; all three whichever are enabled |
 *
 * The enables are GEN_CFG_1 (operational-config byte 2): green 0x40, red 0x20,
 * IR 0x10. Blue (0x04) is ignored, because the board has no blue LED.
 *
 * **Values (DEV-1619).** From 2.2.0 each value is the MAX86176 reading with its
 * FIFO tag stripped and its 20-bit two's complement sign-extended: a signed
 * 24-bit integer, -524288..524287, with exposure/ALC overflow at 524287
 * ({@link VERISENSE_HUB_PPG_FULL_SCALE}). The columns are the true green, IR
 * and red: green on photodiode 1, IR and red on photodiode 2.
 *
 * Before 2.2.0 the three words are raw FIFO words, decoded unchanged as u24,
 * and only the first is what it is named. "IR" is green on PD3, and "red" is IR
 * on PD2 with the FIFO tag in bits 23..20 (values near 0x16xxxx, overflow
 * 0xB7FFFF); red is not recorded. A host warns the user
 * ({@link verisenseHubPpgLegacyColumns},
 * {@link VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING}).
 *
 * The rate is 25 Hz, or 200 Hz on firmware 2.2.0 or later with `PPG_SR`
 * (bits 4..2 of `PPG_MODE_CONFIG2`, operational-config byte 60) at 2 or more.
 * Earlier firmware ignores `PPG_SR` on the hub and always runs at about 25 Hz.
 * The first-generation rule, the `PPG_SR` table divided by `SMP_AVE`,
 * does not apply to the hub. It does apply to the firmware-controlled PPG
 * (DEV-1624, below), up to 200 Hz.
 *
 * A firmware version that is unknown is treated as older than 2.2.0.
 *
 * HARDWARE-VERIFY: the 2.2.0 layout, its signed true-column values and the
 * 200 Hz rate are taken from the firmware branches that add them
 * (verisense-firmware DEV-1619 on DEV-1593 on DEV-1610), not yet from a stream
 * decoded by this SDK on a Pulse+.
 */

import { OP_IDX } from './constants.js';
import { compareVerisenseFirmwareVersion, type VerisenseFirmwareVersion } from './protocolUtils.js';
import {
  getVerisenseHardwareRevision,
  isVerisenseSecondGenerationHardware,
  type VerisenseHardwareRevisionSource,
} from './hardwareModels.js';

/** A hub PPG channel. The MAX86176 measures these three LEDs; there is no blue. */
export type VerisenseHubPpgChannel = 'GREEN' | 'IR' | 'RED';

/**
 * The count of each channel a hub PPG sample carries, by name: signed from
 * firmware 2.2.0, the raw unsigned word before it.
 */
export type VerisenseHubPpgLedCounts = Partial<Record<VerisenseHubPpgChannel, number>>;

/** The hub PPG channels in the order a block carries them: green, IR, red. */
export const VERISENSE_HUB_PPG_CHANNELS: readonly VerisenseHubPpgChannel[] = Object.freeze([
  'GREEN',
  'IR',
  'RED',
] as VerisenseHubPpgChannel[]);

/** Each channel's enable bit in GEN_CFG_1 (operational-config byte 2). */
export const VERISENSE_HUB_PPG_CHANNEL_BITS: Readonly<Record<VerisenseHubPpgChannel, number>> =
  Object.freeze({ GREEN: 0x40, IR: 0x10, RED: 0x20 });

/**
 * The first firmware whose hub PPG block carries a count and only the enabled
 * channels, as signed true green, IR and red, and which runs the hub at 200 Hz
 * when `PPG_SR` asks for it (verisense-firmware 2.02.000: DEV-1593, DEV-1619
 * and DEV-1610).
 */
export const VERISENSE_HUB_PPG_CHANNELS_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 2,
  internal: 0,
};

/** The hub PPG rate in Hz on firmware before 2.2.0, and from it at `PPG_SR` 0 or 1. */
export const VERISENSE_HUB_PPG_RATE_HZ = 25;

/** The hub PPG rate in Hz from firmware 2.2.0 at `PPG_SR` 2 or more. */
export const VERISENSE_HUB_PPG_FAST_RATE_HZ = 200;

/** The lowest `PPG_SR` code that runs the hub at {@link VERISENSE_HUB_PPG_FAST_RATE_HZ}. */
export const VERISENSE_HUB_PPG_FAST_MIN_PPG_SR = 2;

/**
 * Full scale of a hub PPG value from firmware 2.2.0 (0x07FFFF), which is also
 * what exposure/ALC overflow reads. The lowest value is -524288.
 */
export const VERISENSE_HUB_PPG_FULL_SCALE = 0x07ffff;

/**
 * What a host tells the user, once per connection, when a Pulse+ on firmware
 * before 2.2.0 streams hub PPG (DEV-1619).
 */
export const VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING =
  'This Pulse+ firmware is older than 2.2.0 (2.02.000), so its PPG columns are not what they ' +
  'are named. Green is right, but "IR" is green measured on photodiode 3, "red" is IR on ' +
  'photodiode 2 with a FIFO tag in its top bits (values near 1.48 million), and red is not ' +
  'recorded. Firmware 2.2.0 and later record true green, IR and red.';

/**
 * Whether a Pulse+ hub PPG block from this firmware has the legacy columns:
 * true before 2.2.0, when "IR" and "red" are not IR and red (see
 * {@link VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING}). A firmware version that
 * is unknown is taken as older. It says nothing about whether the sensor has
 * hub PPG at all: that is the hardware's (second-generation Pulse+).
 */
export function verisenseHubPpgLegacyColumns(
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  return !supportsVerisenseHubPpgChannels(fw);
}

/**
 * Whether the firmware sends the hub PPG block with a count and only the enabled
 * channels (from {@link VERISENSE_HUB_PPG_CHANNELS_MIN_FW}). A host shows the
 * user that only the enabled PPG channels are recorded when this is true. A
 * firmware version that is unknown is taken as older.
 */
export function supportsVerisenseHubPpgChannels(
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!fw) return false;
  return compareVerisenseFirmwareVersion(fw, VERISENSE_HUB_PPG_CHANNELS_MIN_FW) >= 0;
}

/**
 * The hub PPG channels an operational config enables (GEN_CFG_1), in block
 * order: green, IR, red. Blue is ignored. Empty when the config is too short to
 * hold GEN_CFG_1.
 */
export function verisenseHubPpgChannels(
  opConfig: ArrayLike<number> | null | undefined,
): VerisenseHubPpgChannel[] {
  if (!opConfig || opConfig.length <= OP_IDX.GEN_CFG_1) return [];
  const genCfg1 = opConfig[OP_IDX.GEN_CFG_1];
  return VERISENSE_HUB_PPG_CHANNELS.filter(
    (ch) => (genCfg1 & VERISENSE_HUB_PPG_CHANNEL_BITS[ch]) !== 0,
  );
}

/**
 * The channels each sample of a hub PPG block carries, in order: the enabled
 * ones from firmware 2.2.0, all three before it.
 */
export function verisenseHubPpgBlockChannels(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): VerisenseHubPpgChannel[] {
  return supportsVerisenseHubPpgChannels(fw)
    ? verisenseHubPpgChannels(opConfig)
    : [...VERISENSE_HUB_PPG_CHANNELS];
}

/**
 * The hub PPG sampling rate in Hz: 200 from firmware 2.2.0 with `PPG_SR` at 2
 * or more, otherwise 25. A config too short to hold `PPG_MODE_CONFIG2` counts
 * as `PPG_SR` 0.
 *
 * When the config runs the PPG under the firmware's control
 * ({@link verisenseHubPpgFwControl}, DEV-1624) it is instead `PPG_SR` divided
 * by `SMP_AVE` (bytes 60 and 59), after the firmware's step-down: see
 * {@link verisensePpgFwControlRate}. This is the rate the firmware will run
 * the config at, so it is what a host streaming it, or previewing it, uses.
 */
export function verisenseHubPpgRateHz(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): number {
  if (!supportsVerisenseHubPpgChannels(fw)) return VERISENSE_HUB_PPG_RATE_HZ;
  if (!opConfig || opConfig.length <= OP_IDX.PPG_MODE_CONFIG2) return VERISENSE_HUB_PPG_RATE_HZ;
  const ppgSr = (opConfig[OP_IDX.PPG_MODE_CONFIG2] >> 2) & 0x07;
  // The firmware-controlled PPG: PPG_SR / SMP_AVE, stepped down to fit (DEV-1624).
  if (verisenseHubPpgFwControl(opConfig, fw)) {
    const smpAve = (opConfig[OP_IDX.PPG_FIFO_CONFIG] >> 5) & 0x07;
    return verisensePpgFwControlRate(ppgSr, smpAve).rateHz;
  }
  return ppgSr >= VERISENSE_HUB_PPG_FAST_MIN_PPG_SR
    ? VERISENSE_HUB_PPG_FAST_RATE_HZ
    : VERISENSE_HUB_PPG_RATE_HZ;
}

// ---------------------------------------------------------------------------
// The firmware-controlled PPG (DEV-1624)
// ---------------------------------------------------------------------------
//
// On a second-generation Pulse+ (SR68-9/10) from firmware 2.2.0, GEN_CFG_3
// (operational-config byte 4) bit 7, `PPG_FW_CONTROL`, has the nRF firmware run
// the MAX86176 itself: it writes the setup, regulates the LEDs (AGC) and turns
// the visible ones off while the sensor is off skin. The hub only bridges, and
// no algorithm runs:
// - the id-4 block is unchanged (the DEV-1593/DEV-1619 layout);
// - its rate is the first-generation one, PPG_SR / SMP_AVE, which the
//   firmware caps at 200 Hz by stepping PPG_SR down (verisensePpgFwControlRate);
// - there is no id-8 block, so no heart rate or SpO2.
//
// The firmware acts on the bit only when all of these hold:
// - the firmware is 2.2.0 or later (earlier firmware ignores it);
// - the hardware is a second-generation Pulse+;
// - green, IR or red is enabled (GEN_CFG_1);
// - ALGO_HUB_EN (GEN_CFG_3 bit 5) is clear. With it set the algorithm wins.
//
// Operational-config bytes 59..66 and 71 configure it, with their first-
// generation meaning (see the field schema). In stored data, payload header
// byte 29 copies GEN_CFG_3, bytes 21 and 22 hold the PPG_SR the firmware ran
// and SMP_AVE, and bytes 23..27 record the LED drive
// (decodeVerisensePpgFwControlHeader). Streams carry none of them, so a
// streaming host knows the mode and the rate from the op config it read and
// the firmware it was told.
//
// HARDWARE-VERIFY: taken from verisense-firmware DEV-1624 (PR #737), which was
// bench-run on an SR68-10; nothing has been streamed or decoded through this
// SDK in this mode yet.

/** GEN_CFG_3 (operational-config byte 4, payload header byte 29) bit 7: `PPG_FW_CONTROL`. */
export const VERISENSE_PPG_FW_CONTROL_BIT = 0x80;

/** GEN_CFG_3 bit 5, `ALGO_HUB_EN`. While it is set the hub's algorithm runs and bit 7 is ignored. */
const ALGO_HUB_EN_BIT = 0x20;

/** Green, IR and red in GEN_CFG_1 (operational-config byte 2, payload header byte 17). */
const HUB_PPG_CHANNEL_MASK =
  VERISENSE_HUB_PPG_CHANNEL_BITS.GREEN |
  VERISENSE_HUB_PPG_CHANNEL_BITS.IR |
  VERISENSE_HUB_PPG_CHANNEL_BITS.RED;

/**
 * The first firmware that acts on `PPG_FW_CONTROL` and records it in stored
 * data: verisense-firmware 2.02.000, the same release as DEV-1593 and DEV-1619.
 */
export const VERISENSE_PPG_FW_CONTROL_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 2,
  internal: 0,
};

/**
 * Whether the firmware acts on `PPG_FW_CONTROL` (from
 * {@link VERISENSE_PPG_FW_CONTROL_MIN_FW}). A firmware version that is unknown
 * is taken as older.
 */
export function supportsVerisensePpgFwControl(
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!fw) return false;
  return compareVerisenseFirmwareVersion(fw, VERISENSE_PPG_FW_CONTROL_MIN_FW) >= 0;
}

/**
 * `PPG_SR` in Hz, by code: bits 4..2 of `PPG_MODE_CONFIG2` (operational-config
 * byte 60, payload header byte 21). The first-generation table, which the
 * firmware-controlled PPG reads with the same meaning.
 */
export const VERISENSE_PPG_SR_HZ: readonly number[] = Object.freeze([
  50, 100, 200, 400, 800, 1000, 1600, 3200,
]);

/**
 * The samples `SMP_AVE` averages into one, by code: bits 7..5 of
 * `PPG_FIFO_CONFIG` (operational-config byte 59, payload header byte 22).
 * Codes 5..7 are all 32.
 */
export const VERISENSE_PPG_SMP_AVE: readonly number[] = Object.freeze([1, 2, 4, 8, 16, 32, 32, 32]);

/** The MAX86176 frame clock the firmware-controlled PPG runs on (`FR_CLK_SEL` 0), in Hz. */
export const VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ = 32000;

/**
 * The frame clocks one frame of the firmware-controlled PPG takes. Its frame
 * divider, 32000 × `SMP_AVE` / `PPG_SR`, has to be greater, so the firmware
 * steps `PPG_SR` down until it is ({@link verisensePpgFwControlRate}).
 */
export const VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS = 133;

/** The rate of the firmware-controlled PPG for a `PPG_SR` / `SMP_AVE` pair. */
export interface VerisensePpgFwControlRate {
  /** The `PPG_SR` code the firmware runs: the one asked for, or lower after the step-down. */
  readonly ppgSr: number;
  /** The `SMP_AVE` code, as asked for. The step-down never changes it. */
  readonly smpAve: number;
  /** The id-4 rate in Hz: the `PPG_SR` run, in Hz, divided by `SMP_AVE`. */
  readonly rateHz: number;
  /** The rate the two codes ask for, in Hz, before any step-down. */
  readonly requestedHz: number;
}

/** `PPG_SR` in Hz over `SMP_AVE`, for codes 0..7 each. */
function ppgSrOverSmpAveHz(ppgSr: number, smpAve: number): number {
  return VERISENSE_PPG_SR_HZ[ppgSr & 0x07] / VERISENSE_PPG_SMP_AVE[smpAve & 0x07];
}

/**
 * The rate the firmware-controlled PPG (DEV-1624) runs at for the `PPG_SR` and
 * `SMP_AVE` codes of an operational config (bytes 60 bits 4..2 and 59 bits
 * 7..5): the first-generation rule, `PPG_SR` in Hz
 * ({@link VERISENSE_PPG_SR_HZ}) divided by `SMP_AVE`
 * ({@link VERISENSE_PPG_SMP_AVE}).
 *
 * A rate the MAX86176 cannot keep up with is stepped down as the firmware does
 * it: `PPG_SR` one code at a time, `SMP_AVE` kept, while the frame divider
 * 32000 × `SMP_AVE` / `PPG_SR` is
 * {@link VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS} (133) or less. So the fastest
 * rate is 200 Hz: `PPG_SR` 400 Hz with `SMP_AVE` 1 runs at 200 Hz, and 1000 Hz
 * with `SMP_AVE` 4 at 800 / 4. `PPG_SR` code 0 always fits.
 *
 * A host predicting the rate of a config it writes (streaming, a preview) uses
 * this. Stored data needs no step-down, because payload header byte 21 holds
 * the `PPG_SR` the firmware ran: {@link decodeVerisensePpgFwControlHeader}
 * divides the header's codes as they are.
 *
 * Codes outside 0..7 are taken modulo 8.
 */
export function verisensePpgFwControlRate(
  ppgSr: number,
  smpAve: number,
): VerisensePpgFwControlRate {
  const ave = smpAve & 0x07;
  let sr = ppgSr & 0x07;
  const requestedHz = ppgSrOverSmpAveHz(sr, ave);
  const frameDiv = (code: number): number =>
    (VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ * VERISENSE_PPG_SMP_AVE[ave]) /
    VERISENSE_PPG_SR_HZ[code];
  while (sr > 0 && frameDiv(sr) <= VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS) sr--;
  return { ppgSr: sr, smpAve: ave, rateHz: ppgSrOverSmpAveHz(sr, ave), requestedHz };
}

/** The rule on a GEN_CFG_3 / GEN_CFG_1 pair, the hardware aside. */
function ppgFwControlFromBytes(
  genCfg3: number,
  genCfg1: number,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  return (
    supportsVerisensePpgFwControl(fw) &&
    (genCfg3 & VERISENSE_PPG_FW_CONTROL_BIT) !== 0 &&
    (genCfg3 & ALGO_HUB_EN_BIT) === 0 &&
    (genCfg1 & HUB_PPG_CHANNEL_MASK) !== 0
  );
}

/** Whether the hardware is a second-generation Pulse+ (SR68-9 and later minors). */
function isHubPulsePlus(major: number, minor: number): boolean {
  return major === 68 && isVerisenseSecondGenerationHardware(major, minor);
}

/**
 * For a hub PPG decoder, whose hardware is already known to be a
 * second-generation Pulse+: whether this operational config runs the PPG under
 * the firmware's control on this firmware. A host that does not know the
 * hardware uses {@link verisensePpgFwControlActive}.
 */
export function verisenseHubPpgFwControl(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!opConfig || opConfig.length <= OP_IDX.GEN_CFG_3) return false;
  return ppgFwControlFromBytes(opConfig[OP_IDX.GEN_CFG_3], opConfig[OP_IDX.GEN_CFG_1], fw);
}

/**
 * Whether a sensor with this operational config, firmware and hardware runs its
 * PPG under the firmware's control (DEV-1624): `PPG_FW_CONTROL` set,
 * `ALGO_HUB_EN` clear, green, IR or red enabled, firmware 2.2.0 or later, and a
 * second-generation Pulse+ (SR68-9/10).
 *
 * When it is true the hub PPG runs at `PPG_SR` / `SMP_AVE`, up to 200 Hz
 * ({@link verisenseHubPpgRateHz}), and there is no algorithm output (id 8). An
 * unknown firmware or hardware gives false, as does a config too short to hold
 * GEN_CFG_3.
 */
export function verisensePpgFwControlActive(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
  hardware: VerisenseHardwareRevisionSource | null | undefined,
): boolean {
  const hw = getVerisenseHardwareRevision(hardware);
  if (!hw || !isHubPulsePlus(hw.major, hw.minor)) return false;
  return verisenseHubPpgFwControl(opConfig, fw);
}

/** Each LED's drive in mA, by channel. */
export type VerisenseHubPpgLedMa = Record<VerisenseHubPpgChannel, number>;

/** What a stored payload's header says about the firmware-controlled PPG. */
export interface VerisensePpgFwControlHeader {
  /** Whether the payload's PPG (id 4) was run by the firmware, with no algorithm. */
  readonly active: boolean;
  /**
   * The LED drive in mA when the payload was packaged, from header bytes
   * 23..27. It is the value at packaging, so the AGC may have stepped during
   * the payload. Null when {@link active} is false.
   */
  readonly ledMa: VerisenseHubPpgLedMa | null;
  /**
   * The payload's id-4 rate in Hz: `PPG_SR` from header byte 21 (bits 4..2)
   * divided by `SMP_AVE` from header byte 22 (bits 7..5). Byte 21 holds the
   * `PPG_SR` the firmware ran, so there is no step-down to apply. The samples
   * of an id-4 block are 1 / rate apart, the last at the block's end time.
   * Null when {@link active} is false.
   */
  readonly rateHz: number | null;
}

/**
 * Payload header offsets the firmware-controlled PPG is read from, counted from
 * the start of the payload header (byte 0 is `PAYLOAD_INDEX`), as in
 * verisense-firmware `VERISENSE_SENSOR_DATA_STORAGE_FORMAT.md` §3.
 */
const HEADER = {
  FW_MAJOR: 6,
  FW_MINOR: 7,
  FW_INTERNAL: 8, // u16 LE, bytes 8..9
  HW_MAJOR: 15,
  HW_MINOR: 16,
  CHANNEL_ENABLES: 17, // GEN_CFG_1's channel bits
  PPG_MODE_CONFIG2: 21, // PPG_SR the firmware ran in bits 4..2
  PPG_FIFO_CONFIG: 22, // SMP_AVE in bits 7..5
  LED_DRIVE_GREEN: 23, // MEASm_DRVA_PA codes, 0..255
  LED_DRIVE_IR: 24,
  LED_DRIVE_RED: 25,
  LED_RANGES: 27, // MEASm_LED_RGE: green bits 1..0, IR 3..2, red 5..4
  GEN_CFG_3: 29,
} as const;

/**
 * A MAX86176 LED drive in mA: the `MEASm_DRVA_PA` code times the range's step,
 * 0.125 mA × (range + 1). Ranges 0..3 are 32, 64, 96 and 128 mA full scale.
 */
function max86176LedMa(code: number, range: number): number {
  return ((code & 0xff) * ((range & 0x03) + 1)) / 8;
}

/**
 * Read a stored payload's header for the firmware-controlled PPG (DEV-1624).
 * `header` starts at payload header byte 0 (`PAYLOAD_INDEX`) and must reach
 * byte 29.
 *
 * Active means all of these:
 * - firmware 2.2.0 or later (header bytes 6..9);
 * - a second-generation Pulse+ (bytes 15 and 16);
 * - byte 29, a copy of GEN_CFG_3, with bit 7 set and bit 5 (`ALGO_HUB_EN`) clear;
 * - green, IR or red in byte 17.
 *
 * Earlier firmware copies a set bit 7 into byte 29 without acting on it, so its
 * payloads are never active.
 *
 * When active, `ledMa` is each LED's drive from bytes 23..25 (the codes) and 27
 * (the ranges), and `rateHz` is `PPG_SR` (byte 21) over `SMP_AVE` (byte 22),
 * as recorded: the firmware writes the `PPG_SR` it ran, so no step-down
 * applies. Otherwise both are null, since those bytes are 0 or hold something
 * else. A header too short to hold byte 29 is not active.
 */
export function decodeVerisensePpgFwControlHeader(
  header: ArrayLike<number> | null | undefined,
): VerisensePpgFwControlHeader {
  const inactive: VerisensePpgFwControlHeader = { active: false, ledMa: null, rateHz: null };
  if (!header || header.length <= HEADER.GEN_CFG_3) return inactive;

  if (!isHubPulsePlus(header[HEADER.HW_MAJOR] & 0xff, header[HEADER.HW_MINOR] & 0xff)) {
    return inactive;
  }
  const fw: VerisenseFirmwareVersion = {
    major: header[HEADER.FW_MAJOR] & 0xff,
    minor: header[HEADER.FW_MINOR] & 0xff,
    internal: (header[HEADER.FW_INTERNAL] & 0xff) | ((header[HEADER.FW_INTERNAL + 1] & 0xff) << 8),
  };
  if (!ppgFwControlFromBytes(header[HEADER.GEN_CFG_3], header[HEADER.CHANNEL_ENABLES], fw)) {
    return inactive;
  }

  const ranges = header[HEADER.LED_RANGES] & 0xff;
  return {
    active: true,
    ledMa: {
      GREEN: max86176LedMa(header[HEADER.LED_DRIVE_GREEN], ranges),
      IR: max86176LedMa(header[HEADER.LED_DRIVE_IR], ranges >> 2),
      RED: max86176LedMa(header[HEADER.LED_DRIVE_RED], ranges >> 4),
    },
    rateHz: ppgSrOverSmpAveHz(
      (header[HEADER.PPG_MODE_CONFIG2] >> 2) & 0x07,
      (header[HEADER.PPG_FIFO_CONFIG] >> 5) & 0x07,
    ),
  };
}

// ---------------------------------------------------------------------------
// Both photodiodes of each colour (DEV-1629)
// ---------------------------------------------------------------------------
//
// The MAX86176 measures each LED on two photodiodes, and the hub's frame
// carries six words: green PD1, green PD3, IR PD2, IR PD1, red PD2, red PD1.
// From 2.2.0 the hub PPG block records each LED's first, the one gain control
// regulates (DEV-1619). On a second-generation Pulse+ from firmware 2.2.0,
// GEN_CFG_3 (operational-config byte 4) bit 6, `PPG_BOTH_PDS`, adds each
// enabled colour's second photodiode straight after its first: green PD1 then
// PD3, IR PD2 then PD1, red PD2 then PD1, each an i24. With all three that is
// 18 bytes a sample. The second photodiode is not regulated, so it can sit at
// full scale (VERISENSE_HUB_PPG_FULL_SCALE).
//
// The block carries no flag of its own: a streaming host knows from the op
// config it read and the firmware it was told, and stored data from payload
// header byte 29 (a copy of GEN_CFG_3). It applies to the hub's raw PPG and to
// the firmware-controlled PPG alike, at either rate. Earlier firmware ignores
// the bit, which was `PPG_VIA_HUB` and never written by a released host.
//
// HARDWARE-VERIFY: taken from verisense-firmware DEV-1629 (PR #739) and its
// test vectors; nothing has been streamed through this SDK with the bit set.

/** GEN_CFG_3 (operational-config byte 4, payload header byte 29) bit 6: `PPG_BOTH_PDS`. */
export const VERISENSE_PPG_BOTH_PDS_BIT = 0x40;

/**
 * The first firmware that acts on `PPG_BOTH_PDS`: verisense-firmware 2.02.000,
 * the same release as DEV-1593, DEV-1619 and DEV-1624.
 */
export const VERISENSE_PPG_BOTH_PDS_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 2,
  internal: 0,
};

/**
 * Each colour's two photodiodes, in the order a block with `PPG_BOTH_PDS`
 * carries them: first the one gain control regulates, which is also the one
 * recorded without the bit, then the other.
 */
export const VERISENSE_HUB_PPG_PHOTODIODES: Readonly<
  Record<VerisenseHubPpgChannel, readonly [string, string]>
> = Object.freeze({
  GREEN: Object.freeze(['PD1', 'PD3'] as const),
  IR: Object.freeze(['PD2', 'PD1'] as const),
  RED: Object.freeze(['PD2', 'PD1'] as const),
});

/**
 * Whether the firmware acts on `PPG_BOTH_PDS` (from
 * {@link VERISENSE_PPG_BOTH_PDS_MIN_FW}). A firmware version that is unknown
 * is taken as older.
 */
export function supportsVerisensePpgBothPds(
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!fw) return false;
  return compareVerisenseFirmwareVersion(fw, VERISENSE_PPG_BOTH_PDS_MIN_FW) >= 0;
}

/** The rule on a GEN_CFG_3 / GEN_CFG_1 pair, the hardware aside. */
function ppgBothPdsFromBytes(
  genCfg3: number,
  genCfg1: number,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  return (
    supportsVerisensePpgBothPds(fw) &&
    (genCfg3 & VERISENSE_PPG_BOTH_PDS_BIT) !== 0 &&
    (genCfg1 & HUB_PPG_CHANNEL_MASK) !== 0
  );
}

/**
 * For a hub PPG decoder, whose hardware is already known to be a
 * second-generation Pulse+: whether each sample of a hub PPG block carries both
 * photodiodes of each enabled colour under this operational config and
 * firmware (`PPG_BOTH_PDS`, firmware 2.2.0 or later, green, IR or red
 * enabled). Unknown firmware, or a config too short to hold GEN_CFG_3, gives
 * false.
 */
export function verisenseHubPpgBothPds(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!opConfig || opConfig.length <= OP_IDX.GEN_CFG_3) return false;
  return ppgBothPdsFromBytes(opConfig[OP_IDX.GEN_CFG_3], opConfig[OP_IDX.GEN_CFG_1], fw);
}

/**
 * The same for a host that does not know the hardware: also false off a
 * second-generation Pulse+ (SR68-9/10), or when the hardware is unknown.
 */
export function verisensePpgBothPdsActive(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
  hardware: VerisenseHardwareRevisionSource | null | undefined,
): boolean {
  const hw = getVerisenseHardwareRevision(hardware);
  if (!hw || !isHubPulsePlus(hw.major, hw.minor)) return false;
  return verisenseHubPpgBothPds(opConfig, fw);
}

/**
 * Read a stored payload's header for `PPG_BOTH_PDS` (DEV-1629): true when its
 * hub PPG blocks carry both photodiodes of each enabled colour. `header`
 * starts at payload header byte 0 (`PAYLOAD_INDEX`) and must reach byte 29.
 *
 * True means all of these:
 * - firmware 2.2.0 or later (header bytes 6..9);
 * - a second-generation Pulse+ (bytes 15 and 16);
 * - byte 29, a copy of GEN_CFG_3, with bit 6 set;
 * - green, IR or red in byte 17.
 *
 * Earlier firmware copies the bit into byte 29 without acting on it, so its
 * payloads never count. A header too short to hold byte 29 gives false.
 */
export function decodeVerisensePpgBothPdsHeader(
  header: ArrayLike<number> | null | undefined,
): boolean {
  if (!header || header.length <= HEADER.GEN_CFG_3) return false;
  if (!isHubPulsePlus(header[HEADER.HW_MAJOR] & 0xff, header[HEADER.HW_MINOR] & 0xff)) {
    return false;
  }
  const fw: VerisenseFirmwareVersion = {
    major: header[HEADER.FW_MAJOR] & 0xff,
    minor: header[HEADER.FW_MINOR] & 0xff,
    internal: (header[HEADER.FW_INTERNAL] & 0xff) | ((header[HEADER.FW_INTERNAL + 1] & 0xff) << 8),
  };
  return ppgBothPdsFromBytes(header[HEADER.GEN_CFG_3], header[HEADER.CHANNEL_ENABLES], fw);
}
