'use strict';

/** exam_review_v2: synthetic items only (no course text, ids or secrets). */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const R = require('./exam_review');

const ITEM = {
  item_id: 'item-synthetic-1',
  question_text: 'Что такое Фоо?',
  etalon: 'Фоо — условное понятие для проверки. Оно делится на два вида.',
  bullets: ['пункт один', 'пункт два'],
  choice_a: 'Фоо — условное понятие',
  choice_b: 'Бар — условное понятие',
  choice_c: 'Баз — условное понятие',
  choice_d: 'Квукс — условное понятие',
  answer_key: 'A',
  coverage: 'strong',
  review_status: 'pending',
};
const FRAGS = ['Фоо — условное понятие, которое делится на два вида.', 'Бар — другое понятие, не связанное с Фоо.', 'Баз — третье понятие из соседней темы.'];
const Q1 = 'Бар — другое понятие'; // verbatim from FRAGS[1]
const Q0 = 'Фоо — условное понятие, которое делится'; // verbatim from FRAGS[0]

const goodFix = {
  correct: 'Фоо — условное понятие',
  wrong: ['Бар — другое понятие', 'Баз — третье понятие', 'Квукс — четвёртое понятие'],
  why_wrong: ['а', 'б', 'в'],
  explanation_simple: 'Пример.',
};

test('prompt is generic, v2: key check before solving, argue against the key, quotes required, JSON-only answer', () => {
  assert.equal(R.PROMPT_VERSION, 'exam_review_v2');
  assert.match(R.SYSTEM_MCQ, /own_choice/);
  assert.match(R.SYSTEM_MCQ, /Если own_choice совпал с отмеченным ключом/);
  assert.match(R.SYSTEM_MCQ, /положительном или отрицательном|negative/);
  assert.match(R.SYSTEM_MCQ, /key_check/);
  assert.match(R.SYSTEM_MCQ, /matches_polarity/);
  assert.match(R.SYSTEM_MCQ, /named_terms/);
  assert.match(R.SYSTEM_MCQ, /counter_argument/);
  assert.match(R.SYSTEM_MCQ, /ещё до собственного решения/); // key is checked BEFORE solving
  assert.ok(R.SYSTEM_MCQ.indexOf('key_check (ещё до') < R.SYSTEM_MCQ.indexOf('own_choice: теперь реши'));
  assert.match(R.SYSTEM_MCQ, /дословный отрывок/);
  assert.match(R.SYSTEM_ETALON, /uncovered_fragment_quote/);
  assert.match(R.SYSTEM_ETALON, /ungrounded_claims/);
  assert.match(R.SYSTEM_ETALON, /contradiction_fragment_quote/);
  assert.match(R.SYSTEM_MCQ, /только JSON/);
  for (const code of R.ALL_CODES) assert.match(code, /^[a-z_]+$/);
});

test('mcq request shows the marked key LAST (after the options); temperature 0, thinking off by default, json', () => {
  const r = R.buildReviewRequest('mcq', ITEM, FRAGS);
  assert.equal(r.request_body.temperature, 0);
  assert.deepEqual(r.request_body.thinking, { type: 'disabled' });
  assert.deepEqual(r.request_body.response_format, { type: 'json_object' });
  assert.equal(r.request_body.model, 'deepseek-flash');
  assert.equal(r.request_body.max_tokens, R.MAX_TOKENS.mcq);
  assert.match(r.user, /ВАРИАНТЫ\nA\. Фоо — условное понятие\nB\. /);
  assert.match(r.user, /D\. Квукс — условное понятие\n\nОТМЕЧЕННЫЙ КЛЮЧ: A$/);
  assert.doesNotMatch(r.user, /ЭТАЛОН/);
  assert.match(r.user, /\[1\] Фоо — условное понятие/);
});

test('etalon request carries etalon and bullets, not the options', () => {
  const r = R.buildReviewRequest('etalon', ITEM, FRAGS);
  assert.match(r.user, /ЭТАЛОН\nФоо — условное/);
  assert.match(r.user, /• пункт один/);
  assert.doesNotMatch(r.user, /ВАРИАНТЫ/);
  const flagged = R.buildReviewRequest('etalon', { ...ITEM, gen_flags: ['etalon_check_failed'] }, FRAGS);
  assert.match(flagged.user, /самопроверка генератора/);
  const weak = R.buildReviewRequest('etalon', { ...ITEM, coverage: 'weak' }, FRAGS);
  assert.match(weak.user, /слабо покрывают/);
});

test('qwen provider: enable_thinking off by default, no DeepSeek thinking field, default model qwen-flash', () => {
  const b = R.buildReviewRequest('mcq', ITEM, FRAGS, { provider: 'qwen' }).request_body;
  assert.equal(b.enable_thinking, false);
  assert.equal(b.model, 'qwen-flash');
  assert.ok(!('thinking' in b));
  const on = R.buildReviewRequest('mcq', ITEM, FRAGS, { provider: 'qwen', thinking: true }).request_body;
  assert.equal(on.enable_thinking, true);
  assert.equal(R.buildReviewRequest('mcq', ITEM, FRAGS, { provider: 'qwen', model: 'qwen-plus' }).request_body.model, 'qwen-plus');
  // default provider is unchanged (DeepSeek)
  const d = R.buildReviewRequest('mcq', ITEM, FRAGS).request_body;
  assert.deepEqual(d.thinking, { type: 'disabled' });
  assert.ok(!('enable_thinking' in d));
  assert.equal(d.model, 'deepseek-flash');
});

test('thinking is explicit and gets a larger output allowance (reasoning tokens count as output)', () => {
  const t = R.buildReviewRequest('mcq', ITEM, FRAGS, { thinking: true }).request_body;
  assert.deepEqual(t.thinking, { type: 'enabled' });
  assert.equal(t.max_tokens, R.MAX_TOKENS_THINKING.mcq);
  assert.ok(R.MAX_TOKENS_THINKING.mcq > R.MAX_TOKENS.mcq);
  assert.equal(R.buildReviewRequest('etalon', ITEM, FRAGS, { thinking: true }).request_body.max_tokens, R.MAX_TOKENS_THINKING.etalon);
});

test('quoteFound: verbatim only (case/punctuation/whitespace ignored), too short or invented quotes fail', () => {
  assert.equal(R.quoteFound('бар — другое  ПОНЯТИЕ', FRAGS), true);
  assert.equal(R.quoteFound('Фоо — условное понятие… два вида', FRAGS), true); // pieces joined by an ellipsis, each found
  assert.equal(R.quoteFound('Фоо — выдуманное понятие', FRAGS), false);
  assert.equal(R.quoteFound('Фоо', FRAGS), false); // too short to be evidence
  assert.equal(R.quoteFound('', FRAGS), false);
  assert.equal(R.quoteFound(Q1, []), false);
});

const mcqJ = (o) => JSON.stringify({ stem: { polarity: 'neutral', named_terms: [] }, key_check: { matches_polarity: true, terms_ok: true, counter_argument: '', counter_quote: '', key_is_wrong: false }, own_choice: 'A', own_quote: Q0, also_defensible: [], absurd: [], pairs_supported: true, hint_words: [], issues: [], verdict: 'ok', ...o });
const P = (kind, json, item = ITEM) => R.parseReviewResponse(kind, json, item, FRAGS);

test('mcq parse: reviewer agrees with the key and nothing else is wrong -> ok', () => {
  const p = P('mcq', mcqJ({}));
  assert.equal(p.verdict, 'ok');
  assert.deepEqual(p.issues, []);
});

test('mcq parse: own_choice equals the key -> drop key_mismatch (even if key_is_wrong or issues list it)', () => {
  const p = P('mcq', mcqJ({
    own_choice: 'A',
    key_check: { matches_polarity: true, terms_ok: true, counter_argument: 'довод', counter_quote: Q1, key_is_wrong: true },
    issues: [{ code: 'key_mismatch', severity: 'block', quote: Q1, detail: 'модель сама себе противоречит' }],
  }));
  assert.ok(!p.issues.some((i) => i.code === 'key_mismatch'));
  assert.equal(p.own_choice, 'A');
  assert.equal(p.verdict, 'ok');
});

test('mcq parse v2: own choice differs from the key -> key_mismatch BLOCK only with a verified quote', () => {
  const withQuote = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1 }));
  assert.equal(withQuote.verdict, 'reject');
  assert.ok(withQuote.issues.some((i) => i.code === 'key_mismatch' && i.severity === 'block'));
  // no quote / an invented quote: only soft, the item is NOT flagged
  for (const own_quote of ['', 'выдуманный отрывок которого нет']) {
    const p = P('mcq', mcqJ({ own_choice: 'C', own_quote }));
    assert.equal(p.verdict, 'ok');
    assert.ok(p.issues.some((i) => i.code === 'key_mismatch' && i.severity === 'soft' && i.unverified));
    assert.equal(p.unverified, 1);
  }
  const fixed = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1, verdict: 'fix', fix: goodFix }));
  assert.equal(fixed.verdict, 'fix');
  assert.equal(fixed.fix['choice_' + fixed.fix.answer_key.toLowerCase()], goodFix.correct);
});

test('mcq parse v2: arguing against the key - polarity, terms, key_is_wrong need counter_quote', () => {
  const kc = (o) => ({ key_check: { matches_polarity: true, terms_ok: true, counter_argument: 'довод', counter_quote: Q1, key_is_wrong: false, ...o } });
  const pol = P('mcq', mcqJ(kc({ matches_polarity: false })));
  assert.ok(pol.issues.some((i) => i.code === 'polarity' && i.severity === 'block'));
  const terms = P('mcq', mcqJ(kc({ terms_ok: false })));
  assert.ok(terms.issues.some((i) => i.code === 'unsupported_pair' && i.severity === 'block'));
  const wrong = P('mcq', mcqJ({ ...kc({ key_is_wrong: true }), own_choice: 'C' }));
  assert.ok(wrong.issues.some((i) => i.code === 'key_mismatch' && i.severity === 'block'));
  assert.equal(wrong.verdict, 'reject');
  // the same claims without a verified quote do not block
  const noq = P('mcq', mcqJ(kc({ matches_polarity: false, terms_ok: false, key_is_wrong: true, counter_quote: 'нет такой цитаты в тексте' })));
  assert.equal(noq.verdict, 'ok');
  assert.ok(noq.issues.every((i) => i.severity === 'soft' && i.unverified));
  // a block never survives without fragments to check against
  assert.equal(R.parseReviewResponse('mcq', mcqJ(kc({ matches_polarity: false })), ITEM).verdict, 'ok');
});

test('mcq parse v2: null choice, second defensible option, pair, hints, absurd', () => {
  const nul = P('mcq', mcqJ({ own_choice: null, key_check: { counter_quote: Q1 } }));
  assert.ok(nul.issues.some((i) => i.code === 'no_correct' && i.severity === 'block'));
  assert.ok(P('mcq', mcqJ({ own_choice: null })).issues.some((i) => i.code === 'no_correct' && i.severity === 'soft'));
  const multi = P('mcq', mcqJ({ also_defensible: ['B', 'A'], also_quote: Q1 }));
  assert.ok(multi.issues.some((i) => i.code === 'multiple_correct' && i.severity === 'block'));
  assert.equal(P('mcq', mcqJ({ also_defensible: ['B'] })).verdict, 'ok');
  const pair = P('mcq', mcqJ({ pairs_supported: false, key_check: { counter_quote: Q1 } }));
  assert.ok(pair.issues.some((i) => i.code === 'unsupported_pair' && i.severity === 'block'));
  const soft = P('mcq', mcqJ({ hint_words: ['B', 'C'], absurd: ['B', 'D'] }));
  assert.equal(soft.verdict, 'ok');
  assert.deepEqual(soft.issues.map((i) => [i.code, i.severity]).sort(), [['distractor_absurd', 'soft'], ['hint_words', 'soft']]);
});

test('mcq parse: unknown codes are dropped, bad JSON and fences are handled', () => {
  const p = P('mcq', '```json\n' + JSON.stringify({ own_choice: 'A', issues: [{ code: 'made_up', severity: 'block', quote: Q1 }, { code: 'mcq_other', severity: 'soft', detail: 'x' }] }) + '\n```');
  assert.deepEqual(p.issues.map((i) => i.code), ['mcq_other']);
  assert.equal(P('mcq', 'not json').ok, false);
  // a model-listed block issue needs a verified quote too
  assert.equal(P('mcq', JSON.stringify({ own_choice: 'A', issues: [{ code: 'mcq_other', severity: 'block', quote: Q1 }] })).verdict, 'reject');
  assert.equal(P('mcq', JSON.stringify({ own_choice: 'A', issues: [{ code: 'mcq_other', severity: 'block', quote: 'нет' }] })).verdict, 'ok');
});

test('mcq fix must pass the deterministic guards (hint words, vague options, duplicates)', () => {
  const bad = (fix) => P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1, verdict: 'fix', fix }));
  assert.equal(bad({ ...goodFix, wrong: ['Бар — только так', 'Баз — исключительно так', 'Квукс'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Баз', 'Все перечисленное верно'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Бар', 'Квукс'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Баз'] }).verdict, 'reject');
});

const etaJ = (o) => JSON.stringify({ covers_every_part: true, uncovered_part: '', uncovered_fragment_quote: '', defines_named_terms: true, undefined_term: '', term_fragment_quote: '', on_topic: true, ungrounded_claims: [], contradiction: false, contradiction_etalon_quote: '', contradiction_fragment_quote: '', issues: [], ...o });

test('etalon parse v2: part / term gaps block only with the named part in the question AND a fragment quote', () => {
  assert.equal(P('etalon', etaJ({})).verdict, 'ok');
  const part = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'Что такое Фоо', uncovered_fragment_quote: Q0 }));
  assert.equal(part.verdict, 'reject');
  assert.ok(part.issues.some((i) => i.code === 'part_uncovered' && i.severity === 'block'));
  const term = P('etalon', etaJ({ defines_named_terms: false, undefined_term: 'Фоо', term_fragment_quote: 'Фоо — условное понятие, которое' }));
  assert.equal(term.verdict, 'ok'); // «Фоо» alone is too short to count as evidence in the question
  const term2 = P('etalon', etaJ({ defines_named_terms: false, undefined_term: 'Что такое Фоо', term_fragment_quote: Q0 }));
  assert.ok(term2.issues.some((i) => i.code === 'term_undefined' && i.severity === 'block'));
  // no fragment quote (the fragments do not contain the answer) or an invented part: soft only
  const noq = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'Что такое Фоо', uncovered_fragment_quote: '' }));
  assert.equal(noq.verdict, 'ok');
  assert.ok(noq.issues.some((i) => i.code === 'part_uncovered' && i.severity === 'soft' && i.unverified));
  const fake = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'выдуманная часть вопроса', uncovered_fragment_quote: Q0 }));
  assert.equal(fake.verdict, 'ok');
});

test('etalon parse v2: ungrounded is ALWAYS soft and needs a quoted etalon claim with a stated gap', () => {
  const good = P('etalon', etaJ({ ungrounded_claims: [{ claim: 'Оно делится на два вида', gap: 'во фрагментах нет числа видов' }] }));
  assert.equal(good.verdict, 'ok');
  assert.deepEqual(good.issues.map((i) => [i.code, i.severity]), [['ungrounded', 'soft']]);
  for (const claim of [{ claim: 'такого в эталоне нет вообще', gap: 'г' }, { claim: 'Оно делится на два вида', gap: '' }, 'строка']) {
    assert.deepEqual(P('etalon', etaJ({ ungrounded_claims: [claim] })).issues, []);
  }
  // a bare issue from the model: never blocking, dropped without a quoted claim
  const bare = P('etalon', etaJ({ issues: [{ code: 'ungrounded', severity: 'block', quote: Q0 }] }));
  assert.equal(bare.verdict, 'ok');
  assert.deepEqual(bare.issues, []);
});

test('etalon parse v2: contradiction needs a quote from the etalon AND one from the fragments', () => {
  const both = P('etalon', etaJ({ contradiction: true, contradiction_etalon_quote: 'Оно делится на два вида', contradiction_fragment_quote: Q1 }));
  assert.equal(both.verdict, 'reject');
  assert.ok(both.issues.some((i) => i.code === 'contradiction' && i.severity === 'block'));
  for (const o of [{ contradiction_etalon_quote: '' }, { contradiction_fragment_quote: '' }, { contradiction_etalon_quote: 'нет такого в эталоне' }]) {
    const p = P('etalon', etaJ({ contradiction: true, contradiction_etalon_quote: 'Оно делится на два вида', contradiction_fragment_quote: Q1, ...o }));
    assert.equal(p.verdict, 'ok');
    assert.ok(p.issues.some((i) => i.code === 'contradiction' && i.severity === 'soft' && i.unverified));
  }
  const off = P('etalon', etaJ({ on_topic: false }));
  assert.equal(off.verdict, 'ok'); // soft only
  const fixed = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'Что такое Фоо', uncovered_fragment_quote: Q0, verdict: 'fix', fix: { etalon: 'Фоо — это условное понятие. Затем виды.', bullets: ['а', 'б'] } }));
  assert.equal(fixed.verdict, 'fix');
  const emptyFix = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'Что такое Фоо', uncovered_fragment_quote: Q0, fix: { etalon: 'коротко', bullets: [] } }));
  assert.equal(emptyFix.verdict, 'reject');
});

const ok = (kind) => ({ ok: true, kind, verdict: 'ok', confidence: 'high', issues: [], fix: null });

test('decide: everything ok -> ok; pending/legacy become ok, others keep their status', () => {
  const d = R.decideItem(ITEM, { mcq: ok('mcq'), etalon: ok('etalon') });
  assert.equal(d.status, 'ok');
  assert.equal(d.patch, null);
  assert.equal(R.decideItem({ ...ITEM, review_status: 'legacy' }, { etalon: ok('etalon') }).status, 'ok');
  assert.equal(R.decideItem({ ...ITEM, review_status: 'fixed' }, { etalon: ok('etalon') }).status, 'fixed');
});

test('decide: A-D rejected -> block dropped, etalon kept (own_words)', () => {
  const mcq = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1 }));
  const d = R.decideItem(ITEM, { mcq, etalon: ok('etalon') });
  assert.equal(d.status, 'own_words');
  assert.equal(d.applied, true);
  assert.deepEqual(d.patch, { choice_a: null, choice_b: null, choice_c: null, choice_d: null, answer_key: null, why_wrong: null });
  assert.ok(!('etalon' in d.patch));
});

test('decide: etalon rejected -> needs_review (visible soft flag), nothing is written', () => {
  const eta = P('etalon', etaJ({ covers_every_part: false, uncovered_part: 'Что такое Фоо', uncovered_fragment_quote: Q0 }));
  const d = R.decideItem(ITEM, { mcq: ok('mcq'), etalon: eta });
  assert.equal(d.status, 'needs_review');
  assert.equal(d.patch, null);
  assert.ok(R.VISIBLE_STATUSES.includes(d.status));
});

test('decide: soft_only never patches; problems become a visible needs_review flag', () => {
  const mcq = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1, fix: goodFix }));
  const d = R.decideItem(ITEM, { mcq, etalon: ok('etalon') }, { soft_only: true });
  assert.equal(d.status, 'needs_review');
  assert.equal(d.patch, null);
  assert.equal(d.applied, false);
  assert.ok(R.VISIBLE_STATUSES.includes(d.status));
  const fine = R.decideItem(ITEM, { mcq: ok('mcq'), etalon: ok('etalon') }, { soft_only: true });
  assert.equal(fine.status, 'ok');
  assert.equal(fine.patch, null);
});

test('decide: usable fixes are applied once and give status fixed', () => {
  const mcq = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1, fix: goodFix }));
  const eta = P('etalon', etaJ({ defines_named_terms: false, undefined_term: 'Что такое Фоо', term_fragment_quote: Q0, fix: { etalon: 'Фоо — это условное понятие. Далее виды.', bullets: ['а'] } }));
  const d = R.decideItem(ITEM, { mcq, etalon: eta });
  assert.equal(d.status, 'fixed');
  assert.match(d.patch.etalon, /^Фоо — это/);
  assert.equal(d.patch['choice_' + d.patch.answer_key.toLowerCase()], goodFix.correct);
  assert.equal(d.patch.answer_key, R.LETTERS[R.slotPosition(ITEM.item_id)]);
});

test('decide: etalon fixed but A-D unusable -> fixed etalon + A-D dropped', () => {
  const mcq = P('mcq', mcqJ({ own_choice: null, key_check: { counter_quote: Q1 } }));
  const eta = P('etalon', etaJ({ contradiction: true, contradiction_etalon_quote: 'Оно делится на два вида', contradiction_fragment_quote: Q1, fix: { etalon: 'Исправленный эталон по фрагментам.', bullets: ['а'] } }));
  const d = R.decideItem(ITEM, { mcq, etalon: eta });
  assert.equal(d.status, 'fixed');
  assert.equal(d.patch.choice_a, null);
  assert.equal(d.patch.answer_key, null);
  assert.match(d.patch.etalon, /Исправленный/);
});

test('decide: manual_lock never changes content; a failed verdict only hides the item', () => {
  const mcq = P('mcq', mcqJ({ own_choice: 'C', own_quote: Q1, fix: goodFix }));
  const d = R.decideItem(ITEM, { mcq, etalon: ok('etalon') }, { locked: true });
  assert.equal(d.status, 'needs_review');
  assert.equal(d.patch, null);
  assert.equal(d.applied, false);
  const fine = R.decideItem({ ...ITEM, review_status: 'legacy' }, { mcq: ok('mcq'), etalon: ok('etalon') }, { locked: true });
  assert.equal(fine.status, 'legacy');
});

test('decide: failed generator self-check + low-confidence ok on the etalon -> needs_review', () => {
  const eta = { ...ok('etalon'), confidence: 'low' };
  assert.equal(R.decideItem({ ...ITEM, gen_flags: ['etalon_check_failed'] }, { etalon: eta }).status, 'needs_review');
  assert.equal(R.decideItem(ITEM, { etalon: eta }).status, 'ok');
});

test('guards and slotting are deterministic', () => {
  assert.equal(R.mcqGuards('а', ['б', 'в', 'г']).ok, true);
  assert.deepEqual(R.mcqGuards('а', ['только б', 'исключительно в', 'г']).codes, ['hint_words']);
  assert.equal(R.mcqGuards('только а', ['только б', 'исключительно в', 'г']).ok, true);
  assert.deepEqual(R.mcqGuards('а', ['б', 'в', 'Ничего из перечисленного']).codes, ['vague_option']);
  const a = R.slotMcq('x-1', 'К', ['1', '2', '3'], ['a', 'b', 'c']);
  const b = R.slotMcq('x-1', 'К', ['1', '2', '3'], ['a', 'b', 'c']);
  assert.deepEqual(a, b);
  assert.equal(a['choice_' + a.answer_key.toLowerCase()], 'К');
  assert.equal(Object.keys(a.why_wrong).length, 3);
  assert.ok(!(a.answer_key in a.why_wrong));
});

test('cost projection uses chars/2 and the peak prices from the generator', () => {
  const r = R.buildReviewRequest('mcq', ITEM, FRAGS);
  const c = R.estimateReviewCostUsd(r.request_body);
  assert.ok(c > 0.0003 && c < 0.003, String(c));
  assert.ok(R.estimateReviewCostUsd(r.request_body, { prices: { miss: 0, hit: 0, out: 0 } }) === 0);
});

test('fragmentList keeps up to 6 fragments (what the generator saw) and drops empty ones', () => {
  const { fragmentList } = require('./exam_review');
  const many = Array.from({ length: 9 }, (_x, i) => 'фрагмент ' + i);
  assert.equal(fragmentList(many).length, 6);
  assert.deepEqual(fragmentList([{ text: 'один' }, '', null, 'два']), ['один', 'два']);
});
