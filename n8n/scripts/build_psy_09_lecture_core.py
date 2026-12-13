#!/usr/bin/env python3
"""Build psy_09_lecture_core: channel-agnostic core of the lecture intake dialog (step 2).

Trigger: Execute Workflow only (called by the channel adapter, e.g. psy_08). Not activated.
Input  (item.json): an IncomingEvent, or { incoming_event: {...} } (optionally with the adapter
        extras `inbox_path` / `file_text`, see "Run — Init Constants").
Output (single item): { outgoing: OutgoingMessage[] }.

Dialog logic lives in n8n/lib (source_links.js + channel_core.js + lecture_intake.js) and is
embedded at build time into the Code nodes that call it. No LLM, no secrets in git.
Credentials (names only): psy Supabase (psy_n8n), psy Whisper token.

Usage:
  python3 n8n/scripts/build_psy_09_lecture_core.py --local    # write JSON/.id only, no API
  python3 n8n/scripts/build_psy_09_lecture_core.py --deploy   # create/update inactive workflow (needs owner approval)
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from _env import WORKFLOWS, api_request
from build_psy_01_03 import (
    GDRIVE,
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

REPO = Path(__file__).resolve().parents[2]
LIB = REPO / "n8n" / "lib"

WF_NAME = "psy_09_lecture_core"
WF_VER = "psy_09_lecture_core_v1"
SLUG = "psy_09_lecture_core"

LIB_FILES = ("source_links.js", "channel_core.js", "folder_upload.js", "lecture_intake.js")


def load_libs_js() -> str:
    """source_links + channel_core + lecture_intake as one script scope (no require/exports)."""
    parts = []
    for name in LIB_FILES:
        src = (LIB / name).read_text(encoding="utf-8")
        src = src.replace("'use strict';", "")
        # Single- or multi-line destructuring require (lecture_intake imports).
        src = re.sub(
            r"^const\s*\{[\s\S]*?\}\s*=\s*require\([^)]*\);[ \t]*\n?",
            "",
            src,
            flags=re.M,
        )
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


EFFECT_CASES = [
    "probe_source",
    "upload_inbox",
    "extract_text",
    "create_request",
    "confirm_request",
    "cancel_request",
    "show_status",
    "ensure_course",
    "list_yandex_folder",
    "list_drive_folder",
    "enqueue_folder",
    "extract_folder_docs",
]


def switch_effect(name: str, x: int, y: int) -> dict:
    values = []
    for case in EFFECT_CASES:
        values.append(
            {
                "conditions": {
                    "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                    "conditions": [
                        {
                            "id": nid(),
                            "leftValue": "={{ $json.effects[0].type }}",
                            "rightValue": case,
                            "operator": {"type": "string", "operation": "equals"},
                        }
                    ],
                    "combinator": "and",
                },
                "renameOutput": True,
                "outputKey": case,
            }
        )
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.switch",
        "typeVersion": 3.2,
        "position": [x, y],
        "parameters": {"rules": {"values": values}, "options": {"fallbackOutput": "extra"}},
    }


def harden(node: dict, *, always: bool = True) -> dict:
    """Errors must not kill the dialog: continue with the error item; empty result still emits one item."""
    node["onError"] = "continueRegularOutput"
    if always:
        node["alwaysOutputData"] = True
    return node


# --------------------------------------------------------------------------- JS

INIT_JS = r"""
// Input: IncomingEvent, or { incoming_event: {...} } (+ optional adapter extras).
const item = items[0] || { json: {} };
const src = item.json || {};
const raw = src.incoming_event && typeof src.incoming_event === 'object' ? src.incoming_event : src;
const constants = {
  workflow_version: '__WF_VER__',
  whisper_base: '__WHISPER_BASE__',
  monthly_budget_usd: 5,
  stop_ratio: 0.8,
  daily_cap: 10,
};
// Adapter extras are not part of IncomingEvent (normalizeIncoming drops unknown fields):
//   inbox_path - chat file already uploaded by the adapter (psy_08) to inbox/...
//   file_text  - text of a .txt/.md file already read by the adapter
const adapter = {
  inbox_path: raw.inbox_path || (raw.file && raw.file.inbox_path) || src.inbox_path || null,
  file_text:
    typeof raw.file_text === 'string' ? raw.file_text : typeof src.file_text === 'string' ? src.file_text : null,
};
return [{ json: { constants, incoming_event: raw, adapter } }];
""".strip()

RESOLVE_IDENTITY_SQL = "SELECT * FROM psy.resolve_identity($1::text, $2::text, $3::text, $4::text)"
RESOLVE_IDENTITY_PARAMS = """={{ [
  String($json.incoming_event.channel || ''),
  String($json.incoming_event.external_user_id == null ? '' : $json.incoming_event.external_user_id),
  $json.incoming_event.external_chat_id == null ? null : String($json.incoming_event.external_chat_id),
  $json.incoming_event.display_name ? String($json.incoming_event.display_name).slice(0, 200) : null
] }}"""

LOAD_CONTEXT_SQL = """SELECT
  (
    SELECT to_jsonb(s)
    FROM (
      SELECT i.step, i.data, i.last_event_id, i.expires_at
      FROM psy.intake_sessions i
      WHERE i.user_id = $1::uuid
    ) s
  ) AS session,
  COALESCE(
    (
      SELECT jsonb_agg(jsonb_build_object(
        'id', c.id,
        'title', c.title,
        'quota_remaining', psy.workspace_quota_remaining(c.workspace_id)
      ) ORDER BY c.title, c.id)
      FROM psy.courses c
      WHERE c.workspace_id = $2::uuid
         OR EXISTS (  -- editor role (migration 0018): courses where the user may add lectures
           SELECT 1 FROM psy.course_members m
           WHERE m.course_id = c.id AND m.user_id = $1::uuid AND m.role IN ('editor', 'owner')
         )
    ),
    '[]'::jsonb
  ) AS courses,
  -- personal workspace quota. «Новый курс» is charged here. An editor course uses that course's
  -- quota_remaining above. Do not collapse the dialog to NULL just because some other course is unlimited.
  psy.workspace_quota_remaining($2::uuid) AS quota_remaining,
  psy.workspace_quota_remaining($2::uuid) AS personal_quota_remaining,
  COALESCE((SELECT u.folder_upload FROM psy.users u WHERE u.id = $1::uuid), false) AS folder_upload,
  COALESCE(
    (
      SELECT jsonb_agg(jsonb_build_object(
        'course_id', l.course_id,
        'title', left(COALESCE(l.title, ''), 80),
        'lecture_date', l.source_meta ->> 'lecture_date',
        'drive_folder', l.source_meta #>> '{drive,folder_path,0}',
        'origin_url', l.source_meta #>> '{ref,origin,folder_url}',
        'origin_path', l.source_meta #>> '{ref,origin,folder_path}',
        'external_file_id', l.external_file_id,
        'file_names', COALESCE((
          SELECT jsonb_agg(f ->> 'name')
          FROM jsonb_array_elements(COALESCE(l.source_meta -> 'files', '[]'::jsonb)) AS f
          WHERE jsonb_typeof(f) = 'object' AND COALESCE(f ->> 'name', '') <> ''
        ), '[]'::jsonb)
      ))
      FROM psy.lectures l
      JOIN psy.courses c ON c.id = l.course_id
      WHERE c.workspace_id = $2::uuid
         OR EXISTS (
           SELECT 1 FROM psy.course_members m
           WHERE m.course_id = c.id AND m.user_id = $1::uuid AND m.role IN ('editor', 'owner')
         )
    ),
    '[]'::jsonb
  ) AS known_lectures,
  (
    SELECT jsonb_build_object(
      'request_id', lr.id,
      'status', lr.status,
      'queue_position', psy.queue_position(lr.id)
    )
    FROM psy.lecture_requests lr
    WHERE lr.user_id = $1::uuid AND lr.status IN ('queued', 'processing')
    ORDER BY lr.created_at DESC
    LIMIT 1
  ) AS active_request,
  now() AS now"""
LOAD_CONTEXT_PARAMS = "={{ [ $json.user_id || null, $json.workspace_id || null ] }}"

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

const base = {
  constants,
  adapter: initOut.adapter || {},
  user_id: ident.user_id || null,
  workspace_id: ident.workspace_id || null,
  keep_session: false,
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
const courseRows = parseJ(c.courses) || [];
const courses = courseRows.map((row) => {
  const o = { id: row && row.id, title: row && row.title };
  if (row && Object.prototype.hasOwnProperty.call(row, 'quota_remaining')) {
    o.quota_remaining = row.quota_remaining == null ? null : Number(row.quota_remaining);
  }
  return o;
});
const ctx = {
  now: c.now ? String(c.now) : new Date().toISOString(),
  courses,
  quota_remaining: c.quota_remaining == null ? null : Number(c.quota_remaining),
  personal_quota_remaining: Object.prototype.hasOwnProperty.call(c, 'personal_quota_remaining')
    ? (c.personal_quota_remaining == null ? null : Number(c.personal_quota_remaining))
    : undefined,
  folder_upload: c.folder_upload === true || c.folder_upload === 't' || c.folder_upload === 'true',
  known_lectures: parseJ(c.known_lectures) || [],
  active_request: parseJ(c.active_request) || null,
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

FINAL_STATE_JS = r"""
const st = items[0].json;
return [
  {
    json: {
      ...st,
      dropped_effects: (st.effects || []).length,
      session_json: st.session ? JSON.stringify(st.session) : '',
    },
  },
];
""".strip()

UPSERT_SESSION_SQL = """WITH p AS (
  SELECT $1::uuid AS uid, NULLIF($2::text, '')::jsonb AS s, $3::boolean AS keep
), del AS (
  DELETE FROM psy.intake_sessions t
  USING p
  WHERE t.user_id = p.uid AND p.s IS NULL AND NOT p.keep
  RETURNING t.user_id
), up AS (
  INSERT INTO psy.intake_sessions (user_id, step, data, last_event_id, expires_at)
  SELECT
    p.uid,
    p.s ->> 'step',
    COALESCE(p.s -> 'data', '{}'::jsonb),
    p.s ->> 'last_event_id',
    COALESCE((p.s ->> 'expires_at')::timestamptz, now() + interval '30 minutes')
  FROM p
  WHERE p.uid IS NOT NULL AND p.s IS NOT NULL AND NOT p.keep
  ON CONFLICT ON CONSTRAINT intake_sessions_user_id_key DO UPDATE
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
// Messages were validated by validateOutgoing inside the lib (step / onEffectResult / statusMessage).
return [{ json: { outgoing: Array.isArray(st.outgoing) ? st.outgoing : [] } }];
""".strip()

# ---- per-round mapping nodes. __SW__ = name of that round's Switch (single run per execution).
# After HTTP/Postgres the Switch $() lookup often returns undefined (multi-output + task-runner).
# Every After* node reloads state and forwards it with effect_result so Apply never depends on $().

LOAD_STATE_JS = r"""
function loadRoundState(swName) {
  const tryNode = (name) => {
    try {
      const ref = $(name);
      try {
        const it = ref.item;
        if (it && it.json && (Array.isArray(it.json.effects) || it.json.session !== undefined || it.json.ctx)) {
          return it.json;
        }
      } catch (_e) {}
      if (typeof ref.all === 'function') {
        const all = ref.all() || [];
        for (let i = 0; i < all.length; i += 1) {
          const it = all[i];
          if (it && it.json && (Array.isArray(it.json.effects) || it.json.session !== undefined || it.json.ctx)) {
            return it.json;
          }
        }
      }
      const first = ref.first();
      if (first && first.json) return first.json;
    } catch (_e) {}
    return null;
  };
  let st = tryNode(swName);
  if (st) return st;
  if (swName === 'Run — Switch Effect') return tryNode('Run — Reduce Step');
  if (swName === 'Run — Switch Effect 2') return tryNode('Run — Apply Effect Result');
  if (swName === 'Run — Switch Effect 3') return tryNode('Run — Apply Effect Result 2');
  return null;
}
function withEffect(st, effect_result) {
  return [{ json: { ...(st || {}), effect_result } }];
}
""".strip()

MAP_PROBE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const failed =
  j.error !== undefined || !('name' in j || 'size_bytes' in j || 'resolved_kind' in j || 'duration_sec' in j);
if (failed) {
  // whisper errors are { error: "<code>" }; n8n wraps HTTP errors, so search the whole error text.
  // Order matters: too_long_text before too_long; never fold new codes into unsupported_link.
  const hay = JSON.stringify(j.error !== undefined ? j.error : j).toLowerCase();
  const map = [
    ['not_public', 'not_public'],
    ['google_doc', 'google_doc'],
    ['unsupported_format', 'unsupported_format'],
    ['unsupported_type', 'unsupported_format'],
    ['unsupported_link', 'unsupported_link'],
    ['folder', 'folder'],
    ['pdf_scanned', 'pdf_scanned'],
    ['too_long_text', 'too_long_text'],
    ['too_large', 'too_large'],
    ['too_long', 'too_long'],
    ['timeout', 'download_failed'],
    ['download_failed', 'download_failed'],
  ];
  let error = 'download_failed';
  for (const [needle, code] of map) {
    if (hay.includes(needle)) {
      error = code;
      break;
    }
  }
  return withEffect(st, { type: 'probe_source', ok: false, error });
}
return withEffect(st, {
  type: 'probe_source',
  ok: true,
  name: j.name == null ? null : j.name,
  size_bytes: j.size_bytes == null ? null : j.size_bytes,
  mime: j.mime == null ? null : j.mime,
  duration_sec: j.duration_sec == null ? null : j.duration_sec,
  pages: j.pages == null ? null : j.pages,
  resolved_kind: j.resolved_kind || null,
});
""".strip()

AFTER_UPLOAD_JS = r"""
__LOAD__
// Telegram download + /inbox/upload is the adapter's job (psy_08). Here we only accept what it handed over:
//  - inbox path (effect.inbox_path | adapter inbox_path | event.file.ref that already looks like inbox/...)
//  - for .txt/.md (as_text): text content (effect.text | adapter file_text | event.text)
//  - pdf/docx: never UTF-8 decode; pass document flag through for extract_text
const st = loadRoundState('__SW__') || {};
const eff = (st.effects || [])[0] || {};
const file = eff.file || (st.event && st.event.file) || {};
const adapter = st.adapter || {};
const isInbox = (p) =>
  typeof p === 'string' && p.startsWith('inbox/') && p.length > 6 && p.length <= 300 && !p.includes('..');
const inbox = [eff.inbox_path, adapter.inbox_path, file.inbox_path, file.ref].find(isInbox) || null;
const fail = { type: 'upload_inbox', ok: false, error: 'telegram_file' };
let res = fail;
if (eff.as_text) {
  const text = [eff.text, adapter.file_text, st.event && st.event.text].find(
    (t) => typeof t === 'string' && t.length > 0,
  );
  if (text) res = { type: 'upload_inbox', ok: true, as_text: true, text, name: file.name || null, mime: file.mime || null };
} else if (inbox) {
  res = {
    type: 'upload_inbox',
    ok: true,
    inbox_path: inbox,
    name: file.name || null,
    size_bytes: file.size_bytes == null ? null : file.size_bytes,
    mime: file.mime || null,
  };
  if (eff.document) res.document = eff.document;
}
return withEffect(st, res);
""".strip()

MAP_EXTRACT_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const failed = j.error !== undefined || !(typeof j.text === 'string' && j.text.length > 0);
if (failed) {
  const hay = JSON.stringify(j.error !== undefined ? j.error : j).toLowerCase();
  const map = [
    ['pdf_scanned', 'pdf_scanned'],
    ['too_long_text', 'too_long_text'],
    ['text_too_short', 'text_too_short'],
    ['unsupported_format', 'unsupported_format'],
    ['unsupported_type', 'unsupported_format'],
    ['unsupported_link', 'unsupported_link'],
    ['folder', 'folder'],
    ['google_doc', 'google_doc'],
    ['not_public', 'not_public'],
    ['too_large', 'too_large'],
    ['timeout', 'download_failed'],
    ['download_failed', 'download_failed'],
  ];
  let error = 'download_failed';
  for (const [needle, code] of map) {
    if (hay.includes(needle)) {
      error = code;
      break;
    }
  }
  return withEffect(st, { type: 'extract_text', ok: false, error });
}
return withEffect(st, {
  type: 'extract_text',
  ok: true,
  text: j.text,
  chars: j.chars == null ? null : j.chars,
  pages: j.pages == null ? null : j.pages,
  name: j.name == null ? null : j.name,
  mime: j.mime == null ? null : j.mime,
  resolved_kind: j.resolved_kind || null,
});
""".strip()

MAP_CREATE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && !!j.request_id && j.error === undefined;
const map = { duplicate_source: 'duplicate', no_quota: 'no_quota', busy_user: 'busy_user', bad_course: 'bad_course' };
return withEffect(st, {
  type: 'create_request',
  ok,
  request_id: ok ? j.request_id : null,
  error: ok ? null : map[String(j.reason || '')] || 'internal',
});
""".strip()

MAP_CONFIRM_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && j.error === undefined;
return withEffect(st, {
  type: 'confirm_request',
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
  type: 'cancel_request',
  ok,
  reason: ok ? null : String(j.reason || 'internal'),
  notify: !!eff.notify,
});
""".strip()

MAP_STATUS_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const active = j.request_id && j.error === undefined
  ? { request_id: j.request_id, status: j.status, queue_position: Number(j.queue_position) || 0 }
  : null;
return withEffect(st, { type: 'show_status', ok: true, active });
""".strip()

MAP_ENSURE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && !!j.course_id && j.error === undefined;
return withEffect(st, {
  type: 'ensure_course',
  ok,
  course_id: ok ? j.course_id : null,
  // course title unique: a race that hits the unique index arrives as a Postgres error item
  error: ok ? null : (String(j.reason || '') === 'duplicate_course'
    || /courses_workspace_title_norm_uidx/.test(typeof j.error === 'string' ? j.error : JSON.stringify(j.error || ''))
    ? 'duplicate_course' : String(j.reason || 'bad_course')),
});
""".strip()

MAP_LIST_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const eff = (st.effects || [])[0] || {};
const kind = eff.type === 'list_drive_folder' ? 'list_drive_folder' : 'list_yandex_folder';
const listingOk = j && (j.type === 'dir' || Array.isArray(j.files) || (j._embedded && Array.isArray(j._embedded.items)));
if (j.error !== undefined || !listingOk) {
  const hay = JSON.stringify(j.error !== undefined ? j.error : j).toLowerCase();
  let error = 'download_failed';
  if (hay.includes('token rejected') || hay.includes('401')) error = 'internal';
  else if (
    hay.includes('not_public') || hay.includes('403') || hay.includes('404')
    || hay.includes('disknotfound') || hay.includes('access denied')
  ) error = 'not_public';
  return withEffect(st, { type: kind, ok: false, error });
}
return withEffect(st, { type: kind, ok: true, listing: j });
""".strip()

MAP_EXTRACT_DOCS_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const failed = j.error !== undefined || !Array.isArray(j.files);
if (failed) {
  const hay = JSON.stringify(j.error !== undefined ? j.error : j).toLowerCase();
  let error = 'download_failed';
  if (hay.includes('busy') || hay.includes('409')) error = 'internal';
  else if (hay.includes('not_public') || hay.includes('403')) error = 'not_public';
  return withEffect(st, { type: 'extract_folder_docs', ok: false, error });
}
const files = [];
for (const row of j.files) {
  if (!row || typeof row !== 'object') continue;
  files.push({
    key: row.key == null ? '' : String(row.key).slice(0, 300),
    ok: row.ok === true,
    text: typeof row.text === 'string' ? row.text : '',
    chars: Number(row.chars) || 0,
    truncated: row.truncated === true,
    error: row.ok === true ? null : String(row.error || 'download_failed'),
  });
}
return withEffect(st, { type: 'extract_folder_docs', ok: true, files });
""".strip()

MAP_ENQUEUE_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
const j = items[0].json || {};
const ok = (j.ok === true || j.ok === 'true') && j.error === undefined;
return withEffect(st, {
  type: 'enqueue_folder',
  ok,
  created: Number(j.created) || 0,
  reason: ok ? null : String(j.reason || 'internal'),
});
""".strip()

SKIP_JS = r"""
__LOAD__
const st = loadRoundState('__SW__') || {};
// Unknown effect type: drop it (no result), keep the dialog going.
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
  const { effect_result: _er, ...rest } = incoming;
  st = rest;
} else {
  st = loadRoundState('__SW__');
}
if (!st || (!st.ctx && st.session === undefined && !Array.isArray(st.effects))) {
  // State lost after HTTP/DB (Switch $() empty). Refuse clearly; keep stored dialog.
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
          text:
            'Не удалось продолжить после проверки источника (сбой шага в ядре). Квота не списана. Пришлите ссылку ещё раз или нажмите «Стоп» внизу.',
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
try {
  if (res.type === 'show_status') {
    // lecture_intake has no onEffectResult branch for show_status: render with its statusMessage.
    added = [validateOutgoing(statusMessage(st.ctx.to, res.active, st.ctx.quota_remaining))];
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
      outgoing: [...(st.outgoing || []), ...added],
      effects: [...rest, ...effects],
      round: (st.round || 0) + 1,
    },
  },
];
""".strip()


def _effect_js(template: str, sw_name: str) -> str:
    return template.replace("__LOAD__", LOAD_STATE_JS).replace("__SW__", sw_name)


def build_round(nodes: list, conn: dict, rnd: int, x0: int, y0: int, libs: str, switch_src: tuple[str, int] | None) -> tuple[str, str]:
    """One effect round. Returns (switch_name, apply_name)."""
    sfx = "" if rnd == 1 else f" {rnd}"
    sw_name = f"Run — Switch Effect{sfx}"
    # probe, upload, extract, create, confirm, cancel, status, ensure, list yandex, list drive, enqueue, skip
    rows = [y0 + i * 150 for i in range(13)]
    xh, xm, xa = x0 + 260, x0 + 520, x0 + 800

    sw = switch_effect(sw_name, x0, y0 + 360)
    nodes.append(sw)
    if switch_src:
        link(conn, switch_src[0], sw_name, switch_src[1])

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
    n_after_probe = code(f"Run — After Probe{sfx}", _effect_js(MAP_PROBE_JS, sw_name), xm, rows[0])
    n_after_upload = code(f"Run — After Upload{sfx}", _effect_js(AFTER_UPLOAD_JS, sw_name), xm, rows[1])

    # extract-text: path (inbox) OR kind+url — built from effect fields
    extract_body = (
        "={{ (() => { const e = $json.effects[0] || {}; "
        "if (e.path) return JSON.stringify({ path: e.path }); "
        "return JSON.stringify({ kind: e.kind || e.source_kind, url: e.url }); })() }}"
    )
    n_extract = harden(
        http(
            f"HTTP — Extract Text{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/source/extract-text",
            x=xh,
            y=rows[2],
            body=extract_body,
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=180000,
        )
    )
    n_after_extract = code(f"Run — After Extract{sfx}", _effect_js(MAP_EXTRACT_JS, sw_name), xm, rows[2])

    n_create = harden(
        pg(
            f"DB — Create Request{sfx}",
            "SELECT * FROM psy.create_lecture_request($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::jsonb)",
            xh,
            rows[3],
            """={{ [
  $json.user_id,
  $json.ctx.to.channel,
  $json.effects[0].course_id || null,
  $json.effects[0].new_course_title || null,
  $json.effects[0].source_kind,
  JSON.stringify($json.effects[0].source || {})
] }}""",
        )
    )
    n_after_create = code(f"Run — After Create{sfx}", _effect_js(MAP_CREATE_JS, sw_name), xm, rows[3])

    n_confirm = harden(
        pg(
            f"DB — Confirm Request{sfx}",
            "SELECT * FROM psy.confirm_lecture_request($1::uuid, $2::uuid, $3::numeric, $4::numeric, $5::int)",
            xh,
            rows[4],
            """={{ [
  $json.effects[0].request_id,
  $json.user_id,
  $json.constants.monthly_budget_usd,
  $json.constants.stop_ratio,
  $json.constants.daily_cap
] }}""",
        )
    )
    n_after_confirm = code(f"Run — After Confirm{sfx}", _effect_js(MAP_CONFIRM_JS, sw_name), xm, rows[4])

    n_cancel = harden(
        pg(
            f"DB — Cancel Request{sfx}",
            "SELECT * FROM psy.cancel_lecture_request($1::uuid, $2::uuid)",
            xh,
            rows[5],
            "={{ [ $json.effects[0].request_id, $json.user_id ] }}",
        )
    )
    n_after_cancel = code(f"Run — After Cancel{sfx}", _effect_js(MAP_CANCEL_JS, sw_name), xm, rows[5])

    n_status = harden(
        pg(
            f"Load — Status{sfx}",
            """SELECT lr.id AS request_id, lr.status, psy.queue_position(lr.id) AS queue_position
FROM psy.lecture_requests lr
WHERE lr.user_id = $1::uuid AND lr.status IN ('queued', 'processing')
ORDER BY lr.created_at DESC
LIMIT 1""",
            xh,
            rows[6],
            "={{ [ $json.user_id ] }}",
        )
    )
    n_after_status = code(f"Run — After Status{sfx}", _effect_js(MAP_STATUS_JS, sw_name), xm, rows[6])

    n_ensure = harden(
        pg(
            f"DB — Ensure Course{sfx}",
            """WITH ws AS (
  SELECT id AS workspace_id FROM psy.workspaces WHERE owner_user_id = $1::uuid LIMIT 1
),
cleaned AS (
  SELECT NULLIF(left(btrim(COALESCE($2::text, '')), 200), '') AS title
),
dup AS (
  -- course title unique: same workspace, same title ignoring case and repeated spaces
  SELECT c.id
  FROM psy.courses c, ws, cleaned
  WHERE c.workspace_id = ws.workspace_id
    AND lower(regexp_replace(btrim(c.title), '\\s+', ' ', 'g'))
        = lower(regexp_replace(btrim(cleaned.title), '\\s+', ' ', 'g'))
  LIMIT 1
),
ins AS (
  INSERT INTO psy.courses (user_id, workspace_id, title)
  SELECT $1::uuid, ws.workspace_id, cleaned.title
  FROM ws
  CROSS JOIN cleaned
  WHERE cleaned.title IS NOT NULL AND char_length(cleaned.title) >= 2
    AND NOT EXISTS (SELECT 1 FROM dup)
  RETURNING id
)
SELECT
  EXISTS (SELECT 1 FROM ins) AS ok,
  CASE WHEN EXISTS (SELECT 1 FROM ins) THEN NULL
       WHEN EXISTS (SELECT 1 FROM dup) THEN 'duplicate_course'
       ELSE 'bad_course' END AS reason,
  (SELECT id FROM ins LIMIT 1) AS course_id""",
            xh,
            rows[7],
            "={{ [ $json.user_id, $json.effects[0].title || $json.effects[0].new_course_title || null ] }}",
        )
    )
    n_after_ensure = code(f"Run — After Ensure Course{sfx}", _effect_js(MAP_ENSURE_JS, sw_name), xm, rows[7])

    n_list_yandex = harden(
        http(
            f"HTTP — List Yandex Folder{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/source/list-folder",
            x=xh,
            y=rows[8],
            body="={{ JSON.stringify({ url: $json.effects[0].url }) }}",
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=60000,
        )
    )
    n_after_yandex = code(f"Run — After Yandex Folder{sfx}", _effect_js(MAP_LIST_JS, sw_name), xm, rows[8])
    n_list_drive = harden(
        http(
            f"HTTP — List Drive Folder{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/drive/list-folder",
            x=xh,
            y=rows[9],
            body="={{ JSON.stringify({ folder_id: $json.effects[0].folder_id, depth: 1 }) }}",
            auth="predefinedCredentialType",
            node_cred_type="googleDriveOAuth2Api",
            creds=GDRIVE,
            timeout_ms=120000,
        )
    )
    n_after_drive = code(f"Run — After Drive Folder{sfx}", _effect_js(MAP_LIST_JS, sw_name), xm, rows[9])
    n_enqueue = harden(
        pg(
            f"DB — Enqueue Folder{sfx}",
            "SELECT * FROM psy.enqueue_folder_lectures($1::uuid, $2::text, $3::uuid, $4::jsonb, $5::numeric, $6::numeric, $7::int)",
            xh,
            rows[10],
            """={{ [
  $json.user_id,
  $json.ctx.to.channel,
  $json.effects[0].course_id || null,
  JSON.stringify($json.effects[0].plan || {}),
  $json.constants.monthly_budget_usd,
  $json.constants.stop_ratio,
  $json.constants.daily_cap
] }}""",
        )
    )
    n_after_enqueue = code(f"Run — After Enqueue Folder{sfx}", _effect_js(MAP_ENQUEUE_JS, sw_name), xm, rows[10])

    n_extract_docs = harden(
        http(
            f"HTTP — Extract Folder Docs{sfx}",
            method="POST",
            url="={{ ($json.constants && $json.constants.whisper_base) || '" + WHISPER_BASE + "' }}/source/extract-docs",
            x=xh,
            y=rows[11],
            body="={{ JSON.stringify({ files: ($json.effects[0].files || []).slice(0, 60) }) }}",
            auth="genericCredentialType",
            generic_auth="httpBearerAuth",
            creds=WHISPER,
            timeout_ms=900000,
        )
    )
    n_after_extract_docs = code(
        f"Run — After Extract Folder Docs{sfx}", _effect_js(MAP_EXTRACT_DOCS_JS, sw_name), xm, rows[11]
    )

    n_skip = code(f"Run — Skip Effect{sfx}", _effect_js(SKIP_JS, sw_name), xm, rows[12])
    n_apply = code(
        f"Run — Apply Effect Result{sfx}",
        APPLY_JS.replace("__LIBS__", libs).replace("__LOAD__", LOAD_STATE_JS).replace("__SW__", sw_name),
        xa,
        y0 + 360,
    )

    nodes.extend(
        [
            n_probe,
            n_after_probe,
            n_after_upload,
            n_extract,
            n_after_extract,
            n_create,
            n_after_create,
            n_confirm,
            n_after_confirm,
            n_cancel,
            n_after_cancel,
            n_status,
            n_after_status,
            n_ensure,
            n_after_ensure,
            n_list_yandex,
            n_after_yandex,
            n_list_drive,
            n_after_drive,
            n_enqueue,
            n_after_enqueue,
            n_extract_docs,
            n_after_extract_docs,
            n_skip,
            n_apply,
        ]
    )

    # Switch outputs follow EFFECT_CASES order; fallback → skip
    link(conn, sw_name, n_probe["name"], 0)
    link(conn, sw_name, n_after_upload["name"], 1)
    link(conn, sw_name, n_extract["name"], 2)
    link(conn, sw_name, n_create["name"], 3)
    link(conn, sw_name, n_confirm["name"], 4)
    link(conn, sw_name, n_cancel["name"], 5)
    link(conn, sw_name, n_status["name"], 6)
    link(conn, sw_name, n_ensure["name"], 7)
    link(conn, sw_name, n_list_yandex["name"], 8)
    link(conn, sw_name, n_list_drive["name"], 9)
    link(conn, sw_name, n_enqueue["name"], 10)
    link(conn, sw_name, n_extract_docs["name"], 11)
    link(conn, sw_name, n_skip["name"], 12)  # fallback
    link(conn, n_probe["name"], n_after_probe["name"])
    link(conn, n_extract["name"], n_after_extract["name"])
    link(conn, n_create["name"], n_after_create["name"])
    link(conn, n_confirm["name"], n_after_confirm["name"])
    link(conn, n_cancel["name"], n_after_cancel["name"])
    link(conn, n_status["name"], n_after_status["name"])
    link(conn, n_ensure["name"], n_after_ensure["name"])
    link(conn, n_list_yandex["name"], n_after_yandex["name"])
    link(conn, n_list_drive["name"], n_after_drive["name"])
    link(conn, n_enqueue["name"], n_after_enqueue["name"])
    link(conn, n_extract_docs["name"], n_after_extract_docs["name"])
    for n in (
        n_after_probe,
        n_after_upload,
        n_after_extract,
        n_after_create,
        n_after_confirm,
        n_after_cancel,
        n_after_status,
        n_after_ensure,
        n_after_yandex,
        n_after_drive,
        n_after_enqueue,
        n_after_extract_docs,
        n_skip,
    ):
        link(conn, n["name"], n_apply["name"])
    return sw_name, n_apply["name"]


def build() -> tuple[str, list, dict]:
    libs = load_libs_js()
    nodes: list = []
    conn: dict = {}

    nodes.append(
        sticky(
            "NOTE — In",
            "## In / Identity / Context\nExecute Workflow only (psy_08 adapter). Input: IncomingEvent or `{incoming_event}`.\n"
            "`psy.resolve_identity` → session + courses + quota + active request in one SELECT. **Not active.**",
            -40,
            -260,
            1000,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Reduce",
            "## Reduce\n`step(session, event, ctx)` from lecture_intake.js (+ source_links, channel_core), embedded at build time. "
            "Pure: returns `{session, outgoing, effects}`. No URLs in user-facing text.",
            1040,
            -260,
            460,
            200,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Effects",
            "## Effects (3 rounds, linear)\nSwitch on `effects[0].type`: probe → `/source/probe`; upload → adapter hand-over; "
            "extract_text → `/source/extract-text` (PDF/DOCX/txt-by-link); create/confirm/cancel → `psy.*` SQL; status → Load. "
            "Chain: probe|upload → extract_text → create_request. Round 3 covers the last hop. Leftover after round 3 is dropped.\n"
            "HTTP/SQL: `onError: continueRegularOutput` → human text. New error codes stay distinct (no collapse to unsupported_link).",
            1520,
            -260,
            2400,
            220,
            color=4,
        )
    )
    nodes.append(
        sticky(
            "NOTE — Out",
            "## Session / Out\nUpsert or DELETE `psy.intake_sessions`; output `{outgoing: [...]}` (one item).",
            4700,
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
    n_init = code(
        "Run — Init Constants",
        INIT_JS.replace("__WF_VER__", WF_VER).replace("__WHISPER_BASE__", WHISPER_BASE),
        240,
        200,
    )
    n_ident = harden(
        pg("DB — Resolve Identity", RESOLVE_IDENTITY_SQL, 480, 200, RESOLVE_IDENTITY_PARAMS)
    )
    n_ctx = harden(pg("Load — Context", LOAD_CONTEXT_SQL, 720, 200, LOAD_CONTEXT_PARAMS))
    n_reduce = code("Run — Reduce Step", REDUCE_JS.replace("__LIBS__", libs), 960, 200)
    n_has = if_bool("IF — Has Effects", "={{ ($json.effects || []).length > 0 }}", 1200, 200)

    nodes.extend([n_in, n_init, n_ident, n_ctx, n_reduce, n_has])
    link(conn, "In — Execute", "Run — Init Constants")
    link(conn, "Run — Init Constants", "DB — Resolve Identity")
    link(conn, "DB — Resolve Identity", "Load — Context")
    link(conn, "Load — Context", "Run — Reduce Step")
    link(conn, "Run — Reduce Step", "IF — Has Effects")

    sw1, apply1 = build_round(nodes, conn, 1, 1500, -60, libs, ("IF — Has Effects", 0))
    n_more = if_bool("IF — More Effects", "={{ ($json.effects || []).length > 0 }}", 2500, 300)
    nodes.append(n_more)
    link(conn, apply1, "IF — More Effects")
    sw2, apply2 = build_round(nodes, conn, 2, 2780, -60, libs, ("IF — More Effects", 0))
    n_more2 = if_bool("IF — More Effects 2", "={{ ($json.effects || []).length > 0 }}", 3780, 300)
    nodes.append(n_more2)
    link(conn, apply2, "IF — More Effects 2")
    sw3, apply3 = build_round(nodes, conn, 3, 4060, -60, libs, ("IF — More Effects 2", 0))

    n_final = code("Run — Final State", FINAL_STATE_JS, 5060, 300)
    n_upsert = harden(
        pg("DB — Upsert Session", UPSERT_SESSION_SQL, 5300, 300, UPSERT_SESSION_PARAMS)
    )
    n_collect = code("Run — Collect Outgoing", COLLECT_JS, 5540, 300)
    nodes.extend([n_final, n_upsert, n_collect])

    link(conn, "IF — Has Effects", "Run — Final State", 1)
    link(conn, "IF — More Effects", "Run — Final State", 1)
    link(conn, "IF — More Effects 2", "Run — Final State", 1)
    link(conn, apply3, "Run — Final State")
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
