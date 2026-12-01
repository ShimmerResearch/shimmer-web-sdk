import { SensorBase } from './SensorBase.js';
import { i24le, normalizeOperationalConfig, u24le } from '../protocol.js';
import { OP_IDX } from '../constants.js';
import { formatVerisenseFirmwareVersion, type VerisenseFirmwareVersion } from '../protocolUtils.js';
import {
  VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING,
  VERISENSE_PPG_SMP_AVE,
  VERISENSE_PPG_SR_HZ,
  supportsVerisenseHubPpgChannels,
  verisenseHubPpgBlockChannels,
  verisenseHubPpgBothPds,
  verisenseHubPpgFwControl,
  verisenseHubPpgRateHz,
  type VerisenseHubPpgChannel,
  type VerisenseHubPpgLedCounts,
} from '../hubPpg.js';

export interface PPGChannelSample {
  raw: number;
  cal: number;
  units: { raw: string; cal: string };
}

export interface PPGSample {
  RED?: PPGChannelSample;
  IR?: PPGChannelSample;
  GREEN?: PPGChannelSample;
  BLUE?: PPGChannelSample;
  /**
   * 2nd-generation hub PPG: the 3 MAX86176 counts in the order [green, IR, red].
   * The MAX86176 is reached only via the MAX32674 algorithm hub. From firmware
   * 2.2.0 they are the true green (photodiode PD1), IR and red (PD2), signed 24-bit.
   * Before 2.2.0 they are raw unsigned FIFO words, and only green is what it is
   * named: "IR" is green on PD3 and "red" is IR on PD2 with the FIFO tag in its
   * top bits (DEV-1619, {@link VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING}).
   *
   * Present only when the block carries all three channels: always before
   * firmware 2.2.0, and from 2.2.0 only when all three are enabled. Read
   * {@link ledCounts}, which names each channel, for a block that carries fewer.
   */
  leds?: [number, number, number];
  /**
   * 2nd-generation hub PPG: the count of each channel the block carries, by
   * name. From firmware 2.2.0 those are the enabled channels only, as signed
   * 24-bit values; before it, all three raw unsigned words, with the caveat on
   * {@link leds}. Set on every hub sample.
   */
  ledCounts?: VerisenseHubPpgLedCounts;
  /**
   * 2nd-generation hub PPG with `PPG_BOTH_PDS` (DEV-1629, firmware 2.2.0 or
   * later): each enabled channel's second photodiode, by name, as signed
   * 24-bit values: green on PD3, IR and red on PD1
   * ({@link VERISENSE_HUB_PPG_PHOTODIODES}). {@link ledCounts} keeps the first,
   * the one gain control regulates. The second is not regulated and can read
   * full scale. Absent without the bit.
   */
  secondPdCounts?: VerisenseHubPpgLedCounts;
}

export type PPGChannel = 'RED' | 'IR' | 'GREEN' | 'BLUE';

/** The constructor's rate, kept by a 1st-gen decoder with no config applied. */
const DEFAULT_SAMPLING_RATE_HZ = 50;

/**
 * The 1st-generation PPG channels, in the order a block carries them (only the
 * enabled ones): the firmware's `setupEnabledLedChannels`, the Java driver's
 * `SensorMAX86916`, shimmer-host-core.
 */
export const VERISENSE_PPG_CHANNELS: readonly PPGChannel[] = Object.freeze([
  'RED',
  'IR',
  'GREEN',
  'BLUE',
]);

/**
 * Each 1st-generation PPG channel's enable bit in GEN_CFG_1 (operational-config
 * byte 2). The hub PPG uses the same byte for green, IR and red, and has no
 * blue (`VERISENSE_HUB_PPG_CHANNEL_BITS`).
 */
export const VERISENSE_PPG_CHANNEL_BITS: Readonly<Record<PPGChannel, number>> = Object.freeze({
  RED: 0x20,
  IR: 0x10,
  GREEN: 0x40,
  BLUE: 0x04,
});

/**
 * The bytes of LED currents a 1st-generation PPG stream frame carries after
 * its samples, before the CRC: the MAX86xxx's four `s32 led_current[4]`
 * settings, little-endian (verisense-firmware `recordBuffers.c`,
 * `streamSensorData`). Logged blocks and 2nd-generation (hub) frames have none.
 */
export const VERISENSE_PPG_STREAM_LED_CURRENT_BYTES = 16;

/**
 * Decoder for the PPG sensor (Verisense sensor id = 4).
 *
 * 1st generation (MAX86916, or MAX86150 on early boards: SR63, SR64,
 * SR68-7/8): each element is 3 bytes, most significant first, of which the low
 * 19 bits are the count, and the calibrated value is in nA. As the firmware's
 * own FIFO parse (`hal_max86xxx.c`), the Java driver (`SensorMAX86916`,
 * `SensorMAX86XXX`) and shimmer-host-core read it.
 */
export class SensorPPG extends SensorBase {
  /**
   * The 1st-generation channels a block carries. Set from GEN_CFG_1 by
   * {@link applyOperationalConfig}; {@link setChannels} overrides them.
   */
  red = false;
  ir = false;
  green = false;
  blue = false;

  /** 1st-generation PPG blocks refused since the decoder was created. */
  blockErrors = 0;

  /** Why the last 1st-generation PPG block was refused, or null if none has been. */
  lastBlockError: string | null = null;

  /**
   * 2nd-gen hub mode: PPG arrives via the MAX32674 hub as MAX86176 LED counts
   * (green, IR, red; 24 bits each). Which of the three a block carries, whether
   * it starts with a sample count, and what the values are depend on the
   * firmware: see `hubPpg.ts`. Set from the connected device's hardware
   * generation (see VerisenseClient). When false, the 1st-gen named-channel
   * layout is used.
   */
  hubMode = false;

  /**
   * The firmware the device reported, or null when unknown. In hub mode it picks
   * the block layout and the rate; unknown is taken as older than 2.2.0. Set by
   * VerisenseClient from the production config.
   */
  firmwareVersion: VerisenseFirmwareVersion | null = null;

  /** Hub PPG blocks the configuration could not account for, since the decoder was created. */
  hubBlockErrors = 0;

  /** Why the last such hub PPG block failed, or null if none has. */
  lastHubBlockError: string | null = null;

  /**
   * Called with {@link VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING} the first time
   * a hub PPG block from firmware before 2.2.0 is decoded after
   * {@link setFirmwareVersion}, so once per connection. VerisenseClient passes
   * it to `onStatus`.
   */
  onLegacyHubColumns: ((warning: string) => void) | null = null;

  /**
   * True once a hub PPG block from firmware before 2.2.0, whose "IR" and "red"
   * are not IR and red, has been decoded since {@link setFirmwareVersion}.
   */
  legacyHubColumnsSeen = false;

  /** The operational config last applied, or null before the first. */
  private opConfig: Uint8Array | null = null;

  private readonly adcLsb = [7.8125, 15.625, 31.25, 62.5];
  private readonly adcBitShift = [2 ** 7, 2 ** 6, 2 ** 5, 2 ** 4];
  adcResolutionIndex = 0; // 0..3

  constructor() {
    super();
    this.samplingRateHz = DEFAULT_SAMPLING_RATE_HZ;
  }

  setChannels(channels: Partial<Record<PPGChannel, boolean>>): void {
    if (typeof channels.RED === 'boolean') this.red = channels.RED;
    if (typeof channels.IR === 'boolean') this.ir = channels.IR;
    if (typeof channels.GREEN === 'boolean') this.green = channels.GREEN;
    if (typeof channels.BLUE === 'boolean') this.blue = channels.BLUE;
  }

  setHubMode(enabled: boolean): void {
    this.hubMode = enabled;
    this.updateSamplingRate();
  }

  /**
   * Set the firmware the device reported (null when unknown). See
   * {@link firmwareVersion}. Re-arms the legacy-columns warning, so a host is
   * told once per connection.
   */
  setFirmwareVersion(fw: Partial<VerisenseFirmwareVersion> | null | undefined): void {
    this.firmwareVersion = fw
      ? {
          major: Number(fw.major) || 0,
          minor: Number(fw.minor) || 0,
          internal: Number(fw.internal) || 0,
        }
      : null;
    this.legacyHubColumnsSeen = false;
    this.updateSamplingRate();
  }

  /**
   * The channels each hub PPG sample carries, in order: the enabled ones from
   * firmware 2.2.0, all three before it. Empty on 2.2.0 or later until an
   * operational config enabling one has been applied.
   */
  get hubChannels(): VerisenseHubPpgChannel[] {
    return verisenseHubPpgBlockChannels(this.opConfig, this.firmwareVersion);
  }

  /**
   * True in hub mode when the applied config runs the PPG under the firmware's
   * control on the reported firmware (DEV-1624, `PPG_FW_CONTROL`): the rate is
   * then `PPG_SR` / `SMP_AVE` as the firmware steps it down, up to 200 Hz, and
   * there is no algorithm output (id 8). The block layout is unchanged. Unknown
   * firmware gives false.
   */
  get fwPpgControl(): boolean {
    return this.hubMode && verisenseHubPpgFwControl(this.opConfig, this.firmwareVersion);
  }

  /**
   * True in hub mode when each sample carries both photodiodes of each enabled
   * channel under the applied config on the reported firmware (DEV-1629,
   * `PPG_BOTH_PDS`): the second ones arrive in {@link PPGSample.secondPdCounts}.
   * Unknown firmware gives false.
   */
  get bothPhotodiodes(): boolean {
    return this.hubMode && verisenseHubPpgBothPds(this.opConfig, this.firmwareVersion);
  }

  setAdcResolutionIndex(i: number): void {
    if (i >= 0 && i <= 3) this.adcResolutionIndex = i;
  }

  /**
   * A 1st-generation count in nA at the ADC range in force:
   * `count / 2^(7−range) · LSB[range] / 1000`, LSB 7.8125 pA at range 0,
   * doubling per range (the Java driver's `SensorMAX86XXX`).
   */
  calibrateValue(uncalValue: number): number {
    const idx = this.adcResolutionIndex;
    return ((uncalValue / this.adcBitShift[idx]) * this.adcLsb[idx]) / 1000.0;
  }

  private hubBlockError(message: string): void {
    this.hubBlockErrors += 1;
    this.lastHubBlockError = message;
  }

  /**
   * Count a 1st-generation PPG block as refused, with the reason. Also used by
   * VerisenseClient for a stream frame too short for its LED currents.
   */
  refuseBlock(message: string): void {
    this.blockErrors += 1;
    this.lastBlockError = message;
  }

  /**
   * 2nd-gen hub PPG block. From firmware 2.2.0: `[count:u8]` then `count`
   * samples of the enabled channels only (green, IR, red order), each a signed
   * 24-bit LE value (DEV-1619). Before it: N samples x 9 bytes, no count, N
   * from the length, decoded as unsigned words exactly as they always were,
   * with a warning (see {@link onLegacyHubColumns}).
   *
   * With `PPG_BOTH_PDS` on 2.2.0 or later ({@link bothPhotodiodes}, DEV-1629)
   * each enabled channel carries two values, its first photodiode then its
   * second, so a sample is 6 bytes per channel.
   *
   * A block the configuration cannot account for is counted in
   * {@link hubBlockErrors}: one with no channel enabled yields no samples, and
   * one whose count does not match its length yields the whole samples it
   * holds, up to the count.
   *
   * HARDWARE-VERIFY: the 2.2.0 layout and its signed values have not yet been
   * decoded from a Pulse+ running that firmware.
   */
  private parseHubPayload(bytes: Uint8Array): PPGSample[] {
    const channels = this.hubChannels;

    if (!supportsVerisenseHubPpgChannels(this.firmwareVersion)) {
      const out = this.decodeHubSamples(
        bytes,
        0,
        Math.floor(bytes.length / 9),
        channels,
        false,
        u24le,
      );
      if (out.length && !this.legacyHubColumnsSeen) {
        this.legacyHubColumnsSeen = true;
        this.onLegacyHubColumns?.(VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING);
      }
      return out;
    }

    const fw = formatVerisenseFirmwareVersion(this.firmwareVersion);
    if (!channels.length) {
      this.hubBlockError(
        this.opConfig
          ? `hub PPG block on firmware ${fw} with no PPG channel (green, IR, red) enabled`
          : `hub PPG block on firmware ${fw} before any operational config was applied`,
      );
      return [];
    }
    if (!bytes.length) {
      this.hubBlockError(`hub PPG block on firmware ${fw} with no count byte`);
      return [];
    }

    const both = this.bothPhotodiodes;
    const bytesPerSample = channels.length * 3 * (both ? 2 : 1);
    const count = bytes[0];
    const expected = 1 + count * bytesPerSample;
    if (expected !== bytes.length) {
      this.hubBlockError(
        `hub PPG block of ${bytes.length} bytes, expected ${expected} for ` +
          `${count} samples of ${channels.join('+')}${both ? ', both photodiodes' : ''}`,
      );
    }
    const whole = Math.floor((bytes.length - 1) / bytesPerSample);
    return this.decodeHubSamples(bytes, 1, Math.min(count, whole), channels, both, i24le);
  }

  private decodeHubSamples(
    bytes: Uint8Array,
    start: number,
    n: number,
    channels: readonly VerisenseHubPpgChannel[],
    both: boolean,
    read: (bytes: Uint8Array, off: number) => number,
  ): PPGSample[] {
    const perChannel = both ? 2 : 1;
    const bytesPerSample = channels.length * 3 * perChannel;
    const out: PPGSample[] = [];
    for (let i = 0; i < n; i++) {
      const base = start + i * bytesPerSample;
      const ledCounts: VerisenseHubPpgLedCounts = {};
      const secondPdCounts: VerisenseHubPpgLedCounts = {};
      channels.forEach((ch, k) => {
        const off = base + 3 * perChannel * k;
        ledCounts[ch] = read(bytes, off);
        if (both) secondPdCounts[ch] = read(bytes, off + 3);
      });
      const sample: PPGSample = { ledCounts };
      if (both) sample.secondPdCounts = secondPdCounts;
      const { GREEN, IR, RED } = ledCounts;
      if (GREEN !== undefined && IR !== undefined && RED !== undefined) {
        sample.leds = [GREEN, IR, RED];
      }
      out.push(sample);
    }
    return out;
  }

  override parsePayload(sensorPayloadBytes: Uint8Array): PPGSample[] {
    if (this.hubMode) {
      return this.parseHubPayload(sensorPayloadBytes);
    }

    return this.parseFirstGenPayload(sensorPayloadBytes);
  }

  /**
   * 1st-generation PPG block: N samples of the enabled channels, in
   * {@link VERISENSE_PPG_CHANNELS} order, 3 bytes each, most significant byte
   * first, the count in the low 19 bits (the firmware stores the MAX86xxx FIFO
   * burst as read, `recordBuffers.c`; its own parse, `hal_max86xxx.c`, the Java
   * driver and shimmer-host-core read it so). The firmware fills 17 samples a
   * block. The block holds no LED currents: a stream frame's are removed
   * before it gets here (VerisenseClient).
   *
   * A block with data but no channel enabled, or whose length is not a whole
   * number of samples, is refused and counted in {@link blockErrors}.
   *
   * Before SDK 0.5.36 the bytes were read least significant first, the LED
   * currents were decoded as samples, and the channels were never set from
   * the configuration, so a device gave no samples at all (DEV-1633).
   */
  private parseFirstGenPayload(bytes: Uint8Array): PPGSample[] {
    const enabled: PPGChannel[] = [];
    if (this.red) enabled.push('RED');
    if (this.ir) enabled.push('IR');
    if (this.green) enabled.push('GREEN');
    if (this.blue) enabled.push('BLUE');

    const bytesPerSample = enabled.length * 3;
    if (bytesPerSample === 0) {
      if (bytes.length) {
        this.refuseBlock(
          `PPG block of ${bytes.length} bytes with no PPG channel (red, IR, green, blue) enabled`,
        );
      }
      return [];
    }
    if (bytes.length % bytesPerSample !== 0) {
      this.refuseBlock(
        `PPG block of ${bytes.length} bytes is not a whole number of ${enabled.join('+')} ` +
          `samples (${bytesPerSample} bytes each)`,
      );
      return [];
    }

    const n = bytes.length / bytesPerSample;
    const out: PPGSample[] = [];
    for (let i = 0; i < n; i++) {
      const base = i * bytesPerSample;
      const sample: PPGSample = {};
      enabled.forEach((ch, k) => {
        const at = base + 3 * k;
        const uncal = ((bytes[at] & 0x07) << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
        sample[ch] = {
          raw: uncal,
          cal: this.calibrateValue(uncal),
          units: { raw: 'counts', cal: 'nA' },
        };
      });
      out.push(sample);
    }
    return out;
  }

  /**
   * Take the rates, and the 1st-generation channels and ADC range, from an
   * operational config.
   *
   * 1st generation: the channels are GEN_CFG_1's PPG enables
   * ({@link VERISENSE_PPG_CHANNEL_BITS}) and the ADC range is PPG_MODE_CONFIG2
   * bits 6:5 (operational-config byte 60), as the Java driver reads them. Until
   * SDK 0.5.36 both were left to {@link setChannels} and
   * {@link setAdcResolutionIndex}, which nothing called (DEV-1633).
   *
   * In hub mode the enables decide which channels a block carries from firmware
   * 2.2.0, so the config is kept for that. The sample rate drives per-sample
   * timestamp spacing: without it samplingRateHz stays at the 50 Hz default and
   * any other configured rate makes consecutive blocks overlap on the time axis
   * (the same "zigzag" fixed for GSR/IMU).
   */
  override applyOperationalConfig(op: Uint8Array): void {
    const norm = normalizeOperationalConfig(op);
    if (!norm) return;
    this.opConfig = new Uint8Array(norm);

    const genCfg1 = norm[OP_IDX.GEN_CFG_1] ?? 0;
    this.red = (genCfg1 & VERISENSE_PPG_CHANNEL_BITS.RED) !== 0;
    this.ir = (genCfg1 & VERISENSE_PPG_CHANNEL_BITS.IR) !== 0;
    this.green = (genCfg1 & VERISENSE_PPG_CHANNEL_BITS.GREEN) !== 0;
    this.blue = (genCfg1 & VERISENSE_PPG_CHANNEL_BITS.BLUE) !== 0;
    this.adcResolutionIndex = ((norm[OP_IDX.PPG_MODE_CONFIG2] ?? 0) >> 5) & 0x03;

    this.updateSamplingRate();
  }

  private updateSamplingRate(): void {
    if (this.hubMode) {
      // Hub: 25 Hz, or 200 Hz from firmware 2.2.0 with PPG_SR >= 2, not the
      // 1st-gen PPG_SR / SMP_AVE rule below (DEV-1612). When the firmware runs
      // the PPG (PPG_FW_CONTROL, DEV-1624) it is that rule again, stepped down
      // to at most 200 Hz as the firmware does it.
      this.samplingRateHz = verisenseHubPpgRateHz(this.opConfig, this.firmwareVersion);
      return;
    }

    const op = this.opConfig;
    if (!op) {
      this.samplingRateHz = DEFAULT_SAMPLING_RATE_HZ;
      return;
    }

    const srCode = ((op[OP_IDX.PPG_MODE_CONFIG2] ?? 0) >> 2) & 0x07;
    const smpAveCode = ((op[OP_IDX.PPG_FIFO_CONFIG] ?? 0) >> 5) & 0x07;
    const baseHz = VERISENSE_PPG_SR_HZ[srCode];
    const aveFactor = VERISENSE_PPG_SMP_AVE[smpAveCode] ?? 1;

    // The MAX86xxx averages SMP_AVE samples into one FIFO entry, so the streamed
    // output rate is the base PPG_SR divided by the averaging factor.
    if (baseHz) this.samplingRateHz = baseHz / aveFactor;
  }
}
