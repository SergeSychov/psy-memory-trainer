'use strict';

/**
 * Detailed explanation for an exam question (~1 A4 page, prompt exam_detail_v1).
 *
 * Pure functions, no network, no secrets, no course texts.
 *   buildDetailMessages({question, etalon, bullets, fragments}, opts) -> { messages, system, user, request_body }
 *   parseDetailResponse(raw) -> { ok, detail, grounded, error }
 *   splitForTelegram(text, max=3900) -> string[] (1–3 parts; first may carry «Подробнее:»)
 *   estimateDetailCostUsd(...) -> number
 *   detailGate({spentDetailSet, itemCount, spentMonth, est}, C) -> { allow, reason }
 *   resolveDetailClick(row) -> adapter cache path (ready / pending / enqueue / budget)
 */

const { codePointLength, truncateCodePoints } = require('./channel_core');

const PROMPT_VERSION = 'exam_detail_v1';
const MODEL = 'deepseek-flash';
const MAX_TOKENS = 2200;
const TEMPERATURE = 0.3;
const MAX_FRAGMENTS = 14;
const MIN_DETAIL_CHARS = 800;
const MAX_DETAIL_CHARS = 3800;
const TARGET_MIN = 2500;
const TARGET_MAX = 3300;
const TG_MAX = 3900;
const DETAIL_HEADER = 'Подробнее:';
const DEFAULT_PRICES = Object.freeze({ miss: 0.3, hit: 0.006, out: 1.2 });
const DEFAULT_DETAIL_CAP_PER_Q = 0.005;
const DEFAULT_MONTHLY_BUDGET = 5;
const DEFAULT_STOP_RATIO = 0.8;

const SYSTEM = [
  'Ты помогаешь студентке готовиться к экзамену по психологии. Дай подробное объяснение к одному вопросу — объёмом около одной страницы А4.',
  '',
  'Вход:',
  'ВОПРОС — формулировка экзаменационного вопроса',
  'ЭТАЛОН — короткий эталон ответа (2–5 предложений) и опорные пункты; держи согласованность с ними, но не копируй их дословно',
  'ФРАГМЕНТЫ — 10–14 отрывков материалов курса',
  '',
  'Структура ответа (обычный текст, без Markdown-разметки и без HTML; короткие заголовки-строки допустимы):',
  '1) определение / суть;',
  '2) механизм, теория;',
  '3) примеры;',
  '4) как работает психолог (в методе PSY2.0 — только если фрагменты об этом говорят);',
  '5) краткий итог в 2–3 предложения.',
  '',
  'Правила:',
  '1. Опирайся ТОЛЬКО на фрагменты. Термины, определения, фамилии, даты, детали случаев — только из них. Ничего не выдумывай.',
  '2. Чего во фрагментах нет — не додумывай. Лучше короче, чем выдумка. Можно прямо написать, что в материалах курса этого нет.',
  '3. Психосоматические и ГНМ-утверждения подавай как «согласно методу курса» / «в концепции курса», без медицинских обещаний. Никогда не советуй отказываться от лечения или врача.',
  '4. Объём: цель 2500–3300 знаков, жёсткий максимум 3800. Не раздувай водой.',
  '5. Если фрагменты слабо покрывают вопрос, всё равно собери честный ответ по тому, что есть, и поставь "grounded": false. Если опираешься на фрагменты — "grounded": true.',
  '',
  'Ответ — только JSON без Markdown и без пояснений вне JSON:',
  '{"detail":"...","grounded":true}',
].join('\n');

// ------------------------------------------------------------------ helpers

function cleanControl(str) {
  return String(str == null ? '' : str)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, ' ')
    .replace(/\u007f/g, ' ');
}

function clean(str, max) {
  const s = cleanControl(str).replace(/[ \t]+/g, ' ').trim();
  return max ? truncateCodePoints(s, max) : s;
}

function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch (_e) {
      return [];
    }
  }
  return [];
}

function parseJsonLoose(text) {
  let s = String(text || '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch (_e) {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(s.slice(a, b + 1));
      } catch (_e2) {
        return null;
      }
    }
    return null;
  }
}

/**
 * Truncate to max code points on a paragraph / sentence / word boundary (never mid-word).
 */
function truncateAtBoundary(text, max) {
  const s = String(text == null ? '' : text);
  if (codePointLength(s) <= max) return s;
  const hard = truncateCodePoints(s, max);
  const para = Math.max(hard.lastIndexOf('\n\n'), hard.lastIndexOf('\n'));
  if (para >= Math.floor(max * 0.6)) return hard.slice(0, para).trimEnd();
  const sentence = Math.max(hard.lastIndexOf('. '), hard.lastIndexOf('! '), hard.lastIndexOf('? '));
  if (sentence >= Math.floor(max * 0.6)) return hard.slice(0, sentence + 1).trimEnd();
  const space = hard.lastIndexOf(' ');
  if (space >= Math.floor(max * 0.5)) return hard.slice(0, space).trimEnd();
  return hard.trimEnd();
}

function normalizeFragments(fragments, max) {
  const limit = max == null ? MAX_FRAGMENTS : max;
  return asArray(fragments)
    .map((f) => {
      if (typeof f === 'string') return clean(f, 2000);
      if (f && typeof f === 'object' && f.text != null) return clean(f.text, 2000);
      return '';
    })
    .filter(Boolean)
    .slice(0, limit);
}

function buildUser(input) {
  const q = clean(input && input.question, 1200);
  const etalon = clean(input && input.etalon, 2000);
  const bullets = asArray(input && input.bullets).map((b) => clean(b, 400)).filter(Boolean).slice(0, 8);
  const frags = normalizeFragments(input && input.fragments, input && input.max_fragments);
  const lines = ['ВОПРОС', q || '(пусто)', '', 'ЭТАЛОН', etalon || '(пусто)'];
  if (bullets.length) {
    lines.push('', 'ПУНКТЫ');
    for (const b of bullets) lines.push('• ' + b);
  }
  lines.push('', 'ФРАГМЕНТЫ МАТЕРИАЛОВ');
  if (!frags.length) lines.push('Фрагментов нет.');
  else frags.forEach((t, i) => lines.push('[' + (i + 1) + '] ' + t));
  return lines.join('\n');
}

/**
 * @param {{question:string, etalon?:string, bullets?:*, fragments?:*}} input
 * @param {{system?:string, model?:string, max_tokens?:number, temperature?:number, thinking?:boolean, max_fragments?:number}} [opts]
 */
function buildDetailMessages(input, opts) {
  const o = opts || {};
  const system = o.system != null ? String(o.system) : SYSTEM;
  const payload = { ...(input || {}), max_fragments: o.max_fragments != null ? o.max_fragments : MAX_FRAGMENTS };
  const user = buildUser(payload);
  const body = {
    model: o.model || MODEL,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    max_tokens: o.max_tokens != null ? o.max_tokens : MAX_TOKENS,
    temperature: o.temperature != null ? o.temperature : TEMPERATURE,
    response_format: { type: 'json_object' },
    stream: false,
    thinking: { type: o.thinking === true ? 'enabled' : 'disabled' },
  };
  return { system, user, messages: body.messages, request_body: body, prompt_version: PROMPT_VERSION };
}

function parseDetailResponse(raw) {
  let content = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.content === 'string') content = raw.content;
    else if (raw.choices && raw.choices[0] && raw.choices[0].message) content = raw.choices[0].message.content;
  }
  // Strip controls before JSON.parse (models occasionally emit them; JSON forbids raw controls).
  const obj = parseJsonLoose(cleanControl(content));
  if (!obj || typeof obj !== 'object') return { ok: false, detail: '', grounded: false, error: 'bad_json' };
  let detail = cleanControl(obj.detail == null ? '' : obj.detail).replace(/\r\n/g, '\n').trim();
  detail = detail.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  if (!detail) return { ok: false, detail: '', grounded: false, error: 'empty' };
  if (codePointLength(detail) < MIN_DETAIL_CHARS) {
    return { ok: false, detail: '', grounded: false, error: 'too_short' };
  }
  if (codePointLength(detail) > MAX_DETAIL_CHARS) {
    detail = truncateAtBoundary(detail, MAX_DETAIL_CHARS);
  }
  const grounded = obj.grounded === true;
  return { ok: true, detail, grounded, error: null };
}

/**
 * Split for Telegram. First part prefixed with «Подробнее:» when absent.
 * Cut on paragraphs, then sentences; never mid-word. Max 3 parts.
 */
function splitForTelegram(text, max) {
  const limit = max == null ? TG_MAX : max;
  let body = cleanControl(text).replace(/\r\n/g, '\n').trim();
  if (!body) return [];
  const header = DETAIL_HEADER;
  const headerBudget = codePointLength(header) + 1;
  if (!body.startsWith(header)) {
    // reserve room for the header on the first chunk
  }
  const parts = [];
  let rest = body;
  while (rest && parts.length < 3) {
    const isFirst = parts.length === 0;
    const prefix = isFirst && !rest.startsWith(header) ? header + '\n' : '';
    const room = limit - codePointLength(prefix);
    if (room < 32) break;
    if (codePointLength(rest) <= room) {
      parts.push(prefix + rest);
      rest = '';
      break;
    }
    // Prefer paragraph, then sentence, then space — within room.
    const window = truncateCodePoints(rest, room);
    let cut = -1;
    const para = window.lastIndexOf('\n\n');
    if (para >= Math.floor(room * 0.4)) cut = para;
    if (cut < 0) {
      const nl = window.lastIndexOf('\n');
      if (nl >= Math.floor(room * 0.4)) cut = nl;
    }
    if (cut < 0) {
      const sent = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
      if (sent >= Math.floor(room * 0.4)) cut = sent + 1;
    }
    if (cut < 0) {
      const sp = window.lastIndexOf(' ');
      if (sp >= Math.floor(room * 0.3)) cut = sp;
    }
    if (cut < 0) cut = codePointLength(window);
    let chunk = truncateCodePoints(rest, cut).trimEnd();
    // never leave a dangling partial word at the end if we cut on space already handled;
    // if hard cut mid-word, back up to last space
    if (cut === codePointLength(window) && codePointLength(rest) > room) {
      const sp = chunk.lastIndexOf(' ');
      if (sp >= Math.floor(room * 0.3)) chunk = chunk.slice(0, sp).trimEnd();
    }
    if (!chunk) {
      chunk = truncateCodePoints(rest, room).trimEnd();
    }
    parts.push(prefix + chunk);
    rest = rest.slice(Array.from(chunk).length).replace(/^\s+/, '');
  }
  if (rest && parts.length) {
    // leftover after 3 parts: append truncated tail to last (still <= limit)
    const last = parts[parts.length - 1];
    const room = limit - codePointLength(last) - 1;
    if (room > 20) {
      parts[parts.length - 1] = last + '\n' + truncateAtBoundary(rest, room);
    }
  }
  return parts.filter((p) => codePointLength(p) > 0).map((p) => (codePointLength(p) > limit ? truncateAtBoundary(p, limit) : p));
}

function estimateDetailCostUsd(requestBody, opts) {
  const o = opts || {};
  const P = o.prices || DEFAULT_PRICES;
  const cpt = o.chars_per_token || 2;
  const chars = ((requestBody && requestBody.messages) || []).reduce((a, m) => a + String(m.content || '').length, 0);
  const inTok = Math.ceil(chars / cpt);
  const outTok = o.out_tokens != null
    ? o.out_tokens
    : Math.min((requestBody && requestBody.max_tokens) || MAX_TOKENS, o.expected_out_tokens || 1600);
  return (inTok * P.miss + outTok * P.out) / 1e6;
}

/**
 * Separate detail ceiling for the set (itemCount × detail_cap_usd_per_question) + monthly stop.
 * Does NOT spend or check set_cap_usd.
 * @returns {{allow:boolean, reason:string|null, cap:number}}
 */
function detailGate(args, C) {
  const a = args || {};
  const c = C || {};
  const perQ = c.detail_cap_usd_per_question != null ? Number(c.detail_cap_usd_per_question) : DEFAULT_DETAIL_CAP_PER_Q;
  const itemCount = Math.max(0, Number(a.itemCount) || 0);
  const cap = itemCount * perQ;
  const spentDetail = Number(a.spentDetailSet) || 0;
  const spentMonth = Number(a.spentMonth) || 0;
  const est = Number(a.est) || 0;
  const monthly = c.monthly_budget_usd != null ? Number(c.monthly_budget_usd) : DEFAULT_MONTHLY_BUDGET;
  const stop = c.stop_ratio != null ? Number(c.stop_ratio) : DEFAULT_STOP_RATIO;
  if (spentDetail + est > cap + 1e-12) {
    return { allow: false, reason: 'detail_set_cap', cap };
  }
  if (spentMonth + est >= monthly * stop) {
    return { allow: false, reason: 'detail_budget_stop', cap };
  }
  return { allow: true, reason: null, cap };
}

/**
 * Adapter cache path for a «Подробнее» tap.
 * @param {{detail_status?:string, detail_text?:string, enqueue_ok?:boolean, enqueue_reason?:string}} row
 * @returns {{action:'send'|'pending'|'enqueue'|'budget'|'error', texts?:string[], message?:string}}
 */
function resolveDetailClick(row) {
  const r = row || {};
  const status = String(r.after_status || r.detail_status || 'none');
  const reason = String(r.enqueue_reason || '');
  if ((status === 'ready' || reason === 'already_ready') && r.detail_text) {
    return { action: 'send', texts: splitForTelegram(String(r.detail_text)) };
  }
  // Fresh enqueue this turn (reason=ok) → «готовлю»; a later tap while pending → «уже готовлю».
  if (reason === 'ok') {
    return {
      action: 'enqueue',
      message: 'Готовлю подробное объяснение, пришлю через пару минут.',
    };
  }
  if (status === 'pending' || reason === 'already_pending') {
    return { action: 'pending', message: 'Уже готовлю подробное объяснение…' };
  }
  if (status === 'skipped_budget' || reason === 'skipped_budget') {
    return { action: 'budget', message: 'Подробное объяснение сейчас недоступно (лимит бюджета).' };
  }
  if (reason === 'limit') {
    return { action: 'error', message: 'Лимит запросов «Подробнее» на этот месяц исчерпан.' };
  }
  if (reason === 'failed_permanent') {
    return {
      action: 'error',
      message: 'Не получилось подготовить подробное объяснение для этого вопроса.',
    };
  }
  if (r.enqueue_ok === false && (reason === 'budget' || reason === 'not_owner' || reason === 'not_found' || reason === 'enqueue_failed')) {
    if (reason === 'budget') {
      return { action: 'budget', message: 'Подробное объяснение сейчас недоступно (лимит бюджета).' };
    }
    return { action: 'error', message: 'Не удалось запросить подробное объяснение.' };
  }
  return {
    action: 'enqueue',
    message: 'Готовлю подробное объяснение, пришлю через пару минут.',
  };
}

module.exports = {
  PROMPT_VERSION,
  MODEL,
  MAX_TOKENS,
  TEMPERATURE,
  MAX_FRAGMENTS,
  MIN_DETAIL_CHARS,
  MAX_DETAIL_CHARS,
  TARGET_MIN,
  TARGET_MAX,
  TG_MAX,
  DETAIL_HEADER,
  DEFAULT_PRICES,
  DEFAULT_DETAIL_CAP_PER_Q,
  SYSTEM,
  buildDetailMessages,
  parseDetailResponse,
  splitForTelegram,
  truncateAtBoundary,
  estimateDetailCostUsd,
  detailGate,
  resolveDetailClick,
  normalizeFragments,
};
