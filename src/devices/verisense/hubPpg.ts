/**
 * Second-generation hub PPG: what the Verisense PPG block (sensor id 4) carries
 * on a Pulse+ whose MAX86176 is read through the MAX32674C algorithm hub
 * (SR68-9/10), and at what rate (DEV-1593, DEV-1612).
 *
 * | Firmware   | Block data (after the sensor id and the 3-byte end tick) |
 * |------------|-----------------------------------------------------------|
 * | >= 2.2.0   | `[count:u8]`, then `count` samples, each a u24 LE for every **enabled** channel of green, IR, red, in that order (3, 6 or 9 bytes) |
 * | <  2.2.0   | `N` samples x 9 bytes (green, IR, red, u24 LE each), no count; all three channels whichever are enabled |
 *
 * The enables are GEN_CFG_1 (operational-config byte 2): green 0x40, red 0x20,
 * IR 0x10. Blue (0x04) is ignored, because the board has no blue LED.
 *
 * The rate is 25 Hz, or 200 Hz on firmware 2.2.0 or later with `PPG_SR`
 * (bits 4..2 of `PPG_MODE_CONFIG2`, operational-config byte 60) at 2 or more.
 * Earlier firmware ignores `PPG_SR` on the hub and always runs at about 25 Hz.
 * The first-generation rule, the `PPG_SR` table divided by `SMP_AVE`,
 * does not apply to the hub.
 *
 * A firmware version that is unknown is treated as older than 2.2.0.
 *
 * HARDWARE-VERIFY: the 2.2.0 layout and the 200 Hz rate are taken from the
 * firmware branch that adds them (verisense-firmware DEV-1593, stacked on
 * DEV-1610), not yet from a stream decoded by this SDK on a Pulse+.
 */

import { OP_IDX } from './constants.js';
import { compareVerisenseFirmwareVersion, type VerisenseFirmwareVersion } from './protocolUtils.js';

/** A hub PPG channel. The MAX86176 measures these three LEDs; there is no blue. */
export type VerisenseHubPpgChannel = 'GREEN' | 'IR' | 'RED';

/** The raw 24-bit count of each channel a hub PPG sample carries, by name. */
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
 * channels, and which runs the hub at 200 Hz when `PPG_SR` asks for it
 * (verisense-firmware 2.02.000, DEV-1593 and DEV-1610).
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
