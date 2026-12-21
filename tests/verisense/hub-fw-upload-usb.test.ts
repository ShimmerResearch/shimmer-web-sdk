import { describe, it, expect } from 'vitest';
import { VerisenseBleDevice } from '../../src/devices/verisense/VerisenseClient.js';
import {
  ASM_COMMAND,
  ASM_PROPERTY,
  DEBUG_COMMAND_ID,
  HUB_FW_UPLOAD_STAGE,
  HUB_FW_UPLOAD_STREAM_MIN_FW,
  MSBL,
  type AsmProperty,
} from '../../src/devices/verisense/constants.js';
import {
  buildHeader,
  buildMessage,
  buildProductionConfigPayload,
} from '../../src/devices/verisense/protocol.js';
import { LoopbackTransport } from '../../src/core/transport/LoopbackTransport.js';

// DEV-1816. A hub FW upload's mid-page chunks get no reply, so only the link
// paces them: BLE's write response does, but a Web Serial write returns once
// the bytes are buffered. Firmware before the DEV-1816 framing fix misframed
// back-to-back packets on USB, and the upload timed out at page 1 after BEGIN
// had erased the hub. Over a byte-stream link uploadHubFirmware now refuses,
// before it sends anything, unless the firmware is new enough.

const HUB_VERSION = '50.4.4';
const FW_2_2_0 = { major: 2, minor: 2, internal: 0 };

function msblImage(pages = 1): Uint8Array {
  const img = new Uint8Array(MSBL.HEADER_SIZE + pages * MSBL.PAGE_FILE_BYTES + 4);
  img.set(new TextEncoder().encode(MSBL.MAGIC), 0);
  img.set(new TextEncoder().encode(MSBL.HUB_TARGET), MSBL.OFF_TARGET);
  img[MSBL.OFF_NUMPAGES] = pages & 0xff;
  img[MSBL.OFF_NUMPAGES + 1] = pages >> 8;
  return img;
}

/**
 * A Pulse+ that reports `fw` (or an erased production config for null),
 * answering like the firmware's hub updater, on a link that is a byte stream
 * (`framed: false`, as Web Serial) or framed (as BLE).
 */
async function connectedDevice(
  fw: typeof FW_2_2_0 | null,
  framed: boolean,
): Promise<{ v: VerisenseBleDevice; t: LoopbackTransport }> {
  const prod = fw
    ? buildProductionConfigPayload({
        manufacturingOrderNumberHex: '26011401',
        macIdHex: 'D727',
        revHwMajor: 68,
        revHwMinor: 10,
        revFwMajor: fw.major,
        revFwMinor: fw.minor,
        revFwInternal: fw.internal,
      })
    : new Uint8Array(56).fill(0xff);
  const t = new LoopbackTransport({ capabilities: { framed } });
  t.setOnWrite((bytes, tr) => {
    const command = bytes[0] & 0xf0;
    const property = (bytes[0] & 0x0f) as AsmProperty;
    if (command === ASM_COMMAND.READ) {
      const payload =
        property === ASM_PROPERTY.PRODUCTION_CONFIGURATION ? prod : new Uint8Array(56).fill(0xff);
      setTimeout(
        () => tr.notify(buildMessage(ASM_COMMAND.RESPONSE, property, Array.from(payload))),
        0,
      );
      return;
    }
    if (command !== ASM_COMMAND.WRITE) return;
    const isHubUpload =
      property === ASM_PROPERTY.DEBUG_COMMAND && bytes[3] === DEBUG_COMMAND_ID.HUB_FW_UPLOAD;
    if (isHubUpload && bytes[4] === HUB_FW_UPLOAD_STAGE.PAGE_CHUNK) {
      const payloadLen = bytes[1] | (bytes[2] << 8);
      const off = bytes[7] | (bytes[8] << 8);
      if (off + (payloadLen - 6) < MSBL.PAGE_FILE_BYTES) return; // mid-page: no reply
    }
    const reply =
      isHubUpload && bytes[4] === HUB_FW_UPLOAD_STAGE.END
        ? buildMessage(ASM_COMMAND.ACK, property, new TextEncoder().encode(HUB_VERSION))
        : [buildHeader(ASM_COMMAND.ACK, property), 0x00, 0x00];
    setTimeout(() => tr.notify(reply), 0);
  });
  const v = new VerisenseBleDevice({ debug: false, transport: t });
  await v.connect();
  return { v, t };
}

function hubUploadWrites(t: LoopbackTransport, from: number): number {
  return t.writes
    .slice(from)
    .filter((w) => w.bytes[0] === buildHeader(ASM_COMMAND.WRITE, ASM_PROPERTY.DEBUG_COMMAND))
    .length;
}

describe('uploadHubFirmware over USB (DEV-1816)', () => {
  it('refuses firmware 2.2.0 over a byte-stream link before BEGIN, pointing at BLE', async () => {
    const { v, t } = await connectedDevice(FW_2_2_0, false);
    const before = t.writes.length;
    await expect(v.uploadHubFirmware(msblImage())).rejects.toThrow(
      /over USB the hub upload needs firmware >= 2\.2\.1 \(this sensor reports 2\.2\.0\); upload it over BLE instead\. Nothing was sent and the hub was not erased/,
    );
    expect(hubUploadWrites(t, before)).toBe(0);
  });

  it('refuses over a byte-stream link when the sensor reports no firmware version', async () => {
    const { v, t } = await connectedDevice(null, false);
    const before = t.writes.length;
    await expect(v.uploadHubFirmware(msblImage())).rejects.toThrow(/reports no firmware version/);
    expect(hubUploadWrites(t, before)).toBe(0);
  });

  it('uploads over a byte-stream link from the fixed firmware', async () => {
    const { v } = await connectedDevice({ ...HUB_FW_UPLOAD_STREAM_MIN_FW }, false);
    await expect(v.uploadHubFirmware(msblImage(2))).resolves.toBe(HUB_VERSION);
  });

  it('still uploads to firmware 2.2.0 over a framed (BLE) link', async () => {
    const { v } = await connectedDevice(FW_2_2_0, true);
    await expect(v.uploadHubFirmware(msblImage(2))).resolves.toBe(HUB_VERSION);
  });
});
