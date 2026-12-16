#!/usr/bin/env bash
set -euo pipefail

# GitHub Actions sets TEST_BASE_REF to the real repository's commit. This
# fixture creates unrelated temporary Git histories; their check base must
# come from each fixture's own origin/main, not the outer CI environment.
unset TEST_BASE_REF
# Reproduce the environment GitHub Actions injects. A local bare fixture must
# never inherit the outer repository identity or attempt real GitHub API calls.
export GITHUB_REPOSITORY=moretea-labs/forge

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BARE="$TMP/remote.git"
WORK="$TMP/work"
OTHER="$TMP/other"

fail() {
  echo "test-sync-main: $*" >&2
  exit 1
}
expect_failure() {
  local label="$1" expected="$2"
  shift 2
  if "$@" >"$TMP/failure.out" 2>&1; then
    cat "$TMP/failure.out" >&2
    fail "expected failure: $label"
  fi
  grep -Fq "$expected" "$TMP/failure.out" || {
    cat "$TMP/failure.out" >&2
    fail "failure did not report expected reason for $label: $expected"
  }
}

git init --bare "$BARE" >/dev/null
git clone "$BARE" "$WORK" >/dev/null 2>&1
cd "$WORK"
git switch -c main >/dev/null
git config user.name "Forge Sync Test"
git config user.email "forge-sync-test@example.invalid"
mkdir -p scripts
cp "$ROOT/scripts/sync-main.sh" scripts/sync-main.sh
chmod +x scripts/sync-main.sh
printf 'base\n' >owned.txt
printf 'untouched\n' >unrelated.txt
git add owned.txt unrelated.txt scripts/sync-main.sh
git commit -m 'test: initialize sync fixture' >/dev/null
git push -u origin main >/dev/null 2>&1
# A freshly initialized bare repository may still advertise master as HEAD
# even though this fixture publishes main. GitHub runners do not necessarily
# configure init.defaultBranch=main; make clone behavior deterministic.
git --git-dir="$BARE" symbolic-ref HEAD refs/heads/main

# Exact-path commit: an unrelated dirty file must remain outside the commit.
printf 'committed\n' >owned.txt
printf 'uncommitted\n' >unrelated.txt
printf 'new source\n' >new-source.ts
bash scripts/sync-main.sh --commit --message 'test: path-scoped main sync' --check-command 'test "$TEST_BASE_REF" = origin/main && test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = workspace && test -f "$FORGE_CHECK_WORKSPACE_PATHS_FILE" && test "$(tr "\\000" "\\n" <"$FORGE_CHECK_WORKSPACE_PATHS_FILE" | sort)" = "$(printf "%s\\n" new-source.ts owned.txt)"' --path owned.txt --path new-source.ts >/dev/null
REMOTE_OWNED="$(git --git-dir="$BARE" show main:owned.txt)"
REMOTE_NEW="$(git --git-dir="$BARE" show main:new-source.ts)"
[[ "$REMOTE_OWNED" == committed ]] || fail "selected tracked path was not committed"
[[ "$REMOTE_NEW" == 'new source' ]] || fail "selected untracked source file was not committed"
[[ "$(git --git-dir="$BARE" show main:unrelated.txt)" == untouched ]] || fail "unselected dirty path leaked into commit"
git diff --quiet -- unrelated.txt && fail "unselected dirty path was unexpectedly discarded"

# An unrelated Writer may already own staged index entries. Exact-path commit
# must preserve that staged patch byte-for-byte while still accepting tracked,
# deleted, and new selected paths through Git's native partial-commit path.
git add unrelated.txt
FOREIGN_STAGED_BEFORE="$(git diff --cached --binary -- unrelated.txt)"
printf 'second committed\n' >owned.txt
printf 'second new source\n' >second-new-source.ts
bash scripts/sync-main.sh --commit --message 'test: preserve unrelated staged work' --check-command 'test -f "$FORGE_CHECK_WORKSPACE_PATHS_FILE"' --path owned.txt --path second-new-source.ts >/dev/null
[[ "$(git --git-dir="$BARE" show main:owned.txt)" == 'second committed' ]] || fail "tracked selected path was not committed beside unrelated staged work"
[[ "$(git --git-dir="$BARE" show main:second-new-source.ts)" == 'second new source' ]] || fail "new selected path was not committed beside unrelated staged work"
[[ "$(git diff --cached --binary -- unrelated.txt)" == "$FOREIGN_STAGED_BEFORE" ]] || fail "unrelated staged patch changed during exact-path commit"
[[ "$(git --git-dir="$BARE" show main:unrelated.txt)" == untouched ]] || fail "unrelated staged path leaked into exact-path commit"
# Local-only commit mode decouples fast local commit from remote Main gate / push.
printf 'local only committed\n' >local-only-slice.txt
REMOTE_BEFORE_LOCAL_ONLY="$(git --git-dir="$BARE" rev-parse main)"
bash scripts/sync-main.sh --commit --local-only --message 'test: local-only path-scoped commit' --check-command 'test -f "$FORGE_CHECK_WORKSPACE_PATHS_FILE"' --path local-only-slice.txt >/dev/null
LOCAL_ONLY_HEAD="$(git rev-parse HEAD)"
[[ "$LOCAL_ONLY_HEAD" != "$REMOTE_BEFORE_LOCAL_ONLY" ]] || fail "--local-only did not create a local commit"
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$REMOTE_BEFORE_LOCAL_ONLY" ]] || fail "--local-only unexpectedly pushed to remote"
[[ "$(git diff --cached --binary -- unrelated.txt)" == "$FOREIGN_STAGED_BEFORE" ]] || fail "--local-only altered unrelated staged work"
# Subsequent sync pushes the locally committed slice through the normal publication path.
bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$LOCAL_ONLY_HEAD" ]] || fail "follow-up sync did not publish --local-only commit"
git restore --staged -- unrelated.txt

# Actual overlap remains a conflict: never consume another Writer's staged
# version of one of the selected paths.
printf 'overlapping staged\n' >owned.txt
git add owned.txt
expect_failure 'selected staged overlap' 'selected paths already contain staged/index changes' bash scripts/sync-main.sh --commit --message 'test: reject staged overlap' --check-command true --path owned.txt
git restore --staged -- owned.txt
git restore -- owned.txt

# A failed validation must not create a commit or stage the selected file.
BEFORE="$(git rev-parse HEAD)"
printf 'rejected\n' >owned.txt
expect_failure 'validation failure' 'running validation' bash scripts/sync-main.sh --commit --message 'test: must not commit' --check-command false --path owned.txt
[[ "$(git rev-parse HEAD)" == "$BEFORE" ]] || fail "validation failure changed HEAD"
git diff --quiet -- owned.txt && fail "validation failure discarded the working change"
git diff --cached --quiet || fail "validation failure left staged changes"

# Two pending commits must be checked against the remote baseline. Checking
# HEAD alone would miss the first commit (the actual remote CI regression).
printf 'first source\n' >pending-first.ts
git add pending-first.ts
git commit -m 'test: first pending source commit' >/dev/null
printf 'second source\n' >pending-second.ts
git add pending-second.ts
git commit -m 'test: second pending source commit' >/dev/null
bash scripts/sync-main.sh --check-command 'test "$TEST_BASE_REF" = origin/main && test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed && test "$FORGE_CHECK_CANDIDATE_SHA" = "$(git rev-parse HEAD)" && git diff --name-only "$TEST_BASE_REF"...HEAD | grep -Fxq pending-first.ts && git diff --name-only "$TEST_BASE_REF"...HEAD | grep -Fxq pending-second.ts' >/dev/null
[[ "$(git rev-parse main)" == "$(git rev-parse origin/main)" ]] || fail "multi-commit candidate did not synchronize"

# A second Writer must not sneak an unchecked successor commit into a validated push.
printf 'new candidate\n' >pending-third.ts
git add pending-third.ts
git commit -m 'test: candidate before concurrent writer' >/dev/null
REMOTE_BEFORE_CONCURRENT="$(git --git-dir="$BARE" rev-parse main)"
expect_failure 'concurrent HEAD successor' 'HEAD changed during validation' bash scripts/sync-main.sh --check-command 'git commit --allow-empty -qm "test: concurrent writer successor"'
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$REMOTE_BEFORE_CONCURRENT" ]] || fail "unvalidated successor reached remote"
bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null

# A Writer racing *inside* git push must not publish a successor that was
# created after the last HEAD identity check. The wrapper injects precisely
# at the push invocation, later than script-level validation checks.
printf 'push race candidate\n' >pending-push-race.ts
git add pending-push-race.ts
git commit -m 'test: validated before push race' >/dev/null
VALIDATED_BEFORE_PUSH="$(git rev-parse HEAD)"
mkdir -p "$TMP/git-wrapper"
cat >"$TMP/git-wrapper/git" <<'GIT_WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
contains_arg() {
  local expected="$1"
  shift
  local arg
  for arg in "$@"; do
    [[ "$arg" == "$expected" ]] && return 0
  done
  return 1
}
is_main_ref_update() {
  local arg
  for arg in "$@"; do
    [[ "$arg" == *"refs/heads/main" ]] && return 0
  done
  return 1
}
is_validation_ref_query() {
  local arg
  for arg in "$@"; do
    [[ "$arg" == refs/tags/forge-validation/* || "$arg" == 'refs/tags/forge-validation/*' ]] && return 0
  done
  return 1
}
if contains_arg fetch "$@" && contains_arg http.version=HTTP/2 "$@" && \
  [[ "${FORGE_TEST_HTTP2_FETCH_FAILURE:-}" == 1 ]] && \
  [[ ! -e "${FORGE_TEST_HTTP2_FETCH_MARKER:-/dev/null}" ]]; then
  printf '%s\\n' "$*" >"$FORGE_TEST_HTTP2_FETCH_MARKER"
  echo 'fatal: unable to access remote: HTTP/2 framing layer' >&2
  exit 1
fi
if contains_arg fetch "$@" && contains_arg http.version=HTTP/1.1 "$@"; then
  printf '%s\\n' "$*" >"${FORGE_TEST_HTTP1_FETCH_MARKER:?missing HTTP/1.1 fetch marker}"
fi
if contains_arg ls-remote "$@" && [[ -n "${FORGE_TEST_LS_REMOTE_MARKER:-}" ]]; then
  printf '%s\n' "$*" >"$FORGE_TEST_LS_REMOTE_MARKER"
fi
if contains_arg ls-remote "$@" && is_validation_ref_query "$@" && \
  [[ "${FORGE_TEST_VALIDATION_LS_REMOTE_FAILURE:-}" == 1 ]]; then
  echo 'fatal: simulated validation-ref ls-remote timeout' >&2
  exit 1
fi
if contains_arg push "$@" && is_main_ref_update "$@" && [[ "${FORGE_TEST_PUSH_RACE:-}" == 1 ]] && \
  [[ ! -e "${FORGE_TEST_PUSH_RACE_MARKER:-/dev/null}" ]]; then
  printf '%s\n' "$*" >"$FORGE_TEST_PUSH_RACE_MARKER"
  "$FORGE_TEST_REAL_GIT" -c user.name='Concurrent Writer' -c user.email=writer@example.invalid \
    commit --allow-empty -qm 'test: successor created inside git push'
fi
if contains_arg push "$@" && is_main_ref_update "$@" && contains_arg http.version=HTTP/2 "$@" && \
  [[ "${FORGE_TEST_HTTP2_PUSH_FAILURE:-}" == 1 ]] && \
  [[ ! -e "${FORGE_TEST_HTTP2_PUSH_MARKER:-/dev/null}" ]]; then
  printf '%s\n' "$*" >"$FORGE_TEST_HTTP2_PUSH_MARKER"
  echo 'fatal: unable to access remote: HTTP/2 framing layer' >&2
  exit 1
fi
if contains_arg push "$@" && is_main_ref_update "$@" && contains_arg http.version=HTTP/1.1 "$@"; then
  printf '%s\n' "$*" >"${FORGE_TEST_HTTP1_PUSH_MARKER:?missing HTTP/1.1 marker}"
fi
if contains_arg push "$@" && is_main_ref_update "$@" && [[ "${FORGE_TEST_MAIN_GATE_BYPASS_NOTICE:-}" == 1 ]]; then
  set +e
  "$FORGE_TEST_REAL_GIT" "$@"
  status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    echo 'remote: Bypassed rule violations for refs/heads/main:' >&2
    echo 'remote:' >&2
    echo "remote: - Required status check \"${FORGE_TEST_MAIN_GATE_BYPASS_CHECK_NAME:-Main gate}\" is expected.        " >&2
  fi
  exit "$status"
fi
exec "$FORGE_TEST_REAL_GIT" "$@"
GIT_WRAPPER
chmod +x "$TMP/git-wrapper/git"
expect_failure 'racing Writer at push dispatch' 'main synchronization did not converge' \
  env PATH="$TMP/git-wrapper:$PATH" FORGE_TEST_PUSH_RACE=1 \
  FORGE_TEST_PUSH_RACE_MARKER="$TMP/push-race-marker" \
  FORGE_TEST_REAL_GIT="$(command -v git)" \
  bash scripts/sync-main.sh --check-command "test \"\$FORGE_CHECK_SOURCE_QUALITY_MODE\" = committed"
[[ -f "$TMP/push-race-marker" ]] || fail "push-race fixture did not inject a successor"
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$VALIDATED_BEFORE_PUSH" ]] ||
  fail "unvalidated successor was pushed after the final HEAD check"
[[ "$(git rev-parse HEAD)" != "$VALIDATED_BEFORE_PUSH" ]] ||
  fail "push-race fixture did not advance local HEAD"
# The next invocation validates that successor before allowing publication.
bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null

# A transient HTTP/2 framing failure gets one safe HTTP/1.1 retry. The fixture
# fails before updating the remote, then records the explicit fallback command.
printf 'http2 fallback candidate\n' >pending-http2-fallback.ts
git add pending-http2-fallback.ts
git commit -m 'test: retry framing failure over HTTP/1.1' >/dev/null
rm -f "$TMP/http2-push-marker" "$TMP/http1-push-marker"
# shellcheck disable=SC2016
env PATH="$TMP/git-wrapper:$PATH" FORGE_TEST_HTTP2_PUSH_FAILURE=1 \
  FORGE_TEST_HTTP2_PUSH_MARKER="$TMP/http2-push-marker" \
  FORGE_TEST_HTTP1_PUSH_MARKER="$TMP/http1-push-marker" \
  FORGE_TEST_REAL_GIT="$(command -v git)" \
  bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null
[[ -f "$TMP/http2-push-marker" ]] || fail "HTTP/2 failure was not injected"
[[ -f "$TMP/http1-push-marker" ]] || fail "HTTP/1.1 fallback was not attempted"
[[ "$(git rev-parse HEAD)" == "$(git --git-dir="$BARE" rev-parse main)" ]] ||
  fail "HTTP/1.1 fallback did not publish the exact validated candidate"

# A no-op sync should use the small remote-SHA readback and skip the slow full
# fetch path when origin/main already matches the local tracking ref.
rm -f "$TMP/http2-noop-fetch-marker"
env PATH="$TMP/git-wrapper:$PATH" FORGE_TEST_HTTP2_FETCH_FAILURE=1 \
  FORGE_TEST_HTTP2_FETCH_MARKER="$TMP/http2-noop-fetch-marker" \
  FORGE_TEST_REAL_GIT="$(command -v git)" \
  bash scripts/sync-main.sh >/dev/null
[[ ! -f "$TMP/http2-noop-fetch-marker" ]] ||
  fail "no-op sync attempted a full fetch despite matching remote SHA"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] ||
  fail "no-op sync did not preserve local/remote main equality"

# The exact candidate must receive a real GitHub Actions workflow_dispatch
# check on its temporary tag before the protected main ref can move.
grep -Fq '  workflow_dispatch:' "$ROOT/.github/workflows/ci.yml" ||
  fail "CI workflow must expose workflow_dispatch for pre-push Main gate validation"
printf 'workflow candidate\n' >pending-workflow.ts
git add pending-workflow.ts
git commit -m 'test: validate main candidate through GitHub Actions before push' >/dev/null
cat >"$TMP/fake-gh" <<'GH_WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$FORGE_TEST_GH_MARKER"
if [[ "$1" == api && "$2" == --method && "$3" == POST ]]; then
  endpoint="$4"
  [[ "$endpoint" == repos/moretea-labs/forge/actions/workflows/ci.yml/dispatches ]] || exit 2
  ref="${6#ref=}"
  [[ "$ref" == "$FORGE_TEST_GH_CANDIDATE_TAG" ]] || {
    echo "workflow dispatched for unexpected ref: $ref" >&2
    exit 2
  }
  sha="$(git --git-dir="$FORGE_TEST_BARE_GIT_DIR" rev-parse "refs/tags/$ref")"
  [[ "$sha" == "$FORGE_TEST_GH_CANDIDATE_SHA" ]] || exit 2
  remote_sha="$(git --git-dir="$FORGE_TEST_BARE_GIT_DIR" rev-parse main)"
  [[ "$remote_sha" == "$FORGE_TEST_REMOTE_MAIN_BEFORE_GATE" ]] || {
    echo "main moved before GitHub Actions validation completed" >&2
    exit 2
  }
  run_count="$(cat "$FORGE_TEST_GH_RUN_COUNT_FILE" 2>/dev/null || printf '0')"
  run_count=$((run_count + 1))
  printf '%s\n' "$run_count" >"$FORGE_TEST_GH_RUN_COUNT_FILE"
  printf '%s\n' "$FORGE_TEST_GH_CONCLUSION" >>"$FORGE_TEST_GH_CONCLUSION_FILE"
  printf '%s\n' "$FORGE_TEST_GH_APP_ID" >>"$FORGE_TEST_GH_APP_ID_FILE"
  printf 'dispatched %s %s\n' "$ref" "$sha" >>"$FORGE_TEST_GH_DISPATCH_MARKER"
  exit 0
fi
[[ "$1" == api ]] || {
  echo "unexpected GitHub CLI command: $*" >&2
  exit 2
}
endpoint="$2"
if [[ "$endpoint" == *actions/workflows/ci.yml/runs* && "$(printenv FORGE_TEST_GH_READ_EOF_ONCE || printf '0')" == 1 ]]; then
  read_eof_marker="$(printenv FORGE_TEST_GH_READ_EOF_MARKER || true)"
  if [[ -n "$read_eof_marker" && ! -e "$read_eof_marker" ]]; then
    touch "$read_eof_marker"
    echo 'Get "https://api.github.com/repos/moretea-labs/forge/actions/workflows/ci.yml/runs": EOF' >&2
    exit 1
  fi
fi
case "$endpoint" in
  repos/moretea-labs/forge/git/matching-refs/tags/forge-validation/)
    git --git-dir="$FORGE_TEST_BARE_GIT_DIR" for-each-ref --format='%(objectname)%09%(refname)' refs/tags/forge-validation/
    ;;
  repos/moretea-labs/forge/git/ref/tags/forge-validation/*)
    tag="${endpoint#repos/moretea-labs/forge/git/ref/tags/}"
    if sha="$(git --git-dir="$FORGE_TEST_BARE_GIT_DIR" rev-parse "refs/tags/$tag" 2>/dev/null)"; then
      printf '%s\n' "$sha"
    else
      echo 'gh: Not Found (HTTP 404)' >&2
      exit 1
    fi
    ;;
  *actions/workflows/ci.yml/runs*)
    run_count="$(cat "$FORGE_TEST_GH_RUN_COUNT_FILE" 2>/dev/null || printf '0')"
    if [[ "$run_count" -eq 0 ]]; then
      printf '{"workflow_runs":[]}\n'
      exit 0
    fi
    poll_count="$(cat "$FORGE_TEST_GH_POLL_COUNT_FILE" 2>/dev/null || printf '0')"
    poll_count=$((poll_count + 1))
    printf '%s\n' "$poll_count" >"$FORGE_TEST_GH_POLL_COUNT_FILE"
    run_status=completed
    run_conclusion="$(tail -n 1 "$FORGE_TEST_GH_CONCLUSION_FILE")"
    pending_polls="${FORGE_TEST_GH_PENDING_POLLS:-${FORGE_TEST_GH_PENDING_FIRST:-0}}"
    if [[ "$poll_count" -le "$pending_polls" ]]; then
      run_status=in_progress
      run_conclusion=""
    fi
    suite_id=$((1000 + run_count))
    if [[ -n "$run_conclusion" ]]; then
      conclusion_json="\"$run_conclusion\""
    else
      conclusion_json=null
    fi
    printf '{"workflow_runs":[{"id":%s,"run_number":%s,"head_sha":"%s","head_branch":"%s","event":"workflow_dispatch","status":"%s","conclusion":%s,"check_suite_id":%s}]}\n' \
      "$run_count" "$run_count" "$FORGE_TEST_GH_CANDIDATE_SHA" "$FORGE_TEST_GH_CANDIDATE_TAG" "$run_status" "$conclusion_json" "$suite_id"
    ;;
  *check-suites/*/check-runs*)
    suite_id="$(printf '%s' "$endpoint" | sed -E 's#.*check-suites/([0-9]+)/check-runs.*#\1#')"
    run_number=$((suite_id - 1000))
    [[ "$run_number" -gt 0 ]] || exit 2
    run_conclusion="$(tail -n 1 "$FORGE_TEST_GH_CONCLUSION_FILE")"
    run_app_id="$(tail -n 1 "$FORGE_TEST_GH_APP_ID_FILE")"
    printf '{"check_runs":[{"name":"Main gate","status":"completed","conclusion":"%s","app":{"id":%s,"slug":"github-actions"}}]}\n' \
      "$run_conclusion" "$run_app_id"
    ;;
  *statuses*)
    echo "custom commit statuses are forbidden" >&2
    exit 2
    ;;
  *)
    echo "unexpected GitHub API path: $endpoint" >&2
    exit 2
    ;;
esac
GH_WRAPPER
chmod +x "$TMP/fake-gh"
GATE_SUCCESS_SHA="$(git rev-parse HEAD)"
GATE_SUCCESS_TAG="forge-validation/$GATE_SUCCESS_SHA"
GATE_SUCCESS_REMOTE_BASE="$(git --git-dir="$BARE" rev-parse main)"
rm -f "$TMP/github-actions-marker" "$TMP/github-actions-dispatches" "$TMP/github-actions-run-count" "$TMP/github-actions-poll-count" "$TMP/github-actions-read-eof"
# shellcheck disable=SC2016
env PATH="$TMP/git-wrapper:$PATH" \
  FORGE_TEST_VALIDATION_LS_REMOTE_FAILURE=1 \
  FORGE_TEST_MAIN_GATE_BYPASS_NOTICE=1 \
  FORGE_TEST_MAIN_GATE_BYPASS_CHECK_NAME='Main gate' \
  FORGE_TEST_REAL_GIT="$(command -v git)" \
  FORGE_GH_BIN="$TMP/fake-gh" \
  FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_CHECK_NAME='Fake gate' \
  FORGE_MAIN_GATE_APP_ID=99999 \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 \
  FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" \
  FORGE_TEST_GH_CANDIDATE_SHA="$GATE_SUCCESS_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$GATE_SUCCESS_TAG" \
  FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$GATE_SUCCESS_REMOTE_BASE" \
  FORGE_TEST_GH_CONCLUSION=success \
  FORGE_TEST_GH_APP_ID=15368 \
  FORGE_TEST_GH_PENDING_FIRST=1 \
  FORGE_TEST_GH_READ_EOF_ONCE=1 \
  FORGE_TEST_GH_READ_EOF_MARKER="$TMP/github-actions-read-eof" \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-app-ids" \
  bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$(git rev-parse HEAD)" ]] ||
  fail "candidate was pushed without first completing GitHub Actions Main gate"
[[ "$(cat "$TMP/github-actions-poll-count")" -ge 2 ]] ||
  fail "sync-main did not wait for the in-progress GitHub Actions run"
[[ -f "$TMP/github-actions-read-eof" ]] ||
  fail "GitHub Actions transient EOF was not injected"
[[ "$(cat "$TMP/github-actions-run-count")" == 1 ]] ||
  fail "read-only GitHub API retry duplicated the workflow dispatch"
grep -Fq "api --method POST repos/moretea-labs/forge/actions/workflows/ci.yml/dispatches -f ref=$GATE_SUCCESS_TAG" "$TMP/github-actions-marker" ||
  fail "exact candidate tag was not dispatched through the Actions REST API"
grep -Fq 'check-suites/' "$TMP/github-actions-marker" ||
  fail "GitHub Actions check suite was not read back"
grep -Fq 'api repos/moretea-labs/forge/git/matching-refs/tags/forge-validation/' "$TMP/github-actions-marker" ||
  fail "validation-ref listing did not fall back to GitHub API"
grep -Fq "api repos/moretea-labs/forge/git/ref/tags/forge-validation/$GATE_SUCCESS_SHA --jq .object.sha" "$TMP/github-actions-marker" ||
  fail "exact validation-ref readback did not fall back to GitHub API"
if grep -Fq '/statuses/' "$TMP/github-actions-marker"; then
  fail "sync-main attempted to publish a synthetic commit status"
fi
if git --git-dir="$BARE" show-ref --verify --quiet "refs/tags/$GATE_SUCCESS_TAG"; then
  fail "temporary validation tag remained after successful main publication"
fi

# A previously successful exact-candidate check is reused without another dispatch.
printf 'gate reuse candidate\n' >gate-reuse.txt
git add gate-reuse.txt
git commit -m 'test: reuse successful main gate' >/dev/null
GATE_REUSE_SHA="$(git rev-parse HEAD)"
GATE_REUSE_TAG="forge-validation/$GATE_REUSE_SHA"
GATE_REUSE_REMOTE_BASE="$(git --git-dir="$BARE" rev-parse main)"
printf '1\n' >"$TMP/github-actions-reuse-run-count"
printf '0\n' >"$TMP/github-actions-reuse-poll-count"
printf 'success\n' >"$TMP/github-actions-reuse-conclusions"
printf '15368\n' >"$TMP/github-actions-reuse-app-ids"
rm -f "$TMP/github-actions-reuse-marker" "$TMP/github-actions-reuse-dispatches"
# shellcheck disable=SC2016
env FORGE_GH_BIN="$TMP/fake-gh" \
  FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_CHECK_NAME='Main gate' \
  FORGE_MAIN_GATE_APP_ID=15368 \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 \
  FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" \
  FORGE_TEST_GH_CANDIDATE_SHA="$GATE_REUSE_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$GATE_REUSE_TAG" \
  FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$GATE_REUSE_REMOTE_BASE" \
  FORGE_TEST_GH_CONCLUSION=success \
  FORGE_TEST_GH_APP_ID=15368 \
  FORGE_TEST_GH_PENDING_FIRST=0 \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-reuse-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-reuse-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-reuse-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-reuse-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-reuse-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-reuse-app-ids" \
  FORGE_TEST_LOCAL_GATE_MARKER="$TMP/github-actions-reuse-local-gate" \
  bash scripts/sync-main.sh --check-command 'printf "unexpected local gate\n" >"$FORGE_TEST_LOCAL_GATE_MARKER"; exit 97' >/dev/null
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$GATE_REUSE_SHA" ]] ||
  fail "previous successful exact-candidate check was not reused to publish main"
[[ ! -f "$TMP/github-actions-reuse-local-gate" ]] ||
  fail "sync-main reran the local committed Gate despite an exact successful required-app Main gate"
if grep -Fq 'api --method POST' "$TMP/github-actions-reuse-marker"; then
  fail "sync-main dispatched a duplicate workflow despite an existing successful check"
fi
if [[ -f "$TMP/github-actions-reuse-dispatches" ]]; then
  fail "sync-main emitted a duplicate workflow dispatch for an already validated candidate"
fi

# An already-running exact candidate check is attached and awaited before any
# duplicate local committed Gate can start.
printf 'gate pending reuse candidate
' >gate-pending-reuse.txt
git add gate-pending-reuse.txt
git commit -m 'test: attach pending exact main gate' >/dev/null
GATE_PENDING_SHA="$(git rev-parse HEAD)"
GATE_PENDING_TAG="forge-validation/$GATE_PENDING_SHA"
GATE_PENDING_REMOTE_BASE="$(git --git-dir="$BARE" rev-parse main)"
git push origin "$GATE_PENDING_SHA:refs/tags/$GATE_PENDING_TAG" >/dev/null
printf '1
' >"$TMP/github-actions-pending-reuse-run-count"
printf '0
' >"$TMP/github-actions-pending-reuse-poll-count"
printf 'success
' >"$TMP/github-actions-pending-reuse-conclusions"
printf '15368
' >"$TMP/github-actions-pending-reuse-app-ids"
rm -f "$TMP/github-actions-pending-reuse-marker" "$TMP/github-actions-pending-reuse-dispatches" "$TMP/github-actions-pending-reuse-local-gate"
# shellcheck disable=SC2016
env FORGE_GH_BIN="$TMP/fake-gh" FORGE_GITHUB_REPOSITORY=moretea-labs/forge FORGE_MAIN_GATE_CHECK_NAME='Main gate' FORGE_MAIN_GATE_APP_ID=15368 FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 FORGE_MAIN_GATE_POLL_SECONDS=0 FORGE_TEST_BARE_GIT_DIR="$BARE" FORGE_TEST_GH_CANDIDATE_SHA="$GATE_PENDING_SHA" FORGE_TEST_GH_CANDIDATE_TAG="$GATE_PENDING_TAG" FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$GATE_PENDING_REMOTE_BASE" FORGE_TEST_GH_CONCLUSION=success FORGE_TEST_GH_APP_ID=15368 FORGE_TEST_GH_PENDING_FIRST=0 FORGE_TEST_GH_PENDING_POLLS=2 FORGE_TEST_GH_MARKER="$TMP/github-actions-pending-reuse-marker" FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-pending-reuse-dispatches" FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-pending-reuse-run-count" FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-pending-reuse-poll-count" FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-pending-reuse-conclusions" FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-pending-reuse-app-ids" FORGE_TEST_LOCAL_GATE_MARKER="$TMP/github-actions-pending-reuse-local-gate" bash scripts/sync-main.sh --check-command 'printf "unexpected local gate
" >"$FORGE_TEST_LOCAL_GATE_MARKER"; exit 97' >/dev/null
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$GATE_PENDING_SHA" ]] ||
  fail "in-progress exact-candidate check was not reused to publish main"
[[ ! -f "$TMP/github-actions-pending-reuse-local-gate" ]] ||
  fail "sync-main reran the local committed Gate while an exact Main gate was already in progress"
[[ "$(cat "$TMP/github-actions-pending-reuse-poll-count")" -ge 3 ]] ||
  fail "sync-main did not attach to and await the in-progress exact Main gate"
if [[ -f "$TMP/github-actions-pending-reuse-dispatches" ]]; then
  fail "sync-main dispatched a duplicate workflow while an exact Main gate was already in progress"
fi

# A failed GitHub Actions run blocks main and preserves its exact validation tag.
printf 'workflow failure candidate\n' >pending-workflow-failure.ts
git add pending-workflow-failure.ts
git commit -m 'test: block main publication when GitHub Actions fails' >/dev/null
FAILED_GATE_SHA="$(git rev-parse HEAD)"
FAILED_GATE_TAG="forge-validation/$FAILED_GATE_SHA"
REMOTE_BEFORE_GATE_FAILURE="$(git --git-dir="$BARE" rev-parse main)"
rm -f "$TMP/github-actions-failure-run-count" "$TMP/github-actions-failure-poll-count"
# shellcheck disable=SC2016
expect_failure 'failed GitHub Actions Main gate' 'conclusion=failure' \
  env FORGE_GH_BIN="$TMP/fake-gh" \
  FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_CHECK_NAME='Main gate' \
  FORGE_MAIN_GATE_APP_ID=15368 \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 \
  FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" \
  FORGE_TEST_GH_CANDIDATE_SHA="$FAILED_GATE_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$FAILED_GATE_TAG" \
  FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$REMOTE_BEFORE_GATE_FAILURE" \
  FORGE_TEST_GH_CONCLUSION=failure \
  FORGE_TEST_GH_APP_ID=15368 \
  FORGE_TEST_GH_PENDING_FIRST=0 \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-failure-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-failure-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-failure-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-failure-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-failure-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-failure-app-ids" \
  bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed'
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$REMOTE_BEFORE_GATE_FAILURE" ]] ||
  fail "main moved despite a failed GitHub Actions Main gate"
[[ "$(git --git-dir="$BARE" rev-parse "refs/tags/$FAILED_GATE_TAG")" == "$FAILED_GATE_SHA" ]] ||
  fail "failed GitHub Actions run did not preserve its validation tag"

# A scheduled sync must not revalidate or redispatch a known failed tree.
# shellcheck disable=SC2016
expect_failure 'known failed candidate is not automatically retried' 'previously failed Main gate' \
  env FORGE_GH_BIN="$TMP/fake-gh" FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" FORGE_TEST_GH_CANDIDATE_SHA="$FAILED_GATE_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$FAILED_GATE_TAG" FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$REMOTE_BEFORE_GATE_FAILURE" \
  FORGE_TEST_GH_CONCLUSION=failure FORGE_TEST_GH_APP_ID=15368 \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-failure-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-failure-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-failure-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-failure-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-failure-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-failure-app-ids" \
  FORGE_TEST_LOCAL_GATE_MARKER="$TMP/github-actions-failure-local-gate" \
  bash scripts/sync-main.sh --check-command 'printf "unexpected local gate\n" >"$FORGE_TEST_LOCAL_GATE_MARKER"; exit 97'
[[ ! -e "$TMP/github-actions-failure-local-gate" ]] || fail "known failed candidate reran local validation"
[[ "$(cat "$TMP/github-actions-failure-run-count")" == 1 ]] || fail "known failed candidate was redispatched"

# A successful workflow run from the wrong GitHub App is not a required check.
WRONG_APP_SHA="$FAILED_GATE_SHA"
WRONG_APP_TAG="$FAILED_GATE_TAG"
REMOTE_BEFORE_WRONG_APP="$REMOTE_BEFORE_GATE_FAILURE"
rm -f "$TMP/github-actions-wrong-app-run-count" "$TMP/github-actions-wrong-app-poll-count"
# shellcheck disable=SC2016
expect_failure 'wrong GitHub App identity' 'from GitHub Actions app 15368' \
  env FORGE_GH_BIN="$TMP/fake-gh" \
  FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_CHECK_NAME='Main gate' \
  FORGE_MAIN_GATE_APP_ID=15368 \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 \
  FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" \
  FORGE_TEST_GH_CANDIDATE_SHA="$WRONG_APP_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$WRONG_APP_TAG" \
  FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$REMOTE_BEFORE_WRONG_APP" \
  FORGE_TEST_GH_CONCLUSION=success \
  FORGE_TEST_GH_APP_ID=99999 \
  FORGE_TEST_GH_PENDING_FIRST=0 \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-wrong-app-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-wrong-app-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-wrong-app-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-wrong-app-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-wrong-app-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-wrong-app-app-ids" \
  bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed'
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$REMOTE_BEFORE_WRONG_APP" ]] ||
  fail "main moved despite a Main gate check from the wrong GitHub App"
[[ "$(git --git-dir="$BARE" rev-parse "refs/tags/$WRONG_APP_TAG")" == "$WRONG_APP_SHA" ]] ||
  fail "wrong-App Main gate failure did not preserve its validation tag"

# Retrying a previously failed candidate dispatches a fresh run and publishes
# only after the new run has succeeded under the required GitHub Actions app.
rm -f "$TMP/github-actions-failure-poll-count"
# shellcheck disable=SC2016
env FORGE_GH_BIN="$TMP/fake-gh" \
  FORGE_GITHUB_REPOSITORY=moretea-labs/forge \
  FORGE_MAIN_GATE_CHECK_NAME='Main gate' \
  FORGE_MAIN_GATE_APP_ID=15368 \
  FORGE_MAIN_GATE_TIMEOUT_SECONDS=5 \
  FORGE_MAIN_GATE_POLL_SECONDS=0 \
  FORGE_TEST_BARE_GIT_DIR="$BARE" \
  FORGE_TEST_GH_CANDIDATE_SHA="$FAILED_GATE_SHA" \
  FORGE_TEST_GH_CANDIDATE_TAG="$FAILED_GATE_TAG" \
  FORGE_TEST_REMOTE_MAIN_BEFORE_GATE="$REMOTE_BEFORE_GATE_FAILURE" \
  FORGE_TEST_GH_CONCLUSION=success \
  FORGE_TEST_GH_APP_ID=15368 \
  FORGE_TEST_GH_PENDING_FIRST=0 \
  FORGE_TEST_GH_MARKER="$TMP/github-actions-retry-marker" \
  FORGE_TEST_GH_DISPATCH_MARKER="$TMP/github-actions-retry-dispatches" \
  FORGE_TEST_GH_RUN_COUNT_FILE="$TMP/github-actions-failure-run-count" \
  FORGE_TEST_GH_POLL_COUNT_FILE="$TMP/github-actions-failure-poll-count" \
  FORGE_TEST_GH_CONCLUSION_FILE="$TMP/github-actions-failure-conclusions" \
  FORGE_TEST_GH_APP_ID_FILE="$TMP/github-actions-failure-app-ids" \
  bash scripts/sync-main.sh --retry-failed-check --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed' >/dev/null
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$FAILED_GATE_SHA" ]] ||
  fail "successful retry did not publish the previously failed candidate"
if git --git-dir="$BARE" show-ref --verify --quiet "refs/tags/$FAILED_GATE_TAG"; then
  fail "temporary validation tag remained after successful retry"
fi
[[ "$(cat "$TMP/github-actions-failure-run-count")" -eq 2 ]] ||
  fail "retry did not dispatch a fresh GitHub Actions workflow run"

# A remote-only fast-forward is synchronized without touching unrelated dirt.
git clone "$BARE" "$OTHER" >/dev/null 2>&1
cd "$OTHER"
git config user.name "Forge Sync Test"
git config user.email "forge-sync-test@example.invalid"
printf 'remote advance\n' >remote.txt
git add remote.txt
git commit -m 'test: remote advance' >/dev/null
git push origin main >/dev/null 2>&1
cd "$WORK"
printf 'local scratch\n' >scratch.txt
rm -f "$TMP/http2-fetch-marker" "$TMP/http1-fetch-marker"
# shellcheck disable=SC2016
env PATH="$TMP/git-wrapper:$PATH" FORGE_GIT_HTTP_PROXY=http://127.0.0.1:17890 \
  FORGE_TEST_HTTP2_FETCH_FAILURE=1 \
  FORGE_TEST_HTTP2_FETCH_MARKER="$TMP/http2-fetch-marker" \
  FORGE_TEST_HTTP1_FETCH_MARKER="$TMP/http1-fetch-marker" \
  FORGE_TEST_REAL_GIT="$(command -v git)" \
  bash scripts/sync-main.sh >/dev/null
[[ -f "$TMP/http2-fetch-marker" ]] || fail "HTTP/2 fetch failure was not injected"
[[ -f "$TMP/http1-fetch-marker" ]] || fail "HTTP/1.1 fetch fallback was not attempted"
grep -Fq 'http.proxy=http://127.0.0.1:17890' "$TMP/http1-fetch-marker" ||
  fail "Git fetch did not receive the configured HTTP proxy"
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || fail "remote-only update was not fast-forwarded"
[[ -f scratch.txt ]] || fail "fast-forward discarded unrelated local dirt"

# A remote validation tag may point at a failed/diverged commit object that
# canonical main has never fetched. Cleanup must preserve it without emitting
# a merge-base fatal diagnostic.
REMOTE_ONLY_TREE="$(git --git-dir="$BARE" rev-parse 'main^{tree}')"
REMOTE_ONLY_SHA="$(
  env GIT_AUTHOR_NAME='Forge Sync Test' GIT_AUTHOR_EMAIL='forge-sync-test@example.invalid' GIT_COMMITTER_NAME='Forge Sync Test' GIT_COMMITTER_EMAIL='forge-sync-test@example.invalid' git --git-dir="$BARE" commit-tree "$REMOTE_ONLY_TREE" -m 'test: remote-only failed validation candidate'
)"
REMOTE_ONLY_TAG="forge-validation/$REMOTE_ONLY_SHA"
git --git-dir="$BARE" update-ref "refs/tags/$REMOTE_ONLY_TAG" "$REMOTE_ONLY_SHA"
if git cat-file -e "$REMOTE_ONLY_SHA^{commit}" 2>/dev/null; then
  fail "remote-only validation candidate unexpectedly exists in the canonical checkout"
fi
bash scripts/sync-main.sh >/dev/null 2>"$TMP/remote-only-validation-cleanup.err"
if grep -Fq 'Not a valid commit name' "$TMP/remote-only-validation-cleanup.err"; then
  cat "$TMP/remote-only-validation-cleanup.err" >&2
  fail "cleanup emitted a fatal merge-base diagnostic for an unfetched validation candidate"
fi
[[ "$(git --git-dir="$BARE" rev-parse "refs/tags/$REMOTE_ONLY_TAG")" == "$REMOTE_ONLY_SHA" ]] ||
  fail "cleanup deleted an unfetched validation candidate that was not proven merged"

# The canonical main checkout may be a linked worktree, provided it is the
# only worktree attached to main.
BARE_CLONE="$TMP/canonical.git"
LINKED_MAIN="$TMP/linked-main"
git clone --bare "$BARE" "$BARE_CLONE" >/dev/null 2>&1
git --git-dir="$BARE_CLONE" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git --git-dir="$BARE_CLONE" fetch origin refs/heads/main:refs/remotes/origin/main >/dev/null 2>&1
git --git-dir="$BARE_CLONE" worktree add "$LINKED_MAIN" main >/dev/null 2>&1
mkdir -p "$LINKED_MAIN/scripts"
cp "$ROOT/scripts/sync-main.sh" "$LINKED_MAIN/scripts/sync-main.sh"
chmod +x "$LINKED_MAIN/scripts/sync-main.sh"
rm -f "$TMP/dry-run-ls-remote-marker"
(
  cd "$LINKED_MAIN" &&
    env PATH="$TMP/git-wrapper:$PATH" \
      FORGE_GIT_HTTP_PROXY=http://127.0.0.1:17890 \
      FORGE_TEST_LS_REMOTE_MARKER="$TMP/dry-run-ls-remote-marker" \
      FORGE_TEST_REAL_GIT="$(command -v git)" \
      bash scripts/sync-main.sh --dry-run >/dev/null
)
[[ -f "$TMP/dry-run-ls-remote-marker" ]] || fail "dry-run did not use the bounded remote-SHA read path"
grep -Fq 'http.proxy=http://127.0.0.1:17890' "$TMP/dry-run-ls-remote-marker" ||
  fail "dry-run remote-SHA read did not receive the configured HTTP proxy"
grep -Fq 'http.version=HTTP/1.1' "$TMP/dry-run-ls-remote-marker" ||
  fail "dry-run remote-SHA read did not use the bounded HTTP/1.1 probe contract"

# Existing merge commits are preserved as-is and pushed with a normal
# fast-forward. Unrelated dirty Writer changes stay outside that commit.
git restore -- unrelated.txt owned.txt
rm -f scratch.txt
printf 'writer-owned dirty\n' >writer-unrelated.txt
printf 'local commit\n' >local-only.txt
git add local-only.txt
git commit -m 'test: local divergent commit' >/dev/null
cd "$OTHER"
printf 'remote divergent\n' >remote-only.txt
git add remote-only.txt
git commit -m 'test: remote divergent commit' >/dev/null
git push origin main >/dev/null 2>&1
cd "$WORK"
git fetch origin refs/heads/main:refs/remotes/origin/main >/dev/null 2>&1
git merge --no-edit --no-ff origin/main >/dev/null
LOCAL_MERGED_HEAD="$(git rev-parse HEAD)"
REMOTE_BEFORE_MERGE="$(git --git-dir="$BARE" rev-parse main)"
bash scripts/sync-main.sh --check-command true >/dev/null
[[ "$(git rev-parse HEAD)" == "$LOCAL_MERGED_HEAD" ]] || fail "existing merge commit was rewritten"
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$LOCAL_MERGED_HEAD" ]] || fail "existing merge commit was not published as a normal fast-forward"
git merge-base --is-ancestor "$REMOTE_BEFORE_MERGE" HEAD || fail "remote history was not preserved as a merge parent"
[[ "$(git rev-list --parents -n 1 HEAD | awk '{print NF}')" -eq 3 ]] || fail "existing merge commit was flattened or lost"
[[ "$(git --git-dir="$BARE" show main:local-only.txt)" == 'local commit' ]] || fail "local divergent commit was lost"
[[ "$(git --git-dir="$BARE" show main:remote-only.txt)" == 'remote divergent' ]] || fail "remote divergent commit was lost"
[[ "$(cat writer-unrelated.txt)" == 'writer-owned dirty' ]] || fail "unrelated dirty Writer changes were lost"
git ls-files --error-unmatch writer-unrelated.txt >/dev/null 2>&1 && fail "unrelated dirty Writer file was included in the merge commit"
rm -f writer-unrelated.txt

# Divergent local/remote histories merge in place without rewriting either
# side. Non-overlapping dirty and untracked work remains outside the merge.
printf 'local divergence\n' >sync-local-divergence.ts
git add sync-local-divergence.ts
git commit -m 'test: local divergent main commit' >/dev/null
LOCAL_DIVERGENCE_SHA="$(git rev-parse HEAD)"
cd "$OTHER"
git fetch origin refs/heads/main:refs/remotes/origin/main >/dev/null 2>&1
git merge --ff-only origin/main >/dev/null
printf 'remote divergence\n' >sync-remote-divergence.ts
git add sync-remote-divergence.ts
git commit -m 'test: remote divergent main commit' >/dev/null
REMOTE_DIVERGENCE_SHA="$(git rev-parse HEAD)"
git push origin main >/dev/null 2>&1
cd "$WORK"
printf 'preserve this unstaged Writer change\n' >unrelated.txt
printf 'preserve this untracked Writer file\n' >sync-preserved-untracked.txt
git fetch origin refs/heads/main:refs/remotes/origin/main >/dev/null 2>&1
HEAD_BEFORE_DRY_RUN="$(git rev-parse HEAD)"
bash scripts/sync-main.sh --dry-run >"$TMP/divergence-dry-run.out" 2>&1
grep -Fq 'would merge 1 local and 1 remote commit(s) in place' "$TMP/divergence-dry-run.out" ||
  fail "divergent dry-run did not describe the non-rewriting merge"
[[ "$(git rev-parse HEAD)" == "$HEAD_BEFORE_DRY_RUN" ]] || fail "divergent dry-run changed local main"
[[ ! -e "$(git rev-parse --git-path MERGE_HEAD)" ]] || fail "divergent dry-run left a merge in progress"
bash scripts/sync-main.sh --check-command 'test "$FORGE_CHECK_SOURCE_QUALITY_MODE" = committed && test "$TEST_BASE_REF" = origin/main && git merge-base --is-ancestor origin/main HEAD && test -f sync-local-divergence.ts && test -f sync-remote-divergence.ts' >/dev/null
[[ "$(git rev-parse HEAD)" == "$(git --git-dir="$BARE" rev-parse main)" ]] || fail "non-rewriting divergent merge did not publish as a normal fast-forward"
git merge-base --is-ancestor "$LOCAL_DIVERGENCE_SHA" HEAD || fail "local divergent history was rewritten or lost"
git merge-base --is-ancestor "$REMOTE_DIVERGENCE_SHA" HEAD || fail "remote divergent history was rewritten or lost"
[[ "$(git rev-list --parents -n 1 HEAD | awk '{print NF}')" -eq 3 ]] || fail "divergent reconciliation did not preserve both parents"
[[ "$(git --git-dir="$BARE" show main:sync-local-divergence.ts)" == 'local divergence' ]] || fail "local divergent source was not published"
[[ "$(git --git-dir="$BARE" show main:sync-remote-divergence.ts)" == 'remote divergence' ]] || fail "remote divergent source was not published"
[[ "$(cat unrelated.txt)" == 'preserve this unstaged Writer change' ]] || fail "non-overlapping unstaged Writer change was lost"
git diff --quiet -- unrelated.txt && fail "non-overlapping unstaged Writer change was staged or discarded"
[[ "$(cat sync-preserved-untracked.txt)" == 'preserve this untracked Writer file' ]] || fail "untracked Writer file was lost"
git ls-files --error-unmatch sync-preserved-untracked.txt >/dev/null 2>&1 && fail "untracked Writer file was unexpectedly staged"

# Conflicting histories remain untouched and are reported for manual resolution.
printf 'local conflict\n' >conflict.txt
git add conflict.txt
git commit -m 'test: local conflicting commit' >/dev/null
LOCAL_BEFORE="$(git rev-parse HEAD)"
cd "$OTHER"
git fetch origin refs/heads/main:refs/remotes/origin/main >/dev/null 2>&1
git merge --ff-only origin/main >/dev/null
printf 'remote conflict\n' >conflict.txt
git add conflict.txt
git commit -m 'test: remote conflicting commit' >/dev/null
git push origin main >/dev/null 2>&1
REMOTE_BEFORE="$(git --git-dir="$BARE" rev-parse main)"
cd "$WORK"
printf '%s\n' 'preserve during merge conflict' >conflict-preserved.txt
expect_failure 'conflicting divergence' 'main reconciliation merge failed' bash scripts/sync-main.sh
[[ "$(git rev-parse HEAD)" == "$LOCAL_BEFORE" ]] || fail "conflicting divergence rewrote local main"
[[ "$(git rev-parse origin/main)" == "$REMOTE_BEFORE" ]] || fail "conflicting divergence changed the remote tracking ref"
[[ ! -e "$(git rev-parse --git-path MERGE_HEAD)" ]] || fail "conflicting divergence left an active merge state"
[[ "$(cat conflict-preserved.txt)" == 'preserve during merge conflict' ]] || fail "merge abort lost unrelated dirty work"
git ls-files --error-unmatch conflict-preserved.txt >/dev/null 2>&1 && fail "merge abort staged unrelated untracked work"
[[ "$(cat unrelated.txt)" == 'preserve this unstaged Writer change' ]] || fail "merge abort lost unrelated tracked dirty work"
git diff --quiet -- unrelated.txt && fail "merge abort staged or discarded unrelated tracked dirty work"

# A protected GitHub main that requires linear history must reject divergent
# histories before creating a merge commit or changing either ref.
cat >"$TMP/fake-linear-history-gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api && "$2" == "repos/moretea-labs/forge/branches/main/protection" ]] || {
  echo "unexpected GitHub API request: $*" >&2
  exit 2
}
printf '{"required_linear_history":{"enabled":true}}\n'
GH
chmod +x "$TMP/fake-linear-history-gh"
LOCAL_BEFORE_LINEAR_GUARD="$(git rev-parse HEAD)"
REMOTE_BEFORE_LINEAR_GUARD="$(git --git-dir="$BARE" rev-parse main)"
expect_failure 'protected linear-history divergence' 'required_linear_history=true' \
  env FORGE_GITHUB_REPOSITORY=moretea-labs/forge FORGE_GH_BIN="$TMP/fake-linear-history-gh" \
  bash scripts/sync-main.sh
[[ "$(git rev-parse HEAD)" == "$LOCAL_BEFORE_LINEAR_GUARD" ]] || fail "linear-history preflight changed local main"
[[ "$(git --git-dir="$BARE" rev-parse main)" == "$REMOTE_BEFORE_LINEAR_GUARD" ]] || fail "linear-history preflight changed remote main"
[[ ! -e "$(git rev-parse --git-path MERGE_HEAD)" ]] || fail "linear-history preflight created a merge state"

# Non-main source branches and actual selected-path index overlap are rejected.
# Unrelated staged entries are intentionally supported and covered above.
git switch -c forbidden-feature >/dev/null
expect_failure 'non-main branch' 'must run from the canonical main checkout' bash scripts/sync-main.sh

git switch main >/dev/null
printf 'staged selected path\n' >owned.txt
git add owned.txt
expect_failure 'selected-path staged index' 'selected paths already contain staged/index changes' bash scripts/sync-main.sh --commit --message 'test: reject selected staged overlap' --check-command true --path owned.txt

# Legacy task worktree and PR delivery entry points must fail closed.
expect_failure 'legacy worktree start' 'branch/worktree creation is disabled' bash "$ROOT/scripts/contract-worktree.sh" start
expect_failure 'legacy worktree finish' 'branch-based finish/merge is disabled' bash "$ROOT/scripts/contract-worktree.sh" finish
expect_failure 'legacy PR delivery' 'PR-based delivery is disabled' bash "$ROOT/scripts/ship-worktrees.sh" --ready
expect_failure 'legacy branch merge delivery' 'branch-based delivery is disabled' bash "$ROOT/scripts/ship-worktrees.sh" --local-merge

printf '[test-sync-main] PASS\n'
