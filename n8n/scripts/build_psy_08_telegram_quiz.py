#!/usr/bin/env python3
"""Build and deploy inactive psy_08_telegram_quiz.

Quiz logic lives in n8n/lib/quiz_session.js (embedded into Code nodes).
Credentials: TelegramStudy, psy Supabase (psy_n8n). No LLM. No secrets in git.
Activate only after webhook check for @natasha_study_bot.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from _env import WORKFLOWS, api_request
from _exam_common import (
    LLM_USAGE_INSERT_SQL,
    deepseek,
    embed_libs,
    harden,
)
from build_psy_01_03 import (
    PG,
    WHISPER,
    WHISPER_BASE,
    code,
    ensure_workflow,
    iff,
    link,
    nid,
    pg,
    save_local,
    sticky,
)

REPO = Path(__file__).resolve().parents[2]
LIB = REPO / "n8n" / "lib"

TG = {"telegramApi": {"id": "xxaZ5HTQ7zihMvte", "name": "TelegramStudy"}}
WF_NAME = "psy_08_telegram_quiz"
WF_VER = "psy_08_telegram_quiz_v5"
SLUG = "psy_08_telegram_quiz"
BOT_USERNAME = "natasha_study_bot"
# psy_09_lecture_core id: `local` until the first import writes the real n8n id into the .id file.
PSY_09_SLUG = "psy_09_lecture_core"
# psy_11_exam_core id (exam mode, step 3): `local` until the first import writes the real id into the .id file.
PSY_11_SLUG = "psy_11_exam_core"
# Training reducer (exam_session.js) wired into this adapter (scratch in exam_intake_sessions.data.train).
EXAM_TRAINING_WIRED = True
# «Подробнее» (migration 0013 + psy_12 detail step). When false, the button is stripped and taps are ignored.
EXAM_DETAIL_WIRED = True
# Sync with LIMITS.chat_files_enabled / chat_file_max_bytes (source_links.js).
# Chat files go Telegram -> Cloudflare Worker -> whisper /inbox/upload (upload v1, option C):
# n8n only sends the file_id to the Worker "push-file" path; it never downloads the bytes itself.
CHAT_FILES_ENABLED = True
TG_FILE_MAX_BYTES = 20 * 1024 * 1024
# Bearer credential holding the shared push secret (created in n8n; the value is never in git).
FILE_PUSH = {"httpBearerAuth": {"id": "2ArBaw9L70DvmPuJ", "name": "psy File Push Secret"}}
# The real push URL (it contains the Worker path secret) is NOT in git: the committed JSON keeps this
# placeholder and the private import step replaces it in the live workflow only.
PUSH_URL_PLACEHOLDER = "https://push-url.invalid/__PUSH_FILE_URL__"


def load_quiz_js() -> str:
    src = (LIB / "quiz_session.js").read_text(encoding="utf-8")
    src = src.replace("'use strict';", "")
    src = re.sub(r"module\.exports\s*=\s*\{[\s\S]*?\};?", "", src)
    return src.strip()


def load_fsrs_js() -> str:
    """Embed fsrs/fsrs.js into a Code node (UMD IIFE → global `fsrs`; drop CommonJS export)."""
    src = (REPO / "fsrs" / "fsrs.js").read_text(encoding="utf-8")
    src = re.sub(r"if\s*\(\s*typeof\s+module\s*===?\s*['\"]object['\"][\s\S]*$", "", src).strip()
    return src


def load_exam_train_embed() -> str:
    """exam_session + exam_training + deps + fsrs for the training Code node."""
    body = embed_libs(
        ("source_links.js", "channel_core.js", "exam_detail.js", "exam_session.js", "exam_training.js"),
        expose={
            "exam_training": (
                "runTurn",
                "applyCheckLlm",
                "renderOutgoing",
                "isTrainScratch",
                "scratchFromState",
                "mapItem",
                "T_MONTHLY",
                "applyFlagResult",
                "filterDetailButtons",
                "applyDetailResult",
                "parseCheckVerdict",
                "estimateCheckUsage",
            ),
            "exam_session": ("parseSessionButton", "BTN"),
            "channel_core": ("splitText",),
            "source_links": ("LIMITS",),
        },
    )
    return f"{body}\n\n{load_fsrs_js()}\n"


def tg_trigger(x: int, y: int) -> dict:
    # Trigger path id is instance-local; omit from git export.
    return {
        "id": nid(),
        "name": "In — Telegram",
        "type": "n8n-nodes-base.telegramTrigger",
        "typeVersion": 1.2,
        "position": [x, y],
        "credentials": TG,
        "parameters": {
            "updates": ["message", "callback_query"],
            "additionalFields": {},
        },
    }


# Persistent bottom panel (ReplyKeyboardMarkup). Same labels as quiz_session.MENU_LABELS.
# Idle layout 2+1+1 (no «Стоп»). Attached on every plain sendMessage; never combined with
# inlineKeyboard (Telegram allows only one reply_markup per message — sticky panel stays
# from prior plain outs). «Стоп» is only on the in-flow mode panel.
MAIN_REPLY_ROWS = [
    ["Квиз", "Экзамен"],
    ["Добавить лекцию"],
    ["Справка"],
]
# In-flow panel while a quiz, exam (intake or training), or lecture intake is open.
MODE_REPLY_ROWS = [
    ["Стоп", "Справка"],
]
MENU_INLINE_ROWS = [
    [("Квиз", "menu:quiz"), ("Экзамен", "menu:exam")],
    [("Добавить лекцию", "menu:new")],
    [("Справка", "menu:help")],
]


def _reply_keyboard_param(rows: list[list[str]]) -> dict:
    return {
        "rows": [
            {"row": {"buttons": [{"text": label, "additionalFields": {}} for label in row]}}
            for row in rows
        ]
    }


def _menu_inline_param(rows: list[list[tuple[str, str]]]) -> dict:
    return {
        "rows": [
            {
                "row": {
                    "buttons": [
                        {"text": text, "additionalFields": {"callback_data": cb}}
                        for text, cb in row
                    ]
                }
            }
            for row in rows
        ]
    }


def tg_send(
    name: str,
    x: int,
    y: int,
    *,
    text: str,
    chat_id: str,
    reply_keyboard: bool = True,
    panel: str = "main",
) -> dict:
    """sendMessage without inline keyboard.

    By default attaches the persistent main reply panel (resize + is_persistent).
    panel='mode' attaches only Стоп + Справка. Pass reply_keyboard=False if a
    message must not change the current panel (Telegram keeps the last one).
    """
    params: dict = {
        "resource": "message",
        "operation": "sendMessage",
        "chatId": chat_id,
        "text": text,
        "additionalFields": {
            "appendAttribution": False,
            "parse_mode": "HTML",
        },
        "replyMarkup": "none",
    }
    if reply_keyboard:
        # is_persistent is not in the n8n UI schema but Object.assign's into reply_markup.
        rows = MODE_REPLY_ROWS if panel == "mode" else MAIN_REPLY_ROWS
        params["replyMarkup"] = "replyKeyboard"
        params["replyKeyboard"] = _reply_keyboard_param(rows)
        params["replyKeyboardOptions"] = {
            "resize_keyboard": True,
            "is_persistent": True,
        }
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.telegram",
        "typeVersion": 1.2,
        "position": [x, y],
        "credentials": TG,
        "parameters": params,
        "onError": "continueRegularOutput",
    }


def tg_send_menu_inline(
    name: str,
    x: int,
    y: int,
    *,
    text: str,
    chat_id: str,
) -> dict:
    """sendMessage with fixed menu:* inline keyboard (welcome / help). No replyKeyboard here."""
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
            "chatId": chat_id,
            "text": text,
            "additionalFields": {
                "appendAttribution": False,
                "parse_mode": "HTML",
            },
            "replyMarkup": "inlineKeyboard",
            "inlineKeyboard": _menu_inline_param(MENU_INLINE_ROWS),
        },
        "onError": "continueRegularOutput",
    }


def _btn(item_expr: str, row: int, col: int) -> dict:
    """One inline button; text/callback from keyboard.inline_keyboard[row][col]."""
    base = f"({item_expr}).keyboard.inline_keyboard[{row}][{col}]"
    return {
        "text": f"={{{{ {base}.text }}}}",
        "additionalFields": {
            "callback_data": f"={{{{ {base}.callback_data }}}}",
        },
    }


def _rows_from_kb(item_expr: str, n_rows: int, cols: int = 1) -> dict:
    rows = []
    for r in range(n_rows):
        buttons = [_btn(item_expr, r, c) for c in range(cols)]
        rows.append({"row": {"buttons": buttons}})
    return {"rows": rows}


def _rows_paged(item_expr: str, item_rows: int, nav_cols: int = 2) -> dict:
    """item_rows × 1 button, then one nav row with nav_cols buttons (Назад/Ещё)."""
    rows = []
    for r in range(item_rows):
        rows.append({"row": {"buttons": [_btn(item_expr, r, 0)]}})
    rows.append(
        {"row": {"buttons": [_btn(item_expr, item_rows, c) for c in range(nav_cols)]}}
    )
    return {"rows": rows}


def tg_send_markup(
    name: str,
    x: int,
    y: int,
    *,
    item_expr: str,
    n_rows: int,
    cols: int = 1,
    paged: bool = False,
    nav_cols: int | None = None,
) -> dict:
    """sendMessage with inline keyboard via per-button expressions.

    n8n ignores a dynamic object in ``inlineKeyboard``; each text/callback_data
    field must be its own expression.
    paged=True → n_rows item rows + 1 nav row (nav_cols buttons, default 2).
    """
    if paged:
        inline = _rows_paged(item_expr, n_rows, nav_cols=2 if nav_cols is None else nav_cols)
    else:
        inline = _rows_from_kb(item_expr, n_rows, cols)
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
            "chatId": f"={{{{ ({item_expr}).chat_id }}}}",
            "text": f"={{{{ ({item_expr}).out_text }}}}",
            "additionalFields": {
                "appendAttribution": False,
                "parse_mode": "HTML",
            },
            "replyMarkup": "inlineKeyboard",
            "inlineKeyboard": inline,
        },
        "onError": "continueRegularOutput",
    }


def switch_keyboard_variant(name: str, x: int, y: int, cases: list[str]) -> dict:
    """Switch on $json.keyboard_variant (e.g. 2/none, 1/prev)."""
    values = []
    for case in cases:
        values.append(
            {
                "conditions": {
                    "options": {
                        "caseSensitive": True,
                        "leftValue": "",
                        "typeValidation": "loose",
                    },
                    "conditions": [
                        {
                            "id": nid(),
                            "leftValue": "={{ $json.keyboard_variant }}",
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
        "parameters": {
            "rules": {"values": values},
            "options": {"fallbackOutput": "extra"},
        },
    }


def append_keyboard_variant_outs(
    nodes: list,
    connections: dict,
    *,
    prefix: str,
    page_size: int,
    x: int,
    y: int,
    switch_from: str,
    switch_src_output: int = 0,
) -> None:
    """Wire Switch keyboard_variant → outs for each itemsOnPage × nav_variant.

    Courses page_size=2 → 8 outs; lectures page_size=4 → 16 outs. No noop item pads.
    """
    navs = ["none", "next", "prev", "both"]
    cases: list[str] = []
    for n_items in range(1, page_size + 1):
        for nav in navs:
            cases.append(f"{n_items}/{nav}")

    sw = switch_keyboard_variant(f"IF — {prefix} Kb", x, y, cases)
    nodes.append(sw)
    link(connections, switch_from, sw["name"], src_output=switch_src_output)

    for idx, case in enumerate(cases):
        n_items_s, nav = case.split("/", 1)
        n_items = int(n_items_s)
        paged = nav != "none"
        nav_cols = 2 if nav == "both" else 1
        dy = (idx % 8) * 100 + (idx // 8) * 20
        out = tg_send_markup(
            f"Out — {prefix} ({case})",
            x + 180,
            y + dy,
            item_expr="$json",
            n_rows=n_items,
            cols=1,
            paged=paged,
            nav_cols=nav_cols if paged else None,
        )
        nodes.append(out)
        link(connections, sw["name"], out["name"], src_output=idx)


def tg_ack(name: str, x: int, y: int) -> dict:
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.telegram",
        "typeVersion": 1.2,
        "position": [x, y],
        "credentials": TG,
        "parameters": {
            "resource": "callback",
            "operation": "answerQuery",
            "queryId": "={{ $('Run — Normalize').item.json.callback_query_id }}",
            "additionalFields": {},
        },
        "onError": "continueRegularOutput",
    }


def switch_action(x: int, y: int, cases: list[str]) -> dict:
    """Switch on $json.action — one output per case, then fallback."""
    values = []
    for case in cases:
        values.append(
            {
                "conditions": {
                    "options": {
                        "caseSensitive": True,
                        "leftValue": "",
                        "typeValidation": "loose",
                    },
                    "conditions": [
                        {
                            "id": nid(),
                            "leftValue": "={{ $json.action }}",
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
        "name": "Run — Switch Action",
        "type": "n8n-nodes-base.switch",
        "typeVersion": 3.2,
        "position": [x, y],
        "parameters": {
            "rules": {"values": values},
            "options": {"fallbackOutput": "extra"},
        },
    }


NORMALIZE_JS = r"""
const raw = $input.first().json;
const msg = raw.message || (raw.callback_query && raw.callback_query.message) || null;
const cq = raw.callback_query || null;
const from = (cq && cq.from) || (msg && msg.from) || {};
const chat = (msg && msg.chat) || {};
const bodyText = (msg && msg.text) || '';
const text = bodyText.trim();
const callback_data = (cq && cq.data) || '';
const callback_query_id = (cq && cq.id) || null;
// Telegram entity offsets are UTF-16 units (same as JS string indices).
function entityLinkUrls(message, rawText) {
  const ents = (message && Array.isArray(message.entities) ? message.entities : [])
    .concat(message && Array.isArray(message.caption_entities) ? message.caption_entities : []);
  const out = [];
  const seen = new Set();
  const push = (u) => {
    const s = String(u || '').trim();
    if (!s) return;
    const key = s.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  for (const e of ents) {
    if (!e || e.offset == null || e.length == null) continue;
    if (e.type === 'url') {
      push(String(rawText).substring(e.offset, e.offset + e.length));
    } else if (e.type === 'text_link' && e.url) {
      push(String(e.url));
    }
  }
  if (message && message.link_preview_options && message.link_preview_options.url) {
    push(String(message.link_preview_options.url));
  }
  return out;
}
// Bottom-panel labels and menu:* callbacks → same commands as /quiz|/exam|/new|/stop|/help.
// Exact match after trim (case-insensitive). Longer phrases stay plain text.
const MENU_LABEL_TO_CMD = {
  'квиз': '/quiz',
  'экзамен': '/exam',
  'добавить лекцию': '/new',
  'стоп': '/stop',
  'справка': '/help',
};
let command = '';
let menu_source = ''; // 'label' | 'callback' | ''
if (text.startsWith('/')) {
  command = text.split(/\s+/)[0].split('@')[0].toLowerCase();
} else if (!cq) {
  const fromLabel = MENU_LABEL_TO_CMD[text.toLowerCase()];
  if (fromLabel) {
    command = fromLabel;
    menu_source = 'label';
  }
}
if (cq && callback_data) {
  const mm = String(callback_data).match(/^menu:(quiz|exam|new|stop|help)$/);
  if (mm) {
    command = '/' + mm[1];
    menu_source = 'callback';
  }
}
// Lightweight /start parse (full rules also in quiz_session.parseStartPayload).
// Only real /start text (not menu). Invite payload path unchanged.
let start_payload = { kind: 'not_start' };
if (command === '/start' && menu_source === '' && text.startsWith('/')) {
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    start_payload = { kind: 'plain' };
  } else {
    const code = parts.slice(1).join('');
    start_payload = /^[A-Za-z0-9_-]{8,64}$/.test(code)
      ? { kind: 'invite', code }
      : { kind: 'bad_code' };
  }
}

// ---- lecture intake (/new): channel_core IncomingEvent + raw Telegram file info ----
const MIME_EXT = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/flac': 'flac', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
  'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/mpeg': 'mpeg', 'text/plain': 'txt',
  'text/markdown': 'md', 'text/x-markdown': 'md',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};
const DEFAULT_EXT = { voice: 'ogg', audio: 'mp3', video: 'mp4', document: 'bin' };
// Only UTF-8 text files are decoded here. PDF/DOCX go to /inbox/upload → psy_09 extract-text (never decode as text).
const TEXT_EXT = ['txt', 'md', 'markdown'];
const TEXT_MIME = ['text/plain', 'text/markdown', 'text/x-markdown'];
const DOC_EXT = ['pdf', 'docx'];
// NORMALIZE_JS is an r-string: use single braces ({{ would stay literal and break JS).
const DOC_MIME = {
  'application/pdf': 'pdf',
  'application/x-pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};
const MEDIA_EXT = ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'aac', 'flac', 'wma', 'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'mpeg', 'mpg', '3gp'];
/** Same acceptance as lecture_intake.fileClass — refuse .doc/msword/etc before getFile. */
function isAcceptedChatFile(f) {
  if (!f) return false;
  const ext = String(f.ext || '').toLowerCase();
  const mime = String(f.mime || '').toLowerCase();
  if (TEXT_EXT.includes(ext) || TEXT_MIME.includes(mime)) return true;
  if (DOC_EXT.includes(ext) || DOC_MIME[mime]) return true;
  if (f.kind === 'audio' || f.kind === 'video') return true;
  if (mime.startsWith('audio/') || mime.startsWith('video/') || MEDIA_EXT.includes(ext)) return true;
  return false;
}
const updateId = raw.update_id != null ? String(raw.update_id) : null;
const msgId = msg && msg.message_id != null ? String(msg.message_id) : null;
const chatIdStr = chat.id != null ? String(chat.id) : from.id != null ? String(from.id) : null;
const userIdStr = from.id != null ? String(from.id) : null;
const eventId = updateId || (callback_query_id ? 'cb:' + callback_query_id : null) || (msgId ? 'msg:' + chatIdStr + ':' + msgId : null);

let incoming_file = null;
if (msg && !cq) {
  const pick = msg.document ? ['document', msg.document]
    : msg.audio ? ['audio', msg.audio]
    : msg.voice ? ['voice', msg.voice]
    : msg.video ? ['video', msg.video]
    : null;
  if (pick && pick[1] && pick[1].file_id) {
    const [tgKind, f] = pick;
    const mime = f.mime_type ? String(f.mime_type).toLowerCase() : (tgKind === 'voice' ? 'audio/ogg' : null);
    const given = f.file_name ? String(f.file_name) : null;
    const nameExt = given && given.includes('.') ? given.split('.').pop().toLowerCase() : '';
    const ext = /^[a-z0-9]{1,5}$/.test(nameExt) ? nameExt : (MIME_EXT[mime] || DEFAULT_EXT[tgKind]);
    // channel_core file.kind is audio|video|document: Telegram voice notes are audio.
    const coreKind = tgKind === 'voice' ? 'audio' : tgKind;
    const name = given || ((tgKind === 'voice' ? 'voice' : tgKind) + '_' + (updateId || msgId || 'file') + '.' + ext);
    incoming_file = {
      file_id: String(f.file_id),
      telegram_kind: tgKind,
      kind: coreKind,
      name,
      mime,
      size_bytes: f.file_size == null ? null : Number(f.file_size),
      ext,
      is_text: TEXT_EXT.includes(ext) || (mime ? TEXT_MIME.includes(mime) : false),
      // Opaque inbox name: no user file name reaches whisper; chat+update id keeps it unique.
      safe_name: ('tg_' + chatIdStr + '_' + (updateId || msgId || 'x') + '.' + ext).replace(/[^A-Za-z0-9._-]/g, '_'),
    };
  }
}

let incoming_event = null;
if (userIdStr && chatIdStr && eventId) {
  const base = {
    channel: 'telegram',
    external_user_id: userIdStr,
    external_chat_id: chatIdStr,
    event_id: eventId,
  };
  const display = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '';
  if (display) base.display_name = display;
  if (cq) {
    if (menu_source === 'callback' && command) {
      // menu:* acts as the matching slash-command (intake/train waiting text must not swallow it).
      incoming_event = { ...base, kind: 'command', command: command.slice(1) };
    } else if (callback_data) {
      incoming_event = { ...base, kind: 'button', button_id: callback_data };
    }
  } else if (incoming_file) {
    const file = { ref: incoming_file.file_id, kind: incoming_file.kind, name: incoming_file.name };
    if (incoming_file.mime) file.mime = incoming_file.mime;
    if (incoming_file.size_bytes != null && Number.isFinite(incoming_file.size_bytes)) file.size_bytes = incoming_file.size_bytes;
    incoming_event = { ...base, kind: 'file', file };
    const caption = ((msg && msg.caption) || '').trim();
    if (caption) incoming_event.text = caption;
  } else if (command) {
    incoming_event = { ...base, kind: 'command', command: command.slice(1) };
    if (menu_source !== 'label') {
      const args = text.split(/\s+/).slice(1).join(' ');
      if (args) incoming_event.text = args;
    }
  } else if (text) {
    // Pass body (not only trimmed) so trailing ZWSP survive into lib normalizeLinkText.
    incoming_event = { ...base, kind: 'text', text: bodyText || text };
    const links = entityLinkUrls(msg, bodyText || text);
    if (links.length) incoming_event.link_urls = links;
  }
}

return [{
  json: {
    update_type: cq ? 'callback' : 'message',
    telegram_user_id: from.id || null,
    chat_id: chat.id || (from.id || null),
    text,
    command,
    menu_source,
    start_payload,
    from_first_name: from.first_name || null,
    callback_data,
    callback_query_id,
    from_username: from.username || null,
    from_name: [from.first_name, from.last_name].filter(Boolean).join(' ') || null,
    update_id: raw.update_id == null ? null : raw.update_id,
    caption: (msg && msg.caption) || '',
    incoming_event,
    incoming_file,
  }
}];
"""


def route_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}

const norm = $('Run — Normalize').first().json;
const userRow = $('Load — User Session').first().json;
// Intake session comes from "Load — Intake Session" (may be empty/errored if psy.intake_sessions is absent);
// the exam rows come from the adjacent "Load — Exam Session" (psy.exam_* from migration 0010, soft-fails the same way).
let intakeRow = {{}};
try {{
  const ir = $('Load — Intake Session').first().json;
  if (ir && !ir.error) intakeRow = ir;
}} catch (_e) {{}}
const examRow = ($input.first().json && !$input.first().json.error) ? $input.first().json : {{}};
const known = !!(userRow.user_id);
const userId = userRow.user_id || null;
const displayName = userRow.display_name || null;
const isSystemAdmin = userRow.is_system_admin === true || userRow.is_system_admin === 't';
const workspaceId = userRow.workspace_id || null;
const ownedCoursesCount = Number(userRow.owned_courses_count || 0);
const session = {{
  id: userRow.session_id || null,
  status: userRow.session_status || null,
  lecture_id: userRow.session_lecture_id || null,
  question_ids: userRow.session_question_ids || [],
  cursor: Number(userRow.session_cursor || 0),
  current_question_id: userRow.session_current_question_id || null,
  asked_at: userRow.session_asked_at || null,
  correct_count: Number(userRow.session_correct_count || 0),
  answered_count: Number(userRow.session_answered_count || 0),
  miss_subtopics: userRow.session_miss_subtopics || [],
  last_callback_id: userRow.session_last_callback_id || null,
}};
if (typeof session.question_ids === 'string') {{
  try {{ session.question_ids = JSON.parse(session.question_ids); }} catch (_e) {{ session.question_ids = []; }}
}}
if (typeof session.miss_subtopics === 'string') {{
  try {{ session.miss_subtopics = JSON.parse(session.miss_subtopics); }} catch (_e) {{ session.miss_subtopics = []; }}
}}

const base = {{
  chat_id: norm.chat_id,
  telegram_user_id: norm.telegram_user_id,
  callback_query_id: norm.callback_query_id,
  user_id: userId,
  display_name: displayName,
  is_system_admin: isSystemAdmin,
  workspace_id: workspaceId,
  owned_courses_count: ownedCoursesCount,
  session,
  has_callback: !!norm.callback_query_id,
  from_first_name: norm.from_first_name || null,
}};

function reply(action, text, extra = {{}}) {{
  return [{{ json: {{ ...base, action, out_text: text, keyboard: null, ...extra }} }}];
}}

if (!norm.telegram_user_id || !norm.chat_id) {{
  return reply('noop', '');
}}

const startInfo = norm.start_payload || parseStartPayload(norm.text || '');
const openStatuses = new Set(['picking_course','picking_lecture','active','awaiting_next']);
const hasOpen = !!(session.id && openStatuses.has(session.status));
const isOwner = ownedCoursesCount > 0;

if (!known) {{
  if (norm.command === '/start') {{
    if (startInfo.kind === 'bad_code') {{
      return reply('help', inviteRefusalText('bad_code'));
    }}
    return reply('ensure_user', '', {{
      invite_code: startInfo.kind === 'invite' ? startInfo.code : null,
      from_first_name: norm.from_first_name || '',
    }});
  }}
  if (norm.update_type === 'callback') {{
    return reply('noop', '');
  }}
  return reply('help', 'Напишите /start');
}}

// ---- lecture intake (/new): routed BEFORE the quiz branches to psy_09_lecture_core ----
// Does NOT touch quiz callbacks (q:, course:, lec:, page:, ans:, ...): only `new:` buttons.
// Menu labels / menu:* are already commands in Normalize, so they do not fall into intakeFlow text.
const intakeExpMs = intakeRow.intake_expires_at ? new Date(intakeRow.intake_expires_at).getTime() : null;
const intakeOpen = !!intakeRow.intake_session_id && (
  intakeRow.intake_open === true || intakeRow.intake_open === 't' ||
  (intakeRow.intake_open == null && (intakeExpMs == null || intakeExpMs > Date.now()))
);
const ev = norm.incoming_event || null;
const intakeCmd = ['/new', '/cancel', '/status'].includes(norm.command) ||
  (intakeOpen && norm.command === '/stop');
const intakeBtn = norm.update_type === 'callback' && String(norm.callback_data || '').startsWith('new:');
const intakeFlow = intakeOpen && !!ev && (ev.kind === 'text' || ev.kind === 'file');

// ---- exam mode (/exam): routed BEFORE lecture intake and the quiz branches ----
// Intake buttons -> psy_11; training buttons / open exam_sessions -> exam_train (when WIRED).
// Scratch row exam_intake_sessions.data.train=true is NOT an open intake dialog.
// Chat files are refused by the core (no download here). Quiz callbacks stay untouched.
const TRAINING_WIRED = {'true' if EXAM_TRAINING_WIRED else 'false'};
const examExpMs = examRow.exam_expires_at ? new Date(examRow.exam_expires_at).getTime() : null;
let examData = examRow.exam_data || null;
if (typeof examData === 'string') {{
  try {{ examData = JSON.parse(examData); }} catch (_e) {{ examData = null; }}
}}
const examTrainScratch = !!(examData && examData.train === true);
const examIntakeOpen = !!examRow.exam_session_id && !examTrainScratch && (
  examRow.exam_open === true || examRow.exam_open === 't' ||
  (examRow.exam_open == null && (examExpMs == null || examExpMs > Date.now()))
);
const examOpen = examIntakeOpen; // alias used below for /new conflict
const examTrainingOpen = !!examRow.exam_training_id;
const EXAM_INTAKE_BTN = /^exam:(ok|cancel|skip_src|go|new|(course|page|train):\\d{{1,6}})$/;
const EXAM_TRAIN_BTN = /^exam:(ans:[A-D]|rate:[1-4]|check|next|flag|more|mode:(choose|own)|stop)(?::\\d{{1,4}})?$/;
const examBtnAny = norm.update_type === 'callback' && String(norm.callback_data || '').startsWith('exam:');
const examBtn = examBtnAny && EXAM_INTAKE_BTN.test(String(norm.callback_data));
const examTrainBtn = examBtnAny && EXAM_TRAIN_BTN.test(String(norm.callback_data || ''));
// /cancel and /status: an open exam dialog wins (it never coexists with a lecture dialog); otherwise psy_09 as before.
const examCmd = ['/exam', '/exam_status'].includes(norm.command) ||
  (examOpen && ['/cancel', '/status', '/stop'].includes(norm.command));
const examFlow = examOpen && !!ev && (ev.kind === 'text' || ev.kind === 'file');
const examTrainFlow = TRAINING_WIRED && examTrainingOpen && !!ev && (
  examTrainBtn || ev.kind === 'text' || (ev.kind === 'command' && ev.command === 'stop')
);
// /start and main-menu commands (Квиз / Экзамен / Добавить лекцию) end the current
// session and continue; «Справка» does not. In-flow buttons and answers stay as is.
function preemptFlags() {{
  return {{
    stop_exam: examTrainingOpen,
    stop_session_id: hasOpen ? session.id : null,
    cancel_exam_intake: examOpen || examTrainScratch,
    cancel_lecture_intake: intakeOpen,
  }};
}}
if (examTrainFlow) {{
  return reply('exam_train', '', {{
    train_op: 'step',
    incoming_event: ev,
    exam_training_id: examRow.exam_training_id || null,
    also_stop_quiz: !!(ev.kind === 'command' && ev.command === 'stop' && hasOpen),
    stop_session_id: (ev.kind === 'command' && ev.command === 'stop' && hasOpen) ? session.id : null,
  }});
}}
if (ev && (examCmd || examBtn || examFlow)) {{
  const switchExam = norm.command === '/exam';
  const pf = switchExam ? preemptFlags() : {{}};
  return reply('exam_intake', '', {{
    incoming_event: ev,
    exam_open: pf.cancel_exam_intake ? false : examOpen,
    exam_step: pf.cancel_exam_intake ? null : (examRow.exam_step || null),
    ...pf,
  }});
}}
if (examBtnAny && !examBtn && !examTrainBtn) {{
  return reply('stale', '');
}}
if (examBtnAny && examTrainBtn && !TRAINING_WIRED) {{
  return reply('stale', '');
}}

if (ev && (intakeCmd || intakeBtn || intakeFlow)) {{
  const f = norm.incoming_file || null;
  // Same acceptance as Normalize / lecture_intake.fileClass (needed when chat_files_enabled flips on).
  function isAcceptedChatFile(file) {{
    if (!file) return false;
    const ext = String(file.ext || '').toLowerCase();
    const mime = String(file.mime || '').toLowerCase();
    const textExt = ['txt', 'md', 'markdown'];
    const textMime = ['text/plain', 'text/markdown', 'text/x-markdown'];
    const docExt = ['pdf', 'docx'];
    const docMime = {{
      'application/pdf': 'pdf',
      'application/x-pdf': 'pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    }};
    const mediaExt = ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'aac', 'flac', 'wma', 'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'mpeg', 'mpg', '3gp'];
    if (textExt.includes(ext) || textMime.includes(mime)) return true;
    if (docExt.includes(ext) || docMime[mime]) return true;
    if (file.kind === 'audio' || file.kind === 'video') return true;
    if (mime.startsWith('audio/') || mime.startsWith('video/') || mediaExt.includes(ext)) return true;
    return false;
  }}
  // Chat files gated by LIMITS.chat_files_enabled; the Worker pushes them to whisper (option C).
  const chatFilesEnabled = {'true' if CHAT_FILES_ENABLED else 'false'};
  const canDownload = !!(chatFilesEnabled && f && ev.kind === 'file' && intakeOpen && intakeRow.intake_step === 'await_source' &&
    isAcceptedChatFile(f) &&
    f.size_bytes != null && f.size_bytes <= {TG_FILE_MAX_BYTES});
  const switchNew = norm.command === '/new';
  const pf = switchNew ? preemptFlags() : {{}};
  return reply('lecture_intake', '', {{
    incoming_event: ev,
    intake_open: pf.cancel_lecture_intake ? false : intakeOpen,
    intake_session_id: pf.cancel_lecture_intake ? null : (intakeRow.intake_session_id || null),
    intake_step: pf.cancel_lecture_intake ? null : (intakeRow.intake_step || null),
    intake_download: canDownload ? 'true' : 'false',
    intake_file_id: canDownload ? f.file_id : null,
    intake_is_text: canDownload ? !!f.is_text : false,
    intake_inbox_name: canDownload ? f.safe_name : null,
    ...pf,
  }});
}}

if (norm.command === '/start') {{
  if (startInfo.kind === 'bad_code') {{
    return reply('help', inviteRefusalText('bad_code'));
  }}
  if (startInfo.kind === 'invite') {{
    return reply('redeem_invite', '', {{ invite_code: startInfo.code }});
  }}
  return reply('welcome', welcomeText({{ isNew: false, ownsCourses: isOwner }}), preemptFlags());
}}

if (norm.command === '/help') {{
  if (examTrainingOpen) {{
    return reply('help', 'Идёт тренировка: ответьте на вопрос кнопками A–D или своими словами. «Стоп» внизу завершит тренировку.', {{ reply_panel: 'mode' }});
  }}
  if (examOpen) {{
    return reply('help', 'Готовим экзаменационный набор. Выбирайте кнопками под сообщением. «Стоп» внизу отменит подготовку.', {{ reply_panel: 'mode' }});
  }}
  if (intakeOpen) {{
    return reply('help', 'Добавляем лекцию. Выбирайте кнопками под сообщением или пришлите материал. «Стоп» внизу отменит добавление.', {{ reply_panel: 'mode' }});
  }}
  if (hasOpen) {{
    return reply('help', 'Идёт квиз: отвечайте кнопками A–D под вопросом. «Стоп» внизу завершит сессию.', {{ reply_panel: 'mode' }});
  }}
  return reply('help', helpText({{ ownsCourses: isOwner }}));
}}

if (norm.command === '/stop') {{
  const anyOpen = hasOpen || examTrainingOpen || examOpen || intakeOpen || examTrainScratch;
  if (!anyOpen) {{
    return reply('stop_idle', 'Активной сессии нет. Начните новую: кнопки «Квиз», «Экзамен» или «Добавить лекцию».');
  }}
  // quiz-only /stop keeps its text; exam training is stopped by a separate (soft-failing) node
  const stopText = (hasOpen || examTrainingOpen)
    ? 'Сессию остановил. Когда будете готовы — «Квиз», «Экзамен» или «Добавить лекцию».'
    : 'Подготовку остановил. Когда будете готовы — «Квиз», «Экзамен» или «Добавить лекцию».';
  return reply('stop', stopText, {{
    stop_session_id: hasOpen ? session.id : null,
    stop_exam: examTrainingOpen || examTrainScratch,
    cancel_exam_intake: examOpen || examTrainScratch,
    cancel_lecture_intake: intakeOpen,
  }});
}}

if (norm.command === '/quiz') {{
  return reply('pick_course', 'Выберите курс:', {{ course_offset: 0, ...preemptFlags() }});
}}

if (norm.command === '/invite') {{
  if (!isOwner) {{
    return reply('help', 'Команда доступна владельцу курса.');
  }}
  return reply('invite_pick', 'Выберите курс для приглашения:', {{ invite_course_offset: 0 }});
}}

if (norm.command === '/invites') {{
  if (!isOwner) {{
    return reply('help', 'Команда доступна владельцу курса.');
  }}
  return reply('invites_list', '', {{ invites_offset: 0 }});
}}

if (norm.update_type === 'callback') {{
  if (session.last_callback_id && norm.callback_query_id && session.last_callback_id === norm.callback_query_id) {{
    return reply('noop', '');
  }}
  const cb = parseCallback(norm.callback_data);
  if (cb.kind === 'noop') {{
    return reply('noop', '');
  }}
  if (cb.kind === 'page_courses') {{
    return reply('pick_course', 'Выберите курс:', {{ course_offset: cb.offset }});
  }}
  if (cb.kind === 'page_inv_courses') {{
    if (!isOwner) return reply('help', 'Команда доступна владельцу курса.');
    return reply('invite_pick', 'Выберите курс для приглашения:', {{ invite_course_offset: cb.offset }});
  }}
  if (cb.kind === 'page_invites') {{
    if (!isOwner) return reply('help', 'Команда доступна владельцу курса.');
    return reply('invites_list', '', {{ invites_offset: cb.offset }});
  }}
  if (cb.kind === 'page_lectures') {{
    return reply('pick_lecture', 'Выберите лекцию:', {{
      course_id: cb.courseId,
      lecture_offset: cb.offset,
    }});
  }}
  if (cb.kind === 'inv_course') {{
    if (!isOwner) return reply('help', 'Команда доступна владельцу курса.');
    return reply('invite_create', '', {{ course_id: cb.courseId }});
  }}
  if (cb.kind === 'inv_revoke') {{
    if (!isOwner) return reply('help', 'Команда доступна владельцу курса.');
    return reply('invite_revoke', '', {{ invite_id: cb.inviteId }});
  }}
  if (cb.kind === 'course') {{
    return reply('pick_lecture', 'Выберите лекцию:', {{
      course_id: cb.courseId,
      lecture_offset: 0,
    }});
  }}
  if (cb.kind === 'lecture') {{
    if (hasOpen && (session.status === 'active' || session.status === 'awaiting_next')) {{
      return reply('busy', 'У вас уже есть активная сессия. «Стоп» — сбросить.');
    }}
    return reply('start_quiz', '', {{ lecture_id: cb.lectureId }});
  }}
  if (cb.kind === 'answer') {{
    if (!hasOpen || session.status !== 'active' || String(session.id) !== String(cb.sessionId)) {{
      return reply('stale', '');
    }}
    if (!['A','B','C','D'].includes(cb.choice)) {{
      return reply('stale', '');
    }}
    return reply('answer', '', {{ choice: cb.choice, session_id: session.id }});
  }}
  if (cb.kind === 'next') {{
    if (!hasOpen || String(session.id) !== String(cb.sessionId)) {{
      return reply('stale', '');
    }}
    if (session.status !== 'awaiting_next') {{
      return reply('stale', '');
    }}
    return reply('next', '', {{ session_id: session.id }});
  }}
  // menu:* is normalized to command before this branch; leftover menu callbacks → stale.
  return reply('stale', '');
}}

return reply('help',
  'Не понял. Нажмите кнопку внизу или «Справка».');
"""


# Fixed Telegram rows: pageSize item rows + 1 nav row (Назад/Ещё). Must match quiz_session.js.
COURSE_PAGE_SIZE = 2
LECTURE_PAGE_SIZE = 4


def format_courses_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const courses = items.map((i) => i.json).filter((r) => r.id);
if (!courses.length) {{
  return [{{ json: {{ ...base, action: 'reply', out_text: 'Пока нет доступных курсов. Загрузка своих материалов скоро; если есть ссылка-приглашение — откройте её', keyboard: null, kb_rows: 0 }} }}];
}}
const built = buildCoursesPage(courses, base.course_offset || 0);
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text: built.out_text,
  keyboard: built.keyboard,
  kb_rows: built.kb_rows,
  nav_variant: built.nav_variant || 'none',
  has_nav: !!built.has_nav,
  items_on_page: built.items_on_page || 0,
  keyboard_variant: built.keyboard_variant || '0/none',
  list_total: built.total,
  list_offset: built.offset,
}} }}];
"""


def format_lectures_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const lectures = items.map((i) => i.json).filter((r) => r.id);
if (!lectures.length) {{
  return [{{ json: {{ ...base, action: 'reply', out_text: 'В этом курсе нет лекций с готовыми вопросами.', keyboard: null, kb_rows: 0 }} }}];
}}
const built = buildLecturesPage(lectures, base.lecture_offset || 0, base.course_id);
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text: built.out_text,
  keyboard: built.keyboard,
  kb_rows: built.kb_rows,
  nav_variant: built.nav_variant || 'none',
  has_nav: !!built.has_nav,
  items_on_page: built.items_on_page || 0,
  keyboard_variant: built.keyboard_variant || '0/none',
  list_total: built.total,
  list_offset: built.offset,
}} }}];
"""


def start_quiz_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const candidates = items.map((i) => i.json).filter((r) => r.id);
const picked = selectQuizQuestions(candidates, {{
  limit: QUIZ_SIZE,
  seed: `${{base.user_id}}:${{base.lecture_id}}:${{Date.now()}}`,
}});
if (picked.length < 1) {{
  return [{{ json: {{
    ...base,
    action: 'reply',
    out_text: 'Не нашлось вопросов для этой лекции.',
    keyboard: null,
    skip_insert: true,
  }} }}];
}}
const first = picked[0];
const question_ids = picked.map((q) => q.id);
return [{{ json: {{
  ...base,
  action: 'insert_session',
  skip_insert: false,
  question_ids,
  question_ids_json: JSON.stringify(question_ids),
  first_question: first,
  out_text: formatQuestionMessage(first, 0, question_ids.length),
}} }}];
"""


def after_insert_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const planned = $('Run — Select Questions').first().json;
const row = $input.first().json;
if (planned.skip_insert) {{
  return [{{ json: {{ ...planned, keyboard: null }} }}];
}}
const sessionId = row.id || row.session_id;
if (!sessionId) {{
  return [{{ json: {{
    ...planned,
    action: 'reply',
    out_text: 'Не удалось начать сессию. Нажмите «Квиз» ещё раз.',
    keyboard: null,
  }} }}];
}}
return [{{ json: {{
  ...planned,
  action: 'reply',
  session_id: sessionId,
  keyboard: choiceKeyboard(sessionId),
}} }}];
"""


def grade_answer_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const q = $input.first().json;
if (!q || !q.id) {{
  return [{{ json: {{ ...base, action: 'stale', out_text: '', keyboard: null, skip_write: true }} }}];
}}
const chosen = String(base.choice || '').toUpperCase();
const correct = chosen === String(q.correct_choice || '').toUpperCase();
const tallied = tallyAnswer({{
  session: base.session,
  correct,
  subtopicTitle: q.subtopic_title || '',
}});
const response_ms = computeResponseMs(base.session.asked_at, new Date().toISOString());
const rating = ratingForAnswer(correct);
const feedback = formatFeedback({{ correct, chosen, question: q }});
const total = (base.session.question_ids || []).length || QUIZ_SIZE;
return [{{ json: {{
  ...base,
  action: 'write_answer',
  skip_write: false,
  question_id: q.id,
  term_id: q.term_id || null,
  chosen,
  correct,
  rating,
  response_ms,
  correct_count: tallied.correctCount,
  answered_count: tallied.answeredCount,
  miss_subtopics: tallied.missSubtopics,
  miss_subtopics_json: JSON.stringify(tallied.missSubtopics),
  out_text: feedback,
  keyboard: nextKeyboard(base.session.id),
  total_questions: total,
}} }}];
"""


def next_js(quiz_lib: str) -> str:
    return f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const session = base.session;
const ids = session.question_ids || [];
const nextCursor = Number(session.cursor || 0) + 1;
const total = ids.length || QUIZ_SIZE;

if (nextCursor >= total) {{
  return [{{ json: {{
    ...base,
    action: 'finish',
    next_cursor: nextCursor,
    out_text: formatSummary({{
      correctCount: session.correct_count,
      total,
      missSubtopics: session.miss_subtopics,
    }}),
    keyboard: null,
    next_question_id: null,
  }} }}];
}}

const q = $input.first().json;
if (!q || !q.id) {{
  return [{{ json: {{
    ...base,
    action: 'finish',
    next_cursor: nextCursor,
    out_text: formatSummary({{
      correctCount: session.correct_count,
      total,
      missSubtopics: session.miss_subtopics,
    }}),
    keyboard: null,
    next_question_id: null,
  }} }}];
}}

return [{{ json: {{
  ...base,
  action: 'show_next',
  next_cursor: nextCursor,
  next_question_id: q.id,
  out_text: formatQuestionMessage(q, nextCursor, total),
  keyboard: choiceKeyboard(session.id),
}} }}];
"""



# --------------------------------------------------------------------------- lecture intake adapter (/new)

def read_psy_09_id() -> str:
    """Id of psy_09_lecture_core from n8n/workflows/psy_09_lecture_core.id.

    `local` until psy_09 is imported once (the real n8n id is then written to that .id file;
    re-run this builder afterwards so the Execute Workflow node points at it).
    """
    id_path = WORKFLOWS / f"{PSY_09_SLUG}.id"
    return id_path.read_text(encoding="utf-8").strip() if id_path.exists() else "local"


def http_push_file(name: str, x: int, y: int) -> dict:
    """POST {file_id, inbox_name} to the Worker push-file path. The Worker downloads the file from
    Telegram and streams it to whisper /inbox/upload. Bearer by credential name only; URL = placeholder."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.httpRequest",
        "typeVersion": 4.5,
        "position": [x, y],
        "parameters": {
            "method": "POST",
            "url": PUSH_URL_PLACEHOLDER,
            "authentication": "genericCredentialType",
            "genericAuthType": "httpBearerAuth",
            "sendBody": True,
            "contentType": "json",
            "specifyBody": "json",
            "jsonBody": (
                "={{ JSON.stringify({ file_id: $('Run — Route').first().json.intake_file_id, "
                "inbox_name: $('Run — Route').first().json.intake_inbox_name }) }}"
            ),
            "options": {"timeout": 120000},
        },
        "credentials": FILE_PUSH,
        "onError": "continueRegularOutput",
    }


def http_extract_text(name: str, x: int, y: int) -> dict:
    """.txt/.md from chat: after the push, read the text from inbox/ via whisper /source/extract-text."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.httpRequest",
        "typeVersion": 4.5,
        "position": [x, y],
        "parameters": {
            "method": "POST",
            "url": WHISPER_BASE + "/source/extract-text",
            "authentication": "genericCredentialType",
            "genericAuthType": "httpBearerAuth",
            "sendBody": True,
            "contentType": "json",
            "specifyBody": "json",
            "jsonBody": (
                "={{ JSON.stringify({ path: 'inbox/' + $('Run — Route').first().json.intake_inbox_name }) }}"
            ),
            "options": {"timeout": 120000},
        },
        "credentials": WHISPER,
        "onError": "continueRegularOutput",
    }


def exec_psy_09(name: str, workflow_id: str, x: int, y: int) -> dict:
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.executeWorkflow",
        "typeVersion": 1.2,
        "position": [x, y],
        "parameters": {
            "workflowId": {"__rl": True, "mode": "id", "value": workflow_id},
            "options": {"waitForSubWorkflow": True},
        },
        "onError": "continueRegularOutput",
    }


INTAKE_TELEGRAM_FILE_FAIL = (
    "Не удалось получить файл из Telegram. Попробуйте прислать ссылкой на файл "
    "(Яндекс Диск, Google Диск или прямую https-ссылку)."
)

INTAKE_DIRECT_JS = r"""
// No download needed (command / text / button / oversized or out-of-step file): hand the event to psy_09 as is.
const route = $('Run — Route').first().json;
return [{ json: { incoming_event: route.incoming_event, skip_exec: false } }];
""".strip()

INTAKE_DECODE_TEXT_JS = r"""
// .txt/.md from chat: the Worker pushed the file to inbox/, whisper /source/extract-text returned the UTF-8 text.
// Turn the event into kind='text' so the core creates a `text` request. Never send these files to extract/ffmpeg.
const route = $('Run — Route').first().json;
const ev = route.incoming_event;
const failText = """ + json.dumps(INTAKE_TELEGRAM_FILE_FAIL, ensure_ascii=False) + r""";
function failOut() {
  const chat = ev && ev.external_chat_id != null ? String(ev.external_chat_id) : null;
  if (!chat) return [{ json: { skip_exec: true, outgoing: [] } }];
  return [{
    json: {
      skip_exec: true,
      outgoing: [{
        to: { channel: 'telegram', external_chat_id: chat },
        text: failText,
        buttons: [[{ id: 'new:cancel', label: 'Отмена' }]],
        expect: 'link',
      }],
    },
  }];
}
let pushed = {};
try {
  pushed = $('HTTP — Worker Push File').first().json || {};
} catch (_e) {
  pushed = {};
}
if (pushed.ok !== true || pushed.error) return failOut();
const ext = $input.first().json || {};
if (ext.error || typeof ext.text !== 'string' || !ext.text.length) return failOut();
let file_text = ext.text;
if (file_text.charCodeAt(0) === 0xfeff) file_text = file_text.slice(1);
const textEvent = { ...ev, kind: 'text', text: file_text };
delete textEvent.file;
return [{ json: { incoming_event: textEvent, file_text, skip_exec: false } }];
""".strip()

INTAKE_ATTACH_INBOX_JS = r"""
// Result of the Worker push-file call ({ok, path, size_bytes}): success => pass the inbox path
// (always inbox/<safe name>) to psy_09.
// Push failure: do NOT call psy_09 (no «Принимаю файл» / internal) — refuse with a clear text.
const route = $('Run — Route').first().json;
const up = $input.first().json || {};
const name = route.intake_inbox_name || '';
const ok = up.ok === true && !up.error && !!name && Number(up.size_bytes) >= 1;
const failText = """ + json.dumps(INTAKE_TELEGRAM_FILE_FAIL, ensure_ascii=False) + r""";
if (!ok) {
  const ev = route.incoming_event || {};
  const chat = ev.external_chat_id != null ? String(ev.external_chat_id) : null;
  if (!chat) return [{ json: { skip_exec: true, outgoing: [] } }];
  return [{
    json: {
      skip_exec: true,
      outgoing: [{
        to: { channel: 'telegram', external_chat_id: chat },
        text: failText,
        buttons: [[{ id: 'new:cancel', label: 'Отмена' }]],
        expect: 'link',
      }],
    },
  }];
}
return [{ json: { incoming_event: route.incoming_event, inbox_path: 'inbox/' + name, skip_exec: false } }];
""".strip()
INTAKE_RENDER_JS = r"""
// psy_09 -> { outgoing: OutgoingMessage[] }. One item per message, Telegram HTML-escaped.
// keyboard_variant mirrors the lecture_intake button shapes (see Switch "IF — Intake Kb").
const route = $('Run — Route').first().json;
const res = $input.first().json || {};
const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fallbackChat = route.chat_id == null ? null : String(route.chat_id);

function variantOf(rows) {
  if (!rows.length) return 'none';
  const shape = rows.map((r) => r.length).join(',');
  if (shape === '1') return 'cancel';
  if (shape === '2') return 'pair';
  let i = 0;
  let k = 0;
  while (i < rows.length && rows[i].length === 1 && String(rows[i][0].id).startsWith('new:course:')) { k += 1; i += 1; }
  if (k < 1 || k > 4) return 'plain';
  let nav = 'none';
  if (i < rows.length && rows[i].length >= 1 && rows[i].every((b) => String(b.id).startsWith('new:page:'))) {
    const prev = rows[i].some((b) => String(b.label).includes('◀'));
    const next = rows[i].some((b) => String(b.label).includes('▶'));
    nav = rows[i].length === 2 ? 'both' : prev ? 'prev' : next ? 'next' : 'plain';
    if (nav === 'plain') return 'plain';
    i += 1;
  }
  const last = rows[i];
  if (i === rows.length - 1 && last.length === 2 && last[0].id === 'new:newcourse' && last[1].id === 'new:cancel') {
    return k + '/' + nav;
  }
  return 'plain';
}

let list;
if (Array.isArray(res.outgoing) && res.outgoing.length) {
  list = res.outgoing;
} else if (Array.isArray(res.outgoing) && !res.outgoing.length && !res.error) {
  list = [];
} else if (fallbackChat) {
  const coreErr = typeof res.error === 'string' ? res.error : '';
  const text = coreErr
    ? 'Произошла внутренняя ошибка при обработке. Квота не списана. Попробуйте ещё раз или нажмите «Стоп» внизу.'
    : 'Не получилось обработать команду. Попробуйте ещё раз или нажмите «Стоп» внизу.';
  list = [{ to: { channel: 'telegram', external_chat_id: fallbackChat }, text }];
} else {
  list = [];
}
// Progress / hints (no buttons) before interactive cards — Telegram outs may fan out in parallel.
list = list.slice().sort((a, b) => {
  const ab = Array.isArray(a && a.buttons) && a.buttons.length ? 1 : 0;
  const bb = Array.isArray(b && b.buttons) && b.buttons.length ? 1 : 0;
  return ab - bb;
});
{
  const plains = [];
  let i = 0;
  const hasB = (m) => Array.isArray(m && m.buttons) && m.buttons.length;
  while (i < list.length && !hasB(list[i])) { plains.push(list[i]); i += 1; }
  if (plains.length >= 2) {
    const merged = { ...plains[0], text: plains.map((p) => String(p.text).trim()).join('\n\n') };
    list = [merged, ...list.slice(i)];
  }
}
const keepOn = res.keep_session === true || res.keep_session === 't';
const keepOff = res.keep_session === false || res.keep_session === 'f';
const hasAnyBtns = list.some((m) => Array.isArray(m && m.buttons) && m.buttons.length);
const plainPanel = keepOff || (!keepOn && !hasAnyBtns) ? 'plain_main' : 'plain_mode';
const out = [];
for (const m of list) {
  if (!m || typeof m.text !== 'string' || !m.text.trim()) continue;
  const chat_id = (m.to && m.to.external_chat_id != null ? String(m.to.external_chat_id) : fallbackChat);
  if (!chat_id) continue;
  let text = escapeHtml(m.text);
  if (text.length > 4096) text = escapeHtml(m.text.slice(0, 3000));
  const rows = Array.isArray(m.buttons)
    ? m.buttons.filter((r) => Array.isArray(r) && r.length && r.every((b) => b && b.label && b.id))
    : [];
  const inline = rows.map((r) => r.map((b) => ({ text: String(b.label), callback_data: String(b.id) })));
  let keyboard_variant = variantOf(rows);
  const hasKb = inline.length && keyboard_variant !== 'plain';
  if (!hasKb) keyboard_variant = plainPanel;
  out.push({
    json: {
      chat_id,
      out_text: text,
      keyboard: hasKb ? { inline_keyboard: inline } : null,
      keyboard_variant,
      kb_rows: inline.length,
    },
  });
}
return out;
""".strip()


def _confirm_rows(item_expr: str, k: int, nav: str) -> dict:
    """k item rows x1 [+ nav row 1-2 cols] + final 2-col row (Новый курс / Отмена)."""
    rows = []
    for r in range(k):
        rows.append({"row": {"buttons": [_btn(item_expr, r, 0)]}})
    idx = k
    if nav != "none":
        cols = 2 if nav == "both" else 1
        rows.append({"row": {"buttons": [_btn(item_expr, idx, c) for c in range(cols)]}})
        idx += 1
    rows.append({"row": {"buttons": [_btn(item_expr, idx, c) for c in range(2)]}})
    return {"rows": rows}


def tg_send_intake_markup(name: str, x: int, y: int, *, inline: dict) -> dict:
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
            "text": "={{ $json.out_text }}",
            "additionalFields": {"appendAttribution": False, "parse_mode": "HTML"},
            "replyMarkup": "inlineKeyboard",
            "inlineKeyboard": inline,
        },
        "onError": "continueRegularOutput",
    }


def append_intake_keyboard_outs(
    nodes: list, connections: dict, *, x: int, y: int, switch_from: str
) -> str:
    """Switch `IF — Intake Kb` by keyboard_variant -> Telegram outs. Returns the switch name.

    Variants: cancel (1 btn) · pair (1 row, 2 btns: confirm card / new course+cancel) ·
    `k/nav` k=1..4 course rows (page_size 4, like Lectures) × nav none|next|prev|both,
    always followed by the 2-btn row «Новый курс / Отмена». Anything else -> plain text.
    """
    navs = ["none", "next", "prev", "both"]
    inline_cases = ["cancel", "pair"] + [f"{k}/{nav}" for k in range(1, 5) for nav in navs]
    cases = inline_cases + ["plain_mode", "plain_main"]
    sw = switch_keyboard_variant("IF — Intake Kb", x, y, cases)
    nodes.append(sw)
    link(connections, switch_from, sw["name"])
    out_names = []
    for idx, case in enumerate(inline_cases):
        dy = idx * 100
        if case == "cancel":
            inline = _rows_from_kb("$json", 1, 1)
        elif case == "pair":
            inline = _rows_from_kb("$json", 1, 2)
        else:
            k_s, nav = case.split("/", 1)
            inline = _confirm_rows("$json", int(k_s), nav)
        out = tg_send_intake_markup(f"Out — Intake ({case})", x + 220, y + dy, inline=inline)
        nodes.append(out)
        link(connections, sw["name"], out["name"], src_output=idx)
        out_names.append(out["name"])
    out_names.extend(
        _append_plain_panel_outs(nodes, connections, sw["name"], "Intake", x + 220, y + len(inline_cases) * 100, len(inline_cases))
    )
    insert_sequential_loop(
        nodes, connections,
        loop_name="Run — Loop Intake Outs",
        producer=switch_from, switch=sw["name"], out_names=out_names,
        x=x - 200, y=y,
    )
    return sw["name"]


# --------------------------------------------------------------------------- exam adapter (/exam, step 3)

def read_psy_11_id() -> str:
    """Id of psy_11_exam_core from n8n/workflows/psy_11_exam_core.id (`local` until it is imported once)."""
    id_path = WORKFLOWS / f"{PSY_11_SLUG}.id"
    return id_path.read_text(encoding="utf-8").strip() if id_path.exists() else "local"


EXAM_DIRECT_JS = r"""
// Exam intake never downloads anything (a chat file is refused by the core: list = message text or public link).
// Hand the normalized event to psy_11 as is.
const route = $('Run — Route').first().json;
return [{ json: { incoming_event: route.incoming_event } }];
""".strip()

EXAM_BRIDGE_JS = r"""
// psy_11 -> either hand off start_training to exam_train, or render intake outgoing.
const route = $('Run — Route').first().json;
const res = $input.first().json || {};
const TRAINING_WIRED = __TRAINING_WIRED__;
const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fallbackChat = route.chat_id == null ? null : String(route.chat_id);
const start = res.start_training || null;

function variantOf(rows) {
  if (!rows.length) return 'none';
  const shape = rows.map((r) => r.length).join(',');
  if (shape === '1') return 'cancel';
  if (shape === '2') return 'pair';
  let i = 0;
  let k = 0;
  const isItem = (r) => r.length === 1 && (String(r[0].id).startsWith('exam:course:') || String(r[0].id).startsWith('exam:train:'));
  while (i < rows.length && isItem(rows[i])) { k += 1; i += 1; }
  if (k < 1 || k > 4) return 'plain';
  let nav = 'none';
  if (i < rows.length && rows[i].length >= 1 && rows[i].every((b) => String(b.id).startsWith('exam:page:'))) {
    const prev = rows[i].some((b) => String(b.label).includes('◀'));
    const next = rows[i].some((b) => String(b.label).includes('▶'));
    nav = rows[i].length === 2 ? 'both' : prev ? 'prev' : next ? 'next' : 'plain';
    if (nav === 'plain') return 'plain';
    i += 1;
  }
  if (i !== rows.length - 1) return 'plain';
  const tail = rows[i];
  if (tail.length === 1 && tail[0].id === 'exam:cancel') return k + '/' + nav + '/t1';
  if (tail.length === 2 && tail[0].id === 'exam:new' && tail[1].id === 'exam:cancel') return k + '/' + nav + '/t2';
  return 'plain';
}

if (TRAINING_WIRED && start && start.exam_set_id) {
  return [{
    json: {
      train_handoff: true,
      train_op: 'start',
      exam_set_id: String(start.exam_set_id),
      title: start.title || null,
      item_count: start.item_count == null ? null : Number(start.item_count),
      chat_id: fallbackChat,
      user_id: route.user_id,
      telegram_user_id: route.telegram_user_id,
      callback_query_id: route.callback_query_id || null,
      prelude_outgoing: Array.isArray(res.outgoing) ? res.outgoing : [],
    },
  }];
}

let list;
if (Array.isArray(res.outgoing) && res.outgoing.length) {
  list = res.outgoing.slice();
} else if (Array.isArray(res.outgoing) && !res.outgoing.length && !res.error) {
  list = [];
} else if (fallbackChat) {
  const coreErr = typeof res.error === 'string' ? res.error : '';
  const text = coreErr
    ? 'Произошла внутренняя ошибка при обработке. Квота не списана. Попробуйте ещё раз или нажмите «Стоп» внизу.'
    : 'Не получилось обработать команду. Попробуйте ещё раз или нажмите «Стоп» внизу.';
  list = [{ to: { channel: 'telegram', external_chat_id: fallbackChat }, text }];
} else {
  list = [];
}
if (start && !TRAINING_WIRED && fallbackChat) {
  list.push({
    to: { channel: 'telegram', external_chat_id: fallbackChat },
    text: 'Тренировка по этому набору пока не подключена к боту — она появится в следующем обновлении. Набор сохранён.',
  });
}
list = list.slice().sort((a, b) => {
  const ab = Array.isArray(a && a.buttons) && a.buttons.length ? 1 : 0;
  const bb = Array.isArray(b && b.buttons) && b.buttons.length ? 1 : 0;
  return ab - bb;
});
{
  const plains = [];
  let i = 0;
  const hasB = (m) => Array.isArray(m && m.buttons) && m.buttons.length;
  while (i < list.length && !hasB(list[i])) { plains.push(list[i]); i += 1; }
  if (plains.length >= 2) {
    const merged = { ...plains[0], text: plains.map((p) => String(p.text).trim()).join('\n\n') };
    list = [merged, ...list.slice(i)];
  }
}
const keepOn = res.keep_session === true || res.keep_session === 't';
const keepOff = res.keep_session === false || res.keep_session === 'f';
const hasAnyBtns = list.some((m) => Array.isArray(m && m.buttons) && m.buttons.length);
const plainPanel = keepOff || (!keepOn && !hasAnyBtns) ? 'plain_main' : 'plain_mode';
const out = [];
for (const m of list) {
  if (!m || typeof m.text !== 'string' || !m.text.trim()) continue;
  const chat_id = (m.to && m.to.external_chat_id != null ? String(m.to.external_chat_id) : fallbackChat);
  if (!chat_id) continue;
  let text = escapeHtml(m.text);
  if (text.length > 4096) text = escapeHtml(m.text.slice(0, 3000));
  const rows = Array.isArray(m.buttons)
    ? m.buttons.filter((r) => Array.isArray(r) && r.length && r.every((b) => b && b.label && b.id))
    : [];
  const inline = rows.map((r) => r.map((b) => ({ text: String(b.label), callback_data: String(b.id) })));
  let keyboard_variant = variantOf(rows);
  const hasKb = inline.length && keyboard_variant !== 'plain';
  if (!hasKb) keyboard_variant = plainPanel;
  out.push({
    json: {
      train_handoff: false,
      chat_id,
      out_text: text,
      keyboard: hasKb ? { inline_keyboard: inline } : null,
      keyboard_variant,
      kb_rows: inline.length,
    },
  });
}
return out;
""".strip().replace("__TRAINING_WIRED__", "true" if EXAM_TRAINING_WIRED else "false")


def _exam_rows(item_expr: str, k: int, nav: str, tail_cols: int) -> dict:
    """k item rows x1 [+ nav row 1-2 cols] + tail row (1 col: Отмена | 2 cols: Новый набор / Отмена)."""
    rows = []
    for r in range(k):
        rows.append({"row": {"buttons": [_btn(item_expr, r, 0)]}})
    idx = k
    if nav != "none":
        cols = 2 if nav == "both" else 1
        rows.append({"row": {"buttons": [_btn(item_expr, idx, c) for c in range(cols)]}})
        idx += 1
    rows.append({"row": {"buttons": [_btn(item_expr, idx, c) for c in range(tail_cols)]}})
    return {"rows": rows}


def append_exam_keyboard_outs(
    nodes: list, connections: dict, *, x: int, y: int, switch_from: str
) -> str:
    """Switch `IF — Exam Kb` by keyboard_variant -> Telegram outs. Returns the switch name.

    Variants: cancel (1 btn) · pair (1 row, 2 btns) · `k/nav/t1|t2`: k=1..4 item rows × nav none|next|prev|both,
    then a tail row (t1 = [Отмена], t2 = [Новый набор, Отмена]). Anything else -> plain text.
    """
    navs = ["none", "next", "prev", "both"]
    inline_cases = ["cancel", "pair"] + [
        f"{k}/{nav}/{tail}" for k in range(1, 5) for nav in navs for tail in ("t1", "t2")
    ]
    cases = inline_cases + ["plain_mode", "plain_main"]
    sw = switch_keyboard_variant("IF — Exam Kb", x, y, cases)
    nodes.append(sw)
    # Producer is rewired after this (Handoff false → Loop → this switch).
    out_names = []
    for idx, case in enumerate(inline_cases):
        dy = idx * 100
        if case == "cancel":
            inline = _rows_from_kb("$json", 1, 1)
        elif case == "pair":
            inline = _rows_from_kb("$json", 1, 2)
        else:
            k_s, nav, tail = case.split("/")
            inline = _exam_rows("$json", int(k_s), nav, 1 if tail == "t1" else 2)
        out = tg_send_intake_markup(f"Out — Exam ({case})", x + 220, y + dy, inline=inline)
        nodes.append(out)
        link(connections, sw["name"], out["name"], src_output=idx)
        out_names.append(out["name"])
    out_names.extend(
        _append_plain_panel_outs(nodes, connections, sw["name"], "Exam", x + 220, y + len(inline_cases) * 100, len(inline_cases))
    )
    # Loop is inserted at the call site after handoff rewire (false → loop).
    return sw["name"], out_names


def _train_rows(item_expr: str, case: str) -> dict:
    """Fixed training keyboard shapes for Switch outs."""
    if case == "ad":
        # 2+2+1: A–D + mode, ratings + «Проверь мой ответ» or ratings + «Ошибка в вопросе»
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0), _btn(item_expr, 0, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0), _btn(item_expr, 1, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 2, 0)]}},
        ]
    elif case == "rate_check":
        # 2+2+1+1+1: ratings + «Проверь мой ответ» + «Подробнее» + «Ошибка в вопросе».
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0), _btn(item_expr, 0, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0), _btn(item_expr, 1, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 2, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 3, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 4, 0)]}},
        ]
    elif case == "rate_more":
        # 2+2+1+1: ratings + two trailing singles (check/more/flag combinations).
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0), _btn(item_expr, 0, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0), _btn(item_expr, 1, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 2, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 3, 0)]}},
        ]
    elif case == "rate":
        # Ratings 1–4 only.
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0), _btn(item_expr, 0, 1)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0), _btn(item_expr, 1, 1)]}},
        ]
    elif case == "pair":
        rows = [{"row": {"buttons": [_btn(item_expr, 0, 0), _btn(item_expr, 0, 1)]}}]
    elif case == "stack3":
        # «Дальше» + «Подробнее» + «Ошибка в вопросе» (1+1+1)
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 2, 0)]}},
        ]
    elif case == "stack2":
        # «Дальше» + «Подробнее»|«Ошибка…» (1+1)
        rows = [
            {"row": {"buttons": [_btn(item_expr, 0, 0)]}},
            {"row": {"buttons": [_btn(item_expr, 1, 0)]}},
        ]
    else:  # cancel
        rows = [{"row": {"buttons": [_btn(item_expr, 0, 0)]}}]
    return {"rows": rows}


def _rewire_exam_handoff(connections: dict, false_target: str = "IF — Exam Kb") -> None:
    """IF — Exam Train Handoff: output0(true)->Load train, output1(false)->loop or Exam Kb."""
    src = "IF — Exam Train Handoff"
    load = "Load — Exam Train Context"
    mains = connections.get(src, {}).get("main", [])
    connections.setdefault(src, {})["main"] = [
        [{"node": load, "type": "main", "index": 0}],
        [{"node": false_target, "type": "main", "index": 0}],
    ]
    _ = mains


def _append_plain_panel_outs(
    nodes: list, connections: dict, sw_name: str, prefix: str, x: int, y: int, start_idx: int
) -> list[str]:
    """plain_mode / plain_main switch cases + fallback Out — {prefix} Plain (panel unchanged)."""
    names = []
    for i, (case, panel) in enumerate((("plain_mode", "mode"), ("plain_main", "main"))):
        suffix = "Plain Mode" if panel == "mode" else "Plain Main"
        out = tg_send(
            f"Out — {prefix} {suffix}",
            x,
            y + i * 100,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
            panel=panel,
        )
        nodes.append(out)
        link(connections, sw_name, out["name"], src_output=start_idx + i)
        names.append(out["name"])
    fallback = tg_send(
        f"Out — {prefix} Plain",
        x,
        y + 200,
        text="={{ $json.out_text }}",
        chat_id="={{ $json.chat_id }}",
        reply_keyboard=False,
    )
    nodes.append(fallback)
    link(connections, sw_name, fallback["name"], src_output=start_idx + 2)
    names.append(fallback["name"])
    return names


def loop_one(name: str, x: int, y: int) -> dict:
    """splitInBatches v3, batch 1: output 0 = done, output 1 = one item."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.splitInBatches",
        "typeVersion": 3,
        "position": [x, y],
        "parameters": {"batchSize": 1, "options": {}},
    }


def insert_sequential_loop(
    nodes: list,
    connections: dict,
    *,
    loop_name: str,
    producer: str,
    switch: str,
    out_names: list[str],
    x: int,
    y: int,
    skip_producer_link: bool = False,
) -> str:
    """Send switch outs one at a time, in producer item order, waiting for each Telegram node.

    Telegram deliveries from parallel outs race (question can arrive before the header).
    """
    nodes.append(loop_one(loop_name, x, y))
    if not skip_producer_link:
        mains = connections.get(producer, {}).get("main", [])
        if mains:
            connections[producer]["main"][0] = [e for e in mains[0] if e.get("node") != switch]
        link(connections, producer, loop_name)
    link(connections, loop_name, switch, src_output=1)
    for n in out_names:
        link(connections, n, loop_name)
    return loop_name


def append_train_keyboard_outs(
    nodes: list, connections: dict, *, x: int, y: int, switch_from: str
) -> str:
    """Switch `IF — Train Kb` for exam training shapes: ad · rate_check · rate_more · rate · pair · cancel · stack3 · stack2 · plain."""
    inline_cases = ["ad", "rate_check", "rate_more", "rate", "pair", "cancel", "stack3", "stack2"]
    cases = inline_cases + ["plain_mode", "plain_main"]
    sw = switch_keyboard_variant("IF — Train Kb", x, y, cases)
    nodes.append(sw)
    link(connections, switch_from, sw["name"])
    out_names = []
    for idx, case in enumerate(inline_cases):
        out = tg_send_intake_markup(
            f"Out — Train ({case})",
            x + 220,
            y + idx * 100,
            inline=_train_rows("$json", case),
        )
        nodes.append(out)
        link(connections, sw["name"], out["name"], src_output=idx)
        out_names.append(out["name"])
    out_names.extend(
        _append_plain_panel_outs(nodes, connections, sw["name"], "Train", x + 220, y + len(inline_cases) * 100, len(inline_cases))
    )
    insert_sequential_loop(
        nodes, connections,
        loop_name="Run — Loop Train Outs",
        producer=switch_from, switch=sw["name"], out_names=out_names,
        x=x - 200, y=y,
    )
    return sw["name"]



def insert_menu_preempt(nodes: list, connections: dict, cases: list[str]) -> None:
    """When /start or a main-menu command arrives, stop the open session first, then continue.

    Covers welcome, pick_course (quiz), lecture_intake, exam_intake. «Справка» is unchanged.
    """
    resume_cases = ["welcome", "pick_course", "lecture_intake", "exam_intake"]
    iff_pre = iff(
        "IF — Preempt Session",
        "={{ Boolean($json.stop_exam || $json.stop_session_id || $json.cancel_exam_intake || $json.cancel_lecture_intake) }}",
        "true",
        1180,
        720,
        op="equals",
    )
    # iff() compares strings; Boolean(...) becomes "true"/"false". Use a looser expression via string:
    iff_pre["parameters"]["conditions"]["conditions"][0]["leftValue"] = (
        "={{ ($json.stop_exam === true || !!$json.stop_session_id "
        "|| $json.cancel_exam_intake === true || $json.cancel_lecture_intake === true) ? 'true' : 'false' }}"
    )
    nodes.append(iff_pre)
    nodes.append(
        pg(
            "DB — Preempt Exam Session",
            """
UPDATE psy.exam_sessions
SET status = 'stopped', finished_at = now(), updated_at = now()
WHERE $2::boolean
  AND user_id = NULLIF($1::text, '')::uuid
  AND status IN ('active','awaiting_rating','awaiting_next')
RETURNING id;
""".strip(),
            1400,
            640,
            query_replacement=(
                "={{ [$('Run — Route').first().json.user_id || '', "
                "$('Run — Route').first().json.stop_exam === true] }}"
            ),
        )
    )
    nodes.append(
        pg(
            "DB — Preempt Quiz Session",
            """
UPDATE psy.quiz_sessions
SET status = 'stopped', current_question_id = NULL, asked_at = NULL, updated_at = now()
WHERE id = NULLIF($1::text, '')::uuid
  AND user_id = $2::uuid
  AND status IN ('picking_course','picking_lecture','active','awaiting_next')
RETURNING id;
""".strip(),
            1620,
            640,
            query_replacement=(
                "={{ [$('Run — Route').first().json.stop_session_id || '', "
                "$('Run — Route').first().json.user_id] }}"
            ),
        )
    )
    nodes.append(
        pg(
            "DB — Preempt Intakes",
            """
WITH exam AS (
  DELETE FROM psy.exam_intake_sessions
  WHERE user_id = NULLIF($1::text, '')::uuid
    AND ($2::boolean OR $3::boolean)
  RETURNING id
), lec AS (
  DELETE FROM psy.intake_sessions
  WHERE user_id = NULLIF($1::text, '')::uuid
    AND $4::boolean
  RETURNING id
)
SELECT (SELECT count(*) FROM exam) AS exam_n, (SELECT count(*) FROM lec) AS lec_n;
""".strip(),
            1840,
            640,
            query_replacement=(
                "={{ [$('Run — Route').first().json.user_id || '', "
                "$('Run — Route').first().json.cancel_exam_intake === true, "
                "$('Run — Route').first().json.stop_exam === true, "
                "$('Run — Route').first().json.cancel_lecture_intake === true] }}"
            ),
        )
    )
    nodes.append(code(
        "Run — Restore Route",
        "return [{ json: $('Run — Route').first().json }];",
        2060,
        640,
    ))
    resume = switch_action(2280, 720, resume_cases)
    resume["name"] = "IF — Resume Action"
    nodes.append(resume)

    link(connections, "IF — Preempt Session", "DB — Preempt Exam Session", src_output=0)
    link(connections, "IF — Preempt Session", "IF — Resume Action", src_output=1)
    link(connections, "DB — Preempt Exam Session", "DB — Preempt Quiz Session")
    link(connections, "DB — Preempt Quiz Session", "DB — Preempt Intakes")
    link(connections, "DB — Preempt Intakes", "Run — Restore Route")
    link(connections, "Run — Restore Route", "IF — Resume Action")

    mains = connections.setdefault("Run — Switch Action", {}).setdefault("main", [])
    while len(mains) <= max(cases.index(c) for c in resume_cases):
        mains.append([])
    for i, case in enumerate(resume_cases):
        src_i = cases.index(case)
        dests = list(mains[src_i] or [])
        mains[src_i] = [{"node": "IF — Preempt Session", "type": "main", "index": 0}]
        connections.setdefault("IF — Resume Action", {}).setdefault("main", [])
        # ensure resume main has enough outputs
        rm = connections["IF — Resume Action"]["main"]
        while len(rm) <= i:
            rm.append([])
        rm[i] = dests


def exam_train_step_js() -> str:
    """Code node: start/step training via exam_training.runTurn (+ optional check_llm prepare)."""
    return f"""
{load_exam_train_embed()}

const route = $('Run — Route').first().json;
const loaded = $input.first().json || {{}};
const norm = $('Run — Normalize').first().json;
const handoff = loaded.train_handoff === true || loaded.train_op === 'start';
const chatId = String(route.chat_id || loaded.chat_id || '');
const userId = route.user_id || loaded.user_id || null;
const to = {{ channel: 'telegram', external_chat_id: chatId }};
const now = Date.now();
const eventId = norm.callback_query_id || norm.event_id || (norm.incoming_event && norm.incoming_event.event_id) || null;

function asRows(v) {{
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return [v];
  return [];
}}

const itemRows = asRows(loaded.items || loaded.item_rows || []);
// Postgres node may return one row per item when using a join; also accept jsonb aggregate.
let items = itemRows;
if (loaded.items_json) {{
  try {{
    const parsed = typeof loaded.items_json === 'string' ? JSON.parse(loaded.items_json) : loaded.items_json;
    if (Array.isArray(parsed)) items = parsed;
  }} catch (_e) {{}}
}}

const session = loaded.training_id ? {{
  id: loaded.training_id,
  exam_set_id: loaded.exam_set_id,
  mode: loaded.mode || 'choose',
  status: loaded.status || 'active',
  cursor: Number(loaded.cursor || 0),
  score_correct: Number(loaded.score_correct || 0),
  score_total: Number(loaded.score_total || 0),
  check_answer_used: Number(loaded.check_answer_used || 0),
  channel: 'telegram',
  external_chat_id: chatId,
  last_callback_id: loaded.last_callback_id || null,
  started_at: loaded.started_at || null,
}} : null;

const scratch = loaded.scratch_data || null;
const checkRemaining = loaded.check_remaining == null ? 200 : Number(loaded.check_remaining);
const spentMonth = loaded.spent_month_usd == null ? 0 : Number(loaded.spent_month_usd);

let turn;
if (handoff || route.train_op === 'start' || loaded.train_op === 'start') {{
  turn = runTurn({{
    op: 'start',
    to,
    items,
    start: {{
      exam_set_id: loaded.exam_set_id || route.exam_set_id,
      title: loaded.title || null,
      mode: 'choose',
    }},
    fsrs,
    now,
    event_id: eventId,
  }});
}} else {{
  // Chat file while training: refuse without touching the reducer.
  const ev = route.incoming_event || norm.incoming_event || null;
  if (ev && ev.kind === 'file') {{
    return [{{ json: {{
      chat_id: chatId,
      user_id: userId,
      train_op: 'step',
      outgoing: [{{ to, text: T_MONTHLY.chatFileRefuse }}],
      write_review: false,
      finished: false,
      persist: null,
      scratch: null,
      check_llm: null,
      also_stop_quiz: false,
      prelude_outgoing: [],
    }} }}];
  }}
  turn = runTurn({{
    op: 'step',
    to,
    items,
    session,
    scratch,
    event: ev,
    fsrs,
    now,
    event_id: eventId,
    check_remaining: checkRemaining,
    spent_month_usd: spentMonth,
  }});
}}

const prelude = Array.isArray(loaded.prelude_outgoing) ? loaded.prelude_outgoing : [];
const outgoing = [...prelude, ...(turn.outgoing || [])];

return [{{ json: {{
  chat_id: chatId,
  user_id: userId,
  exam_set_id: (turn.state && turn.state.exam_set_id) || loaded.exam_set_id || null,
  training_id: loaded.training_id || (turn.state && turn.state._session_id) || null,
  train_op: handoff ? 'start' : 'step',
  outgoing,
  write_review: !!turn.write_review,
  review_row: turn.reviewRow || null,
  card_patch: turn.cardPatch || null,
  finished: !!turn.finished,
  duplicate: !!turn.duplicate,
  persist: turn.persist,
  scratch: turn.scratch,
  check_llm: turn.check_llm,
  flag_item_id: turn.flag_item_id || null,
  show_detail: turn.show_detail || null,
  also_stop_quiz: route.also_stop_quiz === true,
  stop_session_id: route.stop_session_id || null,
  callback_query_id: norm.callback_query_id || null,
}} }}];
""".strip()


# «Ошибка в вопросе» (migration 0011): runs after the session state is saved, only when the turn asked for it.
# No flag in this turn -> no row (alwaysOutputData -> one empty item). Missing migration -> soft error, the training goes on.
FLAG_ITEM_SQL = """SELECT f.ok AS flag_ok, f.reason AS flag_reason
FROM psy.flag_exam_item(NULLIF($1::text, '')::uuid, NULLIF($2::text, '')::uuid) f
WHERE NULLIF($1::text, '') IS NOT NULL AND NULLIF($2::text, '') IS NOT NULL;"""

# «Подробнее» (migration 0013): one call loads status/text and enqueues when needed (idempotent).
DETAIL_ITEM_SQL = """SELECT
  i.detail_status,
  i.detail_text,
  e.ok AS enqueue_ok,
  e.reason AS enqueue_reason,
  e.detail_status AS after_status
FROM psy.enqueue_exam_detail_item(NULLIF($1::text, '')::uuid, NULLIF($2::text, '')::uuid) e
LEFT JOIN psy.exam_items i ON i.id = NULLIF($2::text, '')::uuid
WHERE NULLIF($1::text, '') IS NOT NULL AND NULLIF($2::text, '') IS NOT NULL;"""


def exam_train_render_js() -> str:
    detail_wired = "true" if EXAM_DETAIL_WIRED else "false"
    return f"""
{load_exam_train_embed()}
const DETAIL_WIRED = {detail_wired};
// Inputs differ by path: IF — Train Check LLM (false) hands over the DB — Persist Exam Train row,
// IF — Train Check Skip hands over the train state, DB — Log Train Check Usage hands over a usage row.
// Only the state carries `outgoing`; otherwise read it from the check map (LLM path) or the train step.
let st = $input.first().json || {{}};
if (!Array.isArray(st.outgoing)) {{
  let src = null;
  try {{ const m = $('Run — Train Check Map').first(); src = m && m.json; }} catch (_e) {{ src = null; }}
  if (!src || !Array.isArray(src.outgoing)) src = $('Run — Exam Train Step').first().json;
  st = src || {{}};
}}
let list = Array.isArray(st.outgoing) ? st.outgoing : [];
list = filterDetailButtons(list, DETAIL_WIRED);
// «Ошибка в вопросе»: the reducer already said thanks; the DB result may turn that into a refusal (limit / not owner).
if (st.flag_item_id) {{
  let flagRow = null;
  try {{ const f = $('DB — Flag Exam Item').first(); flagRow = f && f.json; }} catch (_e) {{ flagRow = null; }}
  list = applyFlagResult(list, flagRow);
}}
// «Подробнее»: reducer returns effect only; load/enqueue result appends texts or a status line.
if (DETAIL_WIRED && st.show_detail && st.show_detail.item_id) {{
  let detailRow = null;
  try {{ const d = $('DB — Exam Detail Item').first(); detailRow = d && d.json; }} catch (_e) {{ detailRow = null; }}
  const to = {{ channel: 'telegram', external_chat_id: String(st.chat_id || '') }};
  list = applyDetailResult(list, to, detailRow);
}}
const rendered = renderOutgoing(list, st.chat_id, {{ reply_panel: st.finished ? 'main' : 'mode' }});
if (!rendered.length && st.chat_id && st.finished) {{
  return [{{ json: {{ chat_id: String(st.chat_id), out_text: 'Тренировка завершена.', keyboard: null, keyboard_variant: 'plain_main', kb_rows: 0 }} }}];
}}
return rendered.map((row) => ({{ json: row }}));
""".strip()


def build() -> str:
    quiz_lib = load_quiz_js()
    nodes: list[dict] = []
    connections: dict = {}

    nodes.append(
        sticky(
            "NOTE — Quiz",
            f"## {WF_NAME}\n`{WF_VER}`\nSelf-serve /start + workspaces/invites + /new (adapter → psy_09) + /exam (adapter → psy_11).\nНет LLM. Activate only this WF.",
            -400,
            200,
            420,
            220,
            4,
        )
    )
    nodes.append(tg_trigger(0, 300))
    nodes.append(code("Run — Normalize", NORMALIZE_JS, 240, 300))

    nodes.append(
        pg(
            "Load — User Session",
            """
SELECT
  ($1::bigint) AS telegram_user_id,
  u.id AS user_id,
  u.display_name,
  COALESCE(u.is_system_admin, false) AS is_system_admin,
  w.id AS workspace_id,
  (
    SELECT count(*)::int
    FROM psy.courses c
    WHERE c.workspace_id = w.id
  ) AS owned_courses_count,
  s.id AS session_id,
  s.status AS session_status,
  s.lecture_id AS session_lecture_id,
  s.question_ids AS session_question_ids,
  s.cursor AS session_cursor,
  s.current_question_id AS session_current_question_id,
  s.asked_at AS session_asked_at,
  s.correct_count AS session_correct_count,
  s.answered_count AS session_answered_count,
  s.miss_subtopics AS session_miss_subtopics,
  s.last_callback_id AS session_last_callback_id
FROM (SELECT 1) AS _
LEFT JOIN psy.users u ON u.telegram_user_id = $1::bigint
LEFT JOIN psy.workspaces w ON w.owner_user_id = u.id
LEFT JOIN LATERAL (
  SELECT *
  FROM psy.quiz_sessions qs
  WHERE qs.user_id = u.id
    AND qs.status IN ('picking_course','picking_lecture','active','awaiting_next')
  ORDER BY qs.created_at DESC
  LIMIT 1
) s ON TRUE;
""".strip(),
            480,
            300,
            query_replacement="={{ [$json.telegram_user_id] }}",
        )
    )

    # Adjacent load (not folded into Load — User Session): if psy.intake_sessions is missing
    # (0008 not applied yet) this node errors softly and the quiz path keeps working.
    intake_load = pg(
        "Load — Intake Session",
        """
SELECT
  i.id AS intake_session_id,
  i.step AS intake_step,
  i.expires_at AS intake_expires_at,
  (i.expires_at > now()) AS intake_open
FROM psy.intake_sessions i
WHERE i.user_id = NULLIF($1::text, '')::uuid
LIMIT 1;
""".strip(),
        600,
        300,
        query_replacement="={{ [$('Load — User Session').first().json.user_id || ''] }}",
    )
    intake_load["alwaysOutputData"] = True
    intake_load["onError"] = "continueRegularOutput"
    nodes.append(intake_load)

    # Exam rows (migration 0010). Same soft-fail contract: if psy.exam_* is absent the quiz path keeps working.
    exam_load = pg(
        "Load — Exam Session",
        """
SELECT
  e.id AS exam_session_id,
  e.step AS exam_step,
  e.expires_at AS exam_expires_at,
  (e.expires_at > now()) AS exam_open,
  e.data AS exam_data,
  t.id AS exam_training_id
FROM (SELECT 1) AS _
LEFT JOIN psy.exam_intake_sessions e ON e.user_id = NULLIF($1::text, '')::uuid
LEFT JOIN LATERAL (
  SELECT s.id
  FROM psy.exam_sessions s
  WHERE s.user_id = NULLIF($1::text, '')::uuid
    AND s.status IN ('active','awaiting_rating','awaiting_next')
  ORDER BY s.started_at DESC
  LIMIT 1
) t ON TRUE;
""".strip(),
        720,
        300,
        query_replacement="={{ [$('Load — User Session').first().json.user_id || ''] }}",
    )
    exam_load["alwaysOutputData"] = True
    exam_load["onError"] = "continueRegularOutput"
    nodes.append(exam_load)
    nodes.append(code("Run — Route", route_js(quiz_lib), 840, 300))

    cases = [
        "welcome",
        "help",
        "busy",
        "stop",
        "stop_idle",
        "ensure_user",
        "redeem_invite",
        "invite_pick",
        "invite_create",
        "invites_list",
        "invite_revoke",
        "pick_course",
        "pick_lecture",
        "start_quiz",
        "answer",
        "next",
        "stale",
        "noop",
        "lecture_intake",  # appended last: keeps existing output indices stable
        "exam_intake",
        "exam_train",
    ]
    nodes.append(switch_action(1080, 300, cases))

    # Shared simple replies. Telegram allows one reply_markup per message:
    # welcome, idle help and the «Не понял» fallback (also action=help) carry the sticky idle
    # reply panel themselves — no menu:* inline keyboard, it would duplicate the bottom bar.
    # busy uses the mode panel (session is open); stop_idle uses the idle panel.
    # menu:* callbacks also need answerCallbackQuery.
    y_simple = 0
    for i, action in enumerate(["welcome", "help", "busy", "stop_idle"]):
        if action == "help":
            send = tg_send(
                "Out — help",
                1520,
                y_simple + i * 120,
                text="={{ $json.out_text }}",
                chat_id="={{ $json.chat_id }}",
                panel="main",
            )
            nodes.append(
                iff(
                    "IF — Help Mode",
                    "={{ String($json.reply_panel || '') }}",
                    "mode",
                    1280,
                    y_simple + i * 120,
                    op="equals",
                )
            )
            mode_help = tg_send(
                "Out — help Mode",
                1520,
                y_simple + i * 120 - 80,
                text="={{ $json.out_text }}",
                chat_id="={{ $json.chat_id }}",
                panel="mode",
            )
            nodes.append(mode_help)
            nodes.append(send)
            link(connections, "Run — Switch Action", "IF — Help Mode", src_output=cases.index(action))
            link(connections, "IF — Help Mode", "Out — help Mode", src_output=0)
            link(connections, "IF — Help Mode", "Out — help", src_output=1)
        else:
            send = tg_send(
                f"Out — {action}",
                1280,
                y_simple + i * 120,
                text="={{ $json.out_text }}",
                chat_id="={{ $json.chat_id }}",
                panel="mode" if action == "busy" else "main",
            )
            nodes.append(send)
            link(connections, "Run — Switch Action", send["name"], src_output=cases.index(action))


    # Dismiss spinner when the user tapped menu:* (welcome/help/busy/stop_idle/stop).
    nodes.append(
        iff(
            "IF — Menu Has Callback",
            "={{ String($('Run — Normalize').first().json.menu_source || '') }}",
            "callback",
            1280,
            y_simple + 4 * 120,
            op="equals",
        )
    )
    nodes.append(tg_ack("Ack — Menu", 1520, y_simple + 4 * 120))
    for action in ("welcome", "help", "busy", "stop_idle", "stop"):
        link(
            connections,
            "Run — Switch Action",
            "IF — Menu Has Callback",
            src_output=cases.index(action),
        )
    link(connections, "IF — Menu Has Callback", "Ack — Menu", src_output=0)

    # stop: (exam training, soft-fail) -> quiz session -> reply. Both updates are guarded; either may be a no-op.
    nodes.append(
        pg(
            "DB — Stop Exam Session",
            """
UPDATE psy.exam_sessions
SET status = 'stopped', finished_at = now(), updated_at = now()
WHERE $2::boolean
  AND user_id = NULLIF($1::text, '')::uuid
  AND status IN ('active','awaiting_rating','awaiting_next')
RETURNING id;
""".strip(),
            1280,
            480,
            query_replacement=(
                "={{ [$('Run — Route').first().json.user_id || '', "
                "$('Run — Route').first().json.stop_exam === true] }}"
            ),
        )
    )
    nodes.append(
        pg(
            "DB — Stop Session",
            """
UPDATE psy.quiz_sessions
SET status = 'stopped', current_question_id = NULL, asked_at = NULL, updated_at = now()
WHERE id = NULLIF($1::text, '')::uuid
  AND user_id = $2::uuid
  AND status IN ('picking_course','picking_lecture','active','awaiting_next')
RETURNING id;
""".strip(),
            1520,
            560,
            query_replacement=(
                "={{ [$('Run — Route').first().json.stop_session_id || '', "
                "$('Run — Route').first().json.user_id] }}"
            ),
        )
    )
    nodes.append(
        tg_send(
            "Out — stop",
            1760,
            560,
            text="={{ $('Run — Route').first().json.out_text }}",
            chat_id="={{ $('Run — Route').first().json.chat_id }}",
        )
    )
    nodes.append(
        pg(
            "DB — Stop Intakes",
            """
WITH exam AS (
  DELETE FROM psy.exam_intake_sessions
  WHERE user_id = NULLIF($1::text, '')::uuid
    AND ($2::boolean OR $3::boolean)
  RETURNING id
), lec AS (
  DELETE FROM psy.intake_sessions
  WHERE user_id = NULLIF($1::text, '')::uuid
    AND $4::boolean
  RETURNING id
)
SELECT (SELECT count(*) FROM exam) AS exam_n, (SELECT count(*) FROM lec) AS lec_n;
""".strip(),
            1640,
            560,
            query_replacement=(
                "={{ [$('Run — Route').first().json.user_id || '', "
                "$('Run — Route').first().json.cancel_exam_intake === true, "
                "$('Run — Route').first().json.stop_exam === true, "
                "$('Run — Route').first().json.cancel_lecture_intake === true] }}"
            ),
        )
    )
    link(connections, "Run — Switch Action", "DB — Stop Exam Session", src_output=cases.index("stop"))
    link(connections, "DB — Stop Exam Session", "DB — Stop Session")
    link(connections, "DB — Stop Session", "DB — Stop Intakes")
    link(connections, "DB — Stop Intakes", "Out — stop")

    # ensure_user (+ optional redeem)
    nodes.append(
        pg(
            "DB — Ensure User",
            """
WITH ups AS (
  INSERT INTO psy.users (telegram_user_id, display_name)
  VALUES ($1::bigint, NULLIF(BTRIM($2::text), ''))
  ON CONFLICT (telegram_user_id) DO UPDATE
    SET telegram_user_id = EXCLUDED.telegram_user_id
  RETURNING id, display_name, (xmax = 0) AS is_new
),
ins_ws AS (
  INSERT INTO psy.workspaces (owner_user_id)
  SELECT id FROM ups
  ON CONFLICT (owner_user_id) DO NOTHING
  RETURNING id
),
resolved AS (
  SELECT
    ups.id AS user_id,
    ups.display_name,
    ups.is_new,
    COALESCE(
      (SELECT w.id FROM psy.workspaces w WHERE w.owner_user_id = ups.id LIMIT 1),
      (SELECT id FROM ins_ws LIMIT 1)
    ) AS workspace_id
  FROM ups
)
SELECT
  resolved.*,
  EXISTS (
    SELECT 1 FROM psy.courses c WHERE c.workspace_id = resolved.workspace_id
  ) AS owns_courses
FROM resolved;
""".strip(),
            1280,
            680,
            query_replacement=(
                "={{ [$json.telegram_user_id, $json.from_first_name || ''] }}"
            ),
        )
    )
    nodes.append(
        code(
            "Run — After Ensure",
            f"""
{quiz_lib}
const route = $('Run — Route').first().json;
const row = $input.first().json || {{}};
const isNew = row.is_new === true || row.is_new === 't' || row.is_new === true;
const ownsCourses = row.owns_courses === true || row.owns_courses === 't';
const inviteCode = route.invite_code || null;
return [{{ json: {{
  ...route,
  user_id: row.user_id || route.user_id,
  display_name: row.display_name || route.display_name,
  workspace_id: row.workspace_id || route.workspace_id,
  owned_courses_count: ownsCourses ? Math.max(1, Number(route.owned_courses_count || 0)) : 0,
  is_new: isNew,
  owns_courses: ownsCourses,
  invite_code: inviteCode,
  action: inviteCode ? 'redeem_invite' : 'welcome',
  out_text: inviteCode ? '' : welcomeText({{ isNew, ownsCourses }}),
  keyboard: null,
}} }}];
""",
            1520,
            680,
        )
    )
    nodes.append(
        iff(
            "IF — Ensure Has Invite",
            "={{ String($json.invite_code || '') }}",
            "",
            1640,
            680,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send(
            "Out — Ensure Welcome",
            1880,
            560,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    link(connections, "Run — Switch Action", "DB — Ensure User", src_output=cases.index("ensure_user"))
    link(connections, "DB — Ensure User", "Run — After Ensure")
    link(connections, "Run — After Ensure", "IF — Ensure Has Invite")
    link(connections, "IF — Ensure Has Invite", "DB — Redeem Invite", src_output=0)
    link(connections, "IF — Ensure Has Invite", "Out — Ensure Welcome", src_output=1)

    # redeem_invite
    nodes.append(
        pg(
            "DB — Redeem Invite",
            """
WITH params AS (
  SELECT
    $1::uuid AS user_id,
    encode(sha256(convert_to($2::text, 'UTF8')), 'hex') AS code_hash
),
inv AS (
  SELECT i.*
  FROM psy.invites i
  JOIN params p ON i.code_hash = p.code_hash
),
already AS (
  SELECT
    inv.id AS invite_id,
    inv.course_id,
    c.title AS course_title
  FROM inv
  JOIN params p ON TRUE
  JOIN psy.courses c ON c.id = inv.course_id
  JOIN psy.workspaces w ON w.id = c.workspace_id
  WHERE w.owner_user_id = p.user_id
     OR EXISTS (
       SELECT 1 FROM psy.course_members cm
       WHERE cm.course_id = inv.course_id AND cm.user_id = p.user_id
     )
),
mem AS (
  INSERT INTO psy.course_members (course_id, user_id, role, invite_id)
  SELECT inv.course_id, p.user_id, 'student', inv.id
  FROM inv
  CROSS JOIN params p
  WHERE inv.revoked_at IS NULL
    AND (inv.expires_at IS NULL OR inv.expires_at > now())
    AND (inv.max_uses IS NULL OR inv.uses_count < inv.max_uses)
    AND NOT EXISTS (SELECT 1 FROM already)
  ON CONFLICT (course_id, user_id) DO NOTHING
  RETURNING course_id, invite_id
),
bump AS (
  UPDATE psy.invites i
  SET uses_count = i.uses_count + 1
  FROM mem
  WHERE i.id = mem.invite_id
  RETURNING i.id
)
SELECT
  (already.invite_id IS NOT NULL OR mem.course_id IS NOT NULL) AS ok,
  (already.invite_id IS NOT NULL) AS already_member,
  (mem.course_id IS NOT NULL) AS redeemed,
  COALESCE(already.course_id, mem.course_id, inv.course_id) AS course_id,
  COALESCE(already.course_title, c.title) AS course_title,
  inv.id AS invite_id,
  inv.revoked_at,
  inv.expires_at,
  inv.max_uses,
  inv.uses_count,
  (inv.id IS NULL) AS missing
FROM params
LEFT JOIN inv ON TRUE
LEFT JOIN already ON TRUE
LEFT JOIN mem ON TRUE
LEFT JOIN psy.courses c ON c.id = COALESCE(mem.course_id, inv.course_id);
""".strip(),
            1760,
            780,
            query_replacement=(
                "={{ ["
                "($json.user_id || $('Run — Route').item.json.user_id), "
                "($json.invite_code || $('Run — Route').item.json.invite_code)"
                "] }}"
            ),
        )
    )
    nodes.append(
        code(
            "Run — Format Redeem",
            f"""
{quiz_lib}
const route = $('Run — Route').first().json;
const ensured = (() => {{
  try {{ return $('Run — After Ensure').first().json; }} catch (_e) {{ return null; }}
}})();
const base = ensured && ensured.user_id ? ensured : route;
const row = $input.first().json || {{}};
let out_text;
if (row.ok === true || row.ok === 't') {{
  out_text = welcomeText({{
    joinedCourse: true,
    courseTitle: row.course_title || '',
  }});
}} else if (row.missing === true || row.missing === 't' || !row.invite_id) {{
  out_text = inviteRefusalText('not_found');
}} else {{
  out_text = inviteRefusalText(inviteRefusal({{
    id: row.invite_id,
    revoked_at: row.revoked_at,
    expires_at: row.expires_at,
    max_uses: row.max_uses,
    uses_count: row.uses_count,
  }}) || 'not_found');
}}
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text,
  keyboard: null,
}} }}];
""",
            2000,
            780,
        )
    )
    nodes.append(
        tg_send(
            "Out — Redeem",
            2240,
            780,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    link(connections, "Run — Switch Action", "DB — Redeem Invite", src_output=cases.index("redeem_invite"))
    link(connections, "DB — Redeem Invite", "Run — Format Redeem")
    link(connections, "Run — Format Redeem", "Out — Redeem")

    # /invite — pick owned course
    nodes.append(
        pg(
            "Load — Owned Courses",
            """
SELECT c.id, c.title
FROM psy.courses c
JOIN psy.workspaces w ON w.id = c.workspace_id
WHERE w.owner_user_id = $1::uuid
ORDER BY c.title;
""".strip(),
            1280,
            900,
            query_replacement="={{ [$json.user_id] }}",
        )
    )
    nodes.append(
        code(
            "Run — Format Invite Courses",
            f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const courses = items.map((i) => i.json).filter((r) => r.id);
if (!courses.length) {{
  return [{{ json: {{
    ...base,
    action: 'reply',
    out_text: 'У вас пока нет своих курсов.',
    keyboard: null,
    kb_rows: 0,
  }} }}];
}}
const built = buildInviteCoursesPage(courses, base.invite_course_offset || 0);
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text: built.out_text,
  keyboard: built.keyboard,
  kb_rows: built.kb_rows,
  nav_variant: built.nav_variant || 'none',
  has_nav: !!built.has_nav,
  items_on_page: built.items_on_page || 0,
  keyboard_variant: built.keyboard_variant || '0/none',
}} }}];
""",
            1520,
            900,
        )
    )
    nodes.append(
        iff(
            "IF — Has Invite Courses",
            "={{ String($json.kb_rows || 0) }}",
            "0",
            1640,
            900,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send(
            "Out — No Invite Courses",
            1760,
            820,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    append_keyboard_variant_outs(
        nodes,
        connections,
        prefix="Invite Courses",
        page_size=COURSE_PAGE_SIZE,
        x=1760,
        y=900,
        switch_from="IF — Has Invite Courses",
        switch_src_output=0,
    )
    nodes.append(tg_ack("Ack — Invite Courses", 2000, 980))
    link(connections, "Run — Switch Action", "Load — Owned Courses", src_output=cases.index("invite_pick"))
    link(connections, "Load — Owned Courses", "Run — Format Invite Courses")
    link(connections, "Run — Format Invite Courses", "IF — Has Invite Courses")
    link(connections, "IF — Has Invite Courses", "Out — No Invite Courses", src_output=1)
    link(connections, "Run — Format Invite Courses", "Ack — Invite Courses")

    # create invite (plaintext code returned once; not logged elsewhere)
    nodes.append(
        pg(
            "DB — Create Invite",
            """
WITH gen AS (
  SELECT replace(gen_random_uuid()::text, '-', '') AS code
),
owned AS (
  SELECT c.id, c.title
  FROM psy.courses c
  JOIN psy.workspaces w ON w.id = c.workspace_id
  WHERE c.id = $1::uuid AND w.owner_user_id = $2::uuid
),
ins AS (
  INSERT INTO psy.invites (course_id, created_by, code_hash, expires_at)
  SELECT owned.id, $2::uuid, encode(sha256(convert_to(gen.code, 'UTF8')), 'hex'), now() + interval '30 days'
  FROM owned
  CROSS JOIN gen
  RETURNING id, course_id, expires_at, uses_count, max_uses
)
SELECT
  ins.id AS invite_id,
  ins.course_id,
  owned.title AS course_title,
  ins.expires_at,
  gen.code AS invite_code
FROM ins
JOIN owned ON owned.id = ins.course_id
CROSS JOIN gen;
""".strip(),
            1280,
            1060,
            query_replacement="={{ [$json.course_id, $json.user_id] }}",
        )
    )
    nodes.append(
        code(
            "Run — Format Invite Link",
            f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const row = $input.first().json || {{}};
const code = row.invite_code || '';
const link = buildInviteLink('{BOT_USERNAME}', code);
let out_text;
if (!link) {{
  out_text = 'Не удалось создать приглашение. Проверьте, что курс ваш, и попробуйте ещё раз.';
}} else {{
  out_text = 'Ссылка-приглашение (сохраните, повторно не покажу):\\n' + link +
    '\\n\\nСрок: 30 дней. Участник открывает ссылку и пишет /start.';
}}
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text,
  keyboard: null,
}} }}];
""",
            1520,
            1060,
        )
    )
    nodes.append(
        tg_send(
            "Out — Invite Link",
            1760,
            1060,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    nodes.append(tg_ack("Ack — Invite Create", 1760, 1140))
    link(connections, "Run — Switch Action", "DB — Create Invite", src_output=cases.index("invite_create"))
    link(connections, "DB — Create Invite", "Run — Format Invite Link")
    link(connections, "Run — Format Invite Link", "Out — Invite Link")
    link(connections, "Run — Format Invite Link", "Ack — Invite Create")

    # /invites list + revoke
    nodes.append(
        pg(
            "Load — Invites",
            """
SELECT
  i.id,
  i.uses_count,
  i.max_uses,
  i.expires_at,
  c.title AS course_title
FROM psy.invites i
JOIN psy.courses c ON c.id = i.course_id
JOIN psy.workspaces w ON w.id = c.workspace_id
WHERE w.owner_user_id = $1::uuid
  AND i.revoked_at IS NULL
  AND (i.expires_at IS NULL OR i.expires_at > now())
  AND (i.max_uses IS NULL OR i.uses_count < i.max_uses)
ORDER BY i.created_at DESC;
""".strip(),
            1280,
            1220,
            query_replacement="={{ [$json.user_id] }}",
        )
    )
    nodes.append(
        code(
            "Run — Format Invites",
            f"""
{quiz_lib}
const base = $('Run — Route').first().json;
const invites = items.map((i) => i.json).filter((r) => r.id);
if (!invites.length) {{
  return [{{ json: {{
    ...base,
    action: 'reply',
    out_text: 'Активных приглашений нет. Создайте: /invite',
    keyboard: null,
    kb_rows: 0,
  }} }}];
}}
const built = buildInvitesListPage(invites, base.invites_offset || 0);
return [{{ json: {{
  ...base,
  action: 'reply',
  out_text: built.out_text,
  keyboard: built.keyboard,
  kb_rows: built.kb_rows,
  nav_variant: built.nav_variant || 'none',
  has_nav: !!built.has_nav,
  items_on_page: built.items_on_page || 0,
  keyboard_variant: built.keyboard_variant || '0/none',
}} }}];
""",
            1520,
            1220,
        )
    )
    nodes.append(
        iff(
            "IF — Has Invites Kb",
            "={{ String($json.kb_rows || 0) }}",
            "0",
            1640,
            1220,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send(
            "Out — Invites Text",
            1760,
            1160,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    append_keyboard_variant_outs(
        nodes,
        connections,
        prefix="Invites",
        page_size=LECTURE_PAGE_SIZE,
        x=1760,
        y=1220,
        switch_from="IF — Has Invites Kb",
        switch_src_output=0,
    )
    nodes.append(tg_ack("Ack — Invites", 2000, 1300))
    link(connections, "Run — Switch Action", "Load — Invites", src_output=cases.index("invites_list"))
    link(connections, "Load — Invites", "Run — Format Invites")
    link(connections, "Run — Format Invites", "IF — Has Invites Kb")
    link(connections, "IF — Has Invites Kb", "Out — Invites Text", src_output=1)
    link(connections, "Run — Format Invites", "Ack — Invites")

    nodes.append(
        pg(
            "DB — Revoke Invite",
            """
UPDATE psy.invites i
SET revoked_at = now()
FROM psy.courses c
JOIN psy.workspaces w ON w.id = c.workspace_id
WHERE i.id = $1::uuid
  AND i.course_id = c.id
  AND w.owner_user_id = $2::uuid
  AND i.revoked_at IS NULL
RETURNING i.id;
""".strip(),
            1280,
            1380,
            query_replacement="={{ [$json.invite_id, $json.user_id] }}",
        )
    )
    nodes.append(
        code(
            "Run — Format Revoke",
            """
const base = $('Run — Route').first().json;
const row = $input.first().json || {};
const ok = !!(row.id || row.invite_id);
return [{ json: {
  ...base,
  action: 'reply',
  out_text: ok ? 'Приглашение отозвано.' : 'Не удалось отозвать (нет доступа или уже отозвано).',
  keyboard: null,
}}];
""",
            1520,
            1380,
        )
    )
    nodes.append(
        tg_send(
            "Out — Revoke",
            1760,
            1380,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    nodes.append(tg_ack("Ack — Revoke", 1760, 1460))
    link(connections, "Run — Switch Action", "DB — Revoke Invite", src_output=cases.index("invite_revoke"))
    link(connections, "DB — Revoke Invite", "Run — Format Revoke")
    link(connections, "Run — Format Revoke", "Out — Revoke")
    link(connections, "Run — Format Revoke", "Ack — Revoke")

    # pick_course
    nodes.append(
        pg(
            "Load — Courses",
            """
SELECT c.id, c.title
FROM psy.courses c
WHERE (
  c.workspace_id IN (SELECT w.id FROM psy.workspaces w WHERE w.owner_user_id = $1::uuid)
  OR EXISTS (
    SELECT 1 FROM psy.course_members cm
    WHERE cm.course_id = c.id AND cm.user_id = $1::uuid
  )
)
AND EXISTS (
  SELECT 1 FROM psy.lectures l
  WHERE l.course_id = c.id AND l.status = 'questions_ready'
)
ORDER BY c.title;
""".strip(),
            1280,
            1560,
            query_replacement="={{ [$json.user_id] }}",
        )
    )
    nodes.append(code("Run — Format Courses", format_courses_js(quiz_lib), 1520, 1000))
    # Empty list → plain text; otherwise keyboard_variant → fixed Telegram keyboards.
    nodes.append(
        iff(
            "IF — Has Courses",
            "={{ String($json.kb_rows || 0) }}",
            "0",
            1640,
            1000,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send(
            "Out — No Courses",
            1760,
            880,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    append_keyboard_variant_outs(
        nodes,
        connections,
        prefix="Courses",
        page_size=COURSE_PAGE_SIZE,
        x=1760,
        y=1000,
        switch_from="IF — Has Courses",
        switch_src_output=0,
    )
    nodes.append(tg_ack("Ack — Courses", 2000, 1120))
    link(connections, "Run — Switch Action", "Load — Courses", src_output=cases.index("pick_course"))
    link(connections, "Load — Courses", "Run — Format Courses")
    link(connections, "Run — Format Courses", "IF — Has Courses")
    link(connections, "IF — Has Courses", "Out — No Courses", src_output=1)
    link(connections, "Run — Format Courses", "Ack — Courses")

    # pick_lecture
    nodes.append(
        pg(
            "Load — Lectures",
            """
SELECT l.id, l.title, l.source_meta, l.status
FROM psy.lectures l
JOIN psy.courses c ON c.id = l.course_id
WHERE l.course_id = $1::uuid
  AND l.status = 'questions_ready'
  AND (
    c.workspace_id IN (SELECT w.id FROM psy.workspaces w WHERE w.owner_user_id = $2::uuid)
    OR EXISTS (
      SELECT 1 FROM psy.course_members cm
      WHERE cm.course_id = c.id AND cm.user_id = $2::uuid
    )
  )
ORDER BY COALESCE(l.source_meta #>> '{drive,folder_path,0}', l.title, l.id::text);
""".strip(),
            1280,
            1700,
            query_replacement="={{ [$json.course_id, $json.user_id] }}",
        )
    )
    nodes.append(code("Run — Format Lectures", format_lectures_js(quiz_lib), 1520, 1240))
    nodes.append(
        iff(
            "IF — Has Lectures",
            "={{ String($json.kb_rows || 0) }}",
            "0",
            1640,
            1240,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send(
            "Out — No Lectures",
            1760,
            1160,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    append_keyboard_variant_outs(
        nodes,
        connections,
        prefix="Lectures",
        page_size=LECTURE_PAGE_SIZE,
        x=1760,
        y=1240,
        switch_from="IF — Has Lectures",
        switch_src_output=0,
    )
    nodes.append(tg_ack("Ack — Lectures", 2000, 1360))
    link(connections, "Run — Switch Action", "Load — Lectures", src_output=cases.index("pick_lecture"))
    link(connections, "Load — Lectures", "Run — Format Lectures")
    link(connections, "Run — Format Lectures", "IF — Has Lectures")
    link(connections, "IF — Has Lectures", "Out — No Lectures", src_output=1)
    link(connections, "Run — Format Lectures", "Ack — Lectures")

    # start_quiz
    nodes.append(
        pg(
            "Load — Candidates",
            """
SELECT
  q.id,
  q.subtopic_id,
  s.title AS subtopic_title,
  s.ordinal AS subtopic_ord,
  q.stem,
  q.choice_a, q.choice_b, q.choice_c, q.choice_d,
  q.correct_choice,
  q.explanation,
  q.choice_explanations,
  q.source_kind,
  q.thesis,
  q.term_id,
  gt.canonical AS term_canonical,
  gt.definition AS term_definition,
  EXISTS (
    SELECT 1
    FROM psy.cards c
    JOIN psy.reviews r ON r.card_id = c.id
    WHERE c.user_id = $2::uuid AND c.question_id = q.id
  ) AS answered_before
FROM psy.questions q
JOIN psy.subtopics s ON s.id = q.subtopic_id
LEFT JOIN psy.glossary_terms gt ON gt.id = q.term_id
WHERE q.lecture_id = $1::uuid
  AND q.superseded_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM psy.lectures lec
    JOIN psy.courses c ON c.id = lec.course_id
    WHERE lec.id = q.lecture_id
      AND (
        c.workspace_id IN (SELECT w.id FROM psy.workspaces w WHERE w.owner_user_id = $2::uuid)
        OR EXISTS (
          SELECT 1 FROM psy.course_members cm
          WHERE cm.course_id = c.id AND cm.user_id = $2::uuid
        )
      )
  )
ORDER BY s.ordinal, q.ordinal_in_subtopic NULLS LAST, q.created_at;
""".strip(),
            1280,
            1860,
            query_replacement="={{ [$json.lecture_id, $json.user_id] }}",
        )
    )
    nodes.append(code("Run — Select Questions", start_quiz_js(quiz_lib), 1520, 1560))
    nodes.append(
        iff(
            "IF — Has Questions",
            "={{ String($json.skip_insert) }}",
            "true",
            1640,
            1480,
            op="notEquals",
        )
    )
    nodes.append(
        pg(
            "DB — Insert Session",
            """
WITH closed AS (
  UPDATE psy.quiz_sessions
  SET status = 'stopped', updated_at = now()
  WHERE user_id = $1::uuid
    AND status IN ('picking_course','picking_lecture','active','awaiting_next')
  RETURNING id
)
INSERT INTO psy.quiz_sessions (
  user_id, lecture_id, status, question_ids, cursor,
  current_question_id, asked_at, telegram_chat_id, last_callback_id
) VALUES (
  $1::uuid,
  $2::uuid,
  'active',
  (
    SELECT COALESCE(array_agg(value::uuid), '{}'::uuid[])
    FROM jsonb_array_elements_text($3::jsonb) AS value
  ),
  0,
  $4::uuid,
  now(),
  $5::bigint,
  NULLIF($6::text, '')
)
RETURNING id;
""".strip(),
            1760,
            1560,
            query_replacement=(
                "={{ [$json.user_id, $json.lecture_id, $json.question_ids_json, "
                "$json.first_question.id, $json.chat_id, "
                "$('Run — Normalize').item.json.callback_query_id || ''] }}"
            ),
        )
    )
    nodes.append(code("Run — After Insert", after_insert_js(quiz_lib), 2000, 1560))
    nodes.append(
        tg_send_markup(
            "Out — First Question",
            2240,
            1560,
            item_expr="$json",
            n_rows=1,
            cols=4,
        )
    )
    nodes.append(tg_ack("Ack — Start", 2240, 1680))
    nodes.append(
        tg_send(
            "Out — No Questions",
            1880,
            1400,
            text="={{ $json.out_text }}",
            chat_id="={{ $json.chat_id }}",
        )
    )
    link(connections, "Run — Switch Action", "Load — Candidates", src_output=cases.index("start_quiz"))
    link(connections, "Load — Candidates", "Run — Select Questions")
    link(connections, "Run — Select Questions", "IF — Has Questions")
    link(connections, "IF — Has Questions", "DB — Insert Session", src_output=0)
    link(connections, "IF — Has Questions", "Out — No Questions", src_output=1)
    link(connections, "DB — Insert Session", "Run — After Insert")
    link(connections, "Run — After Insert", "Out — First Question")
    link(connections, "Run — After Insert", "Ack — Start")

    # answer branch
    nodes.append(
        pg(
            "Load — Current Question",
            """
SELECT
  q.id,
  q.subtopic_id,
  s.title AS subtopic_title,
  q.stem,
  q.choice_a, q.choice_b, q.choice_c, q.choice_d,
  q.correct_choice,
  q.explanation,
  q.choice_explanations,
  q.source_kind,
  q.thesis,
  q.term_id,
  gt.canonical AS term_canonical,
  gt.definition AS term_definition
FROM psy.questions q
JOIN psy.subtopics s ON s.id = q.subtopic_id
LEFT JOIN psy.glossary_terms gt ON gt.id = q.term_id
WHERE q.id = $1::uuid;
""".strip(),
            1280,
            1880,
            query_replacement="={{ [$json.session.current_question_id] }}",
        )
    )
    nodes.append(code("Run — Grade Answer", grade_answer_js(quiz_lib), 1520, 1880))
    nodes.append(
        pg(
            "DB — Write Answer",
            """
WITH sess AS (
  UPDATE psy.quiz_sessions
  SET
    status = 'awaiting_next',
    correct_count = $3::int,
    answered_count = $4::int,
    miss_subtopics = (
      SELECT COALESCE(array_agg(value), '{}'::text[])
      FROM jsonb_array_elements_text($5::jsonb) AS value
    ),
    last_callback_id = NULLIF($6::text, ''),
    updated_at = now()
  WHERE id = $1::uuid
    AND user_id = $2::uuid
    AND status = 'active'
  RETURNING id
),
card AS (
  INSERT INTO psy.cards (user_id, question_id, term_id, last_review_at, reps)
  SELECT $2::uuid, $7::uuid, NULLIF($8::text, '')::uuid, now(), 1
  FROM sess
  ON CONFLICT (user_id, question_id) DO UPDATE
    SET last_review_at = now(),
        reps = psy.cards.reps + 1
  RETURNING id
)
INSERT INTO psy.reviews (
  card_id, user_id, rating, correct, chosen_choice, channel, response_ms, session_id
)
SELECT
  card.id,
  $2::uuid,
  $9::smallint,
  $10::boolean,
  $11::char,
  'telegram',
  NULLIF($12::text, '')::int,
  $1::uuid
FROM card
RETURNING id;
""".strip(),
            1760,
            1880,
            query_replacement=(
                "={{ [$json.session.id, $json.user_id, $json.correct_count, $json.answered_count, "
                "$json.miss_subtopics_json, $('Run — Normalize').item.json.callback_query_id || '', "
                "$json.question_id, $json.term_id || '', $json.rating, $json.correct, "
                "$json.chosen, $json.response_ms == null ? '' : String($json.response_ms)] }}"
            ),
        )
    )
    nodes.append(
        tg_send_markup(
            "Out — Feedback",
            2000,
            1880,
            item_expr="$('Run — Grade Answer').item.json",
            n_rows=1,
            cols=1,
        )
    )
    nodes.append(tg_ack("Ack — Answer", 2000, 2000))
    link(connections, "Run — Switch Action", "Load — Current Question", src_output=cases.index("answer"))
    link(connections, "Load — Current Question", "Run — Grade Answer")
    link(connections, "Run — Grade Answer", "DB — Write Answer")
    link(connections, "DB — Write Answer", "Out — Feedback")
    link(connections, "DB — Write Answer", "Ack — Answer")

    # next branch
    nodes.append(
        pg(
            "Load — Next Question",
            """
SELECT
  q.id,
  q.subtopic_id,
  s.title AS subtopic_title,
  q.stem,
  q.choice_a, q.choice_b, q.choice_c, q.choice_d,
  q.correct_choice,
  q.explanation,
  q.choice_explanations,
  q.source_kind,
  q.thesis,
  q.term_id,
  gt.canonical AS term_canonical,
  gt.definition AS term_definition
FROM psy.quiz_sessions qs
JOIN LATERAL (
  SELECT (qs.question_ids)[qs.cursor + 2] AS qid
) nxt ON TRUE
LEFT JOIN psy.questions q ON q.id = nxt.qid
LEFT JOIN psy.subtopics s ON s.id = q.subtopic_id
LEFT JOIN psy.glossary_terms gt ON gt.id = q.term_id
WHERE qs.id = $1::uuid AND qs.user_id = $2::uuid;
""".strip(),
            1280,
            2200,
            query_replacement="={{ [$json.session.id, $json.user_id] }}",
        )
    )
    nodes.append(code("Run — Next Step", next_js(quiz_lib), 1520, 2200))
    nodes.append(
        pg(
            "DB — Advance Or Finish",
            """
UPDATE psy.quiz_sessions
SET
  cursor = $3::int,
  current_question_id = NULLIF($4::text, '')::uuid,
  asked_at = CASE WHEN NULLIF($4::text, '') IS NULL THEN NULL ELSE now() END,
  status = CASE WHEN NULLIF($4::text, '') IS NULL THEN 'completed' ELSE 'active' END,
  last_callback_id = NULLIF($5::text, ''),
  updated_at = now()
WHERE id = $1::uuid
  AND user_id = $2::uuid
  AND status = 'awaiting_next'
RETURNING id, status;
""".strip(),
            1760,
            2200,
            query_replacement=(
                "={{ [$json.session.id, $json.user_id, $json.next_cursor, "
                "$json.next_question_id || '', "
                "$('Run — Normalize').item.json.callback_query_id || ''] }}"
            ),
        )
    )
    nodes.append(
        iff(
            "IF — Next Has Keyboard",
            "={{ String($('Run — Next Step').item.json.keyboard && $('Run — Next Step').item.json.keyboard.inline_keyboard ? $('Run — Next Step').item.json.keyboard.inline_keyboard.length : 0) }}",
            "0",
            1880,
            2200,
            op="notEquals",
        )
    )
    nodes.append(
        tg_send_markup(
            "Out — Next Question",
            2000,
            2200,
            item_expr="$('Run — Next Step').item.json",
            n_rows=1,
            cols=4,
        )
    )
    nodes.append(
        tg_send(
            "Out — Summary",
            2000,
            2320,
            text="={{ $('Run — Next Step').item.json.out_text }}",
            chat_id="={{ $('Run — Next Step').item.json.chat_id }}",
        )
    )
    nodes.append(tg_ack("Ack — Next", 2000, 2440))
    link(connections, "Run — Switch Action", "Load — Next Question", src_output=cases.index("next"))
    link(connections, "Load — Next Question", "Run — Next Step")
    link(connections, "Run — Next Step", "DB — Advance Or Finish")
    link(connections, "DB — Advance Or Finish", "IF — Next Has Keyboard")
    link(connections, "IF — Next Has Keyboard", "Out — Next Question", src_output=0)
    link(connections, "IF — Next Has Keyboard", "Out — Summary", src_output=1)
    link(connections, "DB — Advance Or Finish", "Ack — Next")

    # stale / noop — only ack callback if present
    nodes.append(tg_ack("Ack — Stale", 1280, 2480))
    nodes.append(tg_ack("Ack — Noop", 1280, 2600))
    link(connections, "Run — Switch Action", "Ack — Stale", src_output=cases.index("stale"))
    link(connections, "Run — Switch Action", "Ack — Noop", src_output=cases.index("noop"))

    # lecture_intake (/new, /cancel, /status, new:* buttons, text/file while intake is open) -> psy_09
    psy_09_id = read_psy_09_id()
    y0 = 2800
    nodes.append(
        sticky(
            "NOTE — Lecture intake",
            "## /new adapter\nRun — Route -> `lecture_intake` -> (optional Worker push-file; text files then whisper extract-text) -> "
            "Execute psy_09_lecture_core (wait) -> Render -> Out.\n"
            "psy_09 id from `psy_09_lecture_core.id` (`local` until first import).\n"
            "Media + PDF/DOCX: upload to inbox/ (core calls /source/extract-text). "
            ".txt/.md: decoded to text event (never extract/ffmpeg).",
            1200,
            y0 - 260,
            900,
            200,
            4,
        )
    )
    # Answer callback only when present (messages must not call answerCallbackQuery).
    # For «Начать» (new:ok) include a short toast so the spinner stops with feedback
    # even before Exec — psy_09 finishes confirm.
    nodes.append(
        iff(
            "IF — Intake Has Callback",
            "={{ String($('Run — Normalize').first().json.callback_query_id || '') }}",
            "",
            1280,
            y0 - 60,
            op="notEquals",
        )
    )
    ack_intake = tg_ack("Ack — Intake", 1520, y0 - 60)
    ack_intake["parameters"]["queryId"] = "={{ $('Run — Normalize').first().json.callback_query_id }}"
    ack_intake["parameters"]["additionalFields"] = {
        "text": (
            "={{ $('Run — Normalize').first().json.callback_data === 'new:ok' "
            "? 'Ставлю лекцию в очередь…' : '' }}"
        ),
    }
    nodes.append(ack_intake)
    nodes.append(
        iff(
            "IF — Intake Needs Download",
            "={{ String($json.intake_download) }}",
            "true",
            1280,
            y0,
            op="equals",
        )
    )
    nodes.append(http_push_file("HTTP — Worker Push File", 1520, y0))
    nodes.append(
        iff(
            "IF — Intake File Is Text",
            "={{ String($('Run — Route').first().json.intake_is_text) }}",
            "true",
            1760,
            y0,
            op="equals",
        )
    )
    nodes.append(code("Run — Intake Decode Text", INTAKE_DECODE_TEXT_JS, 2240, y0 - 80))
    nodes.append(http_extract_text("HTTP — Whisper Extract Text", 2000, y0 - 80))
    nodes.append(code("Run — Intake Attach Inbox", INTAKE_ATTACH_INBOX_JS, 2240, y0 + 100))
    nodes.append(code("Run — Intake Direct", INTAKE_DIRECT_JS, 1520, y0 + 260))
    nodes.append(
        iff(
            "IF — Intake Skip Core",
            "={{ String($json.skip_exec) }}",
            "true",
            2480,
            y0,
            op="equals",
        )
    )
    nodes.append(exec_psy_09("Exec — psy_09 Lecture Core", psy_09_id, 2720, y0 + 120))
    nodes.append(code("Run — Intake Render", INTAKE_RENDER_JS, 2960, y0))
    link(connections, "Run — Switch Action", "IF — Intake Has Callback", src_output=cases.index("lecture_intake"))
    link(connections, "IF — Intake Has Callback", "Ack — Intake", src_output=0)
    link(connections, "Run — Switch Action", "IF — Intake Needs Download", src_output=cases.index("lecture_intake"))
    link(connections, "IF — Intake Needs Download", "HTTP — Worker Push File", src_output=0)
    link(connections, "IF — Intake Needs Download", "Run — Intake Direct", src_output=1)
    link(connections, "HTTP — Worker Push File", "IF — Intake File Is Text")
    link(connections, "IF — Intake File Is Text", "HTTP — Whisper Extract Text", src_output=0)
    link(connections, "HTTP — Whisper Extract Text", "Run — Intake Decode Text")
    link(connections, "IF — Intake File Is Text", "Run — Intake Attach Inbox", src_output=1)
    link(connections, "Run — Intake Decode Text", "IF — Intake Skip Core")
    link(connections, "Run — Intake Attach Inbox", "IF — Intake Skip Core")
    link(connections, "Run — Intake Direct", "IF — Intake Skip Core")
    # skip_exec=true → Render only (clear refuse, no psy_09 «Принимаю файл»)
    link(connections, "IF — Intake Skip Core", "Run — Intake Render", src_output=0)
    link(connections, "IF — Intake Skip Core", "Exec — psy_09 Lecture Core", src_output=1)
    link(connections, "Exec — psy_09 Lecture Core", "Run — Intake Render")
    append_intake_keyboard_outs(
        nodes, connections, x=3200, y=y0 - 200, switch_from="Run — Intake Render"
    )

    # exam_intake (/exam, /exam_status, exam:* intake buttons, text while the exam dialog is open) -> psy_11
    # When psy_11 returns start_training and EXAM_TRAINING_WIRED: hand off to the training branch.
    psy_11_id = read_psy_11_id()
    y1 = 5600
    nodes.append(
        sticky(
            "NOTE — Exam intake",
            "## /exam adapter\nRun — Route -> `exam_intake` -> Execute psy_11_exam_core (wait) -> Bridge.\n"
            "psy_11 id from `psy_11_exam_core.id` (`local` until first import).\n"
            "No download: a chat file is refused by the core (list = message text or public link).\n"
            f"Training wired={EXAM_TRAINING_WIRED}: start_training -> exam_train (exam_session + FSRS).",
            1200,
            y1 - 260,
            900,
            220,
            4,
        )
    )
    nodes.append(
        iff(
            "IF — Exam Has Callback",
            "={{ String($('Run — Normalize').first().json.callback_query_id || '') }}",
            "",
            1280,
            y1 - 60,
            op="notEquals",
        )
    )
    ack_exam = tg_ack("Ack — Exam", 1520, y1 - 60)
    ack_exam["parameters"]["queryId"] = "={{ $('Run — Normalize').first().json.callback_query_id }}"
    nodes.append(ack_exam)
    nodes.append(code("Run — Exam Direct", EXAM_DIRECT_JS, 1280, y1))
    nodes.append(exec_psy_09("Exec — psy_11 Exam Core", psy_11_id, 1520, y1))
    nodes.append(code("Run — Exam Bridge", EXAM_BRIDGE_JS, 1760, y1))
    nodes.append(
        iff(
            "IF — Exam Train Handoff",
            "={{ String($json.train_handoff) }}",
            "true",
            2000,
            y1,
            op="equals",
        )
    )
    link(connections, "Run — Switch Action", "IF — Exam Has Callback", src_output=cases.index("exam_intake"))
    link(connections, "IF — Exam Has Callback", "Ack — Exam", src_output=0)
    link(connections, "Run — Switch Action", "Run — Exam Direct", src_output=cases.index("exam_intake"))
    link(connections, "Run — Exam Direct", "Exec — psy_11 Exam Core")
    link(connections, "Exec — psy_11 Exam Core", "Run — Exam Bridge")
    link(connections, "Run — Exam Bridge", "IF — Exam Train Handoff")
    # false (no handoff) → intake keyboards. true → training load (wired below).
    _sw_name, exam_out_names = append_exam_keyboard_outs(
        nodes, connections, x=2240, y=y1 + 200, switch_from="IF — Exam Train Handoff"
    )
    # Handoff true → Load train; false → sequential loop → Exam Kb (not parallel outs).
    insert_sequential_loop(
        nodes, connections,
        loop_name="Run — Loop Exam Outs",
        producer="IF — Exam Train Handoff",
        switch="IF — Exam Kb",
        out_names=exam_out_names,
        x=2120, y=y1 + 200,
        skip_producer_link=True,
    )
    _rewire_exam_handoff(connections, false_target="Run — Loop Exam Outs")

    # ---- exam_train branch (start from handoff OR step from Route) ----
    y2 = 8200
    nodes.append(
        sticky(
            "NOTE — Exam training",
            "## exam_train\nLoad items/cards/session/scratch/quota → runTurn (exam_session + FSRS applyQuiz/review)\n"
            "→ optional write exam_cards/reviews → persist session + scratch → optional check_answer LLM\n"
            "→ render (splitText/HTML) → IF — Train Kb.\n"
            "Scratch: exam_intake_sessions.data.train=true (no new migration). LLM path wired, not called in this STOP.",
            1200,
            y2 - 260,
            1000,
            220,
            4,
        )
    )
    nodes.append(
        iff(
            "IF — Train Has Callback",
            "={{ String($('Run — Normalize').first().json.callback_query_id || '') }}",
            "",
            1280,
            y2 - 80,
            op="notEquals",
        )
    )
    ack_train = tg_ack("Ack — Train", 1520, y2 - 80)
    ack_train["parameters"]["queryId"] = "={{ $('Run — Normalize').first().json.callback_query_id }}"
    nodes.append(ack_train)

    train_load = pg(
        "Load — Exam Train Context",
        """
WITH u AS (
  SELECT NULLIF($1::text, '')::uuid AS user_id
),
params AS (
  SELECT
    u.user_id,
    NULLIF($2::text, '')::uuid AS exam_set_id_param,
    NULLIF($3::text, '') AS train_op
  FROM u
),
sess AS (
  SELECT s.*
  FROM psy.exam_sessions s, params p
  WHERE s.user_id = p.user_id
    AND s.status IN ('active','awaiting_rating','awaiting_next')
  ORDER BY s.started_at DESC
  LIMIT 1
),
set_id AS (
  SELECT COALESCE(
    (SELECT exam_set_id_param FROM params WHERE exam_set_id_param IS NOT NULL),
    (SELECT exam_set_id FROM sess)
  ) AS exam_set_id
),
ensured AS (
  INSERT INTO psy.exam_cards (user_id, exam_item_id)
  SELECT p.user_id, i.id
  FROM params p
  JOIN set_id z ON TRUE
  JOIN psy.exam_items i ON i.exam_set_id = z.exam_set_id
  WHERE p.user_id IS NOT NULL AND z.exam_set_id IS NOT NULL
    AND COALESCE(to_jsonb(i) ->> 'review_status', 'legacy') IN ('ok', 'fixed', 'own_words', 'legacy')
  ON CONFLICT (user_id, exam_item_id) DO NOTHING
  RETURNING id
),
items AS (
  SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.ordinal), '[]'::jsonb) AS items_json
  FROM (
    SELECT
      i.id AS item_id,
      i.ordinal,
      i.question_text,
      i.etalon,
      i.bullets,
      i.choice_a, i.choice_b, i.choice_c, i.choice_d,
      i.answer_key,
      i.explanation_simple,
      i.why_wrong,
      c.id AS card_id,
      c.state, c.stability, c.difficulty, c.due,
      c.last_review_at, c.reps, c.lapses, c.elapsed_days, c.scheduled_days
    FROM set_id z
    JOIN psy.exam_items i ON i.exam_set_id = z.exam_set_id
    LEFT JOIN psy.exam_cards c ON c.exam_item_id = i.id AND c.user_id = (SELECT user_id FROM params)
    -- hidden until the expert review decides: pending, needs_review (works before migration 0011 too: no column = legacy)
    WHERE COALESCE(to_jsonb(i) ->> 'review_status', 'legacy') IN ('ok', 'fixed', 'own_words', 'legacy')
    ORDER BY i.ordinal
  ) x
),
scratch AS (
  SELECT e.data AS scratch_data
  FROM psy.exam_intake_sessions e, params p
  WHERE e.user_id = p.user_id
  LIMIT 1
),
quota AS (
  SELECT psy.exam_check_answer_quota((SELECT user_id FROM params)) AS check_remaining
),
spent AS (
  SELECT COALESCE(SUM(u.cost_usd), 0)::float8 AS spent_month_usd
  FROM psy.llm_usage u
  WHERE u.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')
)
SELECT
  (SELECT user_id FROM params) AS user_id,
  (SELECT exam_set_id FROM set_id) AS exam_set_id,
  (SELECT train_op FROM params) AS train_op,
  (SELECT id FROM sess) AS training_id,
  (SELECT mode FROM sess) AS mode,
  (SELECT status FROM sess) AS status,
  (SELECT cursor FROM sess) AS cursor,
  (SELECT score_correct FROM sess) AS score_correct,
  (SELECT score_total FROM sess) AS score_total,
  (SELECT check_answer_used FROM sess) AS check_answer_used,
  (SELECT last_callback_id FROM sess) AS last_callback_id,
  (SELECT started_at FROM sess) AS started_at,
  (SELECT items_json FROM items) AS items_json,
  (SELECT scratch_data FROM scratch) AS scratch_data,
  (SELECT check_remaining FROM quota) AS check_remaining,
  (SELECT spent_month_usd FROM spent) AS spent_month_usd,
  (SELECT count(*) FROM ensured)::int AS cards_ensured
;
""".strip(),
        1280,
        y2,
        query_replacement=(
            "={{ ["
            "($json.user_id || $('Run — Route').first().json.user_id || ''), "
            "($json.exam_set_id || $('Run — Route').first().json.exam_set_id || ''), "
            "($json.train_op || $('Run — Route').first().json.train_op || 'step')"
            "] }}"
        ),
    )
    harden(train_load)
    nodes.append(train_load)

    # Merge handoff title/prelude into the loaded row before the Code step.
    merge_js = r"""
const loaded = $input.first().json || {};
const route = $('Run — Route').first().json;
let handoff = {};
try {
  const br = $('Run — Exam Bridge').first().json;
  if (br && br.train_handoff) handoff = br;
} catch (_e) {}
return [{ json: {
  ...loaded,
  train_op: handoff.train_op || route.train_op || loaded.train_op || 'step',
  train_handoff: !!handoff.train_handoff,
  title: handoff.title || loaded.title || null,
  prelude_outgoing: handoff.prelude_outgoing || [],
  chat_id: route.chat_id || handoff.chat_id || null,
  user_id: route.user_id || loaded.user_id || handoff.user_id || null,
  exam_set_id: handoff.exam_set_id || loaded.exam_set_id || route.exam_set_id || null,
}}];
""".strip()
    nodes.append(code("Run — Exam Train Merge", merge_js, 1520, y2))
    nodes.append(code("Run — Exam Train Step", exam_train_step_js(), 1760, y2))

    # Ensure session row on start
    nodes.append(
        pg(
            "DB — Ensure Exam Session",
            """
WITH closed AS (
  UPDATE psy.exam_sessions
  SET status = 'stopped', finished_at = now(), updated_at = now()
  WHERE $4::boolean
    AND user_id = NULLIF($1::text, '')::uuid
    AND status IN ('active','awaiting_rating','awaiting_next')
  RETURNING id
),
ins AS (
  INSERT INTO psy.exam_sessions (
    user_id, exam_set_id, mode, status, cursor, channel, external_chat_id, last_callback_id
  )
  SELECT
    NULLIF($1::text, '')::uuid,
    NULLIF($2::text, '')::uuid,
    'choose',
    'active',
    0,
    'telegram',
    NULLIF($3::text, ''),
    NULLIF($5::text, '')
  WHERE $4::boolean
    AND NULLIF($1::text, '') IS NOT NULL
    AND NULLIF($2::text, '') IS NOT NULL
  RETURNING id
)
SELECT COALESCE((SELECT id FROM ins), NULLIF($6::text, '')::uuid) AS training_id;
""".strip(),
            2000,
            y2,
            query_replacement=(
                "={{ ["
                "$json.user_id || '', "
                "$json.exam_set_id || '', "
                "String($json.chat_id || ''), "
                "$json.train_op === 'start', "
                "$json.callback_query_id || '', "
                "$json.training_id || ''"
                "] }}"
            ),
        )
    )

    nodes.append(
        iff(
            "IF — Train Write Review",
            "={{ String($('Run — Exam Train Step').first().json.write_review) }}",
            "true",
            2240,
            y2 - 100,
            op="equals",
        )
    )
    nodes.append(
        pg(
            "DB — Write Exam Review",
            """
WITH card AS (
  INSERT INTO psy.exam_cards (
    user_id, exam_item_id, state, stability, difficulty, due,
    last_review_at, reps, lapses, elapsed_days, scheduled_days
  )
  VALUES (
    NULLIF($1::text, '')::uuid,
    NULLIF($2::text, '')::uuid,
    COALESCE(NULLIF($3::text, '')::smallint, 0),
    NULLIF($4::text, '')::double precision,
    NULLIF($5::text, '')::double precision,
    COALESCE(NULLIF($6::text, '')::timestamptz, now()),
    NULLIF($7::text, '')::timestamptz,
    COALESCE(NULLIF($8::text, '')::int, 0),
    COALESCE(NULLIF($9::text, '')::int, 0),
    NULLIF($10::text, '')::double precision,
    NULLIF($11::text, '')::double precision
  )
  ON CONFLICT (user_id, exam_item_id) DO UPDATE SET
    state = EXCLUDED.state,
    stability = EXCLUDED.stability,
    difficulty = EXCLUDED.difficulty,
    due = EXCLUDED.due,
    last_review_at = EXCLUDED.last_review_at,
    reps = EXCLUDED.reps,
    lapses = EXCLUDED.lapses,
    elapsed_days = EXCLUDED.elapsed_days,
    scheduled_days = EXCLUDED.scheduled_days
  RETURNING id
)
INSERT INTO psy.exam_reviews (
  card_id, user_id, rating, correct, chosen_choice, channel,
  response_ms, session_id, check_answer_used
)
SELECT
  card.id,
  NULLIF($1::text, '')::uuid,
  $12::smallint,
  $13::boolean,
  NULLIF($14::text, '')::char,
  'telegram',
  NULLIF($15::text, '')::int,
  NULLIF($16::text, '')::uuid,
  false
FROM card
RETURNING id;
""".strip(),
            2480,
            y2 - 100,
            query_replacement=(
                "={{ (function(){"
                "const s=$('Run — Exam Train Step').first().json;"
                "const p=s.card_patch||{};"
                "const r=s.review_row||{};"
                "return ["
                "s.user_id||'',"
                "r.item_id||'',"
                "p.state==null?'':String(p.state),"
                "p.stability==null?'':String(p.stability),"
                "p.difficulty==null?'':String(p.difficulty),"
                "p.due||'',"
                "p.last_review_at||'',"
                "p.reps==null?'':String(p.reps),"
                "p.lapses==null?'':String(p.lapses),"
                "p.elapsed_days==null?'':String(p.elapsed_days),"
                "p.scheduled_days==null?'':String(p.scheduled_days),"
                "r.rating,"
                "!!r.correct,"
                "r.chosen_choice||'',"
                "r.response_ms==null?'':String(r.response_ms),"
                "s.training_id||''"
                "];})() }}"
            ),
        )
    )

    nodes.append(
        pg(
            "DB — Persist Exam Train",
            """
WITH sess AS (
  UPDATE psy.exam_sessions s
  SET
    status = CASE WHEN $3::boolean THEN 'done' ELSE COALESCE(NULLIF($4::text, ''), s.status) END,
    mode = COALESCE(NULLIF($5::text, ''), s.mode),
    cursor = COALESCE(NULLIF($6::text, '')::int, s.cursor),
    score_correct = COALESCE(NULLIF($7::text, '')::int, s.score_correct),
    score_total = COALESCE(NULLIF($8::text, '')::int, s.score_total),
    check_answer_used = COALESCE(NULLIF($9::text, '')::int, s.check_answer_used),
    last_callback_id = COALESCE(NULLIF($10::text, ''), s.last_callback_id),
    finished_at = CASE WHEN $3::boolean THEN now() ELSE s.finished_at END,
    updated_at = now()
  WHERE s.user_id = NULLIF($1::text, '')::uuid
    AND (
      s.id = NULLIF($2::text, '')::uuid
      OR (
        NULLIF($2::text, '') IS NULL
        AND s.status IN ('active','awaiting_rating','awaiting_next')
      )
    )
  RETURNING id, status
),
scratch_up AS (
  INSERT INTO psy.exam_intake_sessions (user_id, step, data, expires_at)
  SELECT
    NULLIF($1::text, '')::uuid,
    'pick_action',
    COALESCE($11::jsonb, '{"train":true}'::jsonb),
    now() + interval '120 minutes'
  WHERE NOT $3::boolean
    AND NULLIF($1::text, '') IS NOT NULL
    AND $11::text IS NOT NULL AND $11::text <> ''
  ON CONFLICT (user_id) DO UPDATE
    SET step = 'pick_action',
        data = EXCLUDED.data,
        expires_at = EXCLUDED.expires_at,
        updated_at = now()
  RETURNING id
),
scratch_del AS (
  DELETE FROM psy.exam_intake_sessions e
  WHERE $3::boolean
    AND e.user_id = NULLIF($1::text, '')::uuid
    AND (e.data ? 'train')
  RETURNING id
),
quiz_stop AS (
  UPDATE psy.quiz_sessions
  SET status = 'stopped', current_question_id = NULL, asked_at = NULL, updated_at = now()
  WHERE $12::boolean
    AND id = NULLIF($13::text, '')::uuid
    AND user_id = NULLIF($1::text, '')::uuid
    AND status IN ('picking_course','picking_lecture','active','awaiting_next')
  RETURNING id
)
SELECT
  (SELECT id FROM sess LIMIT 1) AS training_id,
  (SELECT status FROM sess LIMIT 1) AS status,
  (SELECT id FROM scratch_up LIMIT 1) AS scratch_id,
  (SELECT id FROM quiz_stop LIMIT 1) AS quiz_stopped;
""".strip(),
            2480,
            y2 + 80,
            query_replacement=(
                "={{ (function(){"
                "const s=$('Run — Exam Train Step').first().json;"
                "const p=s.persist||{};"
                "const ens=$('DB — Ensure Exam Session').first().json||{};"
                "const tid=ens.training_id||s.training_id||'';"
                "return ["
                "s.user_id||'',"
                "tid,"
                "!!s.finished,"
                "p.status||'',"
                "p.mode||'',"
                "p.cursor==null?'':String(p.cursor),"
                "p.score_correct==null?'':String(p.score_correct),"
                "p.score_total==null?'':String(p.score_total),"
                "p.check_answer_used==null?'':String(p.check_answer_used),"
                "s.callback_query_id||'',"
                "s.scratch?JSON.stringify(s.scratch):'',"
                "!!s.also_stop_quiz,"
                "s.stop_session_id||''"
                "];})() }}"
            ),
        )
    )

    # check_answer LLM path (wired; not invoked in this STOP — budget/consume nodes ready)
    nodes.append(
        iff(
            "IF — Train Check LLM",
            "={{ String(!!$('Run — Exam Train Step').first().json.check_llm) }}",
            "true",
            2720,
            y2 - 200,
            op="equals",
        )
    )
    nodes.append(
        pg(
            "DB — Consume Check Quota",
            """
SELECT ok, remaining
FROM psy.consume_exam_check_answer(NULLIF($1::text, '')::uuid);
""".strip(),
            2960,
            y2 - 260,
            query_replacement="={{ [$('Run — Exam Train Step').first().json.user_id || ''] }}",
        )
    )
    check_prep = r"""
const st = $('Run — Exam Train Step').first().json;
const cons = $input.first().json || {};
const llm = st.check_llm || null;
if (!llm || cons.ok === false || cons.ok === 'f') {
  return [{ json: { ...st, check_skip: true, parse_skip: true } }];
}
return [{ json: {
  ...st,
  check_skip: false,
  request_body: llm.request_body,
  check_effect: llm.effect,
}}];
""".strip()
    nodes.append(code("Run — Train Check Prep", check_prep, 3200, y2 - 260))
    nodes.append(
        iff(
            "IF — Train Check Skip",
            "={{ String($json.check_skip) }}",
            "true",
            3440,
            y2 - 260,
            op="equals",
        )
    )
    nodes.append(deepseek("HTTP — Train Check LLM", 3680, y2 - 320))
    check_map = f"""
{load_exam_train_embed()}
const st = $('Run — Exam Train Step').first().json;
const resp = $input.first().json || {{}};
const effect = (st.check_llm && st.check_llm.effect) || {{}};
const httpOk = resp.error === undefined && Array.isArray(resp.choices);
const verdict = httpOk
  ? parseCheckVerdict(resp, effect)
  : {{ type: 'check_answer', ok: false, item_id: effect.item_id || null }};
const usage = httpOk ? estimateCheckUsage(resp) : null;
const usage_row = usage ? {{
  exam_set_id: st.exam_set_id || '',
  workflow_name: 'psy_08_telegram_quiz',
  workflow_version: '{WF_VER}',
  prompt_version: 'exam_check_v2',
  step: 'exam_check_answer',
  ...usage,
}} : null;
const lines = [];
if (!verdict.ok) {{
  lines.push('Не удалось проверить ответ. Оцените его сами кнопками 1–4.');
}} else {{
  const map = {{ full: 'Ответ полный: основное совпадает с эталоном.', partial: 'Ответ частично совпадает с эталоном.', miss: 'Пока почти ничего не совпало с эталоном.' }};
  lines.push(map[verdict.verdict] || map.partial);
  if (verdict.comment) lines.push('', String(verdict.comment));
  if (Array.isArray(verdict.missing) && verdict.missing.length) {{
    lines.push('', 'Чего не хватает:');
    for (const m of verdict.missing) lines.push('• ' + m);
  }}
  lines.push('', 'Оцените, насколько удалось вспомнить: 1 — не вспомнилось, 2 — с трудом, 3 — хорошо, 4 — легко.');
}}
const idx = (st.persist && st.persist.cursor != null) ? Number(st.persist.cursor) : 0;
const buttons = [
  [{{ id: 'exam:rate:1:' + idx, label: '1 · Не вспомнилось' }}, {{ id: 'exam:rate:2:' + idx, label: '2 · С трудом' }}],
  [{{ id: 'exam:rate:3:' + idx, label: '3 · Хорошо' }}, {{ id: 'exam:rate:4:' + idx, label: '4 · Легко' }}],
];
const msg = {{ to: {{ channel: 'telegram', external_chat_id: String(st.chat_id || '') }}, text: lines.join('\\n'), buttons }};
return [{{ json: {{
  ...st,
  outgoing: [...(st.outgoing || []).filter((m) => !/Проверяю/.test(m.text || '')), msg],
  usage_row,
  has_usage: !!usage_row,
}} }}];
""".strip()
    nodes.append(code("Run — Train Check Map", check_map, 3920, y2 - 320))
    nodes.append(
        pg(
            "DB — Log Train Check Usage",
            LLM_USAGE_INSERT_SQL.strip(),
            4160,
            y2 - 320,
            query_replacement=(
                "={{ ["
                "($json.usage_row && $json.usage_row.exam_set_id) || '', "
                "($json.usage_row && $json.usage_row.workflow_name) || '', "
                "($json.usage_row && $json.usage_row.model) || '', "
                "($json.usage_row && $json.usage_row.prompt_tokens) || 0, "
                "($json.usage_row && $json.usage_row.completion_tokens) || 0, "
                "($json.usage_row && $json.usage_row.cost_usd) || 0, "
                "($json.usage_row && $json.usage_row.prompt_version) || '', "
                "($json.usage_row && $json.usage_row.workflow_version) || '', "
                "($json.usage_row && $json.usage_row.prompt_cache_hit_tokens) || 0, "
                "($json.usage_row && $json.usage_row.step) || '', "
                "!!$json.has_usage"
                "] }}"
            ),
        )
    )

    nodes.append(code("Run — Train Render", exam_train_render_js(), 2720, y2 + 120))
    nodes.append(
        pg(
            "DB — Flag Exam Item",
            FLAG_ITEM_SQL,
            2600,
            y2 + 240,
            query_replacement=(
                "={{ [ $('Run — Exam Train Step').first().json.user_id || '', "
                "$('Run — Exam Train Step').first().json.flag_item_id || '' ] }}"
            ),
        )
    )
    nodes.append(
        pg(
            "DB — Exam Detail Item",
            DETAIL_ITEM_SQL,
            2600,
            y2 + 360,
            query_replacement=(
                "={{ [ $('Run — Exam Train Step').first().json.user_id || '', "
                "($('Run — Exam Train Step').first().json.show_detail "
                "&& $('Run — Exam Train Step').first().json.show_detail.item_id) || '' ] }}"
            ),
        )
    )

    # Wire exam_train from Switch Action
    link(connections, "Run — Switch Action", "IF — Train Has Callback", src_output=cases.index("exam_train"))
    link(connections, "IF — Train Has Callback", "Ack — Train", src_output=0)
    link(connections, "Run — Switch Action", "Load — Exam Train Context", src_output=cases.index("exam_train"))
    # Handoff true → same load
    # Fix Exam Kb link: append linked handoff→kb on output 0 (true). Override connections.
    # Disconnect handoff→Exam Kb from true; true→Load; false→Exam Kb.
    # We'll patch connections dict after append_exam_keyboard_outs.

    link(connections, "Load — Exam Train Context", "Run — Exam Train Merge")
    link(connections, "Run — Exam Train Merge", "Run — Exam Train Step")
    link(connections, "Run — Exam Train Step", "DB — Ensure Exam Session")
    link(connections, "DB — Ensure Exam Session", "IF — Train Write Review")
    link(connections, "IF — Train Write Review", "DB — Write Exam Review", src_output=0)
    link(connections, "IF — Train Write Review", "DB — Persist Exam Train", src_output=1)
    link(connections, "DB — Write Exam Review", "DB — Persist Exam Train")
    link(connections, "DB — Persist Exam Train", "DB — Flag Exam Item")
    link(connections, "DB — Flag Exam Item", "DB — Exam Detail Item")
    link(connections, "DB — Exam Detail Item", "IF — Train Check LLM")
    link(connections, "IF — Train Check LLM", "DB — Consume Check Quota", src_output=0)
    link(connections, "IF — Train Check LLM", "Run — Train Render", src_output=1)
    link(connections, "DB — Consume Check Quota", "Run — Train Check Prep")
    link(connections, "Run — Train Check Prep", "IF — Train Check Skip")
    link(connections, "IF — Train Check Skip", "Run — Train Render", src_output=0)
    link(connections, "IF — Train Check Skip", "HTTP — Train Check LLM", src_output=1)
    link(connections, "HTTP — Train Check LLM", "Run — Train Check Map")
    link(connections, "Run — Train Check Map", "DB — Log Train Check Usage")
    link(connections, "DB — Log Train Check Usage", "Run — Train Render")
    append_train_keyboard_outs(
        nodes, connections, x=2960, y=y2 + 40, switch_from="Run — Train Render"
    )

    # Wire head
    link(connections, "In — Telegram", "Run — Normalize")
    link(connections, "Run — Normalize", "Load — User Session")
    link(connections, "Load — User Session", "Load — Intake Session")
    link(connections, "Load — Intake Session", "Load — Exam Session")
    link(connections, "Load — Exam Session", "Run — Route")
    link(connections, "Run — Route", "Run — Switch Action")
    insert_menu_preempt(nodes, connections, cases)

    for n in nodes:
        if n["name"] in (
            "Load — Courses",
            "Load — Lectures",
            "Load — Candidates",
            "Load — Next Question",
            "Load — Current Question",
            "Load — Owned Courses",
            "Load — Invites",
            "Load — Exam Train Context",
            "DB — Create Invite",
            "DB — Revoke Invite",
            "DB — Redeem Invite",
            "DB — Ensure User",
            "DB — Stop Exam Session",
            "DB — Stop Session",
            "DB — Stop Intakes",
            "DB — Preempt Exam Session",
            "DB — Preempt Quiz Session",
            "DB — Preempt Intakes",
            "DB — Ensure Exam Session",
            "DB — Write Exam Review",
            "DB — Persist Exam Train",
            "DB — Flag Exam Item",
            "DB — Consume Check Quota",
            "DB — Log Train Check Usage",
        ):
            n["alwaysOutputData"] = True
        if n["name"] in (
            "DB — Stop Exam Session",
            "Load — Exam Train Context",
            "DB — Ensure Exam Session",
            "DB — Write Exam Review",
            "DB — Persist Exam Train",
            "DB — Flag Exam Item",
            "DB — Consume Check Quota",
            "DB — Log Train Check Usage",
        ):
            n["onError"] = "continueRegularOutput"  # psy.exam_* absent must not break quiz

    local_only = "--local" in sys.argv
    # Strip instance-local trigger path ids before writing JSON to git.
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
                    "nodes": len(nodes),
                },
                ensure_ascii=False,
            )
        )
        return workflow_id

    workflow_id = ensure_workflow(WF_NAME, nodes, connections)
    for node in nodes:
        node.pop(_path_key, None)
    save_local(SLUG, workflow_id, WF_NAME, nodes, connections)
    # keep inactive
    detail = api_request("GET", f"/api/v1/workflows/{workflow_id}")
    if detail.get("active"):
        api_request("POST", f"/api/v1/workflows/{workflow_id}/deactivate")
    print(
        json.dumps(
            {
                "action": "built",
                "id": workflow_id,
                "name": WF_NAME,
                "active": False,
                "version": WF_VER,
                "nodes": len(nodes),
            },
            ensure_ascii=False,
        )
    )
    return workflow_id


if __name__ == "__main__":
    try:
        build()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise
