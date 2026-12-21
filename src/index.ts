/**
 * @shimmerresearch/shimmer-web-sdk
 *
 * Web Bluetooth SDK for Shimmer sensor devices.
 *
 * Exports:
 * - {@link Shimmer3RClient} — Shimmer3R BLE client
 * - {@link Shimmer3Client} — Classic-Bluetooth (RFCOMM/SPP) Shimmer3 client
 * - {@link VerisenseBleDevice} — Verisense BLE + Web Serial client
 * - {@link ObjectCluster} — shared sensor data frame container
 * - {@link SensorBitmapShimmer3} — Shimmer3R sensor enable bitmasks
 * - {@link BaseShimmerClient} — abstract base class for custom device clients
 *
 * @packageDocumentation
 */

// Core
export { SDK_VERSION } from './version.js';
export { ObjectCluster } from './core/ObjectCluster.js';
export { BaseShimmerClient } from './core/BaseShimmerClient.js';

// Platform capability + guidance (gate on capability, message on platform)
export {
  describePlatformSupport,
  transportAvailability,
  transportAdvice,
} from './core/platformSupport.js';
export type {
  PlatformSupport,
  NavigatorLike,
  TransportNeed,
  Availability,
} from './core/platformSupport.js';

// Transport abstraction (pluggable byte pipes)
export {
  WebBluetoothTransport,
  WebSerialTransport,
  LoopbackTransport,
} from './core/transport/index.js';
// The control lines a serial port is opened with, as Consensys opens it (DEV-1636)
export {
  consensysSerialControlLines,
  FTDI_USB_VENDOR_ID,
  type SerialControlLines,
} from './core/transport/serialControlLines.js';
export type {
  ShimmerTransport,
  ShimmerTransportKind,
  TransportCapabilities,
  TransportWriteOptions,
  Unsubscribe,
  DiscoveredDevice,
  DeviceKind,
  TransportScanner,
  WebBluetoothTransportOptions,
  WebSerialTransportOptions,
  LoopbackTransportOptions,
  LoopbackWrite,
} from './core/transport/index.js';
export { isUniformByteArray } from './core/arrayBuffer.js';
export type {
  IShimmerClient,
  ShimmerClientOptions,
  SensorField,
  FieldKind,
  InertialCalibration,
} from './core/types.js';
// CSV emission for decoded frames. Fix the column set once with
// `objectClusterColumns`, then project every frame with `objectClusterRow`: a
// per-frame column set shifts cells the moment a frame's field list differs.
export { csvCell, csvRow, objectClusterColumns, objectClusterRow } from './core/csv.js';
export type { ObjectClusterColumn, ObjectClusterColumnOptions } from './core/csv.js';
// CSV recording of a live stream to a file the user picks (DEV-1116): the
// ObjectCluster recorder, and the one-file writer every recorder is built on.
export { createCsvRecorder, createCsvTableWriter, downloadCsvBlob } from './core/csvRecorder.js';
export type {
  CsvByteSink,
  CsvDownload,
  CsvFileResult,
  CsvRecorder,
  CsvRecorderColumn,
  CsvRecorderFrame,
  CsvRecorderLog,
  CsvRecorderOptions,
  CsvTableWriter,
  CsvTableWriterOptions,
} from './core/csvRecorder.js';
// Verisense streams record one CSV per sensor stream, in a picked folder.
export {
  VERISENSE_STREAM_CSV_TIME_COLUMNS,
  createVerisenseStreamRecorder,
  verisenseStreamCsvKey,
  verisenseStreamCsvLayout,
} from './devices/verisense/streamCsv.js';
export type {
  VerisenseStreamCsvColumn,
  VerisenseStreamCsvFile,
  VerisenseStreamCsvLayout,
  VerisenseStreamFileProgress,
  VerisenseStreamFileResult,
  VerisenseStreamRecorder,
  VerisenseStreamRecorderOptions,
  VerisenseStreamRecordingResult,
} from './devices/verisense/streamCsv.js';
export { RtcDriftMonitor } from './core/RtcDriftMonitor.js';
export type {
  RtcDriftSampleInput,
  RtcDriftSample,
  RtcDriftSampleEvent,
  RtcDriftMonitorOptions,
} from './core/RtcDriftMonitor.js';
export { StreamStatsTracker } from './core/StreamStats.js';
export type {
  StreamContribution,
  StreamLossStats,
  SensorStreamStats,
  StreamStatsSnapshot,
} from './core/StreamStats.js';
export {
  DEFAULT_RECONNECT_POLICY,
  nextReconnectDelayMs,
  planStreamResume,
  reconnectDelayMs,
  resolveReconnectPolicy,
  startAutoReconnect,
} from './core/autoReconnect.js';
export type {
  ActivityAtDrop,
  AutoReconnectAbandoned,
  AutoReconnectAbandonReason,
  AutoReconnectAttempt,
  AutoReconnectFailure,
  AutoReconnectHandle,
  AutoReconnectOptions,
  AutoReconnectOutcome,
  AutoReconnectResult,
  AutoReconnectTimers,
  ReconnectPolicy,
  StreamResumeAction,
} from './core/autoReconnect.js';

// Shimmer3R
export { Shimmer3RClient, LogStartRefusedError } from './devices/shimmer3r/Shimmer3RClient.js';
export type { Shimmer3RClientOptions } from './devices/shimmer3r/Shimmer3RClient.js';
export { SensorBitmapShimmer3, channelIdToSensorBit } from './devices/shimmer3r/SensorBitmap.js';
export type { SensorBitmapShimmer3Key } from './devices/shimmer3r/SensorBitmap.js';
export {
  OPCODES,
  BT_FEATURE,
  SHIMMER3R_DEFAULTS,
  BYTE_STREAM_LINK,
  TIMESTAMP_FIELD,
  GSR_NAME,
} from './devices/shimmer3r/constants.js';
export type { TimestampFmt, Opcode } from './devices/shimmer3r/constants.js';
// Bluetooth link CRC (SET_CRC_COMMAND). Device-to-host only: the firmware never
// checks a CRC on a command, so a host only has to verify what it receives.
// The firmware pairs after those say which firmware setCrcMode refuses, and on
// which it turns the status push's ACK prefix off before a 2-byte CRC, for
// consumers that want to tell their users why.
export {
  CRC_MODE,
  isCrcMode,
  crcTrailerBytes,
  appendCrc,
  verifyCrc,
  SHIMMER3R_LINK_CRC_MIN_FIRMWARE,
  keepsLinkCrcWhenSensingStops,
  SHIMMER3R_STATUS_PUSH_BUFFER_FIX_FIRMWARE,
  twoByteCrcOverrunsStatusPush,
} from './devices/shimmer3r/crcMode.js';
export type { CrcMode } from './devices/shimmer3r/crcMode.js';
// Message framing for a Shimmer3R over an unframed byte stream (Web Serial, or
// the COM port a Classic-Bluetooth pairing creates) — needed only when writing
// a custom transport; the clients apply it themselves.
//
// NEED_MORE / RESYNC are the canonical sentinels every framer returns. The
// SHIMMER3_* and WIRED_* aliases further down are the older per-device copies,
// kept for compatibility and identical in value.
export { NEED_MORE, RESYNC, drainByteStream } from './core/framing.js';
export type {
  MessageLengthFn,
  DrainVerdict,
  DropReason,
  DrainOptions,
  DrainResult,
} from './core/framing.js';
export {
  shimmer3rControlMessageLength,
  SHIMMER3R_RESPONSE_PAYLOAD_LENGTHS,
  SHIMMER3R_INQ_NUM_CHANNELS_OFFSET,
  SHIMMER3R_INQ_CHANNELS_OFFSET,
  inquiryNumChannelsOffset,
} from './devices/shimmer3r/streamFraming.js';
/**
 * Per-device length inputs: the STATUS_RESPONSE span, 2 bytes from a Shimmer3R
 * on LogAndStream v1.00.024 or later, else 1 (`statusPayloadBytesFor`), or
 * `'unknown'` before the versions are read; and the generation whose
 * INQUIRY_RESPONSE layout to size (DEV-1514).
 */
export type { Shimmer3RFramingOptions } from './devices/shimmer3r/streamFraming.js';
/**
 * Decode a STATUS_RESPONSE payload — what the sensor is doing right now
 * (docked / sensing / logging / streaming / SD present / RTC set). Shared by
 * both families: `Shimmer3RClient.getStatus` and the unsolicited pushes the
 * firmware sends when any of those change. The other two say how many status
 * bytes a device sends, which depends on its firmware as well as its hardware.
 */
export {
  parseShimmer3StatusBytes,
  SHIMMER3R_TWO_BYTE_STATUS_MIN_FIRMWARE,
  statusPayloadBytesFor,
} from './devices/shimmer3r/protocol.js';
export type { Shimmer3DeviceStatus } from './devices/shimmer3r/protocol.js';
export {
  CHANNEL_FORMATS,
  CHANNEL_FORMAT_OVERRIDES,
  SHIMMER3_OLD_IMU_MAG_FORMATS,
  UNKNOWN_CHANNEL_ASSUMED_BYTES,
  isGenerationSensitiveChannel,
  channelLayoutDiffersByGeneration,
  channelFormatsFor,
  resolveChannelFormat,
  generationFromHardwareVersion,
} from './devices/shimmer3r/channelFormats.js';
export type { ChannelFormat, ShimmerGeneration } from './devices/shimmer3r/channelFormats.js';
/**
 * The generation-aware stream-schema builder both clients use. `trusted` on the
 * result says whether the byte offsets can be relied on — see
 * {@link StreamSchemaBase.trusted}.
 */
export { buildStreamSchema } from './devices/shimmer3r/streamSchema.js';
export type {
  StreamSchemaBase,
  StreamSchemaField,
  BuildStreamSchemaOptions,
} from './devices/shimmer3r/streamSchema.js';
export {
  calibrateU12AdcValue,
  calibrateShimmer3RAdcChannel,
  calibrateGsrDataToResistanceFromAmplifierEq,
  nudgeGsrResistance,
  getOversamplingRatioADS1292R,
} from './devices/shimmer3r/calibration.js';

// Factory self-test — the suite the firmware runs at the factory, driven over
// Bluetooth (`Shimmer3RClient.runFactoryTest`) or the dock UART
// (`WiredShimmerClient.runFactoryTest`). The type table and the LiteProtocol
// ACK classifier are pure; the runner state machine is inside the clients.
export {
  SHIMMER3_FACTORY_TEST_TYPE,
  SHIMMER3_FACTORY_TEST_TYPES,
  shimmer3FactoryTestTypeInfo,
  requireShimmer3FactoryTestType,
  shimmer3FactoryTestRefusal,
  SHIMMER3_FACTORY_TEST_MIN_FIRMWARE,
  buildSetFactoryTestCommand,
  classifyLiteProtocolAck,
} from './devices/shimmer3r/factoryTest.js';
export type {
  Shimmer3FactoryTestType,
  Shimmer3FactoryTestTypeInfo,
} from './devices/shimmer3r/factoryTest.js';
export {
  FactoryTestError,
  FACTORY_TEST_NACK_MESSAGE,
  FACTORY_TEST_ACK_TIMEOUT_MS,
  FACTORY_TEST_IDLE_FLOOR_MS,
  FACTORY_TEST_DRAIN_IDLE_MS,
} from './devices/factoryTest/capture.js';
export type {
  FactoryTestState,
  FactoryTestFailureReason,
  FactoryTestRunOptions,
  AckVerdict,
} from './devices/factoryTest/capture.js';
export {
  VerisensePpgLedTestError,
  isVerisensePpgLedTestError,
  classifyPpgLedTestFailure,
  resolveHardwarePpgSupport,
} from './devices/verisense/ppgLedTest.js';
export type { VerisensePpgLedTestFailureReason } from './devices/verisense/ppgLedTest.js';

// EEPROM brand (advertising name) record — shared by Shimmer3/Shimmer3R over
// BLE/BT (readDaughterCardMem) and the dock UART / USB-C (CARD_MEM)
export {
  BRAND_RECORD_HOST_OFFSET,
  BRAND_RECORD_SIZE,
  BRAND_RECORD_MAGIC,
  BRAND_RECORD_LAYOUT_VER,
  BRAND_BT_CLASSIC_MAX_CHARS,
  BRAND_BLE_MAX_CHARS,
  BRAND_BLE_MAX_CHARS_SHIMMER3,
  BRAND_USB_PRODUCT_MAX_CHARS,
  BRAND_USB_MANUFACTURER_MAX_CHARS,
  BRAND_PLATFORM,
  brandNameProblem,
  parseBrandRecord,
  buildBrandRecord,
  buildBlankBrandRecord,
} from './devices/brandRecord.js';
export type { BrandRecord, BrandRecordFields } from './devices/brandRecord.js';
// Shimmer3R SD-card file transfer (Shimmer3R FW >= v1.01.011; no Shimmer3
// release serves it — SD_TRANSFER_MIN_FIRMWARE)
export {
  SD_TRANSFER_OPCODES,
  SD_TRANSFER_MIN_FIRMWARE,
  SD_STATUS,
  SD_XFER,
  SD_ATTR_DIR,
  SD_ATTR_NAME_TRUNCATED,
  SD_MAX_PATH_LEN,
  SD_BLOCK_PAYLOAD_MIN,
  SD_BLOCK_PAYLOAD_MAX,
  SD_BLOCK_PAYLOAD_DEFAULT,
  SD_ABORT_WAIT_MS,
  SdTransferError,
  sdStatusToString,
  sdXferStatusToString,
  sdCrc16,
  fatDateTimeToDate,
  encodeSdPath,
  buildListDirCmd,
  buildStatCmd,
  buildDeleteCmd,
  buildFreeSpaceCmd,
  buildAbortCmd,
  buildReadCmd,
  parseListDirRsp,
  parseStatRsp,
  parseFreeSpaceRsp,
  parseDeleteRsp,
  tryExtractSdMessage,
  sdMessageSpan,
} from './devices/shimmer3r/sdTransfer/protocol.js';
export type {
  SdDirEntry,
  SdFileStat,
  SdCardSpace,
  SdDataFrame,
  SdStatusFrame,
  SdOneShotResponse,
  SdMessage,
  SdListDirPage,
  SdExtractResult,
} from './devices/shimmer3r/sdTransfer/protocol.js';
export {
  enumerateSdTree,
  downloadSdTree,
  deleteDownloadedFromCard,
  formatSdImportStamp,
  consensysBackupSegments,
  consensysMacFolderName,
  CONSENSYS_UNKNOWN_DEVICE,
} from './devices/shimmer3r/sdTransfer/Shimmer3RSdTransfer.js';
export type {
  SdDestinationLayout,
  SdRemoteFile,
  SdRemoteTree,
  SdTransferProgress,
  DownloadSdTreeOptions,
  SdTransferSummary,
} from './devices/shimmer3r/sdTransfer/Shimmer3RSdTransfer.js';

// Shimmer3R Bluetooth module (IF820) OTA firmware update over BLE (DEV-1164)
export {
  IF820_OTA,
  IF820_OTA_SERVICE_UUIDS,
  IF820_OTA_COMMAND,
  IF820_OTA_STATUS,
  IF820_OTA_DEFAULT_CHUNK_SIZE,
  IF820_OTA_FAST_CHUNK_SIZE,
  IF820_OTA_SAFE_CHUNK_SIZE,
  IF820_OTA_MIN_CHUNK_SIZE,
  IF820_OTA_FIRST_WRITE_TIMEOUT_MS,
  IF820_OTA_RECONNECT_ATTEMPTS,
  IF820_OTA_RECONNECT_DELAY_MS,
  IF820_OTA_RESPONSE_TIMEOUT_MS,
  IF820_OTA_VERIFY_TIMEOUT_MS,
  IF820_OTA_TRANSIENT_ERROR_REGEX,
  If820OtaError,
  if820OtaStatusText,
  isIf820OtaTransientError,
  runIf820OtaUpdate,
  compareIf820Versions,
  isIf820UpdateAvailable,
  IF820_OTA_MIN_SENSOR_FIRMWARE,
  if820OtaSensorSupport,
  whenIf820OtaDeviceIdle,
} from './devices/shimmer3r/if820Ota.js';
export type {
  If820OtaCharacteristicLike,
  If820OtaServiceLike,
  If820OtaGattServerLike,
  If820OtaDeviceLike,
  If820OtaProgress,
  If820OtaOptions,
  If820OtaResult,
  If820OtaSensorIdentity,
  If820OtaSensorSupport,
} from './devices/shimmer3r/if820Ota.js';

// Host-side directory-tree creation (File System Access API)
export { ensureDirectoryPath } from './devices/verisense/protocolDataFlow.js';

// Shimmer3 (Classic Bluetooth / RFCOMM)
export { Shimmer3Client } from './devices/shimmer3/Shimmer3Client.js';
export type { Shimmer3ClientOptions } from './devices/shimmer3/Shimmer3Client.js';
export {
  SHIMMER3_DEFAULTS,
  SHIMMER3_SPP_UUID,
  SHIMMER3_SPP_SERIAL_OPTIONS,
  SHIMMER3_SAMPLING_CLOCK_FREQ,
} from './devices/shimmer3/constants.js';
export {
  FW_ID,
  ACK as SHIMMER3_ACK,
  NACK as SHIMMER3_NACK,
  NEED_MORE as SHIMMER3_NEED_MORE,
  RESYNC as SHIMMER3_RESYNC,
  SHIMMER3_RESPONSE_PAYLOAD_LENGTHS,
  SHIMMER3_STATUS_PAYLOAD_BYTES,
  SHIMMER3_INQ_CONFIG_OFFSET,
  SHIMMER3_INQ_CONFIG_LENGTH,
  SHIMMER3_INQ_NUM_CHANNELS_OFFSET,
  SHIMMER3_INQ_CHANNELS_OFFSET,
  interpretShimmer3InquiryResponse,
  buildShimmer3Schema,
  parseShimmer3DeviceVersionResponse,
  parseShimmer3FwVersionResponse,
  shimmer3UsesThreeByteTimestamp,
  shimmer3ControlMessageLength,
  // The ShimmerVerObject firmware-capability ladder, and the ExG command gate
  // the Shimmer3 client applies with it.
  deriveShimmer3FirmwareVersionCode,
  shimmer3SupportsExg,
  // The Java driver's gates on the status and battery reads, which
  // Shimmer3Client.getStatus and getBattery apply.
  shimmer3SupportsStatusRequest,
  shimmer3SupportsBatteryRequest,
  // Whether SET_FEATURE may be sent: firmware older than it runs its bytes as
  // commands. Shimmer3RClient applies it to the event channel.
  shimmer3SupportsSetFeature,
  // Whether reboot-on-disconnect may be armed: it came with the names record,
  // after SET_FEATURE. Both clients' setRebootOnDisconnect apply it.
  shimmer3SupportsRebootOnDisconnect,
  // Whether a Shimmer3R's firmware might record audio, so is worth asking, and
  // whether its version alone says it does (Shimmer3RClient.supportsAudio
  // applies both).
  shimmer3RMayRecordAudio,
  shimmer3RRecordsAudio,
} from './devices/shimmer3/protocol.js';
export type {
  Shimmer3InquiryResult,
  Shimmer3StreamSchema,
  Shimmer3ChannelField,
  Shimmer3DeviceVersion,
  Shimmer3FwVersion,
} from './devices/shimmer3/protocol.js';

// Configuration option tables for both Shimmer3 families, ported verbatim from
// the Java driver (labels AND config values — several are register encodings
// that are neither contiguous nor monotonic). A table belongs to a chip, not a
// platform: pick the pair matching the hardware you are configuring.
export {
  SHIMMER3_LSM6DSV_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM6DSV_GYRO_RANGE_OPTIONS,
  SHIMMER3_LSM6DSV_ACCEL_GYRO_RATE_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_HPM_OPTIONS,
  SHIMMER3_LIS2DW12_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_ADXL371_ACCEL_RATE_OPTIONS,
  SHIMMER3_ADXL371_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LIS2MDL_MAG_RATE_OPTIONS,
  SHIMMER3_LIS2MDL_MAG_RANGE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RATE_OPTIONS,
  SHIMMER3_LIS3MDL_ALT_MAG_RANGE_OPTIONS,
  SHIMMER3_BMP390_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BMP390_PRESSURE_RATE_OPTIONS,
  SHIMMER3_BMP581_PRESSURE_OVERSAMPLING_OPTIONS,
  SHIMMER3_BMP581_PRESSURE_RATE_OPTIONS,
  SHIMMER3_BMP180_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_BMP280_PRESSURE_RESOLUTION_OPTIONS,
  SHIMMER3_GSR_RANGE_RESISTANCE_OPTIONS,
  SHIMMER3_GSR_RANGE_CONDUCTANCE_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303DLHC_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RANGE_OPTIONS,
  SHIMMER3_LSM303DLHC_MAG_RATE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RANGE_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_HR_OPTIONS,
  SHIMMER3_LSM303AH_ACCEL_RATE_LPM_OPTIONS,
  SHIMMER3_LSM303AH_MAG_RATE_OPTIONS,
  SHIMMER3_LSM303AH_MAG_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_GYRO_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_ACCEL_RANGE_OPTIONS,
  SHIMMER3_MPU9X50_MAG_RATE_OPTIONS,
  SHIMMER3_BT_BAUD_RATE_OPTIONS,
  SHIMMER3_SAMPLING_RATES_HZ,
  samplingRateToDivisor,
  divisorToSamplingRate,
  correctShimmerSamplingRate,
  SHIMMER3_SENSOR_LABELS,
  shimmer3SensorLabel,
} from './devices/shimmer3/sensorOptions.js';
export type {
  Shimmer3SensorOption,
  Shimmer3SensorLabel,
} from './devices/shimmer3/sensorOptions.js';

// Wired / dock UART (Shimmer docked in a BasicDock/Base)
export { WiredShimmerClient } from './devices/dock/WiredShimmerClient.js';
export type {
  WiredShimmerClientOptions,
  WiredIdentity,
} from './devices/dock/WiredShimmerClient.js';
export {
  UART_PACKET_HEADER,
  UART_DOCK_BAUD_RATE,
  UART_PACKET_CMD,
  UART_COMPONENT,
  UART_PROP,
  UART_CONFIG_COMMANDS,
  PACKET_OVERHEAD_RESPONSE_DATA,
  PACKET_OVERHEAD_RESPONSE_OTHER,
  WIRED_DEFAULTS,
  CHARGING_STATUS_BYTE,
} from './devices/dock/constants.js';
export type {
  UartPacketCmd,
  UartComponent,
  UartPermission,
  UartComponentProperty,
  ChargingStatus,
} from './devices/dock/constants.js';
export {
  SHIMMER_UART_CRC_INIT,
  shimmerUartCrcByte,
  shimmerUartCrcCalc,
  shimmerUartCrcCheck,
} from './devices/dock/crc.js';
export {
  buildUartPacket,
  buildReadPacket,
  buildWritePacket,
  buildMemReadPayload,
  buildMemWritePayload,
  parseUartPacket,
  wiredPacketLength,
  classifyFactoryTestAckPacket,
  isBadResponse,
  badResponseReason,
  parseMacId,
  parseVersionInfo,
  parseBatteryStatus,
  battAdcToVoltage,
  battVoltageToPercentage,
  parseExpansionBoard,
  msToRtcBytesLE,
  isSupportedRtcConfigViaUart,
  NEED_MORE as WIRED_NEED_MORE,
  RESYNC as WIRED_RESYNC,
} from './devices/dock/protocol.js';
export type {
  UartRxPacket,
  WiredVersionInfo,
  WiredBatteryStatus,
  ExpansionBoardInfo,
} from './devices/dock/protocol.js';

// SmartDock multi-slot base (Base-6 / Base-15) — phase D2
export { SmartDockClient } from './devices/dock/SmartDockClient.js';
export type {
  SmartDockClientOptions,
  SmartDockInfo,
  SlotOccupancy,
} from './devices/dock/SmartDockClient.js';
export {
  SMARTDOCK_LINE_TERMINATOR,
  SMARTDOCK_CONNECTION_TYPE,
  SMARTDOCK_BASE_CMD,
  SMARTDOCK_DEFAULTS,
  BASE_HARDWARE_IDS,
  baseHardwareType,
  buildBaseCommand,
  buildSelectSlotCommand,
  extractBaseLine,
  classifyBaseResponse,
  parseSmartDockVersion,
  parseSlotOccupancy,
  parseActiveSlot,
} from './devices/dock/smartDockProtocol.js';
export type {
  SmartDockConnectionType,
  SmartDockHardwareType,
  SmartDockResponseKind,
  SmartDockVersionInfo,
  SmartDockActiveSlot,
} from './devices/dock/smartDockProtocol.js';

// InfoMem configuration-memory codec (Shimmer3 / Shimmer3R) — configure-while-docked (phase P2)
export {
  parseInfoMem,
  generateInfoMem,
  applyTcxoRule,
  applyCalibrationRules,
  imuFamilyOfGeneration,
  deviceWriteDivergentRanges,
  compareInfoMemExcluding,
  resolveInfoMemLayout,
  checkConfigBytesValid,
  fwCompare,
  isSupportedMpl,
  isSupportedEightByteDerivedSensors,
  isSupportedSdLogSync,
  isSdLoggingFirmware,
  supportsShowErrorLedsRtc,
  supportsShowErrorLedsSd,
  supportsLowBatteryAutoStop,
  INFOMEM_SIZE,
  INFOMEM_PAGE_SIZE,
  INFOMEM_VALIDITY_BYTES,
  INFOMEM_SAMPLING_CLOCK_FREQ,
  INFOMEM_ADDR_LEGACY,
  INFOMEM_ADDR_FLAT,
  HW_ID as INFOMEM_HW_ID,
  FW_ID as INFOMEM_FW_ID,
  ANY_VERSION as INFOMEM_ANY_VERSION,
} from './devices/infomem/index.js';
export type {
  InfoMemContext,
  InfoMemDeviceConfig,
  InfoMemLayout,
  GenerateInfoMemOptions,
  DeviceWriteDivergentRanges,
  CalibrationRuleOptions,
} from './devices/infomem/index.js';
export {
  GENERAL_CALIBRATION_LENGTH as INFOMEM_GENERAL_CALIBRATION_LENGTH,
  MAX_SYNC_NODES as INFOMEM_MAX_SYNC_NODES,
  BIT_SHIFT as INFOMEM_BIT_SHIFT,
  MASK as INFOMEM_MASK,
} from './devices/infomem/index.js';
export type {
  InfoMemImuConfig,
  InfoMemSdConfig,
  InfoMemCalibrationBlocks,
} from './devices/infomem/index.js';
// Derive a sensor's output rate from the packet rate, as the Java driver does:
// a host that edits the InfoMem fields independently has to reproduce the
// fan-out Consensys gets from setShimmerAndSensorsSamplingRate /
// setSensorEnabledState, or it writes pairs the driver never would.
export {
  LSM6DSV_ODR,
  deriveLsm6dsvAccelGyroRate,
  deriveLsm6dsvRateOnEnableChange,
  LIS2DW12_ODR,
  LIS2DW12_LOW_POWER_MAX_HZ,
  deriveLis2dw12AccelRate,
  deriveLis2dw12ConfigOnEnableChange,
  deriveLis2dw12ConfigOnLowPowerChange,
  MPU9X50_RATE_LOW_POWER,
  deriveMpu9x50GyroAccelRate,
  deriveMpu9x50RateOnEnableChange,
  deriveLsm303AccelRate,
  deriveLsm303MagRate,
  deriveLsm303AccelConfigOnLowPowerChange,
  deriveLsm303AccelConfigOnEnableChange,
  deriveLsm303AccelConfigOnRateChange,
  deriveLsm303MagConfig,
} from './devices/infomem/index.js';
export type {
  Lis2dw12AccelDefaults,
  Lsm303Part,
  Lsm303AccelSettings,
  Lsm303MagSettings,
} from './devices/infomem/index.js';

// Is the configured sensor output rate fast enough for the configured packet
// rate? Two independent InfoMem fields that nothing in the firmware relates, so
// a packet rate above the IMU's ODR makes the device repeat each reading with a
// fresh timestamp - a perfect-looking stream carrying a staircase.
export {
  lsm6dsvAccelGyroRateHz,
  samplingRateHzFromDivider,
  checkImuRateCoversPacketRate,
  lis2dw12AccelRateHz,
  checkWrAccelRateCoversPacketRate,
} from './devices/infomem/index.js';
export type { ImuRateCoverage, WrAccelRateCoverage } from './devices/infomem/index.js';

// Identity defaults a host applies when it has to invent a configuration
// (blank/erased InfoMem, or a reset to defaults) — kept in one place so every
// such path names a device the same way.
export {
  DEFAULT_TRIAL_NAME,
  macShortId,
  defaultDeviceName,
  defaultTrialIdentity,
} from './devices/infomem/index.js';
export {
  SHIMMER3_INFOMEM_FIELD_SCHEMA,
  SHIMMER3_INFOMEM_FIELD_GROUPS,
  NEW_IMU_EXP_REV,
  resolveFieldIndex,
  readInfoMemFieldValue,
  writeInfoMemFieldValue,
  infoMemFieldsFor,
  readWrAccelLowPower,
  inferShimmer3Generation,
} from './devices/infomem/index.js';
export type {
  Shimmer3Generation,
  InfoMemFieldKind,
  InfoMemFieldOption,
  InfoMemFieldDefinition,
  InfoMemFieldGroup,
  InfoMemFieldSubgroup,
  InfoMemFieldsForOptions,
} from './devices/infomem/index.js';

// ADS1292R ExG register codec (Shimmer3 / Shimmer3R) — the ECG/EMG/respiration
// expansion board. The two 10-byte per-chip register banks appear in three
// places — InfoMem (`exg1`/`exg2`), an SD-log header, and the live GET/SET
// commands — and this is the one codec for all three: `decodeExgRegisters` /
// `encodeExgRegisters` for a single bank, `detectExgPreset` to name what a pair
// of banks is, `applyExgPreset` to build the banks AND the sensor bitmap for a
// chosen preset, and `updateExgSetting` to change one named knob in place. Ported
// from the Java driver's SensorEXG / ExGConfigBytesDetails / ShimmerObject ExG
// accessors, with the driver file:line for every byte value in the source.
//
// Resolution (16- vs 24-bit) is NOT a register field: it lives in the enabled-
// sensors bitmap. Use `exgResolutionFromSensors` to read it back.
//
// The clients apply this themselves — `Shimmer3RClient` / `Shimmer3Client`
// expose `readExgConfig`, `writeExgConfig` and `applyExgPresetLive`; the framing
// exports below are needed only when driving the radio by hand.
export {
  EXG_BANK_LENGTH,
  decodeExgRegisters,
  encodeExgRegisters,
  applyExgMustBeBits,
  readExgField,
  setExgFieldPreserving,
  // Option label lists, verbatim from the Java GUI value lists.
  CONVERSION_MODE_LABELS,
  DATA_RATE_LABELS,
  VOLTAGE_REFERENCE_LABELS,
  TEST_SIGNAL_FREQUENCY_LABELS,
  COMPARATOR_THRESHOLD_LABELS,
  LEAD_OFF_CURRENT_LABELS,
  LEAD_OFF_FREQUENCY_LABELS,
  LEAD_OFF_DETECTION_LABELS,
  GAIN_LABELS,
  GAIN_VALUES,
  POWER_DOWN_LABELS,
  INPUT_SELECTION_LABELS,
  CHOP_FREQUENCY_LABELS,
  RESPIRATION_PHASE_32KHZ_LABELS,
  RESPIRATION_PHASE_64KHZ_LABELS,
  RESPIRATION_FREQUENCY_LABELS,
  RESPIRATION_CONTROL_LABELS,
  RLD_REFERENCE_SIGNAL_LABELS,
  REFERENCE_ELECTRODE_OPTIONS,
  REFERENCE_ELECTRODE_OPTIONS_BY_MODE,
  // Presets: the driver's reference register arrays, detection, and the apply
  // side (resolution flags, rate coupling, conflicting-sensor clearing).
  EXG_PRESET_ARRAYS,
  exgResolutionFromSensors,
  detectExgPreset,
  detectExgReferenceMode,
  exgPresetLabel,
  applyExgPreset,
  clearExgResolutionFlags,
  exgConflictingSensors,
  exgRateSettingFromFreq,
  EXG_CONFLICTING_SENSORS,
  // Live GET/SET_EXG_REGS framing and read-back comparison.
  SET_EXG_REGS_COMMAND,
  EXG_REGS_RESPONSE,
  GET_EXG_REGS_COMMAND,
  EXG_REGS_RESPONSE_PAYLOAD_LENGTH,
  EXG_CHIP1,
  EXG_CHIP2,
  EXG_REG8_STATUS_INDEX,
  buildGetExgRegsCommand,
  buildSetExgRegsCommand,
  decodeExgRegsResponse,
  exgBanksEqualIgnoringStatus,
  // Per-knob editing: one named setting at a time, with typed errors.
  EXG_KNOBS,
  GAIN_OPTIONS,
  DATA_RATE_OPTIONS,
  LEAD_OFF_CURRENT_OPTIONS,
  LEAD_OFF_COMPARATOR_OPTIONS,
  LEAD_OFF_DETECTION_OPTIONS,
  RESPIRATION_FREQUENCY_OPTIONS,
  respirationPhaseOptions,
  exgReferenceElectrodeOptions,
  exgKnobOptions,
  isExgRespirationEnabled,
  updateExgSetting,
  applyExgKnobEdits,
  readExgKnobs,
  ExgKnobError,
  UnknownExgKnobError,
  ExgKnobValueError,
  ExgRespirationLockedError,
} from './devices/exg/index.js';
export type {
  ExgFieldValue,
  ExgGainValue,
  ExgChannelSettings,
  ExgLeadOffSettings,
  ExgRespirationSettings,
  ExgRldSettings,
  ExgTestSignalSettings,
  ExgStatusBits,
  DecodedExgRegisters,
  ExgFieldName,
  ExgReferenceMode,
  ExgPreset,
  ExgResolution,
  ExgApplyInput,
  ExgApplyBoard,
  ExgApplyResult,
  ApplicableExgPreset,
  ExgChipIndex,
  ExgBanks,
  ExgKnobOption,
  ExgKnobField,
  ExgKnobEdit,
} from './devices/exg/index.js';

// Inertial (accel/gyro/mag) calibration — phase P3
export {
  matrixInverse3x3,
  matrixMultiply3x3,
  makeKinematicCalibration,
  calibrateVector3,
  parseKinematicCalibBlock,
  generateKinematicCalibBlock,
  INERTIAL_UNITS,
  getGroupDefaults,
  getDefaultCalibration,
  parseCalibDump,
  generateCalibDump,
  MAX_CALIB_DUMP_BYTES,
  CALIB_READ_SOURCE,
  shouldOverrideCalibration,
  DERIVED_GYRO_ON_THE_FLY_CAL,
  GYRO_ON_THE_FLY_THRESHOLD_DPS,
  GyroOnTheFlyCal,
  gyroOnTheFlyWindow,
  isGyroOnTheFlyEnabled,
  STALE_KXTC9_DEFAULT_OFFSET,
  STALE_KXTC9_DEFAULT_SENSITIVITY,
  STALE_LN_ACCEL_DEFAULT_WARNING,
  isStaleKxtc9DefaultCalibration,
} from './devices/calibration/index.js';
export type {
  GyroOnTheFlyInfo,
  KinematicCalibration,
  ParseKinematicOptions,
  ImuFamily,
  InertialGroup,
  GroupDefaults,
  CalibDump,
  CalibDumpRecord,
  CalibDumpVersion,
  CalibReadSource,
} from './devices/calibration/index.js';

// The unit vocabulary every calibrated field is labelled with — the Java
// driver's own CHANNEL_UNITS strings, so a recording from this SDK and one from
// Consensys describe the same signal with the same word.
export { CHANNEL_UNITS } from './core/units.js';
export type { ChannelUnit } from './core/units.js';

// Per-channel streaming calibration: every channel a Shimmer3/Shimmer3R can
// send, converted to engineering units. The clients call this themselves; it is
// exported for a host that decodes frames some other way, and for the
// provenance types `calibrationInfo` reports.
export {
  calibrateStreamFrame,
  SCALAR_CALIBRATORS,
  ADC_VREF_VOLTS,
  ADC_BITS,
  BATTERY_DIVIDER_RATIO,
  PRESSURE_NAME,
  TEMPERATURE_NAME,
  UNIX_TIMESTAMP_NAME,
} from './devices/calibration/streamChannels.js';
export type {
  StreamCalibrationState,
  StreamCalibrationInfo,
  StreamCalibrationSource,
  ExgCalibrationSource,
} from './devices/calibration/streamChannels.js';

// GSR: one raw word to resistance, conductance and the range that produced it.
export {
  calibrateGsrSample,
  calibrateGsrChannel,
  gsrRangeForSample,
  GSR_RESISTANCE_NAME,
  GSR_RANGE_NAME,
} from './devices/calibration/gsr.js';
export type { CalibratedGsr } from './devices/calibration/gsr.js';

// The firmware's own calibration-domain sensor ids, and dump → group mapping.
export {
  SC_SENSOR,
  SC_SENSOR_NAMES,
  CALIB_SENSOR_ID_BY_GROUP,
  calibSensorIdForGroup,
  groupForCalibSensorId,
  selectDumpCalibrations,
} from './devices/calibration/sensorIds.js';
export type { DumpCalibrationsByGroup } from './devices/calibration/sensorIds.js';

// Pressure and temperature: the four Bosch parts, their factory trim, and the
// compensation the firmware leaves to the host.
export {
  parseBmp180Coefficients,
  compensateBmp180,
  parseBmp280Coefficients,
  compensateBmp280,
  parseBmp390Coefficients,
  compensateBmp390,
  compensateBmp581,
  parsePressureCalibrationResponse,
  compensatePressure,
  isBmp581PresentPerSrNumber,
  BMP581_MIN_FIRMWARE,
  PRESSURE_SENSOR_ID,
  PRESSURE_SENSOR_ID_BY_KIND,
  PRESSURE_COEFFICIENT_BYTES,
  PRESSURE_CALIBRATION_RESPONSE_MAX_PAYLOAD,
} from './devices/pressure/index.js';
export type {
  PressureSensorKind,
  PressureCalibration,
  PressureCoefficients,
  CompensatedPressure,
  Bmp180Coefficients,
  Bmp280Coefficients,
  Bmp390Coefficients,
  Bmp581DetectionContext,
} from './devices/pressure/index.js';

// Unwrapping the sample counter, and placing samples on a wall clock. Usable on
// its own by a host that decodes frames itself.
export {
  StreamTimeline,
  TICKS_PER_SECOND,
  TICKS_PER_MS,
  INVALID_ZERO_WINDOW_TICKS,
  REORDER_PERIODS,
  MAX_WINDOW_DIVISOR,
  ESTIMATE_WINDOW_MS,
  reorderWindowTicks,
} from './core/StreamTimeline.js';
export type {
  StreamStamp,
  TimelineState,
  TimelineSource,
  TimestampBits,
  StreamTimelineOptions,
} from './core/StreamTimeline.js';
// Holding a Shimmer3's first half-second of samples while its estimated anchor
// settles, for a host that stamps frames itself.
export { SettlingHold } from './core/SettlingHold.js';
export type { SettlingHoldOptions } from './core/SettlingHold.js';

// Which sensors can be enabled together, which need the expansion rail, and
// which need a particular board. Pure, so a configuration editor can consult it
// against an image it has not written yet.
export {
  applySensorToggle,
  checkSensorRules,
  deriveExpPower,
  describeSensorRules,
  sensorAvailability,
  sensorConflicts,
  requiresExpansionPower,
  sensorRuleLabel,
  sensorRuleMask,
  SENSOR_RULE_CONFLICTS,
  SR_BOARD,
  EXG_ANY_MASK,
  DERIVED_PPG_BIT,
  PPG_INPUT_KEYS,
  PPG_DEFAULT_INPUT,
  sensorRuleStateFromImage,
  applyExpansionPowerRule,
} from './devices/shimmer3/sensorRules.js';
export type {
  SensorRuleKey,
  SensorRuleState,
  SensorRuleCheck,
  SensorRuleChange,
  SensorRuleViolation,
  SensorToggleResult,
  SensorAvailability,
  SensorRuleDescription,
  SensorGate,
  SensorRuleHardware,
} from './devices/shimmer3/sensorRules.js';

// ExG counts to millivolts, with the gain and reference read out of the chip's
// own register bank.
export {
  EXG_VREF_VOLTS,
  exgChannelMillivoltFactor,
  calibrateExgSample,
  summariseExgCalibration,
  summariseExgBanks,
} from './devices/exg/calibration.js';
export type { ExgSampleResolution, ExgCalibrationSummary } from './devices/exg/calibration.js';

// Binary SD-log file decoder (Shimmer3 / Shimmer3R) — phase D3
export {
  SDLOG_HW_ID,
  SDLOG_FW_ID,
  SDLOG_HEADER_LENGTH,
  SDLOG_CLOCK_FREQ,
  SDLOG_SYNC_OFFSET_LENGTH,
  SDLOG_SYNC_BLOCK_LENGTH,
  SDLogHeaderBitmask,
  hasSensorBit,
  SdLogFormatError,
  decodeSdLogValue,
  SDLOG_DATA_TYPE_BYTES,
  parseSdLogHeader,
  decodeSdLogFile,
  decodeSdSession,
  parseSdSessionName,
  parseSdTrialFolderName,
  SD_DATA_ROOT,
  SD_COMPANION_KINDS,
  sdCompanionKindOf,
  sdCompanionPathFor,
  sdDataPathForCompanion,
  isNewImuSensors,
} from './devices/sdlog/index.js';
export type {
  SdLogChannel,
  SdLogHeader,
  SdLogRecord,
  SdLogFormatErrorCode,
  SdLogCalibrationBytes,
  SdLogExpansionBoard,
  SdLogImuRanges,
  SdLogChannelCalibrationInfo,
  SdLogPressureSensor,
  SdLogDataType,
  SdLogChannelSpec,
  SdLogDecodeOptions,
  SdLogDecodeResult,
  SdLogRefusedFile,
  SdCompanionKind,
} from './devices/sdlog/index.js';

// Event channel (DEV-971): configuration byte 232, and the button/TTL records
// from an event file or the Bluetooth stream.
export {
  BUTTON_LOG_MODE,
  BUTTON_MODE,
  LOG_TRIGGERS,
  BUTTON_MODE_OPTIONS,
  LOG_TRIGGER_OPTIONS,
  correctButtonLogMode,
  buttonModeOf,
  logTriggersOf,
  isTtlInputEnabled,
  recordsButtonPresses,
  isDoublePress,
  isLoggingDisabled,
  isButtonDisabled,
  doesPressToggleLogging,
  doesUndockStartLogging,
  nearestUserButtonEnable,
  allowsSingleTouch,
  withoutPressRecording,
  BUTTON_LOGGING,
  BUTTON_LOGGING_OPTIONS,
  splitButtonMode,
  canRecordPressesWith,
  joinButtonMode,
  withPressRecording,
  withButtonMode,
  decodeButtonLogMode,
  encodeButtonLogMode,
  describeButtonLogMode,
  eventChannelBoardSupport,
  applyButtonLogModeRules,
  EVENT_TICKS_PER_SECOND,
  EVENT_FILE,
  EVENT_RECORD_TYPE,
  EVENT_RECORD_FLAG,
  EVENT_CHANNEL,
  EVENT_INPUT,
  EVENT_FILE_OPEN_REASON,
  EVENT_CHANNEL_OPCODES,
  EVENT_FRAME_LENGTH,
  EVENT_CHANNEL_STATUS_LENGTH,
  EventFileFormatError,
  parseEventRecord,
  describeEventRecord,
  parseEventFile,
  eventTicksToUnixMs,
  eventFrameLength,
  parseEventFrame,
  parseEventChannelStatus,
} from './devices/events/index.js';
export type {
  ButtonMode,
  LogTriggers,
  ButtonLogModeSettings,
  ButtonLogging,
  ButtonModeParts,
  ButtonLogModeBehaviour,
  EventChannelBoardSupport,
  EventRecord,
  EventFileHeader,
  EventFile,
  EventChannelStatus,
} from './devices/events/index.js';

// Shimmer3R audio recording (DEV-99): configuration byte 233, the recorder's
// status, and the .WAV and .AFP files under audio/. The sound-level channel
// (DEV-1413): byte 233 bit 4 and channel 0x38.
export {
  AUDIO_MODE_BYTE,
  AUDIO_MODE,
  AUDIO_GAIN_PRESET,
  AUDIO_MODE_OPTIONS,
  correctAudioMode,
  audioModeOf,
  audioGainPresetOf,
  recordsAudioFingerprint,
  recordsRawAudio,
  joinAudioMode,
  splitAudioMode,
  soundLevelEnabled,
  soundLevelSupportedByReadback,
  withSoundLevel,
  SOUND_LEVEL_CHANNEL_ID,
  SOUND_LEVEL_NAME,
  SOUND_LEVEL_NO_LEVEL,
  SOUND_LEVEL_COUNTS_PER_DB,
  SOUND_LEVEL_UNIT,
  soundLevelDbA,
  audioModeRecordsSpeech,
  encodeAudioMode,
  describeAudioMode,
  applyAudioModeRules,
  AUDIO_OPCODES,
  AUDIO_STATUS_LENGTH,
  AUDIO_STATUS_VERSION,
  AUDIO_STATUS_BITS,
  AUDIO_STATE,
  AUDIO_FAULT,
  describeAudioState,
  describeAudioFault,
  isAudioFaultFatal,
  parseAudioStatus,
  AUDIO_FILE,
  AUDIO_FINGERPRINT_FILE,
  AUDIO_FILE_OPEN_REASON,
  AudioFileFormatError,
  parseAudioWavHeader,
  audioSampleTicks,
  parseAudioFingerprintHeader,
  parseAudioFingerprintRecord,
  parseAudioFingerprintFile,
  audioFingerprintRecordTicks,
} from './devices/audio/index.js';
export type {
  AudioStatus,
  AudioModeParts,
  AudioFileIdentity,
  AudioWavHeader,
  AudioFingerprintHeader,
  AudioFingerprintRecord,
  AudioFingerprintChunk,
  AudioFingerprintFile,
} from './devices/audio/index.js';

// Verisense
export { VerisenseBleDevice } from './devices/verisense/VerisenseClient.js';
export type {
  BleLinkAutoOptimizeSample,
  BleLinkAutoOptimizeOptions,
  BleLinkAutoOptimizeResult,
  BleLinkAutoOptimizeStopReason,
  ThroughputTestOptions,
  ThroughputTestResult,
  /** @deprecated Renamed to `ThroughputTestOptions`. */
  BleThroughputTestOptions,
  /** @deprecated Renamed to `ThroughputTestResult`. */
  BleThroughputTestResult,
  VerisenseConnectWithRetryOptions,
  VerisenseConnectRetryInfo,
  VerisenseClientOptions,
  RunHardwareTestReportOptions,
  TransportKind,
  DeviceMode,
  SensorMap,
  StreamPacket,
  TransferLoggedDataOptions,
  TransferLoggedDataResult,
  VerisenseCommandResponse,
} from './devices/verisense/VerisenseClient.js';
export {
  NUS_SERVICE,
  NUS_TX,
  NUS_RX,
  NORDIC_DFU_SERVICE,
  NORDIC_DFU_BUTTONLESS_WITHOUT_BONDS,
  NORDIC_DFU_BUTTONLESS_WITH_BONDS,
  NORDIC_DFU_OP_ENTER_BOOTLOADER,
  OP_IDX,
  ASM_COMMAND,
  ASM_PROPERTY,
  STREAM_MODE,
  TEST_MODE_ID,
  DEBUG_COMMAND_ID,
  BLE_LINK_MIN_FW,
  VERISENSE_STREAM_SENSOR_LABELS,
} from './devices/verisense/constants.js';
export type {
  OpIdx,
  AsmCommand,
  AsmProperty,
  TestModeId,
  DebugCommandId,
} from './devices/verisense/constants.js';
export {
  buildHeader,
  parseHeader,
  buildMessage,
  parseMessage,
  parsePendingEvents,
  isAckCommand,
  isNackCommand,
  crc16_ccitt_false,
  computeVerisensePairingPin,
  unixSecondsToAsmRtcBytes,
  asmRtcBytesToUnixSeconds,
  asmRtcMinutesBytesToUnixSeconds,
  normalizeBytePayload,
  normalizeOperationalConfig,
  buildProductionConfigPayload,
  parseSchedulerDebugPayload,
  parsePayloadCrcErrorBankIndexes,
  parseEventLogPayload,
  parseRecordBufferDetailsPayload,
  parseBleLinkDebugPayload,
  parseLookupTablePayload,
  buildUploadBinaryFileName,
  buildParsedCsvFileName,
  applyDuplicateSuffix,
  nextAvailableDuplicateFileName,
  getFirstPayloadIndex,
  evaluateParsedFileSplit,
  parseProductionConfigPayload,
  parseProductionConfigPayloadFull,
  parseStatusPayload,
  VERISENSE_OPERATIONAL_FIELD_SCHEMA,
  VERISENSE_OP_CONFIG_BYTE_SIZE,
  createBlankVerisenseOperationalConfig,
  readVerisenseOperationalFieldValue,
  writeVerisenseOperationalFieldValue,
  setVerisenseOperationalBitRange,
  enforceVerisenseCommsChannelInterlock,
  VERISENSE_BLUETOOTH_OFF_MIN_FW,
  supportsVerisenseBluetoothOff,
  isVerisenseBluetoothEnabled,
  enforceVerisenseBluetoothOffFirmwareGuard,
  VERISENSE_PPG_ENABLE_KEYS,
  VERISENSE_HUB_PPG_WITHOUT_ALGORITHM_MIN_FW,
  verisensePpgNeedsAlgorithmHub,
  checkVerisenseAlgorithmHubConfig,
  VERISENSE_LSM6DSV_OP_MODES_MIN_FW,
  VERISENSE_LSM6DSV_OP_MODE_XL,
  VERISENSE_LSM6DSV_OP_MODE_G,
  verisenseLsm6dsvAccelOdrForOpMode,
  verisenseLsm6dsvGyroOdrForOpMode,
  checkVerisenseLsm6dsvConfig,
  VERISENSE_SENSOR_ENABLE_FIELDS,
  VERISENSE_OPERATIONAL_FIELD_GROUPS,
  VERISENSE_OPERATIONAL_FIELD_FALLBACK_GROUP_ID,
  VERISENSE_OPERATIONAL_FIELD_GROUP_SENSOR,
  getVerisenseSupportedOperationalFieldGroupIds,
  VERISENSE_HW_MAJOR_FRIENDLY_NAMES,
  getVerisenseHardwareFriendlyName,
  formatVerisenseHardwareRevision,
  isVerisenseSecondGenerationHardware,
  isVerisenseGsrSupportedHardware,
  isVerisenseLipoBatteryHardware,
  getVerisenseHardwareCapabilities,
  getVerisenseHardwareSensorSupport,
  getVerisenseHardwareRevision,
  supportsVerisenseMagnetometer,
  getVerisenseStreamingBatteryVoltageMultiplier,
  formatByteAsHex,
  formatByteArrayAsHex,
  parseHexByteString,
  formatPendingEventProperties,
  formatVerisenseUnixAndHuman,
  utcToLocalCivilMillis,
  localCivilUnixSecondsNow,
  inferVerisenseChargerChipFamily,
  describeVerisenseChargerStatus,
  formatVerisenseChargerStatus,
  formatStatusPayloadForLog,
  formatSchedulerPayloadForLog,
  compareVerisenseFirmwareVersion,
  formatVerisenseFirmwareVersion,
  getVerisenseStreamSensorLabel,
  inferVerisenseLookupBankCount,
  isVerisenseLightDarkChannelEnabled,
  VERISENSE_MAX_PLAUSIBLE_UNIX_SECONDS,
  decodeVerisenseBleOptimizationResult,
  VERISENSE_DEFAULT_PASSKEY_BY_ID,
  defaultVerisensePasskeyForId,
  buildVerisenseAdvertisedName,
  parseVerisenseAdvertisedName,
  deriveVerisenseMacIdFromName,
  verisenseDeviceFileTag,
  padVerisenseOperationalConfig,
  VERISENSE_SENSOR_RATE_DEFAULT_GROUPS,
  resolveVerisenseSensorRateFieldKey,
  VERISENSE_BLE_SYNC_SCHEDULES,
  VERISENSE_BLE_SCHEDULE_RANGES,
  VERISENSE_BLE_SCHEDULE_DEFAULTS,
  minutesSinceMidnightToHHMM,
  hhmmToMinutesSinceMidnight,
  expectedVerisenseStreamSensorIds,
  expectedVerisenseStreamSensorIdsFromConfig,
} from './devices/verisense/protocol.js';
export type {
  VerisenseBleOptimizationResult,
  VerisenseAdvertisedNameParts,
  VerisenseImuGeneration,
  VerisenseAlgorithmHubConfigIssue,
  VerisenseAlgorithmHubConfigIssueCode,
  VerisenseLsm6dsvConfigIssue,
  VerisenseLsm6dsvConfigIssueCode,
  VerisenseSensorRateDefaultField,
  VerisenseSensorRateDefaultGroup,
  VerisenseBleSyncSchedule,
  VerisenseStreamSensorEnables,
} from './devices/verisense/protocol.js';

// Verisense Nordic Secure-DFU flow (DEV-845)
export {
  VERISENSE_DFU_TRANSIENT_ERROR_REGEX,
  VERISENSE_DFU_CONNECT_ATTEMPTS,
  VERISENSE_DFU_RETRY_DELAY_MS,
  VERISENSE_DFU_REBOOT_DELAY_MS,
  VERISENSE_DFU_SET_MODE_TIMEOUT_MS,
  VERISENSE_DFU_RELIABLE_PACKET_DELAY_MS,
  VERISENSE_DFU_FAST_PACKET_DELAY_MS,
  VERISENSE_DFU_BOOTLOADER_NAME_PREFIX,
  VERISENSE_DFU_BOOTLOADER_NAME_PREFIXES,
  VERISENSE_DFU_ROUTINE_LOG_REGEX,
  isRoutineVerisenseDfuLogMessage,
  verisenseDfuAttemptLabel,
  patchSecureDfuSendOperation,
  classifyVerisenseDfuError,
  promiseWithTimeout,
  isSafeFirmwareArchiveName,
  buildVerisenseDfuRequestDeviceOptions,
  setVerisenseDfuModeWithRetry,
  updateVerisenseDfuImageWithRetry,
  runVerisenseDfuUpdate,
} from './devices/verisense/dfu.js';
export type {
  VerisenseDfuImage,
  VerisenseDfuPackage,
  SecureDfuLike,
  VerisenseDfuErrorCategory,
  VerisenseDfuErrorInfo,
  VerisenseDfuRetryInfo,
  VerisenseDfuFlowOptions,
} from './devices/verisense/dfu.js';

// Verisense Nordic Secure-DFU over USB CDC serial (bootloader v3)
export {
  slipEncode,
  SlipDecoder,
  crc32,
  SERIAL_DFU_OP,
  SERIAL_DFU_OBJECT_TYPE,
  SERIAL_DFU_RESULT_NAMES,
  SERIAL_DFU_EXTENDED_ERROR_NAMES,
  VERISENSE_USB_DFU_VID,
  VERISENSE_USB_DFU_PID,
  VERISENSE_USB_DFU_PORT_FILTERS,
  VERISENSE_USB_DFU_REENUMERATION_DELAY_MS,
  VERISENSE_SERIAL_DFU_REQUEST_TIMEOUT_MS,
  VERISENSE_SERIAL_DFU_OBJECT_ATTEMPTS,
  isUsbDfuUnsupportedError,
  VerisenseSerialDfu,
} from './devices/verisense/dfuSerial.js';
export type {
  SerialDfuTransportLike,
  VerisenseSerialDfuProgress,
  VerisenseSerialDfuOptions,
} from './devices/verisense/dfuSerial.js';
export {
  parseCalibrationBlob,
  serializeCalibrationBlob,
  calibrationBlobCrc,
  applyImuCalibration,
  CalibSensorId,
  CalibQuality,
  SC_CALIB_FORMAT_VERSION,
  SC_GLOBAL_HEADER_BYTES,
  SC_DATA_LEN_IMU,
  SC_CAL_RANGE_MASK,
  SC_CAL_QUALITY_SHIFT,
  SC_CAL_QUALITY_MASK,
} from './devices/verisense/calibration.js';
export type {
  CalibrationSet,
  CalibrationBlock,
  CalibrationSetInput,
  CalibrationBlockInput,
  ImuCalibration,
} from './devices/verisense/calibration.js';
export {
  VERISENSE_CALIBRATION_MIN_FW,
  supportsVerisenseCalibration,
  unixSecondsToCalibTsBytes,
  calibTsBytesToUnixSeconds,
  getVerisenseCalibrationSensors,
  buildDefaultVerisenseCalibrationSet,
  getVerisenseCalibrationSensorAvailability,
  defaultVerisenseImuCalibration,
  VERISENSE_DEFAULT_CALIBRATION_WARNING,
} from './devices/verisense/calibrationDefaults.js';
export type {
  VerisenseCalibrationRange,
  VerisenseCalibrationSensor,
  VerisenseCalibrationAvailability,
} from './devices/verisense/calibrationDefaults.js';
export type {
  ProductionConfig,
  ProductionConfigBuildOptions,
  ProductionConfigFull,
  VerisenseSchedulerDebugPayload,
  VerisenseBleLinkDebugPayload,
  VerisenseEventLogEntry,
  VerisenseRecordBufferDetails,
  VerisenseLookupTableEntry,
  VerisenseLookupTablePayload,
  ParsedSplitReason,
  EvaluateParsedSplitInput,
  VerisenseStatusPayload,
  VerisenseMessage,
  VerisenseOperationalFieldKind,
  VerisenseOperationalFieldOption,
  VerisenseOperationalFieldDefinition,
  VerisenseOperationalField,
  VerisenseOperationalSensorEnableField,
  VerisenseOperationalFieldGroupDefinition,
  PendingEventPropertyLabel,
  VerisenseUnixAndHumanTimestamp,
  VerisenseStatusPayloadForLog,
  VerisenseChargerChipFamily,
  VerisenseSchedulerDebugPayloadForLog,
  VerisenseHardwareCapabilities,
  VerisenseHardwareSensorSupport,
  VerisenseHardwareRevision,
  VerisenseHardwareRevisionSource,
  VerisenseFirmwareVersion,
} from './devices/verisense/protocol.js';

// Verisense sensors
export { SensorBase } from './devices/verisense/sensors/SensorBase.js';
export { SensorADC } from './devices/verisense/sensors/SensorADC.js';
export type {
  ADCGSRSample,
  ADCBatterySample,
  ADCPayloadSample,
} from './devices/verisense/sensors/SensorADC.js';
export { SensorLIS2DW12 } from './devices/verisense/sensors/SensorLIS2DW12.js';
export type { LIS2DW12Sample } from './devices/verisense/sensors/SensorLIS2DW12.js';
export { SensorLSM6DS3 } from './devices/verisense/sensors/SensorLSM6DS3.js';
export type { LSM6DS3Sample } from './devices/verisense/sensors/SensorLSM6DS3.js';
export { SensorLSM6DSV } from './devices/verisense/sensors/SensorLSM6DSV.js';
export type { LSM6DSVSample } from './devices/verisense/sensors/SensorLSM6DSV.js';
export {
  SensorPPG,
  VERISENSE_PPG_CHANNELS,
  VERISENSE_PPG_CHANNEL_BITS,
  VERISENSE_PPG_STREAM_LED_CURRENT_BYTES,
} from './devices/verisense/sensors/SensorPPG.js';
export type {
  PPGSample,
  PPGChannelSample,
  PPGChannel,
} from './devices/verisense/sensors/SensorPPG.js';
export {
  VERISENSE_HUB_PPG_CHANNELS,
  VERISENSE_HUB_PPG_CHANNEL_BITS,
  VERISENSE_HUB_PPG_CHANNELS_MIN_FW,
  VERISENSE_HUB_PPG_RATE_HZ,
  VERISENSE_HUB_PPG_FAST_RATE_HZ,
  VERISENSE_HUB_PPG_FAST_MIN_PPG_SR,
  VERISENSE_HUB_PPG_FULL_SCALE,
  VERISENSE_HUB_PPG_LEGACY_COLUMNS_WARNING,
  supportsVerisenseHubPpgChannels,
  verisenseHubPpgChannels,
  verisenseHubPpgBlockChannels,
  verisenseHubPpgRateHz,
  verisenseHubPpgLegacyColumns,
  // The firmware-controlled PPG (DEV-1624)
  VERISENSE_PPG_FW_CONTROL_BIT,
  VERISENSE_PPG_FW_CONTROL_MIN_FW,
  supportsVerisensePpgFwControl,
  verisensePpgFwControlActive,
  verisenseHubPpgFwControl,
  decodeVerisensePpgFwControlHeader,
  // Both photodiodes per colour (DEV-1629)
  VERISENSE_PPG_BOTH_PDS_BIT,
  VERISENSE_PPG_BOTH_PDS_MIN_FW,
  VERISENSE_HUB_PPG_PHOTODIODES,
  supportsVerisensePpgBothPds,
  verisensePpgBothPdsActive,
  verisenseHubPpgBothPds,
  decodeVerisensePpgBothPdsHeader,
  // The firmware-controlled PPG's rate (DEV-1624)
  VERISENSE_PPG_SR_HZ,
  VERISENSE_PPG_SMP_AVE,
  VERISENSE_PPG_FW_CONTROL_FRAME_CLK_HZ,
  VERISENSE_PPG_FW_CONTROL_FRAME_CLOCKS,
  verisensePpgFwControlRate,
} from './devices/verisense/hubPpg.js';
export type {
  VerisenseHubPpgChannel,
  VerisenseHubPpgLedCounts,
  VerisenseHubPpgLedMa,
  VerisensePpgFwControlHeader,
  VerisensePpgFwControlRate,
} from './devices/verisense/hubPpg.js';
export { SensorVD6283 } from './devices/verisense/sensors/SensorVD6283.js';
export type { VD6283Sample } from './devices/verisense/sensors/SensorVD6283.js';
export {
  SensorMAX32674,
  MAX32674_TENTHS_PER_UNIT,
} from './devices/verisense/sensors/SensorMAX32674.js';
export type { MAX32674Sample } from './devices/verisense/sensors/SensorMAX32674.js';
export { SensorMLX90632 } from './devices/verisense/sensors/SensorMLX90632.js';
export type { MLX90632Sample } from './devices/verisense/sensors/SensorMLX90632.js';
export {
  parseVerisenseFactoryTestReport,
  verisenseFactoryTestReportToCsvRows,
} from './devices/verisense/factoryTestReport.js';
export type {
  VerisenseFactoryTestVerdict,
  VerisenseFactoryTestMetricValue,
  VerisenseFactoryTestResult,
  VerisenseFactoryTestMcuInfo,
  VerisenseFactoryTestModelInfo,
  VerisenseFactoryTestOverall,
  VerisenseFactoryTestReportParsed,
} from './devices/verisense/factoryTestReport.js';

// --- Device identity: which board, and which Bluetooth module ---
// One set of SR codes and module version strings, whichever transport a host
// reaches the sensor over, so the tables and the display formatting live in one
// place. Read today by `Shimmer3RClient` and `WiredShimmerClient`; the
// classic-only `Shimmer3Client` has no identity reads yet.
//
// The SR identity is also WRITTEN through these (DEV-1493): the board list a
// host offers, the 16-byte page Consensys programs, and the check that a page
// may be written. The clients' `writeSrBoard` (Shimmer3RClient) and
// `writeExpansionBoard` (Shimmer3Client, WiredShimmerClient) build on them.
export {
  SHIMMER_PLATFORM_NAMES,
  SHIMMER_SR_BOARD_NAMES,
  SHIMMER_SR_ID_PAGE_SIZE,
  SHIMMER3R_SR_BOARD_IDS,
  SHIMMER3_SR_BOARD_IDS,
  formatShimmerSrCode,
  formatShimmerSrBoardName,
  listShimmerSrBoards,
  assertShimmerSrBoardWritable,
  buildShimmerSrIdPage,
  isSameShimmerSrBoard,
  isShimmerSrBoardValid,
  isShimmerSrBoardAtLeast,
  describeShimmerHardware,
  BLUETOOTH_MODULE_VERSIONS,
  parseBluetoothModuleVersion,
} from './devices/identity.js';
export type {
  ShimmerSrBoard,
  ShimmerSrBoardChoice,
  ShimmerHardwareDescription,
  BluetoothModuleFamily,
  BluetoothModuleVersionEntry,
  BluetoothModuleVersion,
  Cyw20820VersionDetails,
} from './devices/identity.js';

// --- Factory test report parsing (all families) ---
// The Verisense exports above are one grammar over this shared core; these are
// the core itself plus the Shimmer3/Shimmer3R grammar.
export {
  factoryTestReportToCsvRows,
  detectFactoryTestReportFamily,
} from './devices/factoryTest/report.js';
export type {
  FactoryTestVerdict,
  FactoryTestMetricValue,
  FactoryTestResult,
  FactoryTestOverall,
  FactoryTestReportParsedBase,
  FactoryTestClassifier,
  FactoryTestGrammar,
  FactoryTestLineContext,
  FactoryTestLineRule,
  FactoryTestReportFamily,
} from './devices/factoryTest/report.js';
export {
  parseShimmerFactoryTestReport,
  shimmerFactoryTestReportToCsvRows,
  SHIMMER3R_FACTORY_TEST_ID_NAMES,
  SHIMMER_FACTORY_TEST_CLASSIFIERS,
} from './devices/factoryTest/shimmerReport.js';
export type {
  ShimmerFactoryTestReportFamily,
  ShimmerFactoryTestReportParsed,
  ShimmerFactoryTestMcuInfo,
  ShimmerFactoryTestModelInfo,
  ShimmerFactoryTestIoStatus,
} from './devices/factoryTest/shimmerReport.js';

// Instruments — Nordic Power Profiler Kit II (PPK2)
export { Ppk2 } from './instruments/ppk2/Ppk2.js';
export type { Ppk2Options } from './instruments/ppk2/Ppk2.js';
export {
  Ppk2SampleDecoder,
  parsePpk2Metadata,
  convertSourceVoltage,
  clampSourceVoltageMv,
  clonePpk2Modifiers,
  DEFAULT_PPK2_MODIFIERS,
  RunningStats,
  MinMaxDownsampler,
} from './instruments/ppk2/ppk2Codec.js';
export type {
  Ppk2Modifiers,
  Ppk2RangeTable,
  Ppk2SampleBatch,
  MinMaxBin,
} from './instruments/ppk2/ppk2Codec.js';
export {
  PPK2_CMD,
  PPK2_USB_VENDOR_ID,
  PPK2_USB_PRODUCT_ID,
  PPK2_BAUD_RATE,
  PPK2_SAMPLES_PER_SECOND,
} from './instruments/ppk2/constants.js';
export type { Ppk2Command } from './instruments/ppk2/constants.js';
