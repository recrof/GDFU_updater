/*
 * What each board needs, physically and in the browser, to be flashed by USB.
 *
 * `manifest.json` gives every board a `usb` method string, written by
 * web/tools/stage-firmware.mjs. This is the client's half of that agreement:
 * which browser API the method needs, what the user does to the hardware
 * first, and which artifact it writes. stage-firmware.test.mjs holds this
 * table and `USB_METHODS` in the stager to the same set of names.
 *
 * Every board here is an nRF52840 with an Adafruit/OTAFIX bootloader, so
 * there is one method. The application and the bootloader are different USB
 * devices, so the port does not survive the reset into the bootloader and a
 * fresh one has to be chosen.
 */

/** Artifact kinds an entry can offer. */
export const ARTIFACT = { HEX: "file" };

export const FLASHERS = {
  "nordic-serial-dfu": {
    label: "Nordic serial DFU",
    api: "webserial",
    artifact: ARTIFACT.HEX,
    /* "a USB drive", not its name: the drive name and LED colour differ
     * per board, and the board's name is already on screen. */
    prepare: [
      "Double-tap the RESET button. The bootloader's LED starts pulsing " +
      "slowly and a USB drive appears — that is it waiting.",
      "Pick the board's serial port when the browser asks.",
    ],
    reboot: {
      label: "Reboot into bootloader",
      /* Honest about the precondition. The touch is implemented by the
       * *application*, in updater/src/usb_dfu_touch.c, so it only works on a
       * board already running this firmware. */
      note: "Opens the port at 1200 baud, which asks firmware built from this " +
            "repo to restart into the bootloader. A board running anything else " +
            "will ignore it — double-tap RESET instead.",
      needs: "the port the board is running on now, not the bootloader's",
    },
    summary: "Writes through the Adafruit bootloader the board ships with. " +
             "Same bootloader as the drag-and-drop UF2 route, without the drag.",
    recovery: "If anything goes wrong the bootloader is untouched: double-tap " +
              "RESET again and either retry, or drop the .uf2 onto the drive.",
  },

};

/** Every method string this client can actually speak. */
export const SUPPORTED_METHODS = Object.keys(FLASHERS);

export const flasherFor = (method) => FLASHERS[method] ?? null;

/**
 * Can this browser drive the given method at all?
 *
 * Chrome and Edge on desktop, in practice.
 */
export function apiAvailable(api) {
  if (typeof navigator === "undefined") return false;
  if (api === "webusb") return !!navigator.usb;
  if (api === "webserial") return !!navigator.serial;
  return false;
}

/** True when an entry names an artifact its method knows how to write. */
export function entryIsFlashable(entry) {
  const f = flasherFor(entry?.usb);
  if (!f) return false;
  return !!entry.file;
}
