/**
 * The control lines a serial port is opened with, as Consensys opens each
 * kind of port (DEV-1636).
 *
 * The Java driver's `SerialPortCommJssc` asserts RTS and leaves DTR off
 * (`setRtsOnConnect = true`, `setDtrOnConnect = false`). Consensys's docks use
 * it as is:
 * - the single dock's Shimmer UART, an FT2232 (0403:6010) (`BasicDock.initialiseDock`);
 * - a Base6 or Base15's Shimmer UART, an FT4232H port (0403:6011) (`SmartDock`).
 *
 * The base's command port is opened with RTS on and DTR off as well
 * (`SmartDockUart.smartDockUartConnect`, `setParams(..., true, false)`). Only a
 * Shimmer3R's own USB-C port (0483:5710) has DTR asserted
 * (`setDtrOnConnect(true)` in `BasicDock.initialiseDock`). A Classic-Bluetooth
 * port is opened with jssc's defaults, both lines on (`ShimmerPC`,
 * `setParams(115200, 8, 1, 0)`).
 *
 * So the rule is by the port's USB vendor: DTR off on an FTDI port, on
 * otherwise; RTS on everywhere. shimmer-host-core opens its ports by the same
 * rule (DEV-1634).
 *
 * Until 0.5.35 the SDK asserted DTR on every port (DEV-866), on the
 * understanding that the single dock holds the sensor in reset otherwise.
 * Consensys keeps RTS asserted and DTR off on that dock.
 *
 * That understanding was checked on 1 Dec 2026 and is wrong: neither line is
 * a dock's reset. With the lines set before the port opens (pyserial, as jssc
 * sets them), RTS on and DTR off:
 * - in a Base6, four Shimmer3s answered MAC, version and clock on the Shimmer
 *   UART at the first try, and the command port answered and selected each
 *   slot;
 * - in a single dock, a Shimmer3 (v1.01.011) and a Shimmer3R (v1.01.025)
 *   answered the same.
 * Raising and dropping DTR with the port open changed nothing, and the clock
 * ran on, which a reset would have cleared. RTS off on the Shimmer3 neither
 * held it in reset nor reset it. Recorded on DEV-1636 and shimmer-host-core#163.
 *
 * HARDWARE-VERIFY: the same through Web Serial end to end (Shimmer Capture web
 * on a single dock and a Base6), which needs a person to pick the port.
 */

/** FTDI's USB vendor ID: a Shimmer3's single dock (an FT2232, 0403:6010) and a base (an FT4232H, 0403:6011). */
export const FTDI_USB_VENDOR_ID = 0x0403;

/** The two control lines a serial port can drive (Web Serial `SerialOutputSignals`). */
export interface SerialControlLines {
  dataTerminalReady: boolean;
  requestToSend: boolean;
}

/**
 * The lines Consensys opens a port with, from what the port says it is
 * (Web Serial `SerialPort.getInfo()`): DTR off on an FTDI port, a dock or a
 * base; on otherwise, a Shimmer3R's USB-C port, a Bluetooth port or one that
 * gives no USB vendor. RTS on either way.
 */
export function consensysSerialControlLines(
  info: { usbVendorId?: number } | null | undefined,
): SerialControlLines {
  return {
    dataTerminalReady: info?.usbVendorId !== FTDI_USB_VENDOR_ID,
    requestToSend: true,
  };
}
