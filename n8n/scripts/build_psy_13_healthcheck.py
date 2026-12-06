#!/usr/bin/env python3
"""Build psy_13_healthcheck: daily + manual bot health checks.

SQL and LLM pings only. No question review. Reports go to the system-admin
Telegram chat loaded from the DB (never hardcoded, never Natalya).
QWEN_COMPAT_BASE is read at runtime from n8n env; the host is not in git.

Usage:
  python3 n8n/scripts/build_psy_13_healthcheck.py --local
"""
from __future__ import annotations

import json
import sys

from _env import WORKFLOWS
from _exam_common import QWEN, QWEN_CHAT_URL, harden, if_bool, tg_send_plain
from build_psy_01_03 import code, http, link, pg, save_local, sticky
from _exam_common import DEEPSEEK

WF_NAME = "psy_13_healthcheck"
WF_VER = "psy_13_healthcheck_v1"
SLUG = "psy_13_healthcheck"
DEEPSEEK_CHAT = "https://api.deepseek.com/chat/completions"

INIT_JS = r"""
const constants = {
  workflow_version: 'psy_13_healthcheck_v1',
  workflow_name: 'psy_13_healthcheck',
  test_course_title: 'test_course',
  monthly_budget_usd: 5,
  stop_ratio: 0.8,
  stuck_pipeline_minutes: 120,
  stuck_flag_review_hours: 24,
};
let qwenBase = '';
try {
  qwenBase = String($env.QWEN_COMPAT_BASE || '').trim().replace(/\/+$/, '');
} catch (_e) {}
const trigger = ($('In — Schedule').isExecuted) ? 'schedule' : 'manual';
return [{ json: { constants, trigger, critic_compat_base: qwenBase, started_at: new Date().toISOString() } }];
""".strip()

ADMIN_SQL = """SELECT
  (SELECT count(*) FROM psy.users u
    WHERE u.is_system_admin
      AND EXISTS (
        SELECT 1 FROM psy.user_identities ui
        WHERE ui.user_id = u.id AND ui.channel = 'telegram' AND ui.external_chat_id IS NOT NULL
      )
  )::int AS admin_chats,
  (
    SELECT ui.external_chat_id
    FROM psy.users u
    JOIN psy.user_identities ui ON ui.user_id = u.id AND ui.channel = 'telegram'
    WHERE u.is_system_admin AND ui.external_chat_id IS NOT NULL
    ORDER BY u.created_at
    LIMIT 1
  ) AS chat_id"""

INTEGRITY_SQL = """SELECT
  EXISTS(SELECT 1 FROM psy.courses c WHERE c.title = 'test_course') AS test_course_ok,
  (SELECT count(*) FROM psy.exam_sets s JOIN psy.courses c ON c.id = s.course_id
     WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke')::int AS smoke_sets,
  EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'psy' AND p.proname = 'flag_exam_item') AS flag_fn_ok,
  EXISTS(SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'psy' AND table_name = 'exam_item_reviews') AS reviews_table_ok,
  EXISTS(SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'psy' AND table_name = 'healthcheck_runs') AS healthcheck_table_ok,
  (
    SELECT count(*) FROM psy.exam_jobs j
    WHERE j.step IN ('parse', 'embed', 'generate')
      AND j.status IN ('queued', 'running')
      AND COALESCE(j.started_at, j.created_at) < now() - interval '120 minutes'
  )::int AS stuck_pipeline,
  (
    SELECT count(*) FROM psy.exam_jobs j
    WHERE j.step = 'review' AND (j.payload ? 'item_id')
      AND j.status IN ('queued', 'running')
      AND j.created_at < now() - interval '24 hours'
  )::int AS stuck_flag_review,
  (
    SELECT COALESCE(sum(lu.cost_usd), 0)
    FROM psy.llm_usage lu
    WHERE lu.created_at >= date_trunc('month', timezone('Europe/Moscow', now())) AT TIME ZONE 'Europe/Moscow'
  ) AS spent_month_usd,
  (
    SELECT ok FROM psy.flag_exam_item(
      (SELECT c.user_id FROM psy.courses c WHERE c.title = 'test_course'),
      (SELECT i.id FROM psy.exam_items i
        JOIN psy.exam_sets s ON s.id = i.exam_set_id
        JOIN psy.courses c ON c.id = s.course_id
        WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1)
    )
  ) AS smoke_flag_ok,
  (
    SELECT reason FROM psy.flag_exam_item(
      (SELECT c.user_id FROM psy.courses c WHERE c.title = 'test_course'),
      (SELECT i.id FROM psy.exam_items i
        JOIN psy.exam_sets s ON s.id = i.exam_set_id
        JOIN psy.courses c ON c.id = s.course_id
        WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1)
    )
  ) AS smoke_flag_reason,
  (
    SELECT reason FROM psy.flag_exam_item(
      gen_random_uuid(),
      (SELECT i.id FROM psy.exam_items i
        JOIN psy.exam_sets s ON s.id = i.exam_set_id
        JOIN psy.courses c ON c.id = s.course_id
        WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1)
    )
  ) AS smoke_foreign_reason"""

SCORE_JS = r"""
const st = $('Run — Init').first().json;
const admin = $('Load — Admin Chat').first().json || {};
const db = $('Load — DB Integrity').first().json || {};
const problems = [];
const push = (ok, code) => { if (!ok) problems.push(code); };

push(db.error === undefined, 'db_integrity_error');
push(db.test_course_ok === true || db.test_course_ok === 't', 'test_course_missing');
push(Number(db.smoke_sets) >= 1, 'smoke_set_missing');
push(db.flag_fn_ok === true || db.flag_fn_ok === 't', 'flag_fn_missing');
push(db.reviews_table_ok === true || db.reviews_table_ok === 't', 'reviews_table_missing');
push(Number(db.stuck_pipeline) === 0, 'stuck_pipeline');
push(Number(db.stuck_flag_review) === 0, 'stuck_flag_review');
const flagReason = String(db.smoke_flag_reason || '');
const flagOk = db.smoke_flag_ok === true || db.smoke_flag_ok === 't' || db.smoke_flag_ok === true;
push(flagOk && (flagReason === 'already_flagged' || flagReason === ''), 'smoke_flag_unexpected');
push(String(db.smoke_foreign_reason || '') === 'not_owner', 'smoke_flag_owner_check');

const spent = Number(db.spent_month_usd) || 0;
const cap = st.constants.monthly_budget_usd;
const stop = cap * st.constants.stop_ratio;
if (spent >= cap) problems.push('budget_exhausted');
else if (spent >= stop) problems.push('budget_stop');

return [{ json: {
  ...st,
  chat_id: admin.chat_id || null,
  can_notify: Number(admin.admin_chats) === 1 && !!admin.chat_id,
  spent_month_usd: spent,
  db_problems: problems,
} }];
""".strip()

PING_PREP_JS = r"""
const st = $('Run — Score').first().json;
const ping = {
  messages: [{ role: 'user', content: 'ping' }],
  max_tokens: 5,
  temperature: 0,
  stream: false,
};
const deepseek = { ...st, request_body: { ...ping, model: 'deepseek-flash' } };
const base = String(st.critic_compat_base || '').replace(/\/+$/, '');
const qwen = { ...st, request_body: { ...ping, model: 'qwen-flash', enable_thinking: false }, qwen_url_ok: !!base };
return [{ json: deepseek }, { json: qwen }];
""".strip()

# After merge of two HTTP results we score pings in Fin
FIN_JS = r"""
const st = $('Run — Score').first().json;
const ds = $('HTTP — DeepSeek Ping').first().json || {};
const qw = $('HTTP — Qwen Ping').first().json || {};
const problems = Array.isArray(st.db_problems) ? st.db_problems.slice() : [];
const pingCost = (j) => {
  const u = j.usage || {};
  const p = Number(u.prompt_tokens) || 0;
  const c = Number(u.completion_tokens) || 0;
  return (p * 0.3 + c * 1.2) / 1e6; // conservative peak; pings are tiny
};
if (ds.error !== undefined || !Array.isArray(ds.choices)) problems.push('deepseek_ping');
if (qw.error !== undefined || !Array.isArray(qw.choices)) problems.push('qwen_ping');
if (!st.critic_compat_base) {
  if (!problems.includes('qwen_ping')) problems.push('qwen_base_missing');
}
const cost = Number((pingCost(ds) + pingCost(qw)).toFixed(6));
const unique = [...new Set(problems)];
const verdict = unique.length === 0 ? 'ok' : 'problems';
const checks_total = 10;
const checks_failed = unique.length;
const when = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
const label = verdict === 'ok'
  ? `Проверки ${when} МСК: ${checks_total} из ${checks_total} ок`
  : `Проверки ${when} МСК: ${checks_failed} проблем: ${unique.join(', ')}`;
return [{ json: {
  trigger: st.trigger,
  verdict,
  checks_total,
  checks_failed,
  problem_codes: unique,
  cost_usd: cost,
  can_notify: !!st.can_notify,
  chat_id: st.can_notify ? st.chat_id : null,
  text: label,
  detail: { spent_month_usd: st.spent_month_usd, cost_usd: cost },
} }];
""".strip()

SAVE_SQL = """INSERT INTO psy.healthcheck_runs (
  trigger, verdict, checks_total, checks_failed, problem_codes, cost_usd, detail, finished_at
) VALUES (
  $1, $2, $3::int, $4::int, string_to_array($5, ',')::text[], $6::numeric, $7::jsonb, now()
) RETURNING id, verdict"""
SAVE_PARAMS = """={{ [
  $json.trigger || 'manual',
  $json.verdict,
  $json.checks_total,
  $json.checks_failed,
  ($json.problem_codes || []).join(','),
  $json.cost_usd || 0,
  JSON.stringify($json.detail || {})
] }}"""


def build():
    nodes = []
    conn = {}

    def add(n):
        nodes.append(n)
        return n

    add(sticky("NOTE — In", "Ручной запуск и ежедневное расписание 09:00 Europe/Moscow. Вопросов моделью не проверяем.", 0, 80, 520, 160))
    add({
        "id": __import__('uuid').uuid4().hex[:8] and __import__('uuid').uuid4().__str__(),
        "name": "In — Manual",
        "type": "n8n-nodes-base.manualTrigger",
        "typeVersion": 1,
        "position": [0, 300],
        "parameters": {},
    })
    add({
        "id": __import__('uuid').uuid4().__str__(),
        "name": "In — Schedule",
        "type": "n8n-nodes-base.scheduleTrigger",
        "typeVersion": 1.2,
        "position": [0, 500],
        "parameters": {"rule": {"interval": [{"field": "cronExpression", "expression": "0 9 * * *"}]}},
    })
    add(code("Run — Init", INIT_JS, 280, 400))
    add(harden(pg("Load — Admin Chat", ADMIN_SQL, 520, 300)))
    add(harden(pg("Load — DB Integrity", INTEGRITY_SQL, 520, 500)))
    add(code("Run — Merge Context", r"""
const init = $('Run — Init').first().json;
return [{ json: { ...init } }];
""".strip(), 760, 400))
    add(code("Run — Score", SCORE_JS, 1000, 400))
    add(code("Run — Ping Prep", PING_PREP_JS, 1240, 400))
    add(harden(http(
        "HTTP — DeepSeek Ping",
        method="POST",
        url=DEEPSEEK_CHAT,
        x=1480, y=300,
        body="={{ JSON.stringify($json.request_body) }}",
        auth="predefinedCredentialType",
        creds=DEEPSEEK,
        node_cred_type="deepSeekApi",
        timeout_ms=30000,
    )))
    add(harden(http(
        "HTTP — Qwen Ping",
        method="POST",
        url=QWEN_CHAT_URL,
        x=1480, y=500,
        body="={{ JSON.stringify($json.request_body) }}",
        auth="genericCredentialType",
        creds=QWEN,
        generic_auth="httpHeaderAuth",
        timeout_ms=30000,
    )))
    add(code("Run — Fin", FIN_JS, 1760, 400))
    add(harden(pg("DB — Save Run", SAVE_SQL, 2000, 400, SAVE_PARAMS)))
    add(if_bool("IF — Can Notify", "={{ $json.can_notify === true || $('Run — Fin').first().json.can_notify === true }}", 2240, 400))
    add(tg_send_plain("Out — Admin Telegram", 2480, 300))

    # Ping prep returns 2 items; we need each HTTP to see the right item.
    # Simpler wiring: split after Ping Prep with IF on index, or two dedicated prep nodes.
    # Use two sequential pings from Fin's pre-nodes: Score -> DeepSeek item 0, Qwen item 1 is messy.
    # Reconnect: Score -> Ping Prep is wrong for 2 items going to both HTTPs.
    # I'll rewire below with a cleaner pattern: two prep nodes.

    link(conn, "In — Manual", "Run — Init")
    link(conn, "In — Schedule", "Run — Init")
    link(conn, "Run — Init", "Load — Admin Chat")
    link(conn, "Load — Admin Chat", "Load — DB Integrity")
    link(conn, "Load — DB Integrity", "Run — Score")
    link(conn, "Run — Score", "HTTP — DeepSeek Ping")  # temporary, replaced below
    return nodes, conn


def build_v2():
    """Cleaner flow: Score -> HTTP DeepSeek -> HTTP Qwen (each Code sets the body) -> Fin -> Save -> Notify."""
    import uuid
    nodes, conn = [], {}

    def add(n):
        nodes.append(n)
        return n

    add(sticky("NOTE — In", "Ручной запуск и ежедневно в 09:00 по Москве. Проверка вопросов моделью здесь не делается. Сообщение только админу.", 0, 80, 640, 180))
    add({"id": str(uuid.uuid4()), "name": "In — Manual", "type": "n8n-nodes-base.manualTrigger", "typeVersion": 1, "position": [0, 300], "parameters": {}})
    add({"id": str(uuid.uuid4()), "name": "In — Schedule", "type": "n8n-nodes-base.scheduleTrigger", "typeVersion": 1.2, "position": [0, 500], "parameters": {"rule": {"interval": [{"field": "cronExpression", "expression": "0 9 * * *"}]}}})
    add(code("Run — Init", INIT_JS, 280, 400))
    add(harden(pg("Load — Admin Chat", ADMIN_SQL, 520, 300)))
    add(harden(pg("Load — DB Integrity", INTEGRITY_SQL, 760, 300)))
    add(code("Run — Score", SCORE_JS, 1000, 400))
    add(code("Run — DeepSeek Body", r"""
const st = $json;
return [{ json: { ...st, request_body: { model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }], max_tokens: 5, temperature: 0, stream: false } } }];
""".strip(), 1240, 300))
    add(harden(http("HTTP — DeepSeek Ping", method="POST", url=DEEPSEEK_CHAT, x=1480, y=300,
                    body="={{ JSON.stringify($json.request_body) }}",
                    auth="predefinedCredentialType", creds=DEEPSEEK, node_cred_type="deepSeekApi", timeout_ms=30000)))
    add(code("Run — Qwen Body", r"""
const st = $('Run — Score').first().json;
return [{ json: { ...st, request_body: { model: 'qwen-flash', enable_thinking: false, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5, temperature: 0, stream: false } } }];
""".strip(), 1720, 300))
    add(harden(http("HTTP — Qwen Ping", method="POST", url=QWEN_CHAT_URL, x=1960, y=300,
                    body="={{ JSON.stringify($json.request_body) }}",
                    auth="genericCredentialType", creds=QWEN, generic_auth="httpHeaderAuth", timeout_ms=30000)))
    add(code("Fin — Report", FIN_JS, 2200, 400))
    add(harden(pg("DB — Save Run", SAVE_SQL, 2440, 400, SAVE_PARAMS)))
    add(code("Run — After Save", r"""
const r = $('Fin — Report').first().json;
return [{ json: r }];
""".strip(), 2680, 400))
    add(if_bool("IF — Can Notify", "={{ $json.can_notify === true }}", 2920, 400))
    add(tg_send_plain("Out — Admin Telegram", 3160, 300))

    link(conn, "In — Manual", "Run — Init")
    link(conn, "In — Schedule", "Run — Init")
    link(conn, "Run — Init", "Load — Admin Chat")
    link(conn, "Load — Admin Chat", "Load — DB Integrity")
    link(conn, "Load — DB Integrity", "Run — Score")
    link(conn, "Run — Score", "Run — DeepSeek Body")
    link(conn, "Run — DeepSeek Body", "HTTP — DeepSeek Ping")
    link(conn, "HTTP — DeepSeek Ping", "Run — Qwen Body")
    link(conn, "Run — Qwen Body", "HTTP — Qwen Ping")
    link(conn, "HTTP — Qwen Ping", "Fin — Report")
    link(conn, "Fin — Report", "DB — Save Run")
    link(conn, "DB — Save Run", "Run — After Save")
    link(conn, "Run — After Save", "IF — Can Notify")
    link(conn, "IF — Can Notify", "Out — Admin Telegram", 0)
    return nodes, conn


def main():
    if "--local" not in sys.argv:
        print(__doc__, file=sys.stderr)
        raise SystemExit(2)
    nodes, connections = build_v2()
    id_path = WORKFLOWS / f"{SLUG}.id"
    workflow_id = id_path.read_text(encoding="utf-8").strip() if id_path.exists() else "local"
    # settings timezone for the 09:00 cron
    save_local(SLUG, workflow_id, WF_NAME, nodes, connections)
    # patch timezone into the saved JSON
    path = WORKFLOWS / f"{SLUG}.json"
    wf = json.loads(path.read_text(encoding="utf-8"))
    wf.setdefault("settings", {})["timezone"] = "Europe/Moscow"
    wf["settings"]["executionOrder"] = "v1"
    from patch_psy_13_tts_health import patch as add_tts_health  # step 3d: psy-tts /health
    wf = add_tts_health(wf)
    path.write_text(json.dumps(wf, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"action": "exported_local", "name": WF_NAME, "nodes": len(nodes), "timezone": "Europe/Moscow"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
