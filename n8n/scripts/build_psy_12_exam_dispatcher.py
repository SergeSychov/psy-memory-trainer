#!/usr/bin/env python3
"""Build psy_12_exam_dispatcher: the exam-set preparation queue (step 3). Separate from psy_10 (not touched).

Trigger: Schedule every 2 minutes. Built inactive; STOP 3 activates it after owner approval and migration 0010.

Flow: cheap SQL "is there work" -> GET /health (whisper busy flag) -> claim ONE psy.exam_jobs row
      (SKIP LOCKED, steps of a set run strictly in order) -> by step:
        parse    exam_sources (course konspekt / glossary / extra files via whisper /source/extract-text)
                 -> chunks -> psy.exam_chunks
        embed    chunks -> Ollama /api/embeddings (bge-m3, 1024) -> psy.exam_chunks.embedding.
                 Skipped while whisper is busy (same CPU). Ollama down / not configured -> the job is
                 still marked done with a note; psy.match_exam_chunks then falls back to tsvector.
        generate per question: retrieval (match_exam_chunks) -> DeepSeek flash (thinking off) ->
                 etalon + bullets + A-D block + explanations -> psy.exam_items; every call -> psy.llm_usage
                 (exam_set_id). Pre-flight cost gate: set cap and monthly stop (80% of $5).
        review   expert check (prompt exam_review_v2, qwen-flash, thinking off, soft flags only): per question an MCQ
                 call (key checked for polarity/terms, then solved) and an etalon call; block issues need a verified quote; verdicts are computed by code (lib exam_review.js),
                 fixes are re-validated, one repair attempt, manual_lock is never overwritten. Needs migration 0011.
                 Also runs for one question after a user complaint (payload.item_id, set already ready).
        detail   detailed explanation (~1 A4, prompt exam_detail_v1, DeepSeek flash): after set is ready (pregen batches,
                 OFF by default via detail_pregen_enabled + detail_pregen_since) or on click (payload.item_id + notify).
                 Own budget gate (detail_cap, not set_cap). Needs migration 0013.
      -> job done / failed (retry up to 3) -> psy.enqueue_exam_review -> psy.finalize_exam_set / psy.fail_exam_set
      -> optional psy.enqueue_exam_detail (flag+since; no revive) -> psy.outbox exam_ready / exam_failed / exam_detail -> Telegram.

One job per tick: the schedule drives progress (parse -> embed -> generate = three ticks plus run time).
Credentials (names only): psy Supabase (psy_n8n), psy Whisper token, TelegramStudy, DeepSeek account, Qwen DashScope.
Env names read by the Code node (optional, no values in git): OLLAMA_BASE_URL
(default http://ollama:11434), OLLAMA_EMBED_MODEL (default bge-m3, dim 1024),
QWEN_COMPAT_BASE (workspace OpenAI-compatible URL, never stored in git).
The builder never calls any API.

Usage:
  python3 n8n/scripts/build_psy_12_exam_dispatcher.py --local    # write JSON/.id only, no API
  python3 n8n/scripts/build_psy_12_exam_dispatcher.py --deploy   # create/update inactive workflow (needs owner approval)
"""

from __future__ import annotations

import json
import sys

from _env import WORKFLOWS, api_request
from _exam_common import (
    LLM_CONSTANTS_JS,
    PARSE_DEEPSEEK_JS,
    deepseek,
    qwen,
    embed_libs,
    harden,
    if_bool,
    js_check_placeholders,
    switch_equals,
    tg_send_plain,
)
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

WF_NAME = "psy_12_exam_dispatcher"
WF_VER = "psy_12_exam_dispatcher_v2"
SLUG = "psy_12_exam_dispatcher"

LIB_FILES = (
    "source_links.js",
    "channel_core.js",
    "lecture_intake.js",
    "exam_parse.js",
    "exam_intake.js",
)

# --------------------------------------------------------------------------- JS / SQL

INIT_JS = (
    r"""
// Optional env (names only in git): OLLAMA_BASE_URL, OLLAMA_EMBED_MODEL.
// Defaults: docker-network host `ollama` (not a secret) + bge-m3 / 1024.
// $env may be blocked by the instance (n8n 2.x Code nodes): then the defaults below still apply.
let ollamaBase = 'http://ollama:11434';
let ollamaModel = 'bge-m3';
// Workspace OpenAI-compatible base for a Qwen critic (no trailing slash). Set QWEN_COMPAT_BASE on the
// n8n instance; never put the real host in git.
let qwenBase = '';
try {
  const envBase = String($env.OLLAMA_BASE_URL || '').trim().replace(/\/+$/, '');
  if (envBase) ollamaBase = envBase;
  const envModel = String($env.OLLAMA_EMBED_MODEL || '').trim();
  if (envModel) ollamaModel = envModel;
  const envQwen = String($env.QWEN_COMPAT_BASE || '').trim().replace(/\/+$/, '');
  if (envQwen) qwenBase = envQwen;
} catch (_e) {}
const constants = {
  workflow_version: '__WF_VER__',
  workflow_name: '__WF_NAME__',
  whisper_base: '__WHISPER_BASE__',
__LLM__
  // Per exam set: ONE hard cap on all LLM spend (generate + expert review), measured from llm_usage and
  // also passed to confirm_exam_set by psy_11. Generate keeps a reserve for the review (see below).
  set_cap_usd: 0.2,
  max_output_tokens_item: 1100,
  est_output_tokens_item: 450,
  temperature: 0.2,
  // Retrieval (lib/exam_retrieval.js): ask match_exam_chunks for match_pool candidates, drop crumbs shorter than
  // min_chunk_chars (also merged away at chunking time), boost chunks that carry the question's named terms
  // by up to term_boost (cosine scale), keep top_k for the generator AND the reviewer.
  top_k: 6,
  match_pool: 12,
  min_chunk_chars: 200,
  term_boost: 0.04,
  max_terms: 6,
  // Knowledge base chunking / embeddings (bge-m3 = 1024 dims, migration 0010).
  chunk_chars: 800,
  chunk_overlap_chars: 100,
  max_chunks: 1500,
  embed_dim: 1024,
  ollama_base: ollamaBase,
  ollama_embed_model: ollamaModel,
  // Coverage: cosine score (embedding path) or ts_rank (keyword path) that counts as "strong".
  strong_cosine: 0.55,
  strong_ts_rank: 0.05,
  prompt_versions: { generate: 'exam_gen_v3', detail: 'exam_detail_v1' },
  // Qwen critic: set QWEN_COMPAT_BASE on the n8n instance (the workspace URL is never stored in this repo).
  critic_provider: 'qwen',
  critic_model: 'qwen-flash',
  critic_compat_base: qwenBase,
  critic_prices_usd_per_1m: { miss: 0.05, hit: 0.05, out: 0.40 },
  // Expert review (step `review`) spends from the SAME set_cap_usd as generate (no separate allowance):
  // generate leaves est_review_cost_per_question_usd per question unspent (peak prices, both review calls,
  // already padded), and the review gate checks everything spent on the set so far plus its padded estimate.
  est_review_cost_per_question_usd: 0.0041,
  review_overrun: 1.3,
  // Detailed explanations (step `detail`, migration 0013): SEPARATE ceiling — does NOT spend set_cap_usd.
  // Cap per set = item_count × detail_cap_usd_per_question (default $0.005 → $0.15 for 30 questions).
  detail_cap_usd_per_question: 0.005,
  detail_batch: 5,
  detail_top_k: 12,
  detail_match_pool: 24,
  detail_max_tokens: 2200,
  detail_temperature: 0.3,
  detail_overrun: 1.2,
  // Auto pregeneration OFF by default. Enable only after a paid click-probe and an explicit owner «да»:
  // set detail_pregen_enabled=true AND detail_pregen_since=<ISO time of enabling>. Older ready sets are skipped.
  // Clicks (payload.item_id) always work regardless of this flag.
  detail_pregen_enabled: false,
  detail_pregen_since: null,
};
return [{ json: { constants } }];
""".strip()
    .replace("__LLM__", LLM_CONSTANTS_JS)
    .replace("__WF_VER__", WF_VER)
    .replace("__WF_NAME__", WF_NAME)
    .replace("__WHISPER_BASE__", WHISPER_BASE)
)

HAS_WORK_SQL = """SELECT
  q.queued,
  q.preparing_sets,
  o.outbox_queued,
  (q.queued > 0 OR q.preparing_sets > 0 OR o.outbox_queued > 0) AS has_work
FROM (
  SELECT
    (
      SELECT count(*) FROM psy.exam_jobs j
      WHERE j.status = 'queued' AND j.attempts < 3 AND j.step IN ('parse', 'embed', 'generate', 'review', 'detail')
    )::int AS queued,
    (SELECT count(*) FROM psy.exam_sets s WHERE s.status = 'preparing')::int AS preparing_sets
) q
CROSS JOIN (
  SELECT (
    SELECT count(*)
    FROM psy.outbox ob
    WHERE ob.status = 'queued'
      AND ob.attempts < 3
      AND ob.kind IN ('exam_ready', 'exam_failed', 'exam_detail')
      AND EXISTS (
        SELECT 1 FROM psy.user_identities ui
        WHERE ui.user_id = ob.user_id AND ui.channel = 'telegram' AND ui.external_chat_id IS NOT NULL
      )
  )::int AS outbox_queued
) o"""

HEALTH_FLAGS_JS = r"""
// GET /health: {status, busy, ...}. Unreachable / error -> not busy (nothing of whisper is running on the CPU).
// Busy whisper also holds parse: /source/extract-text answers 409 busy and the file would be skipped.
const h = (items[0] && items[0].json) || {};
const busy = h.error === undefined && h.busy === true;
return [{ json: { whisper_busy: busy, skip_embed: busy } }];
""".strip()

# One job per tick; steps of one set are strictly ordered (created_at is ascending in confirm_exam_set).
CLAIM_SQL = """UPDATE psy.exam_jobs j
SET status = 'running',
    attempts = j.attempts + 1,
    started_at = now(),
    error = NULL
WHERE j.id = (
  SELECT c.id
  FROM psy.exam_jobs c
  JOIN psy.exam_sets s ON s.id = c.exam_set_id
    AND (
      s.status = 'preparing'
      OR (s.status = 'ready' AND c.step = 'review' AND (c.payload ->> 'item_id') IS NOT NULL)
      OR (s.status = 'ready' AND c.step = 'detail')
    )
  WHERE c.step IN ('parse', 'embed', 'generate', 'review', 'detail')
    AND c.attempts < 3
    AND (
      c.status = 'queued'
      OR (c.status = 'running' AND c.started_at < now() - interval '90 minutes')
    )
    AND NOT ($1::boolean AND c.step IN ('parse', 'embed'))
    AND (
      -- a complaint review (payload.item_id) runs on a ready set and is not ordered against the set pipeline
      (c.step = 'review' AND (c.payload ->> 'item_id') IS NOT NULL)
      -- detail (pregen or click) runs on a ready set and is not ordered against the set pipeline
      OR c.step = 'detail'
      OR NOT EXISTS (
        SELECT 1 FROM psy.exam_jobs p
        WHERE p.exam_set_id = c.exam_set_id
          AND (p.step IN ('parse', 'embed', 'generate') OR (p.step = 'review' AND (p.payload ->> 'item_id') IS NULL))
          AND p.created_at < c.created_at
          AND p.status <> 'done'
      )
    )
  ORDER BY c.created_at
  LIMIT 1
  FOR UPDATE OF c SKIP LOCKED
)
RETURNING j.id AS job_id, j.exam_set_id, j.step, j.attempts, j.payload"""

# ---- parse ------------------------------------------------------------------------------------

SEED_SOURCES_SQL = """WITH s AS (
  SELECT x.id, x.course_id FROM psy.exam_sets x WHERE x.id = $1::uuid
), k AS (
  INSERT INTO psy.exam_sources (exam_set_id, course_id, kind, ref)
  SELECT s.id, s.course_id, 'course_konspekt', jsonb_build_object('lecture_id', l.id, 'name', l.title)
  FROM s
  JOIN psy.lectures l ON l.course_id = s.course_id
  JOIN psy.lecture_texts lt ON lt.lecture_id = l.id
  WHERE btrim(COALESCE(lt.konspekt_md, '')) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM psy.exam_sources e
      WHERE e.exam_set_id = s.id AND e.kind = 'course_konspekt' AND e.ref ->> 'lecture_id' = l.id::text
    )
  RETURNING id
), g AS (
  INSERT INTO psy.exam_sources (exam_set_id, course_id, kind, ref)
  SELECT s.id, s.course_id, 'glossary', jsonb_build_object('name', 'Глоссарий')
  FROM s
  WHERE EXISTS (
      SELECT 1 FROM psy.glossary_terms t
      WHERE t.course_id = s.course_id AND btrim(COALESCE(t.definition, '')) <> ''
    )
    AND NOT EXISTS (
      SELECT 1 FROM psy.exam_sources e WHERE e.exam_set_id = s.id AND e.kind = 'glossary'
    )
  RETURNING id
)
SELECT (SELECT count(*) FROM k)::int AS konspekt_added, (SELECT count(*) FROM g)::int AS glossary_added"""

LOAD_SOURCES_SQL = """SELECT
  e.id AS source_id,
  e.kind,
  e.ref,
  CASE e.kind
    WHEN 'course_konspekt' THEN (
      SELECT lt.konspekt_md FROM psy.lecture_texts lt WHERE lt.lecture_id = NULLIF(e.ref ->> 'lecture_id', '')::uuid
    )
    WHEN 'glossary' THEN (
      SELECT string_agg(t.canonical || ' — ' || t.definition, E'\\n\\n' ORDER BY t.canonical)
      FROM psy.glossary_terms t
      WHERE t.course_id = e.course_id AND btrim(COALESCE(t.definition, '')) <> ''
    )
    ELSE NULL
  END AS text
FROM psy.exam_sources e
WHERE e.exam_set_id = $1::uuid
ORDER BY e.created_at, e.id"""

PARSE_SPLIT_JS = r"""
// Extra files (public links) are fetched one by one through whisper /source/extract-text.
// No extras -> one marker item so the flow still reaches the chunking step.
const parseJ = (v) => {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_e) { return null; }
  }
  return v || null;
};
const rows = items.map((i) => i.json).filter((r) => r && r.source_id);
const extras = rows
  .map((r) => ({ r, ref: parseJ(r.ref) || {} }))
  .filter((x) => x.r.kind === 'extra_file' && x.ref.url);
if (!extras.length) return [{ json: { no_fetch: true } }];
return extras.map((x) => ({
  json: { no_fetch: false, source_id: x.r.source_id, source_kind: x.ref.source_kind || null, url: x.ref.url },
}));
""".strip()

PARSE_CHUNK_JS = r"""
const C = $('Run — Init').first().json.constants;
const job = $('DB — Claim Job').first().json;
const rows = $('DB — Parse Load Sources').all().map((i) => i.json).filter((r) => r && r.source_id);
const split = $('Run — Parse Split').all().map((i) => i.json);

// extra_file results (same order as the split items); a failed file is skipped, not fatal
const fetched = {};
let skippedExtra = 0;
items.forEach((it, idx) => {
  const sp = split[idx];
  if (!sp || sp.no_fetch !== false) return;
  const j = it.json || {};
  if (j.error === undefined && typeof j.text === 'string' && j.text.trim()) fetched[sp.source_id] = j.text;
  else skippedExtra += 1;
});

__RETR__

const chunks = [];
const perKind = {};
for (const r of rows) {
  const text = r.kind === 'extra_file' ? fetched[r.source_id] : r.text;
  if (!text) continue;
  const parts = chunkText(text, C.chunk_chars, C.chunk_overlap_chars, C.min_chunk_chars);
  parts.forEach((t, ordinal) => {
    if (chunks.length < C.max_chunks) chunks.push({ source_id: r.source_id, ordinal, text: t });
  });
  perKind[r.kind] = (perKind[r.kind] || 0) + parts.length;
}
return [
  {
    json: {
      job_id: job.job_id,
      exam_set_id: job.exam_set_id,
      chunks_json: JSON.stringify(chunks),
      chunk_count: chunks.length,
      truncated: chunks.length >= C.max_chunks,
      sources: rows.length,
      skipped_extra: skippedExtra,
      per_kind: perKind,
    },
  },
];
""".strip()

INSERT_CHUNKS_SQL = """WITH ins AS (
  INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text)
  SELECT $1::uuid, r.source_id, r.ordinal, r.text
  FROM jsonb_to_recordset(($2::text)::jsonb) AS r(source_id uuid, ordinal int, text text)
  ON CONFLICT DO NOTHING
  RETURNING id
)
SELECT count(*)::int AS inserted FROM ins"""

PARSE_FINISH_JS = r"""
const job = $('DB — Claim Job').first().json;
const ch = $('Run — Parse Chunk').first().json;
const ins = (items[0] && items[0].json) || {};
if (ins.error !== undefined) {
  return [{ json: { job_id: job.job_id, exam_set_id: job.exam_set_id, ok: false, permanent: false, code: 'chunk_save_failed', detail: JSON.stringify(ins.error).slice(0, 300) } }];
}
if (!ch.chunk_count) {
  // No konspekt / glossary / readable extra file: nothing to ground an etalon on (we never invent course facts).
  return [{ json: { job_id: job.job_id, exam_set_id: job.exam_set_id, ok: false, permanent: true, code: 'no_knowledge_base', detail: 'sources=' + ch.sources + ' skipped_extra=' + ch.skipped_extra } }];
}
return [
  {
    json: {
      job_id: job.job_id,
      exam_set_id: job.exam_set_id,
      ok: true,
      payload: {
        parse: { chunks: ch.chunk_count, inserted: Number(ins.inserted) || 0, sources: ch.sources, skipped_extra: ch.skipped_extra, truncated: ch.truncated, per_kind: ch.per_kind },
      },
    },
  },
];
""".strip()

# ---- embed ------------------------------------------------------------------------------------

LOAD_CHUNKS_SQL = """SELECT c.id AS chunk_id, c.text
FROM psy.exam_chunks c
WHERE c.exam_set_id = $1::uuid AND c.embedding IS NULL
ORDER BY c.source_id, c.ordinal
LIMIT 3000"""

EMBED_PREPARE_JS = r"""
const C = $('Run — Init').first().json.constants;
const rows = items.map((i) => i.json).filter((r) => r && r.chunk_id);
if (!rows.length) return [{ json: { embed_skip: true, note: 'nothing_to_embed' } }];
if (!C.ollama_base) return [{ json: { embed_skip: true, note: 'ollama_not_configured_keyword_fallback' } }];
return rows.map((r) => ({
  json: {
    embed_skip: false,
    chunk_id: r.chunk_id,
    ollama_url: C.ollama_base + '/api/embeddings',
    body: JSON.stringify({ model: C.ollama_embed_model, prompt: String(r.text || '').slice(0, 4000) }),
  },
}));
""".strip()

EMBED_COLLECT_JS = r"""
const C = $('Run — Init').first().json.constants;
const prep = $('Run — Embed Prepare').all().map((i) => i.json);
if (!prep.length || prep[0].embed_skip) {
  return [{ json: { rows_json: '[]', embedded: 0, total: 0, note: (prep[0] && prep[0].note) || 'nothing_to_embed' } }];
}
const rows = [];
items.forEach((it, idx) => {
  const j = it.json || {};
  const p = prep[idx];
  if (p && j.error === undefined && Array.isArray(j.embedding) && j.embedding.length === C.embed_dim) {
    rows.push({ chunk_id: p.chunk_id, embedding: j.embedding });
  }
});
let note = 'ok';
if (!rows.length) note = 'ollama_down_keyword_fallback';
else if (rows.length < prep.length) note = 'partial_embedding';
return [{ json: { rows_json: JSON.stringify(rows), embedded: rows.length, total: prep.length, note } }];
""".strip()

SAVE_EMBEDDINGS_SQL = """WITH r AS (
  SELECT x.chunk_id, ARRAY(SELECT jsonb_array_elements_text(x.embedding)::float4) AS emb
  FROM jsonb_to_recordset(($2::text)::jsonb) AS x(chunk_id uuid, embedding jsonb)
), u AS (
  UPDATE psy.exam_chunks c
  SET embedding = r.emb
  FROM r
  WHERE c.id = r.chunk_id AND c.exam_set_id = $1::uuid AND cardinality(r.emb) = 1024
  RETURNING c.id
)
SELECT count(*)::int AS saved FROM u"""

EMBED_FINISH_JS = r"""
const job = $('DB — Claim Job').first().json;
const col = $('Run — Embed Collect').first().json;
const sv = (items[0] && items[0].json) || {};
if (sv.error !== undefined) {
  return [{ json: { job_id: job.job_id, exam_set_id: job.exam_set_id, ok: false, permanent: false, code: 'embed_save_failed', detail: JSON.stringify(sv.error).slice(0, 300) } }];
}
// Ollama down / not configured / nothing to embed is NOT a failure: done with a note, retrieval uses tsvector.
return [
  {
    json: {
      job_id: job.job_id,
      exam_set_id: job.exam_set_id,
      ok: true,
      payload: { embed: { embedded: Number(sv.saved) || 0, total: col.total, note: col.note } },
    },
  },
];
""".strip()

# ---- generate ---------------------------------------------------------------------------------

LOAD_ITEMS_SQL = """SELECT
  i.id AS item_id,
  i.ordinal,
  i.question_text,
  COALESCE((SELECT sum(u.cost_usd) FROM psy.llm_usage u WHERE u.exam_set_id = s.id), 0)::float8 AS spent_set_usd,
  COALESCE((
    SELECT sum(u.cost_usd) FROM psy.llm_usage u
    WHERE u.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')
  ), 0)::float8 AS spent_month_usd,
  (SELECT count(*) FROM psy.exam_chunks c WHERE c.exam_set_id = s.id)::int AS chunk_total,
  (SELECT count(*) FROM psy.exam_chunks c WHERE c.exam_set_id = s.id AND c.embedding IS NOT NULL)::int AS chunk_embedded
FROM psy.exam_items i
JOIN psy.exam_sets s ON s.id = i.exam_set_id
WHERE i.exam_set_id = $1::uuid AND (i.etalon IS NULL OR btrim(i.etalon) = '')
ORDER BY i.ordinal"""

GEN_PLAN_JS = r"""
const C = $('Run — Init').first().json.constants;
const rows = items.map((i) => i.json).filter((r) => r && r.item_id);
// Re-run after a partial generation touches only the questions still without an etalon.
if (!rows.length) return [{ json: { gen_empty: true } }];
if (!Number(rows[0].chunk_total)) return [{ json: { gate_fail: 'no_knowledge_base' } }];
const useEmbed = !!C.ollama_base && Number(rows[0].chunk_embedded) > 0;
__RETR__
return rows.map((r) => {
  const terms = namedTerms(r.question_text, { max_terms: C.max_terms });
  return {
  json: {
    item_id: r.item_id,
    ordinal: r.ordinal,
    question_text: r.question_text,
    // keyword path (and the ts fallback) searches question + named terms; the embedding is of the question
    // alone: appending the terms to the embedded text measurably dilutes it (bge-m3 coverage check)
    search_text: buildQuery(r.question_text, terms),
    terms: terms.map((t) => t.stem),
    spent_set_usd: Number(r.spent_set_usd) || 0,
    spent_month_usd: Number(r.spent_month_usd) || 0,
    use_embed: useEmbed,
    ollama_url: C.ollama_base + '/api/embeddings',
    body: JSON.stringify({ model: C.ollama_embed_model, prompt: String(r.question_text || '').slice(0, 2000) }),
  },
  };
});
""".strip()

GEN_ATTACH_EMBEDDING_JS = r"""
const C = $('Run — Init').first().json.constants;
const plan = $('Run — Gen Plan').all().map((i) => i.json);
// use_embed: items are Ollama responses (same order as plan); otherwise the plan items themselves.
return plan.map((p, idx) => {
  const resp = p.use_embed ? (items[idx] && items[idx].json) || {} : {};
  const emb = resp.error === undefined && Array.isArray(resp.embedding) && resp.embedding.length === C.embed_dim ? resp.embedding : null;
  const { ollama_url: _u, body: _b, ...rest } = p;
  return { json: { ...rest, query_embedding_json: emb ? JSON.stringify(emb) : '', query_embedded: !!emb } };
});
""".strip()

MATCH_CHUNKS_SQL = """SELECT COALESCE(
  jsonb_agg(jsonb_build_object('text', m.text, 'score', m.score) ORDER BY m.score DESC),
  '[]'::jsonb
) AS chunks
FROM psy.match_exam_chunks(
  $1::uuid,
  CASE WHEN NULLIF($2::text, '') IS NULL THEN NULL
       ELSE ARRAY(SELECT jsonb_array_elements_text(($2::text)::jsonb)::float4) END,
  $3::text,
  $4::int
) m"""

GEN_SYSTEM = (
    "Ты помогаешь студентке готовиться к экзамену по психологии. Тебе дан один экзаменационный вопрос "
    "и фрагменты материалов курса (конспект лекций, глоссарий, дополнительные файлы).\n"
    "Правила:\n"
    "1. Эталон ответа строй ТОЛЬКО на фрагментах. Термины, определения, фамилии, даты и детали случаев "
    "бери только из них. Ничего не выдумывай и не дополняй от себя.\n"
    "2. Если фрагментов нет или они не отвечают на вопрос, дай короткий общий ответ по психологии без "
    "ссылок на курс, не вводи терминов, которых нет в вопросе, и поставь \"grounded\": false. "
    "Если фрагменты отвечают — \"grounded\": true.\n"
    "3. etalon — 2–5 предложений понятным языком (для вопроса из нескольких частей — до 8). bullets — 2–6 "
    "коротких опорных пунктов эталона.\n"
    "3a. Раздели вопрос на части (через точку, «и», запятую, «особенности», «причины и …», «типы …»). "
    "Эталон должен ответить на КАЖДУЮ часть, в том же порядке и теми же терминами, что в вопросе. "
    "Если во фрагментах нет ответа на какую-то часть, прямо скажи об этом одной фразой вместо догадок.\n"
    "3b. Каждый термин, названный в вопросе, определи или объясни на фрагментах в начале эталона, "
    "прежде чем описывать его виды, признаки и особенности. Если фрагменты называют то же понятие другим "
    "словом, укажи это соответствие («X в материалах — это Y»).\n"
    "3c. Не уходи в соседние темы: не добавляй факты, которые относятся к другому вопросу, даже если они есть "
    "в тех же фрагментах.\n"
    "3d. Перед ответом проверь себя и заполни \"etalon_check\": covers_every_part (отвечено на все части "
    "вопроса), defines_named_terms (термины из вопроса объяснены), on_topic (нет ухода в соседние темы). "
    "Если какое-то false — перепиши эталон, пока все три не станут true.\n"
    "4. Вопрос с выбором ответа (mcq): один верный вариант (\"correct\") и ровно три неверных (\"wrong\"), "
    "примерно одной длины и одной формы. Неверные — типичная путаница с соседними понятиями из тех же "
    "фрагментов, не абсурд, но по фрагментам они точно НЕ верны для этого вопроса (ни один неверный вариант "
    "не должен быть правдой). why_wrong — по одному короткому пояснению на каждый неверный вариант, в том же "
    "порядке, что и wrong.\n"
    "4a. Вопрос часто задан как заголовок темы. Прочти его как вопрос и проверь: верный вариант отвечает "
    "именно на то, о чём спрашивается, с той же полярностью. Если вопрос про нарушения, ошибки, негативные "
    "или неблагоприятные явления, верный вариант должен описывать именно их, а не нормальный или "
    "положительный случай. Не делай верным вариантом противоположное тому, о чём спрашивают.\n"
    "4b. Варианты вида «X — Y» собирай только из пар, которые прямо есть во фрагментах. Не придумывай "
    "ложные пары и не склеивай термин с чужим определением в верном варианте. Если вопрос допускает "
    "несколько верных вариантов или фрагменты не дают однозначного ответа, верни \"mcq\": null.\n"
    "4c. Не используй слова-подсказки («только», «исключительно», «всегда», «никогда», «единственный», "
    "«полностью») в неверных вариантах, если их нет в верном. Не пиши «все перечисленные» и «ничего из "
    "перечисленного».\n"
    "4d. Перед ответом проверь себя и заполни \"check\": key_matches_question (верный вариант отвечает на "
    "вопрос с той же полярностью), one_correct (верный вариант ровно один), pairs_supported (все пары и "
    "утверждения верного варианта есть во фрагментах). Если хоть одно false — верни \"mcq\": null.\n"
    "5. explanation_simple — простое объяснение верного ответа на бытовом примере, 1–3 предложения.\n"
    "6. Если вопрос нельзя честно превратить в вопрос с выбором ответа (например, «перечислите», «сравните»), "
    "верни \"mcq\": null — вопрос пойдёт в режиме «своими словами». etalon и bullets обязательны всегда.\n"
    "Ответ — только JSON без пояснений:\n"
    '{"grounded": true, "etalon": "...", "bullets": ["..."], '
    '"etalon_check": {"covers_every_part": true, "defines_named_terms": true, "on_topic": true}, '
    '"mcq": {"correct": "...", "wrong": ["...", "...", "..."], "why_wrong": ["...", "...", "..."], '
    '"check": {"key_matches_question": true, "one_correct": true, "pairs_supported": true}}, '
    '"explanation_simple": "..."}'
)

GEN_BUILD_REQUEST_JS = r"""
const C = $('Run — Init').first().json.constants;
const plan = $('Run — Gen Attach Embedding').all().map((i) => i.json);
const SYSTEM = __SYSTEM__;
__RETR__
const parseJ = (v) => {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_e) { return null; }
  }
  return v || null;
};
const P = C.prices_usd_per_1m;
const cpt = C.chars_per_token || 2;
let projected = 0;
const out = plan.map((p, idx) => {
  const m = (items[idx] && items[idx].json) || {};
  const cands = m.error === undefined ? parseJ(m.chunks) || [] : [];
  const chunks = rankChunks(
    cands,
    (p.terms || []).map((stem) => ({ stem })),
    { top_k: C.top_k, min_chunk_chars: C.min_chunk_chars, term_boost: C.term_boost },
  );
  const top = chunks.length ? Math.max(...chunks.map((c) => Number(c.score) || 0)) : 0;
  const thr = p.query_embedded ? C.strong_cosine : C.strong_ts_rank;
  const coverage = chunks.length && top >= thr ? 'strong' : 'weak';
  const user =
    'ВОПРОС\n' + String(p.question_text) + '\n\nФРАГМЕНТЫ МАТЕРИАЛОВ\n' +
    (chunks.length ? chunks.map((c, i) => '[' + (i + 1) + '] ' + c.text).join('\n\n') : 'Фрагментов нет.');
  const estIn = Math.ceil((SYSTEM.length + user.length) / cpt);
  projected += (estIn * P.miss + C.est_output_tokens_item * P.out) / 1e6;
  return {
    item_id: p.item_id,
    ordinal: p.ordinal,
    coverage,
    // the same fragments the model sees: stored so the expert reviews against exactly them
    source_fragments: chunks.map((c) => String(c.text || '').slice(0, 1200)),
    spent_set_usd: p.spent_set_usd,
    spent_month_usd: p.spent_month_usd,
    request_body: {
      model: C.llm_model,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: user },
      ],
      thinking: C.thinking,
      max_tokens: C.max_output_tokens_item,
      temperature: C.temperature,
      response_format: { type: 'json_object' },
      stream: false,
    },
  };
});
// Pre-flight gate (nothing is spent when it fails): per-set cap (generate + the review reserve) and the monthly stop.
const spentSet = out.length ? out[0].spent_set_usd : 0;
const spentMonth = out.length ? out[0].spent_month_usd : 0;
const reviewReserve = out.length * C.est_review_cost_per_question_usd;
if (spentSet + projected + reviewReserve > C.set_cap_usd) {
  return [{ json: { gate_fail: 'set_cap', projected_usd: Number(projected.toFixed(5)) } }];
}
if (spentMonth + projected >= C.monthly_budget_usd * C.stop_ratio) {
  return [{ json: { gate_fail: 'budget_stop', projected_usd: Number(projected.toFixed(5)) } }];
}
return out.map((o) => ({ json: { ...o, projected_total_usd: Number(projected.toFixed(5)) } }));
""".strip().replace("__SYSTEM__", json.dumps(GEN_SYSTEM, ensure_ascii=False))

GEN_PARSE_JS = r"""
const C = $('Run — Init').first().json.constants;
const job = $('DB — Claim Job').first().json;
const plan = $('Run — Gen Build Request').all().map((i) => i.json);
__PARSE_FN__
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max);
const hash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h;
};
const LETTERS = ['A', 'B', 'C', 'D'];
return plan.map((p, idx) => {
  const j = (items[idx] && items[idx].json) || {};
  const res = { item_id: p.item_id, exam_set_id: job.exam_set_id, ok: false, fields_json: '{}', has_usage: false };
  if (j.error !== undefined || !Array.isArray(j.choices)) return { json: { ...res, err: 'llm_call_failed' } };
  const parsed = parseDeepSeek(j, C);
  const u = parsed.usage;
  const usage = {
    exam_set_id: job.exam_set_id,
    workflow_name: C.workflow_name,
    workflow_version: C.workflow_version,
    prompt_version: C.prompt_versions.generate,
    step: 'exam_generate',
    ...u,
  };
  const obj = parseJsonLoose(parsed.content);
  const etalon = obj ? clean(obj.etalon, 1500) : '';
  if (!obj || etalon.length < 10) return { json: { ...res, usage_row: usage, has_usage: true, err: 'llm_bad_output' } };
  const bullets = (Array.isArray(obj.bullets) ? obj.bullets : []).map((b) => clean(b, 300)).filter(Boolean).slice(0, 8);
  const fields = {
    etalon,
    bullets,
    explanation_simple: clean(obj.explanation_simple, 800) || null,
    coverage: obj.grounded === false ? 'weak' : p.coverage,
    choice_a: null, choice_b: null, choice_c: null, choice_d: null, answer_key: null, why_wrong: null,
    source_fragments: Array.isArray(p.source_fragments) ? p.source_fragments.slice(0, 3) : null,
    gen_flags: [],
  };
  // Self-check of the etalon: an explicit false is a flag the expert reads (never silently dropped);
  // a missing block is a weaker flag (older outputs).
  const ec = obj.etalon_check && typeof obj.etalon_check === 'object' ? obj.etalon_check : null;
  if (!ec) fields.gen_flags.push('etalon_check_missing');
  else if ([ec.covers_every_part, ec.defines_named_terms, ec.on_topic].some((v) => v === false)) fields.gen_flags.push('etalon_check_failed');
  const m = obj.mcq;
  if (m && typeof m === 'object') {
    const correct = clean(m.correct, 400);
    const wrong = (Array.isArray(m.wrong) ? m.wrong : []).map((w) => clean(w, 400));
    const why = Array.isArray(m.why_wrong) ? m.why_wrong.map((w) => clean(w, 300)) : [];
    const distinct = new Set([correct.toLowerCase(), ...wrong.map((w) => w.toLowerCase())]).size === 4;
    // Self-check from the model: an explicit false drops the MCQ (the item is trained in own-words mode).
    const chk = m.check && typeof m.check === 'object' ? m.check : null;
    const selfCheckFailed = !!chk && [chk.key_matches_question, chk.one_correct, chk.pairs_supported].some((v) => v === false);
    if (!chk) fields.gen_flags.push('mcq_check_missing');
    if (selfCheckFailed) fields.gen_flags.push('mcq_check_failed');
    // Tell-tale absolutes only in the wrong options give the answer away.
    const ABS = /(^|[^а-яё])(только|исключительно|всегда|никогда|единственн\S*|полностью)([^а-яё]|$)/i;
    const absGiveaway = !ABS.test(correct) && wrong.filter((w) => ABS.test(w)).length >= 2;
    const vague = [correct, ...wrong].some((o) => /^(все|ничего)\s+(из\s+)?перечисленн/i.test(o));
    if (correct && wrong.length === 3 && wrong.every(Boolean) && distinct && !selfCheckFailed && !absGiveaway && !vague) {
      // deterministic position of the right answer (the model tends to favour B/C)
      const pos = hash(String(p.item_id)) % 4;
      const slots = {};
      const wrongWhy = {};
      let w = 0;
      LETTERS.forEach((L, i) => {
        if (i === pos) slots[L] = correct;
        else {
          slots[L] = wrong[w];
          if (why[w]) wrongWhy[L] = why[w];
          w += 1;
        }
      });
      fields.choice_a = slots.A; fields.choice_b = slots.B; fields.choice_c = slots.C; fields.choice_d = slots.D;
      fields.answer_key = LETTERS[pos];
      fields.why_wrong = Object.keys(wrongWhy).length ? wrongWhy : null;
    }
  }
  return { json: { ...res, ok: true, fields_json: JSON.stringify(fields), usage_row: usage, has_usage: true } };
});
""".strip().replace("__PARSE_FN__", PARSE_DEEPSEEK_JS)

SAVE_ITEM_SQL = """WITH l AS (
  INSERT INTO psy.llm_usage (
    exam_set_id, workflow_name, model, prompt_tokens, completion_tokens, cost_usd,
    prompt_version, workflow_version, prompt_cache_hit_tokens, step
  )
  SELECT
    NULLIF($1::text, '')::uuid, $2, $3, $4::int, $5::int, $6::numeric,
    $7, $8, $9::int, $10
  WHERE $11::boolean
  RETURNING id
), u AS (
  UPDATE psy.exam_items i
  SET etalon = d.j ->> 'etalon',
      bullets = CASE WHEN jsonb_typeof(d.j -> 'bullets') = 'array' THEN d.j -> 'bullets' END,
      choice_a = d.j ->> 'choice_a',
      choice_b = d.j ->> 'choice_b',
      choice_c = d.j ->> 'choice_c',
      choice_d = d.j ->> 'choice_d',
      answer_key = NULLIF(d.j ->> 'answer_key', ''),
      explanation_simple = d.j ->> 'explanation_simple',
      why_wrong = CASE WHEN jsonb_typeof(d.j -> 'why_wrong') = 'object' THEN d.j -> 'why_wrong' END,
      coverage = COALESCE(NULLIF(d.j ->> 'coverage', ''), 'unknown'),
      source_fragments = CASE WHEN jsonb_typeof(d.j -> 'source_fragments') = 'array' THEN d.j -> 'source_fragments' END,
      gen_flags = CASE WHEN jsonb_typeof(d.j -> 'gen_flags') = 'array' THEN d.j -> 'gen_flags' ELSE '[]'::jsonb END,
      review_status = 'pending',
      generated_at = now()
  FROM (SELECT ($13::text)::jsonb AS j) d
  WHERE i.id = $12::uuid AND i.exam_set_id = NULLIF($1::text, '')::uuid AND $14::boolean
  RETURNING i.id
)
SELECT (SELECT count(*) FROM u)::int AS updated, (SELECT count(*) FROM l)::int AS logged"""
SAVE_ITEM_PARAMS = """={{ [
  $json.exam_set_id || '',
  ($json.usage_row && $json.usage_row.workflow_name) || '',
  ($json.usage_row && $json.usage_row.model) || '',
  ($json.usage_row && $json.usage_row.prompt_tokens) || 0,
  ($json.usage_row && $json.usage_row.completion_tokens) || 0,
  ($json.usage_row && $json.usage_row.cost_usd) || 0,
  ($json.usage_row && $json.usage_row.prompt_version) || '',
  ($json.usage_row && $json.usage_row.workflow_version) || '',
  ($json.usage_row && $json.usage_row.prompt_cache_hit_tokens) || 0,
  ($json.usage_row && $json.usage_row.step) || '',
  !!$json.has_usage,
  $json.item_id,
  $json.fields_json || '{}',
  !!$json.ok
] }}"""

GEN_FINISH_JS = r"""
const job = $('DB — Claim Job').first().json;
const base = { job_id: job.job_id, exam_set_id: job.exam_set_id };
const first = (items[0] && items[0].json) || {};
if (first.gate_fail) {
  // Gate failed before any call (nothing was spent): no point in retrying.
  return [{ json: { ...base, ok: false, permanent: true, code: String(first.gate_fail), detail: 'projected_usd=' + (first.projected_usd == null ? '' : first.projected_usd) } }];
}
if (first.gen_empty) {
  return [{ json: { ...base, ok: true, payload: { generate: { generated: 0, note: 'already_complete' } } } }];
}
const parsed = $('Run — Gen Parse').all().map((i) => i.json);
let saved = 0;
let failed = 0;
let cost = 0;
let tokens = 0;
parsed.forEach((p, idx) => {
  const db = (items[idx] && items[idx].json) || {};
  if (p.usage_row) {
    cost += Number(p.usage_row.cost_usd) || 0;
    tokens += (Number(p.usage_row.prompt_tokens) || 0) + (Number(p.usage_row.completion_tokens) || 0);
  }
  if (p.ok && db.error === undefined && Number(db.updated) === 1) saved += 1;
  else failed += 1;
});
if (failed > 0) {
  // Transient (bad JSON from the model, one failed call...): retried, only the questions without etalon are redone.
  return [{ json: { ...base, ok: false, permanent: false, code: 'generation_incomplete', detail: 'saved=' + saved + ' failed=' + failed } }];
}
return [
  {
    json: {
      ...base,
      ok: true,
      payload: { generate: { generated: saved, llm_calls: parsed.length, tokens, cost_usd: Number(cost.toFixed(5)) } },
    },
  },
];
""".strip()

# ---- review (expert check; migration 0011) -----------------------------------------------------

# Set pipeline: every pending question with an etalon. Complaint job (payload.item_id): that one question, any status.
# Fragments: the ones stored at generation; older questions fall back to keyword retrieval (match_exam_chunks without embedding).
REVIEW_LOAD_SQL = """SELECT
  i.id AS item_id,
  i.ordinal,
  i.question_text,
  i.etalon,
  i.bullets,
  i.choice_a, i.choice_b, i.choice_c, i.choice_d,
  i.answer_key,
  i.coverage,
  i.gen_flags,
  i.manual_lock,
  i.review_status,
  COALESCE(
    i.source_fragments,
    (SELECT jsonb_agg(m.text ORDER BY m.score DESC) FROM (
       SELECT x.text, x.score FROM psy.match_exam_chunks(i.exam_set_id, NULL, i.question_text, 12) x
       WHERE length(x.text) >= 200 ORDER BY x.score DESC LIMIT 6) m),
    '[]'::jsonb
  ) AS fragments,
  COALESCE((
    SELECT sum(u.cost_usd) FROM psy.llm_usage u WHERE u.exam_set_id = s.id
  ), 0)::float8 AS spent_set_usd,
  COALESCE((
    SELECT sum(u.cost_usd) FROM psy.llm_usage u
    WHERE u.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')
  ), 0)::float8 AS spent_month_usd
FROM psy.exam_items i
JOIN psy.exam_sets s ON s.id = i.exam_set_id
WHERE i.exam_set_id = $1::uuid
  AND btrim(COALESCE(i.etalon, '')) <> ''
  AND (
    CASE WHEN NULLIF($2::text, '') IS NOT NULL THEN i.id = NULLIF($2::text, '')::uuid
         ELSE i.review_status = 'pending' END
  )
ORDER BY i.ordinal"""

REVIEW_PLAN_JS = r"""
const C = $('Run — Init').first().json.constants;
const rows = items.map((i) => i.json).filter((r) => r && r.item_id);
// Nothing pending (re-run after a partial review, or a complaint on a vanished question): done.
if (!rows.length) return [{ json: { review_empty: true } }];
__LIBS__
const parseJ = (v) => {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_e) { return null; }
  }
  return v || null;
};
const P = C.prices_usd_per_1m;
const reqs = [];
let projected = 0;
for (const r of rows) {
  const item = {
    item_id: r.item_id,
    question_text: r.question_text,
    etalon: r.etalon,
    bullets: parseJ(r.bullets) || [],
    choice_a: r.choice_a, choice_b: r.choice_b, choice_c: r.choice_c, choice_d: r.choice_d,
    answer_key: r.answer_key,
    coverage: r.coverage,
    gen_flags: parseJ(r.gen_flags) || [],
    review_status: r.review_status,
  };
  const frags = parseJ(r.fragments) || [];
  const kinds = itemHasMcq(item) ? ['mcq', 'etalon'] : ['etalon'];
  for (const kind of kinds) {
    const q = buildReviewRequest(kind, item, frags, {
      thinking: false,
      provider: C.critic_provider || 'deepseek',
      model: C.critic_model || undefined,
    });
    projected += estimateReviewCostUsd(q.request_body, { prices: P, chars_per_token: C.chars_per_token });
    reqs.push({ item_id: r.item_id, kind, request_body: q.request_body });
  }
}
// Pre-flight gate (nothing is spent when it fails): the one per-set cap (everything spent on the set,
// generate included) and the monthly stop.
const padded = projected * C.review_overrun;
const spentSet = Number(rows[0].spent_set_usd) || 0;
const spentMonth = Number(rows[0].spent_month_usd) || 0;
if (spentSet + padded > C.set_cap_usd) {
  return [{ json: { gate_fail: 'review_set_cap', projected_usd: Number(padded.toFixed(5)) } }];
}
if (spentMonth + padded >= C.monthly_budget_usd * C.stop_ratio) {
  return [{ json: { gate_fail: 'review_budget_stop', projected_usd: Number(padded.toFixed(5)) } }];
}
return reqs.map((q) => ({ json: { ...q, projected_total_usd: Number(padded.toFixed(5)) } }));
""".strip()

REVIEW_PARSE_JS = r"""
const C = $('Run — Init').first().json.constants;
const job = $('DB — Claim Job').first().json;
const plan = $('Run — Review Plan').all().map((i) => i.json);
const rows = $('DB — Review Load Items').all().map((i) => i.json).filter((r) => r && r.item_id);
__PARSE_FN__
__LIBS__
const parseJ = (v) => {
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_e) { return null; }
  }
  return v || null;
};
const byItem = new Map();
rows.forEach((r) => byItem.set(r.item_id, { row: r, parts: {}, usage: [], failed: false, cost: 0 }));
plan.forEach((q, idx) => {
  const g = byItem.get(q.item_id);
  if (!g) return;
  const j = (items[idx] && items[idx].json) || {};
  if (j.error !== undefined || !Array.isArray(j.choices)) {
    g.failed = true;
    return;
  }
  const parseC = (C.critic_provider === 'qwen')
    ? { ...C, llm_model: C.critic_model || 'qwen-flash', prices_usd_per_1m: C.critic_prices_usd_per_1m || C.prices_usd_per_1m }
    : C;
  const parsed = parseDeepSeek(j, parseC);
  const u = parsed.usage;
  g.usage.push({
    model: u.model,
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    prompt_cache_hit_tokens: u.prompt_cache_hit_tokens,
    cost_usd: u.cost_usd,
    prompt_version: PROMPT_VERSION,
    step: 'exam_review_' + q.kind,
  });
  g.cost += Number(u.cost_usd) || 0;
  const item = {
    item_id: g.row.item_id,
    answer_key: g.row.answer_key,
    question_text: g.row.question_text,
    etalon: g.row.etalon,
    bullets: parseJ(g.row.bullets) || [],
  };
  // quotes of the reviewer are verified against the SAME fragments it saw (v2 evidence rule)
  const part = parseReviewResponse(q.kind, parsed.content, item, parseJ(g.row.fragments) || []);
  if (!part.ok) g.failed = true;
  else g.parts[q.kind] = part;
});
const out = [];
for (const g of byItem.values()) {
  const r = g.row;
  const base = {
    item_id: r.item_id,
    exam_set_id: job.exam_set_id,
    usage_json: JSON.stringify(g.usage),
    cost_usd: Number(g.cost.toFixed(6)),
    prompt_version: PROMPT_VERSION,
  };
  // A call that failed or came back unreadable: the question is NOT decided (stays pending, the job is retried).
  if (g.failed || !Object.keys(g.parts).length) {
    out.push({ json: { ...base, apply: false, status: 'pending', patch_json: 'null', verdict: '', confidence: '', issues_json: '[]' } });
    continue;
  }
  const item = {
    item_id: r.item_id,
    review_status: r.review_status,
    gen_flags: parseJ(r.gen_flags) || [],
  };
  const d = decideItem(item, g.parts, { locked: r.manual_lock === true, keep_status: r.review_status, soft_only: true });
  const conf = Object.values(g.parts).some((p) => p.confidence === 'low') ? 'low' : 'high';
  const issues = (d.issues || []).map((i) => ({ code: i.code, severity: i.severity, part: i.part }));
  out.push({
    json: {
      ...base,
      apply: true,
      status: d.status,
      patch_json: JSON.stringify(d.patch || null),
      verdict: d.verdict,
      confidence: conf,
      issues_json: JSON.stringify(issues),
    },
  });
}
return out;
""".strip()

REVIEW_SAVE_SQL = """WITH l AS (
  INSERT INTO psy.llm_usage (
    exam_set_id, workflow_name, model, prompt_tokens, completion_tokens, cost_usd,
    prompt_version, workflow_version, prompt_cache_hit_tokens, step
  )
  SELECT $1::uuid, $2, r.model, r.prompt_tokens, r.completion_tokens, r.cost_usd,
         r.prompt_version, $3, r.prompt_cache_hit_tokens, r.step
  FROM jsonb_to_recordset(($4::text)::jsonb) AS r(
    model text, prompt_tokens int, completion_tokens int, cost_usd numeric,
    prompt_version text, prompt_cache_hit_tokens int, step text
  )
  RETURNING id
), a AS (
  SELECT x.ok
  FROM psy.apply_exam_review($5::uuid, $6, ($7::text)::jsonb, $8, ($9::text)::jsonb, $10, $11, 'auto', $12::numeric) x
  WHERE $13::boolean
    AND EXISTS (SELECT 1 FROM psy.exam_items i WHERE i.id = $5::uuid AND i.exam_set_id = $1::uuid)
)
SELECT (SELECT count(*) FROM l)::int AS logged, (SELECT count(*) FROM a WHERE ok)::int AS applied"""
REVIEW_SAVE_PARAMS = """={{ [
  $json.exam_set_id,
  $('Run — Init').first().json.constants.workflow_name,
  $('Run — Init').first().json.constants.workflow_version,
  $json.usage_json || '[]',
  $json.item_id,
  $json.status,
  $json.patch_json || 'null',
  $json.verdict || '',
  $json.issues_json || '[]',
  $json.confidence || '',
  $json.prompt_version || '',
  $json.cost_usd || 0,
  !!$json.apply
] }}"""

REVIEW_FINISH_JS = r"""
const job = $('DB — Claim Job').first().json;
const base = { job_id: job.job_id, exam_set_id: job.exam_set_id };
const first = (items[0] && items[0].json) || {};
if (first.gate_fail) {
  // Gate failed before any call (nothing was spent): no point in retrying. The set stays preparing (not ready).
  return [{ json: { ...base, ok: false, permanent: true, code: String(first.gate_fail), detail: 'projected_usd=' + (first.projected_usd == null ? '' : first.projected_usd) } }];
}
if (first.review_empty) {
  return [{ json: { ...base, ok: true, payload: { review: { reviewed: 0, note: 'nothing_pending' } } } }];
}
const parsed = $('Run — Review Parse').all().map((i) => i.json);
const counts = { ok: 0, fixed: 0, own_words: 0, needs_review: 0, pending: 0, legacy: 0 };
let undecided = 0;
let saveFailed = 0;
let cost = 0;
parsed.forEach((p, idx) => {
  const db = (items[idx] && items[idx].json) || {};
  cost += Number(p.cost_usd) || 0;
  if (!p.apply) undecided += 1;
  else if (db.error !== undefined || Number(db.applied) !== 1) saveFailed += 1;
  else counts[p.status] = (counts[p.status] || 0) + 1;
});
if (undecided > 0 || saveFailed > 0) {
  // Transient (one failed call, bad JSON, save error): retried; only the still-pending questions are redone.
  return [{ json: { ...base, ok: false, permanent: false, code: 'review_incomplete', detail: 'undecided=' + undecided + ' save_failed=' + saveFailed } }];
}
return [
  {
    json: {
      ...base,
      ok: true,
      payload: { review: { reviewed: parsed.length, counts, cost_usd: Number(cost.toFixed(5)) } },
    },
  },
];
""".strip()

ENQUEUE_REVIEW_SQL = """SELECT count(*) FILTER (WHERE psy.enqueue_exam_review(s.id))::int AS enqueued
FROM psy.exam_sets s
WHERE s.status = 'preparing'"""

# Auto pregen: only sets that became ready at/after detail_pregen_since (ISO). Empty/null since → 0 rows.
# enqueue_exam_detail does NOT revive done/failed jobs (one shot per set). Clicks use enqueue_exam_detail_item.
ENQUEUE_DETAIL_SQL = """SELECT count(*) FILTER (WHERE psy.enqueue_exam_detail(s.id))::int AS enqueued
FROM psy.exam_sets s
WHERE s.status = 'ready'
  AND NULLIF($1::text, '') IS NOT NULL
  AND s.finished_at IS NOT NULL
  AND s.finished_at >= ($1::text)::timestamptz"""
ENQUEUE_DETAIL_PARAMS = "={{ [ String(($('Run — Init').first().json.constants.detail_pregen_since) || '') ] }}"

# ---- detail (detailed explanation; migration 0013) ---------------------------------------------
# Batch size is applied in the Code node (constants.detail_batch); SQL loads candidates.

DETAIL_LOAD_SQL = """SELECT
  i.id AS item_id,
  i.ordinal,
  i.question_text,
  i.etalon,
  i.bullets,
  i.detail_status,
  s.item_count,
  s.user_id,
  COALESCE((
    SELECT sum(u.cost_usd) FROM psy.llm_usage u
    WHERE u.exam_set_id = s.id AND u.step = 'exam_detail'
  ), 0)::float8 AS spent_detail_usd,
  COALESCE((
    SELECT sum(u.cost_usd) FROM psy.llm_usage u
    WHERE u.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')
  ), 0)::float8 AS spent_month_usd,
  (SELECT count(*) FROM psy.exam_chunks c WHERE c.exam_set_id = s.id)::int AS chunk_total,
  (SELECT count(*) FROM psy.exam_chunks c WHERE c.exam_set_id = s.id AND c.embedding IS NOT NULL)::int AS chunk_embedded
FROM psy.exam_items i
JOIN psy.exam_sets s ON s.id = i.exam_set_id
WHERE i.exam_set_id = $1::uuid
  AND btrim(COALESCE(i.etalon, '')) <> ''
  AND (
    CASE WHEN NULLIF($2::text, '') IS NOT NULL THEN i.id = NULLIF($2::text, '')::uuid
         ELSE i.detail_status IN ('none', 'failed') END
  )
ORDER BY i.ordinal"""

DETAIL_PLAN_JS = r"""
const C = $('Run — Init').first().json.constants;
const job = $('DB — Claim Job').first().json;
const notify = !!(job.payload && (job.payload.notify === true || job.payload.item_id));
const all = items.map((i) => i.json).filter((r) => r && r.item_id);
const batch = Math.max(1, Number(C.detail_batch) || 5);
const rows = all.slice(0, batch);
if (!rows.length) return [{ json: { detail_empty: true, notify: false } }];
__RETR__
__LIBS__
const useEmbed = !!C.ollama_base && Number(rows[0].chunk_embedded) > 0;
return rows.map((r) => {
  const terms = namedTerms(r.question_text, { max_terms: C.max_terms });
  return {
    json: {
      item_id: r.item_id,
      ordinal: r.ordinal,
      question_text: r.question_text,
      etalon: r.etalon,
      bullets: r.bullets,
      item_count: Number(r.item_count) || rows.length,
      user_id: r.user_id,
      spent_detail_usd: Number(r.spent_detail_usd) || 0,
      spent_month_usd: Number(r.spent_month_usd) || 0,
      notify,
      search_text: buildQuery(r.question_text, terms),
      terms: terms.map((t) => t.stem),
      use_embed: useEmbed,
      ollama_url: C.ollama_base + '/api/embeddings',
      body: JSON.stringify({ model: C.ollama_embed_model, prompt: String(r.question_text || '').slice(0, 2000) }),
    },
  };
});
""".strip()

DETAIL_ATTACH_EMBEDDING_JS = r"""
const C = $('Run — Init').first().json.constants;
const plan = $('Run — Detail Plan').all().map((i) => i.json).filter((p) => p && p.item_id);
if (!plan.length) {
  const first = (items[0] && items[0].json) || {};
  return [{ json: first.detail_empty ? first : { detail_empty: true } }];
}
return plan.map((p, idx) => {
  const resp = p.use_embed ? (items[idx] && items[idx].json) || {} : {};
  const emb = resp.error === undefined && Array.isArray(resp.embedding) && resp.embedding.length === C.embed_dim ? resp.embedding : null;
  const { ollama_url: _u, body: _b, ...rest } = p;
  return { json: { ...rest, query_embedding_json: emb ? JSON.stringify(emb) : '', query_embedded: !!emb } };
});
""".strip()

DETAIL_BUILD_JS = r"""
const C = $('Run — Init').first().json.constants;
const plan = $('Run — Detail Attach Embedding').all().map((i) => i.json).filter((p) => p && p.item_id);
if (!plan.length) {
  const first = (items[0] && items[0].json) || {};
  return [{ json: first.detail_empty ? first : { detail_empty: true } }];
}
__RETR__
__LIBS__
const parseJ = (v) => {
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_e) { return null; } }
  return v || null;
};
const P = C.prices_usd_per_1m;
const out = [];
let spentDetail = Number(plan[0].spent_detail_usd) || 0;
const spentMonth = Number(plan[0].spent_month_usd) || 0;
const itemCount = Number(plan[0].item_count) || plan.length;
for (let idx = 0; idx < plan.length; idx += 1) {
  const p = plan[idx];
  const m = (items[idx] && items[idx].json) || {};
  const cands = m.error === undefined ? parseJ(m.chunks) || [] : [];
  const chunks = rankChunks(
    cands,
    (p.terms || []).map((stem) => ({ stem })),
    { top_k: C.detail_top_k, min_chunk_chars: C.min_chunk_chars, term_boost: C.term_boost },
  );
  const bullets = parseJ(p.bullets) || [];
  const built = buildDetailMessages(
    { question: p.question_text, etalon: p.etalon, bullets, fragments: chunks.map((c) => c.text) },
    { max_fragments: C.detail_top_k, max_tokens: C.detail_max_tokens, temperature: C.detail_temperature, model: C.llm_model },
  );
  const est = estimateDetailCostUsd(built.request_body, { prices: P, chars_per_token: C.chars_per_token }) * (C.detail_overrun || 1.2);
  const gate = detailGate({ spentDetailSet: spentDetail, itemCount, spentMonth, est }, C);
  if (!gate.allow) {
    out.push({
      json: {
        item_id: p.item_id,
        exam_set_id: $('DB — Claim Job').first().json.exam_set_id,
        skip: true,
        skip_reason: gate.reason,
        notify: !!p.notify,
        user_id: p.user_id,
        detail_status: 'skipped_budget',
        projected_usd: Number(est.toFixed(5)),
      },
    });
    continue;
  }
  spentDetail += est;
  out.push({
    json: {
      item_id: p.item_id,
      exam_set_id: $('DB — Claim Job').first().json.exam_set_id,
      skip: false,
      notify: !!p.notify,
      user_id: p.user_id,
      request_body: built.request_body,
      projected_usd: Number(est.toFixed(5)),
    },
  });
}
return out.length ? out : [{ json: { detail_empty: true } }];
""".strip()

DETAIL_ONLY_CALLS_JS = r"""
const rows = items.map((i) => i.json).filter((p) => p && p.request_body && !p.skip && !p.detail_empty);
if (!rows.length) return [{ json: { no_llm: true } }];
return rows.map((r) => ({ json: r }));
""".strip()

DETAIL_PARSE_JS = r"""
const C = $('Run — Init').first().json.constants;
const job = $('DB — Claim Job').first().json;
const plan = $('Run — Detail Build').all().map((i) => i.json).filter((p) => p && (p.item_id || p.detail_empty));
__PARSE_FN__
__LIBS__
if (plan.length === 1 && plan[0].detail_empty) return [{ json: plan[0] }];
let responses = [];
try {
  responses = $('HTTP — DeepSeek Detail').all().map((i) => i.json);
} catch (_e) {
  responses = [];
}
let ri = 0;
const out = [];
plan.forEach((p) => {
  if (!p.item_id) return;
  if (p.skip) {
    const budgetMsg = 'Подробное объяснение сейчас недоступно (лимит бюджета).';
    out.push({
      json: {
        item_id: p.item_id,
        exam_set_id: p.exam_set_id || job.exam_set_id,
        detail_status: 'skipped_budget',
        detail_text: '',
        grounded: false,
        cost_usd: 0,
        usage_json: '[]',
        prompt_version: PROMPT_VERSION,
        notify: !!p.notify,
        user_id: p.user_id || null,
        notify_texts: p.notify ? [budgetMsg] : [],
        skip: true,
      },
    });
    return;
  }
  const j = responses[ri] || {};
  ri += 1;
  if (j.error !== undefined || !Array.isArray(j.choices)) {
    out.push({
      json: {
        item_id: p.item_id,
        exam_set_id: job.exam_set_id,
        detail_status: 'failed',
        detail_text: '',
        grounded: false,
        cost_usd: 0,
        usage_json: '[]',
        prompt_version: PROMPT_VERSION,
        notify: !!p.notify,
        user_id: p.user_id || null,
        notify_texts: [],
        parse_fail: true,
      },
    });
    return;
  }
  const parsed = parseDeepSeek(j, C);
  const u = parsed.usage;
  const part = parseDetailResponse(parsed.content);
  const usage = [{
    model: u.model,
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    prompt_cache_hit_tokens: u.prompt_cache_hit_tokens,
    cost_usd: u.cost_usd,
    prompt_version: PROMPT_VERSION,
    step: 'exam_detail',
  }];
  const detailText = part.ok ? part.detail : '';
  out.push({
    json: {
      item_id: p.item_id,
      exam_set_id: job.exam_set_id,
      detail_status: part.ok ? 'ready' : 'failed',
      detail_text: detailText,
      grounded: !!part.grounded,
      cost_usd: Number(u.cost_usd) || 0,
      usage_json: JSON.stringify(usage),
      prompt_version: PROMPT_VERSION,
      notify: !!p.notify,
      user_id: p.user_id || null,
      notify_texts: part.ok && p.notify ? splitForTelegram(detailText) : [],
      parse_error: part.ok ? null : part.error,
    },
  });
});
return out.length ? out : [{ json: { detail_empty: true } }];
""".strip()

DETAIL_SAVE_SQL = """WITH l AS (
  INSERT INTO psy.llm_usage (
    exam_set_id, workflow_name, model, prompt_tokens, completion_tokens, cost_usd,
    prompt_version, workflow_version, prompt_cache_hit_tokens, step
  )
  SELECT $1::uuid, $2, r.model, r.prompt_tokens, r.completion_tokens, r.cost_usd,
         r.prompt_version, $3, r.prompt_cache_hit_tokens, r.step
  FROM jsonb_to_recordset(($4::text)::jsonb) AS r(
    model text, prompt_tokens int, completion_tokens int, cost_usd numeric,
    prompt_version text, prompt_cache_hit_tokens int, step text
  )
  WHERE jsonb_typeof(($4::text)::jsonb) = 'array' AND jsonb_array_length(($4::text)::jsonb) > 0
  RETURNING id
), u AS (
  UPDATE psy.exam_items i
  SET detail_status = $6,
      detail_text = CASE WHEN $6 = 'ready' THEN NULLIF($7::text, '') ELSE i.detail_text END,
      detail_prompt_version = NULLIF($8::text, ''),
      detail_cost_usd = COALESCE($9::numeric, i.detail_cost_usd),
      detail_generated_at = CASE WHEN $6 = 'ready' THEN now() ELSE i.detail_generated_at END
  WHERE i.id = $5::uuid AND i.exam_set_id = $1::uuid
  RETURNING i.id
), o AS (
  INSERT INTO psy.outbox (user_id, kind, payload, dedupe_key)
  SELECT
    NULLIF($10::text, '')::uuid,
    'exam_detail',
    jsonb_build_object(
      'exam_set_id', $1::uuid,
      'item_id', $5::uuid,
      'texts', COALESCE(($11::text)::jsonb, '[]'::jsonb)
    ),
    'exam_detail:' || $5::text || ':' || extract(epoch from now())::bigint::text
  WHERE $12::boolean
    AND $6 IN ('ready', 'skipped_budget')
    AND NULLIF($10::text, '') IS NOT NULL
    AND jsonb_typeof(($11::text)::jsonb) = 'array'
    AND jsonb_array_length(($11::text)::jsonb) > 0
  ON CONFLICT ON CONSTRAINT outbox_dedupe_key_key DO NOTHING
  RETURNING id
)
SELECT (SELECT count(*) FROM l)::int AS logged,
       (SELECT count(*) FROM u)::int AS saved,
       (SELECT count(*) FROM o)::int AS outboxed"""

DETAIL_SAVE_PARAMS = """={{ [
  $json.exam_set_id,
  $('Run — Init').first().json.constants.workflow_name,
  $('Run — Init').first().json.constants.workflow_version,
  $json.usage_json || '[]',
  $json.item_id,
  $json.detail_status || 'failed',
  $json.detail_text || '',
  $json.prompt_version || '',
  $json.cost_usd || 0,
  $json.user_id || '',
  JSON.stringify($json.notify_texts || []),
  !!($json.notify && ($json.detail_status === 'ready' || $json.detail_status === 'skipped_budget'))
] }}"""

DETAIL_FINISH_JS = r"""
const job = $('DB — Claim Job').first().json;
const base = { job_id: job.job_id, exam_set_id: job.exam_set_id };
const first = (items[0] && items[0].json) || {};
if (first.detail_empty || first.no_llm && !first.item_id) {
  // Nothing pending, or reached Finish without Parse (empty plan).
  const isClick = !!(job.payload && job.payload.item_id);
  return [{ json: { ...base, ok: true, check_remaining: !isClick, payload: { detail: { processed: 0, note: 'nothing_pending' } } } }];
}
let parsed = [];
try {
  parsed = $('Run — Detail Parse').all().map((i) => i.json).filter((p) => p && p.item_id);
} catch (_e) {
  parsed = [];
}
let cost = 0;
let ready = 0;
let failed = 0;
let skipped = 0;
parsed.forEach((p) => {
  cost += Number(p.cost_usd) || 0;
  if (p.detail_status === 'ready') ready += 1;
  else if (p.detail_status === 'skipped_budget') skipped += 1;
  else failed += 1;
});
// Requeue pregen when more none/failed remain (click jobs have item_id and finish in one tick).
const isClick = !!(job.payload && job.payload.item_id);
return [{
  json: {
    ...base,
    ok: true,
    check_remaining: !isClick,
    payload: {
      detail: {
        processed: parsed.length,
        ready,
        failed,
        skipped_budget: skipped,
        cost_usd: Number(cost.toFixed(5)),
      },
    },
  },
}];
""".strip()

DETAIL_REQUEUE_SQL = """WITH rem AS (
  SELECT count(*)::int AS n
  FROM psy.exam_items i
  WHERE i.exam_set_id = $1::uuid AND i.detail_status IN ('none', 'failed')
), upd AS (
  UPDATE psy.exam_jobs j
  SET status = CASE
        WHEN $3::boolean AND (SELECT n FROM rem) > 0 THEN 'queued'
        ELSE 'done'
      END,
      finished_at = CASE
        WHEN $3::boolean AND (SELECT n FROM rem) > 0 THEN NULL
        ELSE now()
      END,
      error = NULL,
      -- a pregen batch that produced at least one ready explanation is progress, not a failed attempt: reset attempts,
      -- otherwise the claim (attempts < 3) stops the set after 3 batches. A batch with 0 ready keeps counting (bounded).
      attempts = CASE
        WHEN $3::boolean AND (SELECT n FROM rem) > 0
             AND COALESCE(NULLIF(($2::text)::jsonb #>> '{detail,ready}', '')::int, 0) > 0 THEN 0
        ELSE j.attempts
      END,
      payload = COALESCE(payload, '{}'::jsonb) || ($2::text)::jsonb,
      started_at = CASE
        WHEN $3::boolean AND (SELECT n FROM rem) > 0 THEN NULL
        ELSE j.started_at
      END
  WHERE j.id = $4::uuid AND j.status = 'running'
  RETURNING j.id, j.status
)
SELECT u.id, u.status, (SELECT n FROM rem) AS remaining
FROM upd u"""

UNKNOWN_STEP_JS = r"""
const job = $('DB — Claim Job').first().json;
return [{ json: { job_id: job.job_id, exam_set_id: job.exam_set_id, ok: false, permanent: true, code: 'bad_step', detail: String(job.step || '') } }];
""".strip()

# ---- shared job end / finalize -----------------------------------------------------------------

JOB_DONE_SQL = """UPDATE psy.exam_jobs
SET status = 'done',
    finished_at = now(),
    error = NULL,
    payload = COALESCE(payload, '{}'::jsonb) || ($2::text)::jsonb
WHERE id = $1::uuid AND status = 'running'
RETURNING id, status"""
JOB_DONE_PARAMS = "={{ [ $json.job_id, JSON.stringify($json.payload || {}) ] }}"

# error holds a machine code (matches exam_sets.error_code format); the readable detail goes to payload.
# Final failed detail job: pending items of that job -> failed (psy.fail_exam_detail_pending; set stays ready).
JOB_FAIL_SQL = """WITH u AS (
  UPDATE psy.exam_jobs j
  SET status = CASE WHEN $3::boolean OR j.attempts >= 3 THEN 'failed' ELSE 'queued' END,
      attempts = CASE WHEN $3::boolean THEN 3 ELSE j.attempts END,
      error = CASE WHEN $2::text ~ '^[a-z][a-z0-9_]{1,39}$' THEN $2::text ELSE 'pipeline_failed' END,
      finished_at = CASE WHEN $3::boolean OR j.attempts >= 3 THEN now() ELSE NULL END,
      started_at = CASE WHEN $3::boolean OR j.attempts >= 3 THEN j.started_at ELSE NULL END,
      payload = COALESCE(j.payload, '{}'::jsonb)
        || jsonb_build_object('last_error', left(regexp_replace(COALESCE($4::text, ''), 'https?://[^[:space:]]+', '[url]', 'gi'), 300))
  WHERE j.id = $1::uuid AND j.status = 'running'
  RETURNING j.id, j.status, j.attempts, j.step
), f AS (
  SELECT psy.fail_exam_detail_pending(u.id) AS n
  FROM u
  WHERE u.status = 'failed' AND u.step = 'detail'
)
SELECT u.id, u.status, u.attempts FROM u"""
JOB_FAIL_PARAMS = "={{ [ $json.job_id, String($json.code || 'pipeline_failed'), !!$json.permanent, String($json.detail || '') ] }}"

# A job stuck in `running` with all attempts used (crashed execution) must not hold a set forever.
# Detail: also clear pending items via fail_exam_detail_pending (same as Job Fail terminal path).
EXPIRE_JOBS_SQL = """WITH u AS (
  UPDATE psy.exam_jobs j
  SET status = 'failed', error = 'job_timeout', finished_at = now()
  WHERE j.status = 'running' AND j.attempts >= 3 AND j.started_at < now() - interval '90 minutes'
  RETURNING j.id, j.step
), f AS (
  SELECT psy.fail_exam_detail_pending(u.id) AS n
  FROM u
  WHERE u.step = 'detail'
)
SELECT count(*)::int AS expired FROM u"""

# generate done -> finalize (quota +1 only here, or grant); aggregate = exactly one row, whatever the count.
FINALIZE_SQL = """WITH cand AS (
  SELECT s.id
  FROM psy.exam_sets s
  WHERE s.status = 'preparing'
    AND EXISTS (
      SELECT 1 FROM psy.exam_jobs j WHERE j.exam_set_id = s.id AND j.step = 'generate' AND j.status = 'done'
    )
), fin AS (
  SELECT c.id, f.ok, f.reason
  FROM cand c
  CROSS JOIN LATERAL psy.finalize_exam_set(c.id) f
)
SELECT
  count(*)::int AS processed,
  count(*) FILTER (WHERE ok)::int AS ready,
  count(*) FILTER (WHERE NOT ok)::int AS not_ready
FROM fin"""

# Sets still `preparing` after that: a failed job, or generate and review done but not ready -> fail (quota not charged).
FAIL_SETS_SQL = """WITH cand AS (
  SELECT
    s.id,
    COALESCE(
      (
        SELECT j.error FROM psy.exam_jobs j
        WHERE j.exam_set_id = s.id AND j.status = 'failed' AND j.error ~ '^[a-z][a-z0-9_]{1,39}$'
        ORDER BY j.finished_at NULLS LAST, j.created_at
        LIMIT 1
      ),
      CASE
        WHEN EXISTS (SELECT 1 FROM psy.exam_jobs j WHERE j.exam_set_id = s.id AND j.status = 'failed') THEN 'pipeline_failed'
        ELSE 'generation_incomplete'
      END
    ) AS code
  FROM psy.exam_sets s
  WHERE s.status = 'preparing'
    AND (
      EXISTS (SELECT 1 FROM psy.exam_jobs j WHERE j.exam_set_id = s.id AND j.status = 'failed')
      OR (
        EXISTS (SELECT 1 FROM psy.exam_jobs j WHERE j.exam_set_id = s.id AND j.step = 'generate' AND j.status = 'done')
        -- review still queued/running: finalize waits for it
        AND NOT EXISTS (
          SELECT 1 FROM psy.exam_jobs j
          WHERE j.exam_set_id = s.id AND j.step = 'review' AND (j.payload ->> 'item_id') IS NULL
            AND j.status IN ('queued', 'running')
        )
      )
    )
), failed AS (
  SELECT c.id, f.ok, f.reason
  FROM cand c
  CROSS JOIN LATERAL psy.fail_exam_set(c.id, c.code, NULL) f
)
SELECT count(*)::int AS processed, count(*) FILTER (WHERE ok)::int AS failed_sets FROM failed"""

# ---- outbox (exam_ready / exam_failed only; psy_10 owns the lecture kinds) -----------------------

OUTBOX_SQL = """WITH picked AS (
  SELECT o.id
  FROM psy.outbox o
  WHERE o.status = 'queued'
    AND o.attempts < 3
    AND o.kind IN ('exam_ready', 'exam_failed', 'exam_detail')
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
  c.payload || jsonb_build_object('title', COALESCE(x.title, c.payload ->> 'title')) AS payload,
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
LEFT JOIN psy.exam_sets x ON x.id = NULLIF(c.payload ->> 'exam_set_id', '')::uuid
ORDER BY c.id"""

RENDER_JS = r"""
__LIBS__

// ------------------------------------------------ render outbox rows (plain text -> Telegram HTML)
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const EXTRA_REASONS = {
  no_knowledge_base:
    'В конспектах курса и в приложенных файлах не нашлось текста, по которому можно собрать ответы. Добавьте лекции кнопкой «Добавить лекцию» внизу или пришлите материалы публичной ссылкой при создании набора.',
  budget_stop: 'Достигнут месячный лимит сервиса. Попробуйте в начале следующего месяца.',
  set_cap: 'Набор оказался слишком большим для одной подготовки. Разделите список вопросов на части.',
  generation_incomplete: 'Не для всех вопросов получилось собрать ответ.',
  review_budget_stop: 'Достигнут месячный лимит сервиса на проверку вопросов. Попробуйте в начале следующего месяца.',
  review_set_cap: 'На проверку вопросов этого набора не хватило лимита. Разделите список вопросов на части.',
  review_incomplete: 'Не все вопросы удалось проверить.',
  job_timeout: 'Подготовка заняла слишком много времени.',
};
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
  payload = payload || {};
  // User-initiated cancel / replaced draft: the dialog already answered, nothing to send.
  if (o.kind === 'exam_failed' && ['cancelled', 'superseded'].includes(payload.error_code)) {
    return { json: { outbox_id: o.id, skip: true }, pairedItem: index };
  }
  try {
    if (o.kind === 'exam_detail') {
      const texts = Array.isArray(payload.texts) ? payload.texts.map((t) => String(t || '').trim()).filter(Boolean) : [];
      if (!texts.length) {
        return { json: { outbox_id: o.id, skip: true }, pairedItem: index };
      }
      // First part carries the outbox_id for Mark Sent; extra parts are plain sends (same outbox marked once).
      return texts.map((t, ti) => ({
        json: {
          outbox_id: o.id,
          chat_id: String(o.external_chat_id),
          text: esc(t),
          detail_part: ti,
          detail_parts: texts.length,
        },
        pairedItem: index,
      }));
    }
    let text = renderExamNotification(o.kind, payload);
    // Failure codes this dispatcher produces that exam_intake.js has no dedicated sentence for.
    const reason = EXTRA_REASONS[payload.error_code];
    if (o.kind === 'exam_failed' && reason) {
      const title = String(payload.title || '').replace(/[<>]/g, '').trim().slice(0, 120);
      text = 'Не получилось подготовить экзаменационный набор' + (title ? ' «' + title + '»' : '') + '. ' + reason +
        ' Квота не списана. Попробовать снова — нажмите «Экзамен» внизу.';
    }
    return { json: { outbox_id: o.id, chat_id: String(o.external_chat_id), text: esc(text) }, pairedItem: index };
  } catch (e) {
    const why = String((e && e.code) || (e && e.message) || 'render_failed').slice(0, 120);
    return { json: { outbox_id: o.id, render_error: why }, pairedItem: index };
  }
}).flat();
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


def loop_one(name: str, x: int, y: int) -> dict:
    """splitInBatches v3, batch 1: output 0 = done (all answers, input order), output 1 = one item."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.splitInBatches",
        "typeVersion": 3,
        "position": [x, y],
        "parameters": {"batchSize": 1, "options": {}},
    }


DETAIL_EXPOSE = {
    "exam_detail": (
        "PROMPT_VERSION",
        "buildDetailMessages",
        "parseDetailResponse",
        "estimateDetailCostUsd",
        "detailGate",
        "splitForTelegram",
    )
}


def build() -> tuple[str, list, dict]:
    libs = js_check_placeholders(
        embed_libs(LIB_FILES, {"exam_intake": ("renderExamNotification",)}), "libs"
    )
    def retr_libs(*names: str) -> str:
        return js_check_placeholders(embed_libs(("exam_retrieval.js",), {"exam_retrieval": names}), "retrieval libs")

    review_libs = js_check_placeholders(
        embed_libs(
            ("exam_review.js",),
            {
                "exam_review": (
                    "PROMPT_VERSION",
                    "itemHasMcq",
                    "buildReviewRequest",
                    "estimateReviewCostUsd",
                    "parseReviewResponse",
                    "decideItem",
                )
            },
        ),
        "review libs",
    )
    def detail_libs_after_retr() -> str:
        # Detail Plan / Detail Build already carry the retrieval bundle (with the __mods header)
        return js_check_placeholders(
            embed_libs(("source_links.js", "channel_core.js", "exam_detail.js"), DETAIL_EXPOSE, with_header=False), "detail libs"
        )

    detail_libs = js_check_placeholders(
        embed_libs(("source_links.js", "channel_core.js", "exam_detail.js"), DETAIL_EXPOSE),
        "detail libs",
    )
    nodes: list = []
    conn: dict = {}

    def add(n: dict) -> dict:
        nodes.append(n)
        return n

    add(
        sticky(
            "NOTE — In",
            "## In / Gate\nSchedule every 2 min. One cheap SELECT: queued exam jobs, preparing sets, queued exam outbox. "
            "Nothing to do → stop. Then `GET /health`: whisper busy → parse and embed jobs wait (same CPU; extract-text is single-slot).\n"
            "**Not active — STOP 3 activates it (needs migrations 0010 + 0011 + owner approval).** psy_10 is not touched.",
            -40,
            -300,
            1000,
            220,
        )
    )
    add(
        sticky(
            "NOTE — Claim",
            "## Claim\nONE job per tick (`exam_jobs`, SKIP LOCKED, attempts<3, stale `running` > 90 min is retaken). "
            "Steps of a set are strictly ordered: parse → embed → generate → review (a complaint review on a ready set is not ordered).",
            980,
            -300,
            720,
            220,
            color=4,
        )
    )
    add(
        sticky(
            "NOTE — Steps",
            "## parse / embed / generate\n**parse**: course konspekt + glossary + extra links (whisper `/source/extract-text`) → chunks.\n"
            "**embed**: Ollama `/api/embeddings` (bge-m3, 1024). Down / not configured → done with a note, keyword path.\n"
            "**generate**: retrieval → DeepSeek flash (thinking off, tokens ≈ chars/2) → etalon, bullets, A–D; `llm_usage.exam_set_id`. "
            "Gate before any call: set cap $0.20, month stop 80% of $5. No chunks → `no_knowledge_base` (no invented course facts).\n"
            "**review** (migration 0011): MCQ check + etalon check (`exam_review_v2`, flash, temp 0; block issues need a verified quote), verdicts by code, "
            "one repair, manual_lock kept; own gate (review cap $0.10 per set + month stop). Gate or budget failure = set stays not ready (quota not charged). Soft flags never hide a question.\n"
            "**detail** (migration 0013): ~1 A4 explanation (`exam_detail_v1`, DeepSeek flash, temp 0.3); separate detail_cap (not set_cap); batches of detail_batch; click notify via outbox. "
            "Auto pregen OFF by default (`detail_pregen_enabled` + `detail_pregen_since`); clicks always work.",
            1720,
            -300,
            3600,
            220,
        )
    )
    add(
        sticky(
            "NOTE — Finalize / Outbox",
            "## Finalize / Outbox\nJob done|failed (3 tries) → `finalize_exam_set` (quota +1 only here; grant = free) → "
            "optional `enqueue_exam_detail` (only if `detail_pregen_enabled` and `finished_at >= detail_pregen_since`; no revive) → "
            "`fail_exam_set` for broken sets → outbox `exam_ready|exam_failed|exam_detail` (≤20, attempts+1) → Telegram → sent / retry / failed. "
            "`cancelled|superseded` are closed silently.",
            5400,
            -300,
            3200,
            220,
        )
    )

    # ---- gate
    n_sched = add(
        {
            "id": nid(),
            "name": "In — Schedule",
            "type": "n8n-nodes-base.scheduleTrigger",
            "typeVersion": 1.2,
            "position": [0, 300],
            "parameters": {"rule": {"interval": [{"field": "minutes", "minutesInterval": 2}]}},
        }
    )
    add(code("Run — Init", INIT_JS, 240, 300))
    add(harden(pg("DB — Has Exam Work", HAS_WORK_SQL, 480, 300)))
    add(if_bool("IF — Has Work", "={{ $json.has_work === true || $json.has_work === 'true' }}", 720, 300))
    add(
        harden(
            http(
                "HTTP — Whisper Health",
                method="GET",
                url="={{ $('Run — Init').first().json.constants.whisper_base }}/health",
                x=960,
                y=300,
                timeout_ms=15000,
            )
        )
    )
    add(code("Run — Health Flags", HEALTH_FLAGS_JS, 1200, 300))
    add(harden(pg("DB — Claim Job", CLAIM_SQL, 1440, 300, "={{ [ !!$json.skip_embed ] }}")))
    add(if_bool("IF — Has Job", "={{ !!$json.job_id }}", 1680, 300))
    add(switch_equals("Run — Switch Step", "={{ $json.step }}", ["parse", "embed", "generate", "review", "detail"], 1920, 300))

    link(conn, "In — Schedule", "Run — Init")
    link(conn, "Run — Init", "DB — Has Exam Work")
    link(conn, "DB — Has Exam Work", "IF — Has Work")
    link(conn, "IF — Has Work", "HTTP — Whisper Health", 0)  # false output stays unconnected = stop
    link(conn, "HTTP — Whisper Health", "Run — Health Flags")
    link(conn, "Run — Health Flags", "DB — Claim Job")
    link(conn, "DB — Claim Job", "IF — Has Job")
    link(conn, "IF — Has Job", "Run — Switch Step", 0)
    link(conn, "IF — Has Job", "DB — Expire Stale Jobs", 1)

    cid = "$('DB — Claim Job').first().json.exam_set_id"

    # ---- parse branch (row y = 0)
    add(harden(pg("DB — Parse Seed Sources", SEED_SOURCES_SQL, 2200, -120, "={{ [ $json.exam_set_id ] }}")))
    add(harden(pg("DB — Parse Load Sources", LOAD_SOURCES_SQL, 2440, -120, f"={{{{ [ {cid} ] }}}}")))
    add(code("Run — Parse Split", PARSE_SPLIT_JS, 2680, -120))
    add(if_bool("IF — Parse Needs Fetch", "={{ $json.no_fetch === false }}", 2920, -120))
    add(
        harden(
            http(
                "HTTP — Extract Extra Text",
                method="POST",
                url="={{ $('Run — Init').first().json.constants.whisper_base }}/source/extract-text",
                x=3160,
                y=-220,
                body="={{ JSON.stringify({ kind: $json.source_kind, url: $json.url }) }}",
                auth="genericCredentialType",
                generic_auth="httpBearerAuth",
                creds=WHISPER,
                timeout_ms=180000,
            ),
            always=False,
        )
    )
    # whisper extract-text has 2 slots (409 busy beyond that) and the HTTP node fires items without
    # waiting for the previous one: a Loop (batch 1) sends the next file only after the previous answer.
    add(loop_one("Run — Loop Extra Files", 3040, -300))
    add(code("Run — Parse Chunk", PARSE_CHUNK_JS.replace("__RETR__", retr_libs("chunkText")), 3400, -120))
    add(harden(pg("DB — Insert Chunks", INSERT_CHUNKS_SQL, 3640, -120, "={{ [ $json.exam_set_id, $json.chunks_json ] }}")))
    add(code("Run — Parse Finish", PARSE_FINISH_JS, 3880, -120))
    link(conn, "Run — Switch Step", "DB — Parse Seed Sources", 0)
    link(conn, "DB — Parse Seed Sources", "DB — Parse Load Sources")
    link(conn, "DB — Parse Load Sources", "Run — Parse Split")
    link(conn, "Run — Parse Split", "IF — Parse Needs Fetch")
    link(conn, "IF — Parse Needs Fetch", "Run — Loop Extra Files", 0)
    link(conn, "IF — Parse Needs Fetch", "Run — Parse Chunk", 1)
    link(conn, "Run — Loop Extra Files", "Run — Parse Chunk", 0)  # done: all answers, in split order
    link(conn, "Run — Loop Extra Files", "HTTP — Extract Extra Text", 1)  # loop: one file
    link(conn, "HTTP — Extract Extra Text", "Run — Loop Extra Files")
    link(conn, "Run — Parse Chunk", "DB — Insert Chunks")
    link(conn, "DB — Insert Chunks", "Run — Parse Finish")

    # ---- embed branch (row y = 360)
    add(harden(pg("DB — Embed Load Chunks", LOAD_CHUNKS_SQL, 2200, 360, "={{ [ $json.exam_set_id ] }}")))
    add(code("Run — Embed Prepare", EMBED_PREPARE_JS, 2440, 360))
    add(if_bool("IF — Embed Can Call", "={{ $json.embed_skip === false }}", 2680, 360))
    add(
        harden(
            http(
                "HTTP — Ollama Embeddings",
                method="POST",
                url="={{ $json.ollama_url }}",
                x=2920,
                y=300,
                body="={{ $json.body }}",
                timeout_ms=60000,
            ),
            always=False,
        )
    )
    # Ollama runs one embedding at a time on the CPU: parallel requests queue up and hit the 60 s timeout.
    add(loop_one("Run — Loop Chunk Embeddings", 2800, 240))
    add(code("Run — Embed Collect", EMBED_COLLECT_JS, 3160, 360))
    add(harden(pg("DB — Save Embeddings", SAVE_EMBEDDINGS_SQL, 3400, 360, f"={{{{ [ {cid}, $json.rows_json ] }}}}")))
    add(code("Run — Embed Finish", EMBED_FINISH_JS, 3640, 360))
    link(conn, "Run — Switch Step", "DB — Embed Load Chunks", 1)
    link(conn, "DB — Embed Load Chunks", "Run — Embed Prepare")
    link(conn, "Run — Embed Prepare", "IF — Embed Can Call")
    link(conn, "IF — Embed Can Call", "Run — Loop Chunk Embeddings", 0)
    link(conn, "IF — Embed Can Call", "Run — Embed Collect", 1)
    link(conn, "Run — Loop Chunk Embeddings", "Run — Embed Collect", 0)
    link(conn, "Run — Loop Chunk Embeddings", "HTTP — Ollama Embeddings", 1)
    link(conn, "HTTP — Ollama Embeddings", "Run — Loop Chunk Embeddings")
    link(conn, "Run — Embed Collect", "DB — Save Embeddings")
    link(conn, "DB — Save Embeddings", "Run — Embed Finish")

    # ---- generate branch (row y = 720)
    add(harden(pg("DB — Gen Load Items", LOAD_ITEMS_SQL, 2200, 720, "={{ [ $json.exam_set_id ] }}")))
    add(code("Run — Gen Plan", GEN_PLAN_JS.replace("__RETR__", retr_libs("namedTerms", "buildQuery")), 2440, 720))
    add(if_bool("IF — Gen Has Items", "={{ !!$json.item_id }}", 2680, 720))
    add(if_bool("IF — Gen Use Embed", "={{ $json.use_embed === true }}", 2920, 660))
    add(
        harden(
            http(
                "HTTP — Ollama Query Embedding",
                method="POST",
                url="={{ $json.ollama_url }}",
                x=3160,
                y=600,
                body="={{ $json.body }}",
                timeout_ms=60000,
            ),
            always=False,
        )
    )
    add(loop_one("Run — Loop Query Embeddings", 3040, 540))
    add(code("Run — Gen Attach Embedding", GEN_ATTACH_EMBEDDING_JS, 3400, 660))
    add(
        harden(
            pg(
                "DB — Gen Match Chunks",
                MATCH_CHUNKS_SQL,
                3640,
                660,
                f"={{{{ [ {cid}, $json.query_embedding_json || '', $json.search_text || $json.question_text, $('Run — Init').first().json.constants.match_pool ] }}}}",
            )
        )
    )
    add(
        code(
            "Run — Gen Build Request",
            GEN_BUILD_REQUEST_JS.replace("__RETR__", retr_libs("rankChunks")),
            3880,
            660,
        )
    )
    add(if_bool("IF — Gen Gate OK", "={{ !$json.gate_fail }}", 4120, 660))
    add(deepseek("HTTP — DeepSeek Generate", 4360, 600, timeout_ms=180000))
    add(code("Run — Gen Parse", GEN_PARSE_JS, 4600, 600))
    add(harden(pg("DB — Gen Save Item", SAVE_ITEM_SQL, 4840, 600, SAVE_ITEM_PARAMS)))
    add(code("Run — Gen Finish", GEN_FINISH_JS, 5080, 720))
    link(conn, "Run — Switch Step", "DB — Gen Load Items", 2)
    link(conn, "DB — Gen Load Items", "Run — Gen Plan")
    link(conn, "Run — Gen Plan", "IF — Gen Has Items")
    link(conn, "IF — Gen Has Items", "IF — Gen Use Embed", 0)
    link(conn, "IF — Gen Has Items", "Run — Gen Finish", 1)  # gate_fail (no KB) / nothing to generate
    link(conn, "IF — Gen Use Embed", "Run — Loop Query Embeddings", 0)
    link(conn, "IF — Gen Use Embed", "Run — Gen Attach Embedding", 1)
    link(conn, "Run — Loop Query Embeddings", "Run — Gen Attach Embedding", 0)
    link(conn, "Run — Loop Query Embeddings", "HTTP — Ollama Query Embedding", 1)
    link(conn, "HTTP — Ollama Query Embedding", "Run — Loop Query Embeddings")
    link(conn, "Run — Gen Attach Embedding", "DB — Gen Match Chunks")
    link(conn, "DB — Gen Match Chunks", "Run — Gen Build Request")
    link(conn, "Run — Gen Build Request", "IF — Gen Gate OK")
    link(conn, "IF — Gen Gate OK", "HTTP — DeepSeek Generate", 0)
    link(conn, "IF — Gen Gate OK", "Run — Gen Finish", 1)  # set_cap / budget_stop: nothing is called
    link(conn, "HTTP — DeepSeek Generate", "Run — Gen Parse")
    link(conn, "Run — Gen Parse", "DB — Gen Save Item")
    link(conn, "DB — Gen Save Item", "Run — Gen Finish")

    # ---- review branch (row y = 1000): expert check, migration 0011
    add(
        harden(
            pg(
                "DB — Review Load Items",
                REVIEW_LOAD_SQL,
                2200,
                1000,
                "={{ [ $json.exam_set_id, ($json.payload && $json.payload.item_id) || '' ] }}",
            )
        )
    )
    add(code("Run — Review Plan", REVIEW_PLAN_JS.replace("__LIBS__", review_libs), 2440, 1000))
    add(if_bool("IF — Review Has Requests", "={{ !!$json.kind }}", 2680, 1000))
    add(qwen("HTTP — Qwen Review", 2920, 940, timeout_ms=180000))
    add(
        code(
            "Run — Review Parse",
            REVIEW_PARSE_JS.replace("__PARSE_FN__", PARSE_DEEPSEEK_JS).replace("__LIBS__", review_libs),
            3160,
            940,
        )
    )
    add(harden(pg("DB — Review Save", REVIEW_SAVE_SQL, 3400, 940, REVIEW_SAVE_PARAMS)))
    add(code("Run — Review Finish", REVIEW_FINISH_JS, 3640, 1000))
    link(conn, "Run — Switch Step", "DB — Review Load Items", 3)
    link(conn, "DB — Review Load Items", "Run — Review Plan")
    link(conn, "Run — Review Plan", "IF — Review Has Requests")
    link(conn, "IF — Review Has Requests", "HTTP — Qwen Review", 0)
    link(conn, "IF — Review Has Requests", "Run — Review Finish", 1)  # gate_fail / nothing pending: nothing is called
    link(conn, "HTTP — Qwen Review", "Run — Review Parse")
    link(conn, "Run — Review Parse", "DB — Review Save")
    link(conn, "DB — Review Save", "Run — Review Finish")

    # ---- detail branch (row y = 1280): migration 0013
    add(
        harden(
            pg(
                "DB — Detail Load Items",
                DETAIL_LOAD_SQL,
                2200,
                1280,
                "={{ [ $json.exam_set_id, ($json.payload && $json.payload.item_id) || '' ] }}",
            )
        )
    )
    add(
        code(
            "Run — Detail Plan",
            DETAIL_PLAN_JS.replace("__RETR__", retr_libs("namedTerms", "buildQuery")).replace("__LIBS__", detail_libs_after_retr()),
            2440,
            1280,
        )
    )
    add(if_bool("IF — Detail Has Items", "={{ !!$json.item_id }}", 2680, 1280))
    add(if_bool("IF — Detail Use Embed", "={{ $json.use_embed === true }}", 2920, 1220))
    add(
        harden(
            http(
                "HTTP — Ollama Detail Embedding",
                method="POST",
                url="={{ $json.ollama_url }}",
                x=3160,
                y=1160,
                body="={{ $json.body }}",
                timeout_ms=60000,
            ),
            always=False,
        )
    )
    add(loop_one("Run — Loop Detail Embeddings", 3040, 1100))
    add(code("Run — Detail Attach Embedding", DETAIL_ATTACH_EMBEDDING_JS, 3400, 1220))
    add(
        harden(
            pg(
                "DB — Detail Match Chunks",
                MATCH_CHUNKS_SQL,
                3640,
                1220,
                f"={{{{ [ {cid}, $json.query_embedding_json || '', $json.search_text || $json.question_text, $('Run — Init').first().json.constants.detail_match_pool ] }}}}",
            )
        )
    )
    add(
        code(
            "Run — Detail Build",
            DETAIL_BUILD_JS.replace("__RETR__", retr_libs("rankChunks")).replace("__LIBS__", detail_libs_after_retr()),
            3880,
            1220,
        )
    )
    add(code("Run — Detail Only Calls", DETAIL_ONLY_CALLS_JS, 4120, 1220))
    add(if_bool("IF — Detail Call LLM", "={{ !!$json.request_body }}", 4360, 1220))
    add(deepseek("HTTP — DeepSeek Detail", 4600, 1160, timeout_ms=180000))
    add(
        code(
            "Run — Detail Parse",
            DETAIL_PARSE_JS.replace("__PARSE_FN__", PARSE_DEEPSEEK_JS).replace("__LIBS__", detail_libs),
            4840,
            1220,
        )
    )
    add(harden(pg("DB — Detail Save", DETAIL_SAVE_SQL, 5080, 1220, DETAIL_SAVE_PARAMS)))
    add(code("Run — Detail Finish", DETAIL_FINISH_JS.replace("__LIBS__", detail_libs), 5320, 1280))
    link(conn, "Run — Switch Step", "DB — Detail Load Items", 4)
    link(conn, "DB — Detail Load Items", "Run — Detail Plan")
    link(conn, "Run — Detail Plan", "IF — Detail Has Items")
    link(conn, "IF — Detail Has Items", "IF — Detail Use Embed", 0)
    link(conn, "IF — Detail Has Items", "Run — Detail Finish", 1)
    link(conn, "IF — Detail Use Embed", "Run — Loop Detail Embeddings", 0)
    link(conn, "IF — Detail Use Embed", "Run — Detail Attach Embedding", 1)
    link(conn, "Run — Loop Detail Embeddings", "Run — Detail Attach Embedding", 0)
    link(conn, "Run — Loop Detail Embeddings", "HTTP — Ollama Detail Embedding", 1)
    link(conn, "HTTP — Ollama Detail Embedding", "Run — Loop Detail Embeddings")
    link(conn, "Run — Detail Attach Embedding", "DB — Detail Match Chunks")
    link(conn, "DB — Detail Match Chunks", "Run — Detail Build")
    link(conn, "Run — Detail Build", "Run — Detail Only Calls")
    link(conn, "Run — Detail Only Calls", "IF — Detail Call LLM")
    link(conn, "IF — Detail Call LLM", "HTTP — DeepSeek Detail", 0)
    link(conn, "IF — Detail Call LLM", "Run — Detail Parse", 1)  # all skipped / no_llm
    link(conn, "HTTP — DeepSeek Detail", "Run — Detail Parse")
    link(conn, "Run — Detail Parse", "DB — Detail Save")
    link(conn, "DB — Detail Save", "Run — Detail Finish")

    # unknown step -> permanent fail
    add(code("Run — Unknown Step", UNKNOWN_STEP_JS, 2200, 1560))
    link(conn, "Run — Switch Step", "Run — Unknown Step", 5)

    # ---- shared job end
    add(if_bool("IF — Job OK", "={{ $json.ok === true }}", 5320, 360))
    add(if_bool("IF — Detail Requeue", "={{ $json.check_remaining === true }}", 5440, 260))
    add(harden(pg("DB — Job Done", JOB_DONE_SQL, 5680, 200, JOB_DONE_PARAMS)))
    add(
        harden(
            pg(
                "DB — Detail Job Done",
                DETAIL_REQUEUE_SQL,
                5680,
                320,
                "={{ [ $json.exam_set_id, JSON.stringify($json.payload || {}), !!$json.check_remaining, $json.job_id ] }}",
            )
        )
    )
    add(harden(pg("DB — Job Fail", JOB_FAIL_SQL, 5680, 460, JOB_FAIL_PARAMS)))
    for terminal in (
        "Run — Parse Finish",
        "Run — Embed Finish",
        "Run — Gen Finish",
        "Run — Review Finish",
        "Run — Detail Finish",
        "Run — Unknown Step",
    ):
        link(conn, terminal, "IF — Job OK")
    link(conn, "IF — Job OK", "IF — Detail Requeue", 0)
    link(conn, "IF — Job OK", "DB — Job Fail", 1)
    link(conn, "IF — Detail Requeue", "DB — Detail Job Done", 0)
    link(conn, "IF — Detail Requeue", "DB — Job Done", 1)

    # ---- finalize / fail sets / outbox (also when no job was claimed)
    add(harden(pg("DB — Expire Stale Jobs", EXPIRE_JOBS_SQL, 5920, 360)))
    add(harden(pg("DB — Enqueue Reviews", ENQUEUE_REVIEW_SQL, 6160, 260)))
    add(harden(pg("DB — Finalize Sets", FINALIZE_SQL, 6160, 360)))
    add(
        if_bool(
            "IF — Detail Pregen",
            "={{ $('Run — Init').first().json.constants.detail_pregen_enabled === true }}",
            6280,
            260,
        )
    )
    add(harden(pg("DB — Enqueue Details", ENQUEUE_DETAIL_SQL, 6400, 200, ENQUEUE_DETAIL_PARAMS)))
    add(harden(pg("DB — Fail Sets", FAIL_SETS_SQL, 6400, 360)))
    link(conn, "DB — Job Done", "DB — Expire Stale Jobs")
    link(conn, "DB — Detail Job Done", "DB — Expire Stale Jobs")
    link(conn, "DB — Job Fail", "DB — Expire Stale Jobs")
    link(conn, "DB — Expire Stale Jobs", "DB — Enqueue Reviews")
    link(conn, "DB — Enqueue Reviews", "DB — Finalize Sets")
    link(conn, "DB — Finalize Sets", "IF — Detail Pregen")
    link(conn, "IF — Detail Pregen", "DB — Enqueue Details", 0)  # true: auto pregen on
    link(conn, "IF — Detail Pregen", "DB — Fail Sets", 1)  # false: skip (default)
    link(conn, "DB — Enqueue Details", "DB — Fail Sets")

    add(harden(pg("Load — Exam Outbox Queued", OUTBOX_SQL, 6520, 360), always=False))
    add(code("Run — Render Notification", RENDER_JS.replace("__LIBS__", libs), 6760, 360))
    add(if_bool("IF — Is Skip", "={{ $json.skip === true }}", 7000, 360))
    add(if_bool("IF — Render OK", "={{ !$json.render_error }}", 7240, 440))
    add(tg_send_plain("Out — Telegram Send", 7480, 360))
    add(if_bool("IF — Sent OK", "={{ !$json.error }}", 7720, 360))
    add(
        harden(
            pg(
                "DB — Mark Sent",
                MARK_SENT_SQL,
                7960,
                280,
                "={{ [ $('Run — Render Notification').item.json.outbox_id ] }}",
            ),
            always=False,
        )
    )
    add(
        harden(
            pg("DB — Mark Skipped", MARK_SENT_SQL, 7240, 200, "={{ [ $json.outbox_id ] }}"),
            always=False,
        )
    )
    add(
        harden(
            pg(
                "DB — Mark Failed",
                MARK_FAILED_SQL,
                7960,
                480,
                "={{ [ $('Run — Render Notification').item.json.outbox_id, String($json.render_error || ($json.error && $json.error.message) || $json.error || 'send_failed') ] }}",
            ),
            always=False,
        )
    )
    link(conn, "DB — Fail Sets", "Load — Exam Outbox Queued")
    link(conn, "Load — Exam Outbox Queued", "Run — Render Notification")
    link(conn, "Run — Render Notification", "IF — Is Skip")
    link(conn, "IF — Is Skip", "DB — Mark Skipped", 0)
    link(conn, "IF — Is Skip", "IF — Render OK", 1)
    link(conn, "IF — Render OK", "Out — Telegram Send", 0)
    link(conn, "IF — Render OK", "DB — Mark Failed", 1)
    link(conn, "Out — Telegram Send", "IF — Sent OK")
    link(conn, "IF — Sent OK", "DB — Mark Sent", 0)
    link(conn, "IF — Sent OK", "DB — Mark Failed", 1)

    # Expire Stale Jobs is reachable from three places: Job Done, Job Fail, "no job claimed"
    _ = n_sched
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
