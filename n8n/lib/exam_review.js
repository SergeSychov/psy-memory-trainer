'use strict';

/**
 * Expert reviewer for generated exam items (prompt version exam_review_v2).
 *
 * A second, judge-only LLM pass (never writes new questions from scratch): it receives ONE part of
 * an item together with the same fragments the generator saw, and reports problems.
 *   mcq kind    - question + options A-D + the marked key (shown LAST). The reviewer first checks the key
 *                 against the polarity and the named terms of the question, argues against the key, and only
 *                 then solves the question itself (own_choice); code compares own_choice with answer_key.
 *   etalon kind - question + etalon + bullets: every part answered, named terms defined, on topic.
 *
 * v2 evidence rule (computed by code, not trusted from the model): a BLOCK issue must carry a verbatim quote
 * that is really found in the fragments (contradiction: also in the etalon; part/term gaps: the named part or
 * term is really in the question). Without a verified quote the issue is downgraded to soft and cannot hide an
 * item. `ungrounded` is always soft and needs a quoted etalon claim plus a stated evidence gap.
 *
 * Pure functions, no network, no secrets, no course texts (the prompts below are generic).
 *   buildReviewRequest(kind, item, fragments, opts) -> { request_body, user, system }
 *   parseReviewResponse(kind, content, item, fragments) -> normalized part verdict (issues computed by code)
 *   decideItem(item, parts, opts)                   -> { status, verdict, issues, patch, applied }
 *   mcqGuards / slotMcq                             -> deterministic MCQ filters shared with psy_12 Gen Parse
 *   estimateReviewCostUsd(...)                      -> pre-flight projection for the budget gate
 *
 * review_status: pending | ok | fixed | own_words | needs_review | legacy
 * visible in training: ok, fixed, own_words, legacy, needs_review (soft flag: marked for the owner, never auto-hidden).
 */

const PROMPT_VERSION = 'exam_review_v2';
const LETTERS = ['A', 'B', 'C', 'D'];
const MAX_FRAGMENTS = 6; // = RETRIEVAL.top_k of exam_retrieval.js: the reviewer sees what the generator saw

const STATUS = Object.freeze({
  PENDING: 'pending',
  OK: 'ok',
  FIXED: 'fixed',
  OWN_WORDS: 'own_words',
  NEEDS_REVIEW: 'needs_review',
  LEGACY: 'legacy',
});
const VISIBLE_STATUSES = Object.freeze([STATUS.OK, STATUS.FIXED, STATUS.OWN_WORDS, STATUS.LEGACY, STATUS.NEEDS_REVIEW]);

const MCQ_CODES = Object.freeze([
  'key_mismatch', 'polarity', 'multiple_correct', 'no_correct', 'distractor_true', 'distractor_absurd',
  'unsupported_pair', 'hint_words', 'vague_option', 'mcq_other',
]);
const ETALON_CODES = Object.freeze([
  'part_uncovered', 'term_undefined', 'off_topic', 'ungrounded', 'contradiction', 'explanation_mismatch', 'etalon_other',
]);
const ALL_CODES = Object.freeze([...MCQ_CODES, ...ETALON_CODES]);

const MODEL = 'deepseek-flash';
const MAX_TOKENS = Object.freeze({ mcq: 1000, etalon: 1100 });
// Thinking mode counts the reasoning tokens in completion_tokens: leave room for them.
const MAX_TOKENS_THINKING = Object.freeze({ mcq: 4000, etalon: 3500 });
const DEFAULT_PRICES = Object.freeze({ miss: 0.3, hit: 0.006, out: 1.2 });

const QUOTE_RULE = 'Цитата — дословный отрывок (до 200 символов) из фрагментов, без изменений. Если подходящей цитаты нет, оставь поле пустым: проблема без цитаты не считается блокирующей.';

const SYSTEM_MCQ = [
  'Ты строгий проверяющий вопросов с выбором ответа для экзамена по психологии. Ты не придумываешь вопросы заново, а ищешь ошибки в готовом.',
  'Тебе даны вопрос, четыре варианта A–D, фрагменты материалов курса и вариант, отмеченный как верный (ключ, он указан в конце). Истина — только то, что написано во фрагментах. Ключу не доверяй: твоя задача — проверить его.',
  'Работай строго по шагам:',
  '1. stem: прочитай вопрос как вопрос, а не как заголовок темы. polarity — о каком по знаку явлении спрашивают: negative (нарушения, ошибки, неблагоприятное, «дис-», «не-»), positive или neutral. named_terms — термины и понятия, названные в вопросе.',
  '2. key_check (ещё до собственного решения): проверь отмеченный ключ. matches_polarity — описывает ли ключ явление с тем же знаком, что в вопросе (вопрос про дисгармоничное — ключ не про гармоничное; про нарушение — не про норму). terms_ok — относится ли ключ именно к названным в вопросе терминам, а не к соседним или противоположным. counter_argument — самый сильный довод (1–2 предложения), почему ключ может быть НЕВЕРНЫМ. counter_quote — цитата из фрагментов, на которой этот довод держится. key_is_wrong — true только если такая цитата есть и она показывает, что ключ не отвечает на вопрос.',
  '3. own_choice: теперь реши сам по фрагментам, как будто ключа нет: буква A–D, а если ни один вариант не подходит или фрагменты не дают ответа — null. own_quote — цитата из фрагментов, подтверждающая твой выбор.',
  'Если own_choice совпал с отмеченным ключом, не ставь key_mismatch и укажи key_is_wrong=false: это не расхождение ключа.',
  '4. also_defensible: буквы ДРУГИХ вариантов, которые тоже можно защитить по фрагментам. Нет таких — []. also_quote — цитата в их поддержку.',
  '5. absurd: буквы вариантов, не связанных с вопросом или нелепых. Хороший неверный вариант — типичная путаница с соседним понятием, а не нелепость.',
  '6. pairs_supported: true, если все пары «термин — определение» и утверждения варианта-ключа прямо есть во фрагментах. Если false — укажи цитату в counter_quote.',
  '7. hint_words: буквы вариантов со словами-подсказками («только», «исключительно», «всегда», «никогда», «единственный», «полностью»), которых нет в остальных вариантах, или с формулировкой «все перечисленные» / «ничего из перечисленного».',
  QUOTE_RULE,
  'Не придирайся к стилю, длине и орфографии. Отмечай блокирующую проблему только с цитатой.',
  'issues: необязательный список {"code","severity","quote","detail"}. code только из: ' + MCQ_CODES.join(', ') + '. severity: block или soft. quote — цитата из фрагментов (для block обязательна). detail — до 140 символов, без цитат из вопроса.',
  'verdict: ok (проблем нет), fix (можешь исправить блок по фрагментам) или reject (исправить по фрагментам нельзя). confidence: high или low.',
  'fix только при verdict fix: {"correct","wrong":[3 строки],"why_wrong":[3 строки],"explanation_simple"}. Один верный вариант (по фрагментам, с той же полярностью, что в вопросе) и три неверных одной длины и формы, типичная путаница с соседними понятиями из тех же фрагментов, ни один неверный не является правдой, без слов-подсказок. Пары «X — Y» бери только из фрагментов. explanation_simple — 1–3 предложения, бытовой пример.',
  'Ответ — только JSON без пояснений:',
  '{"stem":{"polarity":"negative","named_terms":[]},"key_check":{"matches_polarity":true,"terms_ok":true,"counter_argument":"","counter_quote":"","key_is_wrong":false},"own_choice":"A","own_quote":"","also_defensible":[],"also_quote":"","absurd":[],"pairs_supported":true,"hint_words":[],"issues":[],"verdict":"ok","confidence":"high","fix":null}',
].join('\n');

const SYSTEM_ETALON = [
  'Ты строгий проверяющий эталонов ответа для экзамена по психологии. Ты не пишешь ответ заново, а ищешь ошибки в готовом.',
  'Тебе даны экзаменационный вопрос, фрагменты материалов курса, эталон ответа и опорные пункты. Истина — только то, что написано во фрагментах.',
  'Проверь:',
  '1. covers_every_part: разбей вопрос на части (по точке, «и», запятой, «особенности», «причины и …», «типы …»). Эталон отвечает на КАЖДУЮ часть? Если false, укажи uncovered_part (дословный кусок вопроса, на который нет ответа) и uncovered_fragment_quote (цитата из фрагментов, где этот ответ есть; если во фрагментах его нет, поле пустое).',
  '2. defines_named_terms: каждый термин, названный в вопросе, определён или объяснён в эталоне до перечисления видов и признаков. Если false, укажи undefined_term (дословно из вопроса) и term_fragment_quote (цитата из фрагментов с определением; если во фрагментах определения нет, поле пустое).',
  '3. on_topic: эталон не уходит в соседние темы и не добавляет факты из чужого вопроса.',
  '4. ungrounded_claims: утверждения эталона, которых нет во фрагментах и которые нельзя считать общеизвестными: [{"claim":"дословный отрывок из эталона","gap":"чего именно не хватает во фрагментах"}]. Нет таких — []. Если фрагменты слабо покрывают вопрос и эталон — общий ответ без ссылок на курс, это не ошибка.',
  '5. contradiction: true, если эталон противоречит фрагментам или сам себе. Тогда обязательны contradiction_etalon_quote (дословно из эталона или пунктов) и contradiction_fragment_quote (дословно из фрагментов).',
  QUOTE_RULE,
  'Не придирайся к стилю, длине и орфографии. Блокирующая проблема существует только с цитатой из фрагментов.',
  'issues: необязательный список {"code","severity","quote","detail"}. code только из: ' + ETALON_CODES.join(', ') + '. severity: block или soft. quote — цитата из фрагментов (для block обязательна). detail — до 140 символов, без цитат из вопроса.',
  'verdict: ok, fix (можешь исправить по фрагментам) или reject. confidence: high или low.',
  'fix только при verdict fix: {"etalon","bullets"}. etalon — 2–5 предложений понятным языком (до 8 для вопроса из нескольких частей), только на фрагментах, термины вопроса определены в начале; bullets — 2–6 коротких опорных пунктов.',
  'Ответ — только JSON без пояснений:',
  '{"covers_every_part":true,"uncovered_part":"","uncovered_fragment_quote":"","defines_named_terms":true,"undefined_term":"","term_fragment_quote":"","on_topic":true,"ungrounded_claims":[],"contradiction":false,"contradiction_etalon_quote":"","contradiction_fragment_quote":"","issues":[],"verdict":"ok","confidence":"high","fix":null}',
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
  return asArray(fragments).map((f) => (typeof f === 'string' ? f : f && f.text)).map((f) => clean(f, 1200)).filter(Boolean).slice(0, MAX_FRAGMENTS);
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
    // The key goes last: the reviewer must check it (polarity, terms, counter-argument) before solving.
    lines.push('', `ОТМЕЧЕННЫЙ КЛЮЧ: ${String(it.answer_key || '').toUpperCase()}`);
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
 * @param {Array<string|{text:string}>} fragments the same top-6 fragments the generator saw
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
    max_tokens: o.max_tokens || (o.thinking === true ? MAX_TOKENS_THINKING : MAX_TOKENS)[kind],
    temperature: 0,
    response_format: { type: 'json_object' },
    stream: false,
  };
  const provider = o.provider || 'deepseek';
  if (provider === 'qwen') {
    // DashScope compatible-mode uses enable_thinking, not DeepSeek's thinking object.
    // The workspace base URL is not part of this body: it belongs in the HTTP node / n8n env, never in git.
    body.model = o.model || 'qwen-flash';
    body.enable_thinking = o.thinking === true;
  } else if (o.thinking === true) body.thinking = { type: 'enabled' };
  else body.thinking = { type: 'disabled' };
  return { kind, system, user, request_body: body, provider };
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

function addIssue(issues, code, severity, detail) {
  if (!issues.some((i) => i.code === code)) issues.push({ code, severity, detail });
}

// ---- evidence (verbatim quotes), checked by code

function normText(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();
}

/**
 * True when `quote` is a real, non-trivial verbatim excerpt of one of `sources` (case, punctuation and
 * whitespace are ignored; «…» / «...» may join several excerpts, each of them must be found).
 */
function quoteFound(quote, sources) {
  const pieces = String(quote == null ? '' : quote).split(/…|\.{3}/).map(normText).filter(Boolean);
  if (!pieces.length || pieces.some((p) => p.length < 8)) return false;
  const hay = ` ${asArray(sources).map(normText).join(' | ')} `;
  return pieces.every((p) => hay.includes(` ${p} `) || hay.includes(p));
}

/** Add an issue that is blocking only when its evidence was verified; otherwise it stays soft. */
function addEvidenced(issues, code, verified, detail) {
  if (issues.some((i) => i.code === code && i.severity === 'block')) return;
  const soft = issues.findIndex((i) => i.code === code);
  if (soft >= 0) issues.splice(soft, 1);
  issues.push({ code, severity: verified ? 'block' : 'soft', detail: verified ? detail : `${detail} (no verified quote)`, ...(verified ? {} : { unverified: true }) });
}

/** Model-supplied issues: only allowed codes; `block` needs a quote found in the fragments, else soft. */
function normIssues(list, allowed, fragments) {
  const out = [];
  for (const raw of asArray(list)) {
    if (!raw || typeof raw !== 'object') continue;
    const code = String(raw.code || '').trim();
    if (!allowed.includes(code)) continue;
    const wantsBlock = raw.severity !== 'soft' && code !== 'ungrounded';
    const verified = wantsBlock && quoteFound(raw.quote, fragments);
    const issue = { code, severity: verified ? 'block' : 'soft', detail: clean(raw.detail, 160) };
    if (wantsBlock && !verified) issue.unverified = true;
    out.push(issue);
  }
  return out;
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
function parseReviewResponse(kind, content, item, fragments) {
  const obj = parseJsonLoose(content);
  if (!obj || typeof obj !== 'object') return { ok: false, kind, error: 'bad_json' };
  const confidence = obj.confidence === 'low' ? 'low' : 'high';
  // the SAME fragments the reviewer saw: quotes are verified against them (none given -> nothing can block)
  const fr = fragmentList(fragments);
  return kind === 'mcq' ? parseMcq(obj, item, confidence, fr) : parseEtalon(obj, item, confidence, fr);
}

function parseMcq(obj, item, confidence, fr) {
  const issues = normIssues(obj.issues, MCQ_CODES, fr);
  const kc = asObject(obj.key_check);
  const key = String((item && item.answer_key) || '').toUpperCase();
  const own = LETTERS.includes(String(obj.own_choice || '').toUpperCase()) ? String(obj.own_choice).toUpperCase() : null;
  const counterOk = quoteFound(kc.counter_quote, fr);
  const ownOk = quoteFound(obj.own_quote, fr);
  const alsoOk = quoteFound(obj.also_quote, fr);
  if (own == null) addEvidenced(issues, 'no_correct', counterOk, 'reviewer found no option supported by the fragments');
  else if (key && own !== key) addEvidenced(issues, 'key_mismatch', ownOk || counterOk, `reviewer chose ${own}, key is ${key}`);
  // own_choice === key: the reviewer actually agrees with the key. Drop key_mismatch even if the
  // model also set key_is_wrong or listed it in issues (known Qwen self-contradiction).
  if (kc.key_is_wrong === true && own !== key) addEvidenced(issues, 'key_mismatch', counterOk, 'the key does not answer the question');
  if (own && key && own === key) {
    for (let i = issues.length - 1; i >= 0; i -= 1) {
      if (issues[i].code === 'key_mismatch') issues.splice(i, 1);
    }
  }
  if (kc.matches_polarity === false) addEvidenced(issues, 'polarity', counterOk, 'the key has the opposite polarity to the question');
  if (kc.terms_ok === false) addEvidenced(issues, 'unsupported_pair', counterOk, 'the key is about other terms than the question names');
  if (obj.pairs_supported === false) addEvidenced(issues, 'unsupported_pair', counterOk, 'a pair or statement of the key is not in the fragments');
  const also = letters(obj.also_defensible).filter((l) => l !== own && l !== key);
  if (also.length) addEvidenced(issues, 'multiple_correct', alsoOk, `also defensible: ${also.join(',')}`);
  const hints = letters(obj.hint_words);
  if (hints.length) addIssue(issues, 'hint_words', 'soft', `tell-tale words in: ${hints.join(',')}`);
  const absurd = letters(obj.absurd);
  if (absurd.length >= 2) addIssue(issues, 'distractor_absurd', 'soft', `absurd options: ${absurd.join(',')}`);
  const blocking = issues.some((i) => i.severity === 'block');
  const fix = blocking ? validMcqFix(obj.fix, item && item.item_id) : null;
  const verdict = !blocking ? 'ok' : fix ? 'fix' : 'reject';
  const unverified = issues.filter((i) => i.unverified).length;
  return { ok: true, kind: 'mcq', verdict, confidence, issues, fix, own_choice: own, unverified, raw: { verdict_model: String(obj.verdict || '') } };
}

function parseEtalon(obj, item, confidence, fr) {
  const q = clean(item && item.question_text);
  const eta = [clean(item && item.etalon), ...asArray(item && item.bullets).map((b) => clean(b))];
  const issues = normIssues(obj.issues, ETALON_CODES, fr);
  if (obj.covers_every_part === false) {
    addEvidenced(issues, 'part_uncovered', quoteFound(obj.uncovered_part, [q]) && quoteFound(obj.uncovered_fragment_quote, fr), 'a part of the question is not answered');
  }
  if (obj.defines_named_terms === false) {
    addEvidenced(issues, 'term_undefined', quoteFound(obj.undefined_term, [q]) && quoteFound(obj.term_fragment_quote, fr), 'a term named in the question is not defined');
  }
  if (obj.on_topic === false) addIssue(issues, 'off_topic', 'soft', 'the etalon drifts to a neighbouring topic');
  const gaps = asArray(obj.ungrounded_claims).filter((c) => c && typeof c === 'object' && clean(c.gap) && quoteFound(c.claim, eta));
  if (gaps.length) addIssue(issues, 'ungrounded', 'soft', `${gaps.length} claim(s) without support in the fragments`);
  else {
    // a bare "ungrounded" from the model without a quoted claim and gap is dropped
    const i = issues.findIndex((x) => x.code === 'ungrounded');
    if (i >= 0) issues.splice(i, 1);
  }
  if (obj.contradiction === true) {
    addEvidenced(issues, 'contradiction', quoteFound(obj.contradiction_etalon_quote, eta) && quoteFound(obj.contradiction_fragment_quote, fr), 'the etalon contradicts the fragments or itself');
  }
  for (const i of issues) if (i.code === 'ungrounded') i.severity = 'soft';
  const blocking = issues.some((i) => i.severity === 'block');
  const fix = blocking ? validEtalonFix(obj.fix) : null;
  const verdict = !blocking ? 'ok' : fix ? 'fix' : 'reject';
  const unverified = issues.filter((i) => i.unverified).length;
  return { ok: true, kind: 'etalon', verdict, confidence, issues, fix, unverified, raw: { verdict_model: String(obj.verdict || '') } };
}

// ------------------------------------------------------------------ decision

/**
 * Item-level decision from the reviewed parts. `parts` = { mcq?: parsed, etalon?: parsed }.
 * One repair attempt only (the reviewer's own fix, re-validated by the deterministic guards); no second pass.
 *   etalon reject / fix unusable -> needs_review (visible soft flag; no auto-hide)
 *   mcq reject / fix unusable    -> A-D dropped, etalon kept (own_words)
 *   locked (manual_lock)         -> content is never changed; anything but ok -> needs_review
 *   soft_only                    -> never patch the item; problems become needs_review (still visible)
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
  // Production default for this deploy: mark for the owner, never hide, never rewrite the question.
  if (o.soft_only) {
    return { status: STATUS.NEEDS_REVIEW, verdict: 'reject', issues, patch: null, applied: false };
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
  MAX_TOKENS_THINKING,
  quoteFound,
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
