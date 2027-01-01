#!/usr/bin/env python3
from __future__ import annotations
"""Automated Multi-Channel Growth Publish Queue & Guardrail Dispatcher.

Designed to work with Greyson Chrome (Default) via Forge MCP Mac `attach_preferred`:
- Users log in to each channel one by one in Greyson Chrome at their own pace.
- This workflow continuously tracks login readiness, validates drafts against
  anti-AI/ordinary-person voice rules and channel safety policies, enforces
  daily rate limits & cooldowns, and produces an execution-ready queue for
  automated dispatch (`next` / `publish-queue.json` / `publish-report.md`).

No plaintext credentials or tokens are ever stored.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import sys
import tempfile

HOME = pathlib.Path.home() / ".forge" / "controller"
LEDGER_DIR = HOME / "ledger"
DRAFTS_DIR = HOME / "marketing" / "drafts"
STATUS_FILE = DRAFTS_DIR / "status.json"
LOGIN_HEALTH_FILE = LEDGER_DIR / "login-health.json"
NURTURE_LOG_FILE = LEDGER_DIR / "nurture-log.json"
GROWTH_LEDGER_FILE = LEDGER_DIR / "growth-ledger.json"
QUEUE_FILE = LEDGER_DIR / "publish-queue.json"
REPORT_FILE = LEDGER_DIR / "publish-report.md"

CHANNEL_POLICY = {
    "xiaohongshu": {
        "origin": "https://creator.xiaohongshu.com",
        "publishUrl": "https://creator.xiaohongshu.com/publish/publish",
        "tier": "auto_publish_direct_3x4_no_url",
        "dailyLimit": 1,
        "minCooldownHours": 24,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": True,
        "defaultAction": "publish_direct_3x4_no_url",
        "browserMode": "attach_preferred",
        "note": "Direct publish authorized (<=1/24h); prioritize non-app-promo traffic-driving posts + nurturing; 3:4 real images; zero external URL.",
    },
    "x": {
        "origin": "https://x.com",
        "publishUrl": "https://x.com/home",
        "tier": "auto_publish_post_plus_reply_link",
        "dailyLimit": 1,
        "minCooldownHours": 18,
        "allowExternalUrl": True,
        "autoExecuteWhenLoggedIn": True,
        "defaultAction": "publish_post_and_reply_link",
        "browserMode": "attach_preferred",
        "note": "Low-freq auto-publish (<=1/day, >=18h cooldown); mix with non-promo browsing/likes/replies; keep link in first reply.",
    },
    "zhihu": {
        "origin": "https://www.zhihu.com",
        "publishUrl": "https://zhuanlan.zhihu.com/write",
        "tier": "auto_publish_direct_after_login",
        "dailyLimit": 1,
        "minCooldownHours": 36,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": True,
        "defaultAction": "publish_direct",
        "browserMode": "attach_preferred",
        "note": "Direct publish authorized (<=1/36h); include non-app-promo traffic-driving value posts + reading/upvoting/helpful replies.",
    },
    "douyin_channels_video": {
        "origin": "https://creator.douyin.com",
        "publishUrl": None,
        "tier": "disabled_by_policy",
        "dailyLimit": 0,
        "minCooldownHours": 9999,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": False,
        "defaultAction": "blocked_by_policy",
        "browserMode": "disabled",
        "note": "User explicitly disabled Douyin posting (2026-12-26: 抖音不发帖).",
    },
    "weixin_channels": {
        "origin": "https://channels.weixin.qq.com",
        "publishUrl": "https://channels.weixin.qq.com/platform/post/create",
        "tier": "requires_explicit_user_approval",
        "dailyLimit": 1,
        "minCooldownHours": 36,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": False,
        "defaultAction": "ask_user_before_publish",
        "browserMode": "attach_preferred",
        "note": "WECHAT HARD APPROVAL GATE: NEVER auto-publish WeChat/Channels without explicit user permission.",
    },
    "reddit": {
        "origin": "https://www.reddit.com",
        "publishUrl": "https://www.reddit.com",
        "tier": "low_freq_auto_publish_after_nurturing",
        "dailyLimit": 1,
        "minCooldownHours": 48,
        "allowExternalUrl": True,
        "autoExecuteWhenLoggedIn": True,
        "defaultAction": "publish_low_freq_after_nurturing",
        "browserMode": "attach_preferred",
        "note": "Low-freq auto-publish (<=1/48h); do non-promo browsing/upvoting/genuine replies first; avoid dev echo chambers.",
    },
    "douban_tieba": {
        "origin": "https://www.douban.com",
        "publishUrl": "https://www.douban.com/group/",
        "tier": "auto_publish_direct_after_nurturing",
        "dailyLimit": 1,
        "minCooldownHours": 36,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": True,
        "defaultAction": "publish_direct_after_nurturing",
        "browserMode": "attach_preferred",
        "note": "Direct publish authorized (2026-12-26) in real patient/caregiver communities (Douban groups, Tieba); mandatory nurturing; zero hard promo, URLs, or political/sensitive topics.",
    },
    "jike": {
        "origin": "https://web.okjike.com",
        "publishUrl": "https://web.okjike.com",
        "tier": "optional_deferred",
        "dailyLimit": 1,
        "minCooldownHours": 24,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": False,
        "defaultAction": "deferred",
        "browserMode": "attach_preferred",
        "note": "Deferred while unlogged / low end-user priority.",
    },
    "v2ex": {
        "origin": "https://www.v2ex.com",
        "publishUrl": None,
        "tier": "hard_banned_unless_explicit_auth",
        "dailyLimit": 0,
        "minCooldownHours": 9999,
        "allowExternalUrl": False,
        "autoExecuteWhenLoggedIn": False,
        "defaultAction": "blocked_by_policy",
        "browserMode": "disabled",
        "note": "Hard-banned unless explicitly authorized per post.",
    },
}

# Anti-AI & anti-blogger template phrase checks (per PLAN-STUDIO-GROWTH-COMMERCIALIZATION-20261224 rev 4)
BANNED_PHRASES = [
    "核心动作",
    "效率高了很多",
    "建议收藏",
    "评论区抄个作业",
    "闭环",
    "痛点",
    "干货满满",
    "保姆级教程",
    "强烈推荐",
    "家人们",
    "姐妹们",
    "宝子们",
    "一文看懂",
    "底层逻辑",
    "赋能",
    "抓手",
    "私信我领",
    "记得点赞关注",
    "关注不迷路",
    "评论区聊聊",
    "#独立开发",
    "#iOSDev",
    "#indiedev",
    "练习链路",
    "学习流",
]

# Political, legal, and high-risk medical safety guardrails (2026-12-26, user-explicit)
SENSITIVE_SAFETY_PHRASES = [
    "政治",
    "党派",
    "政府",
    "国家领导",
    "领导人",
    "上访",
    "维权",
    "游行",
    "抗议",
    "选举",
    "台独",
    "港独",
    "疆独",
    "藏独",
    "翻墙",
    "科学上网",
    "VPN",
    "包治百病",
    "根治",
    "保证治愈",
    "治愈率",
    "代替医生",
    "不用去医院",
    "擅自停药",
    "停药",
    "保过",
]

READY_LOGIN_STATES = {"attached_ready", "authenticated", "logged_in", "vault_and_api_ready"}
COMPLETED_STATES = {"posted", "published", "live", "archived", "skipped"}
STAGED_STATES = {"staged_in_chrome_editor", "draft_box_saved"}


def utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso(ts: str | None) -> datetime.datetime | None:
    if not ts:
        return None
    try:
        return datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except Exception:
        return None


def read_json(path: pathlib.Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def atomic_write_text(path: pathlib.Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def atomic_write_json(path: pathlib.Path, payload: dict) -> None:
    atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def lint_draft_file(channel: str, rel_file: str | None) -> dict:
    issues: list[str] = []
    if not rel_file:
        return {"ok": False, "issues": ["missing_file_path"], "path": None}
    full_path = DRAFTS_DIR / rel_file
    if not full_path.exists():
        return {"ok": False, "issues": [f"file_not_found:{rel_file}"], "path": str(full_path)}

    text = full_path.read_text(encoding="utf-8")
    for phrase in BANNED_PHRASES:
        if phrase in text:
            issues.append(f"banned_ai_or_blogger_phrase:{phrase}")
    for phrase in SENSITIVE_SAFETY_PHRASES:
        if phrase in text:
            issues.append(f"sensitive_or_risk_phrase:{phrase}")

    # Check numbered list template smell on Xiaohongshu
    if channel == "xiaohongshu":
        numbered_hits = re.findall(r"(?m)^\s*[1-9][\.、]\s+", text)
        if len(numbered_hits) >= 3:
            issues.append("template_numbered_list_3plus")
        # External URL check in main body
        if re.search(r"https?://", text):
            issues.append("external_url_forbidden_in_xiaohongshu")

    return {"ok": len(issues) == 0, "issues": issues, "path": str(full_path)}


def build_queue(now_dt: datetime.datetime | None = None) -> dict:
    now_dt = now_dt or datetime.datetime.now(datetime.timezone.utc)
    now = now_dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    login_data = read_json(LOGIN_HEALTH_FILE, {"channels": []})
    login_map = {
        c.get("channel"): c
        for c in login_data.get("channels", [])
        if isinstance(c, dict) and c.get("channel")
    }

    status_data = read_json(STATUS_FILE, {"items": []})
    items = [it for it in status_data.get("items", []) if isinstance(it, dict) and it.get("id")]

    # Compute authoritative recent publish counts & last publish timestamp per channel
    # by merging status.json, nurture-log.json, and growth-ledger.json (deduped by channel + minute).
    channel_recent_events: dict[str, set[str]] = {}
    channel_last_action: dict[str, datetime.datetime] = {}

    def record_publish_event(ch: str | None, ts: datetime.datetime | None, event_key: str) -> None:
        if not ch or not ts:
            return
        if ch not in channel_last_action or ts > channel_last_action[ch]:
            channel_last_action[ch] = ts
        if (now_dt - ts).total_seconds() <= 86400:
            channel_recent_events.setdefault(ch, set()).add(event_key)

    for it in items:
        ch = it.get("channel")
        ts = parse_iso(it.get("postedAt") or it.get("publishedAt") or it.get("stagedAt"))
        if ch and ts:
            record_publish_event(ch, ts, f"status:{it.get('id') or ts.isoformat()}")

    nurture_data = read_json(NURTURE_LOG_FILE, {"entries": []})
    for entry in nurture_data.get("entries", []):
        if not isinstance(entry, dict):
            continue
        ts = parse_iso(entry.get("timestamp") or entry.get("at"))
        if not ts:
            continue
        actions = entry.get("actions")
        if isinstance(actions, list) and actions:
            for idx, act in enumerate(actions):
                if not isinstance(act, dict):
                    continue
                act_type = str(act.get("type") or "")
                ch = act.get("channel")
                if ch and re.search(r"publish|post|answer|thread", act_type, re.I):
                    key = str(act.get("draftId") or act.get("mainUrl") or act.get("postUrl") or f"nurture:{ts.isoformat()}:{idx}")
                    record_publish_event(ch, ts, key)
        else:
            act_type = str(entry.get("action") or "")
            ch = entry.get("channel")
            if ch and re.search(r"publish|post|answer|thread", act_type, re.I):
                key = str(entry.get("targetUrl") or f"nurture:{ts.isoformat()}")
                record_publish_event(ch, ts, key)

    growth_data = read_json(GROWTH_LEDGER_FILE, {"items": []})
    for git in growth_data.get("items", []):
        if not isinstance(git, dict):
            continue
        st = str(git.get("status") or "")
        ch = git.get("channel")
        if ch in CHANNEL_POLICY and st in ("published", "posted", "live", "published_under_review"):
            ts = parse_iso(git.get("publishedAt") or git.get("postedAt"))
            if ts:
                record_publish_event(ch, ts, f"ledger:{git.get('id') or ts.isoformat()}")

    channel_recent_24h: dict[str, int] = {ch: len(evts) for ch, evts in channel_recent_events.items()}

    buckets: dict[str, list[dict]] = {
        "readyNow": [],
        "stagedAwaitingClick": [],
        "waitingForLogin": [],
        "blockedByLint": [],
        "blockedByPolicy": [],
        "cooldown": [],
        "completed": [],
    }

    for it in items:
        ch = it.get("channel", "unknown")
        st = it.get("status", "draft")
        pol = CHANNEL_POLICY.get(ch, {
            "tier": "human_confirm_required",
            "dailyLimit": 1,
            "minCooldownHours": 24,
            "autoExecuteWhenLoggedIn": False,
            "defaultAction": "prepare_for_review",
            "browserMode": "attach_preferred",
        })
        login_rec = login_map.get(ch, {})
        login_status = login_rec.get("status", "needs_login")
        logged_in = login_status in READY_LOGIN_STATES

        rel_file = it.get("file") or it.get("path")
        lint = lint_draft_file(ch, rel_file)
        enriched = {
            "id": it.get("id"),
            "product": it.get("product"),
            "channel": ch,
            "status": st,
            "title": it.get("title"),
            "file": rel_file,
            "browserMode": pol.get("browserMode", "attach_preferred"),
            "chromeProfile": login_data.get("chromeProfile", "Greyson (Default)"),
            "loginStatus": login_status,
            "loggedIn": logged_in,
            "publishUrl": pol.get("publishUrl"),
            "targetAction": pol.get("defaultAction"),
            "tier": pol.get("tier"),
            "lintOk": lint["ok"],
            "lintIssues": lint["issues"],
            "updatedAt": it.get("updatedAt") or it.get("createdAt"),
            "note": it.get("note"),
        }

        if st in COMPLETED_STATES:
            buckets["completed"].append(enriched)
            continue

        if ch == "v2ex" or pol.get("tier") in ("hard_banned_unless_explicit_auth", "disabled_by_policy"):
            enriched["reason"] = "channel_hard_banned_by_policy"
            buckets["blockedByPolicy"].append(enriched)
            continue

        if pol.get("tier") == "optional_deferred":
            enriched["reason"] = "channel_deferred_by_policy"
            buckets["blockedByPolicy"].append(enriched)
            continue

        if st in STAGED_STATES:
            enriched["reason"] = "already_staged_in_browser_editor"
            buckets["stagedAwaitingClick"].append(enriched)
            continue

        if not lint["ok"]:
            enriched["reason"] = "failed_anti_ai_or_channel_lint"
            buckets["blockedByLint"].append(enriched)
            continue

        if not logged_in:
            enriched["reason"] = f"waiting_for_user_login:{ch}"
            buckets["waitingForLogin"].append(enriched)
            continue

        # Cooldown & daily limit check
        used_24h = channel_recent_24h.get(ch, 0)
        if used_24h >= pol.get("dailyLimit", 1):
            enriched["reason"] = f"daily_limit_reached:{used_24h}/{pol.get('dailyLimit', 1)}"
            buckets["cooldown"].append(enriched)
            continue

        last_ts = channel_last_action.get(ch)
        if last_ts:
            elapsed_h = (now_dt - last_ts).total_seconds() / 3600.0
            min_cd = pol.get("minCooldownHours", 12)
            if elapsed_h < min_cd:
                enriched["reason"] = f"cooldown_active:{round(min_cd - elapsed_h, 1)}h_left"
                buckets["cooldown"].append(enriched)
                continue

        if pol.get("autoExecuteWhenLoggedIn"):
            enriched["reason"] = "logged_in_and_lint_passed_ready_for_auto_dispatch"
            buckets["readyNow"].append(enriched)
        else:
            enriched["reason"] = "logged_in_human_confirm_required"
            buckets["readyNow"].append(enriched)

    channel_summary = []
    for ch, pol in CHANNEL_POLICY.items():
        lrec = login_map.get(ch, {})
        last_ts = channel_last_action.get(ch)
        elapsed_h = round((now_dt - last_ts).total_seconds() / 3600.0, 1) if last_ts else None
        min_cd = pol.get("minCooldownHours", 12)
        cooldown_left = round(max(0.0, min_cd - elapsed_h), 1) if elapsed_h is not None else 0.0
        channel_summary.append({
            "channel": ch,
            "loginStatus": lrec.get("status", "needs_login"),
            "tier": pol["tier"],
            "autoExecuteWhenLoggedIn": pol["autoExecuteWhenLoggedIn"],
            "dailyLimit": pol["dailyLimit"],
            "used24h": channel_recent_24h.get(ch, 0),
            "minCooldownHours": min_cd,
            "lastPublishAt": last_ts.replace(microsecond=0).isoformat().replace("+00:00", "Z") if last_ts else None,
            "hoursSinceLastPublish": elapsed_h,
            "cooldownHoursLeft": cooldown_left,
            "publishUrl": pol.get("publishUrl"),
            "sessionId": lrec.get("sessionId"),
        })

    return {
        "schemaVersion": 1,
        "updatedAt": now,
        "defaultPromotionBrowser": {
            "mode": "attach_preferred",
            "nativeBrowserProduct": "chrome",
            "chromeProfile": login_data.get("chromeProfile", "Greyson (Default)"),
            "nativeMatchAllWindows": True,
        },
        "counts": {k: len(v) for k, v in buckets.items()},
        "channels": channel_summary,
        "queue": buckets,
    }


def render_report(q: dict) -> str:
    c = q["counts"]
    lines = [
        f"# 自动化推广发布队列状态（{q['updatedAt']}）",
        "",
        f"- 推广浏览器：`{q['defaultPromotionBrowser']['chromeProfile']}` / `{q['defaultPromotionBrowser']['mode']}`",
        f"- 可立即自动执行：**{c['readyNow']}** ｜ 已装填待点发布/保存：**{c['stagedAwaitingClick']}** ｜ 待你登录：**{c['waitingForLogin']}** ｜ 文案质检拦截：**{c['blockedByLint']}** ｜ 策略拦截：**{c['blockedByPolicy']}** ｜ 冷却中：**{c['cooldown']}** ｜ 已完成：**{c['completed']}**",
        "",
        "## 渠道登录与自动化策略",
    ]
    for ch in q["channels"]:
        auto_label = "登录后自动推进" if ch["autoExecuteWhenLoggedIn"] else "需确认/暂缓"
        lines.append(
            f"- **{ch['channel']}**：`{ch['loginStatus']}`（{auto_label}，今日配额 {ch['used24h']}/{ch['dailyLimit']}）"
        )
    if q["queue"]["waitingForLogin"]:
        lines.extend(["", "## 等待你登录的草稿（登录后下一轮自动接管）"])
        for it in q["queue"]["waitingForLogin"]:
            lines.append(f"- `{it['id']}` ({it['product']} / {it['channel']}) -> {it['publishUrl']}")
    if q["queue"]["blockedByLint"]:
        lines.extend(["", "## 被反 AI / 渠道质检拦截（需先改成素人表达再放行）"])
        for it in q["queue"]["blockedByLint"]:
            lines.append(f"- `{it['id']}` ({it['product']} / {it['channel']}) -> {', '.join(it['lintIssues'])}")
    if q["queue"]["stagedAwaitingClick"]:
        lines.extend(["", "## 已装填到 Chrome 编辑页"])
        for it in q["queue"]["stagedAwaitingClick"]:
            lines.append(f"- `{it['id']}` ({it['title'] or it['file']})")
    return "\n".join(lines) + "\n"


def cmd_sync(_args) -> int:
    q = build_queue()
    atomic_write_json(QUEUE_FILE, q)
    atomic_write_text(REPORT_FILE, render_report(q))
    print(json.dumps({"ok": True, "updatedAt": q["updatedAt"], "counts": q["counts"]}, ensure_ascii=False, indent=2))
    return 0


def cmd_next(_args) -> int:
    q = build_queue()
    atomic_write_json(QUEUE_FILE, q)
    ready = q["queue"]["readyNow"]
    print(json.dumps({
        "ok": True,
        "hasNext": len(ready) > 0,
        "nextItem": ready[0] if ready else None,
        "counts": q["counts"],
    }, ensure_ascii=False, indent=2))
    return 0


def cmd_lint(_args) -> int:
    status_data = read_json(STATUS_FILE, {"items": []})
    results = []
    for it in status_data.get("items", []):
        if isinstance(it, dict) and it.get("id"):
            res = lint_draft_file(it.get("channel", ""), it.get("file") or it.get("path"))
            results.append({"id": it["id"], "channel": it.get("channel"), "status": it.get("status"), **res})
    print(json.dumps({"ok": True, "results": results}, ensure_ascii=False, indent=2))
    return 0


def cmd_record_login(args) -> int:
    data = read_json(LOGIN_HEALTH_FILE, {"schemaVersion": 1, "channels": []})
    now = utc_now()
    found = False
    for ch in data.get("channels", []):
        if isinstance(ch, dict) and ch.get("channel") == args.channel:
            ch["status"] = args.status
            ch["lastVerifiedAt"] = now
            ch["blocker"] = args.blocker
            if args.url:
                ch["verifiedUrl"] = args.url
            if args.session_id:
                ch["sessionId"] = args.session_id
            if args.tab_id:
                ch["tabId"] = args.tab_id
            if args.window_id:
                ch["windowId"] = args.window_id
            found = True
            break
    if not found:
        pol = CHANNEL_POLICY.get(args.channel, {})
        rec = {
            "channel": args.channel,
            "origin": pol.get("origin"),
            "tier": pol.get("tier", "human_confirm_required"),
            "loginMethod": "chrome_greyson_profile",
            "status": args.status,
            "lastVerifiedAt": now,
            "blocker": args.blocker,
            "browserMode": "attach_preferred",
        }
        if args.url:
            rec["verifiedUrl"] = args.url
        if args.session_id:
            rec["sessionId"] = args.session_id
        if args.tab_id:
            rec["tabId"] = args.tab_id
        if args.window_id:
            rec["windowId"] = args.window_id
        data.setdefault("channels", []).append(rec)
    data["updatedAt"] = now
    atomic_write_json(LOGIN_HEALTH_FILE, data)
    return cmd_sync(args)


def cmd_mark(args) -> int:
    data = read_json(STATUS_FILE, {"schemaVersion": 1, "items": []})
    now = utc_now()
    matched = False
    for it in data.get("items", []):
        if isinstance(it, dict) and it.get("id") == args.id:
            it["status"] = args.status
            it["updatedAt"] = now
            if args.status in ("posted", "published", "live"):
                it["postedAt"] = now
            elif args.status in STAGED_STATES:
                it["stagedAt"] = now
            if args.post_url:
                it["postUrl"] = args.post_url
            if args.note:
                it["note"] = args.note
            matched = True
            break
    if not matched:
        print(json.dumps({"ok": False, "error": f"draft_id_not_found:{args.id}"}, ensure_ascii=False))
        return 1
    data["updatedAt"] = now
    atomic_write_json(STATUS_FILE, data)
    return cmd_sync(args)


def main() -> int:
    parser = argparse.ArgumentParser(description="Growth publish queue & guardrail dispatcher")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("sync", help="Recompute publish-queue.json and publish-report.md")
    sub.add_parser("next", help="Return next executable item for automated dispatch")
    sub.add_parser("lint", help="Run anti-AI & channel-policy lint across all drafts")

    p_login = sub.add_parser("record-login", help="Record verified Greyson Chrome channel login status")
    p_login.add_argument("--channel", required=True)
    p_login.add_argument("--status", required=True)
    p_login.add_argument("--url")
    p_login.add_argument("--session-id")
    p_login.add_argument("--tab-id")
    p_login.add_argument("--window-id")
    p_login.add_argument("--blocker")

    p_mark = sub.add_parser("mark", help="Record stage/publish outcome for a draft")
    p_mark.add_argument("--id", required=True)
    p_mark.add_argument("--status", required=True)
    p_mark.add_argument("--post-url")
    p_mark.add_argument("--note")

    args = parser.parse_args()
    if args.cmd in (None, "sync"):
        return cmd_sync(args)
    if args.cmd == "next":
        return cmd_next(args)
    if args.cmd == "lint":
        return cmd_lint(args)
    if args.cmd == "record-login":
        return cmd_record_login(args)
    if args.cmd == "mark":
        return cmd_mark(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
