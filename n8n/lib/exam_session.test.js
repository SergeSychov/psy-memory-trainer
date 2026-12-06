'use strict';

// Synthetic data only: fake questions about fake terms (Фоо, Бар, Баз). No real course content.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS } = require('./source_links');
const { validateOutgoing, utf8Bytes } = require('./channel_core');
const fsrs = require('../../fsrs/fsrs');
const X = require('./exam_session');

const {
  BTN,
  MODES,
  MAX_CHECKS,
  ratingFromChoice,
  ratingFromSelf,
  computeCardPatch,
  parseSessionButton,
  startSession,
  shuffleList,
  orderItemsForSession,
  applyItemOrder,
  applyChoice,
  submitOwnWords,
  applySelfRating,
  requestCheckAnswer,
  requestDetail,
  applyCheckResult,
  goNext,
  setMode,
  stopSession,
  step,
  onEffectResult,
} = X;

const NOW = Date.parse('2026-12-01T10:00:00Z');
const TO = { channel: 'telegram', external_chat_id: '111' };

function item(n, extra) {
  return {
    item_id: `it-${n}`,
    card_id: `card-${n}`,
    ordinal: n,
    question: `Что такое Фоо номер ${n}?`,
    etalon: `Фоо ${n} — это условное понятие для тестов.`,
    bullets: [`Признак один (${n})`, `Признак два (${n})`],
    choices: { A: 'Неверный вариант раз', B: 'Верный вариант', C: 'Неверный вариант два', D: 'Неверный вариант три' },
    correct_choice: 'B',
    explanation: 'Фоо — это просто выдуманный термин.',
    explanations: { A: 'Это про Бар, а не про Фоо.', C: 'Это про Баз.' },
    ...extra,
  };
}
const ITEMS = [item(1), item(2), item(3)];

let seq = 0;
function ev(kind, extra) {
  seq += 1;
  return { channel: 'telegram', external_user_id: '111', external_chat_id: '111', event_id: `s${seq}`, kind, ...extra };
}
const cmd = (c) => ev('command', { command: c });
const text = (t) => ev('text', { text: t });
const btn = (id) => ev('button', { button_id: id });

const c0 = { now: NOW };
const allText = (r) => r.outgoing.map((m) => m.text).join('\n');
const allButtons = (r) => r.outgoing.flatMap((m) => (m.buttons || []).flat());

function assertExamIds(r) {
  for (const b of allButtons(r)) {
    assert.ok(b.id.startsWith('exam:'), b.id);
    assert.ok(!b.id.startsWith('new:'));
    assert.ok(utf8Bytes(b.id) <= LIMITS.button_id_max_bytes, b.id);
    assert.ok(parseSessionButton(b.id), `unparsable: ${b.id}`);
  }
  for (const m of r.outgoing) assert.doesNotThrow(() => validateOutgoing(m));
}

function start(mode, items = ITEMS) {
  const r = startSession({ to: TO, items, mode, exam_set_id: 'set-1', title: 'Набор тест', now: NOW, shuffle: false });
  assert.ok(r.state);
  return r;
}

// ------------------------------------------------------------ ratings

test('ratingFromChoice: Good / Again; ratingFromSelf: 1..4 only', () => {
  assert.equal(ratingFromChoice(true), 3);
  assert.equal(ratingFromChoice(false), 1);
  assert.throws(() => ratingFromChoice('yes'), TypeError);
  for (const n of [1, 2, 3, 4]) assert.equal(ratingFromSelf(n), n);
  assert.equal(ratingFromSelf('3'), 3);
  for (const bad of [0, 5, 2.5, '7', 'x', null, undefined, NaN, true]) assert.equal(ratingFromSelf(bad), null);
  assert.equal(X.RATING.Good, fsrs.Rating.Good);
  assert.equal(X.RATING.Again, fsrs.Rating.Again);
});

// ------------------------------------------------------------ start

test('startSession (choose): intro + question with A-D buttons, exam: ids, <=48 bytes', () => {
  const r = start(MODES.CHOOSE);
  assert.equal(r.state.mode, 'choose');
  assert.equal(r.state.phase, 'question');
  assert.equal(r.state.index, 0);
  assert.equal(r.state.flow, 'exam_train');
  assert.equal(r.outgoing.length, 2);
  assert.match(r.outgoing[0].text, /Набор тест/);
  const q = r.outgoing[1];
  assert.match(q.text, /Вопрос 1 из 3/);
  assert.match(q.text, /Что такое Фоо номер 1\?/);
  for (const L of ['A', 'B', 'C', 'D']) assert.match(q.text, new RegExp(`${L}\\. `));
  const ids = allButtons({ outgoing: [q] }).map((b) => b.id);
  assert.deepEqual(ids, ['exam:ans:A:0', 'exam:ans:B:0', 'exam:ans:C:0', 'exam:ans:D:0', 'exam:mode:own']);
  assert.ok(q.buttons.every((row) => row.length <= LIMITS.max_buttons_per_row));
  assert.ok(q.buttons.length <= LIMITS.max_button_rows);
  assertExamIds(r);
  assert.deepEqual(r.effects, []);
  assert.equal(r.reviewRow, null);
});

test('startSession without usable items / without `to`', () => {
  const r = startSession({ to: TO, items: [{ item_id: 'x' }, null, { question: '   ', id: 'y' }] });
  assert.equal(r.state, null);
  assert.match(r.outgoing[0].text, /нет вопросов/);
  assert.throws(() => startSession({ items: ITEMS }), TypeError);
});

test('startSession (own_words): prompt with free-text hint, expect text, no inline keyboard', () => {
  const r = start(MODES.OWN);
  const q = r.outgoing[1];
  assert.equal(q.expect, 'text');
  assert.match(q.text, /своими словами/);
  assert.match(q.text, /не помню/);
  assert.deepEqual(allButtons({ outgoing: [q] }).map((b) => b.id), []);
  assert.ok(!(q.buttons && q.buttons.some((row) => row && row.length)));
  assert.ok(!allButtons(r).some((b) => b.label === 'Выбрать ответ' || b.id === 'exam:mode:choose'));
  assertExamIds(r);
});

test('items without a valid A-D block are shown as own_words even in choose mode', () => {
  const r = start(MODES.CHOOSE, [item(1, { choices: { A: 'x', B: 'y' } }), item(2, { correct_choice: 'Z' })]);
  assert.match(r.outgoing[1].text, /вариантов нет/);
  assert.deepEqual(allButtons({ outgoing: [r.outgoing[1]] }).map((b) => b.id), []);
  const bad = applyChoice(r.state, 'A', c0);
  assert.match(bad.outgoing[0].text, /своими словами/);
  assert.equal(bad.reviewRow, null);
});

// ------------------------------------------------------------ choose mode

test('choose: correct answer -> «Верно», Good, review row, explanation, next button', () => {
  const s = start(MODES.CHOOSE).state;
  const r = applyChoice(s, 'B', { now: NOW + 4000 });
  assert.match(r.outgoing[0].text, /✅ Верно/);
  assert.match(r.outgoing[0].text, /Правильный ответ: B\. Верный вариант/);
  assert.match(r.outgoing[0].text, /Пояснение: Фоо — это просто выдуманный термин/);
  assert.doesNotMatch(r.outgoing[0].text, /Почему не/);
  assert.equal(r.state.phase, 'answered');
  assert.equal(r.state.stats.choose_correct, 1);
  assert.deepEqual(allButtons(r).map((b) => b.id), ['exam:next:0', 'exam:more:0', 'exam:flag:0']);
  assertExamIds(r);
  assert.deepEqual(r.reviewRow, {
    item_id: 'it-1',
    card_id: 'card-1',
    rating: 3,
    correct: true,
    chosen_choice: 'B',
    channel: 'telegram',
    mode: 'choose',
    response_ms: 4000,
    reviewed_at: new Date(NOW + 4000).toISOString(),
  });
  assert.equal(r.cardPatch, null); // no fsrs passed
});

test('choose: wrong answer -> «Неверно», right one, your pick, why it is wrong, Again', () => {
  const s = start(MODES.CHOOSE).state;
  const r = applyChoice(s, 'a', c0); // lower case is accepted
  const t = r.outgoing[0].text;
  assert.match(t, /❌ Неверно/);
  assert.match(t, /Правильный ответ: B\. Верный вариант/);
  assert.match(t, /Ваш вариант: A\. Неверный вариант раз/);
  assert.match(t, /Почему не A: Это про Бар, а не про Фоо\./);
  assert.match(t, /Пояснение: Фоо — это просто выдуманный термин/);
  assert.equal(r.reviewRow.rating, 1);
  assert.equal(r.reviewRow.correct, false);
  assert.equal(r.reviewRow.chosen_choice, 'A');
  assert.equal(r.state.stats.choose_correct, 0);
  assert.equal(r.state.stats.choose_total, 1);
});

test('choose: wrong pick without a per-choice explanation just skips that line', () => {
  const s = start(MODES.CHOOSE, [item(1, { explanations: {} }), item(2)]).state;
  const r = applyChoice(s, 'D', c0);
  assert.match(r.outgoing[0].text, /❌ Неверно/);
  assert.doesNotMatch(r.outgoing[0].text, /Почему не/);
  assert.match(r.outgoing[0].text, /Пояснение:/);
});

test('choose: double tap is a no-op; a button from an old message is stale', () => {
  const s = start(MODES.CHOOSE).state;
  const first = applyChoice(s, 'B', c0);
  const dbl = applyChoice(first.state, 'B', c0);
  assert.deepEqual(dbl.outgoing, []);
  assert.equal(dbl.reviewRow, null);
  assert.equal(dbl.state, first.state);

  const moved = goNext(first.state, c0);
  assert.equal(moved.state.index, 1);
  const stale = applyChoice(moved.state, 'B', { ...c0, index: 0 });
  assert.match(stale.outgoing[0].text, /устарела/);
  assert.equal(stale.reviewRow, null);
  assert.equal(stale.state, moved.state);
});

test('choose: a letter outside A-D is rejected', () => {
  const s = start(MODES.CHOOSE).state;
  const r = applyChoice(s, 'E', c0);
  assert.equal(r.reviewRow, null);
  assert.equal(r.state.phase, 'question');
});

test('choose: goNext -> next question; last «Завершить» -> summary, session deleted', () => {
  let r = start(MODES.CHOOSE);
  let s = r.state;
  const picks = ['B', 'A', 'B'];
  for (let i = 0; i < 3; i += 1) {
    r = applyChoice(s, picks[i], c0);
    s = r.state;
    if (i < 2) {
      assert.match(allButtons(r)[0].label, /Дальше/);
      r = goNext(s, c0);
      s = r.state;
      assert.equal(s.index, i + 1);
      assert.equal(s.phase, 'question');
      assert.match(r.outgoing[0].text, new RegExp(`Вопрос ${i + 2} из 3`));
    } else {
      assert.match(allButtons(r)[0].label, /Завершить/);
    }
  }
  r = goNext(s, c0);
  assert.equal(r.state, null);
  assert.match(r.outgoing[0].text, /Тренировка завершена/);
  assert.match(r.outgoing[0].text, /Варианты A–D: верно 2 из 3/);
  assert.match(r.outgoing[0].text, /Стоит повторить вопросы: 2\./);
  assert.equal(r.effects[0].type, 'finish_exam_session');
  assert.equal(r.effects[0].reason, 'completed');
  assert.equal(r.effects[0].stats.choose_correct, 2);
});

test('goNext before answering is refused', () => {
  const s = start(MODES.CHOOSE).state;
  const r = goNext(s, c0);
  assert.equal(r.state.index, 0);
  assert.match(r.outgoing[0].text, /кнопками A–D/);
  assert.match(r.outgoing[0].text, /напишите ответ своими словами/);
});

test('submitOwnWords on a choose-mode MCQ opens the etalon; next question stays A–D', () => {
  const s = start(MODES.CHOOSE).state;
  const empty = submitOwnWords(s, '  \u0007 ', c0);
  assert.match(empty.outgoing[0].text, /Напишите ответ сообщением/);
  assert.equal(empty.state.phase, 'question');
  assert.equal(empty.reviewRow, null);

  const r = submitOwnWords(s, 'Мой свободный ответ', c0);
  assert.equal(r.state.phase, 'etalon');
  assert.equal(r.state.mode, 'choose');
  assert.equal(r.state.own_answer, 'Мой свободный ответ');
  assert.match(r.outgoing[0].text, /Эталон:/);
  assert.match(r.outgoing[0].text, /Ключевое:/);
  assert.doesNotMatch(r.outgoing[0].text, /Верно|Неверно/);
  assert.deepEqual(allButtons(r).map((b) => b.id), [
    'exam:rate:1:0',
    'exam:rate:2:0',
    'exam:rate:3:0',
    'exam:rate:4:0',
    'exam:check:0',
    'exam:more:0',
    'exam:flag:0',
  ]);
  assertExamIds(r);

  const rated = applySelfRating(r.state, 3, c0);
  assert.equal(rated.reviewRow.mode, 'own_words');
  assert.equal(rated.reviewRow.rating, 3);
  assert.equal(rated.reviewRow.chosen_choice, null);
  assert.equal(rated.state.mode, 'choose');
  assert.equal(rated.state.index, 1);
  assert.equal(rated.state.stats.own_total, 1);
  assert.equal(rated.state.stats.choose_total, 0);
  assert.match(rated.outgoing[0].text, /Записано/);
  assert.match(rated.outgoing[1].text, /Вопрос 2 из 3/);
  assert.match(rated.outgoing[1].text, /A\. /);
  assert.ok(allButtons(rated).some((b) => b.id === 'exam:ans:A:1'));
});

// ------------------------------------------------------------ own words

test('own_words: text -> etalon + bullets + rating buttons + «Проверь мой ответ»', () => {
  const s = start(MODES.OWN).state;
  const r = submitOwnWords(s, 'Это что-то про Фоо', c0);
  const t = r.outgoing[0].text;
  assert.match(t, /Эталон:/);
  assert.match(t, /Фоо 1 — это условное понятие для тестов\./);
  assert.match(t, /Ключевое:/);
  assert.match(t, /• Признак один \(1\)/);
  assert.match(t, /• Признак два \(1\)/);
  assert.match(t, /1 — не вспомнилось/);
  assert.equal(r.state.phase, 'etalon');
  assert.equal(r.state.own_answer, 'Это что-то про Фоо');
  assert.deepEqual(allButtons(r).map((b) => b.id), [
    'exam:rate:1:0',
    'exam:rate:2:0',
    'exam:rate:3:0',
    'exam:rate:4:0',
    'exam:check:0',
    'exam:more:0',
    'exam:flag:0',
  ]);
  assert.ok(r.outgoing[0].buttons.every((row) => row.length <= LIMITS.max_buttons_per_row));
  assert.equal(r.reviewRow, null); // not rated yet
  assertExamIds(r);
});

test('own_words: empty answer is refused; second text while rating is a reminder', () => {
  const s = start(MODES.OWN).state;
  const empty = submitOwnWords(s, '  \u0007 ', c0);
  assert.equal(empty.state.phase, 'question');
  assert.match(empty.outgoing[0].text, /Напишите ответ/);
  const shown = submitOwnWords(s, 'ответ', c0).state;
  const again = submitOwnWords(shown, 'ещё ответ', c0);
  assert.deepEqual(again.outgoing, []);
  assert.equal(again.state, shown);
});

test('own_words: rating 1..4 -> review row, Again only for 1, next question follows', () => {
  for (const n of [1, 2, 3, 4]) {
    const shown = submitOwnWords(start(MODES.OWN).state, 'мой ответ', c0).state;
    const r = applySelfRating(shown, n, { now: NOW + 1500 });
    assert.equal(r.reviewRow.rating, n);
    assert.equal(r.reviewRow.correct, n !== 1);
    assert.equal(r.reviewRow.chosen_choice, null);
    assert.equal(r.reviewRow.mode, 'own_words');
    assert.equal(r.reviewRow.channel, 'telegram');
    assert.equal(r.reviewRow.item_id, 'it-1');
    assert.equal(r.reviewRow.response_ms, 1500);
    assert.match(r.outgoing[0].text, new RegExp(`Записано: ${n}`));
    assert.match(r.outgoing[1].text, /Вопрос 2 из 3/);
    assert.equal(r.state.index, 1);
    assert.equal(r.state.phase, 'question');
    assert.equal(r.state.own_answer, null);
    assert.equal(r.state.stats.own_total, 1);
    assert.equal(r.state.stats.own_again, n === 1 ? 1 : 0);
    assertExamIds(r);
  }
});

test('own_words: invalid rating / rating before the etalon / old button', () => {
  const s = start(MODES.OWN).state;
  assert.equal(applySelfRating(s, 3, c0).reviewRow, null); // etalon not shown yet
  const shown = submitOwnWords(s, 'ответ', c0).state;
  for (const bad of [0, 5, 'x']) {
    const r = applySelfRating(shown, bad, c0);
    assert.equal(r.reviewRow, null);
    assert.equal(r.state, shown);
  }
  const stale = applySelfRating(shown, 3, { ...c0, index: 4 });
  assert.match(stale.outgoing[0].text, /устарела/);
  assert.equal(stale.reviewRow, null);
  // already rated -> the same tap again is ignored
  const rated = applySelfRating(shown, 3, c0).state;
  const dbl = applySelfRating(rated, 3, { ...c0, index: 0 });
  assert.match(dbl.outgoing[0].text, /устарела/);
  assert.equal(dbl.reviewRow, null);
});

test('own_words: the last rating ends the session with a summary', () => {
  let s = start(MODES.OWN, [item(1), item(2)]).state;
  let r;
  r = applySelfRating(submitOwnWords(s, 'a b', c0).state, 1, c0);
  s = r.state;
  r = applySelfRating(submitOwnWords(s, 'c d', c0).state, 4, c0);
  assert.equal(r.state, null);
  assert.equal(r.reviewRow.rating, 4);
  const t = allText(r);
  assert.match(t, /Записано: 4/);
  assert.match(t, /Тренировка завершена/);
  assert.match(t, /Своими словами: 2, из них не вспомнилось: 1/);
  assert.match(t, /Стоит повторить вопросы: 1\./);
  assert.equal(r.effects[0].type, 'finish_exam_session');
});

// ------------------------------------------------------------ check answer

test('requestCheckAnswer: emits check_answer once per answer, never rates', () => {
  const shown = submitOwnWords(start(MODES.OWN).state, 'Мой ответ про Фоо', c0).state;
  const r = requestCheckAnswer(shown, c0);
  assert.equal(r.effects.length, 1);
  assert.deepEqual(r.effects[0], {
    type: 'check_answer',
    exam_set_id: 'set-1',
    item_id: 'it-1',
    question: 'Что такое Фоо номер 1?',
    etalon: 'Фоо 1 — это условное понятие для тестов.',
    bullets: ['Признак один (1)', 'Признак два (1)'],
    own_answer: 'Мой ответ про Фоо',
  });
  assert.equal(r.state.checks_used, 1);
  assert.equal(r.reviewRow, null);
  assert.equal(r.state.phase, 'etalon');
  const again = requestCheckAnswer(r.state, c0);
  assert.deepEqual(again.effects, []);
  assert.match(again.outgoing[0].text, /уже проверен/);
});

test('requestCheckAnswer: not before the etalon; stale index; per-session limit', () => {
  const s = start(MODES.OWN).state;
  assert.deepEqual(requestCheckAnswer(s, c0).effects, []);
  const shown = submitOwnWords(s, 'ответ', c0).state;
  assert.match(requestCheckAnswer(shown, { ...c0, index: 3 }).outgoing[0].text, /устарела/);
  const limited = { ...shown, checks_used: MAX_CHECKS };
  const r = requestCheckAnswer(limited, c0);
  assert.deepEqual(r.effects, []);
  assert.match(r.outgoing[0].text, /Проверок в одной тренировке/);
  // the check button disappears at the limit
  const rendered = submitOwnWords({ ...s, checks_used: MAX_CHECKS }, 'ответ', c0);
  assert.ok(!allButtons(rendered).some((b) => b.id.startsWith('exam:check')));
});

test('applyCheckResult: verdict text, missing points, rating buttons again; HTML stripped', () => {
  const shown = submitOwnWords(start(MODES.OWN).state, 'ответ', c0).state;
  const checking = requestCheckAnswer(shown, c0).state;
  const r = applyCheckResult(
    checking,
    { type: 'check_answer', ok: true, item_id: 'it-1', verdict: 'partial', comment: 'Почти <b>верно</b>, но без деталей.', missing: ['Признак два', '  '] },
    c0,
  );
  const t = r.outgoing[0].text;
  assert.match(t, /частично совпадает/);
  assert.match(t, /Почти bверно\/b, но без деталей\./);
  assert.doesNotMatch(t, /[<>]/);
  assert.match(t, /Чего не хватает:\n• Признак два/);
  assert.deepEqual(allButtons(r).map((b) => b.id), ['exam:rate:1:0', 'exam:rate:2:0', 'exam:rate:3:0', 'exam:rate:4:0', 'exam:more:0', 'exam:flag:0']);
  assert.equal(r.reviewRow, null);
  assertExamIds(r);

  const fail = applyCheckResult(checking, { type: 'check_answer', ok: false }, c0);
  assert.match(fail.outgoing[0].text, /Не удалось проверить/);
  assert.ok(allButtons(fail).some((b) => b.id === 'exam:rate:3:0'));

  // result for another item / wrong phase is dropped
  assert.deepEqual(applyCheckResult(checking, { type: 'check_answer', ok: true, item_id: 'other', verdict: 'full' }, c0).outgoing, []);
  assert.deepEqual(applyCheckResult(start(MODES.OWN).state, { type: 'check_answer', ok: true, verdict: 'full' }, c0).outgoing, []);
  // onEffectResult routes it
  assert.match(onEffectResult(checking, { type: 'check_answer', ok: true, verdict: 'full' }, c0).outgoing[0].text, /полный/);
  assert.deepEqual(onEffectResult(checking, { type: 'something_else' }, c0).outgoing, []);
});

// ------------------------------------------------------------ modes / stop

test('setMode: unanswered question is re-shown in the new mode; mid-feedback it waits for the next question', () => {
  const s = start(MODES.CHOOSE).state;
  const own = setMode(s, MODES.OWN, c0);
  assert.equal(own.state.mode, 'own_words');
  assert.match(own.outgoing[0].text, /своими словами/);
  assert.deepEqual(allButtons(own).map((b) => b.id), []);
  assert.ok(!allButtons(own).some((b) => b.label === 'Выбрать ответ'));
  const back = setMode(own.state, MODES.CHOOSE, c0);
  assert.match(back.outgoing[0].text, /A\. /);
  assert.deepEqual(setMode(s, MODES.CHOOSE, c0).outgoing, []); // same mode

  const answered = applyChoice(s, 'B', c0).state;
  const mid = setMode(answered, MODES.OWN, c0);
  assert.equal(mid.state.mode, 'own_words');
  assert.equal(mid.state.phase, 'answered');
  assert.match(mid.outgoing[0].text, /со следующего вопроса|Начиная со следующего/);
  const next = goNext(mid.state, c0);
  assert.match(next.outgoing[0].text, /Ответьте своими словами/);
  assert.deepEqual(allButtons(next).map((b) => b.id), []);
});

test('stopSession: summary, state deleted, finish effect; nothing answered is said plainly', () => {
  const s = start(MODES.CHOOSE).state;
  const none = stopSession(s, c0);
  assert.equal(none.state, null);
  assert.match(none.outgoing[0].text, /ответов пока не было/);
  assert.equal(none.effects[0].reason, 'stopped');

  const after = applyChoice(s, 'B', c0).state;
  const r = stopSession(after, c0);
  assert.match(r.outgoing[0].text, /Отвечено вопросов: 1 из 3/);
  assert.match(r.outgoing[0].text, /Варианты A–D: верно 1 из 1/);
  assert.equal(r.effects[0].stats.answered, 1);
  assert.equal(r.effects[0].stats.total, 3);
  assert.equal(stopSession(null, c0).state, null);
});

// ------------------------------------------------------------ FSRS

test('cardPatch with the real fsrs library: choose and own_words', () => {
  const s = start(MODES.CHOOSE).state;
  const good = applyChoice(s, 'B', { now: NOW, fsrs });
  assert.equal(good.cardPatch.card_id, 'card-1');
  assert.equal(good.cardPatch.reps, 1);
  assert.ok(Date.parse(good.cardPatch.due) > NOW);
  const direct = fsrs.review(fsrs.createCard(new Date(NOW).toISOString()), 3, new Date(NOW).toISOString()).card;
  assert.equal(good.cardPatch.stability, direct.stability);
  assert.equal(good.cardPatch.state, direct.state);
  assert.notEqual(good.cardPatch.state, fsrs.State.New);

  const bad = applyChoice(s, 'A', { now: NOW, fsrs });
  assert.equal(bad.cardPatch.lapses, 0);
  assert.ok(bad.cardPatch.stability < good.cardPatch.stability);

  const shown = submitOwnWords(start(MODES.OWN).state, 'ответ', c0).state;
  const easy = applySelfRating(shown, 4, { now: NOW, fsrs });
  assert.ok(easy.cardPatch.stability > good.cardPatch.stability);
  assert.equal(easy.reviewRow.rating, 4);
});

test('cardPatch uses the item card when present; null without fsrs / card', () => {
  const card = fsrs.review(fsrs.createCard(NOW - 86400000), 3, new Date(NOW - 86400000).toISOString()).card;
  const s = start(MODES.CHOOSE, [item(1, { card }), item(2)]).state;
  const r = applyChoice(s, 'B', { now: NOW, fsrs });
  assert.equal(r.cardPatch.reps, card.reps + 1);
  assert.equal(computeCardPatch(null, s.items[0], 3, new Date(NOW).toISOString()), null);
  assert.equal(computeCardPatch({}, s.items[0], 3, new Date(NOW).toISOString()), null);
  assert.equal(applyChoice(s, 'B', c0).cardPatch, null);
});

// ------------------------------------------------------------ buttons

test('parseSessionButton: all session buttons, with and without the index; intake buttons are not ours', () => {
  assert.deepEqual(parseSessionButton('exam:ans:C:7'), { action: 'ans', choice: 'C', index: 7 });
  assert.deepEqual(parseSessionButton('exam:ans:D'), { action: 'ans', choice: 'D', index: null });
  assert.deepEqual(parseSessionButton('exam:rate:2:12'), { action: 'rate', rating: 2, index: 12 });
  assert.deepEqual(parseSessionButton('exam:rate:4'), { action: 'rate', rating: 4, index: null });
  assert.deepEqual(parseSessionButton('exam:check:3'), { action: 'check', index: 3 });
  assert.deepEqual(parseSessionButton('exam:check'), { action: 'check', index: null });
  assert.deepEqual(parseSessionButton('exam:next:1'), { action: 'next', index: 1 });
  assert.deepEqual(parseSessionButton('exam:next'), { action: 'next', index: null });
  assert.deepEqual(parseSessionButton('exam:more:2'), { action: 'more', index: 2 });
  assert.deepEqual(parseSessionButton('exam:more'), { action: 'more', index: null });
  assert.deepEqual(parseSessionButton('exam:mode:choose'), { action: 'mode', mode: 'choose' });
  assert.deepEqual(parseSessionButton('exam:mode:own'), { action: 'mode', mode: 'own_words' });
  assert.deepEqual(parseSessionButton('exam:stop'), { action: 'stop' });
  for (const bad of ['exam:ans:E', 'exam:rate:5', 'exam:rate:0', 'exam:go', 'exam:course:1', 'ans:abc:A', 'new:ok', 'exam:next:x', '', null, 7]) {
    assert.equal(parseSessionButton(bad), null, String(bad));
  }
});

test('all button builders: exam: prefix only and <= 48 bytes, even for big indexes', () => {
  const ids = [BTN.MODE_CHOOSE, BTN.MODE_OWN, BTN.STOP, BTN.check(), BTN.next(), BTN.more(), BTN.flag()];
  for (const L of ['A', 'B', 'C', 'D']) ids.push(BTN.ans(L), BTN.ans(L, 9999));
  for (const n of [1, 2, 3, 4]) ids.push(BTN.rate(n), BTN.rate(n, 9999));
  ids.push(BTN.check(9999), BTN.next(9999), BTN.more(9999), BTN.flag(9999));
  for (const id of ids) {
    assert.ok(id.startsWith('exam:'), id);
    assert.ok(utf8Bytes(id) <= 48, id);
    assert.ok(parseSessionButton(id), id);
  }
});

test('every message of a full own_words + choose run keeps exam: ids and fits the limits', () => {
  const long = item(1, { question: 'Очень длинный вопрос про Фоо. '.repeat(60), etalon: 'Длинный эталон. '.repeat(200), bullets: Array(12).fill('Пункт '.repeat(80)) });
  let r = start(MODES.OWN, [long, item(2)]);
  assertExamIds(r);
  r = submitOwnWords(r.state, 'ответ', c0);
  assertExamIds(r);
  assert.ok(r.outgoing[0].text.length <= LIMITS.telegram_text_limit);
  r = applySelfRating(r.state, 3, c0);
  assertExamIds(r);
  r = setMode(r.state, MODES.CHOOSE, c0);
  assertExamIds(r);
  r = applyChoice(r.state, 'A', c0);
  assertExamIds(r);
});

// ------------------------------------------------------------ dispatcher

test('step: button flow in choose mode (answer -> next -> stop) with index protection', () => {
  const s0 = start(MODES.CHOOSE).state;
  let r = step(s0, btn('exam:ans:B:0'), c0);
  assert.match(r.outgoing[0].text, /✅ Верно/);
  assert.equal(r.reviewRow.rating, 3);
  assert.equal(r.state.last_event_id != null, true);
  const same = step(r.state, { ...btn('exam:ans:B:0'), event_id: r.state.last_event_id }, c0);
  assert.deepEqual(same.outgoing, []); // webhook retry
  r = step(r.state, btn('exam:next:0'), c0);
  assert.equal(r.state.index, 1);
  const stale = step(r.state, btn('exam:ans:A:0'), c0);
  assert.match(stale.outgoing[0].text, /устарела/);
  assert.equal(stale.reviewRow, null);
  r = step(r.state, btn('exam:stop'), c0);
  assert.equal(r.state, null);
  assert.match(r.outgoing[0].text, /Тренировка завершена/);
});

test('step: own_words via text + rating + check buttons, /stop command', () => {
  let r = step(start(MODES.OWN).state, text('Что-то про Фоо'), c0);
  assert.equal(r.state.phase, 'etalon');
  const rem = step(r.state, text('ещё текст'), c0);
  assert.match(rem.outgoing[0].text, /кнопками 1–4/);
  r = step(r.state, btn('exam:check:0'), c0);
  assert.equal(r.effects[0].type, 'check_answer');
  r = step(r.state, btn('exam:rate:3:0'), c0);
  assert.equal(r.reviewRow.rating, 3);
  assert.equal(r.state.index, 1);
  const stop = step(r.state, cmd('stop'), c0);
  assert.equal(stop.state, null);
  assert.equal(stop.effects[0].type, 'finish_exam_session');
  const unk = step(r.state, cmd('quiz'), c0);
  assert.match(unk.outgoing[0].text, /«Стоп» внизу/);
  assert.equal(unk.state, r.state);
});

test('step: typed text in choose mode is an own-words answer; mode buttons still switch', () => {
  const s = start(MODES.CHOOSE).state;
  const t = step(s, text('B'), c0);
  assert.equal(t.state.phase, 'etalon');
  assert.equal(t.state.own_answer, 'B');
  assert.equal(t.state.mode, 'choose');
  assert.match(t.outgoing[0].text, /Эталон:/);
  assert.doesNotMatch(t.outgoing[0].text, /Верно|Неверно/);
  assert.equal(t.reviewRow, null);
  assert.ok(allButtons(t).some((b) => b.id === 'exam:check:0'));
  assert.ok(allButtons(t).some((b) => b.id === 'exam:rate:3:0'));

  const cyr = step(s, text('Б'), c0);
  assert.equal(cyr.state.phase, 'etalon');
  assert.equal(cyr.state.own_answer, 'Б');
  assert.doesNotMatch(cyr.outgoing[0].text, /Верно|Неверно/);

  const copied = step(s, text('Верный вариант'), c0);
  assert.equal(copied.state.phase, 'etalon');
  assert.equal(copied.state.own_answer, 'Верный вариант');
  assert.match(copied.outgoing[0].text, /Эталон:/);
  assert.doesNotMatch(copied.outgoing[0].text, /Верно|Неверно/);

  const m = step(s, btn('exam:mode:own'), c0);
  assert.equal(m.state.mode, 'own_words');
  assert.deepEqual(allButtons(m).map((b) => b.id), []);
  // Old «Выбрать ответ» callback stays harmless and still switches back.
  const m2 = step(m.state, btn('exam:mode:choose'), c0);
  assert.equal(m2.state.mode, 'choose');
  assert.match(m2.outgoing[0].text, /A\. /);
});

test('step: no session / expired / foreign button ids', () => {
  assert.match(step(null, text('привет'), c0).outgoing[0].text, /«Экзамен» внизу/);
  assert.match(step(null, btn('exam:next:0'), c0).outgoing[0].text, /устарела/);
  const s = start(MODES.CHOOSE).state;
  const later = { now: NOW + (X.SESSION_TTL_MIN + 1) * 60000 };
  const exp = step(s, btn('exam:ans:B:0'), later);
  assert.equal(exp.state, null);
  assert.match(exp.outgoing[0].text, /вышло/);
  const foreign = step(s, btn('exam:go'), c0);
  assert.match(foreign.outgoing[0].text, /устарела/);
  assert.equal(foreign.state, s);
});

test('step keeps the TTL fresh on every accepted event', () => {
  const s = start(MODES.CHOOSE).state;
  const r = step(s, btn('exam:ans:B:0'), { now: NOW + 600000 });
  assert.equal(Date.parse(r.state.expires_at), NOW + 600000 + X.SESSION_TTL_MIN * 60000);
});

test('state is JSON-serialisable (stored in the session row) and reducers do not mutate input', () => {
  const s = start(MODES.CHOOSE).state;
  const snapshot = JSON.stringify(s);
  applyChoice(s, 'B', c0);
  setMode(s, MODES.OWN, c0);
  goNext(s, c0);
  stopSession(s, c0);
  assert.equal(JSON.stringify(s), snapshot);
  assert.deepEqual(JSON.parse(snapshot), s);
});

test('inline keyboards have no «Стоп»; exam:stop callback still stops (old messages)', () => {
  const started = start(MODES.CHOOSE);
  assert.ok(!allButtons(started).some((b) => b.id === 'exam:stop' || b.label === 'Стоп'));
  const ownQ = start(MODES.OWN);
  assert.ok(!allButtons(ownQ).some((b) => b.id === 'exam:mode:choose' || b.label === 'Выбрать ответ'));
  const typed = step(ownQ.state, text('не помню'), c0);
  assert.ok(!allButtons(typed).some((b) => b.id === 'exam:stop' || b.label === 'Стоп'));
  const stopped = step(typed.state, btn('exam:stop'), c0);
  assert.equal(stopped.state, null);
  assert.equal(stopped.effects[0].type, 'finish_exam_session');
  assert.equal(stopped.effects[0].reason, 'stopped');
  const fromCmd = step(typed.state, cmd('stop'), c0);
  assert.equal(fromCmd.state, null);
  assert.equal(fromCmd.effects[0].reason, 'stopped');
});

// ------------------------------------------------------------ session order

test('startSession shuffles items and stores item_order; counter is position in this run', () => {
  // rng()=0 → Fisher–Yates always swaps with index 0, reversing 3 items: 3,2,1
  const rng = () => 0;
  const r = startSession({ to: TO, items: ITEMS, exam_set_id: 'set-1', title: 'Набор тест', now: NOW, rng });
  assert.deepEqual(r.state.items.map((it) => it.ordinal), [2, 3, 1]);
  assert.deepEqual(r.state.item_order, r.state.items.map((it) => it.item_id));
  assert.match(r.outgoing[1].text, /Вопрос 1 из 3/);
  assert.match(r.outgoing[1].text, /Фоо номер 2/);
  assert.doesNotMatch(r.outgoing[0].text, /уже отвечали/);
});

test('well-rated not-due items go after fresh ones; header mentions prior answers', () => {
  const dueLater = new Date(NOW + 3 * 86400000).toISOString();
  const withCards = [
    item(1, { card: { reps: 2, due: dueLater } }),
    item(2, { card: { reps: 1, due: dueLater } }),
    item(3, { card: { reps: 0, due: new Date(NOW).toISOString() } }),
  ];
  const r = startSession({
    to: TO, items: withCards, exam_set_id: 'set-1', title: 'Набор тест', now: NOW, rng: () => 0,
  });
  assert.equal(r.state.items[0].ordinal, 3);
  assert.deepEqual(r.state.items.map((it) => it.ordinal).slice(-2).sort(), [1, 2]);
  assert.match(r.outgoing[0].text, /Раньше вы уже отвечали на 2 из 3/);
  assert.match(r.outgoing[1].text, /Вопрос 1 из 3/);
  assert.match(r.outgoing[1].text, /Фоо номер 3/);
});

test('applyItemOrder restores a stored permutation and appends leftovers', () => {
  const list = ITEMS.map((it, i) => ({ item_id: it.item_id || it.id, ordinal: i + 1 }));
  // item() uses id: `it-${n}` or similar — use normalize via start
  const started = startSession({ to: TO, items: ITEMS, now: NOW, shuffle: false });
  const ids = started.state.items.map((it) => it.item_id);
  const rotated = [ids[2], ids[0], ids[1]];
  const got = applyItemOrder(started.state.items, rotated).map((it) => it.item_id);
  assert.deepEqual(got, rotated);
  const extra = applyItemOrder(started.state.items, [ids[1]]);
  assert.equal(extra[0].item_id, ids[1]);
  assert.equal(extra.length, 3);
});

test('shuffle:false keeps input order', () => {
  const r = startSession({ to: TO, items: ITEMS, now: NOW, shuffle: false });
  assert.deepEqual(r.state.items.map((it) => it.ordinal), [1, 2, 3]);
});

// ------------------------------------------------------------ Подробнее

test('«Подробнее» only on feedback and etalon keyboards; not on the question', () => {
  const q = start(MODES.CHOOSE);
  const questionMsg = q.outgoing[q.outgoing.length - 1];
  assert.ok(!allButtons({ outgoing: [questionMsg] }).some((b) => String(b.id).startsWith('exam:more')));
  const fb = applyChoice(q.state, 'B', c0);
  assert.ok(allButtons(fb).some((b) => b.id === 'exam:more:0' && b.label === 'Подробнее'));
  const et = submitOwnWords(start(MODES.OWN).state, 'ответ', c0);
  assert.ok(allButtons(et).some((b) => b.id === 'exam:more:0'));
});

test('requestDetail / exam:more: does not change phase/index/scores; old index is allowed', () => {
  const answered = applyChoice(start(MODES.CHOOSE).state, 'B', c0);
  const s = answered.state;
  const snap = {
    phase: s.phase,
    index: s.index,
    stats: { ...s.stats },
    results: s.results.slice(),
  };
  const r = requestDetail(s, { ...c0, index: 0 });
  assert.equal(r.state.phase, snap.phase);
  assert.equal(r.state.index, snap.index);
  assert.deepEqual(r.state.stats, snap.stats);
  assert.deepEqual(r.effects, [{ type: 'show_detail', exam_set_id: 'set-1', item_id: 'it-1', index: 0 }]);
  assert.deepEqual(r.outgoing, []);

  const moved = goNext(s, c0).state;
  assert.equal(moved.index, 1);
  const old = step(moved, btn('exam:more:0'), c0);
  assert.equal(old.state.index, 1);
  assert.equal(old.state.phase, 'question');
  assert.deepEqual(old.effects[0], { type: 'show_detail', exam_set_id: 'set-1', item_id: 'it-1', index: 0 });
});
