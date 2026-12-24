import { OP_IDX, OP_CONFIG_VERSION_V9 } from './constants.js';
import { compareVerisenseFirmwareVersion, type VerisenseFirmwareVersion } from './protocolUtils.js';
import {
  getVerisenseHardwareRevision,
  getVerisenseHardwareSensorSupport,
  isVerisenseSecondGenerationHardware,
  type VerisenseHardwareRevisionSource,
  type VerisenseHardwareSensorSupport,
} from './hardwareModels.js';
import { verisenseHubPpgChannels, verisensePpgFwControlActive } from './hubPpg.js';

export type VerisenseOperationalFieldKind =
  'bit' | 'u8' | 'u16' | 'u32' | 'inactiveResume' | 'inactiveMinutes';

export type VerisenseOperationalFieldOption = readonly [number, string];

export interface VerisenseOperationalFieldDefinition {
  readonly key: string;
  readonly label: string;
  readonly desc: string;
  readonly kind: VerisenseOperationalFieldKind;
  readonly index: number;
  readonly shift?: number;
  readonly width?: number;
  readonly min?: number;
  readonly max?: number;
  readonly options?: readonly VerisenseOperationalFieldOption[];
}
export const VERISENSE_OPERATIONAL_FIELD_SCHEMA = [
  // GEN_CFG_0
  {
    key: 'BLUETOOTH_EN',
    label: 'Bluetooth',
    desc: 'Enable BLE',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_0,
    shift: 4,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'USB_EN',
    label: 'USB',
    desc: 'Enable USB interface',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_0,
    shift: 3,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  // GEN_CFG_0 bit 2 is unused (was PRIORITISE_LONG_TERM_FLASH, removed in
  // DEV-806): never used and never read by the firmware. The bit is left unused
  // in the byte layout (free to repurpose); older configs that set it are simply
  // ignored.
  {
    key: 'DEVICE_EN',
    label: 'Device',
    desc: 'Master device enable',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_0,
    shift: 1,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'RECORDING_EN',
    label: 'Recording',
    desc: 'Enable recording',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_0,
    shift: 0,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },

  // GEN_CFG_1
  {
    key: 'DATA_COMPRESSION_MODE',
    label: 'Data Compression',
    desc: '0: Off, 1: ZLIB (future), 2: XZ (future), 3: Reserved',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_1,
    shift: 0,
    width: 2,
    options: [
      [0, 'Off'],
      [1, 'ZLIB (future)'],
      [2, 'XZ (future)'],
      [3, 'Reserved'],
    ],
  },

  // GEN_CFG_2/3
  {
    key: 'HR_PPG_CHANNEL',
    label: 'HR PPG Channel',
    desc: 'Default HR channel',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_2,
    shift: 6,
    width: 2,
    options: [
      [0, 'IR'],
      [1, 'RED'],
      [2, 'GREEN'],
      [3, 'BLUE'],
    ],
  },
  {
    key: 'STEP_COUNT_EN',
    label: 'Step Counter',
    desc: 'Enable step counter',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_2,
    shift: 5,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'PENDING_EVENTS_SCHEDULER_DISABLED',
    label: 'Pending Events Scheduler',
    desc: 'Enable/disable pending events scheduler',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_2,
    shift: 4,
    width: 1,
    options: [
      [0, 'Enabled'],
      [1, 'Disabled'],
    ],
  },
  {
    key: 'LOW_BATT_AUTO_STOP_DISABLED',
    label: 'Low-Power Auto-Stop',
    desc: 'Stop recording and BLE data transfers when the battery drops below the low-power threshold. Disabling keeps the device recording until the battery is exhausted, at the risk of data loss from brown-out.',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_2,
    shift: 3,
    width: 1,
    options: [
      [0, 'Enabled'],
      [1, 'Disabled'],
    ],
  },
  {
    key: 'BATT_TYPE',
    label: 'Battery Type',
    desc: 'Battery chemistry (replaceable-battery models only; Zinc-Air is legacy — new configurations should use NiMH). Models with a permanently attached LiPo (SR62, SR61.5+, SR68.9+) ignore this setting — the firmware forces LiPo (see isVerisenseLipoBatteryHardware).',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_2,
    shift: 0,
    width: 1,
    options: [
      [0, 'Zinc-Air'],
      [1, 'NiMH'],
    ],
  },
  // GEN_CFG_3 bit 7 (DEV-1624). The firmware acts on it only on a
  // second-generation Pulse+ from 2.02.000, with a green, IR or red channel
  // enabled and ALGO_HUB_EN clear: see verisensePpgFwControlActive (hubPpg.ts).
  {
    key: 'PPG_FW_CONTROL',
    label: 'PPG Run by Firmware',
    desc:
      'Pulse+ (SR68-9/10), firmware 2.02.000 or later: the firmware runs the PPG itself, ' +
      'with no hub algorithm, using PPG MA Default, the two PPG MA Max fields, PPG AGC ' +
      'Target %, PPG MA LED Pilot and Proximity/AGC Mode (a 0 there is used as 0). Runs at ' +
      'PPG Sample Rate / PPG Sample Averaging, up to 200 Hz: a faster setting runs at a ' +
      'lower Sample Rate. No heart rate or SpO2. Needs a green, IR or red channel. Ignored ' +
      'while Algorithm Hub is on, and by earlier firmware',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_3,
    shift: 7,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  // GEN_CFG_3 bit 6 (DEV-1629). Was PPG_VIA_HUB, reserved from 2.01.000 and
  // never written by a released host. The firmware acts on it only on a
  // second-generation Pulse+ from 2.02.000, with a green, IR or red channel
  // enabled: see verisensePpgBothPdsActive (hubPpg.ts).
  {
    key: 'PPG_BOTH_PDS',
    label: 'PPG Both Photodiodes',
    desc:
      'Pulse+ (SR68-9/10), firmware 2.02.000 or later: record both photodiodes of each ' +
      'enabled PPG colour, six values a sample with all three instead of three: green on ' +
      'PD1 and PD3, IR and red on PD2 and PD1. The second of each is not gain-regulated and ' +
      'can read full scale. With the hub algorithm or the firmware-run PPG, at either rate. ' +
      'Ignored by earlier firmware',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_3,
    shift: 6,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'MAG_EN',
    label: 'Magnetometer',
    desc: 'Enable LIS2MDL magnetometer (second-generation hardware)',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_3,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LED_MODE',
    label: 'LED Mode',
    desc: '0 Off, 1 On, 2 Low-power',
    kind: 'bit',
    index: OP_IDX.GEN_CFG_3,
    shift: 0,
    width: 2,
    options: [
      [0, 'Off'],
      [1, 'On'],
      [2, 'Low-power'],
      [3, 'Reserved'],
    ],
  },

  // ACCEL1
  {
    key: 'ODR',
    label: 'Accel1 ODR',
    desc: 'Accel1 sampling rate mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_0,
    shift: 4,
    width: 4,
    options: [
      [0, 'Power-down'],
      [1, '12.5/1.6 Hz'],
      [2, '12.5 Hz'],
      [3, '25 Hz'],
      [4, '50 Hz'],
      [5, '100 Hz'],
      [6, '200 Hz'],
      [7, '400/200 Hz'],
      [8, '800/200 Hz'],
      [9, '1600/200 Hz'],
    ],
  },
  {
    key: 'MODE',
    label: 'Accel1 Mode',
    desc: 'Operating mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_0,
    shift: 2,
    width: 2,
    options: [
      [0, 'Low-Power'],
      [1, 'High-Performance'],
      [2, 'Single conversion'],
      [3, 'Reserved'],
    ],
  },
  {
    key: 'LP_MODE',
    label: 'Accel1 LP Mode',
    desc: 'Low-power sub-mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_0,
    shift: 0,
    width: 2,
    options: [
      [0, 'LP1'],
      [1, 'LP2'],
      [2, 'LP3'],
      [3, 'LP4'],
    ],
  },
  {
    key: 'BW_FILT',
    label: 'Accel1 BW Filter',
    desc: '00 ODR/2, 01 ODR/4, 10 ODR/10, 11 ODR/20',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_1,
    shift: 6,
    width: 2,
    options: [
      [0, 'ODR/2'],
      [1, 'ODR/4'],
      [2, 'ODR/10'],
      [3, 'ODR/20'],
    ],
  },
  {
    key: 'FS',
    label: 'Accel1 Range',
    desc: 'Full-scale range',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_1,
    shift: 4,
    width: 2,
    options: [
      [0, '+-2g'],
      [1, '+-4g'],
      [2, '+-8g'],
      [3, '+-16g'],
    ],
  },
  {
    key: 'FDS',
    label: 'Accel1 FDS',
    desc: 'Filtered data selection',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_1,
    shift: 3,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LOW_NOISE',
    label: 'Accel1 Low Noise',
    desc: 'Low-noise mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_1,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'HP_REF_MODE',
    label: 'Accel1 HP Ref Mode',
    desc: 'High-pass reference mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_2,
    shift: 1,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'FMode',
    label: 'Accel1 FIFO Mode',
    desc: 'LIS2DW12 FIFO mode',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_3,
    shift: 5,
    width: 3,
    options: [
      [0, 'Bypass'],
      [1, 'FIFO'],
      [2, 'Reserved'],
      [3, 'Continuous-to-FIFO'],
      [4, 'Bypass-to-Continuous'],
      [5, 'Reserved'],
      [6, 'Continuous'],
      [7, 'Reserved'],
    ],
  },
  {
    key: 'FTH',
    label: 'Accel1 FIFO Threshold',
    desc: '5-bit threshold (0-31)',
    kind: 'bit',
    index: OP_IDX.ACCEL1_CFG_3,
    shift: 0,
    width: 5,
    min: 0,
    max: 31,
  },

  // ACCEL2/GYRO
  {
    key: 'FTH_LSB',
    label: 'LSM FIFO Threshold LSB',
    desc: 'Lower 8 bits of LSM FIFO threshold',
    kind: 'u8',
    index: OP_IDX.GYRO_ACCEL2_CFG_0,
    min: 0,
    max: 255,
  },
  {
    key: 'TIMER_PEDO_FIFDO_EN',
    label: 'Timer/Pedo FIFO Dataset',
    desc: 'Include step/timestamp as 4th dataset',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_1,
    shift: 7,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'TIMER_PEDO_FIFO_DRDY',
    label: 'Timer/Pedo FIFO DRDY',
    desc: '0 write by DRDY, 1 disable write at each step',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_1,
    shift: 6,
    width: 1,
    options: [
      [0, 'DRDY'],
      [1, 'Step detect'],
    ],
  },
  {
    key: 'FTH_MSB',
    label: 'LSM FIFO Threshold MSB',
    desc: 'Upper 4 bits of LSM FIFO threshold',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_1,
    shift: 0,
    width: 4,
    min: 0,
    max: 15,
  },
  {
    key: 'DEC_FIFO_GYRO',
    label: 'Gyro FIFO Decimation',
    desc: 'Decimation factor for gyro',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_2,
    shift: 3,
    width: 3,
    options: [
      [0, 'Not in FIFO'],
      [1, 'No decimation'],
      [2, 'x2'],
      [3, 'x3'],
      [4, 'x4'],
      [5, 'x8'],
      [6, 'x16'],
      [7, 'x32'],
    ],
  },
  {
    key: 'DEC_FIFO_XL',
    label: 'Accel2 FIFO Decimation',
    desc: 'Decimation factor for accel2',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_2,
    shift: 0,
    width: 3,
    options: [
      [0, 'Not in FIFO'],
      [1, 'No decimation'],
      [2, 'x2'],
      [3, 'x3'],
      [4, 'x4'],
      [5, 'x8'],
      [6, 'x16'],
      [7, 'x32'],
    ],
  },
  {
    key: 'ODR_FIFO',
    label: 'LSM FIFO ODR',
    desc: 'FIFO sampling rate',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_3,
    shift: 3,
    width: 4,
    options: [
      [0, 'Disabled'],
      [1, '12.5 Hz'],
      [2, '26 Hz'],
      [3, '52 Hz'],
      [4, '104 Hz'],
      [5, '208 Hz'],
      [6, '416 Hz'],
      [7, '833 Hz'],
      [8, '1.66 kHz'],
      [9, '3.33 kHz'],
      [10, '6.66 kHz'],
    ],
  },
  {
    key: 'FIFO_MODE',
    label: 'LSM FIFO Mode',
    desc: 'FIFO behavior',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_3,
    shift: 0,
    width: 3,
    options: [
      [0, 'Bypass'],
      [1, 'FIFO'],
      [2, 'Reserved'],
      [3, 'Continuous-to-FIFO'],
      [4, 'Bypass-to-Continuous'],
      [5, 'Reserved'],
      [6, 'Continuous'],
      [7, 'Reserved'],
    ],
  },
  {
    key: 'ODR_XL',
    label: 'Accel2 ODR',
    desc: 'Accel2 sampling rate',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_4,
    shift: 4,
    width: 4,
    options: [
      [0, 'Power-down'],
      [1, '12.5 Hz'],
      [2, '26 Hz'],
      [3, '52 Hz'],
      [4, '104 Hz'],
      [5, '208 Hz'],
      [6, '416 Hz'],
      [7, '833 Hz'],
      [8, '1.66 kHz'],
      [9, '3.33 kHz'],
      [10, '6.66 kHz'],
    ],
  },
  {
    key: 'FS_XL',
    label: 'Accel2 Range',
    desc: '00 +-2g, 01 +-16g, 10 +-4g, 11 +-8g',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_4,
    shift: 2,
    width: 2,
    options: [
      [0, '+-2g'],
      [1, '+-16g'],
      [2, '+-4g'],
      [3, '+-8g'],
    ],
  },
  {
    key: 'BW_XL',
    label: 'Accel2 BW',
    desc: 'Anti-alias filter bandwidth',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_4,
    shift: 0,
    width: 2,
    options: [
      [0, '400 Hz'],
      [1, '200 Hz'],
      [2, '100 Hz'],
      [3, '50 Hz'],
    ],
  },
  {
    key: 'ODR_G',
    label: 'Gyro ODR',
    desc: 'Gyro sampling rate',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_5,
    shift: 4,
    width: 4,
    options: [
      [0, 'Power-down'],
      [1, '12.5 Hz'],
      [2, '26 Hz'],
      [3, '52 Hz'],
      [4, '104 Hz'],
      [5, '208 Hz'],
      [6, '416 Hz'],
      [7, '833 Hz'],
      [8, '1.66 kHz'],
    ],
  },
  {
    key: 'FS_G',
    label: 'Gyro Range',
    desc: 'Gyro full-scale',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_5,
    shift: 2,
    width: 2,
    options: [
      [0, '250 dps'],
      [1, '500 dps'],
      [2, '1000 dps'],
      [3, '2000 dps'],
    ],
  },
  {
    key: 'FS_125',
    label: 'Gyro 125 dps',
    desc: 'Enable 125 dps full-scale',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_5,
    shift: 1,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'G_HM_MODE',
    label: 'Gyro High-Performance Mode',
    desc: '0 HP enabled, 1 HP disabled',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_6,
    shift: 7,
    width: 1,
    options: [
      [0, 'Enabled'],
      [1, 'Disabled'],
    ],
  },
  {
    key: 'HP_G_EN',
    label: 'Gyro HPF',
    desc: 'Gyro high-pass filter',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_6,
    shift: 6,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'HPCF_G',
    label: 'Gyro HPF Cutoff',
    desc: 'Gyro HPF cutoff frequency',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_6,
    shift: 4,
    width: 2,
    options: [
      [0, '0.0081 Hz'],
      [1, '0.0324 Hz'],
      [2, '2.07 Hz'],
      [3, '16.32 Hz'],
    ],
  },
  {
    key: 'HP_G_RST',
    label: 'Gyro HPF Reset',
    desc: 'Reset digital HPF',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_6,
    shift: 3,
    width: 1,
    options: [
      [0, 'Off'],
      [1, 'On'],
    ],
  },
  {
    key: 'ROUNDING_STATUS',
    label: 'Rounding Status',
    desc: 'Source register rounding',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_6,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LPF2_XL_EN',
    label: 'Accel2 LPF2',
    desc: 'LPF2 selection',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_7,
    shift: 7,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'HPCF_XL',
    label: 'Accel2 HP/Slope Cutoff',
    desc: 'HPCF_XL bits',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_7,
    shift: 5,
    width: 2,
    min: 0,
    max: 3,
  },
  {
    key: 'HP_SLOPE_XL_EN',
    label: 'Accel2 HP/Slope Enable',
    desc: 'HP/slope filter selection',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_7,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LOW_PASS_ON_6D',
    label: 'Low-pass on 6D',
    desc: 'Low-pass filter on 6D function',
    kind: 'bit',
    index: OP_IDX.GYRO_ACCEL2_CFG_7,
    shift: 0,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },

  // LSM6DSV explicit host fields (bytes 18..20)
  {
    key: 'LSM6DSV_ODR_XL',
    label: 'LSM6DSV Accel ODR',
    desc: 'Accel ODR (LSM6DSV ODR_XL datasheet register value). 1.875 Hz is a low-power rate only, and 7.5 Hz and 480 Hz up are high-performance only (datasheet DS13476 Table 51). A rate the Accel Mode does not have runs at the nearest one it does (checkVerisenseLsm6dsvConfig).',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_0,
    shift: 0,
    width: 4,
    options: [
      [0, 'Off'],
      [1, '1.875 Hz (low-power only)'],
      [2, '7.5 Hz (high-performance only)'],
      [3, '15 Hz'],
      [4, '30 Hz'],
      [5, '60 Hz'],
      [6, '120 Hz'],
      [7, '240 Hz'],
      [8, '480 Hz (high-performance only)'],
      [9, '960 Hz (high-performance only)'],
      [10, '1920 Hz (high-performance only)'],
      [11, '3840 Hz (high-performance only)'],
      [12, '7680 Hz (high-performance only)'],
    ],
  },
  {
    // DEV-1638. Byte 18 bits 7..6 were unused and 0, so an older config, and
    // firmware before VERISENSE_LSM6DSV_OP_MODES_MIN_FW, run high-performance.
    key: 'LSM6DSV_OP_MODE_XL',
    label: 'LSM6DSV Accel Mode',
    desc: 'Accel operating mode. Low-power modes average 2, 4 or 8 samples and have only 1.875, 15, 30, 60, 120 and 240 Hz. Firmware before 2.02.000 ignores this and runs high-performance.',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_0,
    shift: 6,
    width: 2,
    options: [
      [0, 'High-performance'],
      [1, 'Low-power 1 (2 samples averaged)'],
      [2, 'Low-power 2 (4 samples averaged)'],
      [3, 'Low-power 3 (8 samples averaged)'],
    ],
  },
  {
    key: 'LSM6DSV_FS_XL',
    label: 'LSM6DSV Accel Range',
    desc: 'Second-gen accel range code',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_0,
    shift: 4,
    width: 2,
    options: [
      [0, '+-2g'],
      [1, '+-4g'],
      [2, '+-8g'],
      [3, '+-16g'],
    ],
  },
  {
    key: 'LSM6DSV_ODR_G',
    label: 'LSM6DSV Gyro ODR',
    desc: 'Gyro ODR (LSM6DSV ODR_G datasheet register value). The gyro has no 1.875 Hz: code 1 is reserved (datasheet DS13476 Table 54). 480 Hz up are high-performance only.',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_1,
    shift: 0,
    width: 4,
    options: [
      [0, 'Off'],
      [2, '7.5 Hz'],
      [3, '15 Hz'],
      [4, '30 Hz'],
      [5, '60 Hz'],
      [6, '120 Hz'],
      [7, '240 Hz'],
      [8, '480 Hz (high-performance only)'],
      [9, '960 Hz (high-performance only)'],
      [10, '1920 Hz (high-performance only)'],
      [11, '3840 Hz (high-performance only)'],
      [12, '7680 Hz (high-performance only)'],
    ],
  },
  {
    key: 'LSM6DSV_FS_G',
    label: 'LSM6DSV Gyro Range',
    desc: 'Gyro range (LSM6DSV FS_G datasheet register value)',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_1,
    shift: 4,
    width: 4,
    options: [
      [0, '125 dps'],
      [1, '250 dps'],
      [2, '500 dps'],
      [3, '1000 dps'],
      [4, '2000 dps'],
    ],
  },
  {
    key: 'LIS2MDL_ODR',
    label: 'Mag Output Rate',
    desc: 'Magnetometer output (sensor-hub) rate. Firmware derives the LIS2MDL ODR to keep a fresh sample available. Bounded by the accel/gyro ODR (the sensor-hub trigger).',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_2,
    shift: 0,
    width: 2,
    options: [
      [0, '15 Hz (LIS2MDL 20 Hz)'],
      [1, '30 Hz (LIS2MDL 50 Hz)'],
      [2, '60 Hz (LIS2MDL 100 Hz)'],
      [3, '120 Hz (LIS2MDL 100 Hz)'],
    ],
  },
  {
    // DEV-1638. Byte 20 bit 2 was unused and 0.
    key: 'LSM6DSV_OP_MODE_G',
    label: 'LSM6DSV Gyro Mode',
    desc: 'Gyro operating mode. Low-power has 7.5 to 240 Hz only. Firmware before 2.02.000 ignores this and runs high-performance.',
    kind: 'bit',
    index: OP_IDX.LSM6DSV_CFG_2,
    shift: 2,
    width: 1,
    options: [
      [0, 'High-performance'],
      [1, 'Low-power'],
    ],
  },

  // Timing and BLE scheduler
  {
    key: 'START_TIME',
    label: 'Start Time',
    desc: '32-bit start time',
    kind: 'u32',
    index: OP_IDX.START_TIME,
    min: 0,
    max: 4294967295,
  },
  {
    key: 'END_TIME',
    label: 'End Time',
    desc: '32-bit end time',
    kind: 'u32',
    index: OP_IDX.END_TIME,
    min: 0,
    max: 4294967295,
  },
  {
    key: 'INACTIVE_TIMEOUT_MINUTES',
    label: 'Inactive Timeout (minutes, 0 = off)',
    desc:
      'Minutes the device must be completely stationary before it stops recording (1-63; 0 = stationary detection off, record regardless of movement). ' +
      'CAUTION: with "Resume Rec On Activity" disabled, hitting this timeout also turns Logging OFF in the stored config - the device will not record again until it is reconfigured.',
    kind: 'inactiveMinutes',
    index: OP_IDX.INACTIVE_TIMEOUT,
    min: 0,
    max: 63,
  },
  {
    key: 'RESUME_REC_ON_ACTIVITY',
    label: 'Resume Rec On Activity',
    desc:
      'Enabled: recording pauses at the inactive timeout and automatically resumes when movement is detected. ' +
      'Disabled: hitting the timeout stops recording permanently and turns Logging off in the stored config. ' +
      'Only has an effect when Logging is enabled and the inactive timeout is above 0.',
    kind: 'inactiveResume',
    index: OP_IDX.INACTIVE_TIMEOUT,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'BLE_CONNECTION_TRIES_PER_DAY',
    label: 'Connection Attempts per Wake',
    desc: 'Number of connection attempts the device makes each time a sync window opens (applies to all schedules).',
    kind: 'u8',
    index: OP_IDX.BLE_RETRY_COUNT,
    min: 0,
    max: 255,
  },
  {
    key: 'BLE_TX_POWER',
    label: 'BLE TX Power',
    desc: 'Radio TX power',
    kind: 'u8',
    index: OP_IDX.BLE_TX_POWER,
    options: [
      [0x08, '+8 dBm'],
      [0x07, '+7 dBm'],
      [0x06, '+6 dBm'],
      [0x05, '+5 dBm'],
      [0x04, '+4 dBm'],
      [0x03, '+3 dBm'],
      [0x02, '+2 dBm'],
      [0x00, '+0 dBm'],
      [0xfc, '-4 dBm'],
      [0xf8, '-8 dBm'],
      [0xf4, '-12 dBm'],
      [0xf0, '-16 dBm'],
      [0xec, '-20 dBm'],
      [0xd8, '-40 dBm'],
    ],
  },
  {
    key: 'BLE_DATA_TRANS_WKUP_INT_HOURS',
    label: 'Data Transfer Wake Interval (hrs)',
    desc: 'How often the data-transfer sync runs: 0 = off, 24 = once daily at the sync time, 1–23 = every N hours.',
    kind: 'u8',
    index: OP_IDX.BLE_DATA_TRANS_WKUP_INT_HRS,
    min: 0,
    max: 24,
  },
  {
    key: 'BLE_DATA_TRANS_WKUP_TIME',
    label: 'Data Transfer Sync Time',
    desc: 'Time of day for the data-transfer sync (minutes since midnight, 0–1439).',
    kind: 'u16',
    index: OP_IDX.BLE_DATA_TRANS_WKUP_TIME,
    min: 0,
    max: 1439,
  },
  {
    key: 'BLE_DATA_TRANS_WKUP_DUR',
    label: 'Data Transfer Active Duration (minutes)',
    desc: 'Minutes Bluetooth stays active during the data-transfer sync window.',
    kind: 'u8',
    index: OP_IDX.BLE_DATA_TRANS_WKUP_DUR,
    min: 0,
    max: 255,
  },
  {
    key: 'BLE_DATA_TRANS_RETRY_INT',
    label: 'Data Transfer Retry Interval (minutes)',
    desc: 'Minutes between connection attempts within the data-transfer sync window.',
    kind: 'u16',
    index: OP_IDX.BLE_DATA_TRANS_RETRY_INT,
    min: 0,
    max: 1439,
  },
  {
    key: 'BLE_STATUS_WKUP_INT_HOURS',
    label: 'Status Wake Interval (hrs)',
    desc: 'How often the status sync runs: 0 = off, 24 = once daily at the sync time, 1–23 = every N hours.',
    kind: 'u8',
    index: OP_IDX.BLE_STATUS_WKUP_INT_HRS,
    min: 0,
    max: 24,
  },
  {
    key: 'BLE_STATUS_WKUP_TIME',
    label: 'Status Sync Time',
    desc: 'Time of day for the status sync (minutes since midnight, 0–1439).',
    kind: 'u16',
    index: OP_IDX.BLE_STATUS_WKUP_TIME,
    min: 0,
    max: 1439,
  },
  {
    key: 'BLE_STATUS_WKUP_DUR',
    label: 'Status Active Duration (minutes)',
    desc: 'Minutes Bluetooth stays active during the status sync window.',
    kind: 'u8',
    index: OP_IDX.BLE_STATUS_WKUP_DUR,
    min: 0,
    max: 255,
  },
  {
    key: 'BLE_STATUS_RETRY_INT',
    label: 'Status Retry Interval (minutes)',
    desc: 'Minutes between connection attempts within the status sync window.',
    kind: 'u16',
    index: OP_IDX.BLE_STATUS_RETRY_INT,
    min: 0,
    max: 1439,
  },
  {
    key: 'BLE_RTC_SYNC_WKUP_INT_HOURS',
    label: 'Time Sync Wake Interval (hrs)',
    desc: 'How often the time (RTC) sync runs: 0 = off, 24 = once daily at the sync time, 1–23 = every N hours.',
    kind: 'u8',
    index: OP_IDX.BLE_RTC_SYNC_WKUP_INT_HRS,
    min: 0,
    max: 24,
  },
  {
    key: 'BLE_RTC_SYNC_WKUP_TIME',
    label: 'Time Sync Time',
    desc: 'Time of day for the time (RTC) sync (minutes since midnight, 0–1439).',
    kind: 'u16',
    index: OP_IDX.BLE_RTC_SYNC_WKUP_TIME,
    min: 0,
    max: 1439,
  },
  {
    key: 'BLE_RTC_SYNC_WKUP_DUR',
    label: 'Time Sync Active Duration (minutes)',
    desc: 'Minutes Bluetooth stays active during the time (RTC) sync window.',
    kind: 'u8',
    index: OP_IDX.BLE_RTC_SYNC_WKUP_DUR,
    min: 0,
    max: 255,
  },
  {
    key: 'BLE_RTC_SYNC_RETRY_INT',
    label: 'Time Sync Retry Interval (minutes)',
    desc: 'Minutes between connection attempts within the time (RTC) sync window.',
    kind: 'u16',
    index: OP_IDX.BLE_RTC_SYNC_RETRY_INT,
    min: 0,
    max: 1439,
  },

  // ADC/PPG
  {
    key: 'ADC_SAMPLE_RATE',
    label: 'ADC Sample Rate',
    desc: 'ADC sample rate code',
    kind: 'bit',
    index: OP_IDX.ADC_CHANNEL_SETTINGS_0,
    shift: 0,
    width: 6,
    options: [
      [0, 'Off'],
      [1, '32768.0 Hz'],
      [2, '16384.0 Hz'],
      [3, '8192.0 Hz'],
      [4, '6553.6 Hz'],
      [5, '4096.0 Hz'],
      [6, '3276.8 Hz'],
      [7, '2048.0 Hz'],
      [8, '1638.4 Hz'],
      [9, '1310.72 Hz'],
      [10, '1024.0 Hz'],
      [11, '819.2 Hz'],
      [12, '655.36 Hz'],
      [13, '512.0 Hz'],
      [14, '409.6 Hz'],
      [15, '327.68 Hz'],
      [16, '256.0 Hz'],
      [17, '204.8 Hz'],
      [18, '163.84 Hz'],
      [19, '128.0 Hz'],
      [20, '102.4 Hz'],
      [21, '81.92 Hz'],
      [22, '64.0 Hz'],
      [23, '51.2 Hz'],
      [24, '40.96 Hz'],
      [25, '32.0 Hz'],
      [26, '25.6 Hz'],
      [27, '20.48 Hz'],
      [28, '16.0 Hz'],
      [29, '12.8 Hz'],
      [30, '10.24 Hz'],
      [31, '8.0 Hz'],
      [32, '6.4 Hz'],
      [33, '5.12 Hz'],
      [34, '4.0 Hz'],
      [35, '3.2 Hz'],
      [36, '2.56 Hz'],
      [37, '2.0 Hz'],
      [38, '1.6 Hz'],
      [39, '1.28 Hz'],
      [40, '1.0 Hz'],
      [41, '0.8 Hz'],
      [42, '0.64 Hz'],
    ],
  },
  {
    key: 'ADC_OVERSAMPLE_RATE',
    label: 'ADC Oversample',
    desc: 'ADC oversampling',
    kind: 'bit',
    index: OP_IDX.ADC_CHANNEL_SETTINGS_1,
    shift: 4,
    width: 4,
    options: [
      [0, 'Disabled'],
      [1, '2x'],
      [2, '4x'],
      [3, '8x'],
      [4, '16x'],
      [5, '32x'],
      [6, '64x'],
      [7, '128x'],
      [8, '256x'],
    ],
  },
  {
    key: 'GSR_RANGE_SETTING',
    label: 'GSR Range',
    desc: 'Selectable GSR range setting',
    kind: 'bit',
    index: OP_IDX.ADC_CHANNEL_SETTINGS_1,
    shift: 0,
    width: 3,
    options: [
      [0, 'Range 0 (8k-63k or 125uS-15.87uS)'],
      [1, 'Range 1 (63k-220k or 15.87uS-4.5uS)'],
      [2, 'Range 2 (220k-680k or 4.5uS-1.47uS)'],
      [3, 'Range 3 (680k-4.7M or 1.47uS-0.21uS)'],
      [4, 'Auto-Range'],
    ],
  },
  {
    key: 'ADAPTIVE_SCHEDULER_FAILCOUNT_MAX',
    label: 'Fallback Trigger (missed syncs)',
    desc: 'Consecutive missed sync windows before the adaptive fallback turns on and starts retrying more often. Typical 2–3. 0 disables the fallback.',
    kind: 'u8',
    // Max is the full u8 range: the firmware disabled sentinel is 0xFF, and the
    // encoder clamps to max — a tighter cap would corrupt a disabled config.
    index: OP_IDX.ADAPTIVE_SCHEDULER_FAILCOUNT_MAX,
    min: 0,
    max: 255,
  },
  {
    key: 'ADAPTIVE_SCHEDULER_INTERVAL',
    label: 'Fallback Retry Interval (minutes)',
    desc: 'Once the fallback is on, minutes between extra BLE retry wakes. Typical ≈426 (about 7 hours). 0 (or 65535) disables the fallback.',
    kind: 'u16',
    // Max is the full u16 range: the firmware disabled sentinel is 0xFFFF, and
    // the encoder clamps to max — a tighter cap would corrupt a disabled config.
    index: OP_IDX.ADAPTIVE_SCHEDULER_INT,
    min: 0,
    max: 65535,
  },
  {
    key: 'PPG_REC_DUR_SECS',
    label: 'PPG Record Duration (s)',
    desc: '0 = always on',
    kind: 'u16',
    index: OP_IDX.PPG_REC_DUR_SECS_LSB,
    min: 0,
    max: 65535,
  },
  {
    key: 'PPG_REC_INT_MINS',
    label: 'PPG Record Interval (minutes)',
    desc: '0 = always on',
    kind: 'u16',
    index: OP_IDX.PPG_REC_INT_MINS_LSB,
    min: 0,
    max: 65535,
  },
  {
    key: 'SMP_AVE',
    label: 'PPG Sample Averaging',
    desc:
      'FIFO sample averaging. With PPG Run by Firmware the PPG rate is PPG Sample Rate ' +
      'divided by this, up to 200 Hz',
    kind: 'bit',
    index: OP_IDX.PPG_FIFO_CONFIG,
    shift: 5,
    width: 3,
    options: [
      [0, '1'],
      [1, '2'],
      [2, '4'],
      [3, '8'],
      [4, '16'],
      [5, '32'],
      [6, '32'],
      [7, '32'],
    ],
  },
  {
    key: 'PPG_ADC_RGE',
    label: 'PPG ADC Range',
    desc: 'ADC range / full-scale',
    kind: 'bit',
    index: OP_IDX.PPG_MODE_CONFIG2,
    shift: 5,
    width: 2,
    options: [
      [0, '7.8125 / 4096'],
      [1, '15.625 / 8192'],
      [2, '31.25 / 16384'],
      [3, '62.5 / 32768'],
    ],
  },
  {
    key: 'PPG_SR',
    label: 'PPG Sample Rate',
    desc:
      'PPG sample rate. With PPG Run by Firmware the PPG rate is this divided by PPG ' +
      'Sample Averaging, up to 200 Hz: a faster pair runs at a lower Sample Rate',
    kind: 'bit',
    index: OP_IDX.PPG_MODE_CONFIG2,
    shift: 2,
    width: 3,
    options: [
      [0, '50 Hz'],
      [1, '100 Hz'],
      [2, '200 Hz'],
      [3, '400 Hz'],
      [4, '800 Hz'],
      [5, '1000 Hz'],
      [6, '1600 Hz'],
      [7, '3200 Hz'],
    ],
  },
  {
    key: 'PPG_LED_PW',
    label: 'PPG LED Pulse Width',
    desc: '50/100/200/400 us',
    kind: 'bit',
    index: OP_IDX.PPG_MODE_CONFIG2,
    shift: 0,
    width: 2,
    options: [
      [0, '50 us'],
      [1, '100 us'],
      [2, '200 us'],
      [3, '400 us'],
    ],
  },
  {
    key: 'PPG_MA_DEFAULT',
    label: 'PPG MA Default',
    desc:
      'Default LED current (mA). On a Pulse+ (SR68-9/10) with PPG Run by Firmware: the ' +
      'current at start, and the fixed current when Proximity/AGC Mode is 0',
    kind: 'u8',
    index: OP_IDX.PPG_MA_DEFAULT,
    min: 0,
    max: 255,
  },
  {
    key: 'PPG_MA_MAX_RED_IR',
    label: 'PPG MA Max Red/IR',
    desc:
      'Max current for Red/IR (mA). On a Pulse+ with PPG Run by Firmware: the AGC ceiling ' +
      'for IR and red, clamped to 127.5 mA',
    kind: 'u8',
    index: OP_IDX.PPG_MA_MAX_RED_IR,
    min: 0,
    max: 255,
  },
  {
    key: 'PPG_MA_MAX_GREEN_BLUE',
    label: 'PPG MA Max Green/Blue',
    desc:
      'Max current for Green/Blue (mA). On a Pulse+ with PPG Run by Firmware: the AGC ' +
      'ceiling for green, clamped to 127.5 mA',
    kind: 'u8',
    index: OP_IDX.PPG_MA_MAX_GREEN_BLUE,
    min: 0,
    max: 255,
  },
  {
    key: 'PPG_AGC_TARGET_PERCENT_OF_RANGE',
    label: 'PPG AGC Target %',
    desc:
      'AGC target percent of range. On a Pulse+ with PPG Run by Firmware: the AGC target as ' +
      "a % of the ADC's positive range, 10-90",
    kind: 'u8',
    index: OP_IDX.PPG_AGC_TARGET_PERCENT_OF_RANGE,
    min: 0,
    max: 100,
  },
  {
    key: 'PPG_UNUSED_BYTE',
    label: 'PPG Unused Byte',
    desc: 'Reserved',
    kind: 'u8',
    index: 65,
    min: 0,
    max: 255,
  },
  {
    key: 'PPG_MA_LED_PILOT',
    label: 'PPG MA LED Pilot',
    desc:
      'Pilot/proximity LED current (mA). On a Pulse+ with PPG Run by Firmware: the IR ' +
      'current while off skin',
    kind: 'u8',
    index: OP_IDX.PPG_MA_LED_PILOT,
    min: 0,
    max: 255,
  },
  {
    key: 'XTALK_DAC1',
    label: 'PPG DAC1 Crosstalk',
    desc: '5-bit value',
    kind: 'u8',
    index: OP_IDX.PPG_DAC1_CROSSTALK,
    min: 0,
    max: 31,
  },
  {
    key: 'XTALK_DAC2',
    label: 'PPG DAC2 Crosstalk',
    desc: '5-bit value',
    kind: 'u8',
    index: OP_IDX.PPG_DAC2_CROSSTALK,
    min: 0,
    max: 31,
  },
  {
    key: 'XTALK_DAC3',
    label: 'PPG DAC3 Crosstalk',
    desc: '5-bit value',
    kind: 'u8',
    index: OP_IDX.PPG_DAC3_CROSSTALK,
    min: 0,
    max: 31,
  },
  {
    key: 'XTALK_DAC4',
    label: 'PPG DAC4 Crosstalk',
    desc: '5-bit value',
    kind: 'u8',
    index: OP_IDX.PPG_DAC4_CROSSTALK,
    min: 0,
    max: 31,
  },
  {
    key: 'PROX_AGC_MODE',
    label: 'Proximity/AGC Mode',
    desc:
      '0 Disabled, 1 Driver approach, 2 Hybrid. On a Pulse+ with PPG Run by Firmware, ' +
      'bits 1..0: 0 fixed current; 1 AGC, with green and red off in software while off skin ' +
      "(frames continue); 2 or 3 AGC with the chip's own LED-off (no frames off skin)",
    kind: 'u8',
    index: OP_IDX.PROX_AGC_MODE,
    options: [
      [0, 'AGC Off / Prox Off'],
      [1, 'AGC On / Driver Prox'],
      [2, 'AGC On / Hybrid Prox'],
    ],
  },

  // -------------------------------------------------------------------------
  // v9 second-generation sensor settings (light / skin-temp / algo-hub / LED)
  // -------------------------------------------------------------------------
  // OP_CONFIG_VERSION (byte 9) is an internal layout marker, not a user setting.
  // It is auto-stamped on serialize (see VERISENSE_OP_CONFIG_VERSION_V9 /
  // createBlankVerisenseOperationalConfig), so it is intentionally NOT an
  // editable field here.
  // AMBIENT_LIGHT_EN / SKIN_TEMP_EN / ALGO_HUB_EN are sensor enables and are
  // rendered as checkboxes (see VERISENSE_SENSOR_ENABLE_FIELDS), not here.
  // GEN_CFG_3 bit 6 was PPG_VIA_HUB: the MAX86176 is hardwired to the hub, so
  // raw PPG always arrives under the PPG sensor id (4) when a PPG channel is
  // enabled, and the algorithm output under id 8 when ALGO_HUB_EN is set - no
  // routing bit is needed. From 2.02.000 the bit is PPG_BOTH_PDS (DEV-1629),
  // above.
  {
    key: 'LIGHT_GAIN_INDEX',
    label: 'Light Gain',
    // Default index 0 = 1.0x, matching the VD6283 reference example
    // (SetGain(..., 256), i.e. the 8.8 value 0x0100).
    desc: 'VD6283 channel gain (default 1.0x)',
    kind: 'u8',
    index: OP_IDX.LIGHT_GAIN_INDEX,
    min: 0,
    max: 7,
    options: [
      [0, '1.0x'],
      [1, '1.67x'],
      [2, '2.5x'],
      [3, '5.0x'],
      [4, '10.0x'],
      [5, '25.0x'],
      [6, '50.0x'],
      [7, '66.67x'],
    ],
  },
  {
    key: 'LIGHT_EXPOSURE_INDEX',
    label: 'Light Exposure',
    // Default index 0 = 100 ms (100000 us), matching the VD6283 reference
    // example (SetExposureTime(..., 100000)).
    desc: 'VD6283 exposure / integration time (default 100 ms). The chip cannot sample faster than it integrates, so the exposure caps the achievable sample rate at ~1/exposure (shown per option). Picking a higher sample rate therefore requires a shorter exposure.',
    kind: 'u8',
    index: OP_IDX.LIGHT_EXPOSURE_INDEX,
    min: 0,
    max: 7,
    // Label suffix = max sample rate this exposure allows (≈ 1/exposure, capped
    // at the 20 Hz poll ceiling).
    options: [
      [0, '100 ms (max 10 Hz)'],
      [1, '1.6 ms (max 20 Hz)'],
      [2, '6.4 ms (max 20 Hz)'],
      [3, '12.8 ms (max 20 Hz)'],
      [4, '25.6 ms (max 20 Hz)'],
      [5, '51.2 ms (max ~19 Hz)'],
      [6, '102.4 ms (max ~9.8 Hz)'],
      [7, '204.8 ms (max ~4.9 Hz)'],
    ],
  },
  // LIGHT_CONFIG bit 0 (continuous mode) is intentionally NOT exposed: the
  // VD6283 must run in continuous mode for the timer-driven poll to read it, so
  // the firmware hardcodes it. The op-config bit is left unused (free to
  // repurpose).
  {
    key: 'LIGHT_DARK_ENABLE',
    label: 'Light Dark Channel',
    desc: 'Replace the visible/clear channel reading with the dark (covered-photodiode) baseline',
    kind: 'bit',
    index: OP_IDX.LIGHT_CONFIG,
    shift: 1,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LIGHT_FLICKER_EN',
    label: 'Light Flicker Detect',
    desc: 'RESERVED: VD6283 flicker detection (host PDM path pending nRF SDK v17 — not yet active)',
    kind: 'bit',
    index: OP_IDX.LIGHT_CONFIG,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled (reserved)'],
    ],
  },
  {
    key: 'LIGHT_SAMPLE_RATE_INDEX',
    label: 'Light Sample Rate',
    desc: 'Ambient-light sample rate. The firmware sets the VD6283 inter-measurement (continuous-mode) cadence to this period, so the sensor measures only as often as it is read and idles in between for lower power. The rate is limited by the exposure time (the chip cannot measure faster than it integrates): 20 Hz needs exposure ≤ 50 ms, 10 Hz needs ≤ 100 ms, etc. — see the Light Exposure options.',
    kind: 'u8',
    index: OP_IDX.LIGHT_SAMPLE_RATE_INDEX,
    min: 0,
    max: 6,
    options: [
      [0, 'Off'],
      [1, '0.5 Hz'],
      [2, '1 Hz'],
      [3, '2 Hz'],
      [4, '5 Hz'],
      [5, '10 Hz'],
      [6, '20 Hz'],
    ],
  },
  {
    key: 'SKIN_TEMP_MEAS_TYPE',
    label: 'Skin Temp Mode',
    desc: 'MLX90632 measurement type (default Medical for skin/body temperature)',
    kind: 'bit',
    index: OP_IDX.SKIN_TEMP_CONFIG,
    shift: 0,
    width: 1,
    options: [
      [0, 'Medical (25–42.5 °C, ±0.2 °C)'],
      [1, 'Extended (wider range, lower accuracy)'],
    ],
  },
  {
    // Single skin-temp rate setting. Stored as the MLX90632 refresh-rate code
    // (byte 76 bits 3:1); the firmware sets the chip refresh AND derives the read
    // poll from it. Shown as the *medical* output rate (= refresh ÷ 2; extended
    // mode is ÷ 3). The legacy poll field (byte 77) and power-mode bits (byte 76
    // bits 5:4) are now unused (free to repurpose) — continuous mode is required
    // and set automatically.
    key: 'SKIN_TEMP_SAMPLE_RATE',
    label: 'Skin Temp Sample Rate',
    desc: 'MLX90632 sample rate (medical output = chip refresh ÷2; extended ÷3). Drives both the chip refresh and the read poll.',
    kind: 'bit',
    index: OP_IDX.SKIN_TEMP_CONFIG,
    shift: 1,
    width: 3,
    options: [
      [0, '0.25 Hz'],
      [1, '0.5 Hz'],
      [2, '1 Hz'],
      [3, '2 Hz'],
      [4, '4 Hz'],
      [5, '8 Hz'],
      [6, '16 Hz'],
      [7, '32 Hz'],
    ],
  },
  {
    key: 'ALGO_OP_MODE',
    label: 'Algo Operation Mode',
    desc: 'MAX32674 sensor-hub operation mode',
    kind: 'u8',
    index: OP_IDX.ALGO_OP_MODE,
    min: 0,
    max: 5,
    options: [
      [0, 'Raw'],
      [1, 'WHRM (HR)'],
      [3, 'IRN'],
      [4, 'HRV'],
      [5, 'RR'],
    ],
  },
  {
    key: 'ALGO_REPORT_MODE',
    label: 'Algo Report Mode',
    // 0 is not a sensorhub_report_mode_t: firmware before 2.02.000 hands it to
    // the hub as algorithm mode 0, which runs nothing, and the hub then sends no
    // samples at all - no algorithm output and no raw PPG. From 2.02.000 the
    // firmware sends Basic instead (DEV-1610). A blank config holds 0, so it is
    // listed rather than shown as an unknown value.
    desc: 'Sensor-hub report mode. On firmware before 2.02.000, Off (0) means the hub sends no samples: no heart rate and no PPG. From 2.02.000 it runs as Basic.',
    kind: 'bit',
    index: OP_IDX.ALGO_REPORT_MODE_RATE,
    shift: 0,
    width: 2,
    options: [
      [0, 'Off (no samples; Basic from firmware 2.02.000)'],
      [1, 'Basic'],
      [2, 'Extended'],
    ],
  },
  {
    key: 'ALGO_REPORT_PERIOD',
    label: 'Algo Report Period',
    desc: 'Sensor-hub report period code',
    kind: 'bit',
    index: OP_IDX.ALGO_REPORT_MODE_RATE,
    shift: 2,
    width: 6,
  },
  {
    key: 'ALGO_AEC_ENABLE',
    label: 'Algo Auto Exposure Control (AEC)',
    desc: 'Enable the WHRM/SpO2 automatic exposure control (AEC) loop for the optical PPG AFE. Not related to ECG. From firmware 2.02.000 it is on whenever green, IR or red PPG is recorded, whatever this says.',
    kind: 'bit',
    index: OP_IDX.ALGO_CONTROL,
    shift: 0,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'ALGO_SCD_ENABLE',
    label: 'Algo Skin Contact Detect',
    desc: 'Enable skin-contact detection',
    kind: 'bit',
    index: OP_IDX.ALGO_CONTROL,
    shift: 1,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'ALGO_AUTO_PD_ENABLE',
    label: 'Algo Auto PD Current',
    desc: 'Enable automatic photodiode current control',
    kind: 'bit',
    index: OP_IDX.ALGO_CONTROL,
    shift: 2,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'ALGO_INITIAL_HR',
    label: 'Algo Initial HR',
    desc: 'Optional WHRM initial heart-rate seed (bpm, 0 = none)',
    kind: 'u8',
    index: OP_IDX.ALGO_INITIAL_HR,
    min: 0,
    max: 255,
  },
  {
    key: 'LED_AUTO_BRIGHTNESS_ENABLE',
    label: 'LED Auto-Brightness',
    desc: 'Drive RGB LED brightness from ambient light',
    kind: 'bit',
    index: OP_IDX.LED_AUTO_BRIGHTNESS_CFG,
    shift: 0,
    width: 1,
    options: [
      [0, 'Disabled'],
      [1, 'Enabled'],
    ],
  },
  {
    key: 'LED_MAX_BRIGHTNESS',
    label: 'LED Max Brightness',
    desc: 'Ceiling for auto-brightness mode (0-255)',
    kind: 'u8',
    index: OP_IDX.LED_MAX_BRIGHTNESS,
    min: 0,
    max: 255,
  },
  {
    key: 'LED_LUX_THRESHOLD',
    label: 'LED Lux Threshold',
    desc: 'Below this ambient level the LED stays at max brightness',
    kind: 'u16',
    index: OP_IDX.LED_LUX_THRESHOLD,
    min: 0,
    max: 65535,
  },
  {
    key: 'PERSON_HEIGHT_CM',
    label: 'Height',
    desc: 'Subject height for the MAX32674 algorithm suite (cm)',
    kind: 'u16',
    index: OP_IDX.PERSON_HEIGHT_CM,
    min: 50,
    max: 250,
  },
  {
    key: 'PERSON_WEIGHT_KG',
    label: 'Weight',
    desc: 'Subject weight for the MAX32674 algorithm suite (kg)',
    kind: 'u16',
    index: OP_IDX.PERSON_WEIGHT_KG,
    min: 10,
    max: 300,
  },
  {
    key: 'PERSON_AGE',
    label: 'Age',
    desc: 'Subject age for the MAX32674 algorithm suite (years)',
    kind: 'u8',
    index: OP_IDX.PERSON_AGE,
    min: 0,
    max: 120,
  },
  {
    key: 'PERSON_GENDER',
    label: 'Gender',
    desc: 'Subject gender for the MAX32674 algorithm suite',
    kind: 'u8',
    index: OP_IDX.PERSON_GENDER,
    min: 0,
    max: 1,
    options: [
      [0, 'Male'],
      [1, 'Female'],
    ],
  },
];

export const VERISENSE_OP_CONFIG_BYTE_SIZE = 92;
export type VerisenseOperationalField = VerisenseOperationalFieldDefinition;

export function createBlankVerisenseOperationalConfig(
  byteSize = VERISENSE_OP_CONFIG_BYTE_SIZE,
): Uint8Array {
  const blank = new Uint8Array(byteSize);
  blank[0] = 0x5a;
  // Stamp the layout version so v9-sized configs are recognised as second-gen.
  if (byteSize >= VERISENSE_OP_CONFIG_BYTE_SIZE) {
    blank[OP_IDX.OP_CONFIG_VERSION] = OP_CONFIG_VERSION_V9;
    // Seed the MAX32674 subject parameters with the Maxim algorithm defaults
    // (height 175 cm, weight 78 kg, age 30 yr, gender Male) so the UI shows
    // sane values rather than blanks. u16 fields are little-endian.
    blank[OP_IDX.PERSON_HEIGHT_CM] = 175 & 0xff;
    blank[OP_IDX.PERSON_HEIGHT_CM + 1] = (175 >> 8) & 0xff;
    blank[OP_IDX.PERSON_WEIGHT_KG] = 78 & 0xff;
    blank[OP_IDX.PERSON_WEIGHT_KG + 1] = (78 >> 8) & 0xff;
    blank[OP_IDX.PERSON_AGE] = 30;
    blank[OP_IDX.PERSON_GENDER] = 0;
  }
  return blank;
}

function clampInt(v: unknown, min: number, max: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function readVerisenseOperationalFieldValue(
  op: Uint8Array,
  field: VerisenseOperationalField,
): number {
  if (field.kind === 'bit') {
    const width = field.width ?? 1;
    const shift = field.shift ?? 0;
    const mask = (1 << width) - 1;
    return (op[field.index] >> shift) & mask;
  }
  if (field.kind === 'u8') return op[field.index] & 0xff;
  if (field.kind === 'u16') {
    return (op[field.index] & 0xff) | ((op[field.index + 1] & 0xff) << 8);
  }
  if (field.kind === 'u32') {
    return (
      ((op[field.index] & 0xff) |
        ((op[field.index + 1] & 0xff) << 8) |
        ((op[field.index + 2] & 0xff) << 16) |
        ((op[field.index + 3] & 0xff) << 24)) >>>
      0
    );
  }
  if (field.kind === 'inactiveResume') {
    return op[field.index] & (0x01 << 6) ? 1 : 0;
  }
  if (field.kind === 'inactiveMinutes') {
    return op[field.index] & 0x3f;
  }
  return 0;
}

export function writeVerisenseOperationalFieldValue(
  op: Uint8Array,
  field: VerisenseOperationalField,
  rawValue: unknown,
): void {
  if (field.kind === 'bit') {
    const width = field.width ?? 1;
    const shift = field.shift ?? 0;
    const mask = (1 << width) - 1;
    const value = clampInt(rawValue, 0, mask);
    op[field.index] = (op[field.index] & ~(mask << shift)) | ((value & mask) << shift);
    return;
  }
  if (field.kind === 'u8') {
    op[field.index] = clampInt(rawValue, field.min ?? 0, field.max ?? 255) & 0xff;
    return;
  }
  if (field.kind === 'u16') {
    const value = clampInt(rawValue, field.min ?? 0, field.max ?? 65535);
    op[field.index] = value & 0xff;
    op[field.index + 1] = (value >> 8) & 0xff;
    return;
  }
  if (field.kind === 'u32') {
    const value = clampInt(rawValue, field.min ?? 0, field.max ?? 4294967295) >>> 0;
    op[field.index] = value & 0xff;
    op[field.index + 1] = (value >> 8) & 0xff;
    op[field.index + 2] = (value >> 16) & 0xff;
    op[field.index + 3] = (value >> 24) & 0xff;
    return;
  }
  if (field.kind === 'inactiveResume') {
    const enabled = clampInt(rawValue, 0, 1) === 1;
    op[field.index] = enabled ? op[field.index] | (0x01 << 6) : op[field.index] & ~(0x01 << 6);
    return;
  }
  if (field.kind === 'inactiveMinutes') {
    const minutes = clampInt(rawValue, field.min ?? 0, field.max ?? 63) & 0x3f;
    op[field.index] = (op[field.index] & 0xc0) | minutes;
  }
}

export function setVerisenseOperationalBitRange(
  op: Uint8Array,
  index: number,
  shift: number,
  width: number,
  rawValue: unknown,
): void {
  const mask = (1 << width) - 1;
  const value = clampInt(rawValue, 0, mask);
  op[index] = (op[index] & ~(mask << shift)) | ((value & mask) << shift);
}

/** GEN_CFG_0 bit masks for the two host comms channels (see byte map / firmware
 * ASM_definitions.h). */
const GEN_CFG_0_BLUETOOTH_EN_MASK = 1 << 4;
const GEN_CFG_0_USB_EN_MASK = 1 << 3;

/**
 * Enforce the USB/Bluetooth comms-channel interlock on an operational-config
 * buffer.
 *
 * A Verisense must never be configured with BOTH Bluetooth and USB disabled, or
 * it becomes unreachable for reconfiguration (the radio is the only wireless way
 * back in, and disabling USB removes the wired fallback). If a config has both
 * `BLUETOOTH_EN` and `USB_EN` cleared, this forces BOTH back on.
 *
 * This mirrors the firmware safeguard (`enforceCommsChannelInterlock` in
 * `ASM_Production/main.c`, applied on config write and parse). Enforcing it here
 * in the SDK means any consuming application is protected — a device can't be
 * stranded by a third-party tool writing 0/0.
 *
 * On firmware older than {@link VERISENSE_BLUETOOTH_OFF_MIN_FW} this is not
 * enough: there, Bluetooth off takes USB with it. See
 * {@link enforceVerisenseBluetoothOffFirmwareGuard}.
 *
 * Mutates `op` in place. Returns `true` if a correction was applied.
 */
export function enforceVerisenseCommsChannelInterlock(op: Uint8Array): boolean {
  if (!op || op.length <= OP_IDX.GEN_CFG_0) return false;
  const genCfg0 = op[OP_IDX.GEN_CFG_0];
  const bothDisabled =
    (genCfg0 & GEN_CFG_0_BLUETOOTH_EN_MASK) === 0 && (genCfg0 & GEN_CFG_0_USB_EN_MASK) === 0;
  if (!bothDisabled) return false;
  op[OP_IDX.GEN_CFG_0] = genCfg0 | GEN_CFG_0_BLUETOOTH_EN_MASK | GEN_CFG_0_USB_EN_MASK;
  return true;
}

/**
 * The first firmware on which `BLUETOOTH_EN = 0` leaves USB working (DEV-1096).
 *
 * ASM_Production handles USB events only while its SoftDevice is on, and before
 * this version it started the SoftDevice only for Bluetooth. With Bluetooth off,
 * USB therefore never enumerated either, and a write that turned Bluetooth off
 * over USB stopped USB at once. The sensor was left with no way back in but SWD.
 * {@link enforceVerisenseCommsChannelInterlock} cannot catch that, because USB
 * is still enabled in the config.
 */
export const VERISENSE_BLUETOOTH_OFF_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 1,
  internal: 3,
};

/** Whether the given firmware can run with Bluetooth disabled. Firmware whose
 * version is unknown cannot be assumed to. */
export function supportsVerisenseBluetoothOff(
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!fw) return false;
  return compareVerisenseFirmwareVersion(fw, VERISENSE_BLUETOOTH_OFF_MIN_FW) >= 0;
}

/** Whether an operational-config buffer has Bluetooth enabled (`BLUETOOTH_EN`). */
export function isVerisenseBluetoothEnabled(op: Uint8Array | null | undefined): boolean {
  if (!op || op.length <= OP_IDX.GEN_CFG_0) return false;
  return (op[OP_IDX.GEN_CFG_0] & GEN_CFG_0_BLUETOOTH_EN_MASK) !== 0;
}

/**
 * Keep Bluetooth enabled in an operational-config buffer bound for firmware that
 * cannot run without it: older than {@link VERISENSE_BLUETOOTH_OFF_MIN_FW}, or of
 * unknown version.
 *
 * That includes firmware older than V2.00.007, which ignores `BLUETOOTH_EN`. The
 * bit still stays in the sensor's EEPROM, and an update to V2.00.007 - V2.01.002
 * would then strand the sensor.
 *
 * Mutates `op` in place. Returns `true` if a correction was applied.
 */
export function enforceVerisenseBluetoothOffFirmwareGuard(
  op: Uint8Array,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
): boolean {
  if (!op || op.length <= OP_IDX.GEN_CFG_0) return false;
  if (isVerisenseBluetoothEnabled(op) || supportsVerisenseBluetoothOff(fw)) return false;
  op[OP_IDX.GEN_CFG_0] |= GEN_CFG_0_BLUETOOTH_EN_MASK;
  return true;
}

export interface VerisenseOperationalSensorEnableField {
  readonly key: string;
  readonly index: number;
  readonly shift: number;
}

export const VERISENSE_SENSOR_ENABLE_FIELDS: readonly VerisenseOperationalSensorEnableField[] = [
  { key: 'ACCEL_1_EN', index: OP_IDX.GEN_CFG_0, shift: 7 },
  { key: 'ACCEL_2_EN', index: OP_IDX.GEN_CFG_0, shift: 6 },
  { key: 'GYRO_EN', index: OP_IDX.GEN_CFG_0, shift: 5 },
  { key: 'MAG_EN', index: OP_IDX.GEN_CFG_3, shift: 2 },
  { key: 'GSR_EN', index: OP_IDX.GEN_CFG_1, shift: 7 },
  { key: 'PPG_GREEN_EN', index: OP_IDX.GEN_CFG_1, shift: 6 },
  { key: 'PPG_RED_EN', index: OP_IDX.GEN_CFG_1, shift: 5 },
  { key: 'PPG_IR_EN', index: OP_IDX.GEN_CFG_1, shift: 4 },
  { key: 'ECG_EN', index: OP_IDX.GEN_CFG_1, shift: 3 },
  { key: 'PPG_BLUE_EN', index: OP_IDX.GEN_CFG_1, shift: 2 },
  { key: 'VPROG_EN', index: OP_IDX.GEN_CFG_2, shift: 2 },
  { key: 'VBATT_EN', index: OP_IDX.GEN_CFG_2, shift: 1 },
  // v9 second-generation sensors. On 2nd-gen the raw PPG (id 4) is gated by the
  // existing PPG channel enables above; ALGO_HUB_EN gates the algorithm (id 8).
  { key: 'AMBIENT_LIGHT_EN', index: OP_IDX.GEN_CFG_3, shift: 3 },
  { key: 'SKIN_TEMP_EN', index: OP_IDX.GEN_CFG_3, shift: 4 },
  { key: 'ALGO_HUB_EN', index: OP_IDX.GEN_CFG_3, shift: 5 },
];

export interface VerisenseOperationalFieldSubgroupDefinition {
  readonly id: string;
  readonly title: string;
  readonly keys: readonly string[];
}

export interface VerisenseOperationalFieldGroupDefinition {
  readonly id: string;
  readonly title: string;
  readonly openByDefault: boolean;
  readonly keys: readonly string[];
  /**
   * Optional presentational partition of {@link keys} into labelled subpanels
   * rendered inside the group. Purely for layout: group membership, hardware
   * support detection and field resolution all continue to use {@link keys}.
   * Subgroups need not be exhaustive — any key in {@link keys} not covered by a
   * subgroup is rendered above the subpanels, so nothing is ever hidden.
   */
  readonly subgroups?: readonly VerisenseOperationalFieldSubgroupDefinition[];
}

export const VERISENSE_OPERATIONAL_FIELD_GROUPS: readonly VerisenseOperationalFieldGroupDefinition[] =
  [
    {
      id: 'gen',
      title: 'General / Sensors',
      openByDefault: false,
      keys: [
        'BLUETOOTH_EN',
        'USB_EN',
        'DEVICE_EN',
        'RECORDING_EN',
        'DATA_COMPRESSION_MODE',
        'HR_PPG_CHANNEL',
        'STEP_COUNT_EN',
        'LOW_BATT_AUTO_STOP_DISABLED',
        'BATT_TYPE',
        'MAG_EN',
        'LED_MODE',
        'BLE_TX_POWER',
      ],
    },
    {
      id: 'accel1',
      title: 'Accel1',
      openByDefault: false,
      keys: [
        'ODR',
        'MODE',
        'LP_MODE',
        'BW_FILT',
        'FS',
        'FDS',
        'LOW_NOISE',
        'HP_REF_MODE',
        'FMode',
        'FTH',
      ],
    },
    {
      id: 'gyro_accel2',
      title: 'Gyro / Accel2',
      openByDefault: false,
      keys: [
        'FTH_LSB',
        'TIMER_PEDO_FIFDO_EN',
        'TIMER_PEDO_FIFO_DRDY',
        'FTH_MSB',
        'DEC_FIFO_GYRO',
        'DEC_FIFO_XL',
        'ODR_FIFO',
        'FIFO_MODE',
        'ODR_XL',
        'FS_XL',
        'BW_XL',
        'ODR_G',
        'FS_G',
        'FS_125',
        'G_HM_MODE',
        'HP_G_EN',
        'HPCF_G',
        'HP_G_RST',
        'ROUNDING_STATUS',
        'LPF2_XL_EN',
        'HPCF_XL',
        'HP_SLOPE_XL_EN',
        'LOW_PASS_ON_6D',
      ],
    },
    {
      id: 'lsm6dsv',
      title: 'Accel / Gyro / Mag',
      openByDefault: false,
      keys: [
        'LSM6DSV_ODR_XL',
        'LSM6DSV_OP_MODE_XL',
        'LSM6DSV_FS_XL',
        'LSM6DSV_ODR_G',
        'LSM6DSV_OP_MODE_G',
        'LSM6DSV_FS_G',
        'LIS2MDL_ODR',
      ],
    },
    {
      id: 'recording_window',
      title: 'Recording Window',
      openByDefault: false,
      keys: ['START_TIME', 'END_TIME'],
    },
    {
      id: 'inactivity',
      title: 'Inactivity',
      openByDefault: false,
      keys: ['INACTIVE_TIMEOUT_MINUTES', 'RESUME_REC_ON_ACTIVITY'],
    },
    {
      id: 'ble_wake',
      title: 'BLE Wake Schedule',
      openByDefault: false,
      keys: [
        'PENDING_EVENTS_SCHEDULER_DISABLED',
        'BLE_CONNECTION_TRIES_PER_DAY',
        'ADAPTIVE_SCHEDULER_INTERVAL',
        'ADAPTIVE_SCHEDULER_FAILCOUNT_MAX',
        'BLE_DATA_TRANS_WKUP_INT_HOURS',
        'BLE_DATA_TRANS_WKUP_TIME',
        'BLE_DATA_TRANS_WKUP_DUR',
        'BLE_DATA_TRANS_RETRY_INT',
        'BLE_STATUS_WKUP_INT_HOURS',
        'BLE_STATUS_WKUP_TIME',
        'BLE_STATUS_WKUP_DUR',
        'BLE_STATUS_RETRY_INT',
        'BLE_RTC_SYNC_WKUP_INT_HOURS',
        'BLE_RTC_SYNC_WKUP_TIME',
        'BLE_RTC_SYNC_WKUP_DUR',
        'BLE_RTC_SYNC_RETRY_INT',
      ],
      // PENDING_EVENTS and BLE retry count stay ungrouped (rendered above the
      // subpanels); the remaining fields cluster by purpose: data transfer,
      // status, RTC sync, and the adaptive scheduler.
      subgroups: [
        {
          id: 'ble_data',
          title: 'Data Transfer Schedule',
          keys: [
            'BLE_DATA_TRANS_WKUP_INT_HOURS',
            'BLE_DATA_TRANS_WKUP_TIME',
            'BLE_DATA_TRANS_WKUP_DUR',
            'BLE_DATA_TRANS_RETRY_INT',
          ],
        },
        {
          id: 'ble_status',
          title: 'Status Sync Schedule',
          keys: [
            'BLE_STATUS_WKUP_INT_HOURS',
            'BLE_STATUS_WKUP_TIME',
            'BLE_STATUS_WKUP_DUR',
            'BLE_STATUS_RETRY_INT',
          ],
        },
        {
          id: 'ble_rtc_sync',
          title: 'Time Sync Schedule',
          keys: [
            'BLE_RTC_SYNC_WKUP_INT_HOURS',
            'BLE_RTC_SYNC_WKUP_TIME',
            'BLE_RTC_SYNC_WKUP_DUR',
            'BLE_RTC_SYNC_RETRY_INT',
          ],
        },
        {
          id: 'adaptive_scheduler',
          title: 'Adaptive Scheduler (fallback)',
          keys: ['ADAPTIVE_SCHEDULER_FAILCOUNT_MAX', 'ADAPTIVE_SCHEDULER_INTERVAL'],
        },
      ],
    },
    {
      id: 'adc_gsr',
      title: 'ADC / GSR',
      openByDefault: false,
      keys: ['ADC_SAMPLE_RATE', 'ADC_OVERSAMPLE_RATE', 'GSR_RANGE_SETTING'],
    },
    {
      id: 'ppg',
      title: 'PPG',
      openByDefault: false,
      keys: [
        'PPG_REC_DUR_SECS',
        'PPG_REC_INT_MINS',
        'SMP_AVE',
        'PPG_ADC_RGE',
        'PPG_SR',
        'PPG_LED_PW',
        'PPG_MA_DEFAULT',
        'PPG_MA_MAX_RED_IR',
        'PPG_MA_MAX_GREEN_BLUE',
        'PPG_AGC_TARGET_PERCENT_OF_RANGE',
        'PPG_UNUSED_BYTE',
        'PPG_MA_LED_PILOT',
        'XTALK_DAC1',
        'XTALK_DAC2',
        'XTALK_DAC3',
        'XTALK_DAC4',
        'PROX_AGC_MODE',
      ],
    },
    {
      id: 'light',
      title: 'Ambient Light',
      openByDefault: false,
      keys: [
        'LIGHT_GAIN_INDEX',
        'LIGHT_EXPOSURE_INDEX',
        'LIGHT_DARK_ENABLE',
        'LIGHT_FLICKER_EN',
        'LIGHT_SAMPLE_RATE_INDEX',
      ],
    },
    {
      id: 'skin_temp',
      title: 'Skin Temperature',
      openByDefault: false,
      keys: ['SKIN_TEMP_MEAS_TYPE', 'SKIN_TEMP_SAMPLE_RATE'],
    },
    {
      id: 'algo',
      title: 'Algorithm Hub',
      openByDefault: false,
      keys: [
        // The alternative to the hub's algorithm on the same hardware (DEV-1624).
        'PPG_FW_CONTROL',
        // Both photodiodes per PPG colour, either way (DEV-1629).
        'PPG_BOTH_PDS',
        'ALGO_OP_MODE',
        'ALGO_REPORT_MODE',
        'ALGO_REPORT_PERIOD',
        'ALGO_AEC_ENABLE',
        'ALGO_SCD_ENABLE',
        'ALGO_AUTO_PD_ENABLE',
        'ALGO_INITIAL_HR',
      ],
    },
    {
      id: 'person',
      title: 'Subject / Person Parameters',
      openByDefault: false,
      keys: ['PERSON_AGE', 'PERSON_HEIGHT_CM', 'PERSON_WEIGHT_KG', 'PERSON_GENDER'],
    },
    {
      id: 'led',
      title: 'LED Auto-Brightness',
      openByDefault: false,
      keys: ['LED_AUTO_BRIGHTNESS_ENABLE', 'LED_MAX_BRIGHTNESS', 'LED_LUX_THRESHOLD'],
    },
  ];

export const VERISENSE_OPERATIONAL_FIELD_FALLBACK_GROUP_ID = 'gen';

/**
 * Maps each hardware-gated operational-config group id to the sensor block that
 * gates it (see {@link VerisenseHardwareSensorSupport}). Group ids absent from
 * this map (e.g. `gen`, `ble_wake`) configure behaviour that applies to
 * every board and are always considered supported.
 */
export const VERISENSE_OPERATIONAL_FIELD_GROUP_SENSOR: Readonly<
  Record<string, keyof VerisenseHardwareSensorSupport>
> = {
  accel1: 'accel1',
  gyro_accel2: 'gyroAccel2',
  lsm6dsv: 'imuGen2',
  adc_gsr: 'gsr',
  ppg: 'ppg',
  light: 'ambientLight',
  skin_temp: 'skinTemperature',
  algo: 'algorithmHub',
  person: 'algorithmHub',
  led: 'ledAutoBrightness',
};

/**
 * Returns the set of operational-config group ids (from
 * {@link VERISENSE_OPERATIONAL_FIELD_GROUPS}) whose underlying sensor is present
 * on the given hardware revision. A group is supported when it is not gated by a
 * sensor block, or when its gating sensor is present.
 *
 * Returns `null` when the hardware revision is unknown so callers can fall back
 * to showing every group.
 */
export function getVerisenseSupportedOperationalFieldGroupIds(
  source: VerisenseHardwareRevisionSource | null | undefined,
): ReadonlySet<string> | null {
  const hw = getVerisenseHardwareRevision(source);
  if (!hw) return null;

  const support = getVerisenseHardwareSensorSupport(hw.major, hw.minor);
  const supported = new Set<string>();
  for (const group of VERISENSE_OPERATIONAL_FIELD_GROUPS) {
    const sensorKey = VERISENSE_OPERATIONAL_FIELD_GROUP_SENSOR[group.id];
    if (!sensorKey || support[sensorKey]) supported.add(group.id);
  }
  return supported;
}

/** LIGHT_CONFIG bit 1 is the VD6283 dark-channel select: when set, the shared
 * visible/clear slot carries the dark (covered-photodiode) baseline instead of
 * the visible reading. Returns false for empty/nullish config. */
export function isVerisenseLightDarkChannelEnabled(op: Uint8Array | null | undefined): boolean {
  if (!op?.length) return false;
  return ((op[OP_IDX.LIGHT_CONFIG] ?? 0) & (1 << 1)) !== 0;
}

/**
 * Pad an operational config authored at a legacy/shorter length onto a blank
 * full-size (v9, {@link VERISENSE_OP_CONFIG_BYTE_SIZE}-byte) image so the
 * working config is always canonical size — otherwise trailing v9 fields
 * (e.g. the person-parameter bytes) would be absent. Configs already at or
 * beyond full size are returned as-is.
 */
export function padVerisenseOperationalConfig(bytes: Uint8Array | ArrayLike<number>): Uint8Array {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(Array.from(bytes));
  if (src.length >= VERISENSE_OP_CONFIG_BYTE_SIZE) return src;
  const full = createBlankVerisenseOperationalConfig(VERISENSE_OP_CONFIG_BYTE_SIZE);
  full.set(src);
  return full;
}

/** Which IMU generation an op-config field key targets: 'ds3' = first-gen
 * LSM6DS3, 'dsv' = second-gen LSM6DSV (+LIS2MDL mag). */
export type VerisenseImuGeneration = 'ds3' | 'dsv';

export interface VerisenseSensorRateDefaultField {
  /** Field key in {@link VERISENSE_OPERATIONAL_FIELD_SCHEMA}, when the field
   * is the same on both IMU generations. */
  readonly key?: string;
  /** Generation-specific field keys (accel2/gyro ODR live in different
   * fields on LSM6DS3 vs LSM6DSV configs). */
  readonly keyByGen?: Readonly<Record<VerisenseImuGeneration, string>>;
  /** Default rate/mode code to seed when the sensor is enabled. */
  readonly on: number;
  /** Power-down code to write when every enable in the group is off. */
  readonly off: number;
}

export interface VerisenseSensorRateDefaultGroup {
  /** Sensor-enable field keys (see {@link VERISENSE_SENSOR_ENABLE_FIELDS})
   * that share the rate/mode field(s) below. */
  readonly enableKeys: readonly string[];
  readonly fields: readonly VerisenseSensorRateDefaultField[];
}

/**
 * Firmware default rate/mode codes per sensor group, for config editors that
 * auto-seed a rate when a sensor is first enabled and power it down when all
 * of its enables are cleared. Editors should only seed the `on` default when
 * the field currently holds the `off` (power-down) code, so a user-chosen
 * rate is never clobbered. Sensors whose rate field has no power-down value
 * (magnetometer LIS2MDL_ODR, PPG_SR) are omitted — their enable bit / channel
 * toggles are the on/off control. Default ODR codes mirror the standard
 * customer template (Accel1 = 50 Hz, ADC = 128 Hz).
 */
export const VERISENSE_SENSOR_RATE_DEFAULT_GROUPS: readonly VerisenseSensorRateDefaultGroup[] = [
  { enableKeys: ['ACCEL_1_EN'], fields: [{ key: 'ODR', on: 4, off: 0 }] },
  {
    enableKeys: ['ACCEL_2_EN'],
    fields: [{ keyByGen: { dsv: 'LSM6DSV_ODR_XL', ds3: 'ODR_XL' }, on: 3, off: 0 }],
  },
  {
    enableKeys: ['GYRO_EN'],
    fields: [{ keyByGen: { dsv: 'LSM6DSV_ODR_G', ds3: 'ODR_G' }, on: 3, off: 0 }],
  },
  {
    enableKeys: ['GSR_EN', 'VBATT_EN', 'VPROG_EN'],
    fields: [{ key: 'ADC_SAMPLE_RATE', on: 19, off: 0 }],
  },
  {
    enableKeys: ['AMBIENT_LIGHT_EN'],
    fields: [{ key: 'LIGHT_SAMPLE_RATE_INDEX', on: 2, off: 0 }],
  },
  {
    enableKeys: ['SKIN_TEMP_EN'],
    fields: [{ key: 'SKIN_TEMP_SAMPLE_RATE', on: 5, off: 0 }],
  },
  // The algorithm hub needs all three to produce anything (DEV-1611): WHRM,
  // because Raw op mode reads full scale; a report mode, because 0 runs no
  // algorithm and the hub sends no samples; and the AEC loop, without which
  // the PPG front end saturates.
  {
    enableKeys: ['ALGO_HUB_EN'],
    fields: [
      { key: 'ALGO_OP_MODE', on: 1, off: 0 },
      { key: 'ALGO_REPORT_MODE', on: 1, off: 0 },
      { key: 'ALGO_AEC_ENABLE', on: 1, off: 0 },
    ],
  },
];

/** Resolve a rate-default field to its concrete schema key for the given IMU
 * generation, or null when the field has no key for that generation. */
export function resolveVerisenseSensorRateFieldKey(
  field: VerisenseSensorRateDefaultField,
  generation: VerisenseImuGeneration,
): string | null {
  return field.key ?? field.keyByGen?.[generation] ?? null;
}

/** One of the three firmware BLE wake/sync schedules and its four op-config
 * field keys (see the BLE Wake Schedule field group). */
export interface VerisenseBleSyncSchedule {
  readonly id: 'data' | 'status' | 'rtcSync';
  /** Field-group subgroup id used by the operational field schema. */
  readonly subgroupId: string;
  readonly intervalKey: string;
  readonly timeKey: string;
  readonly durKey: string;
  readonly retryKey: string;
}

/**
 * The three firmware sync schedules (data transfer, status, RTC sync), each
 * with wake-interval-hours / wake-time / active-duration / retry-interval
 * fields. Interval semantics (from firmware `hal_rtc.c`): 0 = off, 24 = once
 * daily at the wake time, 1-23 = every N hours. Wake time is
 * minutes-since-midnight (device local time), duration is minutes 0-255,
 * retry interval is minutes 0-1439. The number of connection attempts per
 * window is the separate global `BLE_CONNECTION_TRIES_PER_DAY` field.
 */
export const VERISENSE_BLE_SYNC_SCHEDULES: readonly VerisenseBleSyncSchedule[] = [
  {
    id: 'data',
    subgroupId: 'ble_data',
    intervalKey: 'BLE_DATA_TRANS_WKUP_INT_HOURS',
    timeKey: 'BLE_DATA_TRANS_WKUP_TIME',
    durKey: 'BLE_DATA_TRANS_WKUP_DUR',
    retryKey: 'BLE_DATA_TRANS_RETRY_INT',
  },
  {
    id: 'status',
    subgroupId: 'ble_status',
    intervalKey: 'BLE_STATUS_WKUP_INT_HOURS',
    timeKey: 'BLE_STATUS_WKUP_TIME',
    durKey: 'BLE_STATUS_WKUP_DUR',
    retryKey: 'BLE_STATUS_RETRY_INT',
  },
  {
    id: 'rtcSync',
    subgroupId: 'ble_rtc_sync',
    intervalKey: 'BLE_RTC_SYNC_WKUP_INT_HOURS',
    timeKey: 'BLE_RTC_SYNC_WKUP_TIME',
    durKey: 'BLE_RTC_SYNC_WKUP_DUR',
    retryKey: 'BLE_RTC_SYNC_RETRY_INT',
  },
];

/** Value ranges for the BLE sync-schedule fields (clamp editor input to
 * these before writing). */
export const VERISENSE_BLE_SCHEDULE_RANGES = Object.freeze({
  intervalHours: Object.freeze({ min: 0, max: 24 }),
  timeMins: Object.freeze({ min: 0, max: 1439 }),
  durMin: Object.freeze({ min: 0, max: 255 }),
  retryIntMin: Object.freeze({ min: 0, max: 1439 }),
});

/**
 * Canonical schedule defaults: 01:00 daily, 10-minute window, 15-minute
 * retry, 5 connection attempts per wake. Also the "reset" values applied
 * when the pending-events scheduler is disabled, so a disabled config lands
 * in a clean known state.
 */
export const VERISENSE_BLE_SCHEDULE_DEFAULTS = Object.freeze({
  intervalHours: 24,
  timeMins: 60,
  durMin: 10,
  retryIntMin: 15,
  connectionTries: 5,
});

/** Format minutes-since-midnight as `"HH:MM"`, or null when out of range.
 * Fractional input is rounded to the nearest whole minute first, so the
 * minutes component always stays in 0–59. */
export function minutesSinceMidnightToHHMM(mins: number | null | undefined): string | null {
  if (mins == null) return null;
  const v = Math.round(Number(mins));
  if (!Number.isFinite(v) || v < 0 || v > 1439) return null;
  const h = Math.floor(v / 60);
  const m = v % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Parse `"HH:MM"` (or `"H:MM"`) into minutes-since-midnight, or null when
 * malformed / out of range. */
export function hhmmToMinutesSinceMidnight(text: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h < 0 || h > 23 || mm < 0 || mm > 59) return null;
  return h * 60 + mm;
}

/** Boolean sensor enables used to predict which stream sensor IDs a config
 * will produce (see {@link expectedVerisenseStreamSensorIds}). */
export interface VerisenseStreamSensorEnables {
  gsr?: boolean;
  vbatt?: boolean;
  vprog?: boolean;
  accel1?: boolean;
  accel2?: boolean;
  gyro?: boolean;
  mag?: boolean;
  ppg?: boolean;
  ambientLight?: boolean;
  skinTemp?: boolean;
  algoHub?: boolean;
}

/**
 * The stream-packet sensor IDs a device will emit for a given set of sensor
 * enables (see `VERISENSE_STREAM_SENSOR_LABELS` for the ID meanings). The
 * IMU block splits by hardware generation: first-gen streams accel2+gyro as
 * ID 3 (LSM6DS3); second-gen streams accel2+gyro+mag as ID 6 (LSM6DSV +
 * LIS2MDL). Any enabled PPG channel produces the single PPG stream (ID 4).
 */
export function expectedVerisenseStreamSensorIds(
  enables: VerisenseStreamSensorEnables,
  opts: { secondGeneration: boolean },
): Set<number> {
  const ids = new Set<number>();
  if (enables.gsr || enables.vbatt || enables.vprog) ids.add(1);
  if (enables.accel1) ids.add(2);
  if (enables.accel2 || enables.gyro || enables.mag) ids.add(opts.secondGeneration ? 6 : 3);
  if (enables.ppg) ids.add(4);
  if (enables.ambientLight) ids.add(7);
  if (enables.algoHub) ids.add(8);
  if (enables.skinTemp) ids.add(9);
  return ids;
}

const STREAM_ENABLE_BY_FIELD_KEY: Readonly<Record<string, keyof VerisenseStreamSensorEnables>> = {
  ACCEL_1_EN: 'accel1',
  ACCEL_2_EN: 'accel2',
  GYRO_EN: 'gyro',
  MAG_EN: 'mag',
  GSR_EN: 'gsr',
  PPG_GREEN_EN: 'ppg',
  PPG_RED_EN: 'ppg',
  PPG_IR_EN: 'ppg',
  PPG_BLUE_EN: 'ppg',
  VPROG_EN: 'vprog',
  VBATT_EN: 'vbatt',
  AMBIENT_LIGHT_EN: 'ambientLight',
  SKIN_TEMP_EN: 'skinTemp',
  ALGO_HUB_EN: 'algoHub',
};

/** {@link expectedVerisenseStreamSensorIds} computed straight from op-config
 * bytes via the sensor-enable bit schema. */
export function expectedVerisenseStreamSensorIdsFromConfig(
  op: Uint8Array | null | undefined,
  opts: { secondGeneration: boolean },
): Set<number> {
  const enables: VerisenseStreamSensorEnables = {};
  if (op?.length) {
    for (const f of VERISENSE_SENSOR_ENABLE_FIELDS) {
      const enableKey = STREAM_ENABLE_BY_FIELD_KEY[f.key];
      if (!enableKey) continue;
      if ((((op[f.index] ?? 0) >> f.shift) & 0x01) === 1) enables[enableKey] = true;
    }
  }
  return expectedVerisenseStreamSensorIds(enables, opts);
}

// ---------------------------------------------------------------------------
// Second-generation algorithm hub: PPG needs the algorithm (DEV-1610/1611)
// ---------------------------------------------------------------------------

/** The sensor-enable keys of the PPG channels; any one of them starts the PPG
 * stream (id 4). */
export const VERISENSE_PPG_ENABLE_KEYS: readonly string[] = [
  'PPG_GREEN_EN',
  'PPG_RED_EN',
  'PPG_IR_EN',
  'PPG_BLUE_EN',
];

/**
 * The first firmware on which a Pulse+ with the MAX32674C algorithm hub
 * (SR68-9 and later) streams raw PPG without Algorithm Hub (`ALGO_HUB_EN`)
 * enabled: verisense-firmware 2.02.000 (DEV-1610, its PR #730).
 *
 * On those boards the MAX86176 is wired to the hub, and up to v2.01.006 the hub
 * measures nothing unless its algorithm runs: a PPG channel enabled on its own,
 * or with the algorithm in report mode 0, streams no samples at all.
 *
 * From 2.02.000 the firmware runs the hub's algorithm for every PPG start, never
 * hands the hub report mode 0, and turns AEC on whenever green, IR or red PPG
 * runs. So PPG needs no Algorithm Hub tick there, and report mode 0 or AEC off
 * with PPG on no longer leave the hub silent or saturated
 * ({@link checkVerisenseAlgorithmHubConfig}).
 */
export const VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 2,
  internal: 0,
};

/**
 * Whether raw PPG on this sensor needs the algorithm hub running
 * (`ALGO_HUB_EN`, with a report mode and AEC; see
 * {@link VERISENSE_SENSOR_RATE_DEFAULT_GROUPS}).
 *
 * True on a second-generation Pulse+ (SR68-9 and later) whose firmware is
 * older than {@link VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW}, or of
 * unknown version. False on every other board, and when the hardware is
 * unknown: a model that may have no hub is never given one.
 *
 * `fixedFrom` defaults to that constant. A test, or a host whose sensor runs a
 * build with the fix under another number, can pass a different one; `null`
 * means no firmware has the fix.
 */
export function verisensePpgNeedsAlgorithmHub(
  hardware: VerisenseHardwareRevisionSource | null | undefined,
  fw: Partial<VerisenseFirmwareVersion> | null | undefined,
  fixedFrom: VerisenseFirmwareVersion | null = VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW,
): boolean {
  const hw = getVerisenseHardwareRevision(hardware);
  if (!hw || hw.major !== 68 || !isVerisenseSecondGenerationHardware(hw.major, hw.minor)) {
    return false;
  }
  if (!getVerisenseHardwareSensorSupport(hw.major, hw.minor).algorithmHub) return false;
  if (!fixedFrom || !fw) return true;
  return compareVerisenseFirmwareVersion(fw, fixedFrom) < 0;
}

export type VerisenseAlgorithmHubConfigIssueCode =
  /** A PPG channel is on, the algorithm hub is off, and this sensor needs it
   * for PPG ({@link verisensePpgNeedsAlgorithmHub}): PPG will be empty. */
  | 'ppg-without-algorithm-hub'
  /** The algorithm hub is on with report mode 0: the hub sends no samples. */
  | 'algorithm-report-mode-off'
  /** The algorithm hub is on with AEC off: the PPG front end saturates. */
  | 'algorithm-aec-off';

export interface VerisenseAlgorithmHubConfigIssue {
  readonly code: VerisenseAlgorithmHubConfigIssueCode;
  readonly message: string;
}

function opBit(op: Uint8Array, key: string): boolean {
  const f = VERISENSE_SENSOR_ENABLE_FIELDS.find((e) => e.key === key);
  return !!f && (((op[f.index] ?? 0) >> f.shift) & 0x01) === 1;
}

function opFieldValue(op: Uint8Array, key: string): number {
  const f = VERISENSE_OPERATIONAL_FIELD_SCHEMA.find((e) => e.key === key);
  return f ? readVerisenseOperationalFieldValue(op, f as VerisenseOperationalField) : 0;
}

/**
 * Settings in an operational config that leave a second-generation Pulse+
 * streaming nothing from its algorithm hub, or no PPG. Returns an empty list
 * when there is nothing to say, and for a board known to have no hub.
 *
 * A config the firmware runs the PPG for (`PPG_FW_CONTROL`, DEV-1624;
 * {@link verisensePpgFwControlActive}) does not need the hub's algorithm, so it
 * never gets `ppg-without-algorithm-hub`.
 *
 * Nothing is changed: a host shows the messages (before a write, say) and the
 * user decides. Editors can avoid the last two altogether by seeding the
 * defaults in {@link VERISENSE_SENSOR_RATE_DEFAULT_GROUPS} when the hub is
 * ticked.
 */
export function checkVerisenseAlgorithmHubConfig(
  op: Uint8Array | null | undefined,
  ctx: {
    hardware?: VerisenseHardwareRevisionSource | null;
    firmware?: Partial<VerisenseFirmwareVersion> | null;
    /** As for {@link verisensePpgNeedsAlgorithmHub}; defaults to
     * {@link VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW}. */
    fixedFrom?: VerisenseFirmwareVersion | null;
  } = {},
): VerisenseAlgorithmHubConfigIssue[] {
  const issues: VerisenseAlgorithmHubConfigIssue[] = [];
  if (!op || op.length <= OP_IDX.ALGO_CONTROL) return issues;

  const hw = getVerisenseHardwareRevision(ctx.hardware);
  if (hw && !getVerisenseHardwareSensorSupport(hw.major, hw.minor).algorithmHub) return issues;

  const hubOn = opBit(op, 'ALGO_HUB_EN');
  const ppgOn = VERISENSE_PPG_ENABLE_KEYS.some((k) => opBit(op, k));
  const fixedFrom =
    ctx.fixedFrom === undefined ? VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW : ctx.fixedFrom;
  // Firmware with the DEV-1610 fix: it never hands the hub report mode 0, and
  // turns AEC on whenever green, IR or red PPG runs. It ignores PPG_BLUE_EN on
  // these boards (they have no blue LED), so blue alone leaves AEC as the config
  // has it (hubProfileFor and algoHubStream_ppgChannelsForConfig).
  const fixedFirmware =
    !!fixedFrom && !!ctx.firmware && compareVerisenseFirmwareVersion(ctx.firmware, fixedFrom) >= 0;
  const firmwareTurnsAecOn = fixedFirmware && verisenseHubPpgChannels(op).length > 0;

  // With PPG_FW_CONTROL in force (DEV-1624) the firmware runs the PPG itself
  // and the hub's algorithm is not needed.
  const fwPpgControl = verisensePpgFwControlActive(op, ctx.firmware, ctx.hardware);
  if (
    ppgOn &&
    !hubOn &&
    !fwPpgControl &&
    verisensePpgNeedsAlgorithmHub(ctx.hardware, ctx.firmware, fixedFrom)
  ) {
    issues.push({
      code: 'ppg-without-algorithm-hub',
      message:
        'PPG will be empty: on this firmware the algorithm hub measures PPG only while its ' +
        'algorithm runs. Turn on Algorithm Hub as well.',
    });
  }
  if (hubOn && !fixedFirmware && opFieldValue(op, 'ALGO_REPORT_MODE') === 0) {
    issues.push({
      code: 'algorithm-report-mode-off',
      message:
        'Algorithm Hub is on with Algo Report Mode off (0), so the hub sends no samples: no ' +
        'heart rate and no PPG. Set Algo Report Mode to Basic.',
    });
  }
  // Run on an SR68-10 with v2.01.005 (DEV-1610, 29 Nov 2026): WHRM with AEC
  // off read 0xB7FFFF on every PPG sample, and the heart rate stuck at 60.0.
  if (hubOn && !firmwareTurnsAecOn && opFieldValue(op, 'ALGO_AEC_ENABLE') === 0) {
    issues.push({
      code: 'algorithm-aec-off',
      message:
        'Algorithm Hub is on with AEC off, so the PPG front end saturates and the PPG reads ' +
        'full scale. Enable Algo Auto Exposure Control (AEC).',
    });
  }
  return issues;
}

/**
 * The first firmware that honours the LSM6DSV operating-mode fields
 * (`LSM6DSV_OP_MODE_XL`, `LSM6DSV_OP_MODE_G`) and runs a rate the selected mode
 * lacks at one it has: verisense-firmware 2.02.000 (DEV-1638, its PR #741).
 * Older firmware runs both sensors in high-performance mode, and passes accel or
 * gyro code 1 to the chip unchanged.
 *
 * The decoder needs no such gate. The firmware corrects the rate codes before it
 * saves a config, and again when it loads one saved by older firmware, so the
 * codes it reports back are the rates that run.
 */
export const VERISENSE_LSM6DSV_OP_MODES_MIN_FW: VerisenseFirmwareVersion = {
  major: 2,
  minor: 2,
  internal: 0,
};

/** `LSM6DSV_OP_MODE_XL` codes (operational-config byte 18 bits 7..6). */
export const VERISENSE_LSM6DSV_OP_MODE_XL = Object.freeze({
  HIGH_PERFORMANCE: 0,
  /** 2 samples averaged. */
  LOW_POWER_1: 1,
  /** 4 samples averaged. */
  LOW_POWER_2: 2,
  /** 8 samples averaged. */
  LOW_POWER_3: 3,
} as const);

/** `LSM6DSV_OP_MODE_G` codes (operational-config byte 20 bit 2). */
export const VERISENSE_LSM6DSV_OP_MODE_G = Object.freeze({
  HIGH_PERFORMANCE: 0,
  LOW_POWER: 1,
} as const);

const LSM6DSV_ODR_OFF = 0;
const LSM6DSV_ODR_1HZ875 = 1;
const LSM6DSV_ODR_7HZ5 = 2;
const LSM6DSV_ODR_15HZ = 3;
const LSM6DSV_ODR_240HZ = 7;

/**
 * The accel rate code the firmware runs in the given mode: the code itself
 * when the mode has that rate, otherwise the mode is kept and the rate fixed
 * (DEV-1638, after the LSM6DSV datasheet DS13476 Table 51). High-performance
 * has no 1.875 Hz, which runs at 7.5 Hz. Low-power has no 7.5 Hz, which runs
 * at 15 Hz, and nothing above 240 Hz, which runs at 240 Hz. Off stays off.
 */
export function verisenseLsm6dsvAccelOdrForOpMode(odrCode: number, opMode: number): number {
  if (odrCode === LSM6DSV_ODR_OFF) return odrCode;
  if (opMode === VERISENSE_LSM6DSV_OP_MODE_XL.HIGH_PERFORMANCE) {
    return odrCode === LSM6DSV_ODR_1HZ875 ? LSM6DSV_ODR_7HZ5 : odrCode;
  }
  if (odrCode === LSM6DSV_ODR_7HZ5) return LSM6DSV_ODR_15HZ;
  if (odrCode > LSM6DSV_ODR_240HZ) return LSM6DSV_ODR_240HZ;
  return odrCode;
}

/**
 * The gyro rate code the firmware runs in the given mode, by the same rule
 * (datasheet Table 54): code 1 is reserved and runs at 7.5 Hz in either mode,
 * and low-power has nothing above 240 Hz.
 */
export function verisenseLsm6dsvGyroOdrForOpMode(odrCode: number, opMode: number): number {
  if (odrCode === LSM6DSV_ODR_1HZ875) return LSM6DSV_ODR_7HZ5;
  if (opMode !== VERISENSE_LSM6DSV_OP_MODE_G.HIGH_PERFORMANCE && odrCode > LSM6DSV_ODR_240HZ) {
    return LSM6DSV_ODR_240HZ;
  }
  return odrCode;
}

export type VerisenseLsm6dsvConfigIssueCode =
  /** The accel rate isn't one its mode has; the firmware will run another. */
  | 'lsm6dsv-accel-rate-not-in-mode'
  /** The gyro rate isn't one its mode has; the firmware will run another. */
  | 'lsm6dsv-gyro-rate-not-in-mode'
  /** A low-power mode is set, and this firmware ignores it. */
  | 'lsm6dsv-op-mode-not-supported'
  /** Accel or gyro code 1, which this firmware passes to the chip unchanged:
   * undefined for the accel in high-performance mode, reserved for the gyro. */
  | 'lsm6dsv-rate-undefined-on-firmware';

export interface VerisenseLsm6dsvConfigIssue {
  readonly code: VerisenseLsm6dsvConfigIssueCode;
  readonly message: string;
}

const LSM6DSV_ODR_LABEL_HZ = [
  'Off',
  '1.875 Hz',
  '7.5 Hz',
  '15 Hz',
  '30 Hz',
  '60 Hz',
  '120 Hz',
  '240 Hz',
  '480 Hz',
  '960 Hz',
  '1920 Hz',
  '3840 Hz',
  '7680 Hz',
];

function lsm6dsvOdrLabel(code: number): string {
  return LSM6DSV_ODR_LABEL_HZ[code] ?? `code ${code}`;
}

/**
 * LSM6DSV rate and mode settings that won't run as written (DEV-1638). Returns
 * an empty list when there is nothing to say, when neither accel nor gyro is
 * on, and for a board known to have no LSM6DSV.
 *
 * Nothing is changed: a host shows the messages, before a write say, and the
 * user decides. The firmware applies {@link verisenseLsm6dsvAccelOdrForOpMode}
 * and {@link verisenseLsm6dsvGyroOdrForOpMode} itself, from
 * {@link VERISENSE_LSM6DSV_OP_MODES_MIN_FW}.
 */
export function checkVerisenseLsm6dsvConfig(
  op: Uint8Array | null | undefined,
  ctx: {
    hardware?: VerisenseHardwareRevisionSource | null;
    firmware?: Partial<VerisenseFirmwareVersion> | null;
    /** Defaults to {@link VERISENSE_LSM6DSV_OP_MODES_MIN_FW}; `null` means no
     * firmware honours the fields. */
    fixedFrom?: VerisenseFirmwareVersion | null;
  } = {},
): VerisenseLsm6dsvConfigIssue[] {
  const issues: VerisenseLsm6dsvConfigIssue[] = [];
  if (!op || op.length <= OP_IDX.LSM6DSV_CFG_2) return issues;

  const hw = getVerisenseHardwareRevision(ctx.hardware);
  if (hw && !isVerisenseSecondGenerationHardware(hw.major, hw.minor)) return issues;

  const accelOn = opBit(op, 'ACCEL_2_EN');
  const gyroOn = opBit(op, 'GYRO_EN');
  if (!accelOn && !gyroOn) return issues;

  const fixedFrom = ctx.fixedFrom === undefined ? VERISENSE_LSM6DSV_OP_MODES_MIN_FW : ctx.fixedFrom;
  const supported =
    !!fixedFrom && !!ctx.firmware && compareVerisenseFirmwareVersion(ctx.firmware, fixedFrom) >= 0;

  const odrXl = opFieldValue(op, 'LSM6DSV_ODR_XL');
  const modeXl = opFieldValue(op, 'LSM6DSV_OP_MODE_XL');
  const odrG = opFieldValue(op, 'LSM6DSV_ODR_G');
  const modeG = opFieldValue(op, 'LSM6DSV_OP_MODE_G');

  if (supported) {
    const runXl = verisenseLsm6dsvAccelOdrForOpMode(odrXl, modeXl);
    if (accelOn && runXl !== odrXl) {
      issues.push({
        code: 'lsm6dsv-accel-rate-not-in-mode',
        message:
          `Accel ${lsm6dsvOdrLabel(odrXl)} isn't available in the selected Accel Mode, so the ` +
          `sensor will run the accel at ${lsm6dsvOdrLabel(runXl)}. 1.875 Hz needs a low-power ` +
          'mode; 7.5 Hz and above 240 Hz need high-performance.',
      });
    }
    const runG = verisenseLsm6dsvGyroOdrForOpMode(odrG, modeG);
    if (gyroOn && runG !== odrG) {
      issues.push({
        code: 'lsm6dsv-gyro-rate-not-in-mode',
        message:
          odrG === LSM6DSV_ODR_1HZ875
            ? 'The gyro has no 1.875 Hz rate, so the sensor will run the gyro at 7.5 Hz.'
            : `Gyro ${lsm6dsvOdrLabel(odrG)} isn't available in low-power mode, so the sensor ` +
              `will run the gyro at ${lsm6dsvOdrLabel(runG)}.`,
      });
    }
    return issues;
  }

  if ((accelOn && modeXl !== 0) || (gyroOn && modeG !== 0)) {
    issues.push({
      code: 'lsm6dsv-op-mode-not-supported',
      message:
        'This firmware ignores the LSM6DSV Accel/Gyro Mode and runs both in high-performance ' +
        'mode. Update the firmware to use a low-power mode.',
    });
  }
  if ((accelOn && odrXl === LSM6DSV_ODR_1HZ875) || (gyroOn && odrG === LSM6DSV_ODR_1HZ875)) {
    issues.push({
      code: 'lsm6dsv-rate-undefined-on-firmware',
      message:
        'This firmware runs the LSM6DSV in high-performance mode, which has no 1.875 Hz rate ' +
        '(the gyro has none at all), so the rate the sensor records at is undefined. Choose ' +
        '7.5 Hz or faster.',
    });
  }
  return issues;
}
