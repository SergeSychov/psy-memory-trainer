'use strict';

/**
 * Compact UI (step 3e): pure helpers, no I/O. Inlined into psy_08 Code nodes by
 * n8n/scripts/patch_psy_08_compact.py and covered by node:test.
 *
 * Under a message only the primary buttons stay; secondary ones («Ошибка в вопросе»,
 * mode switch) hide behind «⋯ Действия». The toggle is stateless: the callback carries a bitmask of
 * the hidden buttons (+ question index), the expanded keyboard is rebuilt from the message's own
 * current markup plus that mask, so every real callback id stays unchanged.
 *   ui:more:<mask>[:<idx>]   expand      ui:less:<mask>[:<idx>]   collapse
 * mask bits: 1 = flag, 2 = mode choose, 4 = mode own, 8 = «Проверь мой ответ», 16 = «Подробнее».
 * Bits 8/16 (step 3f) are secondary only under a grading keyboard (a message with exam:rate:* buttons),
 * so «Подробнее» stays visible under the A–D feedback and elsewhere.
 */

const MORE_LABEL = '⋯ Действия';
const LESS_LABEL = '↑ Свернуть';
const MENU_LABEL = '☰ Меню';
const MENU_TEXT = 'Что открыть?';
const SECONDARY = [
  { bit: 8, rateOnly: true, re: /^exam:check(?::(\d{1,4}))?$/, label: 'Проверь мой ответ', id: (i) => `exam:check${i === '' ? '' : ':' + i}` },
  { bit: 16, rateOnly: true, re: /^exam:more(?::(\d{1,4}))?$/, label: 'Подробнее', id: (i) => `exam:more${i === '' ? '' : ':' + i}` },
  { bit: 1, re: /^exam:flag(?::(\d{1,4}))?$/, label: '⚠️ Ошибка в вопросе', id: (i) => `exam:flag${i === '' ? '' : ':' + i}` },
  { bit: 2, re: /^exam:mode:choose$/, label: 'Выбрать ответ', id: () => 'exam:mode:choose' },
  { bit: 4, re: /^exam:mode:own$/, label: 'Ответить своими словами', id: () => 'exam:mode:own' },
];
const TOGGLE_RE = /^ui:(more|less):(\d{1,2})(?::(\d{1,4}))?$/;

function utf8Bytes(s) { return Buffer.byteLength(String(s), 'utf8'); }

function secondaryBit(id, underRating) {
  const s = String(id || '');
  for (const x of SECONDARY) if ((!x.rateOnly || underRating) && x.re.test(s)) return x.bit;
  return 0;
}

const RATE_RE = /^exam:rate:[1-4](?::\d{1,4})?$/;

function idxOf(id) {
  const m = /:(\d{1,4})$/.exec(String(id || ''));
  return m ? m[1] : '';
}

function toggleId(op, mask, idx) {
  const id = `ui:${op}:${mask}${idx === '' || idx == null ? '' : ':' + idx}`;
  return utf8Bytes(id) <= 64 ? id : null;
}

function parseToggle(data) {
  const m = TOGGLE_RE.exec(String(data || ''));
  if (!m) return null;
  const mask = Number(m[2]);
  if (!(mask >= 1 && mask <= 31)) return null;
  return { op: m[1], mask, idx: m[3] == null ? '' : m[3] };
}

/**
 * Outgoing-list compaction (rows are [{label,id}]). Messages without secondary buttons stay as is.
 * `shapeOk(rows)` (optional) vetoes a compaction whose row shape the renderer cannot draw.
 * Returns a new list.
 */
function compactList(list, shapeOk) {
  return (Array.isArray(list) ? list : []).map((m) => {
    if (!m || !Array.isArray(m.buttons) || !m.buttons.length) return m;
    const underRating = m.buttons.some((r) => Array.isArray(r) && r.some((b) => b && RATE_RE.test(String(b.id || ''))));
    let mask = 0;
    let idx = '';
    const kept = [];
    for (const row of m.buttons) {
      if (!Array.isArray(row)) continue;
      const keep = [];
      for (const b of row) {
        const bit = b && b.id ? secondaryBit(b.id, underRating) : 0;
        if (bit) { mask |= bit; if (!idx) idx = idxOf(b.id); } else keep.push(b);
      }
      if (keep.length) kept.push(keep);
    }
    if (!mask) return m;
    const id = toggleId('more', mask, idx);
    if (!id) return m;
    const buttons = [...kept, [{ label: MORE_LABEL, id }]];
    if (typeof shapeOk === 'function' && !shapeOk(buttons)) return m;
    return { ...m, buttons };
  });
}

function rowsOf(markup) {
  const kb = markup && Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [];
  return kb.filter((r) => Array.isArray(r) && r.length)
    .map((r) => r.filter((b) => b && b.text && b.callback_data).map((b) => ({ text: String(b.text), callback_data: String(b.callback_data) })));
}

/** Rebuild the keyboard for a toggle tap from the message's current markup. Returns rows or null. */
function toggledRows(markup, tap) {
  if (!tap) return null;
  const base = rowsOf(markup)
    .map((r) => r.filter((b) => !secondaryBit(b.callback_data) && !(secondaryBit(b.callback_data, true) & tap.mask)
      && !TOGGLE_RE.test(b.callback_data)))
    .filter((r) => r.length);
  if (tap.op === 'less') {
    const id = toggleId('more', tap.mask, tap.idx);
    return id ? [...base, [{ text: MORE_LABEL, callback_data: id }]] : null;
  }
  const extra = [];
  for (const x of SECONDARY) {
    if (tap.mask & x.bit) extra.push([{ text: x.label, callback_data: x.id(tap.idx) }]);
  }
  const less = toggleId('less', tap.mask, tap.idx);
  if (!less) return null;
  for (const r of extra) for (const b of r) if (utf8Bytes(b.callback_data) > 64) return null;
  return [...base, ...extra, [{ text: LESS_LABEL, callback_data: less }]];
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Telegram text + entities (UTF-16 offsets) → HTML for parse_mode HTML. */
function entitiesToHtml(text, entities) {
  const t = String(text == null ? '' : text);
  const tag = { bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], underline: ['<u>', '</u>'],
    strikethrough: ['<s>', '</s>'], code: ['<code>', '</code>'], pre: ['<pre>', '</pre>'],
    spoiler: ['<tg-spoiler>', '</tg-spoiler>'], blockquote: ['<blockquote>', '</blockquote>'] };
  const ents = (Array.isArray(entities) ? entities : []).filter((e) => e && (tag[e.type] || (e.type === 'text_link' && e.url)));
  if (!ents.length) return escapeHtml(t);
  const open = {};
  const close = {};
  for (const e of ents) {
    const [o, c] = e.type === 'text_link' ? [`<a href="${String(e.url).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`, '</a>'] : tag[e.type];
    (open[e.offset] = open[e.offset] || []).push({ o, len: e.length });
    (close[e.offset + e.length] = close[e.offset + e.length] || []).push(c);
  }
  let out = '';
  for (let i = 0; i <= t.length; i += 1) {
    if (close[i]) out += close[i].join('');
    if (open[i]) out += open[i].sort((a, b) => b.len - a.len).map((x) => x.o).join('');
    if (i < t.length) out += escapeHtml(t[i]);
  }
  return out;
}

/** Full plan for a ui_toggle action: edit target + new markup, or {ok:false}. */
function planToggle(input) {
  const j = input || {};
  const tap = parseToggle(j.callback_data);
  const cb = j.cb_message || null;
  if (!tap || !cb || cb.message_id == null || !j.chat_id || typeof cb.text !== 'string' || !cb.text) {
    return { ok: false, reason: 'no_message' };
  }
  const rows = toggledRows(cb.markup, tap);
  if (!rows || !rows.length) return { ok: false, reason: 'bad_markup' };
  return {
    ok: true,
    chat_id: String(j.chat_id),
    message_id: Number(cb.message_id),
    text_html: entitiesToHtml(cb.text, cb.entities),
    // The n8n Telegram node does not resolve an expression for a whole keyboard, only per-button leaves,
    // so the workflow edits through a fixed-shape node picked by `shape` (row lengths, e.g. "2,2,1,1").
    shape: rows.map((r) => r.length).join(','),
    kb: rows.map((r) => r.map((b) => ({ text: b.text, callback_data: b.callback_data }))),
    callback_query_id: j.callback_query_id || '',
  };
}

/** Static section menu (existing menu:* callbacks). */
const MENU_ROWS = [
  [{ text: 'Квиз', callback_data: 'menu:quiz' }, { text: 'Экзамен', callback_data: 'menu:exam' }],
  [{ text: 'Добавить лекцию', callback_data: 'menu:new' }],
  [{ text: 'Стоп', callback_data: 'menu:stop' }, { text: 'Справка', callback_data: 'menu:help' }],
];

const api = { MORE_LABEL, LESS_LABEL, MENU_LABEL, MENU_TEXT, MENU_ROWS, TOGGLE_RE, RATE_RE, secondaryBit, toggleId, rowsOf,
  parseToggle, compactList, toggledRows, entitiesToHtml, planToggle, escapeHtml };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
