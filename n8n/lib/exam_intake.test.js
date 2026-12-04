'use strict';

// Synthetic data only: fake courses, fake terms, fake links. No real course content.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS } = require('./source_links');
const { validateOutgoing, utf8Bytes } = require('./channel_core');
const {
  STEPS,
  PREFIX,
  BTN,
  T,
  MAX_SOURCES,
  step,
  onEffectResult,
  renderExamNotification,
  errorText,
  parseExamButton,
  isExamSession,
} = require('./exam_intake');
const lecture = require('./lecture_intake');

const NOW = Date.parse('2026-12-01T10:00:00Z');
const COURSES = [
  { id: '00000000-0000-0000-0000-000000000001', title: 'Курс А' },
  { id: '00000000-0000-0000-0000-000000000002', title: 'Курс Б' },
];
const READY = [
  { id: 'set-1', title: 'Набор один', item_count: 12 },
  { id: 'set-2', title: 'Набор два', item_count: 30 },
];
const LIST = '1. Что такое Фоо?\n2. Чем Бар отличается от Баз?\n3. Назовите виды Квукс.';
const YA_LINK = 'https://yadi.sk/i/AbCdEf123_-x';
const YA_LINK2 = 'https://yadi.sk/i/ZyXwVu987_-y';

let seq = 0;
function ev(kind, extra) {
  seq += 1;
  return { channel: 'telegram', external_user_id: '111', external_chat_id: '111', event_id: `x${seq}`, kind, ...extra };
}
const cmd = (command) => ev('command', { command });
const text = (t, extra) => ev('text', { text: t, ...extra });
const btn = (id) => ev('button', { button_id: id });
const file = (f) => ev('file', { file: { ref: 'ref1', kind: 'document', ...f } });

function ctx(extra) {
  return { now: NOW, courses: COURSES, quota_remaining: 2, has_exam_grant: false, active_exam_set: null, exam_sets_ready: [], ...extra };
}

const run = (session, event, c) => step(session, event, c || ctx());
const allText = (res) => res.outgoing.map((m) => m.text).join('\n');
const allButtons = (res) => res.outgoing.flatMap((m) => (m.buttons || []).flat());

function assertSafeText(str, label) {
  assert.ok(!/<\/?[a-z][^>]*>/i.test(str), `HTML in ${label}`);
  assert.ok(!/https?:\/\//i.test(str), `URL in ${label}`);
  assert.ok(!str.includes('AbCdEf123'), `link echoed in ${label}`);
  assert.ok(!str.includes('files.example.org'), `link echoed in ${label}`);
}

function assertExamButtons(res) {
  for (const b of allButtons(res)) {
    assert.ok(b.id.startsWith('exam:'), `prefix: ${b.id}`);
    assert.ok(!b.id.startsWith('new:'));
    assert.ok(utf8Bytes(b.id) <= LIMITS.button_id_max_bytes, `bytes: ${b.id}`);
    assert.ok(parseExamButton(b.id), `parse: ${b.id}`);
  }
}

function toAwaitList(c) {
  let r = run(null, cmd('exam'), c);
  r = run(r.session, btn(BTN.course(0)), c);
  return r.session;
}

function toConfirmList(c) {
  const r = run(toAwaitList(c), text(LIST), c);
  assert.equal(r.session.step, 'confirm_list');
  return r.session;
}

function toAwaitSources(c) {
  const r = run(toConfirmList(c), btn(BTN.OK), c);
  assert.equal(r.session.step, 'await_sources');
  return r.session;
}

/** await_sources -> create_exam_set result -> confirm_prepare card. */
function toConfirmPrepare(c) {
  let r = run(toAwaitSources(c), btn(BTN.SKIP_SRC), c);
  assert.equal(r.effects[0].type, 'create_exam_set');
  r = onEffectResult(r.session, { type: 'create_exam_set', ok: true, exam_set_id: 'set-new', quota_remaining: 2 }, c);
  assert.equal(r.session.step, 'confirm_prepare');
  return r;
}

// ------------------------------------------------------------ contract

test('exam stays text/link only (chat files are on for /new but never here) and the prefix is exam:', () => {
  assert.equal(LIMITS.chat_files_enabled, true);
  assert.equal(PREFIX, 'exam:');
  assert.deepEqual([...STEPS], ['pick_course', 'await_list', 'confirm_list', 'await_sources', 'confirm_prepare']);
  for (const id of [BTN.OK, BTN.CANCEL, BTN.SKIP_SRC, BTN.GO, BTN.NEW, BTN.course(3), BTN.page(8), BTN.train(1)]) {
    assert.ok(id.startsWith('exam:'));
    assert.ok(utf8Bytes(id) <= 48);
  }
});

test('parseExamButton: intake buttons only, strict format', () => {
  assert.deepEqual(parseExamButton('exam:ok'), { action: 'ok' });
  assert.deepEqual(parseExamButton('exam:cancel'), { action: 'cancel' });
  assert.deepEqual(parseExamButton('exam:skip_src'), { action: 'skip_src' });
  assert.deepEqual(parseExamButton('exam:go'), { action: 'go' });
  assert.deepEqual(parseExamButton('exam:new'), { action: 'new' });
  assert.deepEqual(parseExamButton('exam:course:2'), { action: 'course', idx: 2 });
  assert.deepEqual(parseExamButton('exam:page:8'), { action: 'page', offset: 8 });
  assert.deepEqual(parseExamButton('exam:train:1'), { action: 'train', idx: 1 });
  for (const bad of ['new:ok', 'new:course:1', 'exam:course:x', 'exam:ans:A', 'exam:', '', null, undefined, 5]) {
    assert.equal(parseExamButton(bad), null);
  }
});

// ------------------------------------------------------------ /exam

test('/exam with courses: pick_course, course buttons with exam: prefix, <=48 bytes', () => {
  const r = run(null, cmd('exam'));
  assert.equal(r.session.step, 'pick_course');
  assert.equal(r.session.data.flow, 'exam');
  assert.ok(isExamSession(r.session));
  assert.deepEqual(r.effects, []);
  const ids = allButtons(r).map((b) => b.id);
  assert.ok(ids.includes('exam:course:0') && ids.includes('exam:course:1') && ids.includes('exam:cancel'));
  assert.ok(!ids.includes('exam:new'));
  assertExamButtons(r);
  assert.doesNotThrow(() => validateOutgoing(r.outgoing[0]));
  assert.equal(Date.parse(r.session.expires_at), NOW + LIMITS.session_ttl_min * 60000);
});

test('/exam strips the bot suffix and works for any channel', () => {
  const r = step(null, { ...cmd('/exam@PsyBot'), channel: 'max' }, ctx());
  assert.equal(r.session.step, 'pick_course');
  assert.equal(r.outgoing[0].to.channel, 'max');
});

test('/exam without courses: asks to add a lecture first, no session', () => {
  const r = run(null, cmd('exam'), ctx({ courses: [] }));
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /Добавить лекцию/);
});

test('/exam: no quota -> refused; grant lifts the quota check', () => {
  const no = run(null, cmd('exam'), ctx({ quota_remaining: 0 }));
  assert.equal(no.session, null);
  assert.equal(no.outgoing[0].text, T.noQuota);
  const grant = run(null, cmd('exam'), ctx({ quota_remaining: 0, has_exam_grant: true }));
  assert.equal(grant.session.step, 'pick_course');
  const unlimited = run(null, cmd('exam'), ctx({ quota_remaining: null }));
  assert.equal(unlimited.session.step, 'pick_course');
});

test('/exam while a set is preparing: status + busy, no session', () => {
  const q = run(null, cmd('exam'), ctx({ active_exam_set: { exam_set_id: 'e1', status: 'preparing', queue_position: 2 } }));
  assert.equal(q.session, null);
  assert.match(allText(q), /готовится/);
  assert.match(allText(q), /Отменить уже нельзя/);
  const p = run(null, cmd('exam'), ctx({ active_exam_set: { exam_set_id: 'e1', status: 'preparing' } }));
  assert.match(allText(p), /готовится/);
  assert.deepEqual(p.effects, []);
});

test('/exam with a stale collecting set releases it (cancel_exam, silent)', () => {
  const r = run(null, cmd('exam'), ctx({ active_exam_set: { exam_set_id: 'old-collecting', status: 'collecting' } }));
  assert.equal(r.session.step, 'pick_course');
  assert.deepEqual(r.effects, [{ type: 'cancel_exam', exam_set_id: 'old-collecting', notify: false }]);
});

test('course list is paged: <=6 rows, <=2 per row, navigation works', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `id-${i}`, title: `Курс ${i}` }));
  const c = ctx({ courses: many });
  let r = run(null, cmd('exam'), c);
  assert.ok(r.outgoing[0].buttons.length <= 6);
  assert.ok(allButtons(r).some((b) => b.id === 'exam:page:4'));
  r = run(r.session, btn('exam:page:4'), c);
  assert.ok(allButtons(r).some((b) => b.label.includes('Назад')));
  assertExamButtons(r);
  r = run(r.session, btn('exam:course:5'), c);
  assert.equal(r.session.step, 'await_list');
  assert.equal(r.session.data.course_id, 'id-5');
});

// ------------------------------------------------------------ ready sets

test('/exam with ready sets: train-or-new offer; train hands off to exam_session', () => {
  const c = ctx({ exam_sets_ready: READY });
  let r = run(null, cmd('exam'), c);
  assert.equal(r.session.step, 'pick_course');
  assert.equal(r.session.data.offer, true);
  const ids = allButtons(r).map((b) => b.id);
  assert.deepEqual(ids.filter((i) => i.startsWith('exam:train')), ['exam:train:0', 'exam:train:1']);
  assert.ok(ids.includes('exam:new'));
  assertExamButtons(r);
  assert.match(r.outgoing[0].buttons[0][0].label, /Набор один/);
  r = run(r.session, btn('exam:train:1'), c);
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, [{ type: 'start_training', exam_set_id: 'set-2' }]);
  assert.match(r.outgoing[0].text, /Набор два/);
});

test('offer -> «Новый набор» leads to the course picker', () => {
  const c = ctx({ exam_sets_ready: READY });
  let r = run(null, cmd('exam'), c);
  r = run(r.session, btn(BTN.NEW), c);
  assert.equal(r.session.step, 'pick_course');
  assert.equal(r.session.data.offer, false);
  assert.ok(allButtons(r).some((b) => b.id === 'exam:course:0'));
  r = run(r.session, btn(BTN.course(1)), c);
  assert.equal(r.session.step, 'await_list');
  assert.equal(r.session.data.course_title, 'Курс Б');
});

test('offer without quota: only training, no «Новый набор»; exam:new refused', () => {
  const c = ctx({ exam_sets_ready: READY, quota_remaining: 0 });
  let r = run(null, cmd('exam'), c);
  assert.equal(r.session.step, 'pick_course');
  assert.ok(!allButtons(r).some((b) => b.id === 'exam:new'));
  r = run(r.session, btn(BTN.NEW), c);
  assert.equal(r.outgoing[0].text, T.noQuota);
  assert.equal(r.session.data.offer, true);
});

test('train button out of range is stale', () => {
  const c = ctx({ exam_sets_ready: READY });
  let r = run(null, cmd('exam'), c);
  r = run(r.session, btn('exam:train:9'), c);
  assert.equal(r.outgoing[0].text, T.staleButton);
  assert.deepEqual(r.effects, []);
});

// ------------------------------------------------------------ await_list

test('await_list prompt: list by message or public link, chat files not accepted, quota note', () => {
  const r = run(run(null, cmd('exam')).session, btn(BTN.course(0)));
  assert.equal(r.session.step, 'await_list');
  const t = r.outgoing[0].text;
  assert.match(t, /Курс А/);
  assert.match(t, /сообщением/);
  assert.match(t, /публичной ссылкой/);
  assert.match(t, /Файлы прямо в чат не принимаю/);
  assert.match(t, /спишется 1 лекция/);
  assert.equal(r.outgoing[0].expect, 'link');
  assertExamButtons(r);
});

test('quota note says nothing is spent with an exam grant', () => {
  const c = ctx({ has_exam_grant: true });
  const r = run(run(null, cmd('exam'), c).session, btn(BTN.course(0)), c);
  assert.match(r.outgoing[0].text, /не расходуется/);
});

test('text list (3 numbered questions) -> confirm_list with preview, no effects', () => {
  const r = run(toAwaitList(), text(LIST));
  assert.equal(r.session.step, 'confirm_list');
  assert.deepEqual(r.effects, []);
  assert.equal(r.session.data.list.questions.length, 3);
  assert.equal(r.session.data.list.method, 'rules');
  assert.equal(r.session.data.list.source_kind, 'text');
  assert.match(r.outgoing[0].text, /Нашлось вопросов: 3/);
  assert.match(r.outgoing[0].text, /1\. Что такое Фоо\?/);
  assert.match(r.outgoing[0].text, /3\. Назовите виды Квукс\./);
  const ids = allButtons(r).map((b) => b.id);
  assert.deepEqual(ids, ['exam:ok', 'exam:cancel']);
  assertExamButtons(r);
});

test('"1)" style list is accepted too', () => {
  const r = run(toAwaitList(), text('1) Что такое Фоо?\n2) Чем Бар отличается от Баз?'));
  assert.equal(r.session.step, 'confirm_list');
  assert.equal(r.session.data.list.questions.length, 2);
});

test('fewer than 2 questions: hint, still await_list, no LLM call for short input', () => {
  const r = run(toAwaitList(), text('1. Что такое Фоо?'));
  assert.equal(r.session.step, 'await_list');
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.listTooShort);
  assert.match(r.outgoing[0].text, new RegExp(String(LIMITS.exam_list_min_chars)));
  assert.equal(r.session.data.list == null, true);
});

test('a short but valid 2-question list is accepted (below the lecture 2000-char floor)', () => {
  const short = '1) Что такое Фоо?\n2) Чем Бар отличается от Баз?';
  assert.ok([...short].length < 200);
  const r = run(toAwaitList(), text(short));
  assert.equal(r.session.step, 'confirm_list');
  assert.deepEqual(r.effects, []);
  assert.equal(r.session.data.list.questions.length, 2);
});

test('a 300-char numbered list is accepted and does not use the lecture text floor', () => {
  const q = 'Что такое Фоо и как это связано с Бар в контексте Баз?';
  const body = `1. ${q}\n2. ${q}\n3. ${q}\n4. ${q}`;
  const chars = [...body].length;
  assert.ok(chars >= 200 && chars <= 400, chars);
  assert.ok(chars < LIMITS.text_min_chars);
  const r = run(toAwaitList(), text(body));
  assert.equal(r.session.step, 'confirm_list');
  assert.deepEqual(r.effects, []);
  assert.equal(r.session.data.list.questions.length, 4);
});

test('chat file in await_list is refused (lecture style), session unchanged, no effects', () => {
  const before = toAwaitList();
  const r = run(before, file({ name: 'questions.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 4000 }));
  assert.equal(r.session.step, 'await_list');
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.chatFilesDisabled);
  assert.match(r.outgoing[0].text, /Файлы через чат пока не принимаю/);
  assert.match(r.outgoing[0].text, /Google Диск или Яндекс Диск/);
  // same wording as the lecture intake
  assert.equal(r.outgoing[0].text, lecture.T.chatFilesDisabled.replace('текст лекции', 'список вопросов'));
  assertSafeText(allText(r), 'chat file');
});

test('chat file stays refused even if ctx claims chat_files_enabled (never enabled here)', () => {
  const r = run(toAwaitList(), file({ name: 'q.txt', mime: 'text/plain', kind: 'document', size_bytes: 100 }), ctx({ chat_files_enabled: true }));
  assert.equal(r.outgoing[0].text, T.chatFilesDisabled);
  assert.deepEqual(r.effects, []);
  assert.equal(r.session.step, 'await_list');
});

test('very long list text is refused', () => {
  const big = `1. ${'вопрос '.repeat(4000)}\n2. ещё вопрос`;
  const r = run(toAwaitList(), text(big));
  assert.equal(r.outgoing[0].text, T.listTooLong);
  assert.equal(r.session.step, 'await_list');
});

test('too many questions is refused with a hint', () => {
  const lines = Array.from({ length: 151 }, (_, i) => `${i + 1}. Вопрос номер ${i + 1}`).join('\n');
  const r = run(toAwaitList(), text(lines));
  assert.equal(r.outgoing[0].text, T.tooMany);
  assert.equal(r.session.step, 'await_list');
});

// -------------------------------------------------- list by public link

test('list by link: probe -> extract -> confirm_list; the link is never echoed', () => {
  let r = run(toAwaitList(), text(`вот список ${YA_LINK}`));
  assert.equal(r.effects.length, 1);
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].purpose, 'list');
  assert.equal(r.effects[0].source_kind, 'yandex_public');
  assert.equal(r.session.data.pending, 'probe_list');
  assert.equal(r.session.step, 'await_list');
  assertSafeText(allText(r), 'probe');

  r = onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'Вопросы.pdf', size_bytes: 20000, pages: 2 }, ctx());
  assert.equal(r.effects[0].type, 'extract_text');
  assert.equal(r.effects[0].purpose, 'list');
  assert.equal(r.effects[0].resolved_kind, 'pdf');
  assert.equal(r.session.data.pending, 'extract_list');

  r = onEffectResult(r.session, { type: 'extract_text', ok: true, text: LIST, chars: LIST.length, pages: 2, resolved_kind: 'pdf' }, ctx());
  assert.equal(r.session.step, 'confirm_list');
  assert.equal(r.session.data.list.source_kind, 'link');
  assert.equal(r.session.data.list.name, 'Вопросы.pdf');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.session.data.list.questions.length, 3);
  assertSafeText(allText(r), 'confirm');
});

test('list by link: a media file is refused, not_public maps to the lecture text', () => {
  let r = run(toAwaitList(), text(YA_LINK));
  const probing = r.session;
  r = onEffectResult(probing, { type: 'probe_source', ok: true, name: 'a.mp3', size_bytes: 1000, duration_sec: 60 }, ctx());
  assert.equal(r.session.step, 'await_list');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.outgoing[0].text, errorText('list_not_doc'));

  r = onEffectResult(probing, { type: 'probe_source', ok: false, error: 'not_public' }, ctx());
  assert.equal(r.outgoing[0].text, lecture.ERROR_TEXTS.not_public);
  assert.equal(r.session.step, 'await_list');
});

test('list by link: unsupported link / folder / sheets give distinct errors, no effects', () => {
  const sheets = run(toAwaitList(), text('https://docs.google.com/spreadsheets/d/AbCdEfGhIjKlMn/edit'));
  assert.deepEqual(sheets.effects, []);
  assert.equal(sheets.outgoing[0].text, errorText('unsupported_format'));
  const folder = run(toAwaitList(), text('https://drive.google.com/drive/folders/AbCdEfGhIjKlMn'));
  assert.equal(folder.outgoing[0].text, errorText('folder'));
  const http = run(toAwaitList(), text('http://files.example.org/list-xyz.pdf'));
  assert.equal(http.outgoing[0].text, errorText('unsupported_link'));
  assertSafeText(allText(http), 'http');
});

test('list by link: extract failures and an empty / oversize extract', () => {
  const probing = run(toAwaitList(), text(YA_LINK)).session;
  const extracting = onEffectResult(probing, { type: 'probe_source', ok: true, resolved_kind: 'docx', size_bytes: 5000 }, ctx()).session;
  let r = onEffectResult(extracting, { type: 'extract_text', ok: false, error: 'pdf_scanned' }, ctx());
  assert.equal(r.outgoing[0].text, errorText('pdf_scanned'));
  assert.doesNotMatch(r.outgoing[0].text, /лекци/);
  assert.equal(r.session.step, 'await_list');
  r = onEffectResult(extracting, { type: 'extract_text', ok: true, text: '   ' }, ctx());
  assert.equal(r.outgoing[0].text, errorText('text_too_short'));
  r = onEffectResult(extracting, { type: 'extract_text', ok: true, text: 'а'.repeat(70000) }, ctx());
  assert.equal(r.outgoing[0].text, errorText('too_long_text'));
});

test('list by link: text that has no list in it -> hint (short) after extract', () => {
  const probing = run(toAwaitList(), text(YA_LINK)).session;
  const extracting = onEffectResult(probing, { type: 'probe_source', ok: true, resolved_kind: 'text', size_bytes: 100 }, ctx()).session;
  const r = onEffectResult(extracting, { type: 'extract_text', ok: true, text: 'Всего одна строка.' }, ctx());
  assert.equal(r.session.step, 'await_list');
  assert.equal(r.outgoing[0].text, T.listTooShort);
});

test('a message with a link AND a numbered list uses the list text', () => {
  const r = run(toAwaitList(), text(`${LIST}\nИсточник: ${YA_LINK}`));
  assert.equal(r.session.step, 'confirm_list');
  assert.deepEqual(r.effects, []);
});

test('several links: first one is used, extras mentioned', () => {
  const r = run(toAwaitList(), text(`${YA_LINK} ${YA_LINK2}`));
  assert.equal(r.effects[0].type, 'probe_source');
  assert.match(allText(r), /несколько ссылок/);
  assertSafeText(allText(r), 'multi');
});

// -------------------------------------------------- LLM assist (parse_list)

test('messy inline list -> parse_list effect; LLM result goes to confirm_list (method llm)', () => {
  const inline = '1. Что такое Фоо? 2. Чем Бар отличается от Баз? 3. Назовите виды Квукс и приведите пример';
  let r = run(toAwaitList(), text(inline));
  assert.equal(r.effects.length, 1);
  assert.equal(r.effects[0].type, 'parse_list');
  assert.equal(r.effects[0].source_kind, 'text');
  assert.equal(r.effects[0].text, inline);
  assert.equal(r.session.data.pending, 'parse');
  assert.ok(r.session.data.rules.ok);

  // events during the call are ignored
  const same = run(r.session, text('ещё что-то'));
  assert.deepEqual(same.outgoing, []);
  assert.deepEqual(same.effects, []);

  r = onEffectResult(r.session, { type: 'parse_list', ok: true, questions: ['Что такое Фоо?', { text: 'Чем Бар отличается от Баз?' }, 'x', 'Назовите виды Квукс'] }, ctx());
  assert.equal(r.session.step, 'confirm_list');
  assert.equal(r.session.data.list.method, 'llm');
  assert.deepEqual(r.session.data.list.questions.map((q) => q.ordinal), [1, 2, 3]);
  assert.match(r.outgoing[0].text, /разобран автоматически/);
});

test('LLM failure falls back to the rules result when it was usable', () => {
  const inline = '1. Что такое Фоо? 2. Чем Бар отличается от Баз? 3. Назовите виды Квукс и приведите пример';
  let r = run(toAwaitList(), text(inline));
  r = onEffectResult(r.session, { type: 'parse_list', ok: false, error: 'internal' }, ctx());
  assert.equal(r.session.step, 'confirm_list');
  assert.equal(r.session.data.list.method, 'rules');
  assert.equal(r.session.data.list.questions.length, 3);
});

test('non-list blob: parse_list; if the LLM finds <2 questions -> list not recognized', () => {
  const blob = 'Фоо и Бар связаны через Баз, а Квукс объясняет почему так. '.repeat(5);
  let r = run(toAwaitList(), text(blob));
  assert.equal(r.effects[0].type, 'parse_list');
  assert.equal(r.session.data.rules, null);
  r = onEffectResult(r.session, { type: 'parse_list', ok: true, questions: ['Только один вопрос про Фоо?'] }, ctx());
  assert.equal(r.session.step, 'await_list');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.outgoing[0].text, T.listNotRecognized);
});

test('LLM result is ignored when nothing is pending (stray)', () => {
  const r = onEffectResult(toAwaitList(), { type: 'parse_list', ok: true, questions: ['aaaaaa', 'bbbbbb'] }, ctx());
  assert.deepEqual(r.outgoing, []);
  assert.equal(r.session.step, 'await_list');
});

// -------------------------------------------------- confirm_list / sources

test('confirm_list: ok -> await_sources; pressing buttons is the only path, text replaces the list', () => {
  const s = toConfirmList();
  const nag = run(s, btn('exam:go'));
  assert.equal(nag.outgoing[0].text, T.staleButton);
  assert.equal(nag.session.step, 'confirm_list');

  const replaced = run(s, text('1) Что такое Квукс?\n2) Чем Фоо отличается от Бара?'));
  assert.equal(replaced.session.step, 'confirm_list');
  assert.equal(replaced.session.data.list.questions.length, 2);

  const r = run(s, btn(BTN.OK));
  assert.equal(r.session.step, 'await_sources');
  assert.match(r.outgoing[0].text, /Список принят: 3 вопроса/);
  assert.deepEqual(allButtons(r).map((b) => b.id), ['exam:skip_src', 'exam:cancel']);
  assert.match(r.outgoing[0].text, /Файлы прямо в чат не принимаю/);
  assertExamButtons(r);
});

test('await_sources: chat file refused (no state change)', () => {
  const s = toAwaitSources();
  const r = run(s, file({ name: 'kb.pdf', mime: 'application/pdf', size_bytes: 1000 }));
  assert.equal(r.session.step, 'await_sources');
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.chatFilesDisabledKb);
  assertExamButtons(r);
});

test('await_sources: text without a link -> hint', () => {
  const r = run(toAwaitSources(), text('просто текст'));
  assert.equal(r.outgoing[0].text, T.needSourceLink);
  assert.deepEqual(r.effects, []);
});

test('await_sources: link -> probe -> added (doc kinds only); dup / media / limit handled', () => {
  const c = ctx();
  let r = run(toAwaitSources(c), text(YA_LINK), c);
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].purpose, 'kb');
  assert.equal(r.session.data.pending, 'probe_kb');
  const probing = r.session;

  r = onEffectResult(probing, { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'Материал.pdf', size_bytes: 1e6, pages: 10 }, c);
  assert.equal(r.session.step, 'await_sources');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.session.data.sources.length, 1);
  assert.equal(r.session.data.sources[0].resolved_kind, 'pdf');
  assert.match(r.outgoing[0].text, /1 из 3/);
  assert.deepEqual(allButtons(r).map((b) => b.id), ['exam:go', 'exam:cancel']);
  assertSafeText(allText(r), 'kb added');

  // same link again
  const dup = run(r.session, text(YA_LINK), c);
  assert.equal(dup.outgoing[0].text, T.sourceDup);
  assert.deepEqual(dup.effects, []);

  // media is refused
  const media = onEffectResult(probing, { type: 'probe_source', ok: true, name: 'v.mp4', size_bytes: 100, duration_sec: 30 }, c);
  assert.equal(media.outgoing[0].text, errorText('kb_not_doc'));
  assert.equal(media.session.data.sources.length, 0);

  // too big
  const big = onEffectResult(probing, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: LIMITS.doc_link_max_bytes + 1 }, c);
  assert.equal(big.outgoing[0].text, errorText('too_large'));

  // limit of extra files
  let s = r.session;
  s = { ...s, data: { ...s.data, sources: Array.from({ length: MAX_SOURCES }, (_, i) => ({ kind: 'yandex_public', url: `https://yadi.sk/i/Key${i}abcdef`, name: null, resolved_kind: 'pdf', size_bytes: 1 })) } };
  const full = run(s, text(YA_LINK2), c);
  assert.equal(full.outgoing[0].text, T.sourcesFull);
  assert.deepEqual(full.effects, []);
});

test('skip_src -> create_exam_set effect with the questions; no sources, no attach', () => {
  const c = ctx();
  const r = run(toAwaitSources(c), btn(BTN.SKIP_SRC), c);
  assert.equal(r.session.step, 'confirm_prepare');
  assert.equal(r.session.data.pending, 'create_set');
  assert.equal(r.effects.length, 1);
  const e = r.effects[0];
  assert.equal(e.type, 'create_exam_set');
  assert.equal(e.course_id, COURSES[0].id);
  assert.equal(e.questions.length, 3);
  assert.deepEqual(e.questions[0], { ordinal: 1, text: 'Что такое Фоо?' });
  assert.equal(e.list_method, 'rules');
  assert.equal(e.list_source_kind, 'text');
  // a double tap while creating is ignored
  const dbl = run(r.session, btn(BTN.GO), c);
  assert.deepEqual(dbl.effects, []);
  assert.deepEqual(dbl.outgoing, []);
});

test('confirm_prepare card: course, counts, quota; go -> confirm_exam_set -> queued', () => {
  const c = ctx();
  let r = toConfirmPrepare(c);
  const card = r.outgoing[0].text;
  assert.match(card, /Курс: «Курс А»/);
  assert.match(card, /Вопросов в списке: 3/);
  assert.match(card, /Дополнительных материалов: 0/);
  assert.match(card, /спишется 1 лекция/);
  assert.match(card, /Осталось лекций в квоте: 2/);
  assert.deepEqual(allButtons(r).map((b) => b.id), ['exam:go', 'exam:cancel']);
  assertExamButtons(r);

  r = run(r.session, btn(BTN.GO), c);
  assert.deepEqual(r.effects, [{ type: 'confirm_exam_set', exam_set_id: 'set-new' }]);
  assert.equal(r.session.data.pending, 'confirm');
  const dbl = run(r.session, btn(BTN.GO), c);
  assert.deepEqual(dbl.effects, []);

  r = onEffectResult(r.session, { type: 'confirm_exam_set', ok: true, queue_position: 1 }, c);
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /поставлен в подготовку/);
  assert.match(r.outgoing[0].text, /Перед вами: 1/);
  assert.match(r.outgoing[0].text, /Квота спишется, только если подготовка завершится успешно/);
});

test('exam grant: the card says the lecture quota is not spent', () => {
  const c = ctx({ has_exam_grant: true });
  const r = toConfirmPrepare(c);
  assert.match(r.outgoing[0].text, /Квота лекций не расходуется/);
  assert.doesNotMatch(r.outgoing[0].text, /спишется/);
});

test('sources: create_exam_set -> one attach_source per file -> card after the last result', () => {
  const c = ctx();
  const probing = run(toAwaitSources(c), text(YA_LINK), c).session;
  let s = onEffectResult(probing, { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'Материал.pdf', size_bytes: 1000 }, c).session;
  const probing2 = run(s, text(YA_LINK2), c).session;
  s = onEffectResult(probing2, { type: 'probe_source', ok: true, resolved_kind: 'docx', name: 'Конспект.docx', size_bytes: 2000 }, c).session;
  assert.equal(s.data.sources.length, 2);

  let r = run(s, btn(BTN.GO), c);
  assert.equal(r.effects[0].type, 'create_exam_set');
  r = onEffectResult(r.session, { type: 'create_exam_set', ok: true, exam_set_id: 'set-new', quota_remaining: 2 }, c);
  assert.deepEqual(r.outgoing, []);
  assert.equal(r.effects.length, 2);
  assert.ok(r.effects.every((e) => e.type === 'attach_source' && e.exam_set_id === 'set-new'));
  assert.deepEqual(r.effects.map((e) => e.resolved_kind), ['pdf', 'docx']);
  assert.equal(r.session.data.pending, 'attach');

  // buttons are ignored while attaching
  assert.deepEqual(run(r.session, btn(BTN.GO), c).effects, []);

  r = onEffectResult(r.session, { type: 'attach_source', ok: true, exam_set_id: 'set-new' }, c);
  assert.deepEqual(r.outgoing, []);
  r = onEffectResult(r.session, { type: 'attach_source', ok: false, exam_set_id: 'set-new', error: 'download_failed' }, c);
  assert.equal(r.session.data.pending, null);
  assert.match(r.outgoing[0].text, /Дополнительных материалов: 1/);
  assert.match(r.outgoing[0].text, /Не удалось добавить материалов: 1/);
  assertSafeText(allText(r), 'prepare card');
});

test('create_exam_set failures: no_quota ends the flow; internal error returns to sources', () => {
  const c = ctx();
  const creating = run(toAwaitSources(c), btn(BTN.SKIP_SRC), c).session;
  let r = onEffectResult(creating, { type: 'create_exam_set', ok: false, error: 'no_quota' }, c);
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /квоте закончились/);
  r = onEffectResult(creating, { type: 'create_exam_set', ok: false, error: 'busy_user' }, c);
  assert.equal(r.session, null);
  r = onEffectResult(creating, { type: 'create_exam_set', ok: false, error: 'db_down' }, c);
  assert.equal(r.session.step, 'await_sources');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.outgoing[0].text, errorText('internal'));
});

test('confirm_exam_set failure: user told, draft released (except bad_state)', () => {
  const c = ctx();
  const ready = toConfirmPrepare(c);
  const confirming = run(ready.session, btn(BTN.GO), c).session;
  let r = onEffectResult(confirming, { type: 'confirm_exam_set', ok: false, reason: 'no_quota' }, c);
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /квоте закончились/);
  assert.deepEqual(r.effects, [{ type: 'cancel_exam', exam_set_id: 'set-new', notify: false }]);
  r = onEffectResult(confirming, { type: 'confirm_exam_set', ok: false, reason: 'bad_state' }, c);
  assert.deepEqual(r.effects, []);
});

// ------------------------------------------------------------ cancel & lifecycle

test('cancel button / command mid-flow clears the session; a draft set is released', () => {
  const c = ctx();
  let r = run(toAwaitList(c), btn(BTN.CANCEL), c);
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.cancelled);

  const prepare = toConfirmPrepare(c).session;
  r = run(prepare, cmd('cancel'), c);
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, [{ type: 'cancel_exam', exam_set_id: 'set-new', notify: false }]);
});

test('/cancel without a session: collecting set is cancelled with a notice, preparing is not', () => {
  const q = run(null, cmd('cancel'), ctx({ active_exam_set: { exam_set_id: 'e9', status: 'collecting' } }));
  assert.deepEqual(q.effects, [{ type: 'cancel_exam', exam_set_id: 'e9', notify: true }]);
  const p = run(null, cmd('cancel'), ctx({ active_exam_set: { exam_set_id: 'e9', status: 'preparing' } }));
  assert.equal(p.outgoing[0].text, T.cannotCancelProcessing);
  assert.deepEqual(p.effects, []);
  const none = run(null, cmd('cancel'));
  assert.equal(none.outgoing[0].text, T.nothingToCancel);
  const note = onEffectResult(null, { type: 'cancel_exam', ok: true, notify: true }, ctx({ to: { channel: 'telegram', external_chat_id: '111' } }));
  assert.equal(note.outgoing[0].text, T.cancelExamOk);
  const no = onEffectResult(null, { type: 'cancel_exam', ok: false, notify: true }, ctx({ to: { channel: 'telegram', external_chat_id: '111' } }));
  assert.equal(no.outgoing[0].text, T.cancelExamNo);
});

test('a set created after the user cancelled is released (stray create result)', () => {
  const creating = run(toAwaitSources(), btn(BTN.SKIP_SRC)).session;
  const cancelled = run(creating, cmd('cancel'));
  assert.equal(cancelled.session, null);
  const r = onEffectResult(null, { type: 'create_exam_set', ok: true, exam_set_id: 'late-set' }, ctx());
  assert.deepEqual(r.effects, [{ type: 'cancel_exam', exam_set_id: 'late-set', notify: false }]);
});

test('/exam_status: effect when the set is unknown, text when ctx has it', () => {
  const r = run(null, cmd('exam_status'), ctx({ active_exam_set: undefined }));
  assert.deepEqual(r.effects, [{ type: 'show_exam_status' }]);
  const t = run(null, cmd('exam_status'), ctx({ active_exam_set: { exam_set_id: 'e', status: 'preparing', queue_position: 0 } }));
  assert.match(t.outgoing[0].text, /готовится/);
  assert.match(t.outgoing[0].text, /Отменить уже нельзя/);
  const none = run(null, cmd('exam_status'), ctx());
  assert.equal(none.outgoing[0].text, T.statusNone);
});

test('expired session: text gets a notice, a new /exam restarts and releases the draft', () => {
  const c = ctx();
  const prepare = toConfirmPrepare(c).session;
  const later = ctx({ now: NOW + (LIMITS.session_ttl_min + 1) * 60000 });
  const text1 = run(prepare, text('привет'), later);
  assert.equal(text1.session, null);
  assert.equal(text1.outgoing[0].text, T.sessionExpired);
  assert.deepEqual(text1.effects, [{ type: 'cancel_exam', exam_set_id: 'set-new', notify: false }]);
  const restart = run(prepare, cmd('exam'), later);
  assert.equal(restart.session.step, 'pick_course');
  assert.equal(restart.effects[0].type, 'cancel_exam');
});

test('no session: text / button get a gentle prompt', () => {
  assert.equal(run(null, text('привет')).outgoing[0].text, T.noSession);
  assert.equal(run(null, btn(BTN.OK)).outgoing[0].text, T.staleButton);
});

test('webhook retry of the same event is a no-op', () => {
  const first = run(null, cmd('exam'));
  const again = step(first.session, { ...cmd('exam'), event_id: first.session.last_event_id });
  assert.deepEqual(again.outgoing, []);
  assert.deepEqual(again.effects, []);
  assert.equal(again.session, first.session);
});

test('text during pick_course reminds to use buttons; unknown command is polite', () => {
  const s = run(null, cmd('exam')).session;
  const r = run(s, text('привет'));
  assert.equal(r.outgoing[0].text, T.pressButtons);
  assertExamButtons(r);
  assert.equal(run(s, cmd('foo')).outgoing[0].text, T.unknownCommand);
});

test('foreign (lecture intake) session is never touched', () => {
  const lec = lecture.step(null, cmd('new'), ctx({ active_request: null }));
  assert.equal(lec.session.step, 'pick_course');
  assert.equal(isExamSession(lec.session), false);
  const r = run(lec.session, cmd('exam'));
  assert.equal(r.session, lec.session);
  assert.equal(r.outgoing[0].text, T.otherFlow);
  assert.deepEqual(r.effects, []);
  const quiet = run(lec.session, btn('exam:cancel'));
  assert.equal(quiet.session, lec.session);
  assert.deepEqual(quiet.outgoing, []);
  // expired foreign row is replaced
  const later = ctx({ now: NOW + (LIMITS.session_ttl_min + 1) * 60000 });
  const fresh = run(lec.session, cmd('exam'), later);
  assert.equal(isExamSession(fresh.session), true);
});

test('flow tag and prefix: every id emitted anywhere in the flow is exam: and <= 48 bytes', () => {
  const c = ctx({ exam_sets_ready: READY });
  const steps = [];
  let r = run(null, cmd('exam'), c);
  steps.push(r);
  r = run(r.session, btn(BTN.NEW), c);
  steps.push(r);
  r = run(r.session, btn(BTN.course(0)), c);
  steps.push(r);
  r = run(r.session, text(LIST), c);
  steps.push(r);
  r = run(r.session, btn(BTN.OK), c);
  steps.push(r);
  const probing = run(r.session, text(YA_LINK), c);
  const added = onEffectResult(probing.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'M.pdf', size_bytes: 10 }, c);
  steps.push(added);
  r = run(added.session, btn(BTN.GO), c);
  r = onEffectResult(r.session, { type: 'create_exam_set', ok: true, exam_set_id: 'set-x' }, c);
  r = onEffectResult(r.session, { type: 'attach_source', ok: true, exam_set_id: 'set-x' }, c);
  steps.push(r);
  for (const s of steps) {
    assertExamButtons(s);
    for (const m of s.outgoing) assertSafeText(m.text, 'flow');
    if (s.session) assert.equal(s.session.data.flow, 'exam');
  }
  assert.ok(steps.some((s) => allButtons(s).length));
});

// ------------------------------------------------------------ notifications

test('renderExamNotification: ready / failed / expired; no links, no HTML', () => {
  const ready = renderExamNotification('exam_ready', { title: 'Набор <один> https://example.com/x', item_count: 12, quota_remaining: 1 });
  assert.match(ready, /готов: 12 вопросов/);
  assert.match(ready, /«Экзамен» внизу/);
  assert.match(ready, /Осталось лекций в квоте: 1/);
  assertSafeText(ready, 'ready');
  const clamped = renderExamNotification('exam_ready', { title: 'x', item_count: 2, quota_remaining: -1 });
  assert.match(clamped, /Осталось лекций в квоте: 0/);
  assert.doesNotMatch(clamped, /-/);

  assert.match(renderExamNotification('exam_ready', { item_count: 1 }), /1 вопрос\./);
  const failed = renderExamNotification('exam_failed', { title: 'Набор', error_code: 'budget' });
  assert.match(failed, /Квота не списана/);
  assert.match(failed, /месячный лимит/);
  assert.match(renderExamNotification('exam_failed', {}), /что-то пошло не так/);
  assert.match(renderExamNotification('exam_expired'), /Квота не списана/);
  assert.throws(() => renderExamNotification('nope'), { code: 'unknown_notification_kind' });
});

test('errorText: shared link errors come from the lecture intake, unknown code falls back', () => {
  assert.equal(errorText('not_public'), lecture.ERROR_TEXTS.not_public);
  assert.equal(errorText('unsupported_link'), lecture.ERROR_TEXTS.unsupported_link);
  assert.equal(errorText('whatever'), errorText('pipeline_failed'));
  assert.match(errorText('pipeline_failed'), /набор/);
});

test('/stop mid-flow is the same as /cancel: session cleared, draft released', () => {
  const c = ctx();
  const prepare = toConfirmPrepare(c).session;
  const r = run(prepare, cmd('stop'), c);
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, [{ type: 'cancel_exam', exam_set_id: 'set-new', notify: false }]);
  assert.equal(r.outgoing[0].text, T.cancelled);
});

test('training scratch (data.train) is dropped so /exam can start', () => {
  const scratch = {
    step: 'pick_action',
    data: { train: true, title: 'Набор тест' },
    expires_at: new Date(NOW + 3600000).toISOString(),
  };
  assert.equal(isExamSession(scratch), false);
  const r = run(scratch, cmd('exam'), ctx({ exam_sets_ready: READY }));
  assert.equal(isExamSession(r.session), true);
  assert.ok(r.outgoing.length);
  assert.notEqual(r.outgoing[0].text, T.otherFlow);
});
