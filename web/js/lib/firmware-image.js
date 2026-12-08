/*
 * What is this firmware file, is it intact, and can this device flash it?
 *
 * Three questions the updater used to answer only by trying. A wrong file
 * costs a 500 KB upload at BLE speed, and then fails at flash time with a
 * message about whatever detail the parser tripped over first — which is
 * rarely the thing the user got wrong.
 *
 * Everything here works on bytes and returns findings. No DOM, no device, no
 * network: `web/test/firmware-image.test.mjs` builds each archive and image
 * byte by byte and asserts on the verdict.
 *
 * ---- What it accepts -----------------------------------------------------
 *
 *   nordic-dfu-zip   A legacy nrfutil package: manifest.json + <x>.bin +
 *                    <x>.dat, STORED. Flashed over GDFU (Nordic Legacy DFU
 *                    carried on GFSK by the updater's SX1262).
 *
 * Anything else is refused. The parent project also flashes ESP32 images
 * over WiFi; this one has no such transport.
 *
 * ---- Why the checks are the checks ---------------------------------------
 *
 * Each one exists because the failure it catches is otherwise mute, expensive,
 * or misattributed — not because it was cheap to add:
 *
 *   STORE-only      updater/src/firmware_zip.h walks local file headers and
 *                   does not decompress. A DEFLATE archive from a generic zip
 *                   tool opens fine everywhere else and fails only on device.
 *   CRC-32          the only real integrity check a zip carries.
 *   dat vs bin      the legacy init packet ends with a CRC-16 of the image
 *                   beside it, so "the manifest matches the firmware" is a
 *                   thing that can actually be verified rather than assumed.
 *   NCS package     `dfu_application.zip` is this project's *own* update
 *                   bundle and has nothing to do with legacy DFU. Same file
 *                   extension, same conventional name, unrelated schema.
 *                   Confusing the two is a documented trap.
 *   name length     ZIP_NAME_MAX in firmware_zip.h is 64. A longer name is
 *                   truncated on device and then does not match the manifest.
 */

/* ---- CRC-32 (IEEE 802.3), which is what a ZIP stores -------------------- */

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* CRC-16/CCITT-FALSE — the one the legacy init packet carries. Same variant
 * as nordic-dfu-serial.js; duplicated rather than imported because that module
 * is the *serial* flasher and this one has no business depending on it. The
 * shared check value below is what stops them drifting into two variants. */
export function crc16(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc & 0xffff;
}

/** Firmware sections a legacy nrfutil manifest may carry, in the order the
 * firmware's detect_section() tries them — longest names first, so the
 * combined package is seen as itself rather than as one of its parts. */
export const NORDIC_SECTIONS = [
  "softdevice_bootloader_application",
  "softdevice_bootloader",
  "application",
  "bootloader",
  "softdevice",
];

/* ---- transports, and which board has which ----------------------------- */

export const TRANSPORT = {
  /* GFSK DFU over the updater's own SX1262 (jbrazio/gdfu). The parent
   * project's other names ("ble-legacy-dfu", "wifi-elegantota") are not
   * built here. */
  GDFU: "gdfu",
};

/*
 * Which transports the device has — asked, not tabulated (`fsxCaps`).
 *
 * Bits 1 (BLE) and 2 (WiFi) are the parent project's and are never set here.
 * `null` means we have not asked or the device is too old to answer; every
 * build of this project carries GDFU, so that is the assumption.
 */
export const TRANSPORT_BIT = { [TRANSPORT.GDFU]: 4 };

export function transportsFromMask(mask) {
  if (mask === null || mask === undefined) return [TRANSPORT.GDFU];
  return Object.entries(TRANSPORT_BIT)
    .filter(([, bit]) => (mask & bit) !== 0)
    .map(([name]) => name);
}

/*
 * Which transport a file's *name* implies, before anything has read a byte of
 * it. Null when the name says nothing. Only a .zip can be sent.
 */
export function transportForName(name) {
  const n = String(name ?? "").toLowerCase();
  if (n.endsWith(".zip")) return TRANSPORT.GDFU;
  return null;
}

/* ---- ZIP ---------------------------------------------------------------- */

const LFH_SIG = 0x04034b50;
const ZIP_NAME_MAX = 64;   /* firmware_zip.h */

/** Walk local file headers from offset 0. Returns entries, or throws. */
export function walkZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let p = 0;
  while (p + 30 <= bytes.length) {
    if (dv.getUint32(p, true) !== LFH_SIG) break;
    const flags = dv.getUint16(p + 6, true);
    const method = dv.getUint16(p + 8, true);
    const crc = dv.getUint32(p + 14, true);
    const csize = dv.getUint32(p + 18, true);
    const usize = dv.getUint32(p + 22, true);
    const nameLen = dv.getUint16(p + 26, true);
    const extraLen = dv.getUint16(p + 28, true);
    const nameAt = p + 30;
    if (nameAt + nameLen > bytes.length) throw new Error("truncated file name");
    const name = new TextDecoder().decode(bytes.subarray(nameAt, nameAt + nameLen));
    const dataAt = nameAt + nameLen + extraLen;
    if (dataAt + csize > bytes.length) throw new Error(`truncated data for ${name}`);
    out.push({
      name, method, crc, size: usize, offset: dataAt,
      /* Bit 3 puts the sizes in a trailing descriptor, leaving the header's
       * copies as zero. Nordic's packager does not do this; a file that does
       * cannot be walked header-to-header, which is exactly how the device
       * reads it. */
      streamed: (flags & 0x08) !== 0,
      data: bytes.subarray(dataAt, dataAt + csize),
    });
    p = dataAt + csize;
  }
  if (!out.length) throw new Error("no ZIP local file header at offset 0");
  return out;
}

/* ---- the report --------------------------------------------------------- */

export const KIND = {
  NORDIC_ZIP: "nordic-dfu-zip",
  NCS_ZIP: "ncs-mcuboot-zip",
  UNKNOWN: "unknown",
};

/** Which transport can carry each kind. Null means nothing can. */
export const KIND_TRANSPORT = {
  [KIND.NORDIC_ZIP]: TRANSPORT.GDFU,
  [KIND.NCS_ZIP]: null,
  [KIND.UNKNOWN]: null,
};

const mk = () => {
  const findings = [];
  return {
    findings,
    add: (level, code, message) => findings.push({ level, code, message }),
  };
};

/*
 * Formats no transport here can send, refused by name alone.
 *
 * Mirrors the table in updater/src/firmware_inspect.c, which is where the
 * refusal actually bites — the device turns these away at the first chunk, on
 * both upload paths, so a file that reaches flash by any route has passed it.
 * The copy here exists only to say so before the upload starts, and
 * dfu-inspect.test.mjs fails if the two lists diverge.
 */
export const REJECTED_EXTENSIONS = {
  ".uf2": "a .uf2 is for a bootloader's mass-storage drive, not for any " +
          "transport this updater speaks",
  ".hex": "Intel HEX is a probe format; a GDFU target takes a packaged .zip",
  ".elf": "an .elf is an unlinked debug artifact, not a flashable image",
  ".img": "unrecognised container; upload the .zip package",
  ".bin": "a bare image cannot be sent; GDFU takes a Nordic legacy .zip " +
          "package (manifest, .dat and .bin)",
};

/** Why this file cannot be uploaded at all, or null if it can. */
export function unsupportedReason(name) {
  const n = String(name ?? "").toLowerCase();
  for (const [ext, why] of Object.entries(REJECTED_EXTENSIONS)) {
    if (n.endsWith(ext)) return why;
  }
  return null;
}

/** Does this file's name suggest we should have an opinion about it at all? */
export function isFirmwareName(name) {
  return /\.zip$/i.test(String(name ?? ""));
}

function inspectZip(bytes, r) {
  let entries;
  try {
    entries = walkZip(bytes);
  } catch (e) {
    r.add("error", "zip-unreadable",
      `not a readable ZIP (${e.message}). The device walks local file headers ` +
      `from offset 0 and never reads the central directory, so an archive that ` +
      `other tools open can still be unreadable here.`);
    return { kind: KIND.UNKNOWN, details: {} };
  }

  const byName = new Map(entries.map(e => [e.name, e]));
  const manifest = byName.get("manifest.json");

  /* ---- integrity, for whatever kind this turns out to be ---- */
  for (const e of entries) {
    if (e.streamed) {
      r.add("error", "zip-streamed",
        `${e.name} stores its size in a trailing descriptor rather than in its ` +
        `header. The device reads sizes from the header, so it would read zero ` +
        `bytes for this entry.`);
      continue;
    }
    if (e.method !== 0) {
      r.add("error", "zip-compressed",
        `${e.name} is compressed (method ${e.method}); the device's ZIP reader ` +
        `is STORE-only and does not decompress. Repack with no compression — ` +
        `nrfutil does this by default, generic zip tools do not.`);
    }
    const actual = crc32(e.data);
    if (e.method === 0 && actual !== e.crc) {
      r.add("error", "zip-crc",
        `${e.name} fails its CRC-32 — the archive is damaged ` +
        `(header 0x${e.crc.toString(16)}, data 0x${actual.toString(16)}).`);
    }
    if (e.name.length >= ZIP_NAME_MAX) {
      r.add("error", "zip-name-too-long",
        `"${e.name}" is ${e.name.length} characters; the device truncates ` +
        `names at ${ZIP_NAME_MAX - 1} and would then fail to match it against ` +
        `the manifest.`);
    }
  }

  if (!manifest) {
    r.add("error", "zip-no-manifest",
      "no manifest.json in the archive, so nothing says which file is the " +
      "firmware and which is the init packet.");
    return { kind: KIND.UNKNOWN, details: { entries: entries.map(e => e.name) } };
  }

  let doc;
  try {
    doc = JSON.parse(new TextDecoder().decode(manifest.data));
  } catch (e) {
    r.add("error", "manifest-unparsable", `manifest.json is not valid JSON (${e.message}).`);
    return { kind: KIND.UNKNOWN, details: { entries: entries.map(e => e.name) } };
  }

  /* This project's own OTA bundle, which shares the extension and the
   * conventional filename with a legacy package and is otherwise unrelated. */
  if (Array.isArray(doc.files) && !doc.manifest) {
    const boards = [...new Set(doc.files.map(f => f.board).filter(Boolean))];
    r.add("error", "ncs-package",
      `this is an NCS/MCUboot update package${boards.length ? ` for ${boards.join(", ")}` : ""}, ` +
      `not a Nordic Legacy DFU package. It updates *this* device over ` +
      `Bluetooth — use "Update over Bluetooth", not the target firmware ` +
      `folder. The two share a file extension and nothing else.`);
    return { kind: KIND.NCS_ZIP, details: { boards } };
  }

  if (!doc.manifest || typeof doc.manifest !== "object") {
    r.add("error", "manifest-shape",
      'manifest.json has no "manifest" object — this is not a legacy nrfutil package.');
    return { kind: KIND.UNKNOWN, details: {} };
  }

  /* The firmware section is found by *name*, never by position. nrfutil
   * writes the manifest with sort_keys=True and puts a scalar `dfu_version`
   * beside the section, so for a bootloader package the first key is
   * "dfu_version": 0.5 — an application package only ever worked because
   * "application" sorts ahead of it. Same table, same order, as
   * detect_section() in updater/src/firmware_zip.c. */
  const sections = Object.keys(doc.manifest);
  const sectionName = NORDIC_SECTIONS.find(
    n => doc.manifest[n] && typeof doc.manifest[n] === "object");
  if (!sectionName) {
    r.add("error", "manifest-no-section",
      `manifest.json has no firmware section — expected one of ` +
      `${NORDIC_SECTIONS.join(", ")}; it has: ${sections.join(", ") || "nothing"}.`);
    return { kind: KIND.NORDIC_ZIP, details: { sections } };
  }
  const section = doc.manifest[sectionName];
  const details = {
    sections, section: sectionName, binFile: section.bin_file, datFile: section.dat_file,
  };

  /* The firmware refuses this one up front (-ENOTSUP): the target takes the
   * SoftDevice+Bootloader, reboots, and only then accepts the application,
   * which is two DFU sessions and the client runs one. */
  if (sectionName === "softdevice_bootloader_application") {
    r.add("error", "section-unsupported",
      `this package updates SoftDevice, bootloader and application in one ` +
      `go, which needs two DFU sessions; the updater runs one. Split it ` +
      `into a softdevice_bootloader package and an application package.`);
  }

  for (const [key, file] of [["bin_file", section.bin_file], ["dat_file", section.dat_file]]) {
    if (!file) {
      r.add("error", "manifest-incomplete", `manifest.json names no ${key}.`);
    } else if (!byName.has(file)) {
      r.add("error", "manifest-missing-file",
        `manifest.json names ${key}="${file}", which is not in the archive. ` +
        `It holds: ${entries.map(e => e.name).join(", ")}.`);
    }
  }

  const bin = byName.get(section.bin_file);
  const dat = byName.get(section.dat_file);
  if (bin) details.imageBytes = bin.size;

  /* The init packet's own account of the image beside it. This is the only
   * check that ties the two together; everything above would pass on a
   * package whose .dat came from a different build than its .bin. */
  if (bin && dat) {
    const init = parseLegacyInitPacket(dat.data);
    if (init) {
      details.deviceType = init.deviceType;
      details.appVersion = init.appVersion;
      const want = crc16(bin.data);
      if (want !== init.crc16) {
        r.add("error", "dat-bin-mismatch",
          `the init packet's image CRC-16 is 0x${init.crc16.toString(16)} but ` +
          `${section.bin_file} hashes to 0x${want.toString(16)}. The .dat and ` +
          `the .bin are from different builds; the target would reject the ` +
          `image after the whole transfer.`);
      } else {
        r.add("info", "dat-bin-match",
          `init packet matches the image (CRC-16 0x${want.toString(16)}).`);
      }
    } else {
      /* Extended init packets carry a hash instead and have a different
       * length. Not an error — just not something we can verify. */
      r.add("info", "dat-unverified",
        `${section.dat_file} is ${dat.size} bytes, which is not the classic ` +
        `init-packet layout, so its image CRC could not be checked.`);
    }
  }

  return { kind: KIND.NORDIC_ZIP, details };
}

/**
 * Parse the classic legacy init packet, or null if it is some other shape.
 *
 *   u16 device_type, u16 device_revision, u32 application_version,
 *   u16 softdevice_count, u16 softdevice[count], u16 firmware_crc16
 *
 * The length is fully determined by `softdevice_count`, so a buffer that does
 * not match exactly is a different format (an extended packet, which carries
 * a hash) rather than a corrupt one — hence null and not an error.
 */
export function parseLegacyInitPacket(bytes) {
  if (bytes.length < 12) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint16(8, true);
  if (bytes.length !== 10 + count * 2 + 2) return null;
  return {
    deviceType: dv.getUint16(0, true),
    deviceRev: dv.getUint16(2, true),
    appVersion: dv.getUint32(4, true),
    softdevices: Array.from({ length: count }, (_, i) => dv.getUint16(10 + i * 2, true)),
    crc16: dv.getUint16(10 + count * 2, true),
  };
}

/**
 * Inspect a firmware file.
 *
 * `board` is optional: without it the report says what the file is and
 * whether it is intact, but nothing about whether this device can flash it.
 *
 * Returns { kind, transport, ok, findings, details }. `ok` is false when any
 * finding is an error — a file the device cannot use, whatever the reason.
 */
export function inspectFirmware(bytes, { name = "", transports = null } = {}) {
  const r = mk();
  const zipish = bytes.length >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;

  let kind = KIND.UNKNOWN, details = {};
  if (zipish) {
    ({ kind, details } = inspectZip(bytes, r));
  } else {
    r.add("error", "not-a-zip",
      `not a ZIP archive. GDFU takes a Nordic legacy .zip package.`);
  }
  const transport = KIND_TRANSPORT[kind] ?? null;

  /* A name that disagrees with the content is worth saying out loud, but the
   * content wins — renaming a file does not change it. */
  if (name && /\.zip$/i.test(name) && !zipish) {
    r.add("warn", "extension-mismatch",
      `named .zip but its contents are not an archive.`);
  }

  /* `transports` is what the device said it has. Without it — not asked, or
   * firmware too old to answer — no compatibility claim is made at all,
   * rather than one based on a guess about the board. */
  if (transports && transport && !transports.includes(transport)) {
    r.add("error", "transport-unavailable",
      `this package needs the GDFU transport, and the updater says it has ` +
      `no SX1262 radio.`);
  }

  return {
    kind, transport, details,
    findings: r.findings,
    ok: !r.findings.some(f => f.level === "error"),
  };
}
