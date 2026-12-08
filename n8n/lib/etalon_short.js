'use strict';

/**
 * Короткий эталон («суть», шаг 3f): промпт, оценка стоимости и проверка ответа модели.
 * Чистые функции без I/O. Встраивается в psy_16_etalon_short (n8n Code), покрыто node:test.
 *
 * Модель только сжимает: 3–5 пунктов из фактов эталона. Проверка отбрасывает пустое, длинное,
 * не короче эталона и всё, где заметная доля слов/чисел не встречается в эталоне (подозрение на домысел).
 * Не прошло проверку → etalon_short остаётся NULL и бот показывает полный эталон.
 */

const PROMPT_VERSION = 'etalon_short_v2';
// v1 (first pass, 114 of 150 passed): too many points for long answers. v2: exactly 4 points, merge related ideas.
const SYSTEM_V1 = [
  'Ты помогаешь запоминать ответы к экзамену. Сожми эталонный ответ до сути для карточки повторения.',
  'Правила:',
  '— Только факты и термины из эталона. Ничего не добавляй, не объясняй от себя, не меняй смысл и терминологию.',
  '— 3–5 пунктов, каждый с новой строки и начинается с «• ».',
  '— Каждый пункт короткий, до 120 символов. Всего 300–600 символов.',
  '— Без вступления, заголовков, выводов и разметки markdown.',
  '— Ключевые термины пиши так же, как в эталоне.',
  '— Нейтрально: без обращений к читателю и без гендерных форм.',
  'Выведи только пункты.',
].join('\n');

const SYSTEM = [
  'Ты помогаешь запоминать ответы к экзамену. Сожми эталонный ответ до сути для карточки повторения.',
  'Правила:',
  '— Только факты и термины из эталона. Ничего не добавляй, не объясняй от себя, не меняй смысл и терминологию.',
  '— РОВНО 4 пункта (не больше), каждый с новой строки и начинается с «• ».',
  '— Если фактов много, объедини близкие мысли в один пункт и оставь 4 самых важных. Не перечисляй всё подряд.',
  '— Каждый пункт до 130 символов. Всего до 550 символов.',
  '— Без вступления, заголовков, выводов и разметки markdown.',
  '— Ключевые термины пиши так же, как в эталоне. Новых чисел не вводи.',
  '— Нейтрально: без обращений к читателю и без гендерных форм.',
  'Выведи только 4 пункта.',
].join('\n');

const LIMITS = Object.freeze({
  min_source_chars: 280, // эталон короче — сжимать нечего, показываем полный
  min_lines: 3,
  max_lines: 5,
  min_chars: 120,
  max_chars: 700,
  max_line_chars: 220,
  max_ratio: 0.85, // короткий не длиннее 85% полного
  max_novel_share: 0.25, // доля «новых» основ слов
  max_novel_words: 6,
});

function bulletsOf(raw) {
  let b = raw;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch (_e) { b = [b]; }
  }
  return (Array.isArray(b) ? b : []).map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
}

function buildUser(item) {
  const parts = ['ВОПРОС', String(item.question_text || '').trim(), '', 'ЭТАЛОН', String(item.etalon || '').trim()];
  const b = bulletsOf(item.bullets);
  if (b.length) parts.push('', 'КЛЮЧЕВОЕ', ...b.map((x) => '• ' + x));
  return parts.join('\n');
}

function buildRequest(item, opts) {
  const o = opts || {};
  return {
    model: o.model || 'qwen-flash',
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: buildUser(item) },
    ],
    max_tokens: o.max_tokens || 400,
    temperature: o.temperature == null ? 0.2 : o.temperature,
    enable_thinking: false,
    stream: false,
  };
}

/** Pessimistic estimate in USD (chars/token = 2 for Russian, full max_tokens of output). */
function estimateCostUsd(body, prices, charsPerToken) {
  const P = prices || { miss: 0.05, out: 0.4 };
  const cpt = charsPerToken || 2;
  const chars = ((body && body.messages) || []).reduce((s, m) => s + String(m.content || '').length, 0);
  const inTok = Math.ceil(chars / cpt);
  const outTok = (body && body.max_tokens) || 400;
  return (inTok * P.miss + outTok * P.out) / 1e6;
}

function costFromUsage(usage, prices) {
  const P = prices || { miss: 0.05, out: 0.4 };
  const u = usage || {};
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  return (prompt * P.miss + completion * P.out) / 1e6;
}

function norm(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е');
}

function stems(text) {
  const out = [];
  const re = /[a-zа-я]{5,}/g;
  let m;
  const t = norm(text);
  while ((m = re.exec(t))) out.push(m[0].slice(0, 5));
  return out;
}

function numbers(text) {
  return (String(text || '').match(/\d+(?:[.,]\d+)?/g) || []).map((x) => x.replace(',', '.'));
}

/** Model text → «• a\n• b» or null. */
function normalizeShort(content) {
  let s = String(content == null ? '' : content).replace(/```[a-z]*\n?|```/gi, '').replace(/\r/g, '').trim();
  if (!s) return null;
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l) => !(/[:：]$/.test(l) && l.length < 40 && !/^\s*(?:[-*•·–—]|\d+[.)])/.test(l)))
    .map((l) => l.replace(/^(?:[-*•·–—]|\d+[.)])\s*/, '').replace(/\*\*|__|#+\s*/g, '').trim())
    .filter(Boolean);
  if (!lines.length) return null;
  return lines.map((l) => '• ' + l).join('\n');
}

/** Returns { ok, short, reason, stats }. */
function validateShort(content, item) {
  const etalon = String((item && item.etalon) || '').trim();
  if (etalon.length < LIMITS.min_source_chars) return { ok: false, short: null, reason: 'source_short' };
  const short = normalizeShort(content);
  if (!short) return { ok: false, short: null, reason: 'empty' };
  const lines = short.split('\n');
  const stats = { lines: lines.length, chars: short.length, source_chars: etalon.length };
  if (lines.length < LIMITS.min_lines || lines.length > LIMITS.max_lines) return { ok: false, short, reason: 'lines', stats };
  if (short.length < LIMITS.min_chars || short.length > LIMITS.max_chars) return { ok: false, short, reason: 'length', stats };
  if (lines.some((l) => l.length > LIMITS.max_line_chars)) return { ok: false, short, reason: 'line_length', stats };
  if (short.length > etalon.length * LIMITS.max_ratio) return { ok: false, short, reason: 'not_shorter', stats };
  const source = [etalon, (item && item.question_text) || '', ...bulletsOf(item && item.bullets)].join('\n');
  const have = new Set(stems(source));
  const st = stems(short);
  const novel = st.filter((x) => !have.has(x));
  stats.novel = novel.length;
  stats.words = st.length;
  if (!st.length) return { ok: false, short, reason: 'no_words', stats };
  if (novel.length / st.length > LIMITS.max_novel_share || novel.length > LIMITS.max_novel_words) {
    return { ok: false, short, reason: 'novel_words', stats };
  }
  const srcNums = new Set(numbers(source));
  if (numbers(short).some((n) => !srcNums.has(n))) return { ok: false, short, reason: 'novel_number', stats };
  return { ok: true, short, reason: null, stats };
}

const api = { PROMPT_VERSION, SYSTEM, SYSTEM_V1, LIMITS, bulletsOf, buildUser, buildRequest, estimateCostUsd, costFromUsage,
  normalizeShort, validateShort, stems };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
