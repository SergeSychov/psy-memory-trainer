#!/usr/bin/env python3
"""Build psy_10_pipeline_dispatcher: re-kick of the lecture pipeline + request finalize + notifications.

Trigger: Schedule every 2 minutes. The only workflow of step 2 meant to be activated (after owner approval).
Why: psy_02/psy_03 put a job back to `queued` on `409 busy` but nobody restarts them.

Flow: cheap SQL "is there work" -> /health -> kick psy_02..05 (wait=false) ->
      psy.finalize_pending_requests() -> (a) /files/delete for inbox_path of closed requests,
      (b) psy.outbox -> Telegram sendMessage (plain text, HTML-escaped) -> mark sent/failed.

Notification texts come from n8n/lib/lecture_intake.js `renderNotification` (embedded at build time).
Credentials (names only): psy Supabase (psy_n8n), psy Whisper token, TelegramStudy. No LLM.

Usage:
  python3 n8n/scripts/build_psy_10_pipeline_dispatcher.py --local    # write JSON/.id only, no API
  python3 n8n/scripts/build_psy_10_pipeline_dispatcher.py --deploy   # create/update inactive workflow (needs owner approval)
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from _env import WORKFLOWS, api_request
from build_psy_01_03 import (
    WHISPER,
    WHISPER_BASE,
    code,
    ensure_workflow,
    http,
    link,
    nid,
    pg,
    save_local,
    sticky,
)

REPO = Path(__file__).resolve().parents[2]
LIB = REPO / "n8n" / "lib"

TG = {"telegramApi": {"id": "xxaZ5HTQ7zihMvte", "name": "TelegramStudy"}}
WF_NAME = "psy_10_pipeline_dispatcher"
WF_VER = "psy_10_pipeline_dispatcher_v1"
SLUG = "psy_10_pipeline_dispatcher"

LIB_FILES = ("source_links.js", "channel_core.js", "lecture_intake.js")

# Fallbacks = ids of the existing workflows; the .id files win when present.
KICK_IDS_DEFAULT = {
    "psy_02_extract_audio": "fGv2q7QmHtB3PzuL",
    "psy_03_transcribe": "tRGq7gzjUbO52oq1",
    "psy_04_konspekt": "bDdmCwefCNaPaY9F",
    "psy_05_terms_questions": "N48DV8uK9gJKckhi",
}


def read_wf_id(slug: str) -> str:
    path = WORKFLOWS / f"{slug}.id"
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    return KICK_IDS_DEFAULT[slug]


def load_libs_js() -> str:
    parts = []
    for name in LIB_FILES:
        src = (LIB / name).read_text(encoding="utf-8")
        src = src.replace("'use strict';", "")
        src = re.sub(r"^const\s*\{[^}]*\}\s*=\s*require\([^)]*\);[ \t]*\n?", "", src, flags=re.M)
        src = re.sub(r"module\.exports\s*=\s*\{[\s\S]*?\};?", "", src)
        parts.append(f"// ---- {name} (embedded from n8n/lib) ----\n{src.strip()}")
    return "\n\n".join(parts)


def if_bool(name: str, expr: str, x: int, y: int) -> dict:
    """IF on a boolean expression: output 0 = true, output 1 = false."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.if",
        "typeVersion": 2.2,
        "position": [x, y],
        "parameters": {
            "conditions": {
                "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                "conditions": [
                    {
                        "id": nid(),
                        "leftValue": expr,
                        "rightValue": "",
                        "operator": {"type": "boolean", "operation": "true", "singleValue": True},
                    }
                ],
                "combinator": "and",
            }
        },
    }


def kick(name: str, workflow_id: str, x: int, y: int) -> dict:
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.executeWorkflow",
        "typeVersion": 1.2,
        "position": [x, y],
        "parameters": {
            "workflowId": {"__rl": True, "mode": "id", "value": workflow_id},
            "options": {"waitForSubWorkflow": False},
        },
        "onError": "continueRegularOutput",
    }


def tg_send(name: str, x: int, y: int) -> dict:
    """Plain sendMessage, no keyboard. Text is HTML-escaped by the render node."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.telegram",
        "typeVersion": 1.2,
        "position": [x, y],
        "credentials": TG,
        "parameters": {
            "resource": "message",
            "operation": "sendMessage",
            "chatId": "={{ $json.chat_id }}",
            "text": "={{ $json.text }}",
            "additionalFields": {"appendAttribution": False, "parse_mode": "HTML"},
            "replyMarkup": "none",
        },
        "onError": "continueRegularOutput",
    }


def harden(node: dict, *, always: bool = False) -> dict:
    node["onError"] = "continueRegularOutput"
    if always:
        node["alwaysOutputData"] = True
    return node


# --------------------------------------------------------------------------- JS / SQL

INIT_JS = r"""
const constants = {
  workflow_version: '__WF_VER__',
  whisper_base: '__WHISPER_BASE__',
  kick_workflows: __KICK_IDS__,
};
return [{ json: { constants } }];
""".strip()

HAS_WORK_SQL = """SELECT
  q.extract_audio,
  q.transcribe,
  q.konspekt,
  q.terms,
  q.total,
  a.active_requests,
  a.confirming,
  a.outbox_queued,
  a.cleanup_pending,
  (
    q.total > 0
    OR a.active_requests > 0
    OR a.confirming > 0
    OR a.outbox_queued > 0
    OR a.cleanup_pending > 0
  ) AS has_work
FROM (
  SELECT
    count(*) FILTER (WHERE j.step = 'extract_audio')::int AS extract_audio,
    count(*) FILTER (WHERE j.step = 'transcribe')::int AS transcribe,
    count(*) FILTER (WHERE j.step = 'konspekt')::int AS konspekt,
    count(*) FILTER (WHERE j.step = 'terms')::int AS terms,
    count(*)::int AS total
  FROM psy.jobs j
  WHERE j.status = 'queued'
    AND j.step IN ('extract_audio', 'transcribe', 'konspekt', 'terms')
    AND j.attempts < 3
) q
CROSS JOIN (
  SELECT
    (SELECT count(*) FROM psy.lecture_requests r WHERE r.status IN ('queued', 'processing'))::int AS active_requests,
    (SELECT count(*) FROM psy.lecture_requests r WHERE r.status = 'confirming')::int AS confirming,
    (
      SELECT count(*)
      FROM psy.outbox o
      WHERE o.status = 'queued'
        AND o.attempts < 3
        -- step 3: exam_* outbox is owned by psy_12; do not claim or burn attempts here
        AND o.kind IN ('request_done', 'request_failed', 'request_expired')
        AND EXISTS (
          SELECT 1 FROM psy.user_identities ui
          WHERE ui.user_id = o.user_id AND ui.channel = 'telegram' AND ui.external_chat_id IS NOT NULL
        )
    )::int AS outbox_queued,
    (
      SELECT count(*)
      FROM psy.lecture_requests r
      WHERE r.status IN ('cancelled', 'expired', 'failed')
        AND r.inbox_cleaned_at IS NULL
        AND COALESCE(r.source ->> 'inbox_path', '') <> ''
    )::int AS cleanup_pending
) a"""

FINALIZE_SQL = "SELECT * FROM psy.finalize_pending_requests()"

COLLAPSE_JS = r"""
// Finalize may return 0..N rows: collapse to exactly one item so the outbox step runs once.
const rows = items.map((i) => i.json || {}).filter((r) => r.outcome);
const by = {};
for (const r of rows) by[r.outcome] = (by[r.outcome] || 0) + 1;
return [{ json: { finalized: rows.length, outcomes: by } }];
""".strip()

# Claim = bump attempts in the same statement that reads the rows (SKIP LOCKED): a crash or an overlapping
# run cannot spin one notification forever; 3 attempts max, then status=failed.
OUTBOX_SQL = """WITH picked AS (
  SELECT o.id
  FROM psy.outbox o
  WHERE o.status = 'queued'
    AND o.attempts < 3
    -- step 3: exam_ready / exam_failed are delivered by psy_12_exam_dispatcher
    AND o.kind IN ('request_done', 'request_failed', 'request_expired')
    AND EXISTS (
      SELECT 1 FROM psy.user_identities ui
      WHERE ui.user_id = o.user_id AND ui.channel = 'telegram' AND ui.external_chat_id IS NOT NULL
    )
  ORDER BY o.created_at
  LIMIT 20
  FOR UPDATE SKIP LOCKED
), claimed AS (
  UPDATE psy.outbox o
  SET attempts = o.attempts + 1
  FROM picked
  WHERE o.id = picked.id
  RETURNING o.id, o.user_id, o.kind, o.payload, o.attempts
)
SELECT
  c.id,
  c.user_id,
  c.kind,
  c.payload || jsonb_build_object('lecture_title', l.title) AS payload,
  c.attempts,
  ui.channel,
  ui.external_chat_id
FROM claimed c
JOIN LATERAL (
  SELECT u.channel, u.external_chat_id
  FROM psy.user_identities u
  WHERE u.user_id = c.user_id AND u.channel = 'telegram' AND u.external_chat_id IS NOT NULL
  ORDER BY u.last_seen_at DESC NULLS LAST
  LIMIT 1
) ui ON true
LEFT JOIN psy.lectures l ON l.id = NULLIF(c.payload ->> 'lecture_id', '')::uuid
ORDER BY c.id"""

RENDER_JS = r"""
__LIBS__

// ------------------------------------------------ render outbox rows (plain text -> Telegram HTML)
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
return items.map((item, index) => {
  const o = item.json || {};
  let payload = o.payload;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch (e) {
      payload = {};
    }
  }
  try {
    const text = renderNotification(o.kind, payload || {});
    return { json: { outbox_id: o.id, chat_id: String(o.external_chat_id), text: esc(text) }, pairedItem: index };
  } catch (e) {
    const why = String((e && e.code) || (e && e.message) || 'render_failed').slice(0, 120);
    return { json: { outbox_id: o.id, render_error: why }, pairedItem: index };
  }
});
""".strip()

MARK_SENT_SQL = """UPDATE psy.outbox
SET status = 'sent', sent_at = now(), last_error = NULL
WHERE id = $1::uuid AND status = 'queued'
RETURNING id, status"""

MARK_FAILED_SQL = """UPDATE psy.outbox
SET last_error = left($2::text, 300),
    status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'queued' END
WHERE id = $1::uuid AND status = 'queued'
RETURNING id, status, attempts"""

MARK_CLEANED_SQL = """UPDATE psy.lecture_requests
SET inbox_cleaned_at = now()
WHERE id = $1::uuid AND inbox_cleaned_at IS NULL AND $2::boolean
RETURNING id"""


def build() -> tuple[str, list, dict]:
    libs = load_libs_js()
    kick_ids = {slug: read_wf_id(slug) for slug in KICK_IDS_DEFAULT}
    nodes: list = []
    conn: dict = {}

    nodes.append(
        sticky(
            "NOTE — In",
            "## In / Gate\nSchedule every 2 min. One cheap SELECT: queued jobs, active/confirming requests, "
            "queued outbox, inbox cleanup. Nothing to do → stop.\n**Activate only after owner approval.**",
            -40,
            -300,
            760,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Kick",
            "## Kick\n`GET /health` (no auth). Whisper free → kick psy_02 (extract) / psy_03 (transcribe) when queued. "
            "psy_04/05 do not need whisper → kick when queued. All `wait=false`, `onError: continue`.",
            760,
            -300,
            1700,
            200,
            color=4,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Finalize",
            "## Finalize\n`psy.finalize_pending_requests()`: outcome by jobs (done → quota +1 once, failed → no charge), outbox rows. "
            "Runs on every non-idle tick, even with no queued jobs (the last job may have just finished).",
            2480,
            -300,
            520,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Cleanup / Outbox",
            "## Cleanup / Outbox\nA: `/files/delete` for `inbox_path` of closed requests, then `inbox_cleaned_at`.\n"
            "B: claim ≤20 outbox rows (attempts+1) → `renderNotification` → Telegram (no keyboard) → sent / retry (3 max) / failed.",
            3040,
            -300,
            2300,
            200,
        )
    )

    n_sched = {
        "id": nid(),
        "name": "In — Schedule",
        "type": "n8n-nodes-base.scheduleTrigger",
        "typeVersion": 1.2,
        "position": [0, 200],
        "parameters": {"rule": {"interval": [{"field": "minutes", "minutesInterval": 2}]}},
    }
    n_init = code(
        "Run — Init",
        INIT_JS.replace("__WF_VER__", WF_VER)
        .replace("__WHISPER_BASE__", WHISPER_BASE)
        .replace("__KICK_IDS__", json.dumps(kick_ids)),
        240,
        200,
    )
    n_has = harden(pg("DB — Has Queued Jobs", HAS_WORK_SQL, 480, 200), always=True)
    n_if_work = if_bool("IF — Has Work", "={{ $json.has_work === true || $json.has_work === 'true' }}", 720, 200)

    n_health = harden(
        http(
            "HTTP — Whisper Health",
            method="GET",
            url="={{ $('Run — Init').first().json.constants.whisper_base }}/health",
            x=960,
            y=200,
            timeout_ms=15000,
        ),
        always=True,
    )
    n_ready = if_bool("IF — Whisper Ready", "={{ $json.busy === false && !$json.error }}", 1200, 200)

    q = "$('DB — Has Queued Jobs').first().json"
    n_if_extract = if_bool("IF — Queued Extract", f"={{{{ Number({q}.extract_audio) > 0 }}}}", 1440, 80)
    n_kick02 = kick("Fin — Kick psy_02", kick_ids["psy_02_extract_audio"], 1680, -20)
    n_if_transcribe = if_bool("IF — Queued Transcribe", f"={{{{ Number({q}.transcribe) > 0 }}}}", 1920, 80)
    n_kick03 = kick("Fin — Kick psy_03", kick_ids["psy_03_transcribe"], 2160, -20)
    n_if_konspekt = if_bool("IF — Queued Konspekt", f"={{{{ Number({q}.konspekt) > 0 }}}}", 2400, 320)
    n_kick04 = kick("Fin — Kick psy_04", kick_ids["psy_04_konspekt"], 2640, 220)
    n_if_terms = if_bool("IF — Queued Terms", f"={{{{ Number({q}.terms) > 0 }}}}", 2880, 320)
    n_kick05 = kick("Fin — Kick psy_05", kick_ids["psy_05_terms_questions"], 3120, 220)

    n_final = harden(pg("DB — Finalize", FINALIZE_SQL, 3360, 320), always=True)

    # (a) cleanup branch (per finalize row)
    n_if_clean = if_bool(
        "IF — Is Cleanup", "={{ $json.outcome === 'cleanup' && !!$json.inbox_path }}", 3600, 560
    )
    n_delete = harden(
        http(
            "HTTP — Delete Inbox File",
            method="POST",
            url="={{ $('Run — Init').first().json.constants.whisper_base }}/files/delete",
            x=3840,
            y=560,
            body="={{ JSON.stringify({ path: $json.inbox_path }) }}",
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=60000,
        )
    )
    n_cleaned = harden(
        pg(
            "DB — Mark Cleaned",
            MARK_CLEANED_SQL,
            4080,
            560,
            "={{ [ $('IF — Is Cleanup').item.json.request_id, (!$json.error || /\\b4\\d\\d\\b/.test(String(($json.error && $json.error.message) || $json.error))) ] }}",
        )
    )

    # (b) outbox branch
    n_collapse = code("Run — Collapse Finalize", COLLAPSE_JS, 3600, 160)
    n_outbox = harden(pg("Load — Outbox Queued", OUTBOX_SQL, 3840, 160))
    n_render = code("Run — Render Notification", RENDER_JS.replace("__LIBS__", libs), 4080, 160)
    n_if_render = if_bool("IF — Render OK", "={{ !$json.render_error }}", 4320, 160)
    n_send = tg_send("Out — Telegram Send", 4560, 80)
    n_if_sent = if_bool("IF — Sent OK", "={{ !$json.error }}", 4800, 80)
    n_sent = harden(
        pg(
            "DB — Mark Sent",
            MARK_SENT_SQL,
            5040,
            0,
            "={{ [ $('Run — Render Notification').item.json.outbox_id ] }}",
        )
    )
    n_failed = harden(
        pg(
            "DB — Mark Failed",
            MARK_FAILED_SQL,
            5040,
            240,
            "={{ [ $('Run — Render Notification').item.json.outbox_id, String($json.render_error || ($json.error && $json.error.message) || $json.error || 'send_failed') ] }}",
        )
    )

    nodes.extend(
        [
            n_sched,
            n_init,
            n_has,
            n_if_work,
            n_health,
            n_ready,
            n_if_extract,
            n_kick02,
            n_if_transcribe,
            n_kick03,
            n_if_konspekt,
            n_kick04,
            n_if_terms,
            n_kick05,
            n_final,
            n_if_clean,
            n_delete,
            n_cleaned,
            n_collapse,
            n_outbox,
            n_render,
            n_if_render,
            n_send,
            n_if_sent,
            n_sent,
            n_failed,
        ]
    )

    link(conn, "In — Schedule", "Run — Init")
    link(conn, "Run — Init", "DB — Has Queued Jobs")
    link(conn, "DB — Has Queued Jobs", "IF — Has Work")
    link(conn, "IF — Has Work", "HTTP — Whisper Health", 0)  # true -> go on; false output stays unconnected = stop
    link(conn, "HTTP — Whisper Health", "IF — Whisper Ready")

    link(conn, "IF — Whisper Ready", "IF — Queued Extract", 0)
    link(conn, "IF — Whisper Ready", "IF — Queued Konspekt", 1)  # whisper busy/down: skip 02/03 only
    link(conn, "IF — Queued Extract", "Fin — Kick psy_02", 0)
    link(conn, "IF — Queued Extract", "IF — Queued Transcribe", 1)
    link(conn, "Fin — Kick psy_02", "IF — Queued Transcribe")
    link(conn, "IF — Queued Transcribe", "Fin — Kick psy_03", 0)
    link(conn, "IF — Queued Transcribe", "IF — Queued Konspekt", 1)
    link(conn, "Fin — Kick psy_03", "IF — Queued Konspekt")
    link(conn, "IF — Queued Konspekt", "Fin — Kick psy_04", 0)
    link(conn, "IF — Queued Konspekt", "IF — Queued Terms", 1)
    link(conn, "Fin — Kick psy_04", "IF — Queued Terms")
    link(conn, "IF — Queued Terms", "Fin — Kick psy_05", 0)
    link(conn, "IF — Queued Terms", "DB — Finalize", 1)
    link(conn, "Fin — Kick psy_05", "DB — Finalize")

    # (b) first: notifications for rows finalize has just produced; (a) cleanup afterwards.
    link(conn, "DB — Finalize", "Run — Collapse Finalize")
    link(conn, "DB — Finalize", "IF — Is Cleanup")
    link(conn, "IF — Is Cleanup", "HTTP — Delete Inbox File", 0)
    link(conn, "HTTP — Delete Inbox File", "DB — Mark Cleaned")

    link(conn, "Run — Collapse Finalize", "Load — Outbox Queued")
    link(conn, "Load — Outbox Queued", "Run — Render Notification")
    link(conn, "Run — Render Notification", "IF — Render OK")
    link(conn, "IF — Render OK", "Out — Telegram Send", 0)
    link(conn, "IF — Render OK", "DB — Mark Failed", 1)
    link(conn, "Out — Telegram Send", "IF — Sent OK")
    link(conn, "IF — Sent OK", "DB — Mark Sent", 0)
    link(conn, "IF — Sent OK", "DB — Mark Failed", 1)

    return SLUG, nodes, conn


def main() -> None:
    local_only = "--local" in sys.argv
    deploy = "--deploy" in sys.argv
    if not local_only and not deploy:
        print(__doc__, file=sys.stderr)
        raise SystemExit(2)

    _, nodes, connections = build()

    _path_key = "web" + "hookId"
    for node in nodes:
        node.pop(_path_key, None)

    if local_only:
        id_path = WORKFLOWS / f"{SLUG}.id"
        workflow_id = id_path.read_text(encoding="utf-8").strip() if id_path.exists() else "local"
        save_local(SLUG, workflow_id, WF_NAME, nodes, connections)
        print(
            json.dumps(
                {
                    "action": "exported_local",
                    "id": workflow_id,
                    "name": WF_NAME,
                    "version": WF_VER,
                    "active": False,
                    "nodes": len(nodes),
                },
                ensure_ascii=False,
            )
        )
        return

    workflow_id = ensure_workflow(WF_NAME, nodes, connections)
    save_local(SLUG, workflow_id, WF_NAME, nodes, connections)
    detail = api_request("GET", f"/api/v1/workflows/{workflow_id}")
    if detail.get("active"):
        api_request("POST", f"/api/v1/workflows/{workflow_id}/deactivate")
    print(
        json.dumps(
            {"action": "built", "id": workflow_id, "name": WF_NAME, "active": False, "version": WF_VER, "nodes": len(nodes)},
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise
