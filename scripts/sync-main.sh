#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR/.." rev-parse --show-toplevel 2>/dev/null)" || {
  echo "sync-main: not inside a Git repository" >&2
  exit 2
}
cd "$REPO_ROOT"

REMOTE=origin
BRANCH=main
COMMIT=0
LOCAL_ONLY=0
DRY_RUN=0
RETRY_FAILED_CHECK=0
MESSAGE=""
CHECK_COMMAND_EXPLICIT=0
CHECK_COMMAND="${FORGE_SYNC_CHECK_COMMAND:-bun run check:main}"
PATHS=()
STATUS_FILE=""

usage() {
  cat <<'USAGE'
Usage:
  scripts/sync-main.sh
  scripts/sync-main.sh --commit --message "fix: ..." --path <owned-path> [--path <owned-path> ...]
  scripts/sync-main.sh --commit --local-only --message "fix: ..." --path <owned-path> [...]
  scripts/sync-main.sh --dry-run
  scripts/sync-main.sh --retry-failed-check

Default mode fetches origin/main, fast-forwards when possible, and merges
divergent local/remote main histories in place only when branch protection
permits merge commits and Git can preserve existing dirty paths. It refuses
divergent merges when linear history is required or policy cannot be verified.

Commit mode runs the configured check (default: bun run check:main), stages
only the explicitly named --path values, commits them, then synchronizes main.
With --local-only, commit mode runs a fast local check (default:
bun run check:type && bun run check:source-quality), commits only the selected
paths locally, and skips remote fetch, GitHub Actions Main gate, and push so
delivery publication can proceed independently.
Known failed candidates require a source change or --retry-failed-check.
Unrelated staged changes are never included. No branches, worktrees, PRs,
rebases, resets, stashes, or force pushes are created or used.
USAGE
}

write_sync_status() {
  local state="$1" detail="${2:-}"
  [[ -n "$STATUS_FILE" ]] || return 0
  local head_sha remote_sha ahead_count
  head_sha="$(git rev-parse HEAD 2>/dev/null || true)"
  remote_sha="$(git rev-parse "$REMOTE/$BRANCH" 2>/dev/null || true)"
  ahead_count="$(git rev-list --count "$REMOTE/$BRANCH..$BRANCH" 2>/dev/null || printf '0')"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const [file, state, head, remote, ahead, detail] = process.argv.slice(1);
      const payload = {
        schemaVersion: 1,
        state,
        head: head || null,
        remoteSha: remote || null,
        aheadCount: Number(ahead) || 0,
        detail: detail || null,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(file + ".tmp", JSON.stringify(payload, null, 2) + "\n");
      fs.renameSync(file + ".tmp", file);
    ' "$STATUS_FILE" "$state" "$head_sha" "$remote_sha" "$ahead_count" "$detail" 2>/dev/null || true
  fi
}

fail() {
  write_sync_status "failed" "$*"
  echo "sync-main: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
  --commit)
    COMMIT=1
    shift
    ;;
  --local-only | --commit-only)
    LOCAL_ONLY=1
    shift
    ;;
  --message)
    [[ -n "${2:-}" ]] || {
      echo "sync-main: --message requires a value" >&2
      exit 2
    }
    MESSAGE="$2"
    shift 2
    ;;
  --check-command)
    [[ -n "${2:-}" ]] || {
      echo "sync-main: --check-command requires a value" >&2
      exit 2
    }
    CHECK_COMMAND="$2"
    CHECK_COMMAND_EXPLICIT=1
    shift 2
    ;;
  --path)
    [[ -n "${2:-}" ]] || {
      echo "sync-main: --path requires a value" >&2
      exit 2
    }
    PATHS+=("$2")
    shift 2
    ;;
  --retry-failed-check)
    RETRY_FAILED_CHECK=1
    shift
    ;;
  --dry-run)
    DRY_RUN=1
    shift
    ;;
  --help | -h)
    usage
    exit 0
    ;;
  *)
    echo "sync-main: unknown argument: $1" >&2
    usage
    exit 2
    ;;
  esac
done

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "not inside a Git repository"
[[ "$(git branch --show-current)" == "$BRANCH" ]] || fail "must run from the canonical main checkout; current branch is $(git branch --show-current)"
CURRENT_WORKTREE="$(git rev-parse --show-toplevel)"
MAIN_WORKTREE_COUNT=0
MAIN_WORKTREE_PATH=""
while IFS= read -r path; do
  MAIN_WORKTREE_COUNT=$((MAIN_WORKTREE_COUNT + 1))
  MAIN_WORKTREE_PATH="$path"
done < <(git worktree list --porcelain | awk '$1 == "worktree" { path = $2 } $1 == "branch" && $2 == "refs/heads/main" { print path }')
[[ "$MAIN_WORKTREE_COUNT" -eq 1 ]] || fail "expected exactly one worktree on main; found $MAIN_WORKTREE_COUNT"
[[ "$MAIN_WORKTREE_PATH" == "$CURRENT_WORKTREE" ]] || fail "run from the canonical main checkout at $MAIN_WORKTREE_PATH"
git remote get-url "$REMOTE" >/dev/null 2>&1 || fail "remote '$REMOTE' is not configured"

# A launchd interval and a manual invocation must never mutate the same Git
# refs concurrently. The lock lives in this checkout's Git metadata, not the
# working tree, and is always released on normal exit/signals.
LOCK_DIR="$(git rev-parse --git-path forge-sync-main.lock)"
LEGACY_STATUS_PENDING_PATH="$(git rev-parse --git-path forge-main-gate-status-pending)"
STATUS_FILE="$(git rev-parse --git-path forge-sync-main-status.json)"
LOCAL_FAILED_CHECK_FILE="$(git rev-parse --git-path forge-sync-main-failed-check-sha)"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [[ "$LOCK_PID" =~ ^[0-9]+$ ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    fail "another sync-main process is active (pid=$LOCK_PID); the next interval will retry"
  fi
  [[ -n "$LOCK_PID" ]] || fail "sync-main lock is being initialized; the next interval will retry"
  rm -f "$LOCK_DIR/pid"
  rmdir "$LOCK_DIR" 2>/dev/null || fail "stale sync-main lock changed during recovery; retry next interval"
  mkdir "$LOCK_DIR" 2>/dev/null || fail "another sync-main process acquired the lock; retry next interval"
fi
printf '%s\n' "$$" >"$LOCK_DIR/pid"
VALIDATION_PATH_SCOPE_FILE=""
cleanup_sync_main() {
  [[ -z "$VALIDATION_PATH_SCOPE_FILE" ]] || rm -f "$VALIDATION_PATH_SCOPE_FILE"
  rm -f "$LOCK_DIR/pid"
  rmdir "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup_sync_main EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$LOCAL_ONLY" -eq 1 && "$COMMIT" -eq 0 ]]; then
  fail "--local-only requires --commit"
fi
if [[ "$LOCAL_ONLY" -eq 1 && "$CHECK_COMMAND_EXPLICIT" -eq 0 && -z "${FORGE_SYNC_CHECK_COMMAND:-}" ]]; then
  CHECK_COMMAND="bun run check:type && bun run check:source-quality"
fi
if [[ "$COMMIT" -eq 1 ]]; then
  [[ -n "$MESSAGE" ]] || fail "--commit requires --message"
  [[ "${#PATHS[@]}" -gt 0 ]] || fail "--commit requires one or more explicit --path values"
  for path in "${PATHS[@]}"; do
    [[ "$path" != /* && "$path" != .. && "$path" != ../* && "$path" != */../* ]] || fail "path must stay inside the repository: $path"
    [[ -e "$path" ]] || git ls-files --error-unmatch -- "$path" >/dev/null 2>&1 || fail "path does not exist: $path"
  done
  git diff --cached --quiet --ita-visible-in-index -- "${PATHS[@]}" ||
    fail "selected paths already contain staged/index changes; reconcile only the overlapping paths before commit"
elif [[ "${#PATHS[@]}" -gt 0 || -n "$MESSAGE" ]]; then
  fail "--path and --message require --commit"
fi

github_repository() {
  local repository remote_url
  repository="$(printenv FORGE_GITHUB_REPOSITORY || true)"
  if [[ -z "$repository" ]]; then
    # GITHUB_REPOSITORY describes the outer Actions job, not necessarily this
    # checkout's remote (sync-main tests run against temporary bare remotes).
    # Only a GitHub remote may opt into GitHub status publication.
    remote_url="$(git remote get-url "$REMOTE")"
    case "$remote_url" in
    https://github.com/* | git@github.com:* | ssh://git@github.com/*)
      repository="$(printf '%s' "$remote_url" | sed -E 's#^https://github.com/|^git@github.com:|^ssh://git@github.com/##; s#\.git$##')"
      ;;
    *)
      printf ''
      return 0
      ;;
    esac
  fi
  [[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] ||
    fail "invalid GitHub repository identity for required Main gate status: $repository"
  printf '%s' "$repository"
}

github_main_gate_check_name() {
  printf 'Main gate'
}

github_main_gate_app_id() {
  printf '15368'
}

github_workflow_file() {
  printf 'ci.yml'
}

github_cli() {
  local gh_bin
  gh_bin="$(printenv FORGE_GH_BIN || command -v gh || true)"
  if [[ -z "$gh_bin" && -x /opt/homebrew/bin/gh ]]; then gh_bin=/opt/homebrew/bin/gh; fi
  printf '%s' "$gh_bin"
}

github_api_read() {
  local gh_bin="$1" attempt output status
  shift
  for attempt in 1 2 3; do
    if output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git 10 "$gh_bin" api "$@" 2>&1)"; then
      printf '%s' "$output"
      return 0
    else
      status=$?
    fi

    if ((attempt == 3)); then
      printf '%s' "$output" >&2
      return "$status"
    fi
    if ((status != 124 && status != 142 && status != 143)) &&
      ! grep -Eqi 'EOF|unexpected EOF|connection reset|connection refused|network is unreachable|TLS handshake timeout|i/o timeout|timed out|HTTP 5[0-9][0-9]|HTTP 429|rate limit|alarm clock|signal 14' <<<"$output"; then
      printf '%s' "$output" >&2
      return "$status"
    fi
    sleep "$attempt"
  done
  return 1
}

main_requires_linear_history() {
  local repository gh_bin protection required
  repository="$(github_repository)"
  [[ -n "$repository" ]] || return 1
  gh_bin="$(github_cli)"
  [[ -n "$gh_bin" && -x "$gh_bin" ]] ||
    fail "cannot verify $repository/$BRANCH linear-history policy; refusing divergent main reconciliation"

  if ! protection="$(github_api_read "$gh_bin" "repos/$repository/branches/$BRANCH/protection" 2>&1)"; then
    fail "could not verify $repository/$BRANCH branch protection before divergent reconciliation: $protection"
  fi
  if ! required="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const v=JSON.parse(s).required_linear_history?.enabled;if(typeof v!=="boolean")process.exit(2);process.stdout.write(v?"true":"false")}catch{process.exit(1)}})' <<<"$protection")"; then
    fail "branch protection did not expose a valid required_linear_history flag; refusing divergent main reconciliation"
  fi
  [[ "$required" == true ]]
}

confirm_main_gate_check() {
  local sha="$1" run_json="$2" repository="$3" gh_bin="$4" check_name="$5" app_id="$6"
  local run_conclusion check_suite_id check_runs_response

  run_conclusion="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).conclusion||""))}catch{process.exit(1)}})' <<<"$run_json")"
  [[ "$run_conclusion" == success ]] ||
    fail "GitHub Actions Main gate did not succeed for $sha (conclusion=$run_conclusion)"
  check_suite_id="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).check_suite_id||""))}catch{process.exit(1)}})' <<<"$run_json")"
  [[ "$check_suite_id" =~ ^[0-9]+$ ]] || fail "GitHub Actions run for $sha did not expose a valid check_suite_id"
  if ! check_runs_response="$(github_api_read "$gh_bin" "repos/$repository/check-suites/$check_suite_id/check-runs?per_page=100" 2>&1)"; then
    fail "could not read GitHub Actions check suite $check_suite_id for $sha: $check_runs_response"
  fi
  if ! node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const x=JSON.parse(s);const c=(x.check_runs||[]).find(v=>v.name===process.argv[1]&&Number(v.app&&v.app.id)===Number(process.argv[2]));process.exit(c&&c.status==="completed"&&c.conclusion==="success"?0:1)}catch{process.exit(1)}})' \
    "$check_name" "$app_id" <<<"$check_runs_response"; then
    fail "workflow run succeeded but the required check '$check_name' from GitHub Actions app $app_id was not completed successfully for $sha"
  fi
  MAIN_GATE_VALIDATED_SHA="$sha"
}

run_required_main_gate_workflow() {
  local sha="$1" mode="${2:-dispatch_if_needed}" repository check_name app_id workflow_file gh_bin timeout_seconds poll_seconds
  local validation_tag existing_runs previous_run_number dispatch_output runs_response run_json existing_run_json
  local existing_run_status existing_run_conclusion existing_run_number attach_existing_run run_status run_conclusion check_suite_id now deadline

  repository="$(github_repository)"
  if [[ -z "$repository" ]]; then
    if [[ "$mode" == attach_only ]]; then
      return 1
    fi
    MAIN_GATE_VALIDATED_SHA="$sha"
    return 0
  fi

  check_name="$(github_main_gate_check_name)"
  app_id="$(github_main_gate_app_id)"
  workflow_file="$(github_workflow_file)"
  gh_bin="$(github_cli)"
  [[ -n "$gh_bin" && -x "$gh_bin" ]] || fail "GitHub CLI is unavailable; refusing to push without the real '$check_name' Actions check"

  timeout_seconds="$(printenv FORGE_MAIN_GATE_TIMEOUT_SECONDS || true)"
  [[ -n "$timeout_seconds" ]] || timeout_seconds=1800
  poll_seconds="$(printenv FORGE_MAIN_GATE_POLL_SECONDS || true)"
  [[ -n "$poll_seconds" ]] || poll_seconds=5
  if [[ ! "$timeout_seconds" =~ ^[0-9]+$ ]] || ((timeout_seconds == 0 || timeout_seconds > 7200)); then
    fail "invalid FORGE_MAIN_GATE_TIMEOUT_SECONDS: $timeout_seconds (expected 1..7200)"
  fi
  if [[ ! "$poll_seconds" =~ ^[0-9]+$ ]] || ((poll_seconds > 60)); then
    fail "invalid FORGE_MAIN_GATE_POLL_SECONDS: $poll_seconds (expected 0..60)"
  fi

  validation_tag="forge-validation/$sha"
  if [[ "$mode" != attach_only ]]; then
    ensure_validation_ref "$sha"
  fi
  if ! existing_runs="$(github_api_read "$gh_bin" "repos/$repository/actions/workflows/$workflow_file/runs?head_sha=$sha&event=workflow_dispatch&per_page=100" 2>&1)"; then
    fail "could not inspect previous GitHub Actions Main gate runs for $sha: $existing_runs"
  fi
  previous_run_number="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const x=JSON.parse(s);const runs=(x.workflow_runs||[]).filter(r=>r.head_sha===process.argv[1]&&r.head_branch===process.argv[2]&&r.event==="workflow_dispatch");process.stdout.write(String(runs.reduce((n,r)=>Math.max(n,Number(r.run_number)||0),0)))}catch{process.exit(1)}})' \
    "$sha" "$validation_tag" <<<"$existing_runs")"
  existing_run_json="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const x=JSON.parse(s);const run=(x.workflow_runs||[]).filter(r=>r.head_sha===process.argv[1]&&r.head_branch===process.argv[2]&&r.event==="workflow_dispatch").sort((a,b)=>Number(b.run_number)-Number(a.run_number))[0];if(run)process.stdout.write(JSON.stringify(run))}catch{process.exit(1)}})' \
    "$sha" "$validation_tag" <<<"$existing_runs")"
  attach_existing_run=0
  if [[ -n "$existing_run_json" ]]; then
    existing_run_status="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status||""))}catch{process.exit(1)}})' <<<"$existing_run_json")"
    if [[ "$existing_run_status" == completed ]]; then
      existing_run_conclusion="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).conclusion||""))}catch{process.exit(1)}})' <<<"$existing_run_json")"
      if [[ "$existing_run_conclusion" == success ]]; then
        confirm_main_gate_check "$sha" "$existing_run_json" "$repository" "$gh_bin" "$check_name" "$app_id"
        echo "[sync-main] reusing successful GitHub Actions check '$check_name' for exact candidate $sha"
        return 0
      elif [[ "$RETRY_FAILED_CHECK" -eq 0 ]]; then
        fail "previously failed Main gate for $sha (conclusion=$existing_run_conclusion); revise source or explicitly pass --retry-failed-check"
      fi
    elif [[ "$existing_run_status" =~ ^(queued|in_progress|requested|waiting|pending)$ ]]; then
      existing_run_number="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).run_number||""))}catch{process.exit(1)}})' <<<"$existing_run_json")"
      [[ "$existing_run_number" =~ ^[1-9][0-9]*$ ]] || fail "existing GitHub Actions Main gate run for $sha has no valid run number"
      previous_run_number=$((existing_run_number - 1))
      attach_existing_run=1
      echo "[sync-main] attaching to existing GitHub Actions Main gate run #$existing_run_number for exact candidate $sha"
    fi
  fi

  if [[ "$attach_existing_run" -eq 0 ]]; then
    if [[ "$mode" == attach_only ]]; then
      return 1
    fi
    echo "[sync-main] dispatching GitHub Actions $workflow_file for exact candidate $sha ($validation_tag)"
    if ! dispatch_output="$("$gh_bin" api --method POST "repos/$repository/actions/workflows/$workflow_file/dispatches" -f "ref=$validation_tag" 2>&1)"; then
      fail "could not dispatch GitHub Actions $workflow_file for $validation_tag: $dispatch_output; ensure workflow_dispatch exists on the default branch"
    fi
    [[ -z "$dispatch_output" ]] || printf '%s\n' "$dispatch_output"
  fi

  deadline=$(($(date +%s) + timeout_seconds))
  while true; do
    if ! runs_response="$(github_api_read "$gh_bin" "repos/$repository/actions/workflows/$workflow_file/runs?head_sha=$sha&event=workflow_dispatch&per_page=100" 2>&1)"; then
      fail "could not read GitHub Actions Main gate run for $sha: $runs_response"
    fi
    run_json="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const x=JSON.parse(s);const run=(x.workflow_runs||[]).filter(r=>r.head_sha===process.argv[1]&&r.head_branch===process.argv[2]&&r.event==="workflow_dispatch"&&Number(r.run_number)>Number(process.argv[3])).sort((a,b)=>Number(b.run_number)-Number(a.run_number))[0];if(run)process.stdout.write(JSON.stringify(run))}catch{process.exit(1)}})' \
      "$sha" "$validation_tag" "$previous_run_number" <<<"$runs_response")"

    if [[ -n "$run_json" ]]; then
      run_status="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status||""))}catch{process.exit(1)}})' <<<"$run_json")"
      if [[ "$run_status" == completed ]]; then
        run_conclusion="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).conclusion||""))}catch{process.exit(1)}})' <<<"$run_json")"
        if [[ "$mode" == attach_only && "$run_conclusion" != success && "$RETRY_FAILED_CHECK" -eq 1 ]]; then
          echo "[sync-main] existing exact Main gate completed with conclusion=$run_conclusion; local committed Gate will revalidate $sha"
          return 1
        fi
        confirm_main_gate_check "$sha" "$run_json" "$repository" "$gh_bin" "$check_name" "$app_id"
        echo "[sync-main] GitHub Actions check '$check_name' (app=$app_id) confirmed for exact candidate $sha"
        return 0
      fi
      case "$run_status" in
      queued | in_progress | requested | waiting | pending) ;;
      *) fail "GitHub Actions Main gate entered unexpected state '$run_status' for $sha" ;;
      esac
    fi

    now="$(date +%s)"
    ((now < deadline)) || fail "timed out waiting for GitHub Actions Main gate from the required app on $sha; validation tag is preserved for retry"
    if ((poll_seconds > 0)); then sleep "$poll_seconds"; fi
  done
}

git_http_proxy() {
  local proxy port
  proxy="$(printenv FORGE_GIT_HTTP_PROXY || true)"
  if [[ -z "$proxy" ]]; then proxy="$(git config --get http.proxy || true)"; fi
  if [[ -n "$proxy" ]]; then
    printf '%s' "$proxy"
    return 0
  fi

  # Prefer the active local mihomo HTTP listener when Git has no proxy config.
  # The port is overridable; no global Git configuration is mutated.
  port="$(printenv FORGE_GIT_HTTP_PROXY_PORT || true)"
  [[ -n "$port" ]] || port=17890
  if command -v nc >/dev/null 2>&1 && nc -z -w 1 127.0.0.1 "$port" >/dev/null 2>&1; then
    printf 'http://127.0.0.1:%s' "$port"
  fi
}

run_bounded_git_http() {
  local timeout_seconds="$1" proxy="$2"
  shift 2
  if [[ -n "$proxy" ]]; then
    run_bounded_git "$timeout_seconds" git -c "http.proxy=$proxy" "$@"
  else
    run_bounded_git "$timeout_seconds" git "$@"
  fi
}

run_bounded_git() {
  local timeout_seconds="$1"
  shift
  # Git/libcurl has no portable hard timeout command on macOS. alarm survives
  # exec and bounds a stalled HTTP request without depending on coreutils.
  perl -e 'my $seconds = shift; alarm $seconds; exec @ARGV or die "exec failed: $!"' \
    "$timeout_seconds" "$@"
}

validation_ref_for_sha() {
  printf 'refs/tags/forge-validation/%s' "$1"
}

read_remote_validation_ref() {
  local ref="$1" proxy output git_error repository gh_bin tag_name api_output
  proxy="$(git_http_proxy)"
  if output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 10 "$proxy" \
    -c http.version=HTTP/1.1 ls-remote "$REMOTE" "$ref" 2>&1)"; then
    awk 'NR == 1 { print $1 }' <<<"$output"
    return 0
  fi

  git_error="$output"
  repository="$(github_repository)"
  gh_bin="$(github_cli)"
  if [[ -n "$repository" && -n "$gh_bin" && -x "$gh_bin" && "$ref" == refs/tags/forge-validation/* ]]; then
    tag_name="${ref#refs/tags/}"
    if api_output="$(github_api_read "$gh_bin" "repos/$repository/git/ref/tags/$tag_name" --jq '.object.sha' 2>&1)"; then
      echo "[sync-main] Git validation-ref readback failed; confirmed exact ref through GitHub API" >&2
      awk 'NR == 1 { print $1 }' <<<"$api_output"
      return 0
    fi
    if grep -Eqi 'HTTP 404|Not Found' <<<"$api_output"; then
      echo "[sync-main] Git validation-ref readback failed; GitHub API confirms ref is absent" >&2
      printf ''
      return 0
    fi
  fi

  fail "could not read temporary validation ref $ref (git: $git_error; github-api: ${api_output:-unavailable})"
}

list_remote_validation_refs() {
  local proxy output git_error repository gh_bin api_output
  proxy="$(git_http_proxy)"
  if output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 15 "$proxy" \
    -c http.version=HTTP/1.1 ls-remote "$REMOTE" 'refs/tags/forge-validation/*' 2>&1)"; then
    printf '%s\n' "$output"
    return 0
  fi

  git_error="$output"
  repository="$(github_repository)"
  gh_bin="$(github_cli)"
  if [[ -n "$repository" && -n "$gh_bin" && -x "$gh_bin" ]]; then
    if api_output="$(github_api_read "$gh_bin" "repos/$repository/git/matching-refs/tags/forge-validation/" \
      --jq '.[] | [.object.sha,.ref] | @tsv' 2>&1)"; then
      echo "[sync-main] Git validation-ref listing failed; using GitHub API readback" >&2
      printf '%s\n' "$api_output"
      return 0
    fi
  fi

  fail "could not inspect temporary validation refs (git: $git_error; github-api: ${api_output:-unavailable})"
}

push_validation_refspec() {
  local refspec="$1" ref="$2" expected_sha="$3" expected_present="$4"
  local proxy output actual
  proxy="$(git_http_proxy)"

  if ! output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 30 "$proxy" \
    -c http.version=HTTP/2 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=20 \
    push "$REMOTE" "$refspec" 2>&1)"; then
    if grep -Eqi 'HTTP/2|framing|stream|curl 92|timed out|operation too slow|alarm clock|signal 14' <<<"$output"; then
      actual="$(read_remote_validation_ref "$ref")"
      if [[ "$expected_present" == "1" && "$actual" == "$expected_sha" ]] ||
        [[ "$expected_present" == "0" && -z "$actual" ]]; then
        return 0
      fi
      if ! output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 30 "$proxy" \
        -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=20 \
        push "$REMOTE" "$refspec" 2>&1)"; then
        actual="$(read_remote_validation_ref "$ref")"
        if [[ "$expected_present" == "1" && "$actual" == "$expected_sha" ]] ||
          [[ "$expected_present" == "0" && -z "$actual" ]]; then
          return 0
        fi
        fail "temporary validation ref update failed over HTTP/2 and HTTP/1.1: $output"
      fi
    else
      fail "temporary validation ref update failed: $output"
    fi
  fi

  actual="$(read_remote_validation_ref "$ref")"
  if [[ "$expected_present" == "1" ]]; then
    [[ "$actual" == "$expected_sha" ]] || fail "temporary validation ref $ref did not resolve to $expected_sha"
  else
    [[ -z "$actual" ]] || fail "temporary validation ref $ref was not deleted"
  fi
}

ensure_validation_ref() {
  local sha="$1" ref existing
  ref="$(validation_ref_for_sha "$sha")"
  existing="$(read_remote_validation_ref "$ref")"
  if [[ "$existing" == "$sha" ]]; then
    return 0
  fi
  [[ -z "$existing" ]] || fail "temporary validation ref $ref already points to unexpected commit $existing"
  echo "[sync-main] publishing temporary validation tag for exact commit $sha" >&2
  push_validation_refspec "$sha:$ref" "$ref" "$sha" 1
  [[ "$(git rev-parse HEAD)" == "$sha" ]] || {
    delete_validation_ref "$sha"
    fail "HEAD changed while publishing temporary validation ref; no main push was attempted"
  }
}

delete_validation_ref() {
  local sha="$1" ref existing
  ref="$(validation_ref_for_sha "$sha")"
  existing="$(read_remote_validation_ref "$ref")"
  [[ -n "$existing" ]] || return 0
  [[ "$existing" == "$sha" ]] || fail "refusing to delete temporary validation ref $ref pointing to $existing"
  echo "[sync-main] deleting temporary validation tag for $sha" >&2
  push_validation_refspec ":$ref" "$ref" "" 0
}

cleanup_validation_refs() {
  local remote_output sha ref
  remote_output="$(list_remote_validation_refs)"
  while read -r sha ref; do
    [[ -n "$sha" && "$ref" == refs/tags/forge-validation/* ]] || continue
    # A failed or abandoned validation tag may point at a commit object that
    # this canonical main checkout never fetched. Do not let merge-base print
    # a fatal diagnostic or infer that such a candidate is safe to delete.
    if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
      continue
    fi
    if git merge-base --is-ancestor "$sha" "$REMOTE/$BRANCH"; then
      delete_validation_ref "$sha"
    fi
  done <<<"$remote_output"
}

fetch_remote_main() {
  local refspec output remote_sha tracking_sha proxy
  refspec="refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH"
  proxy="$(git_http_proxy)"

  if [[ -n "$proxy" ]]; then
    echo "[sync-main] using configured/local HTTP proxy for Git transport" >&2
  else
    echo "[sync-main] no local Git HTTP proxy detected; using bounded direct transport" >&2
  fi

  # A no-change sync should not wait for a full HTTP/2 fetch that may stall.
  # The remote SHA readback is enough when it matches the existing tracking ref;
  # changed refs still take the normal fetch path below.
  tracking_sha="$(git rev-parse -q --verify "refs/remotes/$REMOTE/$BRANCH" 2>/dev/null || true)"
  if remote_sha="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 10 "$proxy" \
    -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=8 \
    ls-remote "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null | awk 'NR == 1 { print $1 }')"; then
    if [[ -n "$remote_sha" && "$remote_sha" == "$tracking_sha" ]]; then
      echo "[sync-main] remote SHA matches origin/main; skipping full fetch" >&2
      return 0
    fi
  fi

  echo "[sync-main] fetching $REMOTE/$BRANCH over HTTP/2 (20s bound)" >&2
  if output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 20 "$proxy" \
    -c http.version=HTTP/2 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=15 \
    fetch --no-tags "$REMOTE" "$refspec" 2>&1)"; then
    [[ -z "$output" ]] || printf '%s\\n' "$output" >&2
    return 0
  fi

  echo "[sync-main] HTTP/2 fetch failed or timed out; checking remote SHA before fallback" >&2
  if remote_sha="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 10 "$proxy" \
    -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=8 \
    ls-remote "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null | awk 'NR == 1 { print $1 }')"; then
    tracking_sha="$(git rev-parse -q --verify "refs/remotes/$REMOTE/$BRANCH" 2>/dev/null || true)"
    if [[ -n "$remote_sha" && "$remote_sha" == "$tracking_sha" ]]; then
      echo "[sync-main] remote already matches origin/main; no duplicate fetch needed" >&2
      return 0
    fi
  fi

  echo "[sync-main] retrying remote fetch once with HTTP/1.1 (20s bound)" >&2
  if output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 20 "$proxy" \
    -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=15 \
    fetch --no-tags "$REMOTE" "$refspec" 2>&1)"; then
    [[ -z "$output" ]] || printf '%s\\n' "$output" >&2
    echo "[sync-main] HTTP/1.1 fetch fallback succeeded" >&2
    return 0
  fi

  fail "remote fetch failed or timed out over HTTP/2 and HTTP/1.1; no stale origin/main snapshot will be used: $output"
}

reconcile_divergence() {
  local counts ahead behind merge_output original_head
  counts="$(git rev-list --left-right --count "$BRANCH...$REMOTE/$BRANCH")"
  read -r ahead behind <<<"$counts"

  # Keep both histories intact. Git itself decides whether the current index
  # and working tree can safely accommodate the remote changes: disjoint
  # unstaged/untracked work survives, while staged or overlapping work fails
  # closed without being staged, discarded, or rewritten by this script.
  [[ "$ahead" -gt 0 && "$behind" -gt 0 ]] || return 0
  if main_requires_linear_history; then
    fail "origin/$BRANCH requires required_linear_history=true; refusing to create a merge commit for divergent main (ahead=$ahead behind=$behind). Preserve both histories and obtain an authorized branch-policy or local-history decision; no rebase, squash, reset, or force push was attempted"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[sync-main] would merge $ahead local and $behind remote commit(s) in place with a non-rewriting merge commit" >&2
    return 0
  fi

  original_head="$(git rev-parse HEAD)"
  echo "[sync-main] merging $ahead local and $behind remote commit(s) in place without rewriting either history" >&2
  if ! merge_output="$(git merge --no-ff --no-edit "$REMOTE/$BRANCH" 2>&1)"; then
    if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
      if ! git merge --abort >/dev/null 2>&1; then
        fail "main reconciliation merge failed and Git could not abort it; inspect the current merge state before retrying: $merge_output"
      fi
    fi
    [[ "$(git rev-parse HEAD)" == "$original_head" ]] ||
      fail "main reconciliation failed and HEAD changed unexpectedly; inspect the current repository state before retrying"
    fail "main reconciliation merge failed without rewriting history; resolve only the overlapping paths or staged-index blocker and retry: $merge_output"
  fi
}

sync_refs() {
  local counts ahead behind
  counts="$(git rev-list --left-right --count "$BRANCH...$REMOTE/$BRANCH")"
  read -r ahead behind <<<"$counts"
  if [[ "$ahead" -gt 0 && "$behind" -gt 0 ]]; then
    fail "local main and origin/main remain divergent (ahead=$ahead behind=$behind) after reconciliation"
  fi
  if [[ "$behind" -gt 0 ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[sync-main] would fast-forward main by $behind commit(s) from $REMOTE/$BRANCH" >&2
    else
      echo "[sync-main] fast-forwarding main by $behind commit(s) from $REMOTE/$BRANCH" >&2
      git merge --ff-only "$REMOTE/$BRANCH" >&2
    fi
  fi
  printf '%s %s\n' "$ahead" "$behind"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  proxy="$(git_http_proxy)"
  if ! remote_output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 10 "$proxy" \
    -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=8 \
    ls-remote "$REMOTE" "refs/heads/$BRANCH" 2>&1)"; then
    fail "could not read remote branch $REMOTE/$BRANCH during dry-run: $remote_output"
  fi
  remote_sha="$(awk 'NR == 1 { print $1 }' <<<"$remote_output")"
  [[ -n "$remote_sha" ]] || fail "remote branch $REMOTE/$BRANCH does not exist"
  tracked_sha="$(git rev-parse "$REMOTE/$BRANCH" 2>/dev/null || true)"
  if [[ "$remote_sha" != "$tracked_sha" ]]; then
    echo "[sync-main] remote is at $remote_sha; local tracking ref is ${tracked_sha:-missing}"
    echo "[sync-main] dry-run did not fetch or mutate refs; run without --dry-run for exact reconciliation"
    exit 0
  fi
  reconcile_divergence
  if [[ "$DRY_RUN" -eq 1 ]]; then
    read -r ahead behind <<<"$(git rev-list --left-right --count "$BRANCH...$REMOTE/$BRANCH")"
    [[ "$ahead" -gt 0 && "$behind" -gt 0 ]] || read -r ahead behind < <(sync_refs)
    echo "[sync-main] dry-run complete (ahead=$ahead behind=$behind)"
    exit 0
  fi
  read -r ahead behind < <(sync_refs)
  if [[ "$COMMIT" -eq 1 ]]; then
    echo "[sync-main] would run check: $CHECK_COMMAND"
    printf '[sync-main] would commit only:'
    printf ' %q' "${PATHS[@]}"
    printf '\n'
  fi
  if [[ "$behind" -gt 0 ]]; then echo "[sync-main] would fast-forward by $behind commit(s)"; fi
  if [[ "$ahead" -gt 0 ]]; then echo "[sync-main] would validate and push $ahead local commit(s) to $REMOTE/$BRANCH"; fi
  exit 0
fi

if [[ "$LOCAL_ONLY" -eq 1 ]]; then
  CHECK_BASE_REF="${TEST_BASE_REF:-$REMOTE/$BRANCH}"
  VALIDATED_HEAD="$(git rev-parse HEAD)"
  VALIDATION_PATH_SCOPE_FILE="$(mktemp "${TMPDIR:-/tmp}/forge-sync-main-paths.XXXXXX")"
  {
    git diff --no-renames --name-only -z -- "${PATHS[@]}"
    git ls-files --others --exclude-standard -z -- "${PATHS[@]}"
  } >"$VALIDATION_PATH_SCOPE_FILE"
  echo "[sync-main] running local validation: $CHECK_COMMAND (base=$CHECK_BASE_REF)"
  TEST_BASE_REF="$CHECK_BASE_REF" FORGE_CHECK_SOURCE_QUALITY_MODE=workspace FORGE_CHECK_CANDIDATE_SHA="$VALIDATED_HEAD" FORGE_CHECK_WORKSPACE_PATHS_FILE="$VALIDATION_PATH_SCOPE_FILE" bash -lc "$CHECK_COMMAND"
  [[ "$(git rev-parse HEAD)" == "$VALIDATED_HEAD" ]] || fail "HEAD changed during validation; keep successor commits and retry"
  git diff --check -- "${PATHS[@]}"
  [[ -n "$(git status --porcelain=v1 --untracked-files=all -- "${PATHS[@]}")" ]] ||
    fail "the selected paths contain no changes"
  SELECTED_UNTRACKED_PATHS=()
  while IFS= read -r -d '' path; do
    SELECTED_UNTRACKED_PATHS+=("$path")
  done < <(git ls-files --others --exclude-standard -z -- "${PATHS[@]}")
  if [[ "${#SELECTED_UNTRACKED_PATHS[@]}" -gt 0 ]]; then
    git add -N -- "${SELECTED_UNTRACKED_PATHS[@]}"
  fi
  echo "[sync-main] committing only the selected paths locally; unrelated staged entries remain in the shared index"
  if ! git commit --only -m "$MESSAGE" -- "${PATHS[@]}"; then
    if [[ "${#SELECTED_UNTRACKED_PATHS[@]}" -gt 0 ]]; then
      git reset -q HEAD -- "${SELECTED_UNTRACKED_PATHS[@]}" >/dev/null 2>&1 || true
    fi
    fail "could not commit the selected paths; unrelated staged entries were not included"
  fi
  LOCAL_SHA="$(git rev-parse "$BRANCH")"
  write_sync_status "committed_unpushed" "local commit created; remote publication pending"
  echo "[sync-main] committed locally at $LOCAL_SHA (pending remote sync/push)"
  if [[ -n "$(git status --porcelain=v1 --untracked-files=all)" ]]; then
    echo "[sync-main] unrelated or unselected working-tree changes remain; they were not staged or committed:"
    git status --short
  fi
  exit 0
fi

echo "[sync-main] checking $REMOTE/$BRANCH"
fetch_remote_main
reconcile_divergence
read -r ahead behind < <(sync_refs)
cleanup_validation_refs

# No local commits need publication, so the initial remote readback and
# fast-forward are the complete synchronization proof. Avoid repeating remote
# fetches in the validation/publication loop on this common no-op path.
if [[ "$COMMIT" -eq 0 && "$ahead" -eq 0 ]]; then
  LOCAL_SHA="$(git rev-parse "$BRANCH")"
  REMOTE_SHA="$(git rev-parse "$REMOTE/$BRANCH")"
  [[ "$LOCAL_SHA" == "$REMOTE_SHA" ]] || fail "main synchronization did not converge: local=$LOCAL_SHA remote=$REMOTE_SHA"
  rm -f "$LEGACY_STATUS_PENDING_PATH"
  write_sync_status "synced" "main synchronized at $LOCAL_SHA"
  echo "[sync-main] main synchronized at $LOCAL_SHA"
  if [[ -n "$(git status --porcelain=v1 --untracked-files=all)" ]]; then
    echo "[sync-main] unrelated or unselected working-tree changes remain; they were not staged or committed:"
    git status --short
  fi
  exit 0
fi

# Validate the complete candidate against the remote branch, not only HEAD.
# If the remote moves during validation, reconcile and validate the new merged
# candidate again. The bounded loop prevents remote churn from running forever.
CHECK_BASE_REF="${TEST_BASE_REF:-$REMOTE/$BRANCH}"
MAX_REVALIDATIONS=3
REVALIDATION=0
COMMITTED=0
VALIDATED_HEAD=""
MAIN_GATE_VALIDATED_SHA=""

refresh_workspace_validation_scope() {
  [[ -z "$VALIDATION_PATH_SCOPE_FILE" ]] || rm -f "$VALIDATION_PATH_SCOPE_FILE"
  VALIDATION_PATH_SCOPE_FILE="$(mktemp "${TMPDIR:-/tmp}/forge-sync-main-paths.XXXXXX")"
  {
    git diff --no-renames --name-only -z -- "${PATHS[@]}"
    git ls-files --others --exclude-standard -z -- "${PATHS[@]}"
  } >"$VALIDATION_PATH_SCOPE_FILE"
}

while true; do
  read -r ahead behind < <(sync_refs)
  VALIDATED_HEAD="$(git rev-parse HEAD)"
  if [[ "$MAIN_GATE_VALIDATED_SHA" != "$VALIDATED_HEAD" ]]; then
    MAIN_GATE_VALIDATED_SHA=""
  fi

  if [[ "$COMMIT" -eq 1 && "$COMMITTED" -eq 0 ]]; then
    echo "[sync-main] running validation: $CHECK_COMMAND (base=$CHECK_BASE_REF)"
    refresh_workspace_validation_scope
    TEST_BASE_REF="$CHECK_BASE_REF" FORGE_CHECK_SOURCE_QUALITY_MODE=workspace FORGE_CHECK_CANDIDATE_SHA="$VALIDATED_HEAD" FORGE_CHECK_WORKSPACE_PATHS_FILE="$VALIDATION_PATH_SCOPE_FILE" bash -lc "$CHECK_COMMAND"
    [[ "$(git rev-parse HEAD)" == "$VALIDATED_HEAD" ]] || fail "HEAD changed during validation; keep successor commits and retry"
    git diff --check -- "${PATHS[@]}"
    [[ -n "$(git status --porcelain=v1 --untracked-files=all -- "${PATHS[@]}")" ]] ||
      fail "the selected paths contain no changes"
    SELECTED_UNTRACKED_PATHS=()
    while IFS= read -r -d '' path; do
      SELECTED_UNTRACKED_PATHS+=("$path")
    done < <(git ls-files --others --exclude-standard -z -- "${PATHS[@]}")
    if [[ "${#SELECTED_UNTRACKED_PATHS[@]}" -gt 0 ]]; then
      # `git commit --only` deliberately ignores unrelated staged entries, but
      # Git must know a new file before it can be named by the partial commit.
      # Intent-to-add touches only the selected new paths and is removed again
      # if the commit fails before Git can normalize those entries to HEAD.
      git add -N -- "${SELECTED_UNTRACKED_PATHS[@]}"
    fi
    echo "[sync-main] committing only the selected paths; unrelated staged entries remain in the shared index"
    if ! git commit --only -m "$MESSAGE" -- "${PATHS[@]}"; then
      if [[ "${#SELECTED_UNTRACKED_PATHS[@]}" -gt 0 ]]; then
        git reset -q HEAD -- "${SELECTED_UNTRACKED_PATHS[@]}" >/dev/null 2>&1 || true
      fi
      fail "could not commit the selected paths; unrelated staged entries were not included"
    fi
    COMMITTED=1
    VALIDATED_HEAD="$(git rev-parse HEAD)"
  elif [[ "$ahead" -gt 0 ]]; then
    if run_required_main_gate_workflow "$VALIDATED_HEAD" attach_only; then
      echo "[sync-main] exact required-app Main gate already exists; skipping duplicate local committed Gate for $VALIDATED_HEAD"
    else
      if [[ "$RETRY_FAILED_CHECK" -eq 0 && -f "$LOCAL_FAILED_CHECK_FILE" && "$(cat "$LOCAL_FAILED_CHECK_FILE" 2>/dev/null || true)" == "$VALIDATED_HEAD" ]]; then
        fail "previously failed local check for $VALIDATED_HEAD; skipping repeated CPU-heavy run until a new commit or --retry-failed-check"
      fi
      echo "[sync-main] validating already-committed changes before publication: $CHECK_COMMAND (base=$CHECK_BASE_REF)"
      if ! TEST_BASE_REF="$CHECK_BASE_REF" FORGE_CHECK_SOURCE_QUALITY_MODE=committed FORGE_CHECK_CANDIDATE_SHA="$VALIDATED_HEAD" bash -lc "$CHECK_COMMAND"; then
        printf '%s\n' "$VALIDATED_HEAD" >"$LOCAL_FAILED_CHECK_FILE"
        exit 1
      fi
      rm -f "$LOCAL_FAILED_CHECK_FILE"
      [[ "$(git rev-parse HEAD)" == "$VALIDATED_HEAD" ]] || fail "HEAD changed during validation; keep successor commits and retry"
    fi
  fi

  read -r ahead behind < <(sync_refs)
  if [[ "$ahead" -gt 0 && "$MAIN_GATE_VALIDATED_SHA" != "$VALIDATED_HEAD" ]]; then
    run_required_main_gate_workflow "$VALIDATED_HEAD"
    [[ "$(git rev-parse HEAD)" == "$VALIDATED_HEAD" ]] || fail "HEAD changed during GitHub Actions Main gate; candidate is preserved for revalidation"
  fi

  echo "[sync-main] refreshing $REMOTE/$BRANCH before publication"
  fetch_remote_main
  reconcile_divergence
  read -r ahead behind < <(sync_refs)
  CURRENT_HEAD="$(git rev-parse HEAD)"
  if [[ "$CURRENT_HEAD" == "$VALIDATED_HEAD" ]]; then
    break
  fi

  REVALIDATION=$((REVALIDATION + 1))
  [[ "$REVALIDATION" -lt "$MAX_REVALIDATIONS" ]] ||
    fail "main changed during validation $REVALIDATION times; the latest candidate is preserved and the next interval will retry"
  echo "[sync-main] candidate changed during validation; revalidating merged HEAD $CURRENT_HEAD (attempt $((REVALIDATION + 1))/$MAX_REVALIDATIONS)"
done

if [[ "$ahead" -gt 0 ]]; then
  [[ "$(git rev-parse HEAD)" == "$VALIDATED_HEAD" ]] || fail "HEAD changed since validation; refusing to push unvalidated successor commits"
  [[ "$MAIN_GATE_VALIDATED_SHA" == "$VALIDATED_HEAD" ]] || fail "candidate $VALIDATED_HEAD has no successful GitHub Actions Main gate check from the required app"
  echo "[sync-main] pushing $ahead commit(s) to $REMOTE/$BRANCH (fast-forward only)"
  # Push the exact validated commit object, not a moving local branch ref.
  # Another Writer can advance main after the last HEAD check but before
  # Git resolves push refs; that successor was never included in this Gate.
  PUSH_REF="$VALIDATED_HEAD:refs/heads/$BRANCH"
  PUSH_PROXY="$(git_http_proxy)"
  if push_output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 30 "$PUSH_PROXY" \
    -c http.version=HTTP/2 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=20 \
    push "$REMOTE" "$PUSH_REF" 2>&1)"; then
    printf '%s\n' "$push_output"
  elif grep -Eqi 'HTTP/2|framing|stream|curl 92|timed out|operation too slow|alarm clock|signal 14' <<<"$push_output"; then
    echo "[sync-main] HTTP/2 transport failed during push; checking remote state before one HTTP/1.1 retry" >&2
    printf '%s\n' "$push_output" >&2
    # A transport error can happen after the server accepted the ref update.
    # Never blindly replay a push: first read back the exact remote branch.
    if ! fetch_remote_main >&2; then
      fail "HTTP/2 push outcome is unknown and remote readback failed; no retry was attempted"
    fi
    REMOTE_AFTER_HTTP2="$(git rev-parse "$REMOTE/$BRANCH")"
    if [[ "$REMOTE_AFTER_HTTP2" == "$VALIDATED_HEAD" ]]; then
      echo "[sync-main] remote already contains the validated commit; treating the interrupted HTTP/2 response as successful" >&2
    else
      if ! git merge-base --is-ancestor "$REMOTE/$BRANCH" "$VALIDATED_HEAD"; then
        fail "HTTP/2 push failed and remote advanced outside the validated candidate; refusing HTTP/1.1 retry"
      fi
      echo "[sync-main] retrying the same validated ref update once with HTTP/1.1" >&2
      if push_output="$(GIT_TERMINAL_PROMPT=0 run_bounded_git_http 30 "$PUSH_PROXY" \
        -c http.version=HTTP/1.1 -c http.lowSpeedLimit=512 -c http.lowSpeedTime=20 \
        push "$REMOTE" "$PUSH_REF" 2>&1)"; then
        printf '%s\n' "$push_output"
      else
        printf '%s\n' "$push_output" >&2
        # Resolve an ambiguous retry result without issuing another push.
        if ! fetch_remote_main >&2; then
          fail "HTTP/1.1 retry failed and remote readback failed; publication outcome remains unknown"
        fi
        REMOTE_AFTER_HTTP1="$(git rev-parse "$REMOTE/$BRANCH")"
        [[ "$REMOTE_AFTER_HTTP1" == "$VALIDATED_HEAD" ]] ||
          fail "HTTP/1.1 retry failed; remote remains at $REMOTE_AFTER_HTTP1 and no further retry was attempted"
        echo "[sync-main] remote readback confirms the validated commit despite the HTTP/1.1 response error" >&2
      fi
    fi
  else
    printf '%s\n' "$push_output" >&2
    exit 1
  fi
  if grep -qi 'Bypassed rule violations' <<<"$push_output"; then
    REQUIRED_GATE_BYPASS="Required status check \"$(github_main_gate_check_name)\" is expected."
    REPORTED_BYPASS_VIOLATIONS="$(
      printf '%s\n' "$push_output" |
        sed -n 's/^remote: - //p' |
        tr -d '\r' |
        sed 's/[[:space:]]*$//'
    )"
    if [[ "$MAIN_GATE_VALIDATED_SHA" == "$VALIDATED_HEAD" &&
      "$REPORTED_BYPASS_VIOLATIONS" == "$REQUIRED_GATE_BYPASS" ]]; then
      echo "[sync-main] GitHub admin bypass only repeated the already-verified '$REQUIRED_GATE_BYPASS'; exact SHA readback remains required" >&2
    else
      fail "GitHub accepted the push by bypassing an unverified branch rule; refusing to treat publication as clean"
    fi
  fi
fi

fetch_remote_main
LOCAL_SHA="$(git rev-parse "$BRANCH")"
REMOTE_SHA="$(git rev-parse "$REMOTE/$BRANCH")"
if [[ "$LOCAL_SHA" != "$REMOTE_SHA" ]]; then
  if git merge-base --is-ancestor "$VALIDATED_HEAD" "$REMOTE/$BRANCH"; then
    delete_validation_ref "$VALIDATED_HEAD"
  fi
  fail "main synchronization did not converge: local=$LOCAL_SHA remote=$REMOTE_SHA"
fi
cleanup_validation_refs
rm -f "$LEGACY_STATUS_PENDING_PATH"
write_sync_status "synced" "main synchronized at $LOCAL_SHA"

echo "[sync-main] main synchronized at $LOCAL_SHA"
if [[ -n "$(git status --porcelain=v1 --untracked-files=all)" ]]; then
  echo "[sync-main] unrelated or unselected working-tree changes remain; they were not staged or committed:"
  git status --short
fi
