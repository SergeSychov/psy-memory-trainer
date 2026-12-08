#!/usr/bin/env python3
"""psy_16_etalon_short: one batch pass that fills psy.exam_items.etalon_short («суть», step 3f).

Hourly schedule (new rows only), webhook (POST, secret path set at import time, never in git; {"retry": true} re-tries earlier rejects with the v2 prompt) or manual trigger →
Init (constants, cap) → DB — Load Items (unique etalons without a short version) → Run — Plan
(requests + pessimistic cost estimate; over the cap or dry_run → stop, nothing is spent) →
HTTP — Qwen Short (credential «Qwen DashScope», workspace URL from Init / env, never in git) →
Run — Parse (n8n/lib/etalon_short.js validation, real cost from usage) → DB — Save (only valid
results, every copy of the same etalon; llm_usage rows step 'etalon_short') → Run — Summary.

Body: {"dry_run": true} → estimate only. {"limit": N} → at most N unique etalons.
Writes n8n/workflows/psy_16_etalon_short.json; the import is a separate, approved step (--local only here).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _exam_common import QWEN, QWEN_CHAT_URL, embed_libs, harden, if_bool  # noqa: E402
from build_psy_01_03 import code, http, link, nid, pg  # noqa: E402
from _env import WORKFLOWS  # noqa: E402

NAME = "psy_16_etalon_short"
WF_VER = "psy_16@v1"

INIT_JS = r"""
const body = ($input.first().json || {}).body || {};
// Workspace OpenAI-compatible base for Qwen (no trailing slash). Real host only on the n8n instance, never in git.
let qwenBase = '';
try {
  const envQwen = String($env.QWEN_COMPAT_BASE || '').trim().replace(/\/+$/, '');
  if (envQwen) qwenBase = envQwen;
} catch (_e) {}
const limit = Math.max(1, Math.min(200, Number(body.limit) || 100));
return [{ json: {
  constants: {
    workflow_version: '__WF_VER__',
    workflow_name: '__WF_NAME__',
    critic_compat_base: qwenBase,
    model: 'qwen-flash',
    prices_usd_per_1m: { miss: 0.05, out: 0.40 },
    chars_per_token: 2,
    max_tokens: 400,
    // per run (schedule: hourly, only new rows; retry: one manual pass over earlier rejects)
    cap_usd: 0.05,
  },
  dry_run: body.dry_run === true || body.dry_run === 'true',
  retry: body.retry === true || body.retry === 'true',
  limit,
} }];
""".replace("__WF_VER__", WF_VER).replace("__WF_NAME__", NAME)

LOAD_SQL = """
SELECT
  md5(i.etalon) AS ekey,
  (array_agg(i.id::text ORDER BY i.id))[1] AS item_id,
  (array_agg(i.exam_set_id::text ORDER BY i.id))[1] AS exam_set_id,
  (array_agg(i.question_text ORDER BY i.id))[1] AS question_text,
  (array_agg(i.etalon ORDER BY i.id))[1] AS etalon,
  (array_agg(i.bullets ORDER BY i.id))[1] AS bullets,
  count(*)::int AS copies
FROM psy.exam_items i
JOIN psy.exam_sets s ON s.id = i.exam_set_id AND s.status = 'ready'
WHERE i.etalon IS NOT NULL AND length(btrim(i.etalon)) > 0 AND i.etalon_short IS NULL
  AND COALESCE(i.review_status, 'legacy') <> 'pending'  -- the etalon may still be rewritten by the review
  AND (
    i.etalon_short_prompt_version IS NULL  -- new rows (rejected ones are not paid for again ...)
    OR ($2::boolean AND i.etalon_short_prompt_version LIKE 'etalon_short_v1:rejected:%')  -- ... except one manual retry with the v2 prompt
  )
GROUP BY md5(i.etalon)
ORDER BY 2
LIMIT $1::int
"""

PLAN_JS = r"""
const C = $('Run — Init').first().json.constants;
const init = $('Run — Init').first().json;
const rows = $input.all().map((x) => x.json).filter((r) => r && r.ekey && r.etalon);
let est = 0;
const reqs = rows.map((r) => {
  const request_body = buildRequest(r, { model: C.model, max_tokens: C.max_tokens });
  est += estimateCostUsd(request_body, C.prices_usd_per_1m, C.chars_per_token);
  return { ekey: r.ekey, item_id: r.item_id, exam_set_id: r.exam_set_id, copies: r.copies,
    question_text: r.question_text, etalon: r.etalon, bullets: r.bullets, request_body };
});
const base = { unique: rows.length, copies: rows.reduce((s, r) => s + (Number(r.copies) || 0), 0),
  estimate_usd: Number(est.toFixed(5)), cap_usd: C.cap_usd };
if (!C.critic_compat_base) return [{ json: { go: false, summary: { ...base, stop: 'no_qwen_base' } } }];
if (init.dry_run) return [{ json: { go: false, summary: { ...base, stop: 'dry_run' } } }];
if (!reqs.length) return [{ json: { go: false, summary: { ...base, stop: 'nothing_to_do' } } }];
if (est > C.cap_usd) return [{ json: { go: false, summary: { ...base, stop: 'over_cap' } } }];
return reqs.map((r) => ({ json: { go: true, ...r } }));
"""

PARSE_JS = r"""
const C = $('Run — Init').first().json.constants;
const plan = $('Run — Plan').all().map((x) => x.json);
const resp = $input.all().map((x) => x.json || {});
const ok = [];
const rejected = [];
const usage = [];
const reasons = {};
let cost = 0;
plan.forEach((p, idx) => {
  const r = resp[idx] || {};
  const u = r.usage || null;
  const c = u ? costFromUsage(u, C.prices_usd_per_1m) : 0;
  cost += c;
  if (u) usage.push({ exam_set_id: p.exam_set_id, model: C.model, prompt_tokens: Number(u.prompt_tokens) || 0,
    completion_tokens: Number(u.completion_tokens) || 0, cost_usd: Number(c.toFixed(8)),
    prompt_version: PROMPT_VERSION, step: 'etalon_short' });
  const content = r.choices && r.choices[0] && r.choices[0].message ? r.choices[0].message.content : null;
  const v = r.error !== undefined || content == null
    ? { ok: false, reason: 'llm_error' }
    : validateShort(content, p);
  if (v.ok) ok.push({ ekey: p.ekey, short: v.short });
  else {
    reasons[v.reason] = (reasons[v.reason] || 0) + 1;
    if (v.reason !== 'llm_error') rejected.push({ ekey: p.ekey, reason: v.reason });
  }
});
return [{ json: {
  rows_json: JSON.stringify(ok),
  rejected_json: JSON.stringify(rejected),
  usage_json: JSON.stringify(usage),
  summary: { unique: plan.length, ok_unique: ok.length, failed_unique: plan.length - ok.length, reasons,
    cost_usd: Number(cost.toFixed(6)), calls: usage.length, cap_usd: C.cap_usd },
} }];
"""

SAVE_SQL = """
WITH r AS (
  SELECT x.ekey, x.short FROM jsonb_to_recordset(($1::text)::jsonb) AS x(ekey text, short text)
),
upd AS (
  UPDATE psy.exam_items i
  SET etalon_short = r.short, etalon_short_prompt_version = $3, etalon_short_generated_at = now()
  FROM r
  WHERE md5(i.etalon) = r.ekey AND i.etalon_short IS NULL
  RETURNING i.id
),
rej AS (
  UPDATE psy.exam_items i
  SET etalon_short_prompt_version = $3 || ':rejected:' || x.reason
  FROM jsonb_to_recordset(($6::text)::jsonb) AS x(ekey text, reason text)
  WHERE md5(i.etalon) = x.ekey AND i.etalon_short IS NULL
  RETURNING i.id
),
ins AS (
  INSERT INTO psy.llm_usage (exam_set_id, workflow_name, model, prompt_tokens, completion_tokens, cost_usd,
                             prompt_version, workflow_version, prompt_cache_hit_tokens, step)
  SELECT NULLIF(u.exam_set_id, '')::uuid, $4, u.model, u.prompt_tokens, u.completion_tokens, u.cost_usd,
         u.prompt_version, $5, 0, u.step
  FROM jsonb_to_recordset(($2::text)::jsonb) AS u(exam_set_id text, model text, prompt_tokens int,
       completion_tokens int, cost_usd numeric, prompt_version text, step text)
  RETURNING id
)
SELECT (SELECT count(*) FROM upd)::int AS rows_updated, (SELECT count(*) FROM rej)::int AS rows_rejected,
       (SELECT count(*) FROM ins)::int AS usage_rows
"""

SUMMARY_JS = r"""
let s = {};
try { s = $('Run — Parse').first().json.summary || {}; } catch (_e) { s = {}; }
const d = $input.first().json || {};
return [{ json: { summary: { ...s, rows_updated: d.rows_updated, rows_rejected: d.rows_rejected, usage_rows: d.usage_rows } } }];
"""

STOP_JS = r"""return [{ json: { summary: $input.first().json.summary || {} } }];"""


def build() -> dict:
    lib = embed_libs(("etalon_short.js",), {"etalon_short": (
        "PROMPT_VERSION", "buildRequest", "estimateCostUsd", "costFromUsage", "validateShort")})
    nodes = [
        {"id": nid(), "name": "In — Webhook", "type": "n8n-nodes-base.webhook", "typeVersion": 2,
         "position": [0, 200], "webhookId": nid(),
         "parameters": {"httpMethod": "POST", "path": "__PSY16_WEBHOOK_PATH__", "responseMode": "onReceived",
                        "options": {}}},
        {"id": nid(), "name": "In — Schedule", "type": "n8n-nodes-base.scheduleTrigger", "typeVersion": 1.2,
         "position": [0, 0],
         "parameters": {"rule": {"interval": [{"field": "hours", "hoursInterval": 1, "triggerAtMinute": 17}]}}},
        {"id": nid(), "name": "In — Manual", "type": "n8n-nodes-base.manualTrigger", "typeVersion": 1,
         "position": [0, 400], "parameters": {}},
        code("Run — Init", INIT_JS, 220, 300),
        harden(pg("DB — Load Items", LOAD_SQL, 440, 300, "={{ [$json.limit, $json.retry === true] }}")),
        code("Run — Plan", lib + "\n\n" + PLAN_JS, 660, 300),
        if_bool("IF — Go", "={{ $json.go === true }}", 880, 300),
        http("HTTP — Qwen Short", method="POST", url=QWEN_CHAT_URL, x=1100, y=200,
             body="={{ JSON.stringify($json.request_body) }}", auth="genericCredentialType", creds=QWEN,
             generic_auth="httpHeaderAuth", timeout_ms=120000, on_error="continueRegularOutput"),
        code("Run — Parse", lib + "\n\n" + PARSE_JS, 1320, 200),
        pg("DB — Save", SAVE_SQL, 1540, 200,
           "={{ [$json.rows_json, $json.usage_json, 'etalon_short_v2', '" + NAME + "', '" + WF_VER + "', $json.rejected_json] }}"),
        code("Run — Summary", SUMMARY_JS, 1760, 200),
        code("Run — Stop", STOP_JS, 1100, 420),
    ]
    for n in nodes:
        if n["name"] == "HTTP — Qwen Short":
            # one request at a time: the workspace answers 429 to a burst of parallel calls
            n["parameters"]["options"]["batching"] = {"batch": {"batchSize": 1, "batchInterval": 1200}}
            n["retryOnFail"] = True
            n["maxTries"] = 3
            n["waitBetweenTries"] = 5000
    conns: dict = {}
    link(conns, "In — Webhook", "Run — Init")
    link(conns, "In — Schedule", "Run — Init")
    link(conns, "In — Manual", "Run — Init")
    link(conns, "Run — Init", "DB — Load Items")
    link(conns, "DB — Load Items", "Run — Plan")
    link(conns, "Run — Plan", "IF — Go")
    link(conns, "IF — Go", "HTTP — Qwen Short", 0)
    link(conns, "IF — Go", "Run — Stop", 1)
    link(conns, "HTTP — Qwen Short", "Run — Parse")
    link(conns, "Run — Parse", "DB — Save")
    link(conns, "DB — Save", "Run — Summary")
    return {"name": NAME, "nodes": nodes, "connections": conns,
            "settings": {"executionOrder": "v1", "saveDataSuccessExecution": "all"}, "active": False}


def main() -> None:
    if "--local" not in sys.argv:
        raise SystemExit("usage: build_psy_16_etalon_short.py --local  (writes JSON only; import separately)")
    wf = build()
    out = WORKFLOWS / f"{NAME}.json"
    out.write_text(json.dumps(wf, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("wrote", out)


if __name__ == "__main__":
    main()
