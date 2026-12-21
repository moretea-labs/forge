#!/usr/bin/env bash
# Cloud-first iOS Simulator build with automatic resource-capped local fallback.
# Usage:
#   ios-cloud-build-with-fallback.sh [repo_path] [--install] [--udid <UDID>] [--force-cloud] [--local] [--timeout-sec 900]
set -euo pipefail

REPO_PATH="."
INSTALL=0
TARGET_UDID=""
FORCE_CLOUD=0
FORCE_LOCAL=0
TIMEOUT_SEC=900

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install) INSTALL=1; shift ;;
    --udid) TARGET_UDID="${2:-}"; shift 2 ;;
    --force-cloud) FORCE_CLOUD=1; shift ;;
    --local) FORCE_LOCAL=1; shift ;;
    --timeout-sec) TIMEOUT_SEC="${2:-900}"; shift 2 ;;
    -h|--help)
      sed -n '2,4p' "$0"
      exit 0
      ;;
    *) REPO_PATH="$1"; shift ;;
  esac
done

REPO_PATH="$(cd "$REPO_PATH" && pwd)"
REPO_NAME="$(basename "$REPO_PATH")"
BRANCH="$(git -C "$REPO_PATH" branch --show-current 2>/dev/null || echo "")"
SHA="$(git -C "$REPO_PATH" rev-parse HEAD 2>/dev/null || echo "")"

# Load optional per-repo config from .forge/ios-cloud.json (falls back to CLI flags)
WORKFLOW=""
PROJECT=""
SCHEME=""
CONFIG="Debug"
ARTIFACT=""
PASS_TARGET_REF=1

CLOUD_CONFIG_FILE="$REPO_PATH/.forge/ios-cloud.json"
if [[ -f "$CLOUD_CONFIG_FILE" ]]; then
  eval "$(python3 - "$CLOUD_CONFIG_FILE" <<'PY'
import json, shlex, sys
data = json.load(open(sys.argv[1], encoding='utf-8'))
for env_key, json_key in [
    ('WORKFLOW', 'workflow'),
    ('PROJECT', 'project'),
    ('SCHEME', 'scheme'),
    ('CONFIG', 'configuration'),
    ('ARTIFACT', 'artifact'),
]:
    val = data.get(json_key)
    if isinstance(val, str) and val.strip():
        print(f"{env_key}={shlex.quote(val.strip())}")
if data.get('passTargetRef') is False:
    print("PASS_TARGET_REF=0")
PY
)"
fi

if [[ -z "$WORKFLOW" || -z "$PROJECT" || -z "$SCHEME" || -z "$ARTIFACT" ]]; then
  echo "[ios-build] Missing cloud build profile for $REPO_NAME. Configure $CLOUD_CONFIG_FILE with workflow, project, scheme, and artifact." >&2
  exit 1
fi

CLOUD_DIR="$REPO_PATH/.forge/ios/cloud-artifacts"
LOCAL_DD="$REPO_PATH/.forge/ios/DerivedData/fallback-${SCHEME}"

run_local_fallback() {
  local reason="$1"
  echo "[ios-build] Fallback to LOCAL build (reason: $reason)" >&2

  local ncpu load jobs
  ncpu="$(sysctl -n hw.logicalcpu 2>/dev/null || echo 4)"
  load="$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || echo 0)"
  # Keep local CPU/RAM responsive on <=24GB M4 MacBook Air
  jobs="$(awk -v l="$load" -v c="$ncpu" 'BEGIN {
    ratio = l / (c > 0 ? c : 1);
    if (ratio >= 0.8) print 1;
    else print 2;
  }')"
  echo "[ios-build] Local resource cap: -jobs $jobs (load=$load, cpus=$ncpu, index store OFF, CAS OFF)"
  echo "[ios-build] Reusing single stable DerivedData: $LOCAL_DD"

  mkdir -p "$LOCAL_DD"
  xcodebuild -jobs "$jobs" \
    -project "$REPO_PATH/$PROJECT" \
    -scheme "$SCHEME" \
    -configuration "$CONFIG" \
    -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath "$LOCAL_DD" \
    CODE_SIGNING_ALLOWED=NO \
    COMPILER_INDEX_STORE_ENABLE=NO \
    COMPILATION_CACHE_ENABLE_CACHING=NO \
    'OTHER_SWIFT_FLAGS=$(inherited) -j 1' \
    build

  APP_PATH="$(find "$LOCAL_DD/Build/Products" -maxdepth 2 -name "*.app" -type d | head -n 1 || true)"
  if [[ -n "$APP_PATH" ]]; then
    echo "[ios-build] Local .app ready: $APP_PATH"
    maybe_install "$APP_PATH"
  fi
}

maybe_install() {
  local app_path="$1"
  if [[ "$INSTALL" -ne 1 ]]; then
    return 0
  fi
  local udid="$TARGET_UDID"
  if [[ -z "$udid" ]]; then
    udid="$(xcrun simctl list devices booted 2>/dev/null | grep -Eo '[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}' | head -n 1 || true)"
  fi
  if [[ -z "$udid" ]]; then
    echo "[ios-build] No booted simulator found; skipping install. Pass --udid <UDID> to install."
    return 0
  fi
  echo "[ios-build] Installing $app_path onto simulator $udid ..."
  xcrun simctl install "$udid" "$app_path"
}

is_quota_or_cloud_error() {
  grep -qiE 'billing|spending limit|minutes|quota|rate limit|402|403|startup_failure|runner.*unavailable|payment|exhausted'
}

if [[ "$FORCE_LOCAL" -eq 1 ]]; then
  run_local_fallback "explicit --local"
  exit 0
fi

# Check gh CLI & auth
if ! command -v gh >/dev/null 2>&1; then
  run_local_fallback "gh CLI not installed"
  exit 0
fi
if ! gh auth status >/dev/null 2>&1; then
  run_local_fallback "gh CLI not authenticated"
  exit 0
fi

# Ensure we don't build stale code remotely unless --force-cloud is set
DIRTY_COUNT="$(git -C "$REPO_PATH" status --porcelain --untracked-files=no 2>/dev/null | wc -l | tr -d ' ')"
AHEAD_COUNT="$(git -C "$REPO_PATH" rev-list --count @{u}..HEAD 2>/dev/null || echo 1)"
if [[ "$FORCE_CLOUD" -ne 1 ]]; then
  if [[ "$DIRTY_COUNT" -gt 0 ]]; then
    run_local_fallback "tracked local changes not committed ($DIRTY_COUNT files); use --force-cloud to build remote HEAD"
    exit 0
  fi
  if [[ "$AHEAD_COUNT" -gt 0 ]]; then
    run_local_fallback "local branch has $AHEAD_COUNT unpushed commit(s); git push first or use --force-cloud"
    exit 0
  fi
fi

# Dispatch GitHub Actions cloud build
echo "[ios-build] Dispatching cloud workflow $WORKFLOW on $REPO_NAME (branch=${BRANCH:-HEAD}, sha=${SHA:0:8})..."
DISPATCH_ERR=""
if [[ "$PASS_TARGET_REF" -eq 1 && -n "$BRANCH" ]]; then
  DISPATCH_ERR="$( (cd "$REPO_PATH" && gh workflow run "$WORKFLOW" --ref "$BRANCH" -f "target_ref=$BRANCH") 2>&1 )" || {
    echo "$DISPATCH_ERR" >&2
    if echo "$DISPATCH_ERR" | is_quota_or_cloud_error; then
      run_local_fallback "GitHub Actions quota/billing/permission exhausted"
    else
      run_local_fallback "GitHub Actions dispatch failed"
    fi
    exit 0
  }
else
  DISPATCH_ERR="$( (cd "$REPO_PATH" && gh workflow run "$WORKFLOW" --ref "${BRANCH:-main}") 2>&1 )" || {
    echo "$DISPATCH_ERR" >&2
    if echo "$DISPATCH_ERR" | is_quota_or_cloud_error; then
      run_local_fallback "GitHub Actions quota/billing/permission exhausted"
    else
      run_local_fallback "GitHub Actions dispatch failed"
    fi
    exit 0
  }
fi

sleep 5
RUN_ID="$( (cd "$REPO_PATH" && gh run list --workflow "$WORKFLOW" --limit 1 --json databaseId --jq '.[0].databaseId') 2>/dev/null || echo "")"
if [[ -z "$RUN_ID" ]]; then
  run_local_fallback "could not locate dispatched GitHub Actions run"
  exit 0
fi

echo "[ios-build] Waiting for cloud run #$RUN_ID (timeout=${TIMEOUT_SEC}s)..."
START_TS="$(date +%s)"
while true; do
  STATUS_JSON="$( (cd "$REPO_PATH" && gh run view "$RUN_ID" --json status,conclusion) 2>/dev/null || echo '{}')"
  RUN_STATUS="$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))")"
  RUN_CONCLUSION="$(echo "$STATUS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('conclusion',''))")"

  if [[ "$RUN_STATUS" == "completed" ]]; then
    if [[ "$RUN_CONCLUSION" == "success" ]]; then
      echo "[ios-build] Cloud run #$RUN_ID succeeded."
      break
    fi
    FAIL_LOG="$( (cd "$REPO_PATH" && gh run view "$RUN_ID" --log-failed) 2>&1 | tail -n 30 || true)"
    if echo "$FAIL_LOG" | is_quota_or_cloud_error || [[ "$RUN_CONCLUSION" == "startup_failure" || "$RUN_CONCLUSION" == "cancelled" ]]; then
      run_local_fallback "cloud run #$RUN_ID ended with $RUN_CONCLUSION (resource/quota/runner issue)"
      exit 0
    fi
    echo "[ios-build] Cloud compile FAILED (not a quota issue); see run #$RUN_ID:" >&2
    echo "$FAIL_LOG" >&2
    exit 1
  fi

  NOW_TS="$(date +%s)"
  if (( NOW_TS - START_TS >= TIMEOUT_SEC )); then
    run_local_fallback "cloud run #$RUN_ID timed out after ${TIMEOUT_SEC}s"
    exit 0
  fi
  sleep 10
done

# Replace old cloud artifact atomically to avoid disk bloat
rm -rf "$CLOUD_DIR"
mkdir -p "$CLOUD_DIR"
echo "[ios-build] Downloading artifact $ARTIFACT from run #$RUN_ID ..."
if ! (cd "$REPO_PATH" && gh run download "$RUN_ID" -n "$ARTIFACT" -D "$CLOUD_DIR"); then
  run_local_fallback "failed to download artifact $ARTIFACT"
  exit 0
fi

ZIP_FILE="$(find "$CLOUD_DIR" -maxdepth 2 -name "*.zip" | head -n 1 || true)"
if [[ -z "$ZIP_FILE" ]]; then
  run_local_fallback "downloaded artifact missing .zip bundle"
  exit 0
fi

ditto -x -k "$ZIP_FILE" "$CLOUD_DIR/extracted"
rm -f "$ZIP_FILE"
APP_PATH="$(find "$CLOUD_DIR/extracted" -maxdepth 2 -name "*.app" -type d | head -n 1 || true)"
if [[ -z "$APP_PATH" ]]; then
  run_local_fallback "extracted artifact missing .app"
  exit 0
fi

echo "[ios-build] Cloud .app ready: $APP_PATH (0 local xcodebuild CPU/RAM used)"
maybe_install "$APP_PATH"
