'use strict';

// Synthetic data only (Фоо / Бар). No real course or exam content.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS } = require('./source_links');
const { utf8Bytes } = require('./channel_core');
const fsrs = require('../../fsrs/fsrs');
const X = require('./exam_session');
const T = require('./exam_training');
const { helpText, welcomeText, CHAT_FILES_ENABLED } = require('./quiz_session');

const NOW = Date.parse('2026-12-01T10:00:00Z');
const TO = { channel: 'telegram', external_chat_id: '111' };

function dbItem(n, extra) {
  return {
    item_id: `it-${n}`,
    card_id: `card-${n}`,
    ordinal: n,
    question_text: `Что такое Фоо номер ${n}?`,
    etalon: `Фоо ${n} — условное понятие.`,
    bullets: JSON.stringify([`Признак один (${n})`, `Признак два (${n})`]),
    choice_a: 'Неверный вариант раз',
    choice_b: 'Верный вариант',
    choice_c: 'Неверный вариант два',
    choice_d: 'Неверный вариант три',
    answer_key: 'B',
    explanation_simple: 'Фоо — выдуманный термин.',
    why_wrong: JSON.stringify({ A: 'Это про Бар.', C: 'Это про Баз.' }),
    state: 0,
    stability: null,
    difficulty: null,
    due: new Date(NOW).toISOString(),
    last_review_at: null,
    reps: 0,
    lapses: 0,
    ...extra,
  };
}

const ITEMS = [dbItem(1), dbItem(2), dbItem(3)];

function sessionRow(extra) {
  return {
    id: 'sess-1',
    exam_set_id: 'set-1',
    mode: 'choose',
    status: 'active',
    cursor: 0,
    score_correct: 0,
    score_total: 0,
    check_answer_used: 0,
    channel: 'telegram',
    external_chat_id: '111',
    last_callback_id: null,
    started_at: new Date(NOW).toISOString(),
    ...extra,
  };
}

let seq = 0;
function ev(kind, extra) {
  seq += 1;
  return { channel: 'telegram', external_user_id: '111', external_chat_id: '111', event_id: `e${seq}`, kind, ...extra };
}

const allText = (r) => (r.outgoing || []).map((m) => m.text).join('\n');
const allButtons = (r) => (r.outgoing || []).flatMap((m) => (m.buttons || []).flat());

function assertExamIds(r) {
  for (const b of allButtons(r)) {
    assert.ok(b.id.startsWith('exam:'), b.id);
    assert.ok(utf8Bytes(b.id) <= 64, b.id);
    assert.ok(utf8Bytes(b.id) <= LIMITS.button_id_max_bytes, b.id);
    assert.ok(
      !b.id.startsWith('new:') && !b.id.startsWith('ans:') && !b.id.startsWith('next:')
        && !b.id.startsWith('course:') && !b.id.startsWith('lecture:')
        && !b.id.startsWith('inv:') && !b.id.startsWith('page:'),
      b.id,
    );
  }
}

// ------------------------------------------------------------ map / hydrate

test('mapItem: choices, why_wrong → explanations, card fields', () => {
  const it = T.mapItem(ITEMS[0]);
  assert.equal(it.item_id, 'it-1');
  assert.equal(it.correct_choice, 'B');
  assert.equal(it.choices.B, 'Верный вариант');
  assert.equal(it.explanations.A, 'Это про Бар.');
  assert.deepEqual(it.bullets, ['Признак один (1)', 'Признак два (1)']);
  assert.equal(it.card.state, 0);
});

test('hydrate / scratch round-trip preserves own_answer', () => {
  const state = T.hydrateState(sessionRow({ status: 'awaiting_rating', cursor: 0 }), ITEMS, {
    train: true,
    own_answer: 'Фоо — это тест',
    check_requested: false,
    asked_at: new Date(NOW).toISOString(),
    results: [],
    stats: { answered: 0, choose_total: 0, choose_correct: 0, own_total: 0, own_again: 0 },
  }, TO);
  assert.equal(state.phase, 'etalon');
  assert.equal(state.own_answer, 'Фоо — это тест');
  const sc = T.scratchFromState(state);
  assert.equal(sc.train, true);
  assert.equal(sc.own_answer, 'Фоо — это тест');
  assert.equal(T.isTrainScratch(sc), true);
  assert.equal(T.isTrainScratch({ step: 'pick_course' }), false);
});

// ------------------------------------------------------------ A–D wiring

test('A–D correct: explanation, applyQuiz Good, write_review, exam: callbacks ≤64', () => {
  const started = T.runTurn({
    op: 'start',
    to: TO,
    items: ITEMS,
    start: { shuffle: false,  exam_set_id: 'set-1', title: 'Набор тест' },
    fsrs,
    now: NOW,
  });
  assert.ok(started.state);
  assert.match(allText(started), /Вопрос 1/);
  assertExamIds(started);
  assert.equal(T.keyboardVariant(started.outgoing[1].buttons), 'ad');

  const ans = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow(),
    scratch: T.scratchFromState(started.state),
    event: ev('button', { button_id: 'exam:ans:B:0' }),
    fsrs,
    now: NOW + 3000,
    event_id: 'cb-1',
  });
  assert.match(allText(ans), /✅ Верно/);
  assert.match(allText(ans), /Пояснение:/);
  assert.doesNotMatch(allText(ans), /Почему не/);
  assert.equal(ans.write_review, true);
  assert.equal(ans.reviewRow.rating, 3);
  assert.equal(ans.reviewRow.correct, true);
  assert.ok(ans.cardPatch);
  assert.equal(ans.cardPatch.state, fsrs.applyQuiz(fsrs.createCard(NOW), { correct: true }, NOW + 3000).card.state);
  assert.equal(ans.persist.status, 'awaiting_next');
  assertExamIds(ans);
});

test('A–D wrong: why_wrong for distractor + Again via applyQuiz', () => {
  const started = T.runTurn({
    op: 'start', to: TO, items: ITEMS, start: { shuffle: false,  exam_set_id: 'set-1' }, fsrs, now: NOW,
  });
  const ans = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow(),
    scratch: T.scratchFromState(started.state),
    event: ev('button', { button_id: 'exam:ans:A:0' }),
    fsrs,
    now: NOW + 1000,
    event_id: 'cb-wrong',
  });
  assert.match(allText(ans), /❌ Неверно/);
  assert.match(allText(ans), /Почему не A: Это про Бар/);
  assert.equal(ans.reviewRow.rating, 1);
  assert.equal(ans.reviewRow.chosen_choice, 'A');
  const viaQuiz = fsrs.applyQuiz(fsrs.createCard(NOW), { correct: false }, NOW + 1000);
  assert.equal(ans.cardPatch.lapses, viaQuiz.card.lapses);
});

// ------------------------------------------------------------ own words

test('own words → etalon + bullets + rating 1–4; review uses FSRS review', () => {
  const started = T.runTurn({
    op: 'start',
    to: TO,
    items: ITEMS,
    start: { shuffle: false,  exam_set_id: 'set-1', mode: 'own_words' },
    fsrs,
    now: NOW,
  });
  const submitted = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ mode: 'own_words' }),
    scratch: T.scratchFromState(started.state),
    event: ev('text', { text: 'Фоо — это условное понятие' }),
    fsrs,
    now: NOW + 2000,
    event_id: 'txt-1',
  });
  assert.equal(submitted.state.phase, 'etalon');
  assert.match(allText(submitted), /Эталон/);
  assert.match(allText(submitted), /Признак один/);
  // ratings + «Проверь мой ответ» + «Ошибка в вопросе»
  assert.equal(T.keyboardVariant(submitted.outgoing[0].buttons), 'rate_check');
  assert.ok(allButtons(submitted).some((b) => b.id.startsWith('exam:check')));

  const rated = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ mode: 'own_words', status: 'awaiting_rating' }),
    scratch: T.scratchFromState(submitted.state),
    event: ev('button', { button_id: 'exam:rate:3:0' }),
    fsrs,
    now: NOW + 5000,
    event_id: 'rate-3',
  });
  assert.equal(rated.write_review, true);
  assert.equal(rated.reviewRow.rating, 3);
  assert.equal(rated.reviewRow.chosen_choice, null);
  assert.ok(rated.cardPatch);
  assertExamIds(rated);
});

// ------------------------------------------------------------ check limit

test('monthly check limit exhausted: etalon path keeps rating buttons, no LLM', () => {
  const started = T.runTurn({
    op: 'start',
    to: TO,
    items: ITEMS,
    start: { shuffle: false,  exam_set_id: 'set-1', mode: 'own_words' },
    now: NOW,
  });
  const submitted = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ mode: 'own_words' }),
    scratch: T.scratchFromState(started.state),
    event: ev('text', { text: 'не помню' }),
    now: NOW + 1000,
    event_id: 'txt-lim',
  });
  assert.match(allText(submitted), /Эталон/);

  const blocked = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ mode: 'own_words', status: 'awaiting_rating' }),
    scratch: T.scratchFromState(submitted.state),
    event: ev('button', { button_id: 'exam:check:0' }),
    check_remaining: 0,
    spent_month_usd: 0,
    now: NOW + 2000,
    event_id: 'chk-0',
  });
  assert.equal(blocked.check_blocked, 'monthly_limit');
  assert.match(allText(blocked), /Лимит проверок/);
  assert.equal(blocked.check_llm, null);
  assert.ok(allButtons(blocked).some((b) => b.id.startsWith('exam:rate:')));
  assert.equal(blocked.write_review, false);
});

test('gateCheckAnswer + buildCheckPrompt / parseCheckVerdict (mocked LLM body)', () => {
  assert.equal(T.gateCheckAnswer({ remaining: 0, sessionChecks: 0 }).allow, false);
  assert.equal(T.gateCheckAnswer({ remaining: 3, sessionChecks: 0 }).allow, true);
  assert.equal(T.CHECK_MONTHLY_LIMIT, 200);

  const prompt = T.buildCheckPrompt({
    item_id: 'it-1',
    question: 'Что такое Фоо?',
    etalon: 'Фоо — тест.',
    bullets: ['один'],
    own_answer: 'это тест',
  });
  assert.match(prompt.system, /эталоном/);
  assert.equal(prompt.request_body.model, 'deepseek-flash');
  assert.equal(prompt.request_body.thinking.type, 'disabled');

  const verdict = T.parseCheckVerdict({
    choices: [{ message: { content: '{"verdict":"partial","comment":"Почти","missing":["два"]}' } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 10 },
  }, { item_id: 'it-1' });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verdict, 'partial');
  assert.deepEqual(verdict.missing, ['два']);

  const usage = T.estimateCheckUsage({
    model: 'deepseek-flash',
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 10 },
  });
  assert.equal(usage.prompt_tokens, 100);
  assert.ok(usage.cost_usd > 0);
  assert.equal(T.budgetAllows(0), true);
  assert.equal(T.budgetAllows(4.1), false); // 80% of $5
  assert.equal(T.budgetAllows(NaN), false);
});

// ------------------------------------------------------------ /stop + idempotency

test('/stop finishes session without review write; duplicate callback is no-op', () => {
  const started = T.runTurn({
    op: 'start', to: TO, items: ITEMS, start: { shuffle: false,  exam_set_id: 'set-1' }, fsrs, now: NOW,
  });
  const stop = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow(),
    scratch: T.scratchFromState(started.state),
    event: ev('command', { command: 'stop' }),
    fsrs,
    now: NOW + 1000,
    event_id: 'stop-1',
  });
  assert.equal(stop.state, null);
  assert.equal(stop.finished, true);
  assert.equal(stop.write_review, false);
  assert.match(allText(stop), /остановлена|завершена/i);

  const ans = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow(),
    scratch: T.scratchFromState(started.state),
    event: ev('button', { button_id: 'exam:ans:B:0' }),
    fsrs,
    now: NOW + 2000,
    event_id: 'dup-1',
  });
  assert.equal(ans.write_review, true);
  const dup = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ last_callback_id: 'dup-1', status: 'awaiting_next', score_total: 1, score_correct: 1 }),
    scratch: T.scratchFromState(ans.state),
    event: ev('button', { button_id: 'exam:ans:B:0' }),
    fsrs,
    now: NOW + 3000,
    event_id: 'dup-1',
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.write_review, false);
  assert.deepEqual(dup.outgoing, []);
});

// ------------------------------------------------------------ render / file refuse / quiz regress

test('renderOutgoing escapes HTML, splitText, keyboard variants', () => {
  const rows = [
    [{ id: 'exam:ans:A:0', label: 'A' }, { id: 'exam:ans:B:0', label: 'B' }],
    [{ id: 'exam:ans:C:0', label: 'C' }, { id: 'exam:ans:D:0', label: 'D' }],
    [{ id: 'exam:mode:own', label: 'Своими словами' }],
  ];
  assert.equal(T.keyboardVariant(rows), 'ad');
  assert.equal(T.keyboardVariant([
    [{ id: 'exam:rate:1:0', label: '1' }, { id: 'exam:rate:2:0', label: '2' }],
    [{ id: 'exam:rate:3:0', label: '3' }, { id: 'exam:rate:4:0', label: '4' }],
  ]), 'rate');
  assert.equal(T.keyboardVariant([[{ id: 'exam:next:0', label: 'Дальше ▶' }]]), 'cancel');
  assert.equal(T.keyboardVariant([[{ id: 'exam:stop', label: 'Стоп' }]]), 'cancel');
  const rendered = T.renderOutgoing([
    { to: TO, text: 'Смотри <b>тег</b> и длинный текст', buttons: rows },
  ], '111');
  assert.match(rendered[0].out_text, /&lt;b&gt;/);
  assert.equal(rendered[0].keyboard_variant, 'ad');
  assert.ok(rendered[0].keyboard.inline_keyboard);
});

test('chat files are on for /new, exam still refuses them; help/welcome mention exam without slash lists', () => {
  assert.equal(CHAT_FILES_ENABLED, true);
  assert.equal(LIMITS.chat_files_enabled, true);
  assert.match(T.T_MONTHLY.chatFileRefuse, /не принимаю/);
  const help = helpText({ ownsCourses: true });
  assert.match(help, /Экзамен/);
  assert.match(help, /квиз/i);
  assert.match(help, /Добавить лекцию/);
  assert.doesNotMatch(help, /\/exam\s*—/);
  assert.match(welcomeText({ isNew: false, ownsCourses: true }), /экзамен/i);
});

test('training button ids parse only under exam: and stay within 64 bytes', () => {
  for (const id of [
    X.BTN.ans('A', 12),
    X.BTN.rate(4, 99),
    X.BTN.check(3),
    X.BTN.next(0),
    X.BTN.MODE_CHOOSE,
    X.BTN.MODE_OWN,
    X.BTN.STOP,
  ]) {
    assert.ok(id.startsWith('exam:'));
    assert.ok(utf8Bytes(id) <= 64);
    assert.ok(X.parseSessionButton(id));
  }
  assert.equal(X.parseSessionButton('ans:x:A'), null);
  assert.equal(X.parseSessionButton('new:ok'), null);
});

test('renderOutgoing merges leading plains, then the question last, with the mode panel', () => {
  const rendered = T.renderOutgoing(
    [
      { to: TO, text: 'Открываю тренировку по набору «Курс».' },
      { to: TO, text: 'Тренировка: «Курс». Вопросов: 34. Остановить — «Стоп» внизу.' },
      {
        to: TO,
        text: 'Вопрос 1 из 34\n\nЧто такое семья?',
        buttons: [[{ id: 'exam:stop', label: 'Стоп' }]],
      },
    ],
    '111',
    { reply_panel: 'mode' },
  );
  assert.equal(rendered.length, 2);
  assert.match(rendered[0].out_text, /Открываю тренировку/);
  assert.match(rendered[0].out_text, /Тренировка:/);
  assert.equal(rendered[0].keyboard_variant, 'plain_mode');
  assert.equal(rendered[0].keyboard, null);
  assert.match(rendered[1].out_text, /Вопрос 1 из 34/);
  assert.equal(rendered[1].keyboard_variant, 'cancel');
});

test('renderOutgoing keeps «Записано» before the next question (same order, mode panel on the ack)', () => {
  const rendered = T.renderOutgoing(
    [
      { to: TO, text: 'Записано: 2 — с трудом.' },
      {
        to: TO,
        text: 'Вопрос 2 из 34\n\nСледующий вопрос',
        buttons: [[{ id: 'exam:stop', label: 'Стоп' }]],
      },
    ],
    '111',
    { reply_panel: 'mode' },
  );
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0].out_text, 'Записано: 2 — с трудом.');
  assert.equal(rendered[0].keyboard_variant, 'plain_mode');
  assert.match(rendered[1].out_text, /Вопрос 2 из 34/);
});

test('renderOutgoing uses the main panel on a finished summary', () => {
  const rendered = T.renderOutgoing(
    [{ to: TO, text: 'Тренировка завершена.\nОтвечено вопросов: 1 из 34.\nНовая тренировка — нажмите «Экзамен» внизу.' }],
    '111',
    { reply_panel: 'main' },
  );
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].keyboard_variant, 'plain_main');
});

test('item_order is persisted in scratch and hydrate keeps the shuffled question under the cursor', () => {
  const rng = () => 0; // 3 items become 3,2,1
  const started = T.runTurn({
    op: 'start',
    to: TO,
    items: ITEMS,
    start: { exam_set_id: 'set-1', title: 'Набор тест', rng },
    now: NOW,
  });
  assert.deepEqual(started.state.items.map((it) => it.ordinal), [2, 3, 1]);
  assert.deepEqual(started.scratch.item_order, started.state.item_order);
  assert.match(allText(started), /Вопрос 1 из 3/);
  assert.match(allText(started), /Фоо номер 2/);

  const hydrated = T.hydrateState(sessionRow({ cursor: 0 }), ITEMS, started.scratch, TO);
  assert.deepEqual(hydrated.items.map((it) => it.ordinal), [2, 3, 1]);
  assert.equal(hydrated.items[hydrated.index].ordinal, 2);

  const ans = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ cursor: 0 }),
    scratch: started.scratch,
    event: ev('button', { button_id: 'exam:ans:B:0' }),
    now: NOW + 3000,
    event_id: 'cb-shuf',
  });
  assert.match(allText(ans), /✅ Верно/);
  assert.equal(ans.state.items[0].ordinal, 2);
  assert.equal(ans.persist.cursor, 0); // still on this question until goNext / rating path for choose is awaiting_next
});

test('check prompt: friendly wording, no awkward phrase, handles «не помню»', () => {
  const { CHECK_SYSTEM } = T;
  assert.match(CHECK_SYSTEM, /доброжелательный/);
  assert.match(CHECK_SYSTEM, /на «вы»/);
  assert.match(CHECK_SYSTEM, /не помню/);
  assert.match(CHECK_SYSTEM, /Не используй формулировки/);
  assert.match(CHECK_SYSTEM, /"verdict":"full"\|"partial"\|"miss"/);
});

test('show_detail effect + applyDetailResult cache paths; filterDetailButtons', () => {
  const started = T.runTurn({
    op: 'start',
    to: TO,
    items: ITEMS,
    start: { exam_set_id: 'set-1', shuffle: false },
    now: NOW,
  });
  const answered = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ cursor: 0 }),
    scratch: started.scratch,
    event: ev('button', { button_id: 'exam:ans:B:0' }),
    now: NOW + 1000,
    event_id: 'cb-ans',
  });
  assert.ok(answered.outgoing.some((m) => (m.buttons || []).flat().some((b) => b.id === 'exam:more:0')));

  const more = T.runTurn({
    op: 'step',
    to: TO,
    items: ITEMS,
    session: sessionRow({ cursor: 0, status: 'awaiting_next' }),
    scratch: answered.scratch,
    event: ev('button', { button_id: 'exam:more:0' }),
    now: NOW + 2000,
    event_id: 'cb-more',
  });
  assert.equal(more.state.phase, answered.state.phase);
  assert.equal(more.state.index, answered.state.index);
  assert.deepEqual(more.show_detail, { exam_set_id: 'set-1', item_id: 'it-1', index: 0 });

  const ready = T.applyDetailResult([], TO, {
    detail_status: 'ready',
    detail_text: 'z'.repeat(900),
    enqueue_reason: 'already_ready',
  });
  assert.ok(ready.length >= 1);
  assert.match(ready[0].text, /Подробнее:/);

  const pending = T.applyDetailResult([], TO, { detail_status: 'pending', enqueue_reason: 'already_pending' });
  assert.match(pending[0].text, /Уже готовлю/);

  const enq = T.applyDetailResult([], TO, { detail_status: 'pending', enqueue_reason: 'ok', enqueue_ok: true });
  assert.match(enq[0].text, /Готовлю подробное/);

  const permanent = T.applyDetailResult([], TO, {
    detail_status: 'failed',
    enqueue_ok: false,
    enqueue_reason: 'failed_permanent',
  });
  assert.match(permanent[0].text, /Не получилось подготовить подробное объяснение/);

  const stripped = T.filterDetailButtons(answered.outgoing, false);
  assert.ok(!stripped.some((m) => (m.buttons || []).flat().some((b) => String(b.id).startsWith('exam:more'))));
  const kept = T.filterDetailButtons(answered.outgoing, true);
  assert.ok(kept.some((m) => (m.buttons || []).flat().some((b) => b.id === 'exam:more:0')));
});
