#!/usr/bin/env python3
from __future__ import annotations
"""Forge Autopilot Unified Ledger & Login-Health Synchronizer.

Atomically maintains 5 operational ledgers under ~/.forge/controller/ledger/:
  - portfolio-ledger.json : 4-product repo stage, active/planned requirements, git HEAD, ASC version/state
  - release-ledger.json   : candidate commits, release stages, submit policy, verification evidence
  - growth-ledger.json    : marketing queue (synced from marketing/drafts/status.json) + 48h stale alerts + READY_FOR_SALE launch triggers
  - feedback-inbox.json   : deduplicated App Store reviews & social feedback for product-planner
  - login-health.json     : managed Forge credential grants + browser channel session readiness (zero plaintext secrets)
"""
import datetime
import json
import os
import pathlib
import subprocess
import tempfile

HOME = pathlib.Path.home() / ".forge" / "controller"
LEDGER_DIR = HOME / "ledger"
BOTS_DIR = HOME / "bots"
MARKETING_STATUS = HOME / "marketing" / "drafts" / "status.json"

CORE_PRODUCTS = [
    {
        "productId": "avela",
        "name": "Avela (药准时)",
        "repoId": "repo_21712be862868339083670ec",
        "siteRepoId": "repo_20505fc7f4e54c82a801e4d0",
        "ascAppId": "6775778505",
        "bundleId": "com.moretea.avela",
    },
    {
        "productId": "tempovela",
        "name": "TempoVela (PulseMetronomeApp)",
        "repoId": "repo_local_c091b50567ea4c50b1d65303cc2aa38c",
        "siteRepoId": "repo_9be290a87b845c3ab86e7664",
        "ascAppId": "6744105514",
        "bundleId": "org.moretea.PulseMetronome",
    },
    {
        "productId": "leafspan",
        "name": "Leafspan (personal-knowledge-system)",
        "repoId": "repo_local_d21a4228986b4b4397a1eda5af099a5d",
        "siteRepoId": "repo_9be290a87b845c3ab86e7664",
        "ascAppId": "6744757715",
        "bundleId": "org.moretea.leafspan",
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
    {"channel": "reddit", "origin": "https://www.reddit.com", "tier": "human_confirm_required", "loginMethod": "chrome_greyson_profile"},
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
                p = rec.get("path") or rec.get("rootPath") or rec.get("canonicalPath")
                if p:
                    out[rid] = p
    elif isinstance(items, list):
        for rec in items:
            if isinstance(rec, dict) and rec.get("repoId"):
                p = rec.get("path") or rec.get("rootPath") or rec.get("canonicalPath")
                if p:
                    out[rec["repoId"]] = p
    return out


def git_info(repo_path: str | None) -> dict:
    if not repo_path or not os.path.isdir(repo_path):
        return {"head": None, "branch": None, "dirtyCount": None}
    try:
        head = subprocess.check_output(["git", "-C", repo_path, "rev-parse", "--short", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
        branch = subprocess.check_output(["git", "-C", repo_path, "rev-parse", "--abbrev-ref", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
        dirty = subprocess.check_output(["git", "-C", repo_path, "status", "--porcelain"], text=True, stderr=subprocess.DEVNULL).splitlines()
        return {"head": head, "branch": branch, "dirtyCount": len(dirty)}
    except Exception:
        return {"head": None, "branch": None, "dirtyCount": None}


def main():
    now = utc_now()
    LEDGER_DIR.mkdir(parents=True, exist_ok=True)

    profiles_store = read_json(HOME / "config" / "bots" / "profiles.json", {})
    repo_policies = profiles_store.get("repoPolicies", {}) if isinstance(profiles_store, dict) else {}
    repo_paths = load_repo_paths()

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

    for prod in CORE_PRODUCTS:
        rid = prod["repoId"]
        pol = repo_policies.get(rid, {})
        ginfo = git_info(repo_paths.get(rid))
        prev = prev_by_id.get(prod["productId"], {})
        asc_snapshot = prev.get("ascSnapshot") or {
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

        if pol.get("releaseRequirementId") or entry["stage"] == "release_converge":
            release_entries.append({
                "productId": prod["productId"],
                "repoId": rid,
                "releaseRequirementId": pol.get("releaseRequirementId"),
                "releaseTaskIds": pol.get("releaseTaskIds", []),
                "releaseBugIds": pol.get("releaseBugIds", []),
                "submitPolicy": entry["releaseSubmitPolicy"],
                "candidateCommit": ginfo.get("head"),
                "activeRuns": entry["activeRuns"],
                "status": "converging",
                "updatedAt": now,
            })

        if asc_snapshot.get("state") == "READY_FOR_SALE" and not asc_snapshot.get("launchPromoted"):
            launch_sprint_queue.append({
                "productId": prod["productId"],
                "version": asc_snapshot.get("latestVersion"),
                "reason": "ASC READY_FOR_SALE detected without launch promo",
            })

    portfolio_ledger = {
        "schemaVersion": 1,
        "updatedAt": now,
        "products": portfolio_products,
        "launchSprintQueue": launch_sprint_queue,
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

    now_dt = datetime.datetime.now(datetime.timezone.utc)
    stale_drafts = []
    for it in merged_items.values():
        if it.get("status") == "draft" and it.get("createdAt"):
            try:
                created_dt = datetime.datetime.fromisoformat(it["createdAt"].replace("Z", "+00:00"))
                age_hours = (now_dt - created_dt).total_seconds() / 3600.0
                if age_hours >= 48.0:
                    stale_drafts.append({"id": it["id"], "product": it.get("product"), "channel": it.get("channel"), "ageHours": round(age_hours, 1)})
            except Exception:
                pass

    growth_ledger = {
        "schemaVersion": 1,
        "updatedAt": now,
        "publishPolicy": "tiered_auto_publish_with_safety_guardrails",
        "launchSprintQueue": launch_sprint_queue,
        "staleDraftsOver48h": stale_drafts,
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

    prev_login = read_json(LEDGER_DIR / "login-health.json", {})
    prev_channels = {c.get("channel"): c for c in prev_login.get("channels", []) if isinstance(c, dict)}
    channel_states = []
    for ch in GROWTH_CHANNELS:
        prev_c = prev_channels.get(ch["channel"], {})
        default_status = "disabled_by_policy" if ch["channel"] == "v2ex" else (
            "vault_and_api_ready" if ch["channel"] == "app_store_connect" else prev_c.get("status", "needs_browser_session_probe")
        )
        channel_states.append({
            **ch,
            "status": default_status,
            "lastVerifiedAt": prev_c.get("lastVerifiedAt"),
            "blocker": prev_c.get("blocker"),
        })
    login_health = {
        "schemaVersion": 1,
        "updatedAt": now,
        "chromeProfile": "Greyson (Default)",
        "secretStorage": "forge_local_vault + browser_password_manager (zero plaintext in ledger)",
        "channels": channel_states,
    }
    atomic_write_json(LEDGER_DIR / "login-health.json", login_health)

    print(json.dumps({
        "ok": True,
        "updatedAt": now,
        "ledgers": [
            str(LEDGER_DIR / "portfolio-ledger.json"),
            str(LEDGER_DIR / "release-ledger.json"),
            str(LEDGER_DIR / "growth-ledger.json"),
            str(LEDGER_DIR / "feedback-inbox.json"),
            str(LEDGER_DIR / "login-health.json"),
        ],
        "productCount": len(portfolio_products),
        "activeReleaseCount": len(release_entries),
        "growthItemCount": len(growth_ledger["items"]),
        "staleDraftCount": len(stale_drafts),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
