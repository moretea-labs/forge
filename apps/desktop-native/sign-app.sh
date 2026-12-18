#!/usr/bin/env bash
set -euo pipefail

MODE="preview"
APP_PATH=""
ENTITLEMENTS_PATH=""
NOTARIZE_PROFILE="${FORGE_NOTARIZE_PROFILE:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      APP_PATH="${2:-}"
      shift 2
      ;;
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --entitlements)
      ENTITLEMENTS_PATH="${2:-}"
      shift 2
      ;;
    --notarize-profile)
      NOTARIZE_PROFILE="${2:-}"
      shift 2
      ;;
    *)
      echo "Usage: $0 --app <path-to-.app> [--mode preview|release] [--entitlements <path>] [--notarize-profile <keychain-profile>]" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$APP_PATH" || ! -d "$APP_PATH" ]]; then
  echo "Forge signing error: --app must point to an existing .app bundle (got: ${APP_PATH:-empty})" >&2
  exit 2
fi

if [[ "$MODE" != "preview" && "$MODE" != "release" ]]; then
  echo "Forge signing error: --mode must be 'preview' or 'release' (got: $MODE)" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ -z "$ENTITLEMENTS_PATH" && -f "$SCRIPT_DIR/Forge.entitlements" ]]; then
  ENTITLEMENTS_PATH="$SCRIPT_DIR/Forge.entitlements"
fi

resolve_signing_identity() {
  if [[ -n "${FORGE_CODESIGN_IDENTITY:-}" ]]; then
    printf '%s\n' "$FORGE_CODESIGN_IDENTITY"
    return 0
  fi

  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"

  local dev_id
  dev_id="$(printf '%s\n' "$identities" | sed -n 's/^[[:space:]]*[0-9][0-9]*) [0-9A-F]* "\(Developer ID Application:[^"]*\)".*/\1/p' | head -1)"
  if [[ -n "$dev_id" ]]; then
    printf '%s\n' "$dev_id"
    return 0
  fi

  if [[ "$MODE" == "preview" ]]; then
    local apple_dev
    apple_dev="$(printf '%s\n' "$identities" | sed -n 's/^[[:space:]]*[0-9][0-9]*) [0-9A-F]* "\(Apple Development:[^"]*\)".*/\1/p' | head -1)"
    if [[ -n "$apple_dev" ]]; then
      printf '%s\n' "$apple_dev"
      return 0
    fi
  fi

  return 1
}

SIGN_IDENTITY=""
if SIGN_IDENTITY="$(resolve_signing_identity)"; then
  :
else
  SIGN_IDENTITY=""
fi

if [[ "$MODE" == "release" && -z "$SIGN_IDENTITY" ]]; then
  echo "Forge release signing failed: no 'Developer ID Application' certificate found in keychain (or set FORGE_CODESIGN_IDENTITY)." >&2
  exit 1
fi

sign_binary() {
  local target="$1"
  local args=(--force --sign "$SIGN_IDENTITY" --options runtime)
  if [[ "$MODE" == "release" ]]; then
    args+=(--timestamp)
  else
    args+=(--timestamp=none)
  fi
  if [[ -n "$ENTITLEMENTS_PATH" && -f "$ENTITLEMENTS_PATH" ]]; then
    args+=(--entitlements "$ENTITLEMENTS_PATH")
  fi
  codesign "${args[@]}" "$target"
}

if [[ -n "$SIGN_IDENTITY" ]]; then
  # Sign nested helpers/executables inside-out before signing the outer .app bundle.
  if [[ -d "$APP_PATH/Contents/Helpers" ]]; then
    while IFS= read -r -d '' helper; do
      sign_binary "$helper"
    done < <(find "$APP_PATH/Contents/Helpers" -maxdepth 2 \( -name '*.app' -o -type f -perm -111 \) -print0)
  fi

  if [[ -d "$APP_PATH/Contents/MacOS" ]]; then
    while IFS= read -r -d '' bin; do
      sign_binary "$bin"
    done < <(find "$APP_PATH/Contents/MacOS" -maxdepth 1 -type f -perm -111 -print0)
  fi

  sign_binary "$APP_PATH"
  echo "Forge signed ($MODE, hardened runtime) with stable identity: $SIGN_IDENTITY"
else
  if [[ "${FORGE_REQUIRE_STABLE_SIGNING:-0}" == "1" ]]; then
    echo "Forge signing failed: FORGE_REQUIRE_STABLE_SIGNING=1 but no Developer ID Application or Apple Development identity was found." >&2
    exit 1
  fi
  codesign --force --deep --sign - "$APP_PATH"
  echo "Forge preview warning: fell back to ad-hoc signing (no Developer ID Application / Apple Development cert found). macOS TCC and Keychain permissions will reset on rebuild." >&2
fi

codesign --verify --deep --strict "$APP_PATH"
codesign -dvv "$APP_PATH" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Flags)=' || true

if [[ "$MODE" == "release" && -n "$NOTARIZE_PROFILE" ]]; then
  ZIP_TMP="$(mktemp "${TMPDIR:-/tmp}/Forge-notarize.XXXXXX.zip")"
  trap 'rm -f "$ZIP_TMP"' EXIT
  ditto -c -k --keepParent "$APP_PATH" "$ZIP_TMP"
  xcrun notarytool submit "$ZIP_TMP" --keychain-profile "$NOTARIZE_PROFILE" --wait
  xcrun stapler staple "$APP_PATH"
  spctl --assess --type execute --verbose=2 "$APP_PATH"
  echo "Forge release notarized and stapled with profile: $NOTARIZE_PROFILE"
fi
