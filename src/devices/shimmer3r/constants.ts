/**
 * Shimmer3R BLE protocol opcodes.
 * Values taken directly from the Shimmer3 firmware header.
 */
/**
 * Feature ids for the SET_FEATURE (0xB7) command: `[0xB7][featureId][value]`.
 * Mirrors the FEATURE_* enum in log-and-stream-common
 * `Comms/shimmer_bt_uart.h`.
 */
export const BT_FEATURE = Object.freeze({
  NONE: 0,
  /** Shimmer3 RN4678 error LEDs. */
  RN4678_ERROR_LEDS: 1,
  /**
   * Arm a one-shot soft reboot that fires when the host disconnects. Lets a
   * host apply settings only read at boot (e.g. the EEPROM brand record's
   * advertising names) without the user power-cycling the device. Firmware
   * skips the reboot while sensing, so an armed request can never truncate an
   * active SD recording.
   */
  REBOOT_ON_DISCONNECT: 2,
  /**
   * Stream the event channel's records to this host, as
   * `[0x8A][0xBB][len][record][CRC-16]` frames (DEV-971; log-and-stream-common
   * `docs/SHIMMER3_BT_COMMUNICATION_PROTOCOL.md` §7.15). Per connection: cleared
   * on connect and disconnect. Firmware without the event channel NACKs it.
   */
  EVENT_STREAM: 3,
} as const);

export const OPCODES = Object.freeze({
  DATA_PACKET: 0x00,
  INQUIRY_COMMAND: 0x01,
  INQUIRY_RESPONSE: 0x02,
  GET_SAMPLING_RATE_COMMAND: 0x03,
  SAMPLING_RATE_RESPONSE: 0x04,
  SET_SAMPLING_RATE_COMMAND: 0x05,
  TOGGLE_LED_COMMAND: 0x06,
  START_STREAMING_COMMAND: 0x07,
  SET_SENSORS_COMMAND: 0x08,
  SET_WR_ACCEL_RANGE_COMMAND: 0x09,
  WR_ACCEL_RANGE_RESPONSE: 0x0a,
  GET_WR_ACCEL_RANGE_COMMAND: 0x0b,
  SET_CONFIG_SETUP_BYTES_COMMAND: 0x0e,
  CONFIG_SETUP_BYTES_RESPONSE: 0x0f,
  GET_CONFIG_SETUP_BYTES_COMMAND: 0x10,
  SET_LN_ACCEL_CALIBRATION_COMMAND: 0x11,
  LN_ACCEL_CALIBRATION_RESPONSE: 0x12,
  GET_LN_ACCEL_CALIBRATION_COMMAND: 0x13,
  SET_GYRO_CALIBRATION_COMMAND: 0x14,
  GYRO_CALIBRATION_RESPONSE: 0x15,
  GET_GYRO_CALIBRATION_COMMAND: 0x16,
  SET_MAG_CALIBRATION_COMMAND: 0x17,
  MAG_CALIBRATION_RESPONSE: 0x18,
  GET_MAG_CALIBRATION_COMMAND: 0x19,
  SET_WR_ACCEL_CALIBRATION_COMMAND: 0x1a,
  WR_ACCEL_CALIBRATION_RESPONSE: 0x1b,
  GET_WR_ACCEL_CALIBRATION_COMMAND: 0x1c,
  STOP_STREAMING_COMMAND: 0x20,
  SET_GSR_RANGE_COMMAND: 0x21,
  GSR_RANGE_RESPONSE: 0x22,
  GET_GSR_RANGE_COMMAND: 0x23,
  DEVICE_VERSION_RESPONSE: 0x25,
  GET_ALL_CALIBRATION_COMMAND: 0x2c,
  ALL_CALIBRATION_RESPONSE: 0x2d,
  GET_FW_VERSION_COMMAND: 0x2e,
  FW_VERSION_RESPONSE: 0x2f,
  SET_CHARGE_STATUS_LED_COMMAND: 0x30,
  CHARGE_STATUS_LED_RESPONSE: 0x31,
  GET_CHARGE_STATUS_LED_COMMAND: 0x32,
  BUFFER_SIZE_RESPONSE: 0x35,
  GET_BUFFER_SIZE_COMMAND: 0x36,
  SET_MAG_GAIN_COMMAND: 0x37,
  MAG_GAIN_RESPONSE: 0x38,
  GET_MAG_GAIN_COMMAND: 0x39,
  SET_MAG_SAMPLING_RATE_COMMAND: 0x3a,
  MAG_SAMPLING_RATE_RESPONSE: 0x3b,
  GET_MAG_SAMPLING_RATE_COMMAND: 0x3c,
  UNIQUE_SERIAL_RESPONSE: 0x3d,
  GET_UNIQUE_SERIAL_COMMAND: 0x3e,
  GET_DEVICE_VERSION_COMMAND: 0x3f,
  SET_WR_ACCEL_SAMPLING_RATE_COMMAND: 0x40,
  WR_ACCEL_SAMPLING_RATE_RESPONSE: 0x41,
  GET_WR_ACCEL_SAMPLING_RATE_COMMAND: 0x42,
  SET_WR_ACCEL_LPMODE_COMMAND: 0x43,
  WR_ACCEL_LPMODE_RESPONSE: 0x44,
  GET_WR_ACCEL_LPMODE_COMMAND: 0x45,
  SET_WR_ACCEL_HRMODE_COMMAND: 0x46,
  WR_ACCEL_HRMODE_RESPONSE: 0x47,
  GET_WR_ACCEL_HRMODE_COMMAND: 0x48,
  SET_GYRO_RANGE_COMMAND: 0x49,
  GYRO_RANGE_RESPONSE: 0x4a,
  GET_GYRO_RANGE_COMMAND: 0x4b,
  SET_GYRO_SAMPLING_RATE_COMMAND: 0x4c,
  GYRO_SAMPLING_RATE_RESPONSE: 0x4d,
  GET_GYRO_SAMPLING_RATE_COMMAND: 0x4e,
  SET_ALT_ACCEL_RANGE_COMMAND: 0x4f,
  ALT_ACCEL_RANGE_RESPONSE: 0x50,
  GET_ALT_ACCEL_RANGE_COMMAND: 0x51,
  SET_PRESSURE_OVERSAMPLING_RATIO_COMMAND: 0x52,
  PRESSURE_OVERSAMPLING_RATIO_RESPONSE: 0x53,
  GET_PRESSURE_OVERSAMPLING_RATIO_COMMAND: 0x54,
  BMP180_CALIBRATION_COEFFICIENTS_RESPONSE: 0x58,
  GET_BMP180_CALIBRATION_COEFFICIENTS_COMMAND: 0x59,
  RESET_TO_DEFAULT_CONFIGURATION_COMMAND: 0x5a,
  RESET_CALIBRATION_VALUE_COMMAND: 0x5b,
  MPU9150_MAG_SENS_ADJ_VALS_RESPONSE: 0x5c,
  GET_MPU9150_MAG_SENS_ADJ_VALS_COMMAND: 0x5d,
  SET_INTERNAL_EXP_POWER_ENABLE_COMMAND: 0x5e,
  INTERNAL_EXP_POWER_ENABLE_RESPONSE: 0x5f,
  GET_INTERNAL_EXP_POWER_ENABLE_COMMAND: 0x60,
  SET_EXG_REGS_COMMAND: 0x61,
  EXG_REGS_RESPONSE: 0x62,
  GET_EXG_REGS_COMMAND: 0x63,
  SET_DAUGHTER_CARD_ID_COMMAND: 0x64,
  DAUGHTER_CARD_ID_RESPONSE: 0x65,
  GET_DAUGHTER_CARD_ID_COMMAND: 0x66,
  SET_DAUGHTER_CARD_MEM_COMMAND: 0x67,
  DAUGHTER_CARD_MEM_RESPONSE: 0x68,
  GET_DAUGHTER_CARD_MEM_COMMAND: 0x69,
  SET_DERIVED_CHANNEL_BYTES: 0x6d,
  DERIVED_CHANNEL_BYTES_RESPONSE: 0x6e,
  GET_DERIVED_CHANNEL_BYTES: 0x6f,
  START_SDBT_COMMAND: 0x70,
  STATUS_RESPONSE: 0x71,
  GET_STATUS_COMMAND: 0x72,
  SET_TRIAL_CONFIG_COMMAND: 0x73,
  TRIAL_CONFIG_RESPONSE: 0x74,
  GET_TRIAL_CONFIG_COMMAND: 0x75,
  SET_CENTER_COMMAND: 0x76,
  CENTER_RESPONSE: 0x77,
  GET_CENTER_COMMAND: 0x78,
  SET_SHIMMERNAME_COMMAND: 0x79,
  SHIMMERNAME_RESPONSE: 0x7a,
  GET_SHIMMERNAME_COMMAND: 0x7b,
  SET_EXPID_COMMAND: 0x7c,
  EXPID_RESPONSE: 0x7d,
  GET_EXPID_COMMAND: 0x7e,
  SET_MYID_COMMAND: 0x7f,
  MYID_RESPONSE: 0x80,
  GET_MYID_COMMAND: 0x81,
  SET_NSHIMMER_COMMAND: 0x82,
  NSHIMMER_RESPONSE: 0x83,
  GET_NSHIMMER_COMMAND: 0x84,
  SET_CONFIGTIME_COMMAND: 0x85,
  CONFIGTIME_RESPONSE: 0x86,
  GET_CONFIGTIME_COMMAND: 0x87,
  DIR_RESPONSE: 0x88,
  GET_DIR_COMMAND: 0x89,
  INSTREAM_CMD_RESPONSE: 0x8a,
  SET_CRC_COMMAND: 0x8b,
  SET_INFOMEM_COMMAND: 0x8c,
  INFOMEM_RESPONSE: 0x8d,
  GET_INFOMEM_COMMAND: 0x8e,
  SET_RWC_COMMAND: 0x8f,
  RWC_RESPONSE: 0x90,
  GET_RWC_COMMAND: 0x91,
  START_LOGGING_COMMAND: 0x92,
  STOP_LOGGING_COMMAND: 0x93,
  VBATT_RESPONSE: 0x94,
  GET_VBATT_COMMAND: 0x95,
  TEST_CONNECTION_COMMAND: 0x96,
  STOP_SDBT_COMMAND: 0x97,
  SET_CALIB_DUMP_COMMAND: 0x98,
  RSP_CALIB_DUMP_COMMAND: 0x99,
  GET_CALIB_DUMP_COMMAND: 0x9a,
  UPD_CALIB_DUMP_COMMAND: 0x9b,
  UPD_SDLOG_CFG_COMMAND: 0x9c,
  BMP280_CALIBRATION_COEFFICIENTS_RESPONSE: 0x9f,
  GET_BMP280_CALIBRATION_COEFFICIENTS_COMMAND: 0xa0,
  GET_BT_VERSION_STR_COMMAND: 0xa1,
  BT_VERSION_STR_RESPONSE: 0xa2,
  SET_INSTREAM_RESPONSE_ACK_PREFIX_STATE: 0xa3,
  SET_DATA_RATE_TEST: 0xa4,
  DATA_RATE_TEST_RESPONSE: 0xa5,
  PRESSURE_CALIBRATION_COEFFICIENTS_RESPONSE: 0xa6,
  GET_PRESSURE_CALIBRATION_COEFFICIENTS_COMMAND: 0xa7,
  SET_FACTORY_TEST: 0xa8,
  SET_ALT_ACCEL_CALIBRATION_COMMAND: 0xa9,
  ALT_ACCEL_CALIBRATION_RESPONSE: 0xaa,
  GET_ALT_ACCEL_CALIBRATION_COMMAND: 0xab,
  SET_ALT_ACCEL_SAMPLING_RATE_COMMAND: 0xac,
  ALT_ACCEL_SAMPLING_RATE_RESPONSE: 0xad,
  GET_ALT_ACCEL_SAMPLING_RATE_COMMAND: 0xae,
  SET_ALT_MAG_CALIBRATION_COMMAND: 0xaf,
  ALT_MAG_CALIBRATION_RESPONSE: 0xb0,
  GET_ALT_MAG_CALIBRATION_COMMAND: 0xb1,
  SET_ALT_MAG_SAMPLING_RATE_COMMAND: 0xb2,
  ALT_MAG_SAMPLING_RATE_RESPONSE: 0xb3,
  GET_ALT_MAG_SAMPLING_RATE_COMMAND: 0xb4,
  DUMMY_COMMAND: 0xb5,
  RESET_BT_ERROR_COUNTS: 0xb6,
  SET_FEATURE: 0xb7,
  /** Event channel (DEV-971): `[0xB9]` → `[ACK][0xBA][status × 9]`. */
  GET_EVENT_CHANNEL_STATUS_COMMAND: 0xb9,
  EVENT_CHANNEL_STATUS_RESPONSE: 0xba,
  /** Event channel record frame, under the `0x8A` in-stream prefix. */
  EVENT_RECORD_RESPONSE: 0xbb,
  /**
   * Audio recording (DEV-99): `[0xBC]` → `[ACK][0xBD][status × 32]`. Firmware
   * before DEV-99 has no command 0xBC and drops it unanswered.
   */
  GET_AUDIO_STATUS_COMMAND: 0xbc,
  AUDIO_STATUS_RESPONSE: 0xbd,
  SET_SD_SYNC_COMMAND: 0xe0,
  SD_SYNC_RESPONSE: 0xe1,
  NACK_COMMAND_PROCESSED: 0xfe,
  ACK_COMMAND_PROCESSED: 0xff,
} as const);

export type Opcode = (typeof OPCODES)[keyof typeof OPCODES];

/**
 * Timing for a byte-stream link: Web Serial, over a Bluetooth Classic COM port
 * or over USB.
 *
 * A Bluetooth Classic link that has carried nothing for a while answers its
 * next command late. shimmer-host-core measured about 1.8 s after 10-20 s of
 * quiet, on Windows, with a Shimmer3 and a Shimmer3R alike. On a Shimmer3
 * (RN4678) over Web Serial on 20 Nov 2026 (DEV-1516), the first battery read
 * after a minute's quiet took 1.1 s to over 1.5 s. BLE does not slow down this
 * way. The rule here is the one shimmer-host-core and the Java driver follow.
 */
export const BYTE_STREAM_LINK = Object.freeze({
  /**
   * How long the link may carry nothing before the client sends a command to
   * keep it awake. The Java driver's `TIMER_READ_STATUS_PERIOD` and
   * shimmer-host-core's `STATUS_READ_PERIOD_MS`. This is the default for
   * `Shimmer3RClient.idleKeepAliveMs`.
   */
  KEEP_ALIVE_IDLE_MS: 5000,
  /**
   * The shortest ACK wait a command gets on this link, whatever its caller
   * asked for. shimmer-host-core's `DEFAULT_TIMEOUT_MS`. It covers the first
   * command after a quiet the keep-alive did not prevent: one sent while the
   * keep-alive was off, paused, or still waiting out its idle period.
   */
  MIN_ACK_WAIT_MS: 2000,
  /**
   * When a keep-alive is due but the link is busy, how long before it looks
   * again: shimmer-host-core's `BATTERY_RETRY_MS`.
   */
  KEEP_ALIVE_RETRY_MS: 1000,
} as const);

/**
 * Default BLE service / characteristic UUIDs for Shimmer3R.
 *
 * The Shimmer3R's BLE transport is the CYW20820 module's CYSPP profile. Per the
 * EZ-Serial firmware platform user guide the service exposes three
 * characteristics, and which one you subscribe to decides the throughput:
 *
 * - `…ca101` Acknowledged Data (Write, **Indicate**) — "guaranteed
 *   reliability". Every payload costs an application-level confirmation round
 *   trip, so at a 7.5 ms connection interval one PDU takes two intervals.
 * - `…ca102` Unacknowledged Data (Write without response, **Notify**) — the
 *   guide's "faster potential throughput" path. One characteristic serves both
 *   directions. Loss of the ATT-level confirmation only: the BLE link layer
 *   still retransmits and preserves ordering, and LiteProtocol frames carry
 *   their own integrity checks on top.
 * - `…ca103` RX Flow (Indicate) — the server indicates when it can no longer
 *   safely receive new data.
 */
export const SHIMMER3R_DEFAULTS = Object.freeze({
  SERVICE_UUID: '65333333-a115-11e2-9e9a-0800200ca100',
  /** Unacknowledged Data — host → device writes (write without response). */
  CHAR_RX_UUID: '65333333-a115-11e2-9e9a-0800200ca102',
  /**
   * Device → host subscription. The Unacknowledged Data characteristic, which
   * is notify-capable and therefore does not pay a confirmation round trip per
   * payload — the same characteristic {@link CHAR_RX_UUID} writes to, which is
   * the documented CYSPP client pattern.
   *
   * This was `…ca101` (Acknowledged Data) up to SDK 0.2.1. That characteristic
   * is Indicate-only, so `startNotifications()` subscribed for indications and
   * device → host throughput was capped at one PDU per two connection
   * intervals — measured ~32 KB/s against a Windows 11 host, with an HCI
   * capture confirming ATT indications (opcode 0x1D) and one confirmation per
   * PDU. {@link WebBluetoothTransportOptions.notifyCharUUIDFallback} keeps the
   * old characteristic reachable if a device does not offer this one.
   */
  CHAR_TX_UUID: '65333333-a115-11e2-9e9a-0800200ca102',
  /** Acknowledged Data — the pre-0.2.2 device → host subscription. */
  CHAR_TX_ACKED_UUID: '65333333-a115-11e2-9e9a-0800200ca101',
  /**
   * RX Flow. Indicates that the device can no longer safely receive new data;
   * see {@link WebBluetoothTransportOptions.rxFlowCharUUID}.
   */
  CHAR_RX_FLOW_UUID: '65333333-a115-11e2-9e9a-0800200ca103',
  /**
   * The most bytes the host puts in one BLE write to the Shimmer3R: longer
   * commands go as pieces of this many bytes, which the firmware reads as one
   * stream, as it reads Bluetooth Classic
   * ({@link WebBluetoothTransportOptions.maxWriteBytes}).
   *
   * The IF820's module firmware v1.4.16.16, which every shipped Shimmer3R
   * runs, never answers a single write of 64 bytes or more (DEV-1645). The
   * command goes unACKed and that connection stops answering; from Chrome the
   * link drops. A new connection recovers, with no power cycle. Measured on
   * 1 Dec 2026 with a 132-byte SET_INFOMEM on units F3F8 and 5307: one write,
   * and pieces of 128, 100 or 64 bytes, failed every time, and pieces of
   * 20 to 63 bytes were ACKed every time. The same holds on the acknowledged
   * data characteristic (`…ca101`, write with response). v1.4.18.18 test
   * builds took every size.
   *
   * 20 is what one write carries at the smallest MTU (23), so every link
   * takes it. Commands are short: the longest, 132 bytes, costs seven writes.
   */
  BLE_MAX_WRITE_BYTES: 20,
} as const);

/**
 * Timestamp field descriptors keyed by width.
 * Shimmer3R firmware ≥ v1.0.22 always uses u24.
 */
export const TIMESTAMP_FIELD = Object.freeze({
  u16: { name: 'TIMESTAMP', fmt: 'u16', endian: 'le', sizeBytes: 2 },
  u24: { name: 'TIMESTAMP', fmt: 'u24', endian: 'le', sizeBytes: 3 },
} as const);

export type TimestampFmt = 'u16' | 'u24';

/** GSR signal name constant used in ObjectCluster fields. */
export const GSR_NAME = 'GSR';

/** ADC limit below which GSR range-3 calibration is clamped. */
export const GSR_UNCAL_LIMIT_RANGE3 = 683;

/**
 * Shimmer3R GSR resistance min/max per hardware range (kΩ).
 * Index 0 = range 0 (8–63 kΩ) … index 3 = range 3 (680–4700 kΩ).
 */
export const SHIMMER3_GSR_RESISTANCE_MIN_MAX_KOHMS: ReadonlyArray<[number, number]> = [
  [8.0, 63.0],
  [63.0, 220.0],
  [220.0, 680.0],
  [680.0, 4700.0],
];
