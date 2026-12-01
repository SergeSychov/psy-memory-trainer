'use strict';

/**
 * Exam question list parser (step 3, exam mode): pure rules, no LLM, no network.
 *
 *   parseQuestionList(raw) -> { ok, questions[{ordinal, text}], method:'rules', warnings[], error?, meta }
 *   needsLlmAssist(result) -> boolean   (<2 questions, or the list looks messy)
 *   formatPreview(questions, opts) -> string[]   (short, URL-free lines for the confirmation card)
 *
 * Recognised numbering (line start): `1.`  `1)`  `1）`  `1 -`  `1 –`  `1:`  `№1.`
 * Fallbacks, tried only when the strict pass finds fewer than 2 questions:
 *   weak   — lines that start with a bare number and a space (`1 Что такое X?`), numbers must run 1,2,3…
 *   inline — one line / one paragraph with `1. … 2. … 3. …` glued together
 * Lines that do not start a question continue the previous one (wrapped text).
 *
 * `ordinal` is always 1..N in order of appearance (the source numbering may be broken;
 * that is reported as warning `renumbered`).
 *
 * Warnings (machine codes, never contain list text):
 *   preamble_ignored | renumbered | short_dropped | long_question | truncated |
 *   weak_markers | inline_split
 * Errors: empty | too_few | too_many
 */

const { stripInvisibleChars } = require('./source_links');
const { codePointLength, truncateCodePoints } = require('./channel_core');
const { sanitizeText } = require('./lecture_intake');

const MIN_QUESTIONS = 2;
const MAX_QUESTIONS = 150;
const MIN_QUESTION_CHARS = 5;
/** Longer than this still parses, but the list is "messy" (LLM may split it better). */
const LONG_QUESTION_CHARS = 300;
/** Hard cap per question; the rest is cut (warning `truncated`). */
const MAX_QUESTION_CHARS = 1000;
/** Below this, a failed parse is just "not a list" — nothing worth sending to an LLM. */
const MIN_ASSIST_INPUT_CHARS = 60;

const MESSY_WARNINGS = Object.freeze(['inline_split', 'long_question', 'truncated']);

// 1 = number, 2 = ")" form, 3 = "." form (not "1.5"), 4 = dash/colon form, 5 = rest of line
const MARKER_RE = /^\s*(?:№\s*)?(\d{1,3})(?:\s*([)）])|\s*(\.)(?!\d)|\s*([-–—:])(?=\s))\s*(.*)$/;
const WEAK_RE = /^\s*(\d{1,3})\s+(\S.*)$/;
const INLINE_RE = /(?:^|\s)(\d{1,3})\s*[.)）]\s+/g;

function collapse(str) {
  return String(str).replace(/\s+/g, ' ').trim();
}

function strongMarker(line) {
  const m = MARKER_RE.exec(line);
  return m ? { num: Number(m[1]), rest: m[5] || '' } : null;
}

function weakMarker(line) {
  const m = WEAK_RE.exec(line);
  return m ? { num: Number(m[1]), rest: m[2] } : null;
}

/**
 * Walk the lines; `matcher(line)` returns {num, rest} when the line opens a question.
 * @returns {{items: {num: number, text: string}[], preamble: boolean}}
 */
function collect(lines, matcher) {
  const items = [];
  let current = null;
  let preamble = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const mk = matcher(line);
    if (mk) {
      current = { num: mk.num, text: mk.rest };
      items.push(current);
    } else if (current) {
      current.text = `${current.text} ${line}`;
    } else {
      preamble = true;
    }
  }
  return { items, preamble };
}

/** Weak markers count only as an unbroken run 1,2,3… (guards against «3 группы …» inside text). */
function sequentialRun(items) {
  const out = [];
  for (const it of items) {
    if (it.num === out.length + 1) out.push(it);
  }
  return out;
}

function inlineSplit(text) {
  const marks = [];
  INLINE_RE.lastIndex = 0;
  let m = INLINE_RE.exec(text);
  while (m) {
    const num = Number(m[1]);
    if (num === marks.length + 1) {
      marks.push({ num, start: m.index, end: m.index + m[0].length });
    }
    m = INLINE_RE.exec(text);
  }
  if (marks.length < MIN_QUESTIONS) return null;
  return marks.map((mk, i) => ({
    num: mk.num,
    text: text.slice(mk.end, i + 1 < marks.length ? marks[i + 1].start : text.length),
  }));
}

/**
 * Parse a pasted exam question list.
 * @param {string} raw
 * @returns {{ok: boolean, questions: {ordinal: number, text: string}[], method: 'rules', warnings: string[], error?: string, meta: object}}
 */
function parseQuestionList(raw) {
  const src = stripInvisibleChars(typeof raw === 'string' ? raw : '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const nonEmpty = lines.filter((l) => l.trim());
  const meta = { input_chars: codePointLength(src.trim()), input_lines: nonEmpty.length, markers: 0 };
  const warnings = [];
  const fail = (error, questions = []) => ({ ok: false, questions, method: 'rules', warnings, error, meta });

  if (!nonEmpty.length) return fail('empty');

  let picked = collect(lines, strongMarker);
  let found = picked.items;
  if (found.length < MIN_QUESTIONS) {
    const weak = sequentialRun(collect(lines, weakMarker).items);
    if (weak.length >= MIN_QUESTIONS) {
      picked = collect(lines, weakMarker);
      found = sequentialRun(picked.items);
      warnings.push('weak_markers');
    } else {
      const inline = inlineSplit(collapse(src));
      if (inline) {
        picked = { items: inline, preamble: false };
        found = inline;
        warnings.push('inline_split');
      }
    }
  }
  meta.markers = found.length;
  if (found.length < MIN_QUESTIONS) return fail('too_few');
  if (picked.preamble) warnings.push('preamble_ignored');

  const nums = found.map((it) => it.num);
  const questions = [];
  let dropped = 0;
  let longest = 0;
  let cut = false;
  for (const it of found) {
    let text = collapse(it.text);
    if (codePointLength(text) < MIN_QUESTION_CHARS) {
      dropped += 1;
      continue;
    }
    if (codePointLength(text) > MAX_QUESTION_CHARS) {
      text = truncateCodePoints(text, MAX_QUESTION_CHARS);
      cut = true;
    }
    longest = Math.max(longest, codePointLength(text));
    questions.push({ ordinal: questions.length + 1, text });
  }
  if (dropped) warnings.push('short_dropped');
  meta.dropped = dropped;
  if (longest > LONG_QUESTION_CHARS) warnings.push('long_question');
  if (cut) warnings.push('truncated');
  if (nums.some((n, i) => n !== i + 1)) warnings.push('renumbered');

  if (questions.length < MIN_QUESTIONS) return fail('too_few', questions);
  if (questions.length > MAX_QUESTIONS) return fail('too_many', questions.slice(0, MAX_QUESTIONS));
  return { ok: true, questions, method: 'rules', warnings, meta };
}

/**
 * True when the rules did not produce a trustworthy list and an LLM pass may help:
 * fewer than 2 questions, or a messy result (glued inline list, huge questions,
 * most items dropped as too short).
 * @param {object} result parseQuestionList() result
 */
function needsLlmAssist(result) {
  const r = result && typeof result === 'object' ? result : {};
  const questions = Array.isArray(r.questions) ? r.questions : [];
  if (r.error === 'too_many') return false; // an LLM will not make the list shorter
  if (!r.ok || questions.length < MIN_QUESTIONS) return true;
  const warnings = Array.isArray(r.warnings) ? r.warnings : [];
  if (warnings.some((w) => MESSY_WARNINGS.includes(w))) return true;
  const dropped = r.meta && Number(r.meta.dropped) > 0 ? Number(r.meta.dropped) : 0;
  return dropped >= questions.length;
}

/**
 * Short preview lines for the confirmation card. Links are replaced with «…», markup
 * and control characters are removed (same sanitizer as the lecture intake).
 * @param {{ordinal: number, text: string}[]} questions
 * @param {{max?: number, maxChars?: number}} [opts]
 * @returns {string[]}
 */
function formatPreview(questions, opts = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const max = opts.max == null ? 8 : Math.max(1, Number(opts.max) || 8);
  const maxChars = opts.maxChars == null ? 90 : Math.max(10, Number(opts.maxChars) || 90);
  const lines = [];
  list.slice(0, max).forEach((q, i) => {
    const clean = sanitizeText(q && q.text);
    const body = codePointLength(clean) > maxChars ? `${truncateCodePoints(clean, maxChars - 1)}…` : clean;
    const ordinal = q && Number.isFinite(Number(q.ordinal)) ? Number(q.ordinal) : i + 1;
    lines.push(`${ordinal}. ${body}`);
  });
  if (list.length > max) lines.push(`… и ещё ${list.length - max}`);
  return lines;
}

module.exports = {
  MIN_QUESTIONS,
  MAX_QUESTIONS,
  MIN_QUESTION_CHARS,
  LONG_QUESTION_CHARS,
  MAX_QUESTION_CHARS,
  MIN_ASSIST_INPUT_CHARS,
  parseQuestionList,
  needsLlmAssist,
  formatPreview,
};
