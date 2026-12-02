'use strict';

/** exam_review_v1: synthetic items only (no course text, ids or secrets). */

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
const FRAGS = ['Фоо — условное понятие.', 'Бар — другое понятие.', 'Баз — третье понятие.'];

const goodFix = {
  correct: 'Фоо — условное понятие',
  wrong: ['Бар — другое понятие', 'Баз — третье понятие', 'Квукс — четвёртое понятие'],
  why_wrong: ['а', 'б', 'в'],
  explanation_simple: 'Пример.',
};

test('prompt is generic: no digits-in-ids, version tag, JSON-only answer', () => {
  assert.equal(R.PROMPT_VERSION, 'exam_review_v1');
  assert.match(R.SYSTEM_MCQ, /own_choice/);
  assert.match(R.SYSTEM_MCQ, /НЕ сказано/);
  assert.match(R.SYSTEM_MCQ, /положительном или отрицательном/);
  assert.match(R.SYSTEM_ETALON, /covers_every_part/);
  assert.match(R.SYSTEM_ETALON, /defines_named_terms/);
  assert.match(R.SYSTEM_MCQ, /только JSON/);
  for (const code of R.ALL_CODES) assert.match(code, /^[a-z_]+$/);
});

test('mcq request is blind: options without the key; temperature 0, thinking off, json', () => {
  const r = R.buildReviewRequest('mcq', ITEM, FRAGS);
  assert.equal(r.request_body.temperature, 0);
  assert.deepEqual(r.request_body.thinking, { type: 'disabled' });
  assert.deepEqual(r.request_body.response_format, { type: 'json_object' });
  assert.equal(r.request_body.model, 'deepseek-flash');
  assert.match(r.user, /ВАРИАНТЫ\nA\. Фоо — условное понятие\nB\. /);
  assert.doesNotMatch(r.user, /ЭТАЛОН/);
  assert.doesNotMatch(r.user, /верный|answer_key|ключ/i);
  assert.match(r.user, /\[1\] Фоо — условное понятие\./);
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

test('thinking can be switched on for an experiment only explicitly', () => {
  assert.deepEqual(R.buildReviewRequest('mcq', ITEM, FRAGS, { thinking: true }).request_body.thinking, { type: 'enabled' });
});

test('mcq parse: reviewer agrees with the key and nothing else is wrong -> ok', () => {
  const p = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'A', also_defensible: [], absurd: [], polarity_ok: true, pairs_supported: true, issues: [], verdict: 'ok' }), ITEM);
  assert.equal(p.verdict, 'ok');
  assert.deepEqual(p.issues, []);
});

test('mcq parse: own choice differs from the key -> key_mismatch even if the model says ok', () => {
  const p = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C', verdict: 'ok', issues: [] }), ITEM);
  assert.equal(p.verdict, 'reject');
  assert.ok(p.issues.some((i) => i.code === 'key_mismatch' && i.severity === 'block'));
  const fixed = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C', verdict: 'fix', fix: goodFix }), ITEM);
  assert.equal(fixed.verdict, 'fix');
  assert.ok(fixed.fix.answer_key);
  assert.equal(fixed.fix['choice_' + fixed.fix.answer_key.toLowerCase()], goodFix.correct);
});

test('mcq parse: null choice, second defensible option, polarity, pair, hints, absurd', () => {
  const nul = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: null }), ITEM);
  assert.ok(nul.issues.some((i) => i.code === 'no_correct'));
  const multi = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'A', also_defensible: ['B', 'A'] }), ITEM);
  assert.ok(multi.issues.some((i) => i.code === 'multiple_correct'));
  const pol = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'A', polarity_ok: false }), ITEM);
  assert.ok(pol.issues.some((i) => i.code === 'polarity'));
  const pair = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'A', pairs_supported: false }), ITEM);
  assert.ok(pair.issues.some((i) => i.code === 'unsupported_pair'));
  const soft = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'A', hint_words: ['B', 'C'], absurd: ['B', 'D'] }), ITEM);
  assert.equal(soft.verdict, 'ok');
  assert.deepEqual(soft.issues.map((i) => [i.code, i.severity]).sort(), [['distractor_absurd', 'soft'], ['hint_words', 'soft']]);
});

test('mcq parse: unknown codes are dropped, bad JSON and fences are handled', () => {
  const p = R.parseReviewResponse('mcq', '```json\n' + JSON.stringify({ own_choice: 'A', issues: [{ code: 'made_up', severity: 'block' }, { code: 'mcq_other', severity: 'soft', detail: 'x' }] }) + '\n```', ITEM);
  assert.deepEqual(p.issues.map((i) => i.code), ['mcq_other']);
  assert.equal(R.parseReviewResponse('mcq', 'not json', ITEM).ok, false);
});

test('mcq fix must pass the deterministic guards (hint words, vague options, duplicates)', () => {
  const bad = (fix) => R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C', verdict: 'fix', fix }), ITEM);
  assert.equal(bad({ ...goodFix, wrong: ['Бар — только так', 'Баз — исключительно так', 'Квукс'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Баз', 'Все перечисленное верно'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Бар', 'Квукс'] }).verdict, 'reject');
  assert.equal(bad({ ...goodFix, wrong: ['Бар', 'Баз'] }).verdict, 'reject');
});

test('etalon parse: each false flag becomes an issue; a usable fix gives verdict fix', () => {
  const j = (o) => JSON.stringify({ covers_every_part: true, defines_named_terms: true, on_topic: true, grounded: true, contradiction: false, issues: [], ...o });
  assert.equal(R.parseReviewResponse('etalon', j({}), ITEM).verdict, 'ok');
  const cases = [['covers_every_part', 'part_uncovered'], ['defines_named_terms', 'term_undefined'], ['grounded', 'ungrounded']];
  for (const [k, code] of cases) {
    const p = R.parseReviewResponse('etalon', j({ [k]: false }), ITEM);
    assert.equal(p.verdict, 'reject', k);
    assert.ok(p.issues.some((i) => i.code === code && i.severity === 'block'), k);
  }
  const off = R.parseReviewResponse('etalon', j({ on_topic: false }), ITEM);
  assert.equal(off.verdict, 'ok'); // soft only
  const contra = R.parseReviewResponse('etalon', j({ contradiction: true }), ITEM);
  assert.equal(contra.verdict, 'reject');
  const fixed = R.parseReviewResponse('etalon', j({ defines_named_terms: false, verdict: 'fix', fix: { etalon: 'Фоо — это условное понятие. Затем виды.', bullets: ['а', 'б'] } }), ITEM);
  assert.equal(fixed.verdict, 'fix');
  const emptyFix = R.parseReviewResponse('etalon', j({ defines_named_terms: false, fix: { etalon: 'коротко', bullets: [] } }), ITEM);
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
  const mcq = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C' }), ITEM);
  const d = R.decideItem(ITEM, { mcq, etalon: ok('etalon') });
  assert.equal(d.status, 'own_words');
  assert.equal(d.applied, true);
  assert.deepEqual(d.patch, { choice_a: null, choice_b: null, choice_c: null, choice_d: null, answer_key: null, why_wrong: null });
  assert.ok(!('etalon' in d.patch));
});

test('decide: etalon rejected -> needs_review (hidden), nothing is written', () => {
  const eta = R.parseReviewResponse('etalon', JSON.stringify({ covers_every_part: false }), ITEM);
  const d = R.decideItem(ITEM, { mcq: ok('mcq'), etalon: eta });
  assert.equal(d.status, 'needs_review');
  assert.equal(d.patch, null);
  assert.ok(!R.VISIBLE_STATUSES.includes(d.status));
});

test('decide: usable fixes are applied once and give status fixed', () => {
  const mcq = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C', fix: goodFix }), ITEM);
  const eta = R.parseReviewResponse('etalon', JSON.stringify({ defines_named_terms: false, fix: { etalon: 'Фоо — это условное понятие. Далее виды.', bullets: ['а'] } }), ITEM);
  const d = R.decideItem(ITEM, { mcq, etalon: eta });
  assert.equal(d.status, 'fixed');
  assert.match(d.patch.etalon, /^Фоо — это/);
  assert.equal(d.patch['choice_' + d.patch.answer_key.toLowerCase()], goodFix.correct);
  assert.equal(d.patch.answer_key, R.LETTERS[R.slotPosition(ITEM.item_id)]);
});

test('decide: etalon fixed but A-D unusable -> fixed etalon + A-D dropped', () => {
  const mcq = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: null }), ITEM);
  const eta = R.parseReviewResponse('etalon', JSON.stringify({ grounded: false, fix: { etalon: 'Исправленный эталон по фрагментам.', bullets: ['а'] } }), ITEM);
  const d = R.decideItem(ITEM, { mcq, etalon: eta });
  assert.equal(d.status, 'fixed');
  assert.equal(d.patch.choice_a, null);
  assert.equal(d.patch.answer_key, null);
  assert.match(d.patch.etalon, /Исправленный/);
});

test('decide: manual_lock never changes content; a failed verdict only hides the item', () => {
  const mcq = R.parseReviewResponse('mcq', JSON.stringify({ own_choice: 'C', fix: goodFix }), ITEM);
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
