#!/usr/bin/env node
/*
 * Stage firmware artifacts where the web client's flashers can find them.
 *
 *   node web/tools/stage-firmware.mjs --board TARGET [--out DIR] [--tag NAME]
 *                                     [--hex FILE] [--uf2 FILE] [--dfu FILE]
 *
 * Defaults: DIR = web/firmware, tag = "local", and --hex/--uf2/--dfu fall back
 * to the conventional names inside the board's build directory.
 *
 * ---------------------------------------------------------------------------
 * Multi-board, and why the shape is what it is.
 *
 * Each board owns a *subdirectory* and one *entry* in a shared manifest.json.
 * Staging a board rewrites only its own entry and leaves every other board's
 * alone, so building one board never invalidates another's staged artifacts —
 * which is what `build.sh` used to avoid by refusing to stage anything but the
 * default board at all.
 *
 * The subdirectory is not decoration: every board produces a file called
 * merged.hex and a file called dfu_application.zip. Staged flat, the second
 * board silently overwrites the first and the manifest still describes both.
 * That is the same failure the "every build restages" rule in CLAUDE.md exists
 * to prevent, one level up.
 *
 * Both CI and a local checkout call this same script, so the manifest has
 * exactly one producer — the schema used to be inline shell in web.yml, which
 * is precisely the kind of second copy that drifts away from its reader.
 *
 * web/firmware/ is gitignored: the deployed copy comes from a release, and a
 * stale hex committed next to the sources would be flashed by anyone who
 * pressed the button.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

/* The same parsers the browser uses. They are plain ES modules with no DOM
 * dependency, so node can import them directly — which means the version the
 * manifest advertises is read by exactly the code that will later validate
 * the download, rather than by a second implementation that can disagree. */
import { readUpdateImage, parseImageHeader, versionString, IMAGE_MAGIC }
  from "../js/lib/mcuboot-image.js";
import { parseIntelHex } from "../js/lib/intel-hex.js";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");

/* The manifest schema version. Bumped when an entry's shape changes in a way
 * a client cannot read past; the client refuses a format it does not know
 * rather than guessing at half-understood fields. */
export const FORMAT = 2;

/*
 * How each board is written over USB.
 *
 * This is the one board fact that genuinely cannot be derived from the build:
 * how the *carrier board's* bootloader is reached over USB. Every board here
 * has the Adafruit nRF52 bootloader (or a fork of it), so they all share one
 * method.
 *
 * So it is a table, and `stage-firmware.test.mjs` fails if a board this repo
 * can build is missing from it — the drift is detected rather than documented.
 *
 * The client dispatches on this string, which is why it goes in the manifest
 * rather than living in the UI: which board it is belongs on the wire as data
 * (see the board-identity section of notes/transports.md).
 */
export const USB_METHODS = {
  /* The Adafruit nRF52 bootloader. Takes a .uf2 by drag-and-drop onto the
   * mass-storage device it exposes after a double-tap of reset, and speaks
   * Nordic Legacy DFU over its CDC port after a 1200-baud touch. The XIAO +
   * Wio-SX1262 build (xiao_ble/nrf52840/wio) is this board name too. */
  xiao_ble: "nordic-serial-dfu",

  /* The same bootloader, on RAKwireless's fork of it — so the same method,
   * the same protocol and the same artifact. **Not the same addresses**:
   * this one is built against SoftDevice S140 6.1.1 rather than 7.3.0, so
   * the application starts at 0x26000 and not 0x27000. That belongs to the
   * flasher, which looks it up per board (BOOTLOADERS in
   * nordic-dfu-serial.js). */
  rak4631: "nordic-serial-dfu",

  /* Seeed's build of the same bootloader (OTAFIX 0.9.2, S140 7.3.0), so the
   * XIAO's addresses. */
  wio_tracker_l1: "nordic-serial-dfu",
};

/** The board *name* out of a full target: "xiao_ble/nrf52840" -> "xiao_ble". */
export const boardName = (target) => String(target).split("/")[0];

/** Where a board's artifacts live under the staging directory.
 *  Underscores, matching the `build_<target>` convention in build.sh. */
export const boardDir = (target) => String(target).replace(/\//g, "_");

/** Which USB flasher can write this board, or null if we have no table entry. */
export function usbMethod(target) {
  return USB_METHODS[boardName(target)] ?? null;
}

/* The exact keys a client reads out of one board entry. Exported so a test can
 * hold the two sides together. */
export const ENTRY_KEYS = [
  /* `board` is the Zephyr board target this was built for, e.g.
   * "xiao_ble/nrf52840". The client compares it against what the device
   * reports over os_mgmt before sending an update: MCUboot validates a
   * signature and not an architecture, and every board here signs with the
   * same key, so an image for the wrong part verifies, swaps in and then does
   * not boot. With one entry per board the client can now *select* the right
   * image instead of only refusing the wrong one. */
  "board",
  /* Which USB flasher applies, and the subdirectory the files are in. */
  "usb", "dir",
  "tag", "published",
  /* The single-file USB artifact (merged.hex). */
  "file", "bytes", "sha256", "version",
  /* The signed application, for updating over Bluetooth. Every board has one. */
  "dfu", "dfuBytes", "dfuSha256", "dfuVersion",
  /* The drag-and-drop artifact, where the bootloader takes one. */
  "uf2", "uf2Bytes", "uf2Sha256",
];

/* Top-level keys. Deliberately tiny: everything that varies per board belongs
 * in the entry, so there is no second place for a board fact to disagree. */
export const INDEX_KEYS = ["format", "published", "boards"];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const nowZ = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

/*
 * Pull the firmware version out of a merged hex.
 *
 * Worth doing at staging time rather than in the browser: the client would
 * otherwise have to download the whole image before it could say what version
 * it is, which is precisely the information you want *before* deciding to
 * spend 30 s uploading it.
 *
 * Slot 0 is found by looking for MCUboot's header magic rather than by
 * hard-coding an address: the boards' slot0 addresses differ, and a wrong
 * constant reads 32 bytes of *bootloader* and reports whatever version that
 * happens to look like.
 */
export function versionOfHex(bytes) {
  const chunks = parseIntelHex(new TextDecoder().decode(bytes));
  for (const c of chunks.slice().sort((a, b) => a.address - b.address)) {
    /* The application chunk starts exactly at slot0, with its header first. */
    if (c.bytes.length < 32) continue;
    const v = new DataView(c.bytes.buffer, c.bytes.byteOffset, 4);
    if (v.getUint32(0, true) !== IMAGE_MAGIC) continue;
    return versionString(parseImageHeader(c.bytes.subarray(0, 32)));
  }
  return null;
}

/*
 * Build one board's entry.
 *
 * `hex`, `uf2` and `dfu` are each optional: a local build may lack one, and
 * a release predating MCUboot has no OTA zip at all.
 */
export function buildEntry({ board, tag, hex = null, uf2 = null, dfu = null }) {
  const e = {
    board,
    usb: usbMethod(board),
    dir: boardDir(board),
    tag,
    published: nowZ(),
  };
  if (hex) {
    e.file = hex.name;
    e.bytes = hex.bytes.length;
    e.sha256 = sha256(hex.bytes);
    if (hex.version) e.version = hex.version;
  }
  if (dfu) {
    e.dfu = dfu.name;
    e.dfuBytes = dfu.bytes.length;
    e.dfuSha256 = sha256(dfu.bytes);
    if (dfu.version) e.dfuVersion = dfu.version;
  }
  if (uf2) {
    e.uf2 = uf2.name;
    e.uf2Bytes = uf2.bytes.length;
    e.uf2Sha256 = sha256(uf2.bytes);
  }
  return e;
}

/*
 * Read an existing index, tolerating the flat single-board manifest this tool
 * used to write. A v1 file names its artifacts at the top level with no board
 * subdirectory, so it cannot be merged with a v2 entry — it is dropped, with
 * a note, rather than half-converted into an entry whose `dir` is a lie.
 */
export function readIndex(path) {
  if (!existsSync(path)) return { format: FORMAT, published: nowZ(), boards: [] };
  let m;
  try {
    m = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.error(`note: ${path} is not readable JSON — starting a fresh manifest`);
    return { format: FORMAT, published: nowZ(), boards: [] };
  }
  if (!Array.isArray(m.boards)) {
    console.error("note: replacing a pre-multi-board manifest.json " +
                  "(its artifacts were staged flat, with no board subdirectory)");
    return { format: FORMAT, published: nowZ(), boards: [] };
  }
  return { format: FORMAT, published: m.published ?? nowZ(), boards: m.boards };
}

/** Replace this board's entry, keeping every other board's. Sorted so the file
 *  does not churn on rewrite. */
export function mergeIndex(index, entry) {
  const boards = index.boards.filter(b => b.board !== entry.board).concat([entry]);
  boards.sort((a, b) => String(a.board).localeCompare(String(b.board)));
  return { format: FORMAT, published: nowZ(), boards };
}

function readIfPresent(path) {
  return path && existsSync(path) ? readFileSync(path) : null;
}

function main(argv) {
  let board = null, out = join(WEB, "firmware"), tag = "local";
  let hexPath = null, uf2Path = null, dfuPath = null, buildDir = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out = resolve(argv[++i]);
    else if (a === "--board") board = argv[++i];
    else if (a === "--tag") tag = argv[++i];
    else if (a === "--hex") hexPath = resolve(argv[++i]);
    else if (a === "--uf2") uf2Path = resolve(argv[++i]);
    else if (a === "--dfu") dfuPath = resolve(argv[++i]);
    else if (a === "--build-dir") buildDir = resolve(argv[++i]);
    else if (!hexPath) hexPath = resolve(a);   /* positional hex, as before */
    else { console.error(`error: unexpected argument ${a}`); process.exit(1); }
  }

  if (!board) {
    console.error("error: --board is required (e.g. --board xiao_ble/nrf52840).");
    console.error("It is what stops the client offering an image to a device it would brick.");
    process.exit(1);
  }
  if (!usbMethod(board)) {
    console.error(`error: no USB flashing method known for board '${boardName(board)}'.`);
    console.error(`Add it to USB_METHODS in ${basename(fileURLToPath(import.meta.url))}.`);
    process.exit(1);
  }

  /* Conventional artifact names inside the build directory, so the caller only
   * has to say which board it built. */
  if (buildDir) {
    hexPath ??= join(buildDir, "merged.hex");
    uf2Path ??= join(buildDir, "merged.uf2");
    dfuPath ??= join(buildDir, "dfu_application.zip");
  }

  const dir = join(out, boardDir(board));
  mkdirSync(dir, { recursive: true });

  /* --- the merged image, for the serial-DFU flasher -------------------- */
  let hex = null;
  const hexBytes = readIfPresent(hexPath);
  if (hexBytes) {
    /* Always land as merged.hex regardless of the source name: the release
     * asset is gdfu_updater-<tag>-<board>-merged.hex, and the client
     * should not have to guess a filename. The manifest names it either way. */
    hex = { name: "merged.hex", bytes: hexBytes };
    try {
      hex.version = versionOfHex(hexBytes);
    } catch (e) {
      console.error(`note: could not read the image version from ${basename(hexPath)}: ${e.message}`);
    }
    writeFileSync(join(dir, hex.name), hexBytes);
  } else {
    console.error(`note: ${hexPath} missing — "Flash newest" over USB will be unavailable`);
  }

  /* --- the OTA image, for the Bluetooth route -------------------------- */
  let dfu = null;
  const dfuBytes = readIfPresent(dfuPath);
  if (dfuBytes) {
    dfu = { name: "dfu_application.zip", bytes: dfuBytes };
    try {
      dfu.version = versionString(readUpdateImage(new Uint8Array(dfuBytes), dfu.name).header);
    } catch (e) {
      /* Not fatal — the file still uploads and the device validates it. The
       * client just cannot say what version it is beforehand. */
      console.error(`note: could not read the OTA image version: ${e.message}`);
    }
    writeFileSync(join(dir, dfu.name), dfuBytes);
  } else {
    console.error(`note: ${dfuPath} missing — "Update over Bluetooth" will be unavailable`);
  }

  /* --- the UF2, where the bootloader takes one ------------------------- */
  let uf2 = null;
  const uf2Bytes = readIfPresent(uf2Path);
  if (uf2Bytes) {
    uf2 = { name: "merged.uf2", bytes: uf2Bytes };
    writeFileSync(join(dir, uf2.name), uf2Bytes);
  }

  const entry = buildEntry({ board, tag, hex, uf2, dfu });
  const index = mergeIndex(readIndex(join(out, "manifest.json")), entry);
  writeFileSync(join(out, "manifest.json"), JSON.stringify(index, null, 2) + "\n");

  console.error(`staged ${board} -> ${dir}`);
  console.error(`  usb    ${entry.usb}`);
  console.error(`  tag    ${entry.tag}`);
  if (hex) console.error(`  hex    ${entry.file} (${entry.bytes} bytes, v${entry.version ?? "?"})`);
  if (dfu) console.error(`  dfu    ${entry.dfu} (${entry.dfuBytes} bytes, v${entry.dfuVersion ?? "?"})`);
  if (uf2) console.error(`  uf2    ${entry.uf2} (${entry.uf2Bytes} bytes)`);
  console.error(`  manifest now lists: ${index.boards.map(b => b.board).join(", ")}`);
}

/* Importable for tests; runs only when invoked directly. */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
