#!/usr/bin/env python3
"""Forge Client (SwiftUI/macOS) & Runtime (TypeScript) performance/concurrency ratchet gate.

Fast (<1s, 0-Simulator) static ratchet scanning:
  A. apps/desktop-native/Sources/**/*.swift:
     1. GIANT_WORKSPACE_OBSERVE: views directly observing NativeWorkspace via @ObservedObject/@EnvironmentObject
     2. UNBOUNDED_ANIMATION_MODIFIER: .animation(...) without explicit value: parameter
     3. FOREACH_INDICES_DYNAMIC: ForEach(...indices) dynamic identity churn
     4. UNSTRUCTURED_TASK_IN_BODY: unstructured Task { } spawned directly inside View.body
     5. MAIN_THREAD_BLOCKING_CALL: DispatchSemaphore, Thread.sleep, usleep, waitUntilExit in UI views
     6. NON_PRIVATE_VIEW_STATE: @State / @FocusState declared without private access
  B. src/runtime/**/*.ts:
     7. SYNC_CHILD_PROCESS_IN_RUNTIME: execFileSync / execSync / spawnSync blocking the event loop

Ratchet policy:
  - Per-file, per-rule counts are baselined in scripts/perf_hygiene_baseline.json.
  - Any increase above baseline OR any violation in a new file FAILS the gate.
  - Run `--update-baseline` after reducing debt to lock in improvements.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SWIFT_ROOT = ROOT / "apps" / "desktop-native" / "Sources"
TS_RUNTIME_ROOT = ROOT / "src" / "runtime"
BASELINE_PATH = ROOT / "scripts" / "perf_hygiene_baseline.json"

RULES = (
    "GIANT_WORKSPACE_OBSERVE",
    "UNBOUNDED_ANIMATION_MODIFIER",
    "FOREACH_INDICES_DYNAMIC",
    "UNSTRUCTURED_TASK_IN_BODY",
    "MAIN_THREAD_BLOCKING_CALL",
    "NON_PRIVATE_VIEW_STATE",
    "SYNC_CHILD_PROCESS_IN_RUNTIME",
)

RE_GIANT_WORKSPACE = re.compile(r"@(?:ObservedObject|EnvironmentObject)\b[^\n]*\bNativeWorkspace\b")
RE_ANIMATION_OPEN = re.compile(r"\.animation\s*\(")
RE_ANIMATION_BOUND = re.compile(r"^\s*(?:value|body)\s*:")
RE_FOREACH_INDICES = re.compile(r"\bForEach\s*\([^)\n]*\.indices\b")
RE_TASK_SPAWN = re.compile(r"\bTask\s*(?:\.detached)?\s*\{")
RE_ACTION_CONTEXT = re.compile(
    r"\b(?:Button\b|action:|on[A-Z]\w*\s*:|onTapGesture|onAppear|onDisappear|onChange|onReceive|onSubmit|refreshable|task\b|func\s+|workflowAddRow\b)"
)
RE_SWIFT_BLOCKING = re.compile(
    r"\b(?:DispatchSemaphore\s*\(|Thread\.sleep\s*\(|usleep\s*\(|\.waitUntilExit\s*\()"
)
RE_NON_PRIVATE_STATE = re.compile(r"^\s*@(?:State|FocusState)\s+var\b")
RE_VIEW_BODY = re.compile(r"\bvar\s+body\s*:\s*some\s+View\b")
RE_TS_SYNC_SPAWN = re.compile(r"\b(?:execFileSync|execSync|spawnSync)\s*\(")


def strip_comment(line: str) -> str:
    """Strip // line comments and /* ... */ block comments outside string literals."""
    out: list[str] = []
    in_string = False
    escaped = False
    block_depth = 0
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        nxt = line[i + 1] if i + 1 < n else ""
        if block_depth > 0:
            if ch == "/" and nxt == "*":
                block_depth += 1
                i += 2
            elif ch == "*" and nxt == "/":
                block_depth -= 1
                if block_depth == 0:
                    out.append(" ")
                i += 2
            else:
                i += 1
            continue
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and nxt == "/":
            break
        if ch == "/" and nxt == "*":
            block_depth = 1
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def has_top_level_animation_binding(inner: str) -> bool:
    """Return True only when inner contains a top-level `value:` or `body:` label."""
    paren_depth = 0
    bracket_depth = 0
    brace_depth = 0
    in_string = False
    escaped = False
    arg_start = 0

    for i, ch in enumerate(inner):
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "(":
            paren_depth += 1
        elif ch == ")":
            paren_depth = max(0, paren_depth - 1)
        elif ch == "[":
            bracket_depth += 1
        elif ch == "]":
            bracket_depth = max(0, bracket_depth - 1)
        elif ch == "{":
            brace_depth += 1
        elif ch == "}":
            brace_depth = max(0, brace_depth - 1)
        elif ch == "," and paren_depth == 0 and bracket_depth == 0 and brace_depth == 0:
            if RE_ANIMATION_BOUND.match(inner[arg_start:i]):
                return True
            arg_start = i + 1

    return bool(RE_ANIMATION_BOUND.match(inner[arg_start:]))


def strip_file_comments(lines: list[str], *, is_swift: bool = False) -> list[str]:
    """Strip // and multi-line /* ... */ comments across lines, preserving line count.

    When is_swift=True, tracks nested /* /* */ */ block comments as well as Swift
    multiline (\"\"\"...\"\"\") and raw (#\"...\"#, ##\"...\"##, #\"\"\"...\"\"\"#) string literals.
    """
    stripped: list[str] = []
    block_depth = 0
    in_string = False
    is_multiline_string = False
    string_hashes = 0
    escaped = False

    for line in lines:
        out: list[str] = []
        i = 0
        n = len(line)
        while i < n:
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""
            if block_depth > 0:
                if is_swift and ch == "/" and nxt == "*":
                    block_depth += 1
                    i += 2
                elif ch == "*" and nxt == "/":
                    block_depth -= 1
                    if block_depth == 0:
                        out.append(" ")
                    i += 2
                else:
                    i += 1
                continue
            if in_string:
                if escaped:
                    out.append(ch)
                    escaped = False
                    i += 1
                    continue
                if ch == "\\":
                    if string_hashes == 0:
                        out.append(ch)
                        escaped = True
                        i += 1
                        continue
                    hash_marker = "#" * string_hashes
                    if line.startswith(hash_marker, i + 1):
                        out.append(line[i : i + 1 + string_hashes])
                        escaped = True
                        i += 1 + string_hashes
                        continue
                close_delim = ('"""' if is_multiline_string else '"') + ("#" * string_hashes)
                if line.startswith(close_delim, i):
                    out.append(close_delim)
                    in_string = False
                    is_multiline_string = False
                    string_hashes = 0
                    i += len(close_delim)
                    continue
                out.append(ch)
                i += 1
                continue
            if is_swift and ch == "#":
                j = i
                while j < n and line[j] == "#":
                    j += 1
                hash_count = j - i
                if line.startswith('"""', j):
                    delim = line[i : j + 3]
                    out.append(delim)
                    in_string = True
                    is_multiline_string = True
                    string_hashes = hash_count
                    i = j + 3
                    continue
                if j < n and line[j] == '"':
                    delim = line[i : j + 1]
                    out.append(delim)
                    in_string = True
                    is_multiline_string = False
                    string_hashes = hash_count
                    i = j + 1
                    continue
                out.append(line[i:j])
                i = j
                continue
            if ch == '"':
                if is_swift and line.startswith('"""', i):
                    out.append('"""')
                    in_string = True
                    is_multiline_string = True
                    string_hashes = 0
                    i += 3
                else:
                    out.append(ch)
                    in_string = True
                    is_multiline_string = False
                    string_hashes = 0
                    i += 1
                continue
            if ch == "/" and nxt == "/":
                break
            if ch == "/" and nxt == "*":
                block_depth = 1
                i += 2
                continue
            out.append(ch)
            i += 1

        escaped = False
        if in_string and not is_multiline_string:
            in_string = False
            string_hashes = 0
        stripped.append("".join(out))

    return stripped


def extract_animation_args(
    lines: list[str],
    start_idx: int,
    col: int,
    *,
    already_stripped: bool = False,
) -> str | None:
    """Extract the full balanced argument list starting right after `.animation(`."""
    depth = 1
    in_string = False
    escaped = False
    parts: list[str] = []

    for i in range(start_idx, len(lines)):
        segment = lines[i] if already_stripped else strip_comment(lines[i])
        if i == start_idx:
            segment = segment[col:]
        for ch in segment:
            if in_string:
                parts.append(ch)
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_string = False
                continue
            if ch == '"':
                in_string = True
                parts.append(ch)
            elif ch == "(":
                depth += 1
                parts.append(ch)
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return "".join(parts)
                parts.append(ch)
            else:
                parts.append(ch)
        parts.append("\n")

    return None


def scan_swift_file(path: Path) -> list[tuple[str, int, str]]:
    rel = path.relative_to(ROOT).as_posix()
    lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
    stripped_lines = strip_file_comments(lines, is_swift=True)
    findings: list[tuple[str, int, str]] = []
    in_body_depth = 0
    in_body = False
    is_ui_file = "/UI/" in rel or rel.endswith("View.swift") or rel.endswith("Sheet.swift")

    for idx, raw in enumerate(lines):
        lineno = idx + 1
        if "perf-hygiene:ignore" in raw:
            continue
        line = stripped_lines[idx]
        if not line.strip():
            continue

        if RE_VIEW_BODY.search(line):
            in_body = True
            in_body_depth = line.count("{") - line.count("}")
        elif in_body:
            in_body_depth += line.count("{") - line.count("}")
            if in_body_depth <= 0:
                in_body = False
                in_body_depth = 0

        if RE_GIANT_WORKSPACE.search(line):
            findings.append(("GIANT_WORKSPACE_OBSERVE", lineno, line.strip()[:100]))

        for m in RE_ANIMATION_OPEN.finditer(line):
            inner = extract_animation_args(stripped_lines, idx, m.end(), already_stripped=True)
            if inner is None:
                continue
            if inner.strip() and not has_top_level_animation_binding(inner):
                findings.append(("UNBOUNDED_ANIMATION_MODIFIER", lineno, line.strip()[:100]))

        if RE_FOREACH_INDICES.search(line):
            findings.append(("FOREACH_INDICES_DYNAMIC", lineno, line.strip()[:100]))

        if in_body and RE_TASK_SPAWN.search(line):
            recent = "\n".join(stripped_lines[max(0, idx - 12) : idx + 1])
            if not RE_ACTION_CONTEXT.search(recent):
                findings.append(("UNSTRUCTURED_TASK_IN_BODY", lineno, line.strip()[:100]))

        if is_ui_file and RE_SWIFT_BLOCKING.search(line):
            findings.append(("MAIN_THREAD_BLOCKING_CALL", lineno, line.strip()[:100]))

        if RE_NON_PRIVATE_STATE.search(line):
            findings.append(("NON_PRIVATE_VIEW_STATE", lineno, line.strip()[:100]))

    return findings


RE_TS_FUNC_DECL = re.compile(
    r"^\s*(?:export\s+)?function\s+([A-Za-z_$][\w$]*)\s*\("
)


def _find_sync_wrapper_functions(stripped_lines: list[str]) -> set[str]:
    """Identify local functions whose body is a direct/transitive sync child-process wrapper."""
    bodies: dict[str, tuple[int, int, str]] = {}
    i = 0
    n = len(stripped_lines)
    while i < n:
        m = RE_TS_FUNC_DECL.match(stripped_lines[i])
        if not m:
            i += 1
            continue
        name = m.group(1)
        depth = 0
        opened = False
        j = i
        body_lines: list[str] = []
        while j < n:
            line = stripped_lines[j]
            if "{" in line:
                opened = True
            if opened:
                depth += line.count("{") - line.count("}")
            body_lines.append(line)
            if opened and depth <= 0:
                break
            j += 1
        bodies[name] = (i, j, "\n".join(body_lines))
        i = j + 1

    # Only flag compact pass-through wrappers (<= 25 lines) that invoke sync spawn APIs directly
    # or delegate to another detected pass-through wrapper.
    wrappers: set[str] = set()
    for name, (start, end, body) in bodies.items():
        if (end - start + 1) <= 25 and RE_TS_SYNC_SPAWN.search(body):
            wrappers.add(name)

    changed = True
    while changed:
        changed = False
        for name, (start, end, body) in bodies.items():
            if name in wrappers or (end - start + 1) > 25:
                continue
            for w in wrappers:
                if re.search(rf"\b{re.escape(w)}\s*\(", body):
                    wrappers.add(name)
                    changed = True
                    break
    return wrappers


def scan_ts_file(path: Path) -> list[tuple[str, int, str]]:
    lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
    stripped_lines = strip_file_comments(lines, is_swift=False)
    wrappers = _find_sync_wrapper_functions(stripped_lines)
    wrapper_call_re = (
        re.compile(r"\b(" + "|".join(re.escape(w) for w in sorted(wrappers)) + r")\s*\(")
        if wrappers
        else None
    )
    findings: list[tuple[str, int, str]] = []
    for idx, raw in enumerate(lines):
        lineno = idx + 1
        if "perf-hygiene:ignore" in raw:
            continue
        line = stripped_lines[idx]
        if not line.strip():
            continue
        if RE_TS_SYNC_SPAWN.search(line):
            findings.append(("SYNC_CHILD_PROCESS_IN_RUNTIME", lineno, line.strip()[:100]))
        elif wrapper_call_re:
            decl_m = RE_TS_FUNC_DECL.match(line)
            decl_name = decl_m.group(1) if decl_m else None
            if any(m.group(1) != decl_name for m in wrapper_call_re.finditer(line)):
                findings.append(("SYNC_CHILD_PROCESS_IN_RUNTIME", lineno, line.strip()[:100]))
    return findings


def collect_all() -> tuple[dict[str, dict[str, int]], dict[str, list[tuple[str, int, str]]]]:
    counts: dict[str, dict[str, int]] = {}
    details: dict[str, list[tuple[str, int, str]]] = {}

    if SWIFT_ROOT.exists():
        for path in sorted(SWIFT_ROOT.rglob("*.swift")):
            rel = path.relative_to(ROOT).as_posix()
            file_findings = scan_swift_file(path)
            if file_findings:
                by_rule: dict[str, int] = defaultdict(int)
                for rule, _, _ in file_findings:
                    by_rule[rule] += 1
                counts[rel] = dict(sorted(by_rule.items()))
                details[rel] = file_findings

    if TS_RUNTIME_ROOT.exists():
        for path in sorted(TS_RUNTIME_ROOT.rglob("*.ts")):
            rel = path.relative_to(ROOT).as_posix()
            file_findings = scan_ts_file(path)
            if file_findings:
                by_rule: dict[str, int] = defaultdict(int)
                for rule, _, _ in file_findings:
                    by_rule[rule] += 1
                counts[rel] = dict(sorted(by_rule.items()))
                details[rel] = file_findings

    return counts, details


def main() -> int:
    parser = argparse.ArgumentParser(description="Forge Client & Runtime perf/concurrency ratchet gate")
    parser.add_argument("--update-baseline", action="store_true", help="Write current counts to baseline JSON")
    parser.add_argument("--report", action="store_true", help="Print ranked file debt summary")
    args = parser.parse_args()

    counts, details = collect_all()
    totals = {r: 0 for r in RULES}
    for per_file in counts.values():
        for r, n in per_file.items():
            totals[r] = totals.get(r, 0) + n

    if args.update_baseline:
        payload = {
            "schemaVersion": 1,
            "policy": "ratchet_only_down",
            "totals": totals,
            "files": counts,
        }
        BASELINE_PATH.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"Updated {BASELINE_PATH.relative_to(ROOT)} (total findings: {sum(totals.values())})")
        for r in RULES:
            print(f"  {r}: {totals[r]}")
        return 0

    if args.report:
        ranked = sorted(((sum(v.values()), f, v) for f, v in counts.items()), reverse=True)
        print(f"Total perf/concurrency findings: {sum(totals.values())} across {len(counts)} files")
        for r in RULES:
            print(f"  {r}: {totals[r]}")
        print("\nTop 15 files by perf hygiene debt:")
        for total, f, v in ranked[:15]:
            summary = ", ".join(f"{k}={n}" for k, n in v.items())
            print(f"  [{total:3d}] {f} ({summary})")
        return 0

    if not BASELINE_PATH.exists():
        print(f"ERROR: Missing baseline {BASELINE_PATH}. Run with --update-baseline first.", file=sys.stderr)
        return 1

    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8")).get("files", {})
    regressions: list[str] = []

    for rel, per_rule in counts.items():
        base_rules = baseline.get(rel, {})
        for rule, cur_n in per_rule.items():
            base_n = int(base_rules.get(rule, 0))
            if cur_n > base_n:
                sample_lines = [str(ln) for r, ln, _ in details[rel] if r == rule][:5]
                regressions.append(
                    f"  REGRESSION {rel} [{rule}]: {cur_n} > baseline {base_n} (lines: {', '.join(sample_lines)})"
                )

    if regressions:
        print("FAIL: Forge Client/Runtime perf & concurrency regressions detected (ratchet gate):", file=sys.stderr)
        for line in regressions:
            print(line, file=sys.stderr)
        return 1

    base_total = sum(sum(v.values()) for v in baseline.values())
    cur_total = sum(totals.values())
    delta = cur_total - base_total
    delta_note = f" (improved by {-delta}; run --update-baseline to lock in)" if delta < 0 else ""
    print(f"PASS: Forge perf & concurrency hygiene ratchet gate ({cur_total}/{base_total} tracked debt{delta_note})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
