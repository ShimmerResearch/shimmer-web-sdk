/**
 * Second-generation hub PPG: what the Verisense PPG block (sensor id 4) carries
 * on a Pulse+ whose MAX86176 is read through the MAX32674C algorithm hub
 * (SR68-9/10), and at what rate (DEV-1593, DEV-1612).
 *
 * | Firmware   | Block data (after the sensor id and the 3-byte end tick) |
 * |------------|-----------------------------------------------------------|
 * | >= 2.2.0   | `[count:u8]`, then `count` samples, each an **i24** LE for every **enabled** channel of green, IR, red, in that order (3, 6 or 9 bytes) |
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
 * does not apply to the hub.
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
 */
export function verisenseHubPpgRateHz(
  opConfig: ArrayLike<number> | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): number {
  if (!supportsVerisenseHubPpgChannels(fw)) return VERISENSE_HUB_PPG_RATE_HZ;
  if (!opConfig || opConfig.length <= OP_IDX.PPG_MODE_CONFIG2) return VERISENSE_HUB_PPG_RATE_HZ;
  const ppgSr = (opConfig[OP_IDX.PPG_MODE_CONFIG2] >> 2) & 0x07;
  return ppgSr >= VERISENSE_HUB_PPG_FAST_MIN_PPG_SR
    ? VERISENSE_HUB_PPG_FAST_RATE_HZ
    : VERISENSE_HUB_PPG_RATE_HZ;
}
