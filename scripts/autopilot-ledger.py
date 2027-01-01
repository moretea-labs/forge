#!/usr/bin/env python3
from __future__ import annotations
"""Forge Autopilot Unified Ledger & Login-Health Synchronizer.

Atomically maintains operational ledgers under ~/.forge/controller/ledger/:
  - portfolio-ledger.json : 4-product repo stage, active/planned reqs, git HEAD, live ASC snapshot
  - release-ledger.json   : candidate commits, release stages, submit policy, verification evidence
  - growth-ledger.json    : marketing queue + 48h stale drafts + 24h/72h metric check queue + READY_FOR_SALE triggers + aso-growth-ops totals
  - feedback-inbox.json   : deduplicated App Store reviews & social feedback for product-planner
  - login-health.json     : managed Forge credential grants + Greyson Chrome session attachment state (zero plaintext secrets)
"""
import datetime
import json
import os
import pathlib
import sqlite3
import subprocess
import tempfile

HOME = pathlib.Path.home() / ".forge" / "controller"
LEDGER_DIR = HOME / "ledger"
BOTS_DIR = HOME / "bots"
MARKETING_STATUS = HOME / "marketing" / "drafts" / "status.json"
ASO_DB = HOME / "extensions" / "subsystems" / "aso-growth-ops" / "data.sqlite"

CORE_PRODUCTS = [
    {
        "productId": "avela",
        "name": "Avela (一服药 / 药准时)",
        "repoId": "repo_21712be862868339083670ec",
        "siteRepoId": "repo_20505fc7f4e54c82a801e4d0",
        "ascAppId": "6775778505",
        "bundleId": "com.greyson.yaozhunshi",
    },
    {
        "productId": "tempovela",
        "name": "TempoVela (PulseMetronomeApp)",
        "repoId": "repo_local_c091b50567ea4c50b1d65303cc2aa38c",
        "siteRepoId": "repo_9be290a87b845c3ab86e7664",
        "ascAppId": "6831952477",
        "bundleId": "com.greyson.PulseMetronome",
    },
    {
        "productId": "leafspan",
        "name": "Leafspan (personal-knowledge-system)",
        "repoId": "repo_local_d21a4228986b4b4397a1eda5af099a5d",
        "siteRepoId": "repo_9be290a87b845c3ab86e7664",
        "ascAppId": "6831932674",
        "bundleId": "com.moretea.pks.notes",
    },
    {
        "productId": "shenbaobao",
        "name": "肾宝保 (Shen Bao Bao)",
        "repoId": "repo_a41499b4f066c928bf319374",
        "siteRepoId": "repo_9be290a87b845c3ab86e7664",
        "ascAppId": "6771288893",
        "bundleId": "org.moretea.touxiriji.mvp2",
    },
]

GROWTH_CHANNELS = [
    {"channel": "app_store_connect", "origin": "https://idmsa.apple.com", "tier": "auto_submit_patch", "loginMethod": "forge_local_vault + asc_api_key"},
    {"channel": "x", "origin": "https://x.com", "tier": "auto_publish_post_plus_reply_link", "loginMethod": "chrome_greyson_profile"},
    {"channel": "xiaohongshu", "origin": "https://creator.xiaohongshu.com", "tier": "auto_draft_box_3x4_no_url", "loginMethod": "chrome_greyson_profile"},
    {"channel": "zhihu", "origin": "https://www.zhihu.com", "tier": "auto_draft_box_after_login", "loginMethod": "chrome_greyson_profile"},
    {"channel": "douyin_channels_video", "origin": "https://creator.douyin.com", "tier": "auto_draft_box_after_login", "loginMethod": "chrome_greyson_profile"},
    {"channel": "weixin_channels", "origin": "https://channels.weixin.qq.com", "tier": "auto_draft_box_after_login", "loginMethod": "chrome_greyson_profile"},
    {"channel": "reddit", "origin": "https://www.reddit.com", "tier": "human_confirm_required", "loginMethod": "chrome_greyson_profile"},
    {"channel": "douban_tieba", "origin": "https://www.douban.com", "tier": "human_confirm_required", "loginMethod": "chrome_greyson_profile"},
    {"channel": "jike", "origin": "https://web.okjike.com", "tier": "human_confirm_required", "loginMethod": "chrome_greyson_profile"},
    {"channel": "v2ex", "origin": "https://www.v2ex.com", "tier": "hard_banned_unless_explicit_auth", "loginMethod": "disabled"},
]


def utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def read_json(path: pathlib.Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def atomic_write_json(path: pathlib.Path, payload: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def load_repo_paths() -> dict:
    repos_file = HOME / "repositories.json"
    data = read_json(repos_file, {})
    out = {}
    items = data.get("repositories", data) if isinstance(data, dict) else data
    if isinstance(items, dict):
        for rid, rec in items.items():
            if isinstance(rec, dict):
                p = (
                    rec.get("localRoot")
                    or rec.get("canonicalRoot")
                    or rec.get("path")
                    or rec.get("rootPath")
                    or rec.get("canonicalPath")
                )
                if p:
                    out[rid] = p
    elif isinstance(items, list):
        for rec in items:
            if isinstance(rec, dict) and rec.get("repoId"):
                p = (
                    rec.get("localRoot")
                    or rec.get("canonicalRoot")
                    or rec.get("path")
                    or rec.get("rootPath")
                    or rec.get("canonicalPath")
                )
                if p:
                    out[rec["repoId"]] = p
    return out


def git_info(repo_path: str | None) -> dict:
    empty = {
        "head": None,
        "branch": None,
        "dirtyCount": None,
        "latestTag": None,
        "latestTagDate": None,
        "commitsSinceLatestTag": None,
        "commitsLast24h": None,
        "headAtTag": False,
    }
    if not repo_path or not os.path.isdir(repo_path):
        return empty
    try:
        head = subprocess.check_output(
            ["git", "--no-optional-locks", "-C", repo_path, "rev-parse", "--short", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        branch = subprocess.check_output(
            ["git", "--no-optional-locks", "-C", repo_path, "rev-parse", "--abbrev-ref", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        dirty = subprocess.check_output(
            ["git", "--no-optional-locks", "-C", repo_path, "status", "--porcelain"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).splitlines()
        tag_lines = subprocess.check_output(
            [
                "git",
                "--no-optional-locks",
                "-C",
                repo_path,
                "for-each-ref",
                "--sort=-creatordate",
                "--format=%(refname:short)\t%(creatordate:iso-strict)",
                "refs/tags",
            ],
            text=True,
            stderr=subprocess.DEVNULL,
        ).splitlines()
        preferred = None
        for line in tag_lines:
            name = line.split("\t")[0].strip()
            if name.startswith(("v", "V", "tf-", "release-", "release/")):
                preferred = line
                break
        if not preferred and tag_lines:
            preferred = tag_lines[0]
        latest_tag = None
        latest_tag_date = None
        commits_since_tag = None
        if preferred:
            parts = preferred.split("\t")
            latest_tag = parts[0].strip() or None
            latest_tag_date = parts[1].strip() if len(parts) > 1 and parts[1].strip() else None
            if latest_tag:
                cnt_raw = subprocess.check_output(
                    ["git", "--no-optional-locks", "-C", repo_path, "rev-list", "--count", f"{latest_tag}..HEAD"],
                    text=True,
                    stderr=subprocess.DEVNULL,
                ).strip()
                if cnt_raw.isdigit():
                    commits_since_tag = int(cnt_raw)
        c24_raw = subprocess.check_output(
            ["git", "--no-optional-locks", "-C", repo_path, "rev-list", "--count", "--since=24.hours.ago", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        commits_24h = int(c24_raw) if c24_raw.isdigit() else None
        head_tags = subprocess.check_output(
            ["git", "--no-optional-locks", "-C", repo_path, "tag", "--points-at", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).splitlines()
        return {
            "head": head,
            "branch": branch,
            "dirtyCount": len(dirty),
            "latestTag": latest_tag,
            "latestTagDate": latest_tag_date,
            "commitsSinceLatestTag": commits_since_tag,
            "commitsLast24h": commits_24h,
            "headAtTag": bool(head_tags),
        }
    except Exception:
        return empty


def load_aso_metrics() -> dict:
    if not ASO_DB.exists():
        return {"available": False}
    try:
        conn = sqlite3.connect(str(ASO_DB))
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        ledger = cur.execute(
            "SELECT SUM(clicks) AS clicks, SUM(comments) AS comments, SUM(codes_sent) AS codes_sent, SUM(redemptions) AS redemptions FROM promo_ledger"
        ).fetchone()
        ranks_cnt = cur.execute("SELECT COUNT(*) FROM aso_keyword_ranks").fetchone()[0]
        lessons_cnt = cur.execute("SELECT COUNT(*) FROM marketing_lessons").fetchone()[0]
        codes_avail = cur.execute("SELECT COUNT(*) FROM offer_codes WHERE status='available'").fetchone()[0]
        codes_issued = cur.execute("SELECT COUNT(*) FROM offer_codes WHERE status='issued'").fetchone()[0]
        conn.close()
        return {
            "available": True,
            "clicks": ledger["clicks"] or 0,
            "comments": ledger["comments"] or 0,
            "codesSent": ledger["codes_sent"] or 0,
            "redemptions": ledger["redemptions"] or 0,
            "keywordRankRecords": ranks_cnt,
            "marketingLessons": lessons_cnt,
            "offerCodesAvailable": codes_avail,
            "offerCodesIssued": codes_issued,
        }
    except Exception as exc:
        return {"available": False, "error": str(exc)}


def main():
    now = utc_now()
    now_dt = datetime.datetime.now(datetime.timezone.utc)
    LEDGER_DIR.mkdir(parents=True, exist_ok=True)

    profiles_store = read_json(HOME / "config" / "bots" / "profiles.json", {})
    repo_policies = profiles_store.get("repoPolicies", {}) if isinstance(profiles_store, dict) else {}
    repo_paths = load_repo_paths()

    asc_snap_file = read_json(LEDGER_DIR / "asc-snapshot.json", {"products": {}})
    asc_snap_map = asc_snap_file.get("products", {}) if isinstance(asc_snap_file, dict) else {}

    runs_dir = BOTS_DIR / "runs"
    active_runs_by_repo = {}
    if runs_dir.is_dir():
        for rf in runs_dir.glob("*.json"):
            run = read_json(rf, {})
            if isinstance(run, dict) and run.get("status") == "active" and run.get("repoId"):
                active_runs_by_repo.setdefault(run["repoId"], []).append({
                    "runId": run.get("runId"),
                    "botId": run.get("botId"),
                    "activePhaseId": run.get("activePhaseId"),
                    "activeRequirementId": run.get("activeRequirementId"),
                    "totalTurns": run.get("totalTurns"),
                    "updatedAt": run.get("updatedAt"),
                })

    prev_portfolio = read_json(LEDGER_DIR / "portfolio-ledger.json", {})
    prev_by_id = {p.get("productId"): p for p in prev_portfolio.get("products", []) if isinstance(p, dict)}

    portfolio_products = []
    release_entries = []
    launch_sprint_queue = []
    pending_stage_transitions = []

    for prod in CORE_PRODUCTS:
        pid = prod["productId"]
        rid = prod["repoId"]
        pol = repo_policies.get(rid, {})
        ginfo = git_info(repo_paths.get(rid))
        prev = prev_by_id.get(pid, {})
        live_snap = asc_snap_map.get(pid)
        asc_snapshot = live_snap or prev.get("ascSnapshot") or {
            "latestVersion": None,
            "state": "UNPROBED_SYNC_VIA_ASC_PLUGIN",
            "reviewCount": None,
            "checkedAt": None,
        }
        entry = {
            **prod,
            "stage": pol.get("stage") or ("release_converge" if pol.get("releaseRequirementId") else "unconfigured"),
            "defaultBotId": pol.get("defaultBotId"),
            "enforcementMode": pol.get("enforcementMode", "off"),
            "autoTransition": bool(pol.get("autoTransition", False)),
            "releaseSubmitPolicy": pol.get("releaseSubmitPolicy", "manual_only"),
            "wipCap": pol.get("wipCap"),
            "releaseRequirementId": pol.get("releaseRequirementId"),
            "git": ginfo,
            "activeRuns": active_runs_by_repo.get(rid, []),
            "ascSnapshot": asc_snapshot,
        }
        portfolio_products.append(entry)

        asc_state = asc_snapshot.get("state")
        if pol.get("releaseRequirementId") or entry["stage"] == "release_converge":
            rel_signal = (
                "tagged_and_submitted_ready_for_next_version"
                if (ginfo.get("latestTag") and asc_state in ("WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_SALE"))
                else "awaiting_tag_or_asc_submit"
            )
            release_entries.append({
                "productId": pid,
                "repoId": rid,
                "releaseRequirementId": pol.get("releaseRequirementId"),
                "releaseTaskIds": pol.get("releaseTaskIds", []),
                "releaseBugIds": pol.get("releaseBugIds", []),
                "submitPolicy": entry["releaseSubmitPolicy"],
                "candidateCommit": ginfo.get("head"),
                "latestTag": ginfo.get("latestTag"),
                "headAtTag": ginfo.get("headAtTag"),
                "ascState": asc_state,
                "releaseSignal": rel_signal,
                "activeRuns": entry["activeRuns"],
                "status": "ready_for_next_cycle" if rel_signal == "tagged_and_submitted_ready_for_next_version" else "converging",
                "updatedAt": now,
            })
            if rel_signal == "tagged_and_submitted_ready_for_next_version":
                pending_stage_transitions.append({
                    "productId": pid,
                    "repoId": rid,
                    "fromStage": entry["stage"],
                    "toStage": "discovery",
                    "reason": f"Release tag {ginfo.get('latestTag')} detected with ASC state {asc_state}",
                })

        if asc_snapshot.get("state") == "READY_FOR_SALE" and not asc_snapshot.get("launchPromoted"):
            launch_sprint_queue.append({
                "productId": pid,
                "version": asc_snapshot.get("latestVersion"),
                "reason": "ASC READY_FOR_SALE detected without launch promo",
            })

    portfolio_ledger = {
        "schemaVersion": 1,
        "updatedAt": now,
        "products": portfolio_products,
        "launchSprintQueue": launch_sprint_queue,
        "pendingStageTransitions": pending_stage_transitions,
    }
    atomic_write_json(LEDGER_DIR / "portfolio-ledger.json", portfolio_ledger)

    prev_release = read_json(LEDGER_DIR / "release-ledger.json", {"schemaVersion": 1, "history": []})
    release_ledger = {
        "schemaVersion": 1,
        "updatedAt": now,
        "activeReleases": release_entries,
        "history": prev_release.get("history", [])[-50:],
    }
    atomic_write_json(LEDGER_DIR / "release-ledger.json", release_ledger)

    marketing_data = read_json(MARKETING_STATUS, {"items": []})
    prev_growth = read_json(LEDGER_DIR / "growth-ledger.json", {"schemaVersion": 1, "items": []})
    merged_items = {it["id"]: it for it in prev_growth.get("items", []) if isinstance(it, dict) and it.get("id")}
    for it in marketing_data.get("items", []):
        if isinstance(it, dict) and it.get("id"):
            existing = merged_items.get(it["id"], {})
            merged_items[it["id"]] = {**existing, **it}

    stale_drafts = []
    metrics_due_24h = []
    metrics_due_72h = []
    for it in merged_items.values():
        if it.get("status") == "draft" and it.get("createdAt"):
            try:
                created_dt = datetime.datetime.fromisoformat(it["createdAt"].replace("Z", "+00:00"))
                age_hours = (now_dt - created_dt).total_seconds() / 3600.0
                if age_hours >= 48.0:
                    stale_drafts.append({"id": it["id"], "product": it.get("product"), "channel": it.get("channel"), "ageHours": round(age_hours, 1)})
            except Exception:
                pass
        if it.get("postedAt") and it.get("status") in ("posted", "published", "live"):
            try:
                posted_dt = datetime.datetime.fromisoformat(it["postedAt"].replace("Z", "+00:00"))
                age_hours = (now_dt - posted_dt).total_seconds() / 3600.0
                metrics = it.get("metrics") or {}
                if age_hours >= 24.0 and not metrics.get("snapshot24hAt"):
                    metrics_due_24h.append({"id": it["id"], "product": it.get("product"), "channel": it.get("channel"), "ageHours": round(age_hours, 1)})
                if age_hours >= 72.0 and not metrics.get("snapshot72hAt"):
                    metrics_due_72h.append({"id": it["id"], "product": it.get("product"), "channel": it.get("channel"), "ageHours": round(age_hours, 1)})
            except Exception:
                pass

    growth_ledger = {
        "schemaVersion": 1,
        "updatedAt": now,
        "publishPolicy": "tiered_auto_publish_with_safety_guardrails",
        "launchSprintQueue": launch_sprint_queue,
        "staleDraftsOver48h": stale_drafts,
        "metricsDue24h": metrics_due_24h,
        "metricsDue72h": metrics_due_72h,
        "asoOpsSummary": load_aso_metrics(),
        "items": sorted(merged_items.values(), key=lambda x: x.get("createdAt", ""), reverse=True),
    }
    atomic_write_json(LEDGER_DIR / "growth-ledger.json", growth_ledger)

    prev_feedback = read_json(LEDGER_DIR / "feedback-inbox.json", {
        "schemaVersion": 1,
        "updatedAt": now,
        "items": [],
        "processedRequirementIds": [],
    })
    prev_feedback["updatedAt"] = now
    atomic_write_json(LEDGER_DIR / "feedback-inbox.json", prev_feedback)

    # Preserve session attachment fields & defaultPromotionBrowser in login-health.json
    prev_login = read_json(LEDGER_DIR / "login-health.json", {})
    prev_channels = {c.get("channel"): c for c in prev_login.get("channels", []) if isinstance(c, dict)}
    channel_states = []
    for ch in GROWTH_CHANNELS:
        prev_c = prev_channels.get(ch["channel"], {})
        merged_ch = {**prev_c, **ch}
        if ch["channel"] == "v2ex":
            merged_ch["status"] = "disabled_by_policy"
        elif ch["channel"] == "app_store_connect":
            merged_ch["status"] = "vault_and_api_ready"
        else:
            merged_ch["status"] = prev_c.get("status", "needs_browser_session_probe")
        merged_ch["lastVerifiedAt"] = prev_c.get("lastVerifiedAt")
        merged_ch["blocker"] = prev_c.get("blocker")
        channel_states.append(merged_ch)
    login_health = {
        **prev_login,
        "schemaVersion": 1,
        "updatedAt": now,
        "chromeProfile": prev_login.get("chromeProfile", "Greyson (Default)"),
        "channels": channel_states,
    }
    atomic_write_json(LEDGER_DIR / "login-health.json", login_health)

    # Refresh automated growth publish queue & markdown report
    dispatcher_summary = None
    dispatcher_path = pathlib.Path(__file__).with_name("growth-publish-dispatcher.py")
    if dispatcher_path.exists():
        try:
            disp_out = subprocess.check_output(
                ["/usr/bin/python3", str(dispatcher_path), "sync"],
                text=True,
                stderr=subprocess.STDOUT,
                timeout=30,
            ).strip()
            dispatcher_summary = json.loads(disp_out) if disp_out else None
        except Exception as exc:
            dispatcher_summary = {"ok": False, "error": str(exc)}

    # Keep objective portfolio-signals.json continuously synchronized for model-owned decisions
    portfolio_signals_refreshed = False
    portfolio_conductor_path = pathlib.Path(__file__).with_name("forge-portfolio-conductor.mjs")
    if portfolio_conductor_path.exists():
        try:
            node_bin = "/opt/homebrew/bin/node" if os.path.exists("/opt/homebrew/bin/node") else "node"
            subprocess.check_output(
                [node_bin, str(portfolio_conductor_path)],
                text=True,
                stderr=subprocess.STDOUT,
                timeout=15,
            )
            portfolio_signals_refreshed = True
        except Exception:
            portfolio_signals_refreshed = False

    print(json.dumps({
        "ok": True,
        "updatedAt": now,
        "productCount": len(portfolio_products),
        "activeReleaseCount": len(release_entries),
        "launchSprintCount": len(launch_sprint_queue),
        "pendingStageTransitionCount": len(pending_stage_transitions),
        "growthItemCount": len(growth_ledger["items"]),
        "staleDraftCount": len(stale_drafts),
        "metricsDue24h": len(metrics_due_24h),
        "metricsDue72h": len(metrics_due_72h),
        "asoOpsSummary": growth_ledger["asoOpsSummary"],
        "publishDispatcher": dispatcher_summary,
        "portfolioSignalsRefreshed": portfolio_signals_refreshed,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
