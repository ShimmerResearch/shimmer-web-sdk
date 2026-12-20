/**
 * Which sensors can be enabled together, which need the expansion rail, and
 * which need a particular board.
 *
 * A Shimmer3 or Shimmer3R has more sensors than it has ADC inputs, so some
 * combinations are impossible. The firmware silently corrects a few of them and
 * says nothing about the rest, which leaves a host in an awkward position: a
 * configuration it wrote and read back unchanged can still not be the one in
 * force, and a channel can stream a well-formed packet of nothing.
 *
 * This module is the host-side rule set that closes that gap. It is pure — no
 * transport, no device state — so a configuration editor can consult it against
 * an image it has not written yet, which is the whole point: telling somebody
 * before they press Apply beats correcting them afterwards.
 *
 * **Two kinds of rule, and the difference matters to a user.**
 *
 * `enforcedBy: 'firmware'` means the device will make this change itself at its
 * next configuration write, whatever the host sends —
 * `ShimConfig_checkAndCorrectConfig` (`Configuration/shimmer_config.c`, the
 * GSR/bridge-amp/ExG-versus-internal-ADC block). A host that reports these is
 * predicting the device, not overruling it.
 *
 * `enforcedBy: 'host'` means the firmware will accept the combination and
 * stream it, and it still cannot work — most often because the two sensors are
 * on different expansion boards and only one board can be fitted. These come
 * from the Java driver's `SensorDetailsRef.mListOfSensorIdsConflicting`, which
 * is what Consensys enforces in its own editor.
 *
 * **Those lists are easy to look for and not find.** Almost every Shimmer3
 * entry passes its list as argument 5 of the eight-argument `SensorDetailsRef`
 * constructor (`driverUtilities/SensorDetailsRef.java:122-140`) rather than
 * assigning the field, so a search for `mListOfSensorIdsConflicting =` turns up
 * the Shimmer2 block (`driver/Configuration.java:337-380`) and little else.
 * Read the constructor calls: `sensors/SensorGSR.java:139-167` names both
 * internal ADC channels, the bridge amplifier and the host ExG modes, and
 * `sensors/SensorBridgeAmp.java:97-121` names GSR back.
 *
 * Two details of those lists are worth knowing, because they explain what this
 * table does and does not say. The ExG conflicts are listed as the **host
 * algorithm** ids (`HOST_ECG`, `HOST_EMG`, `HOST_EXG_TEST` and the rest) and
 * the four raw ExG bit ids sit commented out beside them, so Java expresses
 * "GSR cannot be used with ExG" at the level of a chosen ExG mode — which is
 * exactly what `'EXG'` is here. And Java's per-channel lists are asymmetric
 * where a derived channel is involved (PPG, the resistance amplifier, skin
 * temperature). This SDK models the GSR+ board's PPG as `'PPG'` (DEV-1799) and
 * not the bridge amplifier's two probes, and its table is symmetric.
 *
 * **One firmware rule is deliberately absent.** `checkAndCorrectConfig` also
 * clears a chip's 16-bit ExG flag when its 24-bit flag is set
 * (`Configuration/shimmer_config.c:839-848`). That is a sample width, not a
 * pair of sensors, and `'EXG'` covers all four bits at once here — so it cannot
 * be expressed as a conflict and is not one. A host picks a width when it picks
 * a preset; `exgResolutionFromSensors` in `devices/exg/` reads back which one a
 * bitmap holds.
 *
 * **On required sensors.** There are none in the enabled-bitmap sense.
 * `mListOfSensorIdsRequired` is declared on every `SensorDetailsRef`
 * (`driverUtilities/SensorDetailsRef.java:34`) and populated nowhere in the
 * Java driver, so the code that reads it (`ShimmerDevice.java:2365`,
 * `:2519-2536`) never does anything. The real dependencies are the expansion
 * rail (below), the firmware's own skin-temperature and resistance-amplifier
 * rule — which forces an internal ADC channel on, and concerns derived channels
 * this SDK does not model — and the algorithm layer, which does not exist here.
 * Saying so is more use to a host than inventing a requirement.
 */

import { SensorBitmapShimmer3, type SensorBitmapShimmer3Key } from '../shimmer3r/SensorBitmap.js';
import type { ShimmerGeneration } from '../shimmer3r/channelFormats.js';
import { BIT_SHIFT, type InfoMemLayout } from '../infomem/layout.js';

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/**
 * A sensor these rules talk about.
 *
 * Everything is a {@link SensorBitmapShimmer3} key except `'EXG'`, which stands
 * for the ExG front end as a whole. The four ExG bits select a chip and a
 * sample width rather than a sensor, no combination of them is a different
 * *sensor*, and every conflict applies to all four alike — so a host chooses an
 * ExG mode and this module talks about that.
 */
export type SensorRuleKey = SensorBitmapShimmer3Key | 'EXG' | 'PPG';

/** Any ExG bit set means the ExG front end is enabled. */
export const EXG_ANY_MASK =
  SensorBitmapShimmer3.SENSOR_EXG1_24BIT |
  SensorBitmapShimmer3.SENSOR_EXG2_24BIT |
  SensorBitmapShimmer3.SENSOR_EXG1_16BIT |
  SensorBitmapShimmer3.SENSOR_EXG2_16BIT;

/** The four internal ADC bits, whose enables leave the expansion rail alone. */
const INTERNAL_ADC_KEYS: readonly SensorRuleKey[] = Object.freeze([
  'SENSOR_INT_A0',
  'SENSOR_INT_A1',
  'SENSOR_INT_A2',
  'SENSOR_INT_A3',
]);

/**
 * The derived-sensor bit of the GSR+ board's PPG (DEV-1799): derived-sensor
 * byte 0 bit 2, `PPG_12_13` in the Java driver's `SensorPPG`, the bit
 * shimmer-host-core's `ppg` sets. With it set, the internal ADC line under it
 * is the PPG's input, not an ADC channel of its own.
 */
export const DERIVED_PPG_BIT = 0x04;

/**
 * The internal ADC lines the GSR+ board's PPG can be on: Shimmer3 A12 or A13,
 * Shimmer3R A0 or A1 (`SENSOR_INT_A0`, `SENSOR_INT_A1`). The Java driver's
 * default is A13 (`mPpgAdcSelectionGsrBoard`).
 */
export const PPG_INPUT_KEYS: readonly SensorBitmapShimmer3Key[] = Object.freeze([
  'SENSOR_INT_A0',
  'SENSOR_INT_A1',
]);

/** The input a PPG turned on goes to when none is on: A13 (Shimmer3R A1). */
export const PPG_DEFAULT_INPUT: SensorBitmapShimmer3Key = 'SENSOR_INT_A1';

const PPG_INPUT_MASK = SensorBitmapShimmer3.SENSOR_INT_A0 | SensorBitmapShimmer3.SENSOR_INT_A1;

/**
 * The bitmap mask for one rule key: the four ExG bits for `'EXG'`, which owns
 * no single bit, and the two input lines for `'PPG'`, which is on only with
 * {@link DERIVED_PPG_BIT} set as well.
 */
export function sensorRuleMask(key: SensorRuleKey): number {
  if (key === 'EXG') return EXG_ANY_MASK;
  if (key === 'PPG') return PPG_INPUT_MASK;
  return SensorBitmapShimmer3[key];
}

const toBigInt = (v: bigint | number | null | undefined): bigint =>
  typeof v === 'bigint' ? v : BigInt(Math.max(0, Math.trunc(v ?? 0)));

/** Whether the PPG is on: its derived bit, and one of its input lines. */
function ppgOn(enabledSensors: number, derivedSensors: bigint): boolean {
  return (
    (derivedSensors & BigInt(DERIVED_PPG_BIT)) !== 0n && (enabledSensors & PPG_INPUT_MASK) !== 0
  );
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

interface ConflictPair {
  a: SensorRuleKey;
  b: SensorRuleKey;
  /** True when the firmware corrects this itself at its next config write. */
  firmware: boolean;
  /** What the two share, for the message a host shows. */
  shares: string;
}

/**
 * Every pair that cannot be enabled together.
 *
 * Listed once per pair and applied both ways, so the table cannot become
 * asymmetric. The Java lists it is drawn from ARE asymmetric in places — GSR
 * names internal A1 and A14 while neither names GSR back, and
 * `sensorPpgHostPPG1_A13` omits an ExG mode its sibling includes — but those
 * asymmetries are in derived PPG and skin-temperature channels this SDK does
 * not model, and a rule that fires in one direction only would be a bug
 * wherever it did apply.
 *
 * Shimmer3 ADC names map onto the bitmap keys as A1 → `SENSOR_INT_A3`,
 * A12 → `SENSOR_INT_A0`, A13 → `SENSOR_INT_A1`, A14 → `SENSOR_INT_A2`
 * (`SensorADC.java:210,234,262,290` against `SensorBitmap.ts:33-36`). On a
 * Shimmer3R the same bits are A3, A0, A1 and A2 — the firmware's own logical
 * indices — which is why {@link describeSensorRules} takes a generation.
 */
const CONFLICT_PAIRS: readonly ConflictPair[] = Object.freeze([
  // --- Firmware-enforced (shimmer_config.c, ShimConfig_checkAndCorrectConfig).
  {
    a: 'SENSOR_GSR',
    b: 'SENSOR_INT_A3',
    firmware: true,
    shares: 'one ADC input (Shimmer3 A1, Shimmer3R A3)',
  },
  {
    a: 'SENSOR_BRIDGE_AMP',
    b: 'SENSOR_INT_A1',
    firmware: true,
    shares: 'one ADC input (Shimmer3 A13, Shimmer3R A1)',
  },
  {
    a: 'SENSOR_BRIDGE_AMP',
    b: 'SENSOR_INT_A2',
    firmware: true,
    shares: 'one ADC input (Shimmer3 A14, Shimmer3R A2)',
  },
  {
    a: 'EXG',
    b: 'SENSOR_INT_A3',
    firmware: true,
    shares: 'one ADC input (Shimmer3 A1, Shimmer3R A3)',
  },
  {
    a: 'EXG',
    b: 'SENSOR_INT_A2',
    firmware: true,
    shares: 'one ADC input (Shimmer3 A14, Shimmer3R A2)',
  },

  // --- Host-enforced (SensorDetailsRef conflict lists; Consensys's rules).
  {
    a: 'SENSOR_GSR',
    b: 'SENSOR_INT_A2',
    firmware: false,
    shares: 'the GSR+ board’s own ADC line',
  },
  {
    a: 'SENSOR_GSR',
    b: 'SENSOR_BRIDGE_AMP',
    firmware: false,
    shares: 'the expansion connector — they are different boards',
  },
  {
    a: 'SENSOR_GSR',
    b: 'EXG',
    firmware: false,
    shares: 'the expansion connector — they are different boards',
  },
  {
    a: 'SENSOR_BRIDGE_AMP',
    b: 'SENSOR_INT_A0',
    firmware: false,
    shares: 'one ADC input (Shimmer3 A12, Shimmer3R A0)',
  },
  {
    a: 'SENSOR_BRIDGE_AMP',
    b: 'EXG',
    firmware: false,
    shares: 'the expansion connector — they are different boards',
  },
  {
    a: 'EXG',
    b: 'SENSOR_INT_A0',
    firmware: false,
    shares: 'one ADC input (Shimmer3 A12, Shimmer3R A0)',
  },
  {
    a: 'EXG',
    b: 'SENSOR_INT_A1',
    firmware: false,
    shares: 'one ADC input (Shimmer3 A13, Shimmer3R A1)',
  },

  // --- The GSR+ board's PPG (DEV-1799), SensorPPG's conflict lists: the two
  // lines it can be on, the GSR+ board's other two, and the other boards.
  {
    a: 'PPG',
    b: 'SENSOR_INT_A0',
    firmware: false,
    shares: 'its input lines (Shimmer3 A12 and A13, Shimmer3R A0 and A1)',
  },
  {
    a: 'PPG',
    b: 'SENSOR_INT_A1',
    firmware: false,
    shares: 'its input lines (Shimmer3 A12 and A13, Shimmer3R A0 and A1)',
  },
  {
    a: 'PPG',
    b: 'SENSOR_INT_A2',
    firmware: false,
    shares: 'the GSR+ board’s own ADC lines',
  },
  {
    a: 'PPG',
    b: 'SENSOR_INT_A3',
    firmware: false,
    shares: 'the GSR+ board’s own ADC lines',
  },
  {
    a: 'PPG',
    b: 'EXG',
    firmware: false,
    shares: 'the expansion connector — they are different boards',
  },
  {
    a: 'PPG',
    b: 'SENSOR_BRIDGE_AMP',
    firmware: false,
    shares: 'the expansion connector — they are different boards',
  },
]);

/** Conflicts for one key, resolved from the symmetric pair table. */
export function sensorConflicts(
  key: SensorRuleKey,
): ReadonlyArray<{ key: SensorRuleKey; firmware: boolean; shares: string }> {
  const out: Array<{ key: SensorRuleKey; firmware: boolean; shares: string }> = [];
  for (const p of CONFLICT_PAIRS) {
    if (p.a === key) out.push({ key: p.b, firmware: p.firmware, shares: p.shares });
    else if (p.b === key) out.push({ key: p.a, firmware: p.firmware, shares: p.shares });
  }
  return out;
}

/** The whole pair table, for a host that wants to render it. */
export const SENSOR_RULE_CONFLICTS = CONFLICT_PAIRS;

// ---------------------------------------------------------------------------
// Expansion-board power
// ---------------------------------------------------------------------------

/**
 * Sensors that need the internal expansion rail switched on.
 *
 * `mIntExpBoardPowerRequired` in the Java driver: GSR
 * (`SensorGSR.java:168`), the bridge amplifier (`SensorBridgeAmp.java:121`) and
 * every ExG mode (`SensorEXG.java:374` and its siblings). The internal ADC
 * channels are `false` there, which is why enabling one leaves the bit alone
 * rather than clearing it.
 *
 * **The firmware never derives this.** The bit defaults to off
 * (`ShimConfig_setDefaultConfig`), is read once at sensing start to raise the
 * rail (`Sensing/shimmer_sensing.c:181-184`), and appears nowhere in
 * `ShimConfig_checkAndCorrectConfig`. So a host can enable GSR, get an ACK,
 * read back exactly what it wrote, and stream a perfectly well-formed packet
 * from an unpowered front end.
 *
 * On a Shimmer3R the bit does not in fact power the ExG board — the ADS1292R
 * comes up through `EXG_RESET_N` from its own driver (`EXG/ads1292.c:161-183`)
 * — but Consensys sets it for ExG on every platform, a Shimmer3 genuinely needs
 * it, and matching Consensys keeps the two tools' images identical. So ExG is
 * listed.
 */
const EXP_POWER_REQUIRED: ReadonlySet<SensorRuleKey> = new Set<SensorRuleKey>([
  'SENSOR_GSR',
  'SENSOR_BRIDGE_AMP',
  'EXG',
  // SensorPPG: the GSR+ board's PPG needs the rail as GSR does (DEV-1799).
  'PPG',
]);

/** Whether this sensor needs the expansion rail. */
export function requiresExpansionPower(key: SensorRuleKey): boolean {
  return EXP_POWER_REQUIRED.has(key);
}

// ---------------------------------------------------------------------------
// Hardware
// ---------------------------------------------------------------------------

/**
 * SR board codes these rules refer to (`ShimmerVerDetails.java:113-126`, the
 * same codes `devices/identity.ts` names).
 */
export const SR_BOARD = Object.freeze({
  BRIDGE_AMP: 8,
  BRIDGE_AMP_UNIFIED: 49,
  GSR: 14,
  GSR_UNIFIED: 48,
  EXG: 37,
  EXG_UNIFIED: 47,
  PROTO3_MINI: 36,
  PROTO3_DELUXE: 38,
  /** The ADXL377 200 g accelerometer board, which brings its lines out on internal ADCs. */
  ACCEL_200G: 44,
  IMU: 31,
});

/** How firmly a hardware rule should be applied. */
export type SensorGate = 'block' | 'warn';

/**
 * One SR code a sensor's Shimmer3R list names: the board id, its revision and
 * its special revision. A revision of `null` takes any revision of that board.
 */
type SrCode = readonly [boardId: number, boardRev: number | null, specialRev: number | null];

interface HardwareRule {
  /** The boards that carry the sensor, on any generation it exists on. */
  boards: readonly number[];
  /** A generation that takes fewer of {@link boards}, where one does. */
  boardsByGeneration?: Readonly<Partial<Record<ShimmerGeneration, readonly number[]>>>;
  /**
   * On a generation, the lowest revision of a board that carries the sensor,
   * where the Java driver names one. Applied only when the host gives the
   * board's revision ({@link SensorRuleState.boardRev}).
   */
  minRevisionByGeneration?: Readonly<
    Partial<Record<ShimmerGeneration, Readonly<Record<number, number>>>>
  >;
  /**
   * On a generation, the exact SR codes that carry the sensor, where the Java
   * driver lists them one by one rather than by board. Applied only when the
   * host gives the board's revision; with it unknown, {@link boards} decides.
   */
  srCodesByGeneration?: Readonly<Partial<Record<ShimmerGeneration, readonly SrCode[]>>>;
  generations: readonly ShimmerGeneration[];
  /** Why a generation the sensor is not on cannot have it, where there is more to say. */
  absentBecause?: Readonly<Partial<Record<ShimmerGeneration, string>>>;
  gate: SensorGate;
  /** What to call the hardware this sensor needs. */
  needs: string;
}

/** The boards a rule accepts on a generation; all of them when it is not known. */
const boardsFor = (rule: HardwareRule, generation?: ShimmerGeneration | null): readonly number[] =>
  (generation && rule.boardsByGeneration?.[generation]) || rule.boards;

/**
 * The Shimmer3R boards that carry both the ADXL371 high-g accelerometer and the
 * LIS3MDL alternative magnetometer: the boards both of the Java driver's
 * `ShimmerObject.isShimmer3RwithHighGAccelSupport` and
 * `isShimmer3RwithAltMagSupport` list (shimmer-host-core `has_alt_parts_board`
 * agrees).
 */
const SHIMMER3R_ALT_PARTS_BOARDS: readonly SrCode[] = Object.freeze([
  [SR_BOARD.PROTO3_DELUXE, 4, 0],
  [SR_BOARD.BRIDGE_AMP_UNIFIED, 4, 0],
  [SR_BOARD.GSR_UNIFIED, 6, 0],
  [SR_BOARD.GSR_UNIFIED, 7, 0],
  [SR_BOARD.GSR_UNIFIED, 7, 1],
  [SR_BOARD.GSR_UNIFIED, 8, 0],
  [SR_BOARD.EXG_UNIFIED, 7, 0],
  [SR_BOARD.EXG_UNIFIED, 7, 1],
  [SR_BOARD.EXG_UNIFIED, 8, 0],
] as const);

/** The board ids those lists name, for a host that knows the id alone. */
const SHIMMER3R_ALT_PARTS_BOARD_IDS: readonly number[] = Object.freeze([
  SR_BOARD.IMU,
  SR_BOARD.PROTO3_DELUXE,
  SR_BOARD.BRIDGE_AMP_UNIFIED,
  SR_BOARD.GSR_UNIFIED,
  SR_BOARD.EXG_UNIFIED,
]);

/**
 * Why a Shimmer3 is offered neither alternative sensor. The Java driver lists
 * both for a Shimmer4 only (`SensorMPU9150`/`SensorMPU9250`,
 * `listOfCompatibleVersionInfoShimmer4`) and turns them off on a Shimmer3 at
 * every write (`sensorMapCheckandCorrectHwDependencies`), and Consensys shows
 * neither; shimmer-host-core does the same. The Shimmer3 firmware does sample
 * its 9-axis chip there (`LogAndStream_Shimmer3/i2c.c`), but no Shimmer host
 * offers it, and before v1.01.012 doing so on an MPU9x50 board could wedge the
 * I2C bus (DEV-1376).
 */
const SHIMMER3_NO_ALT_SENSORS =
  'the Java driver and Consensys offer it on a Shimmer4 only, and turn it off on a Shimmer3';

/**
 * Shimmer3 A12 and A13, Shimmer3R A0 and A1 (`SENSOR_INT_A0`, `SENSOR_INT_A1`):
 * the Proto3 boards, the GSR+ board (where the PPG sits on them) and the 200 g
 * board; not the bridge amplifier or ExG boards.
 */
const INT_A12_A13_RULE: HardwareRule = Object.freeze({
  boards: [
    SR_BOARD.PROTO3_MINI,
    SR_BOARD.PROTO3_DELUXE,
    SR_BOARD.GSR,
    SR_BOARD.GSR_UNIFIED,
    SR_BOARD.ACCEL_200G,
  ],
  boardsByGeneration: {
    shimmer3r: [SR_BOARD.PROTO3_DELUXE, SR_BOARD.GSR, SR_BOARD.GSR_UNIFIED, SR_BOARD.ACCEL_200G],
  },
  minRevisionByGeneration: {
    shimmer3r: { [SR_BOARD.PROTO3_DELUXE]: 3, [SR_BOARD.GSR_UNIFIED]: 3 },
  },
  generations: ['shimmer3', 'shimmer3r'],
  gate: 'block',
  needs:
    'a Proto3, GSR+ or 200 g accelerometer board (SR36, SR38, SR14, SR48 or SR44 on a ' +
    'Shimmer3; SR38-3, SR14, SR48-3 or SR44 on a Shimmer3R)',
} as HardwareRule);

/**
 * What board and platform each sensor needs.
 *
 * Drawn from the Java driver's `mListOfCompatibleVersionInfo`
 * (`Configuration.java:1406-1441` ExG, `:1457-1461` GSR, `:1574-1578` bridge
 * amplifier, `:1588-1637` the internal ADCs), which
 * `sensorMapCheckandCorrectHwDependencies` (`ShimmerDevice.java:2538-2551`)
 * enforces by disabling anything incompatible.
 *
 * Every rule here is `'block'`: the front end, or the ADC line, is simply
 * absent on the wrong board, so the channel would stream noise. The internal
 * ADC lines were only `'warn'`, on one list shared by all four, until 0.5.47:
 * they now carry the Java driver's list for each line
 * (`listOfCompatibleVersionInfoIntExpA1`, `A12`, `A13`, `A14` and the
 * Shimmer3R's `A10`, `A15`, `A16`, `A17`), which name the 200 g accelerometer
 * board (SR44) too, and shimmer-host-core's `INT_A1_BOARDS`, `INT_A12_BOARDS`
 * and `INT_A14_BOARDS` agree (DEV-1799).
 *
 * A sensor absent from this table has no hardware requirement.
 */
const HARDWARE_RULES: Readonly<Partial<Record<SensorRuleKey, HardwareRule>>> = Object.freeze({
  SENSOR_GSR: {
    boards: [SR_BOARD.GSR, SR_BOARD.GSR_UNIFIED],
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs: 'a GSR+ board (SR14 or SR48)',
  },
  SENSOR_BRIDGE_AMP: {
    boards: [SR_BOARD.BRIDGE_AMP, SR_BOARD.BRIDGE_AMP_UNIFIED],
    // A Shimmer3R takes the SR49 from revision 3: listOfCompatibleVersionInfoBrAmp
    // lists svoShimmer3RBrAmpUnifiedLogAndStream (Configuration.java, SR49,
    // NEW_IMU_EXP_REV.BRIDGE_AMP = 3), and the Shimmer3R firmware streams
    // STRAIN_HIGH/STRAIN_LOW from the ADS7028 (Core/Src/spi.c). Until 0.5.44
    // this was Shimmer3 only (DEV-1690); shimmer-host-core `BRIDGE_BOARDS` agrees.
    boardsByGeneration: { shimmer3r: [SR_BOARD.BRIDGE_AMP_UNIFIED] },
    minRevisionByGeneration: { shimmer3r: { [SR_BOARD.BRIDGE_AMP_UNIFIED]: 3 } },
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs: 'a Bridge Amplifier+ board (SR8 or SR49 on a Shimmer3, SR49-3 or later on a Shimmer3R)',
  },
  SENSOR_ACCEL_ALT: {
    // The ADXL371: any revision of the SR31 board, else the alt-parts list
    // (isShimmer3RwithHighGAccelSupport, DEV-1690).
    boards: SHIMMER3R_ALT_PARTS_BOARD_IDS,
    srCodesByGeneration: {
      shimmer3r: [[SR_BOARD.IMU, null, null], ...SHIMMER3R_ALT_PARTS_BOARDS],
    },
    generations: ['shimmer3r'],
    absentBecause: { shimmer3: SHIMMER3_NO_ALT_SENSORS },
    gate: 'block',
    needs: 'a Shimmer3R board with the ADXL371 high-g accelerometer',
  },
  SENSOR_MAG_ALT: {
    // The LIS3MDL: SR31-11-0, else the alt-parts list
    // (isShimmer3RwithAltMagSupport, DEV-1690).
    boards: SHIMMER3R_ALT_PARTS_BOARD_IDS,
    srCodesByGeneration: {
      shimmer3r: [[SR_BOARD.IMU, 11, 0], ...SHIMMER3R_ALT_PARTS_BOARDS],
    },
    generations: ['shimmer3r'],
    absentBecause: { shimmer3: SHIMMER3_NO_ALT_SENSORS },
    gate: 'block',
    needs: 'a Shimmer3R board with the LIS3MDL magnetometer',
  },
  EXG: {
    boards: [SR_BOARD.EXG, SR_BOARD.EXG_UNIFIED],
    // A Shimmer3R takes only the SR47: listOfCompatibleVersionInfoExgGeneral
    // (Configuration.java:1421-1425) lists svoShimmer3RExgUnifiedLogAndStream
    // (:1364) and no SR37 entry for it; shimmer-host-core `has_exg` agrees.
    // Until 0.5.42 an SR37 was accepted on a Shimmer3R too (DEV-1654).
    boardsByGeneration: { shimmer3r: [SR_BOARD.EXG_UNIFIED] },
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs: 'an ECG/EMG board (SR37 or SR47 on a Shimmer3, SR47 on a Shimmer3R)',
  },
  // The internal ADC lines, each with the Java driver's own list (DEV-1799). A
  // Shimmer3R takes the Proto3 Deluxe and the GSR+ boards from revision 3, as
  // the other unified boards.
  SENSOR_INT_A3: {
    // Shimmer3 A1, Shimmer3R A3: the Proto3 boards and the 200 g board.
    boards: [SR_BOARD.PROTO3_MINI, SR_BOARD.PROTO3_DELUXE, SR_BOARD.ACCEL_200G],
    boardsByGeneration: {
      shimmer3: [SR_BOARD.PROTO3_MINI, SR_BOARD.PROTO3_DELUXE],
      shimmer3r: [SR_BOARD.PROTO3_DELUXE, SR_BOARD.ACCEL_200G],
    },
    minRevisionByGeneration: { shimmer3r: { [SR_BOARD.PROTO3_DELUXE]: 3 } },
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs:
      'a Proto3 board (SR36 or SR38 on a Shimmer3, SR38-3 or later on a Shimmer3R) or, on a ' +
      'Shimmer3R, the 200 g accelerometer board (SR44)',
  },
  SENSOR_INT_A0: INT_A12_A13_RULE,
  SENSOR_INT_A1: INT_A12_A13_RULE,
  SENSOR_INT_A2: {
    // Shimmer3 A14, Shimmer3R A2: the Proto3 boards and the 200 g board, not
    // the GSR+ board, which uses the line itself.
    boards: [SR_BOARD.PROTO3_MINI, SR_BOARD.PROTO3_DELUXE, SR_BOARD.ACCEL_200G],
    boardsByGeneration: {
      shimmer3r: [SR_BOARD.PROTO3_DELUXE, SR_BOARD.ACCEL_200G],
    },
    minRevisionByGeneration: { shimmer3r: { [SR_BOARD.PROTO3_DELUXE]: 3 } },
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs:
      'a Proto3 board or the 200 g accelerometer board (SR36, SR38 or SR44 on a Shimmer3; ' +
      'SR38-3 or later, or SR44, on a Shimmer3R)',
  },
  PPG: {
    // SensorPPG: the GSR+ board, on either generation; on a Shimmer3R, SR14 or
    // SR48 from revision 3, as shimmer-host-core's GSR_BOARDS (DEV-1799).
    boards: [SR_BOARD.GSR, SR_BOARD.GSR_UNIFIED],
    minRevisionByGeneration: { shimmer3r: { [SR_BOARD.GSR_UNIFIED]: 3 } },
    generations: ['shimmer3', 'shimmer3r'],
    gate: 'block',
    needs: 'a GSR+ board (SR14 or SR48; SR48-3 or later on a Shimmer3R)',
  },
});

const hardwareRuleFor = (key: SensorRuleKey): HardwareRule | undefined => HARDWARE_RULES[key];

// ---------------------------------------------------------------------------
// State and results
// ---------------------------------------------------------------------------

/** The configuration these rules are evaluated against. */
export interface SensorRuleState {
  /** The 24-bit enabled-sensor bitmap. */
  enabledSensors: number;
  /**
   * The host's ExG mode selection, where it has one: `'off'`, or any other
   * string for an ExG preset. Optional — with it absent the ExG front end
   * counts as enabled when any of its bitmap bits is set.
   */
  exgMode?: string | null;
  /** The expansion-power bit, or `null` when the host does not know it. */
  expPower?: 0 | 1 | null;
  /** The platform, or `null` when the device has not said. */
  generation?: ShimmerGeneration | null;
  /**
   * The fitted board's SR id, or `null` when unknown or unreadable.
   *
   * With {@link generation} known, `null` and the blank patterns 0x00 and 0xFF
   * mean the board's id page was read and holds no board, or could not be
   * read: nothing that needs a board is fitted, as for the Java driver
   * (DEV-1637). With the generation unknown as well, `null` means nothing has
   * been read, and nothing is gated.
   */
  boardId?: number | null;
  /**
   * The fitted board's revision (`SR49-3-0` is revision 3), or `null` when
   * unknown. With it, a sensor the Java driver ties to a board revision is
   * gated by it: the bridge amplifier on a Shimmer3R from SR49-3, and the
   * Shimmer3R's high-g accelerometer and alternative magnetometer by the exact
   * boards that carry them. Without it, those go by {@link boardId} alone.
   */
  boardRev?: number | null;
  /** The fitted board's special revision (`SR48-7-1` is 1); `null` reads as 0. */
  specialRev?: number | null;
  /**
   * The derived-sensor bits (`InfoMemDeviceConfig.derivedSensors`), for the
   * GSR+ board's PPG: {@link DERIVED_PPG_BIT} with an internal ADC line under
   * it is `'PPG'`, and that line is its input rather than an ADC channel.
   * Absent reads as 0, so no PPG.
   */
  derivedSensors?: bigint | number | null;
}

/** One change a rule made, or would make. */
export interface SensorRuleChange {
  /** The sensor that moved, or `'expPower'` for the rail. */
  key: SensorRuleKey | 'expPower';
  from: number;
  to: number;
  /** A sentence a host can show as-is. */
  reason: string;
}

/** Something about this configuration that cannot work. */
export interface SensorRuleViolation {
  kind: 'conflict' | 'expPower' | 'hardware' | 'generation';
  /** The sensors involved. */
  sensors: SensorRuleKey[];
  enforcedBy: 'firmware' | 'host';
  /** A sentence a host can show as-is. */
  message: string;
}

/** What {@link checkSensorRules} found. */
export interface SensorRuleCheck {
  violations: SensorRuleViolation[];
  /** The nearest configuration that breaks no rule. */
  derivations: {
    enabledSensors: number;
    expPower: 0 | 1 | null;
    exgOff: boolean;
    /** The derived-sensor bits, {@link DERIVED_PPG_BIT} cleared if the PPG was turned off. */
    derivedSensors: bigint;
  };
  /** How to get from the given state to {@link derivations}. */
  changes: SensorRuleChange[];
}

/** What {@link applySensorToggle} produced. */
export interface SensorToggleResult {
  enabledSensors: number;
  /**
   * The derived-sensor bits, with {@link DERIVED_PPG_BIT} set or cleared where
   * the PPG went on or off; the others as given.
   */
  derivedSensors: bigint;
  expPower: 0 | 1 | null;
  /** True when the ExG front end was turned off, so a host resets its mode control. */
  exgOff: boolean;
  /**
   * Whether the ExG front end is on after this toggle.
   *
   * Feed it back as {@link SensorRuleState.exgMode} on the next call. It is not
   * derivable from `enabledSensors`, because `'EXG'` owns no single bit: a host
   * ORs in the width bits its chosen preset needs, and until it does, an ExG
   * that this call turned on is invisible in the bitmap. Without it a caller
   * that toggles and then validates gets `expPower` derived on by the toggle
   * and derived straight back off by {@link checkSensorRules}, which would
   * read the rail off the bits and find none set.
   */
  exgOn: boolean;
  changes: SensorRuleChange[];
}

/** Whether a sensor can be offered at all, given the hardware. */
export interface SensorAvailability {
  available: boolean;
  gate: SensorGate | null;
  reason: string | null;
}

/** Everything known about one sensor's rules, for a tooltip. */
export interface SensorRuleDescription {
  key: SensorRuleKey;
  label: string;
  bit: number;
  conflicts: ReadonlyArray<{ key: SensorRuleKey; firmware: boolean }>;
  requiresExpPower: boolean;
  boards: readonly number[] | null;
  generations: readonly ShimmerGeneration[] | null;
  /** A few lines of prose, ready to be a `title` attribute. */
  text: string;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** Per-generation names for the ADC lines, whose labels differ by platform. */
const GENERATION_LABELS: Readonly<
  Partial<Record<SensorRuleKey, Partial<Record<ShimmerGeneration, string>>>>
> = Object.freeze({
  SENSOR_INT_A0: { shimmer3: 'Internal ADC A12', shimmer3r: 'Internal ADC A0' },
  SENSOR_INT_A1: { shimmer3: 'Internal ADC A13', shimmer3r: 'Internal ADC A1' },
  SENSOR_INT_A2: { shimmer3: 'Internal ADC A14', shimmer3r: 'Internal ADC A2' },
  SENSOR_INT_A3: { shimmer3: 'Internal ADC A1', shimmer3r: 'Internal ADC A3' },
  SENSOR_EXT_A0: { shimmer3: 'External ADC A7', shimmer3r: 'External ADC A0' },
  SENSOR_EXT_A1: { shimmer3: 'External ADC A6', shimmer3r: 'External ADC A1' },
  SENSOR_EXT_A2: { shimmer3: 'External ADC A15', shimmer3r: 'External ADC A2' },
});

const BASE_LABELS: Readonly<Partial<Record<SensorRuleKey, string>>> = Object.freeze({
  EXG: 'ExG',
  PPG: 'PPG',
  SENSOR_GSR: 'GSR',
  SENSOR_BRIDGE_AMP: 'Bridge amplifier',
  SENSOR_A_ACCEL: 'Low-noise accelerometer',
  SENSOR_D_ACCEL: 'Wide-range accelerometer',
  SENSOR_ACCEL_ALT: 'Alt accelerometer (high-g)',
  SENSOR_GYRO: 'Gyroscope',
  SENSOR_MAG: 'Magnetometer',
  SENSOR_MAG_ALT: 'Alt magnetometer',
  SENSOR_PRESSURE: 'Pressure / temperature',
  SENSOR_VBATT: 'Battery voltage',
});

/**
 * A sensor's name, in the vocabulary of the generation in play.
 *
 * The ADC lines are the reason this takes a generation: the same bit is
 * "Internal ADC A1" on a Shimmer3 and "Internal ADC A3" on a Shimmer3R, and a
 * message naming the wrong one sends a user looking at the wrong pin.
 */
export function sensorRuleLabel(key: SensorRuleKey, generation?: ShimmerGeneration | null): string {
  const perGeneration = generation ? GENERATION_LABELS[key]?.[generation] : undefined;
  if (perGeneration) return perGeneration;
  // With no generation to hand, name both rather than guessing one.
  const both = GENERATION_LABELS[key];
  if (both) return `${both.shimmer3r} (Shimmer3: ${both.shimmer3?.replace(/^.*ADC /, 'ADC ')})`;
  return BASE_LABELS[key] ?? key;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const isOn = (mask: number, key: SensorRuleKey): boolean => (mask & sensorRuleMask(key)) !== 0;

/**
 * Whether a key is on in a bitmap, with the PPG's derived bit: `'PPG'` needs
 * it, and an input line under a PPG is the PPG's, not an ADC channel's
 * (`handleSpecCasesBeforeSensorMapUpdatePerSensor`). `'EXG'` is the caller's.
 */
function keyOn(mask: number, derived: bigint, key: SensorRuleKey): boolean {
  if (key === 'PPG') return ppgOn(mask, derived);
  if (PPG_INPUT_KEYS.includes(key as SensorBitmapShimmer3Key) && ppgOn(mask, derived)) {
    return false;
  }
  return isOn(mask, key);
}

/**
 * Is the ExG front end enabled?
 *
 * A host that owns an ExG mode control is the authority — its selection is what
 * the next Apply will write, and the bitmap bits may not have caught up. With
 * no mode given, the bits are all there is.
 */
function exgEnabled(state: SensorRuleState): boolean {
  if (state.exgMode !== undefined && state.exgMode !== null) {
    if (state.exgMode !== 'off') return true;
    // An explicit 'off' still defers to bits that are actually set: they are
    // what the device would stream.
    return (state.enabledSensors & EXG_ANY_MASK) !== 0;
  }
  return (state.enabledSensors & EXG_ANY_MASK) !== 0;
}

const enabledKeys = (state: SensorRuleState): SensorRuleKey[] => {
  const keys: SensorRuleKey[] = [];
  const derived = toBigInt(state.derivedSensors);
  for (const key of Object.keys(SensorBitmapShimmer3) as SensorBitmapShimmer3Key[]) {
    // The ExG bits are spoken for by the 'EXG' key.
    if (sensorRuleMask(key) & EXG_ANY_MASK) continue;
    if (keyOn(state.enabledSensors, derived, key)) keys.push(key);
  }
  if (exgEnabled(state)) keys.push('EXG');
  if (ppgOn(state.enabledSensors, derived)) keys.push('PPG');
  return keys;
};

/**
 * The expansion-power bit this configuration should carry.
 *
 * Port of `ShimmerDevice.checkIfInternalExpBrdPowerIsNeeded` (:2279-2298): on
 * if any enabled sensor needs the rail; otherwise off, **unless** an internal
 * ADC channel is enabled, in which case it is left as it was. That last clause
 * is deliberate in the Java driver — the internal ADC lines can be wired to
 * something that needs power without the driver knowing — so `null` in means
 * `null` out.
 *
 * Pass `derivedSensors` for the GSR+ board's PPG, which needs the rail
 * (DEV-1799); without it, a PPG's input line counts as an internal ADC.
 */
export function deriveExpPower(
  enabledSensors: number,
  exgOn: boolean,
  current: 0 | 1 | null | undefined,
  derivedSensors?: bigint | number | null,
): 0 | 1 | null {
  const state: SensorRuleState = {
    enabledSensors,
    exgMode: exgOn ? 'on' : 'off',
    derivedSensors,
  };
  for (const key of enabledKeys(state)) {
    if (requiresExpansionPower(key)) return 1;
  }
  const anyInternalAdc = INTERNAL_ADC_KEYS.some((k) => isOn(enabledSensors, k));
  if (anyInternalAdc) return current ?? null;
  return 0;
}

/**
 * Whether a sensor can be offered, given what is known about the hardware.
 *
 * `available: false` with `gate: 'block'` means a host should refuse the choice
 * — but only for a sensor that is currently OFF. A host must always be able to
 * turn off something that is on, whatever the board says, or a configuration
 * read from a device cannot be corrected.
 */
export function sensorAvailability(key: SensorRuleKey, state: SensorRuleState): SensorAvailability {
  const rule = hardwareRuleFor(key);
  if (!rule) return { available: true, gate: null, reason: null };
  const label = sensorRuleLabel(key, state.generation);

  if (state.generation && !rule.generations.includes(state.generation)) {
    const because = rule.absentBecause?.[state.generation];
    return {
      available: false,
      gate: 'block',
      reason: because
        ? `${label} is not available on a ${state.generation === 'shimmer3r' ? 'Shimmer3R' : 'Shimmer3'}: ${because}.`
        : state.generation === 'shimmer3r'
          ? `${label} does not exist on a Shimmer3R: its firmware has no such channel.`
          : `${label} is not available on a Shimmer3.`,
    };
  }
  /*
   * A blank or unreadable board carries nothing that needs one (DEV-1637). The
   * Java driver's board is then UNKNOWN (or 0x00/0xFF), which matches no
   * sensor's list of compatible boards (ShimmerDevice.isVerCompatibleWithAnyOf),
   * so sensorMapCheckandCorrectHwDependencies turns GSR, ExG, the bridge
   * amplifier and the internal ADC lines off; shimmer-host-core does the same
   * (sensor_rules.rs, `fitted`). The ADC lines are blocked here too.
   *
   * Only once the device has said what it is: with the generation unknown as
   * well, nothing has been read yet, and a host editing a configuration with no
   * device to hand must not have every board sensor refused.
   */
  const blank = state.boardId == null || state.boardId === 0x00 || state.boardId === 0xff;
  if (blank && state.boardId == null && !state.generation) {
    return { available: true, gate: null, reason: null };
  }
  if (blank) {
    return {
      available: false,
      gate: 'block',
      reason:
        `${label} needs ${rule.needs}; this sensor's board ID page is blank or could not be ` +
        'read, so no board that has it is known to be fitted.',
    };
  }
  const boardId = state.boardId as number;
  const refused = (code: string): SensorAvailability => ({
    available: rule.gate === 'warn',
    gate: rule.gate,
    reason: `${label} needs ${rule.needs}; this board reports ${code}.`,
  });
  if (!boardsFor(rule, state.generation).includes(boardId)) return refused(`SR${boardId}`);
  // The board's revision, where the host knows it and the rule turns on it.
  const rev = state.boardRev;
  if (rev == null || !state.generation) return { available: true, gate: null, reason: null };
  const special = state.specialRev ?? 0;
  const code = `SR${boardId}-${rev}-${special}`;
  const minRev = rule.minRevisionByGeneration?.[state.generation]?.[boardId];
  if (minRev !== undefined && rev < minRev) return refused(code);
  const codes = rule.srCodesByGeneration?.[state.generation];
  if (
    codes &&
    !codes.some(
      ([b, r, s]) => b === boardId && (r === null || r === rev) && (s === null || s === special),
    )
  ) {
    return refused(code);
  }
  return { available: true, gate: null, reason: null };
}

/** Everything known about one sensor's rules, for a tooltip. */
export function describeSensorRules(
  key: SensorRuleKey,
  generation?: ShimmerGeneration | null,
): SensorRuleDescription {
  assertRuleKey(key);
  const label = sensorRuleLabel(key, generation);
  const conflicts = sensorConflicts(key);
  const rule = hardwareRuleFor(key);
  const bit = sensorRuleMask(key);

  const lines: string[] = [
    key === 'PPG'
      ? `${label} — derived-sensor bit 0x${DERIVED_PPG_BIT.toString(16).padStart(2, '0')}, ` +
        `on ${PPG_INPUT_KEYS.map((k) => sensorRuleLabel(k, generation)).join(' or ')}`
      : `${label} — bitmap 0x${bit.toString(16).padStart(6, '0')}`,
  ];
  if (conflicts.length) {
    lines.push(
      'Cannot be enabled with: ' +
        conflicts
          .map(
            (c) =>
              sensorRuleLabel(c.key, generation) + (c.firmware ? ' (the firmware unticks it)' : ''),
          )
          .join(', ') +
        '.',
    );
  }
  if (requiresExpansionPower(key)) lines.push('Turns expansion-board power on.');
  if (rule) lines.push(`Needs ${rule.needs}.`);

  return {
    key,
    label,
    bit,
    conflicts: conflicts.map((c) => ({ key: c.key, firmware: c.firmware })),
    requiresExpPower: requiresExpansionPower(key),
    boards: rule ? boardsFor(rule, generation) : null,
    generations: rule?.generations ?? null,
    text: lines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Toggling
// ---------------------------------------------------------------------------

const clearKey = (mask: number, key: SensorRuleKey): number => mask & ~sensorRuleMask(key);

const PPG_DERIVED = BigInt(DERIVED_PPG_BIT);

function assertRuleKey(key: SensorRuleKey): void {
  if (key !== 'EXG' && key !== 'PPG' && !(key in SensorBitmapShimmer3)) {
    throw new RangeError(`Unknown sensor rule key: ${String(key)}`);
  }
}

/**
 * Enable or disable one sensor, correcting whatever that breaks.
 *
 * **The newest choice wins**, which is `ShimmerDevice.sensorMapConflictCheckandCorrect`
 * (:2497-2516): every sensor conflicting with the one just enabled is turned
 * off, unconditionally. There is no "refuse the edit" path in the Java driver
 * and there is none here — a user who ticks a box expects the box to tick, and
 * being told what else changed is friendlier than being told no.
 *
 * The expansion rail follows, by {@link deriveExpPower}.
 *
 * @returns the corrected bitmap, the derived rail, and a sentence per change.
 */
export function applySensorToggle(
  state: SensorRuleState,
  key: SensorRuleKey,
  enabled: boolean,
): SensorToggleResult {
  assertRuleKey(key);
  const changes: SensorRuleChange[] = [];
  let mask = state.enabledSensors;
  let derived = toBigInt(state.derivedSensors);
  let exgOff = false;
  const label = sensorRuleLabel(key, state.generation);
  // The PPG's input, kept when it is already on: the one it is on, else A13.
  const ppgInput: SensorBitmapShimmer3Key =
    PPG_INPUT_KEYS.find((k) => ppgOn(mask, derived) && isOn(mask, k)) ?? PPG_DEFAULT_INPUT;

  if (enabled) {
    for (const c of sensorConflicts(key)) {
      const on =
        c.key === 'EXG'
          ? exgEnabled({ ...state, enabledSensors: mask })
          : keyOn(mask, derived, c.key);
      if (!on) continue;
      if (c.key === 'PPG') {
        // A PPG going off takes its input line and its derived bit with it.
        mask &= ~PPG_INPUT_MASK;
        derived &= ~PPG_DERIVED;
      } else {
        mask = clearKey(mask, c.key);
      }
      if (c.key === 'EXG') exgOff = true;
      const other = sensorRuleLabel(c.key, state.generation);
      changes.push({
        key: c.key,
        from: 1,
        to: 0,
        reason: c.firmware
          ? `${other} unticked — it shares ${c.shares} with ${label}, and the firmware ` +
            'clears it itself on the next write.'
          : `${other} unticked — it cannot be used with ${label} (they share ${c.shares}).`,
      });
    }
  }

  if (key === 'PPG') {
    // ShimmerObject.handleSpecCasesBeforeSetSensorState: the PPG turns its input.
    if (enabled) {
      mask |= SensorBitmapShimmer3[ppgInput];
      derived |= PPG_DERIVED;
    } else {
      if (ppgOn(mask, derived)) mask &= ~SensorBitmapShimmer3[ppgInput];
      derived &= ~PPG_DERIVED;
    }
  } else if (key === 'EXG') {
    // 'EXG' owns no single bit: a host ORs in the width bits its preset chose.
    if (!enabled) {
      mask = clearKey(mask, 'EXG');
      exgOff = true;
    }
  } else if (
    !enabled &&
    PPG_INPUT_KEYS.includes(key as SensorBitmapShimmer3Key) &&
    ppgOn(mask, derived)
  ) {
    // The line under a PPG is the PPG's input, not an ADC channel to turn off.
  } else {
    mask = enabled ? mask | sensorRuleMask(key) : clearKey(mask, key);
  }

  const exgOn = key === 'EXG' ? enabled : exgEnabled({ ...state, enabledSensors: mask });
  const expPower = deriveExpPower(mask, exgOn, state.expPower, derived);
  if (expPower !== (state.expPower ?? null)) {
    changes.push({
      key: 'expPower',
      from: state.expPower ?? 0,
      to: expPower ?? 0,
      reason: expPowerReason(expPower, mask, exgOn, { ...state, derivedSensors: derived }),
    });
  }

  return { enabledSensors: mask, derivedSensors: derived, expPower, exgOff, exgOn, changes };
}

function expPowerReason(
  next: 0 | 1 | null,
  mask: number,
  exgOn: boolean,
  state: SensorRuleState,
): string {
  if (next !== 1) return 'Expansion-board power switched off — nothing enabled needs the rail.';
  const needing = enabledKeys({ ...state, enabledSensors: mask, exgMode: exgOn ? 'on' : 'off' })
    .filter(requiresExpansionPower)
    .map((k) => sensorRuleLabel(k, state.generation));
  let reason = `Expansion-board power switched on — ${needing.join(' and ')} ${
    needing.length > 1 ? 'need' : 'needs'
  } the internal expansion rail.`;
  if (exgOn && state.generation === 'shimmer3r') {
    reason +=
      ' On a Shimmer3R the ExG front end has its own power control, but Consensys sets ' +
      'this bit for ExG on every platform and this matches it.';
  }
  return reason;
}

// ---------------------------------------------------------------------------
// Checking an existing configuration
// ---------------------------------------------------------------------------

/**
 * Priority when an image already breaks a rule and there is no "newest" choice.
 *
 * A configuration read off a device, or loaded from a file, has to be corrected
 * without knowing what the user meant. The order is:
 *
 * 1. For a firmware-enforced pair, the ADC channel loses — that is what the
 *    device itself will do.
 * 2. For a host-enforced ADC pair, the ADC channel loses too, for consistency.
 * 3. When two owners of the expansion connector are both on, keep the one the
 *    fitted board is for. With no board known, keep ExG over GSR over the
 *    bridge amplifier: an ExG mode is the most deliberate choice a host can
 *    have made, since it takes a control of its own.
 */
const CONNECTOR_OWNERS: readonly SensorRuleKey[] = Object.freeze([
  'EXG',
  'SENSOR_GSR',
  'SENSOR_BRIDGE_AMP',
]);

function preferredConnectorOwner(state: SensorRuleState): SensorRuleKey {
  const board = state.boardId;
  if (board != null) {
    for (const key of CONNECTOR_OWNERS) {
      const rule = hardwareRuleFor(key);
      if (rule && boardsFor(rule, state.generation).includes(board)) return key;
    }
  }
  return 'EXG';
}

/**
 * Check a configuration against every rule, and say what the nearest working
 * one would be.
 *
 * Idempotent: checking {@link SensorRuleCheck.derivations} produces no
 * violations.
 */
export function checkSensorRules(state: SensorRuleState): SensorRuleCheck {
  const violations: SensorRuleViolation[] = [];
  const changes: SensorRuleChange[] = [];
  let mask = state.enabledSensors;
  let derived = toBigInt(state.derivedSensors);
  let exgOn = exgEnabled(state);
  let exgOff = false;

  const drop = (key: SensorRuleKey, reason: string) => {
    if (key === 'PPG') {
      // The PPG's input line and derived bit go with it.
      mask &= ~PPG_INPUT_MASK;
      derived &= ~PPG_DERIVED;
    } else {
      mask = clearKey(mask, key);
    }
    if (key === 'EXG') {
      exgOn = false;
      exgOff = true;
    }
    changes.push({ key, from: 1, to: 0, reason });
  };
  const on = (key: SensorRuleKey): boolean => (key === 'EXG' ? exgOn : keyOn(mask, derived, key));

  // --- hardware and generation, first: a sensor the board does not have
  // cannot be part of any other rule's resolution.
  for (const key of enabledKeys(state)) {
    const availability = sensorAvailability(key, state);
    if (availability.available || availability.gate !== 'block') continue;
    const generationRule =
      state.generation && !(hardwareRuleFor(key)?.generations.includes(state.generation) ?? true);
    violations.push({
      kind: generationRule ? 'generation' : 'hardware',
      sensors: [key],
      enforcedBy: 'host',
      message: availability.reason!,
    });
    drop(key, `${sensorRuleLabel(key, state.generation)} unticked — ${availability.reason}`);
  }

  // --- conflicts
  const owner = preferredConnectorOwner(state);
  for (const pair of CONFLICT_PAIRS) {
    if (!on(pair.a) || !on(pair.b)) continue;
    const aLabel = sensorRuleLabel(pair.a, state.generation);
    const bLabel = sensorRuleLabel(pair.b, state.generation);
    violations.push({
      kind: 'conflict',
      sensors: [pair.a, pair.b],
      enforcedBy: pair.firmware ? 'firmware' : 'host',
      message: pair.firmware
        ? `${aLabel} and ${bLabel} both share ${pair.shares}; the firmware will untick ` +
          'one of them at its next configuration write.'
        : `${aLabel} cannot be used with ${bLabel} — they share ${pair.shares}.`,
    });

    // Resolve: an ADC channel loses to a front end; between two front ends the
    // board decides.
    const aIsAdc = INTERNAL_ADC_KEYS.includes(pair.a);
    const bIsAdc = INTERNAL_ADC_KEYS.includes(pair.b);
    if (aIsAdc !== bIsAdc) {
      const loser = aIsAdc ? pair.a : pair.b;
      const keeper = aIsAdc ? pair.b : pair.a;
      drop(
        loser,
        `${sensorRuleLabel(loser, state.generation)} unticked — it shares ${pair.shares} with ` +
          `${sensorRuleLabel(keeper, state.generation)}.`,
      );
    } else {
      /* Two connector owners. The preferred one is kept and the other dropped
         — and when NEITHER is the preferred one (a GSR-plus-bridge image on a
         board that is neither, or with no board known, where the preference is
         ExG) the ranking still has to decide. Taking `pair.b` unless `pair.a`
         is the winner got that backwards: it dropped whichever side the table
         happened to list first, so a GSR + bridge-amplifier image kept the
         bridge amplifier and unticked GSR, the reverse of the documented
         order. */
      const rank = (key: SensorRuleKey): number => {
        const at = CONNECTOR_OWNERS.indexOf(key);
        return at === -1 ? CONNECTOR_OWNERS.length : at;
      };
      const keeper =
        pair.a === owner
          ? pair.a
          : pair.b === owner
            ? pair.b
            : rank(pair.a) <= rank(pair.b)
              ? pair.a
              : pair.b;
      const loser = keeper === pair.a ? pair.b : pair.a;
      drop(
        loser,
        `${sensorRuleLabel(loser, state.generation)} unticked — it cannot be used with ` +
          `${sensorRuleLabel(keeper, state.generation)} (they share ${pair.shares}).`,
      );
    }
  }

  // --- expansion power
  const expPower = deriveExpPower(mask, exgOn, state.expPower, derived);
  const currentExpPower = state.expPower ?? null;
  if (expPower !== currentExpPower) {
    const now: SensorRuleState = {
      ...state,
      enabledSensors: mask,
      derivedSensors: derived,
      exgMode: exgOn ? 'on' : 'off',
    };
    const needing = enabledKeys(now)
      .filter(requiresExpansionPower)
      .map((k) => sensorRuleLabel(k, state.generation));
    if (expPower === 1 && currentExpPower === 0) {
      violations.push({
        kind: 'expPower',
        sensors: needing.length ? enabledKeys(now).filter(requiresExpansionPower) : [],
        enforcedBy: 'host',
        message:
          `${needing.join(' and ')} ${needing.length > 1 ? 'are' : 'is'} enabled but ` +
          'expansion-board power is off: the board will not be powered, and its channels ' +
          'will read nothing.',
      });
    }
    changes.push({
      key: 'expPower',
      from: currentExpPower ?? 0,
      to: expPower ?? 0,
      reason: expPowerReason(expPower, mask, exgOn, now),
    });
  }

  return {
    violations,
    derivations: { enabledSensors: mask, expPower, exgOff, derivedSensors: derived },
    changes,
  };
}

// ---------------------------------------------------------------------------
// An InfoMem image
// ---------------------------------------------------------------------------

/** The fitted hardware, for the rules that read an image. */
export type SensorRuleHardware = Pick<
  SensorRuleState,
  'generation' | 'boardId' | 'boardRev' | 'specialRev'
>;

/**
 * The rule state an InfoMem image holds: its enabled-sensor bitmap (bytes
 * 3-5), its derived-sensor bits (from `layout.idxDerivedSensors0`, the PPG's
 * among them) and its expansion-power bit (ConfigSetupByte3 bit 0), with the
 * hardware the host gives.
 */
export function sensorRuleStateFromImage(
  image: ArrayLike<number>,
  layout: InfoMemLayout,
  hardware: SensorRuleHardware = {},
): SensorRuleState {
  const byte = (at: number) => (image[at] ?? 0) & 0xff;
  const enabledSensors =
    byte(layout.idxSensors0) | (byte(layout.idxSensors1) << 8) | (byte(layout.idxSensors2) << 16);
  let derivedSensors = 0n;
  const derivedAt = [
    layout.idxDerivedSensors0,
    layout.idxDerivedSensors1,
    layout.idxDerivedSensors2,
  ];
  derivedAt.forEach((at, i) => {
    // An offset of 0 means the firmware has no such byte.
    if (at > 0) derivedSensors |= BigInt(byte(at)) << BigInt(8 * i);
  });
  const expPower = ((byte(layout.idxConfigSetupByte3) >> BIT_SHIFT.EXP_POWER) & 1) as 0 | 1;
  return { ...hardware, enabledSensors, derivedSensors, expPower };
}

/**
 * Re-derive the expansion-power bit of an image, in place (DEV-1799), as the
 * Java driver does at every configuration write
 * (`ShimmerDevice.checkIfInternalExpBrdPowerIsNeeded`): on while GSR, the
 * bridge amplifier, ExG or the GSR+ board's PPG is on; left as it is while
 * only an internal ADC line is, which may be wired to something that needs it;
 * otherwise off.
 *
 * A host calls it before it writes, as it calls `applyTcxoRule`, so that an
 * edit made anywhere (a sensor ticked, an ExG mode chosen, a board's sensors
 * read back) leaves the rail as the Java driver and shimmer-host-core would.
 *
 * With `hardware` given, only the sensors the board carries count, as the
 * driver turns the others off before it decides; without it, every enabled
 * sensor does.
 *
 * @returns the offset of ConfigSetupByte3 if the bit changed, else empty
 */
export function applyExpansionPowerRule(
  image: Uint8Array,
  layout: InfoMemLayout,
  hardware?: SensorRuleHardware,
): number[] {
  const state = sensorRuleStateFromImage(image, layout, hardware ?? {});
  let mask = state.enabledSensors;
  let derived = toBigInt(state.derivedSensors);
  let exgOn = exgEnabled(state);
  if (hardware) {
    for (const key of enabledKeys(state)) {
      const a = sensorAvailability(key, state);
      if (a.available || a.gate !== 'block') continue;
      if (key === 'EXG') exgOn = false;
      else if (key === 'PPG') {
        mask &= ~PPG_INPUT_MASK;
        derived &= ~PPG_DERIVED;
      } else mask = clearKey(mask, key);
    }
  }
  const next = deriveExpPower(mask, exgOn, state.expPower, derived);
  if (next === null || next === state.expPower) return [];
  const at = layout.idxConfigSetupByte3;
  const bit = 1 << BIT_SHIFT.EXP_POWER;
  image[at] = (next ? image[at] | bit : image[at] & ~bit) & 0xff;
  return [at];
}
