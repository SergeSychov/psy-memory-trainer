'use strict';

// «Ошибка в вопросе»: session reducer, adapter glue and the psy_08 wiring. Synthetic data only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const X = require('./exam_session');
const T = require('./exam_training');

const NOW = Date.parse('2026-12-01T10:00:00Z');
const TO = { channel: 'telegram', external_chat_id: '111' };
let seq = 0;
const ev = (kind, extra) => {
  seq += 1;
  return { channel: 'telegram', external_user_id: '111', external_chat_id: '111', event_id: `f${seq}`, kind, ...extra };
};
const btn = (id) => ev('button', { button_id: id });
const ids = (r) => r.outgoing.flatMap((m) => (m.buttons || []).flat()).map((b) => b.id);

const item = (n) => ({
  item_id: `it-${n}`, ordinal: n, question: `Что такое Фоо ${n}?`, etalon: `Фоо ${n} — условное понятие.`, bullets: ['п1'],
  choices: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_choice: 'B', explanation: 'e', explanations: {},
});
const start = (mode) => X.startSession({ to: TO, items: [item(1), item(2)], mode, exam_set_id: 'set-1', now: NOW, shuffle: false }).state;

test('flag button: parsed, <= 48 bytes, exam: prefix', () => {
  assert.deepEqual(X.parseSessionButton('exam:flag:3'), { action: 'flag', index: 3 });
  assert.deepEqual(X.parseSessionButton('exam:flag'), { action: 'flag', index: null });
  assert.equal(X.BTN.flag(7), 'exam:flag:7');
  assert.equal(X.parseSessionButton('exam:flag:x'), null);
  assert.ok(Buffer.byteLength(X.BTN.flag(9999)) <= 48);
});

test('flag button is offered after the answer (feedback and etalon), never on the bare question', () => {
  const s0 = start(X.MODES.CHOOSE);
  const first = X.startSession({ to: TO, items: [item(1), item(2)], mode: X.MODES.CHOOSE, exam_set_id: 'set-1', now: NOW, shuffle: false });
  assert.ok(!ids(first).some((i) => i.startsWith('exam:flag')));
  const answered = X.step(s0, btn('exam:ans:B:0'), { now: NOW });
  assert.deepEqual(ids(answered), ['exam:next:0', 'exam:more:0', 'exam:flag:0']);
  const own = X.step(start(X.MODES.OWN), ev('text', { text: 'ответ' }), { now: NOW });
  assert.ok(ids(own).includes('exam:flag:0'));
  assert.ok(ids(own).includes('exam:more:0'));
  assert.ok(ids(own).includes('exam:rate:3:0'));
});

test('flag: remembers the item, emits one flag_item effect, says thanks; the question stays in the training', () => {
  const answered = X.step(start(X.MODES.CHOOSE), btn('exam:ans:B:0'), { now: NOW }).state;
  const r = X.step(answered, btn('exam:flag:0'), { now: NOW });
  assert.deepEqual(r.state.flagged, ['it-1']);
  assert.deepEqual(r.effects, [{ type: 'flag_item', exam_set_id: 'set-1', item_id: 'it-1', index: 0 }]);
  assert.equal(r.outgoing[0].text, X.T.flagSent);
  assert.equal(r.state.phase, answered.phase);
  assert.equal(r.state.index, answered.index);
  assert.equal(r.reviewRow, null);
  // second tap: already flagged, no second effect
  const again = X.step(r.state, btn('exam:flag:0'), { now: NOW });
  assert.deepEqual(again.effects, []);
  assert.equal(again.outgoing[0].text, X.T.flagAlready);
  // the button disappears from messages built after the flag
  const next = X.step(r.state, btn('exam:next:0'), { now: NOW });
  assert.ok(!ids(next).some((i) => i.startsWith('exam:flag'))); // the next screen is a bare question
});

test('flag: stale index and unanswered question are refused without an effect', () => {
  const s0 = start(X.MODES.CHOOSE);
  const early = X.step(s0, btn('exam:flag:0'), { now: NOW });
  assert.deepEqual(early.effects, []);
  assert.equal(early.outgoing[0].text, X.T.staleButton);
  const answered = X.step(s0, btn('exam:ans:B:0'), { now: NOW }).state;
  const stale = X.step(answered, btn('exam:flag:5'), { now: NOW });
  assert.deepEqual(stale.effects, []);
  assert.equal(stale.outgoing[0].text, X.T.staleButton);
});

test('flag: the flagged button is left out of the check result message after a flag', () => {
  const shown = X.step(start(X.MODES.OWN), ev('text', { text: 'ответ' }), { now: NOW }).state;
  const flagged = X.step(shown, btn('exam:flag:0'), { now: NOW }).state;
  const res = X.applyCheckResult(
    { ...flagged, check_requested: true },
    { type: 'check_answer', ok: true, item_id: 'it-1', verdict: 'full' },
    { now: NOW },
  );
  assert.ok(!ids(res).includes('exam:flag:0'));
  assert.ok(ids(res).includes('exam:rate:3:0'));
});

test('runTurn: flag tap surfaces flag_item_id; scratch keeps the flagged list across turns', () => {
  const row = (n) => ({
    item_id: `it-${n}`, ordinal: n, question_text: `Что такое Фоо ${n}?`, etalon: 'э', bullets: '[]',
    choice_a: 'a', choice_b: 'b', choice_c: 'c', choice_d: 'd', answer_key: 'B', explanation_simple: 'e', why_wrong: '{}',
  });
  const session = { id: 's1', exam_set_id: 'set-1', mode: 'choose', status: 'awaiting_next', cursor: 0, score_correct: 1, score_total: 1, check_answer_used: 0, last_callback_id: null };
  const turn = T.runTurn({ op: 'step', to: TO, items: [row(1), row(2)], session, scratch: { train: true, item_order: ['it-1', 'it-2'] }, event: btn('exam:flag:0'), now: NOW, event_id: 'ev-flag' });
  assert.equal(turn.flag_item_id, 'it-1');
  assert.deepEqual(turn.scratch.flagged, ['it-1']);
  const state = T.hydrateState(session, [row(1), row(2)], turn.scratch, TO);
  assert.deepEqual(state.flagged, ['it-1']);
  // a turn without a flag has none
  const plain = T.runTurn({ op: 'step', to: TO, items: [row(1), row(2)], session, scratch: turn.scratch, event: btn('exam:next:0'), now: NOW, event_id: 'ev-next' });
  assert.equal(plain.flag_item_id, null);
});

test('applyFlagResult: ok keeps the thanks; limit / not owner / failure replace it', () => {
  const out = [{ to: TO, text: X.T.flagSent }, { to: TO, text: 'other' }];
  assert.deepEqual(T.applyFlagResult(out, { flag_ok: true, flag_reason: null }), out);
  assert.deepEqual(T.applyFlagResult(out, { flag_ok: true, flag_reason: 'already_flagged' }), out);
  assert.equal(T.applyFlagResult(out, { flag_ok: false, flag_reason: 'limit' })[0].text, T.T_MONTHLY.flagLimit);
  assert.equal(T.applyFlagResult(out, { flag_ok: false, flag_reason: 'not_owner' })[0].text, T.T_MONTHLY.flagNotOwner);
  assert.equal(T.applyFlagResult(out, { flag_ok: false, flag_reason: 'not_found' })[0].text, T.T_MONTHLY.flagFailed);
  assert.equal(T.applyFlagResult(out, null)[0].text, T.T_MONTHLY.flagFailed);
  assert.equal(T.applyFlagResult(out, { error: { message: 'x' } })[0].text, T.T_MONTHLY.flagFailed);
  assert.equal(T.applyFlagResult(out, { flag_ok: false, flag_reason: 'limit' })[1].text, 'other');
  assert.match(T.T_MONTHLY.flagLimit, /20/);
});

test('keyboardVariant: the stacked «Дальше» + flag shape has its own variant and inline keyboard', () => {
  const rows = [[{ id: 'exam:next:0', label: 'Дальше ▶' }], [{ id: 'exam:flag:0', label: 'x' }]];
  assert.equal(T.keyboardVariant(rows), 'stack2');
  const r = T.renderOutgoing([{ to: TO, text: 't', buttons: rows }], '111');
  assert.equal(r[0].keyboard_variant, 'stack2');
  assert.ok(r[0].keyboard.inline_keyboard);
  assert.equal(T.keyboardVariant([[{ id: 'a', label: 'a' }, { id: 'b', label: 'b' }], [{ id: 'c', label: 'c' }, { id: 'd', label: 'd' }], [{ id: 'e', label: 'e' }], [{ id: 'f', label: 'f' }]]), 'rate_more');
  assert.equal(T.keyboardVariant([[{ id: 'a', label: 'a' }, { id: 'b', label: 'b' }], [{ id: 'c', label: 'c' }, { id: 'd', label: 'd' }], [{ id: 'e', label: 'e' }], [{ id: 'f', label: 'f' }], [{ id: 'g', label: 'g' }]]), 'rate_check');
});

// ---- psy_08 export

const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'workflows', 'psy_08_telegram_quiz.json'), 'utf8'));
const node = (name) => {
  const n = wf.nodes.find((x) => x.name === name);
  assert.ok(n, `missing node: ${name}`);
  return n;
};
const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);

test('psy_08: the route lets exam:flag through to the training', () => {
  const route = node('Run — Route').parameters.jsCode;
  const m = /const EXAM_TRAIN_BTN = (\/.*\/);/.exec(route);
  assert.ok(m);
  const re = eval(m[1]); // eslint-disable-line no-eval
  assert.ok(re.test('exam:flag:3'));
  assert.ok(re.test('exam:flag'));
  assert.ok(!re.test('exam:flag:x'));
  assert.ok(re.test('exam:next:3'));
  assert.ok(re.test('exam:more:0'));
  assert.ok(re.test('exam:more'));
});

test('psy_08: the flag is written after the session is saved, a failure does not stop the training', () => {
  assert.deepEqual(to('DB — Persist Exam Train', 0), ['DB — Flag Exam Item']);
  assert.deepEqual(to('DB — Flag Exam Item', 0), ['DB — Exam Detail Item']);
  assert.deepEqual(to('DB — Exam Detail Item', 0), ['IF — Train Check LLM']);
  const f = node('DB — Flag Exam Item');
  assert.equal(f.onError, 'continueRegularOutput');
  assert.equal(f.alwaysOutputData, true);
  assert.match(f.parameters.query, /psy\.flag_exam_item\(NULLIF\(\$1::text, ''\)::uuid, NULLIF\(\$2::text, ''\)::uuid\)/);
  assert.match(f.parameters.query, /WHERE NULLIF\(\$1::text, ''\) IS NOT NULL AND NULLIF\(\$2::text, ''\) IS NOT NULL/);
  assert.match(f.parameters.options.queryReplacement, /flag_item_id/);
  assert.match(node('Run — Exam Train Step').parameters.jsCode, /flag_item_id: turn\.flag_item_id \|\| null/);
  const render = node('Run — Train Render').parameters.jsCode;
  assert.match(render, /applyFlagResult\(list, flagRow\)/);
  assert.match(render, /applyDetailResult/);
  assert.match(node('DB — Exam Detail Item').parameters.query, /enqueue_exam_detail_item/);
});

test('psy_08: training hides questions that are not reviewed yet (and still works before migration 0011)', () => {
  const load = node('Load — Exam Train Context').parameters.query;
  const re = /COALESCE\(to_jsonb\(i\) ->> 'review_status', 'legacy'\) IN \('ok', 'fixed', 'own_words', 'legacy'\)/g;
  assert.equal((load.match(re) || []).length, 2); // the items list and the cards created for it
});
