#!/usr/bin/env bash
# Build wrapper for the GDFU updater.
#
# Assumes the west workspace is initialized (see README §Development).
# Repo root == west workspace root; the app lives in ./updater/.
#
#   ./build.sh [<board>] [<command>] [west args...]
#
#   ./build.sh                 build the default board (wiol1)
#   ./build.sh rak4631         build one board
#   ./build.sh all             every board, continuing past failures
#   ./build.sh boards          list board names
#   ./build.sh rak4631 -p      pristine rebuild
#   ./build.sh wiol1 flash     how to flash it (UF2)
#   ./build.sh merge           rebuild merged.hex/.uf2 (+ restage web/firmware/)
#   ./build.sh bump            bump VERSION_TWEAK + rebuild (for OTA testing)
#   ./build.sh menuconfig
#   ./build.sh rak4631 clean
#
# A fully-qualified target works too (`./build.sh rak4631/nrf52840`).

set -euo pipefail

BOARD_ENV="${BOARD:-}"
APP="updater"

# Short name -> Zephyr target. stage-firmware.test.mjs holds this table
# against build.yml's matrix: a board you can build here and that no release
# contains is the drift that matters. The first is the default and is built
# first by `all`.
BOARDS="
wiol1:wio_tracker_l1/nrf52840
rak4631:rak4631/nrf52840
nrf52wio:xiao_ble/nrf52840/wio
"

DEFAULT_BOARD="wio_tracker_l1/nrf52840"

board_slugs() { printf '%s\n' "${BOARDS}" | sed -n 's/^\([a-z0-9]*\):.*/\1/p'; }
board_target() { printf '%s\n' "${BOARDS}" | sed -n "s/^$1://p"; }

is_board_token() {
  case "$1" in
    all) return 0 ;;
    */*) return 0 ;;
  esac
  [ -n "$(board_target "$1")" ]
}

resolve_board() {
  case "$1" in
    */*) printf '%s' "$1" ;;
    *)   local t; t="$(board_target "$1")"
         if [ -z "${t}" ]; then
           echo "error: unknown board '$1'" >&2
           echo "known: $(board_slugs | tr '\n' ' ')all" >&2
           exit 1
         fi
         printf '%s' "${t}" ;;
  esac
}

# One build directory per board: west will not reconfigure a directory for a
# different board. Underscores, because .gitignore carries `build_*/`.
set_build_dir() {
  if [ "${BOARD}" = "${DEFAULT_BOARD}" ]; then
    BUILD_DIR="${APP}/build"
  else
    BUILD_DIR="${APP}/build_$(printf '%s' "${BOARD}" | tr '/' '_')"
  fi
  BUILD_DIR="${BUILD_DIR_OVERRIDE:-${BUILD_DIR}}"
}

if [ ! -d ".west" ]; then
  echo "error: no .west/ at repo root — this workspace hasn't been initialized." >&2
  echo "run:   west init -l ${APP} && west update" >&2
  exit 1
fi

# MCUboot + the signed application in one file, with overlap detection, then
# the same as UF2 for the board's bootloader, then restage web/firmware/.
merge_hex() {
  local mcuboot="${BUILD_DIR}/mcuboot/zephyr/zephyr.hex"
  local app="${BUILD_DIR}/updater/zephyr/zephyr.signed.hex"
  [ -f "${mcuboot}" ] && [ -f "${app}" ] || return 0
  python3 "${APP}/tools/merge_hex.py" "${BUILD_DIR}/merged.hex" "${mcuboot}" "${app}"
  merge_uf2
  restage
}

# The family ID is read from the build's .config, never written here.
merge_uf2() {
  local cfg="${BUILD_DIR}/updater/zephyr/.config"
  [ -f "${cfg}" ] && [ -f "${BUILD_DIR}/merged.hex" ] || return 0
  grep -q '^CONFIG_BUILD_OUTPUT_UF2=y' "${cfg}" || return 0

  local family
  family=$(sed -n 's/^CONFIG_BUILD_OUTPUT_UF2_FAMILY_ID="\(.*\)"/\1/p' "${cfg}")
  if [ -z "${family}" ]; then
    echo "warning: board wants UF2 but declares no family ID — skipping merged.uf2" >&2
    return 0
  fi
  python3 zephyr/scripts/build/uf2conv.py "${BUILD_DIR}/merged.hex" \
    -f "${family}" -c -o "${BUILD_DIR}/merged.uf2" >/dev/null
  echo "  ${BUILD_DIR}/merged.uf2: $(wc -c < "${BUILD_DIR}/merged.uf2" | tr -d ' ') bytes, family ${family}"
}

# Every build restages web/firmware/ (once it exists), so the web client's
# "Flash newest" serves what was last built, never a stale artifact.
restage() {
  local dir="web/firmware"
  [ -d "${dir}" ] || return 0
  command -v node >/dev/null 2>&1 || {
    echo "warning: ${dir} exists but node is missing — it is now STALE" >&2
    return 0
  }
  node web/tools/stage-firmware.mjs \
    --board "${BOARD}" --build-dir "${BUILD_DIR}" --out "${dir}"
}

run_one() {
  case "${1:-build}" in
    build)
      shift || true
      # `|| return 1`: under `if ! run_one`, set -e is suspended, and a failed
      # build that reached merge_hex would restage the previous artifacts.
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" "$@" || return 1
      merge_hex
      ;;
    merge)
      merge_hex
      ;;
    bump)
      V="${APP}/VERSION"
      old=$(sed -n 's/^VERSION_TWEAK = \([0-9]*\).*/\1/p' "${V}")
      new=$(( old + 1 ))
      sed -i.bak "s/^VERSION_TWEAK = ${old}/VERSION_TWEAK = ${new}/" "${V}" && rm -f "${V}.bak"
      echo "VERSION_TWEAK ${old} -> ${new}"
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" || return 1
      merge_hex
      ;;
    flash)
      if [ ! -f "${BUILD_DIR}/merged.uf2" ]; then
        echo "error: ${BUILD_DIR}/merged.uf2 not found — build first" >&2
        exit 1
      fi
      echo "These boards flash by UF2:"
      echo "  1. double-tap RESET — a USB drive appears"
      echo "  2. cp ${BUILD_DIR}/merged.uf2 /Volumes/<that drive>/"
      echo "The board reboots into the new firmware on its own."
      echo "Or use the web client's Flash updater (serial DFU)."
      ;;
    menuconfig|guiconfig)
      west build -t "$1" --build-dir "${BUILD_DIR}"
      ;;
    clean)
      rm -rf "${BUILD_DIR}"
      ;;
    *)
      west build -b "${BOARD}" "${APP}" --build-dir "${BUILD_DIR}" "$@" || return 1
      merge_hex
      ;;
  esac
}

if [ "${1:-}" = "boards" ]; then
  printf 'known boards (first is the default):\n\n'
  board_slugs | while read -r slug; do
    [ -z "${slug}" ] && continue
    printf '  %-9s %s\n' "${slug}" "$(board_target "${slug}")"
  done
  printf '\n  all       every board above, in that order\n'
  exit 0
fi

is_command() {
  case "$1" in
    build|merge|bump|flash|menuconfig|guiconfig|clean|boards) return 0 ;;
    -*) return 0 ;;   # west passthrough: -p, -t <target>, ...
  esac
  return 1
}

SELECTED=""
if [ $# -gt 0 ]; then
  if is_board_token "$1"; then
    SELECTED="$1"
    shift
  elif ! is_command "$1"; then
    echo "error: '$1' is neither a board nor a command." >&2
    echo "       boards:   $(board_slugs | tr '\n' ' ')all" >&2
    echo "       commands: build merge bump flash menuconfig clean boards" >&2
    exit 1
  fi
fi

if [ "${SELECTED}" = "all" ]; then
  case "${1:-build}" in
    flash|menuconfig|guiconfig)
      echo "error: '$1' needs one board, not 'all'." >&2
      exit 1
      ;;
  esac

  failed=""
  for slug in $(board_slugs); do
    BOARD="$(resolve_board "${slug}")"
    set_build_dir
    printf '\n=== %s (%s) ===\n' "${slug}" "${BOARD}"
    if ! run_one "$@"; then
      failed="${failed} ${slug}"
    fi
  done
  if [ -n "${failed}" ]; then
    printf '\nFAILED:%s\n' "${failed}" >&2
    exit 1
  fi
  printf '\nall boards ok\n'
  exit 0
fi

BOARD="${SELECTED:+$(resolve_board "${SELECTED}")}"
BOARD="${BOARD:-${BOARD_ENV:-${DEFAULT_BOARD}}}"
set_build_dir
run_one "$@"
