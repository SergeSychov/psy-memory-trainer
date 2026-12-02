#!/usr/bin/env python3
"""Build psy_11_exam_core: channel-agnostic core of the exam-set intake dialog (step 3, `/exam`).

Trigger: Execute Workflow only (called by the channel adapter, e.g. psy_08). Not activated, no webhookId.
Input  (item.json): an IncomingEvent, or { incoming_event: {...} }.
Output (single item): { outgoing: OutgoingMessage[], start_training: {exam_set_id,...} | null }.
        `start_training` is the hand-off to the training reducer (exam_session.js, separate STOP).

Dialog logic lives in n8n/lib (source_links + channel_core + lecture_intake + exam_parse + exam_intake)
and is embedded at build time into the Code nodes that call it (module-scoped, see _exam_common.embed_libs).
State lives in psy.exam_intake_sessions (migration 0010), not in psy.intake_sessions.
Chat files are never accepted (LIMITS.chat_files_enabled stays false): a list is message text or a public link.
The only LLM call is the optional list parser (effect parse_list): DeepSeek flash, thinking disabled,
skipped when the month is over the stop ratio, every call logged to psy.llm_usage. The builder never calls it.
Credentials (names only): psy Supabase (psy_n8n), psy Whisper token, DeepSeek account.

Usage:
  python3 n8n/scripts/build_psy_11_exam_core.py --local    # write JSON/.id only, no API
  python3 n8n/scripts/build_psy_11_exam_core.py --deploy   # create/update inactive workflow (needs owner approval)
"""

from __future__ import annotations

import json
import sys

from _env import WORKFLOWS, api_request
from _exam_common import (
    LLM_CONSTANTS_JS,
    LLM_USAGE_INSERT_SQL,
    PARSE_DEEPSEEK_JS,
    SPENT_MONTH_SQL,
    deepseek,
    embed_libs,
    harden,
    if_bool,
    js_check_placeholders,
    switch_equals,
)
from build_psy_01_03 import (
    PG,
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
from build_psy_09_lecture_core import (
    FINAL_STATE_JS,
    LOAD_CONTEXT_PARAMS,
    LOAD_STATE_JS as P9_LOAD_STATE_JS,
    MAP_EXTRACT_JS,
    MAP_PROBE_JS,
    RESOLVE_IDENTITY_PARAMS,
    RESOLVE_IDENTITY_SQL,
)

WF_NAME = "psy_11_exam_core"
WF_VER = "psy_11_exam_core_v1"
SLUG = "psy_11_exam_core"

LIB_FILES = (
    "source_links.js",
    "channel_core.js",
    "lecture_intake.js",
    "exam_parse.js",
    "exam_intake.js",
)
LIB_EXPOSE = {
    "channel_core": ("normalizeIncoming", "validateOutgoing"),
    "exam_intake": ("step", "onEffectResult", "errorText", "T"),
}

# Effects of exam_intake.js, in Switch output order (+ fallback -> skip).
EFFECT_CASES = [
    "probe_source",
    "extract_text",
    "parse_list",
    "create_exam_set",
    "attach_source",
    "confirm_exam_set",
    "cancel_exam",
    "show_exam_status",
    "start_training",
]
# probe -> extract -> parse (3) ; create -> attach x3 (4). Leftover after the last round is dropped.
ROUNDS = 4
PARSE_ROUNDS = (1, 2, 3)

# psy_09's helper plus a fallback for round 4 (kept identical otherwise).
_OLD_TAIL = "  return null;\n}\nfunction withEffect"
assert _OLD_TAIL in P9_LOAD_STATE_JS
LOAD_STATE_JS = P9_LOAD_STATE_JS.replace(
    _OLD_TAIL,
    "  if (swName === 'Run — Switch Effect 4') return tryNode('Run — Apply Effect Result 3');\n" + _OLD_TAIL,
)

# --------------------------------------------------------------------------- JS / SQL

INIT_JS = (
    r"""
// Input: IncomingEvent, or { incoming_event: {...} }. Chat files are refused by the lib (no adapter extras).
const item = items[0] || { json: {} };
const src = item.json || {};
const raw = src.incoming_event && typeof src.incoming_event === 'object' ? src.incoming_event : src;
const constants = {
  workflow_version: '__WF_VER__',
  workflow_name: '__WF_NAME__',
  whisper_base: '__WHISPER_BASE__',
__LLM__
  daily_cap: 10,
  // Pipeline cap per exam set (confirm_exam_set p_set_cap_usd) and the per-question estimate used for
  // psy.exam_sets.estimated_cost_usd (peak prices: generate ~3000 in (top-6 fragments) / ~450 out tokens per question = 0.0015,
  // plus the expert review of that question = 0.0041 padded; ONE cap covers generate + review).
  set_cap_usd: 0.2,
  est_cost_per_question_usd: 0.0056,
  // Optional list parser (cheap LLM, only for messy lists): input / output limits.
  parse_input_max_chars: 24000,
  parse_max_output_tokens: 8000,
  parse_temperature: 0.1,
  prompt_versions: { parse_list: 'exam_parse_list_v1' },
};
return [{ json: { constants, incoming_event: raw } }];
""".strip()
    .replace("__LLM__", LLM_CONSTANTS_JS)
    .replace("__WF_VER__", WF_VER)
    .replace("__WF_NAME__", WF_NAME)
    .replace("__WHISPER_BASE__", WHISPER_BASE)
)

# user_id/workspace_id from psy.resolve_identity. ctx for exam_intake.step:
#   session (exam_intake_sessions), courses (own workspace or membership), quota, grant, active set, ready sets.
LOAD_CONTEXT_SQL = """SELECT
  (
    SELECT to_jsonb(s)
    FROM (
      SELECT i.step, i.data, i.last_event_id, i.expires_at
      FROM psy.exam_intake_sessions i
      WHERE i.user_id = $1::uuid
    ) s
  ) AS session,
  COALESCE(
    (
      SELECT jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title) ORDER BY c.title, c.id)
      FROM psy.courses c
      WHERE c.workspace_id = $2::uuid
         OR EXISTS (
           SELECT 1 FROM psy.course_members m
           WHERE m.course_id = c.id AND m.user_id = $1::uuid
         )
    ),
    '[]'::jsonb
  ) AS courses,
  psy.workspace_quota_remaining($2::uuid) AS quota_remaining,
  EXISTS (
    SELECT 1
    FROM psy.quota_grants g
    WHERE g.user_id = $1::uuid
      AND g.kind = 'exam_set'
      AND (
        NOT EXISTS (
          SELECT 1 FROM psy.exam_intake_sessions i2
          WHERE i2.user_id = $1::uuid AND NULLIF(i2.data ->> 'course_id', '') IS NOT NULL
        )
        OR g.course_id = (
          SELECT NULLIF(i2.data ->> 'course_id', '')::uuid
          FROM psy.exam_intake_sessions i2
          WHERE i2.user_id = $1::uuid
        )
      )
  ) AS has_exam_grant,
  (
    SELECT jsonb_build_object(
      'exam_set_id', x.id,
      'status', x.status,
      'queue_position', (
        SELECT count(*)::int FROM psy.exam_sets y
        WHERE x.status = 'preparing' AND y.status = 'preparing' AND y.id <> x.id AND y.confirmed_at < x.confirmed_at
      )
    )
    FROM psy.exam_sets x
    WHERE x.user_id = $1::uuid AND x.status IN ('collecting', 'preparing')
    ORDER BY (x.status = 'preparing') DESC, x.created_at DESC
    LIMIT 1
  ) AS active_exam_set,
  COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object('id', r.id, 'title', COALESCE(r.title, 'Экзамен'), 'item_count', r.item_count)
        ORDER BY r.finished_at DESC NULLS LAST, r.id
      )
      FROM (
        SELECT x.id, x.title, x.item_count, x.finished_at
        FROM psy.exam_sets x
        WHERE x.user_id = $1::uuid AND x.status = 'ready'
        ORDER BY x.finished_at DESC NULLS LAST, x.id
        LIMIT 100
      ) r
    ),
    '[]'::jsonb
  ) AS exam_sets_ready,
  now() AS now"""

REDUCE_JS = r"""
__LIBS__

// ------------------------------------------------------------ reduce one event
const initOut = $('Run — Init Constants').first().json;
const ident = $('DB — Resolve Identity').first().json || {};
const c = $('Load — Context').first().json || {};
const constants = initOut.constants;
const raw = initOut.incoming_event;
const parseJ = (v) => {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch (e) {
      return null;
    }
  }
  return v === undefined ? null : v;
};
const truthy = (v) => v === true || v === 't' || v === 'true';

const base = {
  constants,
  user_id: ident.user_id || null,
  workspace_id: ident.workspace_id || null,
  keep_session: false,
  start_training: null,
  round: 0,
  effects: [],
  outgoing: [],
};

function failure(code, to, errCode) {
  let outgoing = [];
  try {
    if (to) outgoing = [validateOutgoing({ to, text: errorText(errCode || 'internal') })];
  } catch (e) {
    outgoing = [];
  }
  return [{ json: { ...base, session: null, keep_session: true, outgoing, error: code, ctx: { to: to || null } } }];
}

let ev = null;
try {
  ev = normalizeIncoming(raw);
} catch (e) {
  ev = null;
}
if (!ev) {
  let to = null;
  if (raw && typeof raw.channel === 'string' && raw.external_chat_id != null) {
    to = { channel: raw.channel, external_chat_id: String(raw.external_chat_id) };
  }
  return failure('invalid_event', to);
}
const to = { channel: ev.channel, external_chat_id: ev.external_chat_id };
if (!base.user_id || ident.error !== undefined) return failure('identity_failed', to);
if (c.error !== undefined || !('courses' in c)) return failure('context_failed', to);

const session = parseJ(c.session);
const ctx = {
  now: c.now ? String(c.now) : new Date().toISOString(),
  courses: parseJ(c.courses) || [],
  quota_remaining: c.quota_remaining == null ? null : Number(c.quota_remaining),
  has_exam_grant: truthy(c.has_exam_grant),
  // null (never undefined): the status is already known, so exam_intake does not ask for show_exam_status
  active_exam_set: parseJ(c.active_exam_set) || null,
  exam_sets_ready: parseJ(c.exam_sets_ready) || [],
  to,
};

let r;
try {
  r = step(session, ev, ctx);
} catch (e) {
  return failure(String((e && e.code) || (e && e.message) || 'reduce_failed').slice(0, 80), to);
}
return [
  {
    json: {
      ...base,
      session: r.session,
      outgoing: r.outgoing,
      effects: r.effects,
      to,
      event: ev,
      ctx,
    },
  },
];
""".strip()

UPSERT_SESSION_SQL = """WITH p AS (
  SELECT $1::uuid AS uid, NULLIF($2::text, '')::jsonb AS s, $3::boolean AS keep
), del AS (
  DELETE FROM psy.exam_intake_sessions t
  USING p
  WHERE t.user_id = p.uid AND p.s IS NULL AND NOT p.keep
  RETURNING t.user_id
), up AS (
  INSERT INTO psy.exam_intake_sessions (user_id, step, data, last_event_id, expires_at)
  SELECT
    p.uid,
    p.s ->> 'step',
    COALESCE(p.s -> 'data', '{}'::jsonb),
    p.s ->> 'last_event_id',
    COALESCE((p.s ->> 'expires_at')::timestamptz, now() + interval '30 minutes')
  FROM p
  WHERE p.uid IS NOT NULL AND p.s IS NOT NULL AND NOT p.keep
  ON CONFLICT ON CONSTRAINT exam_intake_sessions_user_id_key DO UPDATE
  SET step = EXCLUDED.step,
      data = EXCLUDED.data,
      last_event_id = EXCLUDED.last_event_id,
      expires_at = EXCLUDED.expires_at
  RETURNING user_id
)
SELECT (SELECT count(*) FROM del)::int AS deleted, (SELECT count(*) FROM up)::int AS upserted"""
UPSERT_SESSION_PARAMS = "={{ [ $json.user_id || null, $json.session_json || '', !!$json.keep_session ] }}"

COLLECT_JS = r"""
const st = $('Run — Final State').first().json;
// Messages were validated by validateOutgoing inside the lib (step / onEffectResult).
// start_training is the hand-off for the training reducer; the adapter decides what to do with it.
return [
  {
    json: {
      outgoing: Array.isArray(st.outgoing) ? st.outgoing : [],
      start_training: st.start_training || null,
    },
  },
];
""".strip()

# ---- effect SQL ------------------------------------------------------------------------------

CREATE_SET_SQL = """WITH r AS (
  SELECT *
  FROM psy.create_exam_set(
    $1::uuid, $2::text, $3::uuid, $4::text, $5::jsonb, $6::jsonb,
    COALESCE(
      NULLIF(left(btrim(COALESCE($7::text, '')), 200), ''),
      (SELECT left('Экзамен: ' || c.title, 200) FROM psy.courses c WHERE c.id = $3::uuid)
    )
  )
), u AS (
  UPDATE psy.exam_sets x
  SET estimated_cost_usd = $8::numeric
  FROM r
  WHERE r.ok AND x.id = r.exam_set_id
  RETURNING x.id
)
SELECT
  r.ok,
  r.reason,
  r.exam_set_id,
  psy.workspace_quota_remaining((SELECT w.id FROM psy.workspaces w WHERE w.owner_user_id = $1::uuid)) AS quota_remaining
FROM r"""
CREATE_SET_PARAMS = """={{ [
  $json.user_id,
  $json.ctx.to.channel,
  $json.effects[0].course_id || null,
  $json.effects[0].list_source_kind || 'text',
  JSON.stringify({ method: $json.effects[0].list_method || null, name: $json.effects[0].list_name || null }),
  JSON.stringify($json.effects[0].questions || []),
  $json.effects[0].list_name || null,
  Number((($json.effects[0].questions || []).length * $json.constants.est_cost_per_question_usd).toFixed(5))
] }}"""

ATTACH_SQL = """WITH s AS (
  SELECT x.id
  FROM psy.exam_sets x
  WHERE x.id = $1::uuid AND x.user_id = $2::uuid AND x.status = 'collecting'
), ins AS (
  INSERT INTO psy.exam_sources (exam_set_id, kind, ref)
  SELECT s.id, 'extra_file', $3::jsonb
  FROM s
  WHERE NOT EXISTS (
    SELECT 1 FROM psy.exam_sources e
    WHERE e.exam_set_id = s.id AND e.kind = 'extra_file' AND e.ref ->> 'url' = $3::jsonb ->> 'url'
  )
  RETURNING id
)
SELECT EXISTS (SELECT 1 FROM s) AS ok, (SELECT count(*) FROM ins)::int AS inserted"""
ATTACH_PARAMS = """={{ [
  $json.effects[0].exam_set_id,
  $json.user_id,
  JSON.stringify({
    url: $json.effects[0].url,
    name: $json.effects[0].name || null,
    source_kind: $json.effects[0].source_kind || null,
    resolved_kind: $json.effects[0].resolved_kind || null,
    size_bytes: $json.effects[0].size_bytes == null ? null : $json.effects[0].size_bytes
  })
] }}"""

CONFIRM_SQL = """SELECT
  c.ok,
  c.reason,
  CASE WHEN c.ok THEN (
    SELECT count(*)::int FROM psy.exam_sets y WHERE y.status = 'preparing' AND y.id <> $1::uuid
  ) ELSE 0 END AS queue_position
FROM psy.confirm_exam_set($1::uuid, $2::uuid, $3::numeric, $4::numeric, $5::numeric) c"""
CONFIRM_PARAMS = """={{ [
  $json.effects[0].exam_set_id,
  $json.user_id,
  $json.constants.monthly_budget_usd,
  $json.constants.stop_ratio,
  $json.constants.set_cap_usd
] }}"""

# Only a draft (collecting) set of the caller can be cancelled; a preparing set runs to the end.
# fail_exam_set writes an exam_failed outbox row: for a user-initiated cancel it is closed at once
# (the user already got the dialog text), so the dispatcher never sends «не получилось подготовить».
CANCEL_SQL = """WITH s AS (
  SELECT x.id, x.status FROM psy.exam_sets x WHERE x.id = $1::uuid AND x.user_id = $2::uuid
), f AS (
  SELECT r.ok, r.reason
  FROM s
  CROSS JOIN LATERAL psy.fail_exam_set(s.id, 'cancelled', NULL) r
  WHERE s.status = 'collecting'
), o AS (
  UPDATE psy.outbox ob
  SET status = 'sent', sent_at = now()
  WHERE ob.dedupe_key = 'exam_failed:' || $1::text
    AND ob.status = 'queued'
    AND EXISTS (SELECT 1 FROM f WHERE f.ok)
  RETURNING ob.id
)
SELECT
  COALESCE((SELECT f.ok FROM f), false) AS ok,
  CASE
    WHEN NOT EXISTS (SELECT 1 FROM s) THEN 'not_found'
    WHEN (SELECT s.status FROM s) <> 'collecting' THEN 'bad_state'
    ELSE (SELECT f.reason FROM f)
  END AS reason,
  (SELECT count(*) FROM o)::int AS outbox_closed"""

STATUS_SQL = """SELECT x.id AS exam_set_id, x.status
FROM psy.exam_sets x
WHERE x.user_id = $1::uuid AND x.status IN ('collecting', 'preparing')
ORDER BY (x.status = 'preparing') DESC, x.created_at DESC
LIMIT 1"""

TRAINING_SQL = """SELECT x.id AS exam_set_id, x.title, x.item_count
FROM psy.exam_sets x
WHERE x.id = $1::uuid AND x.user_id = $2::uuid AND x.status = 'ready'"""

LOG_USAGE_PARAMS = """={{ [
  ($json.usage_row && $json.usage_row.exam_set_id) || '',
  ($json.usage_row && $json.usage_row.workflow_name) || '',
  ($json.usage_row && $json.usage_row.model) || '',
  ($json.usage_row && $json.usage_row.prompt_tokens) || 0,
  ($json.usage_row && $json.usage_row.completion_tokens) || 0,
  ($json.usage_row && $json.usage_row.cost_usd) || 0,
  ($json.usage_row && $json.usage_row.prompt_version) || '',
  ($json.usage_row && $json.usage_row.workflow_version) || '',
  ($json.usage_row && $json.usage_row.prompt_cache_hit_tokens) || 0,
  ($json.usage_row && $json.usage_row.step) || '',
  !!$json.has_usage
] }}"""

# ---- parse_list (optional cheap LLM, built here, never called by the builder) ------------------

PARSE_SYSTEM = (
    "Ты помогаешь студентке подготовиться к экзамену. Из присланного текста извлеки ТОЛЬКО список "
    "экзаменационных вопросов, в порядке следования. Ничего не добавляй и не придумывай, не меняй смысл "
    "формулировок. Строки одного вопроса, разорванные переносами, склей в один вопрос. Заголовки, "
    "вступления, номера билетов, ответы и пояснения в список не включай. Если в тексте нет вопросов — "
    'верни пустой список. Ответ — только JSON: {"questions": ["текст вопроса 1", "текст вопроса 2"]}.'
)

PARSE_PREPARE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const C = st.constants || {};
const eff = (st.effects || [])[0] || {};
// Skip = the lib falls back to the rules result (or asks for a clearer list). Never an exception.
const skip = (error) => [
  { json: { ...st, parse_skip: true, effect_result: { type: 'parse_list', ok: false, error } } },
];
const SYSTEM = __SYSTEM__;
const text = String(eff.text == null ? '' : eff.text);
if (!text.trim()) return skip('empty');
if (text.length > C.parse_input_max_chars) return skip('too_long');
const spent = Number((items[0] && items[0].json && items[0].json.spent_month_usd));
// Fail closed: no budget reading (DB error) -> no LLM call.
if (!Number.isFinite(spent) || spent >= C.monthly_budget_usd * C.stop_ratio) return skip('budget_skip');
const request_body = {
  model: C.llm_model,
  messages: [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: 'ТЕКСТ\n' + text },
  ],
  thinking: C.thinking,
  max_tokens: C.parse_max_output_tokens,
  temperature: C.parse_temperature,
  response_format: { type: 'json_object' },
  stream: false,
};
return [{ json: { ...st, parse_skip: false, request_body } }];
""".strip().replace("__SYSTEM__", json.dumps(PARSE_SYSTEM, ensure_ascii=False))

MAP_PARSE_JS = r"""
__LOAD__
__PARSE_FN__
const st = loadRoundState('__SW__') || {};
const C = st.constants || {};
const j = items[0].json || {};
let ok = false;
let questions = [];
let usage_row = null;
if (j.error === undefined && Array.isArray(j.choices)) {
  const p = parseDeepSeek(j, C);
  usage_row = {
    exam_set_id: '',
    workflow_name: C.workflow_name,
    workflow_version: C.workflow_version,
    prompt_version: (C.prompt_versions || {}).parse_list || null,
    step: 'exam_parse_list',
    ...p.usage,
  };
  const obj = parseJsonLoose(p.content);
  if (obj && Array.isArray(obj.questions)) {
    questions = obj.questions.filter((q) => typeof q === 'string' || (q && typeof q.text === 'string'));
    ok = true;
  }
}
const { request_body: _rb, parse_skip: _ps, ...clean } = st;
return [
  {
    json: {
      ...clean,
      has_usage: !!usage_row,
      usage_row,
      effect_result: { type: 'parse_list', ok, questions, error: ok ? null : 'llm_failed' },
    },
  },
];
""".strip()

MAP_CREATE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && !!j.exam_set_id && j.error === undefined;
// create_exam_set reasons: bad_input | no_workspace | bad_course. The lib knows bad_course / no_quota /
// busy_user, everything else becomes the generic "internal" text.
const map = { bad_course: 'bad_course', no_quota: 'no_quota', busy_user: 'busy_user' };
return withEffect(st, {
  type: 'create_exam_set',
  ok,
  exam_set_id: ok ? j.exam_set_id : null,
  error: ok ? null : map[String(j.reason || '')] || 'internal',
  quota_remaining: j.quota_remaining == null ? null : Number(j.quota_remaining),
});
""".strip()

MAP_ATTACH_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const eff = (st.effects || [])[0] || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && j.error === undefined;
return withEffect(st, { type: 'attach_source', ok, exam_set_id: eff.exam_set_id || null });
""".strip()

MAP_CONFIRM_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && j.error === undefined;
return withEffect(st, {
  type: 'confirm_exam_set',
  ok,
  reason: ok ? null : j.error !== undefined ? 'internal' : String(j.reason || 'internal'),
  queue_position: Number(j.queue_position) || 0,
});
""".strip()

MAP_CANCEL_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const eff = (st.effects || [])[0] || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && j.error === undefined;
return withEffect(st, {
  type: 'cancel_exam',
  ok,
  reason: ok ? null : String(j.reason || 'internal'),
  exam_set_id: eff.exam_set_id || null,
  notify: !!eff.notify,
});
""".strip()

MAP_STATUS_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const active = j.exam_set_id && j.error === undefined ? { exam_set_id: j.exam_set_id, status: j.status } : null;
return withEffect(st, { type: 'show_exam_status', ok: true, active });
""".strip()

MAP_TRAINING_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const eff = (st.effects || [])[0] || {};
const j = items[0].json || {};
const ok = !!j.exam_set_id && j.error === undefined;
return withEffect(st, {
  type: 'start_training',
  ok,
  exam_set_id: ok ? j.exam_set_id : eff.exam_set_id || null,
  title: ok ? j.title || null : null,
  item_count: ok ? Number(j.item_count) || 0 : 0,
});
""".strip()

SKIP_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
// Unknown effect type (or one outside its round budget): drop it, keep the dialog going.
return withEffect(st, { type: 'skip', ok: false });
""".strip()

APPLY_JS = r"""
__LIBS__
__LOAD__

// ------------------------------------------------- apply one effect result
const incoming = (items[0] && items[0].json) || {};
const res = incoming.effect_result || { type: 'skip', ok: false };
let st = null;
if (Array.isArray(incoming.effects) || incoming.session !== undefined || incoming.ctx) {
  const { effect_result: _er, request_body: _rb, parse_skip: _ps, usage_row: _ur, has_usage: _hu, ...rest } = incoming;
  st = rest;
} else {
  st = loadRoundState('__SW__');
}
if (!st || (!st.ctx && st.session === undefined && !Array.isArray(st.effects))) {
  // State lost after HTTP/DB (Switch $() empty). Refuse clearly; keep the stored dialog.
  let to = null;
  try {
    const red = loadRoundState('Run — Switch Effect') || $('Run — Reduce Step').first().json;
    to = red && red.ctx && red.ctx.to;
  } catch (_e) {}
  let added = [];
  try {
    if (to) {
      added = [
        validateOutgoing({
          to,
          text: 'Не удалось продолжить (сбой шага в ядре). Квота не списана. Попробуйте ещё раз или нажмите «Стоп» внизу.',
        }),
      ];
    }
  } catch (_e2) {}
  return [
    {
      json: {
        keep_session: true,
        session: null,
        outgoing: added,
        effects: [],
        round: 1,
        error: 'effect_state_lost',
        ctx: { to },
      },
    },
  ];
}
const rest = (st.effects || []).slice(1);
let session = st.session || null;
let added = [];
let effects = [];
let keep = !!st.keep_session;
let startTraining = st.start_training || null;
try {
  if (res.type === 'show_exam_status') {
    // exam_intake has no onEffectResult branch for it (the status normally comes with ctx): render here.
    const text = res.active && res.active.status === 'preparing' ? T.statusPreparing : T.statusNone;
    added = [validateOutgoing({ to: st.ctx.to, text })];
  } else if (res.type === 'start_training') {
    // Hand-off only: the lib already said «Открываю тренировку…» and closed the dialog session.
    if (res.ok) {
      startTraining = { exam_set_id: res.exam_set_id, title: res.title || null, item_count: res.item_count || 0 };
    } else {
      added = [validateOutgoing({ to: st.ctx.to, text: T.staleButton })];
    }
  } else {
    const o = onEffectResult(session, res, st.ctx);
    session = o.session;
    added = o.outgoing;
    effects = o.effects;
  }
} catch (e) {
  keep = true; // do not touch the stored dialog when the reducer failed
  added = [];
  effects = [];
  const code = String((e && e.code) || 'internal');
  try {
    if (st.ctx && st.ctx.to) {
      added = [
        validateOutgoing({
          to: st.ctx.to,
          text: errorText(code === 'internal' ? 'internal' : code) || errorText('internal'),
        }),
      ];
    }
  } catch (e2) {
    added = [];
  }
}
return [
  {
    json: {
      ...st,
      session,
      keep_session: keep,
      start_training: startTraining,
      outgoing: [...(st.outgoing || []), ...added],
      effects: [...rest, ...effects],
      round: (st.round || 0) + 1,
    },
  },
];
""".strip()


def _effect_js(template: str, sw_name: str) -> str:
    out = template.replace("__PARSE_FN__", PARSE_DEEPSEEK_JS)
    out = out.replace("__LOAD__", LOAD_STATE_JS).replace("__SW__", sw_name)
    return out


def build_round(
    nodes: list,
    conn: dict,
    rnd: int,
    x0: int,
    y0: int,
    libs: str,
    switch_src: tuple[str, int] | None,
) -> tuple[str, str]:
    """One effect round. Returns (switch_name, apply_name)."""
    sfx = "" if rnd == 1 else f" {rnd}"
    sw_name = f"Run — Switch Effect{sfx}"
    with_parse = rnd in PARSE_ROUNDS
    rows = [y0 + i * 160 for i in range(11)]
    xh, xm, xa = x0 + 260, x0 + 520, x0 + 1300

    sw = switch_equals(sw_name, "={{ $json.effects[0].type }}", EFFECT_CASES, x0, y0 + 400)
    nodes.append(sw)
    if switch_src:
        link(conn, switch_src[0], sw_name, switch_src[1])

    def after(name: str, tpl: str, y: int) -> dict:
        n = code(f"{name}{sfx}", _effect_js(tpl, sw_name), xm, y)
        nodes.append(n)
        return n

    n_apply = code(
        f"Run — Apply Effect Result{sfx}",
        js_check_placeholders(
            APPLY_JS.replace("__LIBS__", libs).replace("__LOAD__", LOAD_STATE_JS).replace("__SW__", sw_name),
            f"Apply{sfx}",
        ),
        xa,
        y0 + 400,
    )

    # probe_source -> /source/probe
    n_probe = harden(
        http(
            f"HTTP — Probe Source{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/source/probe",
            x=xh,
            y=rows[0],
            body="={{ JSON.stringify({ kind: $json.effects[0].source_kind || $json.effects[0].kind, url: $json.effects[0].url }) }}",
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=60000,
        )
    )
    nodes.append(n_probe)
    n_after_probe = after("Run — After Probe", MAP_PROBE_JS, rows[0])
    link(conn, sw_name, n_probe["name"], 0)
    link(conn, n_probe["name"], n_after_probe["name"])
    link(conn, n_after_probe["name"], n_apply["name"])

    # extract_text -> /source/extract-text (by link: kind + url)
    n_extract = harden(
        http(
            f"HTTP — Extract Text{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/source/extract-text",
            x=xh,
            y=rows[1],
            body="={{ JSON.stringify({ kind: $json.effects[0].kind || $json.effects[0].source_kind, url: $json.effects[0].url }) }}",
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=180000,
        )
    )
    nodes.append(n_extract)
    n_after_extract = after("Run — After Extract", MAP_EXTRACT_JS, rows[1])
    link(conn, sw_name, n_extract["name"], 1)
    link(conn, n_extract["name"], n_after_extract["name"])
    link(conn, n_after_extract["name"], n_apply["name"])

    # parse_list -> optional cheap LLM (budget gate -> DeepSeek -> usage log), else skip
    if with_parse:
        n_budget = harden(pg(f"DB — Parse Budget{sfx}", SPENT_MONTH_SQL, xh, rows[2]))
        n_prep = code(
            f"Run — Parse Prepare{sfx}",
            js_check_placeholders(_effect_js(PARSE_PREPARE_JS, sw_name), f"Parse Prepare{sfx}"),
            xh + 220,
            rows[2],
        )
        n_if_skip = if_bool(f"IF — Parse Skip{sfx}", "={{ $json.parse_skip === true }}", xh + 440, rows[2])
        n_llm = deepseek(f"HTTP — DeepSeek Parse List{sfx}", xh + 660, rows[2] + 100)
        n_after_parse = after("Run — After Parse", MAP_PARSE_JS, rows[2] + 100)
        n_after_parse["position"] = [xh + 880, rows[2] + 100]
        n_log = harden(
            pg(
                f"DB — Log Parse Usage{sfx}",
                LLM_USAGE_INSERT_SQL,
                xh + 1100,
                rows[2] + 220,
                LOG_USAGE_PARAMS,
            )
        )
        nodes.extend([n_budget, n_prep, n_if_skip, n_llm, n_log])
        link(conn, sw_name, n_budget["name"], 2)
        link(conn, n_budget["name"], n_prep["name"])
        link(conn, n_prep["name"], n_if_skip["name"])
        link(conn, n_if_skip["name"], n_apply["name"], 0)  # skip -> Apply with effect_result
        link(conn, n_if_skip["name"], n_llm["name"], 1)
        link(conn, n_llm["name"], n_after_parse["name"])
        link(conn, n_after_parse["name"], n_apply["name"])
        link(conn, n_after_parse["name"], n_log["name"])  # side branch: token journal
    # (round 4 has no parse branch: output 2 goes to the skip node below)

    # create_exam_set
    n_create = harden(pg(f"DB — Create Exam Set{sfx}", CREATE_SET_SQL, xh, rows[3], CREATE_SET_PARAMS))
    nodes.append(n_create)
    n_after_create = after("Run — After Create", MAP_CREATE_JS, rows[3])
    link(conn, sw_name, n_create["name"], 3)
    link(conn, n_create["name"], n_after_create["name"])
    link(conn, n_after_create["name"], n_apply["name"])

    # attach_source
    n_attach = harden(pg(f"DB — Attach Source{sfx}", ATTACH_SQL, xh, rows[4], ATTACH_PARAMS))
    nodes.append(n_attach)
    n_after_attach = after("Run — After Attach", MAP_ATTACH_JS, rows[4])
    link(conn, sw_name, n_attach["name"], 4)
    link(conn, n_attach["name"], n_after_attach["name"])
    link(conn, n_after_attach["name"], n_apply["name"])

    # confirm_exam_set
    n_confirm = harden(pg(f"DB — Confirm Exam Set{sfx}", CONFIRM_SQL, xh, rows[5], CONFIRM_PARAMS))
    nodes.append(n_confirm)
    n_after_confirm = after("Run — After Confirm", MAP_CONFIRM_JS, rows[5])
    link(conn, sw_name, n_confirm["name"], 5)
    link(conn, n_confirm["name"], n_after_confirm["name"])
    link(conn, n_after_confirm["name"], n_apply["name"])

    # cancel_exam -> fail_exam_set('cancelled')
    n_cancel = harden(
        pg(
            f"DB — Cancel Exam{sfx}",
            CANCEL_SQL,
            xh,
            rows[6],
            "={{ [ $json.effects[0].exam_set_id, $json.user_id ] }}",
        )
    )
    nodes.append(n_cancel)
    n_after_cancel = after("Run — After Cancel", MAP_CANCEL_JS, rows[6])
    link(conn, sw_name, n_cancel["name"], 6)
    link(conn, n_cancel["name"], n_after_cancel["name"])
    link(conn, n_after_cancel["name"], n_apply["name"])

    # show_exam_status
    n_status = harden(pg(f"Load — Exam Status{sfx}", STATUS_SQL, xh, rows[7], "={{ [ $json.user_id ] }}"))
    nodes.append(n_status)
    n_after_status = after("Run — After Status", MAP_STATUS_JS, rows[7])
    link(conn, sw_name, n_status["name"], 7)
    link(conn, n_status["name"], n_after_status["name"])
    link(conn, n_after_status["name"], n_apply["name"])

    # start_training: ownership/ready check, then hand-off flag
    n_train = harden(
        pg(
            f"DB — Check Training Set{sfx}",
            TRAINING_SQL,
            xh,
            rows[8],
            "={{ [ $json.effects[0].exam_set_id, $json.user_id ] }}",
        )
    )
    nodes.append(n_train)
    n_after_train = after("Run — After Training", MAP_TRAINING_JS, rows[8])
    link(conn, sw_name, n_train["name"], 8)
    link(conn, n_train["name"], n_after_train["name"])
    link(conn, n_after_train["name"], n_apply["name"])

    # fallback (and parse_list in the last round) -> skip
    n_skip = after("Run — Skip Effect", SKIP_JS, rows[9])
    link(conn, sw_name, n_skip["name"], len(EFFECT_CASES))  # fallback output
    if not with_parse:
        link(conn, sw_name, n_skip["name"], 2)
    link(conn, n_skip["name"], n_apply["name"])

    nodes.append(n_apply)
    return sw_name, n_apply["name"]


def build() -> tuple[str, list, dict]:
    libs = js_check_placeholders(embed_libs(LIB_FILES, LIB_EXPOSE), "libs")
    nodes: list = []
    conn: dict = {}

    nodes.append(
        sticky(
            "NOTE — In",
            "## In / Identity / Context\nExecute Workflow only (psy_08 adapter). Input: IncomingEvent or `{incoming_event}`.\n"
            "`psy.resolve_identity` → exam_intake_sessions + courses + quota + exam grant + active set + ready sets in one SELECT. "
            "**Not active, no webhook trigger.** Needs migration 0010.",
            -40,
            -260,
            1000,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Reduce",
            "## Reduce\n`step(session, event, ctx)` from exam_intake.js (+ source_links, channel_core, lecture_intake, exam_parse), "
            "embedded at build time. Pure: returns `{session, outgoing, effects}`. Chat files refused, no URLs in text.",
            1040,
            -260,
            460,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Effects",
            "## Effects (4 rounds, linear)\nSwitch on `effects[0].type`: probe → `/source/probe`; extract_text → `/source/extract-text`; "
            "parse_list → budget gate → DeepSeek flash (thinking off, journal `llm_usage`) or skip (rules result stays); "
            "create_exam_set / attach_source / confirm_exam_set / cancel_exam (`fail_exam_set` 'cancelled') / show_exam_status / start_training → SQL.\n"
            "Chains: probe→extract→parse (3 rounds); create→attach×3 (4 rounds). Leftover after round 4 is dropped. "
            "HTTP/SQL: `onError: continueRegularOutput`.",
            1520,
            -260,
            3200,
            220,
            color=4,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Out",
            "## Session / Out\nUpsert or DELETE `psy.exam_intake_sessions`; output `{outgoing: [...], start_training}` (one item). "
            "`start_training` is only a hand-off flag for the training reducer.",
            6200,
            -260,
            760,
            200,
        )
    )

    n_in = {
        "id": nid(),
        "name": "In — Execute",
        "type": "n8n-nodes-base.executeWorkflowTrigger",
        "typeVersion": 1,
        "position": [0, 200],
        "parameters": {},
    }
    n_init = code("Run — Init Constants", INIT_JS, 240, 200)
    n_ident = harden(pg("DB — Resolve Identity", RESOLVE_IDENTITY_SQL, 480, 200, RESOLVE_IDENTITY_PARAMS))
    n_ctx = harden(pg("Load — Context", LOAD_CONTEXT_SQL, 720, 200, LOAD_CONTEXT_PARAMS))
    n_reduce = code(
        "Run — Reduce Step", js_check_placeholders(REDUCE_JS.replace("__LIBS__", libs), "Reduce"), 960, 200
    )
    n_has = if_bool("IF — Has Effects", "={{ ($json.effects || []).length > 0 }}", 1200, 200)

    nodes.extend([n_in, n_init, n_ident, n_ctx, n_reduce, n_has])
    link(conn, "In — Execute", "Run — Init Constants")
    link(conn, "Run — Init Constants", "DB — Resolve Identity")
    link(conn, "DB — Resolve Identity", "Load — Context")
    link(conn, "Load — Context", "Run — Reduce Step")
    link(conn, "Run — Reduce Step", "IF — Has Effects")

    applies: list[str] = []
    prev: tuple[str, int] = ("IF — Has Effects", 0)
    x = 1500
    for rnd in range(1, ROUNDS + 1):
        _sw, apply_name = build_round(nodes, conn, rnd, x, -60, libs, prev)
        applies.append(apply_name)
        if rnd < ROUNDS:
            more = "IF — More Effects" if rnd == 1 else f"IF — More Effects {rnd}"
            nodes.append(if_bool(more, "={{ ($json.effects || []).length > 0 }}", x + 1500, 300))
            link(conn, apply_name, more)
            link(conn, more, "Run — Final State", 1)
            prev = (more, 0)
            x += 1780

    n_final = code("Run — Final State", FINAL_STATE_JS, x + 1500, 300)
    n_upsert = harden(pg("DB — Upsert Session", UPSERT_SESSION_SQL, x + 1740, 300, UPSERT_SESSION_PARAMS))
    n_collect = code("Run — Collect Outgoing", COLLECT_JS, x + 1980, 300)
    nodes.extend([n_final, n_upsert, n_collect])

    link(conn, "IF — Has Effects", "Run — Final State", 1)
    link(conn, applies[-1], "Run — Final State")
    link(conn, "Run — Final State", "DB — Upsert Session")
    link(conn, "DB — Upsert Session", "Run — Collect Outgoing")

    return SLUG, nodes, conn


def main() -> None:
    local_only = "--local" in sys.argv
    deploy = "--deploy" in sys.argv
    if not local_only and not deploy:
        print(__doc__, file=sys.stderr)
        raise SystemExit(2)

    _, nodes, connections = build()

    # Trigger path ids are instance-local; never keep them in git.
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
