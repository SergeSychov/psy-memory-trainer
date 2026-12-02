'use strict';

/**
 * Expert reviewer for generated exam items (prompt version exam_review_v1).
 *
 * A second, judge-only LLM pass (never writes new questions from scratch): it receives ONE part of
 * an item together with the same fragments the generator saw, and reports problems.
 *   mcq kind    - question + options A-D WITHOUT the key (blind): the reviewer picks its own answer,
 *                 code compares it with answer_key, so a key that points to the wrong (e.g. opposite
 *                 polarity) option is caught by a plain comparison, not by trusting a self-check flag.
 *   etalon kind - question + etalon + bullets: every part answered, named terms defined, on topic,
 *                 grounded in the fragments.
 *
 * Pure functions, no network, no secrets, no course texts (the prompts below are generic).
 *   buildReviewRequest(kind, item, fragments, opts) -> { request_body, user, system }
 *   parseReviewResponse(kind, content, item)        -> normalized part verdict (issues computed by code)
 *   decideItem(item, parts, opts)                   -> { status, verdict, issues, patch, applied }
 *   mcqGuards / slotMcq                             -> deterministic MCQ filters shared with psy_12 Gen Parse
 *   estimateReviewCostUsd(...)                      -> pre-flight projection for the budget gate
 *
 * review_status: pending | ok | fixed | own_words | needs_review | legacy
 * visible in training: ok, fixed, own_words, legacy.
 */

const PROMPT_VERSION = 'exam_review_v1';
const LETTERS = ['A', 'B', 'C', 'D'];

const STATUS = Object.freeze({
  PENDING: 'pending',
  OK: 'ok',
  FIXED: 'fixed',
  OWN_WORDS: 'own_words',
  NEEDS_REVIEW: 'needs_review',
  LEGACY: 'legacy',
});
const VISIBLE_STATUSES = Object.freeze([STATUS.OK, STATUS.FIXED, STATUS.OWN_WORDS, STATUS.LEGACY]);

const MCQ_CODES = Object.freeze([
  'key_mismatch', 'polarity', 'multiple_correct', 'no_correct', 'distractor_true', 'distractor_absurd',
  'unsupported_pair', 'hint_words', 'vague_option', 'mcq_other',
]);
const ETALON_CODES = Object.freeze([
  'part_uncovered', 'term_undefined', 'off_topic', 'ungrounded', 'contradiction', 'explanation_mismatch', 'etalon_other',
]);
const ALL_CODES = Object.freeze([...MCQ_CODES, ...ETALON_CODES]);

const MODEL = 'deepseek-flash';
const MAX_TOKENS = Object.freeze({ mcq: 800, etalon: 1000 });
const DEFAULT_PRICES = Object.freeze({ miss: 0.3, hit: 0.006, out: 1.2 });

const SYSTEM_MCQ = [
  'Ты строгий проверяющий вопросов с выбором ответа для экзамена по психологии. Ты не придумываешь вопросы заново, а ищешь ошибки в готовом.',
  'Тебе даны вопрос, четыре варианта A–D и фрагменты материалов курса. Какой вариант отмечен верным, тебе НЕ сказано: определи это сам. Истина — только то, что написано во фрагментах.',
  'Шаги:',
  '1. Прочитай вопрос как вопрос, а не как заголовок темы. Что именно спрашивают и о каком явлении: положительном или отрицательном («неблагоприятное», «нарушения», «ошибки» — это не норма).',
  '2. Выбери вариант, который по фрагментам верно отвечает на вопрос: own_choice (буква A–D). Если ни один не подходит или фрагменты не дают ответа — null.',
  '3. also_defensible: буквы ДРУГИХ вариантов, которые тоже можно защитить по фрагментам как ответ на этот вопрос. Нет таких — [].',
  '4. absurd: буквы вариантов, которые вообще не связаны с вопросом или нелепы. Хороший неверный вариант — типичная путаница с соседним понятием, а не нелепость.',
  '5. polarity_ok: true, если выбранный тобой вариант описывает то же по знаку явление, о котором спрашивают (дисгармоничное, а не гармоничное; нарушение, а не норма). Если own_choice = null — false.',
  '6. pairs_supported: true, если все пары «термин — определение» и утверждения выбранного варианта прямо есть во фрагментах.',
  '7. hint_words: буквы вариантов со словами-подсказками («только», «исключительно», «всегда», «никогда», «единственный», «полностью»), которых нет в остальных вариантах, или с формулировкой «все перечисленные» / «ничего из перечисленного».',
  'Не придирайся к стилю, длине и орфографии. Отмечай проблему только если можешь назвать конкретную причину по фрагментам.',
  'issues: список {"code","severity","detail"}. code только из: ' + MCQ_CODES.join(', ') + '. severity: block (вопрос нельзя показывать как есть) или soft. detail — до 140 символов, без цитат из вопроса.',
  'verdict: ok (проблем нет), fix (можешь исправить блок по фрагментам) или reject (исправить по фрагментам нельзя). confidence: high или low.',
  'fix только при verdict fix: {"correct","wrong":[3 строки],"why_wrong":[3 строки],"explanation_simple"}. Один верный вариант (по фрагментам, с той же полярностью, что в вопросе) и три неверных одной длины и формы, типичная путаница с соседними понятиями из тех же фрагментов, ни один неверный не является правдой, без слов-подсказок. Пары «X — Y» бери только из фрагментов. explanation_simple — 1–3 предложения, бытовой пример.',
  'Ответ — только JSON без пояснений:',
  '{"own_choice":"A","also_defensible":[],"absurd":[],"hint_words":[],"polarity_ok":true,"pairs_supported":true,"issues":[],"verdict":"ok","confidence":"high","fix":null}',
].join('\n');

const SYSTEM_ETALON = [
  'Ты строгий проверяющий эталонов ответа для экзамена по психологии. Ты не пишешь ответ заново, а ищешь ошибки в готовом.',
  'Тебе даны экзаменационный вопрос, фрагменты материалов курса, эталон ответа и опорные пункты. Истина — только то, что написано во фрагментах.',
  'Проверь:',
  '1. covers_every_part: разбей вопрос на части (по точке, «и», запятой, «особенности», «причины и …», «типы …»). Эталон отвечает на КАЖДУЮ часть? Если во фрагментах ответа на часть нет и эталон прямо об этом говорит одной фразой, это допустимо.',
  '2. defines_named_terms: каждый термин, названный в вопросе, определён или объяснён в эталоне до перечисления видов и признаков (например, что такое «благополучная» и «неблагополучная» семья). Если фрагменты называют то же понятие другим словом, эталон указывает соответствие.',
  '3. on_topic: эталон не уходит в соседние темы и не добавляет факты из чужого вопроса.',
  '4. grounded: утверждения эталона подтверждены фрагментами; нет выдуманных терминов, фамилий, дат, определений. Если фрагменты слабо покрывают вопрос и эталон помечен как общий ответ без ссылок на курс, не считай это ошибкой.',
  '5. contradiction: true, если эталон противоречит фрагментам или сам себе (включая опорные пункты).',
  'Не придирайся к стилю, длине и орфографии. Отмечай проблему только если можешь назвать конкретную причину.',
  'issues: список {"code","severity","detail"}. code только из: ' + ETALON_CODES.join(', ') + '. severity: block или soft. detail — до 140 символов, без цитат из вопроса.',
  'verdict: ok, fix (можешь исправить по фрагментам) или reject. confidence: high или low.',
  'fix только при verdict fix: {"etalon","bullets"}. etalon — 2–5 предложений понятным языком (до 8 для вопроса из нескольких частей), только на фрагментах, термины вопроса определены в начале; bullets — 2–6 коротких опорных пунктов.',
  'Ответ — только JSON без пояснений:',
  '{"covers_every_part":true,"defines_named_terms":true,"on_topic":true,"grounded":true,"contradiction":false,"issues":[],"verdict":"ok","confidence":"high","fix":null}',
].join('\n');

// ------------------------------------------------------------------ helpers

function clean(v, max) {
  const s = String(v == null ? '' : v)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return max ? s.slice(0, max) : s;
}

function parseJsonLoose(text) {
  let s = String(text || '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1];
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

function asObject(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    } catch (_e) {
      return {};
    }
  }
  return {};
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h;
}

/** Deterministic slot of the right answer (the model tends to favour B/C). */
function slotPosition(itemId) {
  return hash(String(itemId)) % 4;
}

const ABS = /(^|[^а-яё])(только|исключительно|всегда|никогда|единственн\S*|полностью)([^а-яё]|$)/i;
const VAGUE = /^(все|ничего)\s+(из\s+)?перечисленн/i;

/**
 * Deterministic MCQ filters (same rules the generator applies): four distinct non-empty options,
 * no tell-tale absolutes only in the wrong ones, no «все перечисленные».
 * @returns {{ok: boolean, codes: string[]}}
 */
function mcqGuards(correct, wrong) {
  const c = clean(correct);
  const w = (Array.isArray(wrong) ? wrong : []).map((x) => clean(x));
  const codes = [];
  if (!c || w.length !== 3 || !w.every(Boolean)) codes.push('mcq_other');
  const distinct = new Set([c.toLowerCase(), ...w.map((x) => x.toLowerCase())]).size === 4;
  if (!distinct) codes.push('mcq_other');
  if (!ABS.test(c) && w.filter((x) => ABS.test(x)).length >= 2) codes.push('hint_words');
  if ([c, ...w].some((o) => VAGUE.test(o))) codes.push('vague_option');
  return { ok: codes.length === 0, codes: Array.from(new Set(codes)) };
}

/** Put the right answer into its deterministic slot. */
function slotMcq(itemId, correct, wrong, why) {
  const pos = slotPosition(itemId);
  const slots = {};
  const wrongWhy = {};
  let w = 0;
  LETTERS.forEach((L, i) => {
    if (i === pos) {
      slots[L] = correct;
    } else {
      slots[L] = wrong[w];
      if (why && why[w]) wrongWhy[L] = why[w];
      w += 1;
    }
  });
  return {
    choice_a: slots.A,
    choice_b: slots.B,
    choice_c: slots.C,
    choice_d: slots.D,
    answer_key: LETTERS[pos],
    why_wrong: Object.keys(wrongWhy).length ? wrongWhy : null,
  };
}

function itemHasMcq(item) {
  return !!(item && item.choice_a && item.choice_b && item.choice_c && item.choice_d
    && LETTERS.includes(String(item.answer_key || '').toUpperCase()));
}

function fragmentList(fragments) {
  return asArray(fragments).map((f) => (typeof f === 'string' ? f : f && f.text)).map((f) => clean(f, 1200)).filter(Boolean).slice(0, 3);
}

// ------------------------------------------------------------------- request

function buildReviewUser(kind, item, fragments, opts) {
  const it = item || {};
  const frags = fragmentList(fragments);
  const lines = ['ВОПРОС', clean(it.question_text, 800), '', 'ФРАГМЕНТЫ МАТЕРИАЛОВ'];
  lines.push(frags.length ? frags.map((f, i) => `[${i + 1}] ${f}`).join('\n\n') : 'Фрагментов нет.');
  if (it.coverage === 'weak') {
    lines.push('', 'Примечание: фрагменты слабо покрывают вопрос. Не считай ошибкой общий ответ без ссылок на курс.');
  }
  if (kind === 'mcq') {
    lines.push('', 'ВАРИАНТЫ');
    LETTERS.forEach((L) => lines.push(`${L}. ${clean(it[`choice_${L.toLowerCase()}`], 400)}`));
  } else {
    lines.push('', 'ЭТАЛОН', clean(it.etalon, 1500));
    const bullets = asArray(it.bullets).map((b) => clean(b, 300)).filter(Boolean).slice(0, 8);
    if (bullets.length) lines.push('', 'ОПОРНЫЕ ПУНКТЫ', bullets.map((b) => `• ${b}`).join('\n'));
  }
  const flags = asArray(it.gen_flags);
  if (kind === 'etalon' && flags.includes('etalon_check_failed')) {
    lines.push('', 'Примечание: самопроверка генератора по этому эталону не прошла. Проверь особенно внимательно.');
  }
  void opts;
  return lines.join('\n');
}

/**
 * @param {'mcq'|'etalon'} kind
 * @param {object} item exam_items row (question_text, etalon, bullets, choice_a..d, coverage, gen_flags)
 * @param {Array<string|{text:string}>} fragments the same top-3 fragments the generator saw
 */
function buildReviewRequest(kind, item, fragments, opts) {
  const o = opts || {};
  const system = kind === 'mcq' ? SYSTEM_MCQ : SYSTEM_ETALON;
  const user = buildReviewUser(kind, item, fragments, o);
  const body = {
    model: o.model || MODEL,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    max_tokens: o.max_tokens || MAX_TOKENS[kind],
    temperature: 0,
    response_format: { type: 'json_object' },
    stream: false,
  };
  if (o.thinking === true) body.thinking = { type: 'enabled' };
  else body.thinking = { type: 'disabled' };
  return { kind, system, user, request_body: body };
}

/** Pre-flight projection (chars / 2 per token like the generator gate); output is the cap, not the average. */
function estimateReviewCostUsd(requestBody, opts) {
  const o = opts || {};
  const P = o.prices || DEFAULT_PRICES;
  const cpt = o.chars_per_token || 2;
  const chars = ((requestBody && requestBody.messages) || []).reduce((a, m) => a + String(m.content || '').length, 0);
  const inTok = Math.ceil(chars / cpt);
  const outTok = o.out_tokens != null ? o.out_tokens : Math.min((requestBody && requestBody.max_tokens) || 600, o.expected_out_tokens || 450);
  return (inTok * P.miss + outTok * P.out) / 1e6;
}

// -------------------------------------------------------------------- verdict

function normIssues(list, allowed) {
  const out = [];
  for (const raw of asArray(list)) {
    if (!raw || typeof raw !== 'object') continue;
    const code = String(raw.code || '').trim();
    if (!allowed.includes(code)) continue;
    out.push({
      code,
      severity: raw.severity === 'soft' ? 'soft' : 'block',
      detail: clean(raw.detail, 160),
    });
  }
  return out;
}

function addIssue(issues, code, severity, detail) {
  if (!issues.some((i) => i.code === code)) issues.push({ code, severity, detail });
}

function letters(v) {
  return Array.from(new Set(asArray(v).map((x) => String(x || '').trim().toUpperCase()).filter((x) => LETTERS.includes(x))));
}

function validMcqFix(fix, itemId) {
  const f = asObject(fix);
  const correct = clean(f.correct, 400);
  const wrong = asArray(f.wrong).map((w) => clean(w, 400));
  const why = asArray(f.why_wrong).map((w) => clean(w, 300));
  if (!correct || wrong.length !== 3) return null;
  const g = mcqGuards(correct, wrong);
  if (!g.ok) return null;
  const slotted = slotMcq(itemId, correct, wrong, why);
  return { ...slotted, explanation_simple: clean(f.explanation_simple, 800) || null };
}

function validEtalonFix(fix) {
  const f = asObject(fix);
  const etalon = clean(f.etalon, 1500);
  const bullets = asArray(f.bullets).map((b) => clean(b, 300)).filter(Boolean).slice(0, 8);
  if (etalon.length < 10 || bullets.length < 1) return null;
  return { etalon, bullets };
}

/**
 * Normalize one reviewer answer. Issues are computed BY CODE from the structured fields so a reviewer
 * that says "ok" while its own fields disagree cannot pass an item.
 * @returns {{ok: boolean, kind: string, verdict?: string, confidence?: string, issues?: object[], fix?: object|null, raw?: object, error?: string}}
 */
function parseReviewResponse(kind, content, item) {
  const obj = parseJsonLoose(content);
  if (!obj || typeof obj !== 'object') return { ok: false, kind, error: 'bad_json' };
  const confidence = obj.confidence === 'low' ? 'low' : 'high';
  if (kind === 'mcq') {
    const issues = normIssues(obj.issues, MCQ_CODES);
    const key = String((item && item.answer_key) || '').toUpperCase();
    const own = LETTERS.includes(String(obj.own_choice || '').toUpperCase()) ? String(obj.own_choice).toUpperCase() : null;
    if (own == null) addIssue(issues, 'no_correct', 'block', 'reviewer found no option supported by the fragments');
    else if (key && own !== key) addIssue(issues, 'key_mismatch', 'block', `reviewer chose ${own}, key is ${key}`);
    const also = letters(obj.also_defensible).filter((l) => l !== own && l !== key);
    if (also.length) addIssue(issues, 'multiple_correct', 'block', `also defensible: ${also.join(',')}`);
    if (own != null && obj.polarity_ok === false) addIssue(issues, 'polarity', 'block', 'chosen option has the opposite polarity to the question');
    if (own != null && obj.pairs_supported === false) addIssue(issues, 'unsupported_pair', 'block', 'a pair or statement of the chosen option is not in the fragments');
    const hints = letters(obj.hint_words);
    if (hints.length) addIssue(issues, 'hint_words', 'soft', `tell-tale words in: ${hints.join(',')}`);
    const absurd = letters(obj.absurd);
    if (absurd.length >= 2) addIssue(issues, 'distractor_absurd', 'soft', `absurd options: ${absurd.join(',')}`);
    const blocking = issues.some((i) => i.severity === 'block');
    const fix = blocking ? validMcqFix(obj.fix, item && item.item_id) : null;
    const verdict = !blocking ? 'ok' : fix ? 'fix' : 'reject';
    return { ok: true, kind, verdict, confidence, issues, fix, own_choice: own, raw: { verdict_model: String(obj.verdict || '') } };
  }
  const issues = normIssues(obj.issues, ETALON_CODES);
  if (obj.covers_every_part === false) addIssue(issues, 'part_uncovered', 'block', 'a part of the question is not answered');
  if (obj.defines_named_terms === false) addIssue(issues, 'term_undefined', 'block', 'a term named in the question is not defined');
  if (obj.on_topic === false) addIssue(issues, 'off_topic', 'soft', 'the etalon drifts to a neighbouring topic');
  if (obj.grounded === false) addIssue(issues, 'ungrounded', 'block', 'claims are not supported by the fragments');
  if (obj.contradiction === true) addIssue(issues, 'contradiction', 'block', 'the etalon contradicts the fragments or itself');
  const blocking = issues.some((i) => i.severity === 'block');
  const fix = blocking ? validEtalonFix(obj.fix) : null;
  const verdict = !blocking ? 'ok' : fix ? 'fix' : 'reject';
  return { ok: true, kind, verdict, confidence, issues, fix, raw: { verdict_model: String(obj.verdict || '') } };
}

// ------------------------------------------------------------------ decision

/**
 * Item-level decision from the reviewed parts. `parts` = { mcq?: parsed, etalon?: parsed }.
 * One repair attempt only (the reviewer's own fix, re-validated by the deterministic guards); no second pass.
 *   etalon reject / fix unusable -> needs_review (hidden)
 *   mcq reject / fix unusable    -> A-D dropped, etalon kept (own_words)
 *   locked (manual_lock)         -> content is never changed; anything but ok -> needs_review
 * @returns {{status: string, verdict: string, issues: object[], patch: object|null, applied: boolean}}
 */
function decideItem(item, parts, opts) {
  const o = opts || {};
  const it = item || {};
  const p = parts || {};
  const issues = [];
  for (const k of ['mcq', 'etalon']) {
    if (p[k] && p[k].ok) for (const i of p[k].issues) issues.push({ ...i, part: k });
  }
  const mcq = p.mcq && p.mcq.ok ? p.mcq : null;
  const eta = p.etalon && p.etalon.ok ? p.etalon : null;
  const keep = o.keep_status || it.review_status || STATUS.PENDING;
  const base = keep === STATUS.PENDING || keep === STATUS.LEGACY ? STATUS.OK : keep;

  const allOk = (!mcq || mcq.verdict === 'ok') && (!eta || eta.verdict === 'ok');
  if (allOk) {
    const weakFlag = asArray(it.gen_flags).includes('etalon_check_failed') && eta && eta.confidence === 'low';
    if (weakFlag) return { status: STATUS.NEEDS_REVIEW, verdict: 'reject', issues, patch: null, applied: false };
    return { status: o.locked ? keep : base, verdict: 'ok', issues, patch: null, applied: false };
  }
  if (o.locked) {
    return { status: STATUS.NEEDS_REVIEW, verdict: 'reject', issues, patch: null, applied: false };
  }
  const patch = {};
  let changed = false;
  let dropped = false;
  if (eta && eta.verdict !== 'ok') {
    if (eta.verdict === 'fix' && eta.fix) {
      patch.etalon = eta.fix.etalon;
      patch.bullets = eta.fix.bullets;
      changed = true;
    } else {
      return { status: STATUS.NEEDS_REVIEW, verdict: 'reject', issues, patch: null, applied: false };
    }
  }
  if (mcq && mcq.verdict !== 'ok') {
    if (mcq.verdict === 'fix' && mcq.fix) {
      Object.assign(patch, mcq.fix);
      changed = true;
    } else {
      Object.assign(patch, { choice_a: null, choice_b: null, choice_c: null, choice_d: null, answer_key: null, why_wrong: null });
      dropped = true;
    }
  }
  const status = changed ? STATUS.FIXED : dropped ? STATUS.OWN_WORDS : base;
  return { status, verdict: changed ? 'fix' : 'reject', issues, patch, applied: true };
}

module.exports = {
  PROMPT_VERSION,
  LETTERS,
  STATUS,
  VISIBLE_STATUSES,
  MCQ_CODES,
  ETALON_CODES,
  ALL_CODES,
  MODEL,
  MAX_TOKENS,
  DEFAULT_PRICES,
  SYSTEM_MCQ,
  SYSTEM_ETALON,
  parseJsonLoose,
  slotPosition,
  mcqGuards,
  slotMcq,
  itemHasMcq,
  fragmentList,
  buildReviewUser,
  buildReviewRequest,
  estimateReviewCostUsd,
  parseReviewResponse,
  decideItem,
};
