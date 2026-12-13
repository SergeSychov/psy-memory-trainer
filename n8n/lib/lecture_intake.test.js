'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS } = require('./source_links');
const { validateOutgoing, utf8Bytes } = require('./channel_core');
const {
  STEPS,
  BTN,
  T,
  ERROR_TEXTS,
  CONFIRM_FAIL_TEXTS,
  DOC_EXT,
  fileClass,
  step,
  onEffectResult,
  renderNotification,
  errorText,
  parseButton,
  confirmationText,
  sanitizeText,
  formatSize,
  formatDuration,
} = require('./lecture_intake');

const NOW = Date.parse('2026-11-28T10:00:00Z');
const SECRET_URL = 'https://example.com/secret-path-xyz/lecture.mp4?token=abc123';
const COURSES = [
  { id: '00000000-0000-0000-0000-000000000001', title: 'Курс А' },
  { id: '00000000-0000-0000-0000-000000000002', title: 'Курс Б' },
];

let seq = 0;
function ev(kind, extra) {
  seq += 1;
  return {
    channel: 'telegram',
    external_user_id: '111',
    external_chat_id: '111',
    event_id: `e${seq}`,
    kind,
    ...extra,
  };
}
const cmd = (command) => ev('command', { command });
const text = (t) => ev('text', { text: t });
const btn = (id) => ev('button', { button_id: id });
const file = (f) => ev('file', { file: { ref: 'ref1', kind: 'audio', ...f } });

function ctx(extra) {
  return { now: NOW, courses: COURSES, quota_remaining: 2, active_request: null, ...extra };
}

/** Chat files are on by default now; kept explicit for the upload-path tests. */
function ctxFiles(extra) {
  return ctx({ chat_files_enabled: true, ...extra });
}

/** Context with chat files switched off (the old behaviour; still supported by the reducer). */
function ctxNoFiles(extra) {
  return ctx({ chat_files_enabled: false, ...extra });
}

function runFiles(session, event, c) {
  return run(session, event, c || ctxFiles());
}

function allText(res) {
  return res.outgoing.map((m) => m.text).join('\n');
}

function assertSafeText(str, label) {
  assert.ok(!/<\/?[a-z][^>]*>/i.test(str), `HTML in ${label}`);
  assert.ok(!/https?:\/\//i.test(str), `URL in ${label}`);
  assert.ok(!str.includes('secret-path-xyz'), `user URL echoed in ${label}`);
  assert.ok(!str.includes('abc123'), `user URL token echoed in ${label}`);
}

/** Apply a reducer result and return the next session. */
function run(session, event, c) {
  const res = step(session, event, c || ctx());
  return res;
}

/** Drive a flow up to await_source with an existing course. */
function toAwaitSource() {
  let r = run(null, cmd('new'));
  r = run(r.session, btn(BTN.course(0)));
  return r.session;
}

/** Drive up to the confirm step through a Yandex link. */
function toConfirm(quota = 2) {
  let session = toAwaitSource();
  let r = run(session, text('https://yadi.sk/i/AbCdEf123_-x'));
  assert.equal(r.effects[0].type, 'probe_source');
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, name: 'lecture.mp4', size_bytes: 52428800, duration_sec: 4500 }, ctx({ quota_remaining: quota }));
  assert.equal(r.effects[0].type, 'create_request');
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'req-1', quota_remaining: quota }, ctx());
  return r;
}

// ------------------------------------------------------------ /new

test('/new with courses: pick_course session, course buttons with new: prefix, <=48 bytes', () => {
  const r = run(null, cmd('new'));
  assert.equal(r.session.step, 'pick_course');
  assert.ok(STEPS.includes(r.session.step));
  assert.equal(r.session.data.courses.length, 2);
  assert.equal(r.outgoing.length, 1);
  assert.deepEqual(r.effects, []);
  const ids = r.outgoing[0].buttons.flat().map((b) => b.id);
  assert.ok(ids.includes('new:course:0') && ids.includes('new:course:1') && ids.includes('new:newcourse') && ids.includes('new:cancel'));
  for (const id of ids) {
    assert.ok(id.startsWith('new:'));
    assert.ok(utf8Bytes(id) <= 48);
  }
  assert.doesNotThrow(() => validateOutgoing(r.outgoing[0]));
  assert.equal(r.outgoing[0].to.external_chat_id, '111');
  assert.ok(r.session.expires_at);
  assert.equal(Date.parse(r.session.expires_at), NOW + LIMITS.session_ttl_min * 60000);
});

test('/new strips the bot suffix and works for any channel', () => {
  const r = step(null, { ...cmd('/new@PsyBot'), channel: 'max' }, ctx());
  assert.equal(r.session.step, 'pick_course');
  assert.equal(r.outgoing[0].to.channel, 'max');
});

test('/new without courses goes straight to new_course_title', () => {
  const r = run(null, cmd('new'), ctx({ courses: [] }));
  assert.equal(r.session.step, 'new_course_title');
  assert.match(r.outgoing[0].text, /назвать/);
  assert.equal(r.outgoing[0].expect, 'text');
});

test('course list is paged: <=6 rows, <=2 per row, navigation works', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `id-${i}`, title: `Курс ${i}` }));
  let r = run(null, cmd('new'), ctx({ courses: many }));
  let rows = r.outgoing[0].buttons;
  assert.ok(rows.length <= 6);
  assert.ok(rows.flat().some((b) => b.id === 'new:page:4'));
  assert.ok(!rows.flat().some((b) => b.label.includes('Назад')));
  r = run(r.session, btn('new:page:4'), ctx({ courses: many }));
  rows = r.outgoing[0].buttons;
  assert.ok(rows.length <= 6);
  assert.ok(rows.flat().some((b) => b.id === 'new:course:4'));
  assert.ok(rows.flat().some((b) => b.id === 'new:page:0'));
  assert.ok(rows.flat().some((b) => b.id === 'new:page:8'));
  r = run(r.session, btn('new:page:99999'));
  assert.doesNotThrow(() => validateOutgoing(r.outgoing[0]));
});

test('long course title is shortened to the 40-char label limit', () => {
  const r = run(null, cmd('new'), ctx({ courses: [{ id: 'x', title: 'Я'.repeat(80) }] }));
  assert.doesNotThrow(() => validateOutgoing(r.outgoing[0]));
});

test('quota 0 -> refusal, no session, no effects', () => {
  const r = run(null, cmd('new'), ctx({ quota_remaining: 0 }));
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /закончились/);
});

test('unlimited quota (null) is allowed to start', () => {
  const r = run(null, cmd('new'), ctx({ quota_remaining: null }));
  assert.equal(r.session.step, 'pick_course');
});

test('active request already exists -> status instead of a new dialog', () => {
  const r = run(null, cmd('new'), ctx({ active_request: { request_id: 'r1', status: 'queued', queue_position: 2 } }));
  assert.equal(r.session, null);
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /в очереди/);
  assert.match(allText(r), /Перед вами: 2/);
  const p = run(null, cmd('new'), ctx({ active_request: { request_id: 'r1', status: 'processing' } }));
  assert.match(allText(p), /обрабатывается/);
  assert.equal(p.session, null);
});

test('/new restarts an open dialog and releases its old request', () => {
  const confirm = toConfirm();
  const r = step(confirm.session, cmd('new'), ctx());
  assert.equal(r.session.step, 'pick_course');
  assert.deepEqual(r.effects, [{ type: 'cancel_request', request_id: 'req-1', notify: false }]);
});

// --------------------------------------------------------- course choice

test('pick existing course -> await_source with the source prompt', () => {
  const r0 = run(null, cmd('new'));
  const r = run(r0.session, btn('new:course:1'));
  assert.equal(r.session.step, 'await_source');
  assert.equal(r.session.data.course_id, COURSES[1].id);
  assert.match(r.outgoing[0].text, /Курс Б/);
  assert.equal(LIMITS.chat_files_enabled, true);
  assert.doesNotMatch(r.outgoing[0].text, /небольшим файлом|\d+\s*КБ/);
  assert.match(r.outgoing[0].text, /ссылкой/);
  assert.match(r.outgoing[0].text, /файл[а-я]* из чата \(до 20 МБ\)/);
  assert.match(r.outgoing[0].text, /голосов/);
  assert.match(r.outgoing[0].text, /сообщением/);
  assert.match(r.outgoing[0].text, /2000/);
  assert.equal(r.outgoing[0].expect, 'link');
});

test('course index out of range -> stale button, session kept', () => {
  const r0 = run(null, cmd('new'));
  const r = run(r0.session, btn('new:course:7'));
  assert.equal(r.session.step, 'pick_course');
  assert.match(r.outgoing[0].text, /устарела/);
});

test('new course: button -> title prompt -> ensure_course -> await_source', () => {
  let r = run(null, cmd('new'));
  r = run(r.session, btn(BTN.NEW_COURSE));
  assert.equal(r.session.step, 'new_course_title');
  r = run(r.session, text('  Моя   новая психология  '));
  assert.equal(r.session.step, 'new_course_title');
  assert.equal(r.session.data.pending, 'ensure_course');
  assert.equal(r.session.data.new_course_title, 'Моя новая психология');
  assert.equal(r.session.data.course_id, null);
  assert.deepEqual(r.effects, [{ type: 'ensure_course', title: 'Моя новая психология' }]);
  assert.deepEqual(r.outgoing, []);
  r = onEffectResult(r.session, { type: 'ensure_course', ok: true, course_id: 'course-new-1' }, ctx());
  assert.equal(r.session.step, 'await_source');
  assert.equal(r.session.data.course_id, 'course-new-1');
  assert.equal(r.session.data.new_course_title, null);
  assert.equal(r.session.data.created_new_course, true);
  assert.match(r.outgoing[0].text, /\(новый\)/);
});

test('course title validation: too short, too long, with link, not text', () => {
  const base = run(run(null, cmd('new')).session, btn(BTN.NEW_COURSE)).session;
  for (const bad of ['а', '   ', 'я'.repeat(LIMITS.course_title_max + 1), `Курс ${SECRET_URL}`, 'курс yadi.sk/i/AbCdEf123']) {
    const r = run(base, text(bad));
    assert.equal(r.session.step, 'new_course_title', bad);
    assert.deepEqual(r.effects, []);
    assertSafeText(allText(r), 'title error');
  }
  const f = run(base, file({ name: 'a.mp3' }));
  assert.equal(f.session.step, 'new_course_title');
});

test('course title: angle brackets are stripped (no HTML injection)', () => {
  const base = run(run(null, cmd('new')).session, btn(BTN.NEW_COURSE)).session;
  const r = run(base, text('Курс <b>жирный</b>'));
  assert.equal(r.session.data.new_course_title, 'Курс bжирный/b');
  assert.equal(r.effects[0].type, 'ensure_course');
  assert.equal(r.effects[0].title, 'Курс bжирный/b');
  assert.ok(!/[<>]/.test(JSON.stringify(r.effects)));
});

test('new course + Drive link via entities: ensure → probe → extract (pdf)', () => {
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const clean = `https://drive.google.com/file/d/${id}/view?usp=sharing`;
  let r = run(null, cmd('new'));
  r = run(r.session, btn(BTN.NEW_COURSE));
  r = run(r.session, text('test_course'));
  assert.equal(r.effects[0].type, 'ensure_course');
  r = onEffectResult(r.session, { type: 'ensure_course', ok: true, course_id: 'c-test' }, ctx());
  assert.equal(r.session.step, 'await_source');
  assert.equal(r.session.data.course_id, 'c-test');
  r = run(r.session, { ...text(`\u200Bсмотри`), link_urls: [clean, clean] });
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].source_kind, 'gdrive_public');
  assert.equal(r.effects[0].url, `https://drive.google.com/file/d/${id}/view`);
  r = onEffectResult(
    r.session,
    { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'lec.pdf', size_bytes: 1004944, mime: 'application/octet-stream' },
    ctx(),
  );
  assert.equal(r.effects[0].type, 'extract_text');
  assert.equal(r.effects[0].kind, 'gdrive_public');
  assert.equal(r.session.data.course_id, 'c-test');
  assert.equal(r.effects[0].url, `https://drive.google.com/file/d/${id}/view`);
});

test('text instead of pressing a button in pick_course -> hint with buttons', () => {
  const r0 = run(null, cmd('new'));
  const r = run(r0.session, text('привет'));
  assert.equal(r.session.step, 'pick_course');
  assert.ok(r.outgoing[0].buttons.length);
});

// ----------------------------------------------------------- links

test('Drive link with ZWSP / entity link_urls still probes in await_source', () => {
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const clean = `https://drive.google.com/file/d/${id}/view?usp=sharing`;
  const dirty = `\u200B${clean}\u00A0`;
  let r = run(toAwaitSource(), text(dirty));
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].source_kind, 'gdrive_public');
  assert.equal(r.effects[0].url, `https://drive.google.com/file/d/${id}/view`);
  r = run(toAwaitSource(), { ...text('смотрите файл'), link_urls: [clean] });
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].url, `https://drive.google.com/file/d/${id}/view`);
});

test('link in await_source -> probe_source effect without «Проверяю ссылку» (avoids card reordering)', () => {
  const r = run(toAwaitSource(), text('вот: https://yadi.sk/i/AbCdEf123_-x спасибо'));
  assert.equal(r.session.step, 'await_source');
  assert.equal(r.session.data.pending, 'probe');
  assert.deepEqual(r.effects, [{ type: 'probe_source', source_kind: 'yandex_public', url: 'https://yadi.sk/i/AbCdEf123_-x', maybe_folder: false }]);
  assert.deepEqual(r.outgoing, []);
  assert.doesNotMatch(allText(r), /Проверяю ссылку/);
  assert.ok(!allText(r).includes('yadi.sk'));
});

test('several links: first is used and the user is told', () => {
  const r = run(toAwaitSource(), text('https://example.com/a.mp4 и https://example.org/b.mp4'));
  assert.equal(r.effects[0].url, 'https://example.com/a.mp4');
  assert.match(allText(r), /несколько ссылок/);
});

test('one Docs link via entity + text is not «несколько ссылок»', () => {
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const a = `https://docs.google.com/document/d/${id}/edit?usp=sharing&rtpof=true&sd=true`;
  const b = `https://docs.google.com/document/d/${id}/edit`;
  const r = run(toAwaitSource(), { ...text(`смотрите ${a}`), link_urls: [a, b, a] });
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.effects[0].url, `https://docs.google.com/document/d/${id}/edit`);
  assert.doesNotMatch(allText(r), /несколько ссылок/);
  assert.doesNotMatch(allText(r), /Проверяю ссылку/);
});

test('unsupported / dangerous links get a human error without echoing the link', () => {
  const s = toAwaitSource();
  for (const bad of [SECRET_URL.replace('https', 'http'), 'https://127.0.0.1/secret-path-xyz?token=abc123', 'https://user:abc123@example.com/secret-path-xyz', 'ftp://example.com/secret-path-xyz']) {
    const r = run(s, text(bad));
    assert.deepEqual(r.effects, [], bad);
    assert.equal(r.session.step, 'await_source');
    assert.ok(!r.session.data.pending);
    assert.match(allText(r), /ссылка не подходит/);
    assertSafeText(allText(r), 'unsupported link');
  }
});

test('short text without link -> hint', () => {
  const r = run(toAwaitSource(), text('просто привет'));
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /Не вижу ссылки/);
  assert.match(allText(r), /2000/);
  const mid = run(toAwaitSource(), text('а'.repeat(500)));
  assert.match(allText(mid), /маловато/);
  assert.match(allText(mid), /500 символов/);
});

test('probe ok -> create_request effect carries url + metadata, course ref, no quota spend', () => {
  let r = run(toAwaitSource(), text('https://disk.yandex.ru/i/AbCdEf123_-x'));
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, name: 'lecture.mp4', size_bytes: 1000, duration_sec: 3600, mime: 'video/mp4' }, ctx());
  assert.equal(r.effects.length, 1);
  const e = r.effects[0];
  assert.equal(e.type, 'create_request');
  assert.equal(e.source_kind, 'yandex_public');
  assert.equal(e.course_id, COURSES[0].id);
  assert.equal(e.new_course_title, null);
  assert.equal(e.source.url, 'https://disk.yandex.ru/i/AbCdEf123_-x');
  assert.equal(e.source.duration_sec, 3600);
  assert.equal(r.session.data.pending, 'create');
});

test('probe errors map to human texts and let the user retry', () => {
  for (const code of ['not_public', 'unsupported_link', 'unsupported_format', 'folder', 'google_doc', 'too_large', 'too_long', 'download_failed']) {
    const s = run(toAwaitSource(), text('https://example.com/a.mp4')).session;
    const r = onEffectResult(s, { type: 'probe_source', ok: false, error: code }, ctx());
    assert.equal(r.session.step, 'await_source');
    assert.equal(r.session.data.pending, null);
    assert.equal(r.outgoing[0].text, ERROR_TEXTS[code]);
    assert.deepEqual(r.effects, []);
  }
  const s = run(toAwaitSource(), text('https://example.com/a.mp4')).session;
  const unknown = onEffectResult(s, { type: 'probe_source', ok: false, error: 'weird_new_code' }, ctx());
  assert.equal(unknown.outgoing[0].text, errorText('pipeline_failed'));
});

test('probe ok but longer than 2h(+60s) or too big -> refused with the right text', () => {
  const s = run(toAwaitSource(), text('https://example.com/a.mp4')).session;
  const long = onEffectResult(s, { type: 'probe_source', ok: true, duration_sec: 7261 }, ctx());
  assert.equal(long.outgoing[0].text, ERROR_TEXTS.too_long);
  assert.deepEqual(long.effects, []);
  const edge = onEffectResult(s, { type: 'probe_source', ok: true, duration_sec: 7260 }, ctx());
  assert.equal(edge.effects[0].type, 'create_request');
  const big = onEffectResult(s, { type: 'probe_source', ok: true, size_bytes: 4 * 1024 ** 3 + 1 }, ctx());
  assert.equal(big.outgoing[0].text, ERROR_TEXTS.too_large);
});

test('probe file name containing a link is sanitised in the card', () => {
  let r = run(toAwaitSource(), text('https://example.com/a.mp4'));
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, name: `<b>${SECRET_URL}</b>.mp4` }, ctx());
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'r' }, ctx());
  assertSafeText(allText(r), 'card');
  assert.ok(!/[<>]/.test(allText(r)));
});

// ----------------------------------------------------------- files

test('chat files switched off in ctx: any chat media refused, no upload effect, await_source kept', () => {
  for (const f of [
    { kind: 'document', name: 'lec.pdf', mime: 'application/pdf', size_bytes: 1000 },
    { kind: 'audio', name: 'lec.mp3', mime: 'audio/mpeg', size_bytes: 1000 },
    { kind: 'video', name: 'lec.mp4', mime: 'video/mp4', size_bytes: 1000 },
    { kind: 'audio', name: 'voice.ogg', mime: 'audio/ogg', size_bytes: 500 }, // Telegram voice → audio in Normalize
    { kind: 'document', name: 'old.doc', mime: 'application/msword', size_bytes: 1000 },
  ]) {
    const r = run(toAwaitSource(), file(f), ctxNoFiles());
    assert.deepEqual(r.effects, [], f.name);
    assert.equal(r.outgoing[0].text, T.chatFilesDisabled, f.name);
    assert.match(r.outgoing[0].text, /Файлы через чат пока не принимаю/);
    assert.match(r.outgoing[0].text, /Google Диск|Яндекс Диск/);
    assert.match(r.outgoing[0].text, /ссылк/);
    assert.match(r.outgoing[0].text, /текст лекции сообщением/);
    assert.equal(r.session.step, 'await_source', f.name);
    assert.equal(r.session.data.pending, null, f.name);
  }
});

test('chat files switched off in ctx: link after file refuse still probes', () => {
  let r = run(toAwaitSource(), file({ kind: 'document', name: 'a.pdf', mime: 'application/pdf', size_bytes: 2000 }), ctxNoFiles());
  assert.equal(r.outgoing[0].text, T.chatFilesDisabled);
  assert.equal(r.session.step, 'await_source');
  r = run(r.session, text('https://yadi.sk/i/AbCdEf123_-x'));
  assert.equal(r.effects[0].type, 'probe_source');
  assert.equal(r.session.step, 'await_source');
  assert.doesNotMatch(allText(r), /Проверяю ссылку/);
});

test('chat file <= chat_file_max_bytes -> upload_inbox effect', () => {
  const r = runFiles(toAwaitSource(), file({ name: 'lec.mp3', mime: 'audio/mpeg', size_bytes: LIMITS.chat_file_max_bytes - 1 }));
  assert.equal(r.session.data.pending, 'upload');
  assert.equal(r.effects[0].type, 'upload_inbox');
  assert.equal(r.effects[0].file.ref, 'ref1');
  assert.equal(r.effects[0].as_text, false);
  const exact = runFiles(toAwaitSource(), file({ size_bytes: LIMITS.chat_file_max_bytes }));
  assert.equal(exact.effects[0].type, 'upload_inbox');
});

test('chat file > chat_file_max_bytes -> Disk link refusal, no effects, no quota side effects', () => {
  const r = runFiles(toAwaitSource(), file({ size_bytes: LIMITS.chat_file_max_bytes + 1 }));
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.fileTooBig);
  assert.match(allText(r), /великоват/);
  assert.match(allText(r), /Google Диск|Яндекс Диск/);
  assert.match(allText(r), /ссылк/);
  assert.ok(!/\d+\s*КБ|\d+\s*МБ/.test(T.fileTooBig), 'refusal text must not hardcode the threshold');
  assert.equal(r.session.step, 'await_source');
});

test('documents: audio/video accepted, text files as text, pdf/docx as document, others refused', () => {
  const doc = (name, mime) => runFiles(toAwaitSource(), file({ kind: 'document', name, mime, size_bytes: 1000 }));
  assert.equal(doc('lec.m4a', 'application/octet-stream').effects[0].as_text, false);
  assert.equal(doc('x.bin', 'video/mp4').effects[0].type, 'upload_inbox');
  assert.equal(doc('notes.txt', 'text/plain').effects[0].as_text, true);
  assert.equal(doc('notes.MD', '').effects[0].as_text, true);
  for (const bad of [doc('old.doc', 'application/msword'), doc('slides.pptx', ''), doc('table.xlsx', ''), doc('blob.bin', 'application/octet-stream')]) {
    assert.deepEqual(bad.effects, []);
    assert.equal(allText(bad), ERROR_TEXTS.unsupported_format);
    assert.match(allText(bad), /\.doc/);
    assert.match(allText(bad), /docx|PDF/i);
    assert.equal(bad.session.step, 'await_source');
  }
});

test('chat .doc / msword refused before upload effect (unsupported_format)', () => {
  for (const f of [
    { kind: 'document', name: 'FACES-III.doc', mime: 'application/msword', size_bytes: 76288 },
    { kind: 'document', name: 'old.doc', mime: 'application/msword', size_bytes: 1000 },
    { kind: 'document', name: 'x.DOC', mime: '', size_bytes: 1000 },
  ]) {
    const r = runFiles(toAwaitSource(), file(f));
    assert.deepEqual(r.effects, []);
    assert.equal(r.outgoing[0].text, ERROR_TEXTS.unsupported_format);
    assert.match(r.outgoing[0].text, /\.doc/);
    assert.match(r.outgoing[0].text, /Google Документ/);
    assert.equal(r.session.step, 'await_source');
  }
});

// ----------------------------------------------------------- step 2c: pdf / docx

const TEXT_BODY = 'Выдуманный синтетический абзац про память. '.repeat(120); // > 2000 chars

test('fileClass: pdf/docx are "document", txt/md "text", audio/video "media", .doc/ppt/xls refused', () => {
  assert.equal(fileClass({ name: 'a.pdf' }), 'document');
  assert.equal(fileClass({ name: 'A.PDF', mime: 'application/octet-stream' }), 'document');
  assert.equal(fileClass({ name: 'noext', mime: 'application/pdf' }), 'document');
  assert.equal(fileClass({ name: 'a.docx' }), 'document');
  assert.equal(fileClass({ name: 'x', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'document');
  assert.equal(fileClass({ name: 'a.txt', mime: 'text/plain' }), 'text');
  assert.equal(fileClass({ name: 'a.md' }), 'text');
  assert.equal(fileClass({ name: 'a.mp3' }), 'media');
  assert.equal(fileClass({ name: 'a', kind: 'video' }), 'media');
  for (const f of [{ name: 'a.doc', mime: 'application/msword' }, { name: 'a.ppt' }, { name: 'a.xlsx' }, { name: 'a.rtf' }, { name: 'a.zip', mime: 'application/zip' }]) {
    assert.equal(fileClass(f), null, f.name);
  }
  assert.deepEqual([...DOC_EXT], ['pdf', 'docx']);
});

test('chat pdf / docx (<= chat_file_max_bytes) -> upload_inbox as a file, never as_text', () => {
  for (const [name, mime, kind] of [
    ['lec.pdf', 'application/pdf', 'pdf'],
    ['lec.pdf', 'application/octet-stream', 'pdf'],
    ['lec.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
    ['LEC.DOCX', '', 'docx'],
  ]) {
    const r = runFiles(toAwaitSource(), file({ kind: 'document', name, mime, size_bytes: 8 * 1024 }));
    assert.equal(r.effects.length, 1, name);
    assert.equal(r.effects[0].type, 'upload_inbox');
    assert.equal(r.effects[0].as_text, false);
    assert.equal(r.effects[0].document, kind);
    assert.equal(r.session.data.pending, 'upload');
    assert.equal(r.session.data.upload_as_text, false);
    assert.equal(r.session.data.upload_doc, kind);
  }
  const exact = runFiles(toAwaitSource(), file({ name: 'a.pdf', size_bytes: LIMITS.chat_file_max_bytes }));
  assert.equal(exact.effects[0].type, 'upload_inbox');
  // media upload effects carry no document marker
  const media = runFiles(toAwaitSource(), file({ name: 'a.mp3', size_bytes: 10 }));
  assert.equal(media.effects[0].document, undefined);
});

test('chat pdf > chat_file_max_bytes -> Disk link refusal, no effects', () => {
  const r = runFiles(toAwaitSource(), file({ name: 'a.pdf', mime: 'application/pdf', size_bytes: LIMITS.chat_file_max_bytes + 1 }));
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, T.fileTooBig);
  assert.match(allText(r), /ссылк/);
});

test('upload ok (pdf) -> extract_text by inbox path, nothing created yet, no text decoded', () => {
  let r = runFiles(toAwaitSource(), file({ kind: 'document', name: 'lec.pdf', mime: 'application/pdf', size_bytes: 5000 }));
  r = onEffectResult(r.session, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/tg_1_2.pdf', name: 'lec.pdf', size_bytes: 5000, mime: 'application/pdf' }, ctxFiles());
  assert.equal(r.effects.length, 1);
  assert.deepEqual(r.effects[0], { type: 'extract_text', path: 'inbox/tg_1_2.pdf', resolved_kind: 'pdf', name: 'lec.pdf' });
  assert.equal(r.session.data.pending, 'extract');
  assert.equal(r.session.step, 'await_source');
  assert.deepEqual(r.outgoing, []);
  // the user cannot start a second source meanwhile
  const again = run(r.session, text('https://example.com/b.mp4'));
  assert.deepEqual(again.effects, []);
  assert.deepEqual(again.outgoing, []);
});

test('upload ok (docx) -> extract_text; missing inbox_path -> telegram_file error', () => {
  const s = runFiles(toAwaitSource(), file({ kind: 'document', name: 'lec.docx', size_bytes: 5000 })).session;
  const ok = onEffectResult(s, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/x.docx', name: 'lec.docx' }, ctxFiles());
  assert.equal(ok.effects[0].type, 'extract_text');
  assert.equal(ok.effects[0].resolved_kind, 'docx');
  const bad = onEffectResult(s, { type: 'upload_inbox', ok: true, name: 'lec.docx' }, ctxFiles());
  assert.deepEqual(bad.effects, []);
  assert.equal(bad.outgoing[0].text, ERROR_TEXTS.telegram_file);
  assert.equal(bad.session.step, 'await_source');
});

test('upload_inbox ok:false (getFile/upload fail) -> telegram_file, not internal', () => {
  const s = runFiles(toAwaitSource(), file({ kind: 'document', name: 'lec.pdf', mime: 'application/pdf', size_bytes: 5000 })).session;
  const r = onEffectResult(s, { type: 'upload_inbox', ok: false, error: 'telegram_file' }, ctxFiles());
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, ERROR_TEXTS.telegram_file);
  assert.match(ERROR_TEXTS.telegram_file, /Telegram/);
  assert.match(ERROR_TEXTS.telegram_file, /ссылк/);
  assert.ok(!/внутренн/i.test(ERROR_TEXTS.telegram_file));
  assert.ok(!/Принимаю/i.test(ERROR_TEXTS.telegram_file));
});

test('upload ok (txt) is still decoded by the adapter: no extract_text', () => {
  const s = runFiles(toAwaitSource(), file({ kind: 'document', name: 'n.txt', mime: 'text/plain', size_bytes: 3000 })).session;
  const r = onEffectResult(s, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/n.txt', name: 'n.txt', text: TEXT_BODY }, ctxFiles());
  assert.equal(r.effects[0].type, 'create_request');
  assert.equal(r.effects[0].source_kind, 'text');
});

test('probe resolved_kind pdf|docx|text -> extract_text (with kind + url), not create_request', () => {
  for (const [resolved_kind, name] of [['pdf', 'lec.pdf'], ['docx', 'lec.docx'], ['text', 'lec.txt']]) {
    let r = run(toAwaitSource(), text('https://disk.yandex.ru/i/AbCdEf123_-x'));
    r = onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind, name, size_bytes: 1000, mime: 'application/octet-stream' }, ctx());
    assert.equal(r.effects.length, 1, resolved_kind);
    assert.deepEqual(r.effects[0], { type: 'extract_text', kind: 'yandex_public', url: 'https://disk.yandex.ru/i/AbCdEf123_-x', resolved_kind, name });
    assert.equal(r.session.data.pending, 'extract');
    assert.deepEqual(r.outgoing, []);
  }
});

test('probe pdf by Google Drive / direct link keeps the right kind; media probe still goes to create_request', () => {
  const gd = run(toAwaitSource(), text('https://drive.google.com/file/d/AbCdEfGhIjKlMnOp/view'));
  const e = onEffectResult(gd.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: 10 }, ctx());
  assert.equal(e.effects[0].type, 'extract_text');
  assert.equal(e.effects[0].kind, 'gdrive_public');
  assert.equal(e.effects[0].url, 'https://drive.google.com/file/d/AbCdEfGhIjKlMnOp/view');
  for (const resolved_kind of ['audio', 'video', undefined]) {
    const d = run(toAwaitSource(), text('https://example.com/a.mp4'));
    const m = onEffectResult(d.session, { type: 'probe_source', ok: true, resolved_kind, size_bytes: 1000, duration_sec: 600 }, ctx());
    assert.equal(m.effects[0].type, 'create_request', String(resolved_kind));
    assert.equal(m.effects[0].source_kind, 'direct_url');
  }
});

test('probe: document limits — 40 MB by link, 300 pages; media duration not applied to documents', () => {
  const s = run(toAwaitSource(), text('https://example.com/a.pdf')).session;
  const MiB = 1024 * 1024;
  assert.equal(onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: 40 * MiB }, ctx()).effects[0].type, 'extract_text');
  const big = onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: 40 * MiB + 1 }, ctx());
  assert.deepEqual(big.effects, []);
  assert.equal(big.outgoing[0].text, ERROR_TEXTS.too_large);
  assert.match(ERROR_TEXTS.too_large, /40 МБ/);
  const pages = onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'docx', pages: 301 }, ctx());
  assert.deepEqual(pages.effects, []);
  assert.equal(pages.outgoing[0].text, ERROR_TEXTS.too_long_text);
  assert.equal(onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'pdf', pages: 300 }, ctx()).effects[0].type, 'extract_text');
  const dur = onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'pdf', duration_sec: 999999 }, ctx());
  assert.equal(dur.effects[0].type, 'extract_text');
  assert.equal(onEffectResult(s, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: 5 * 1024 ** 3 }, ctx()).outgoing[0].text, ERROR_TEXTS.too_large);
});

test('probe -> extract -> create chain: link pdf ends in create_request source_kind=text with the text', () => {
  let r = run(toAwaitSource(), text(SECRET_URL.replace('lecture.mp4', 'lecture.pdf')));
  assert.equal(r.effects[0].type, 'probe_source');
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf', name: 'lecture.pdf', size_bytes: 123456, pages: 12 }, ctx());
  assert.equal(r.effects[0].type, 'extract_text');
  r = onEffectResult(r.session, { type: 'extract_text', ok: true, text: TEXT_BODY, chars: TEXT_BODY.length, pages: 12, name: 'lecture.pdf', mime: 'application/pdf', resolved_kind: 'pdf' }, ctx());
  assert.equal(r.effects.length, 1);
  const e = r.effects[0];
  assert.equal(e.type, 'create_request');
  assert.equal(e.source_kind, 'text');
  assert.equal(e.source.text, TEXT_BODY);
  assert.equal(e.source.chars, Array.from(TEXT_BODY).length);
  assert.equal(e.source.name, 'lecture.pdf');
  assert.equal(e.source.url, undefined); // the link is not stored for a text request
  assert.equal(e.course_id, COURSES[0].id);
  assert.equal(r.session.data.pending, 'create');
  assert.equal(r.session.data.extract, null);
  // ... and on to the confirmation card
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'req-doc', quota_remaining: 2 }, ctx());
  assert.equal(r.session.step, 'confirm');
  const card = r.outgoing[0].text;
  assert.match(card, /текст лекции/);
  assert.match(card, /PDF/);
  assert.match(card, /lecture\.pdf/);
  assert.match(card, new RegExp(`${Array.from(TEXT_BODY).length} символов`));
  assertSafeText(card, 'doc card');
});

test('upload -> extract -> create chain: chat docx ends in create_request source_kind=text', () => {
  let r = runFiles(toAwaitSource(), file({ kind: 'document', name: 'lec.docx', size_bytes: 9000 }));
  r = onEffectResult(r.session, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/tg_1_3.docx', name: 'lec.docx', size_bytes: 9000 }, ctxFiles());
  assert.equal(r.effects[0].type, 'extract_text');
  r = onEffectResult(r.session, { type: 'extract_text', ok: true, text: TEXT_BODY, pages: 4, resolved_kind: 'docx' }, ctxFiles());
  assert.equal(r.effects[0].type, 'create_request');
  assert.equal(r.effects[0].source_kind, 'text');
  assert.equal(r.effects[0].source.name, 'lec.docx'); // name falls back to the one known before extract
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'r2' }, ctxFiles());
  assert.match(r.outgoing[0].text, /DOCX/);
  const ok = run(r.session, btn(BTN.OK));
  assert.deepEqual(ok.effects, [{ type: 'confirm_request', request_id: 'r2' }]);
});

test('plain text by link (resolved_kind=text) -> extract -> create with no document format line', () => {
  let r = run(toAwaitSource(), text('https://example.com/lecture.txt'));
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'text', name: 'lecture.txt', size_bytes: 5000 }, ctx());
  assert.equal(r.effects[0].type, 'extract_text');
  r = onEffectResult(r.session, { type: 'extract_text', ok: true, text: TEXT_BODY, resolved_kind: 'text' }, ctx());
  assert.equal(r.effects[0].source_kind, 'text');
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'r3' }, ctx());
  assert.ok(!/Формат:/.test(r.outgoing[0].text));
});

test('extract_text errors map to their own distinct texts; user can retry', () => {
  const afterProbe = () => {
    const r = run(toAwaitSource(), text('https://example.com/a.pdf'));
    return onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf', size_bytes: 100 }, ctx()).session;
  };
  for (const code of ['pdf_scanned', 'too_long_text', 'text_too_short', 'unsupported_format', 'too_large', 'download_failed', 'not_public']) {
    const r = onEffectResult(afterProbe(), { type: 'extract_text', ok: false, error: code }, ctx());
    assert.equal(r.outgoing[0].text, ERROR_TEXTS[code], code);
    assert.deepEqual(r.effects, [], code);
    assert.equal(r.session.step, 'await_source');
    assert.equal(r.session.data.pending, null);
    assert.equal(r.session.data.extract, null);
    assert.equal(r.outgoing[0].expect, 'link');
  }
  const unknown = onEffectResult(afterProbe(), { type: 'extract_text', ok: false, error: 'weird' }, ctx());
  assert.equal(unknown.outgoing[0].text, errorText('pipeline_failed'));
  // after an error a new source is accepted
  const retry = run(onEffectResult(afterProbe(), { type: 'extract_text', ok: false, error: 'pdf_scanned' }, ctx()).session, text('https://example.com/b.mp4'));
  assert.equal(retry.effects[0].type, 'probe_source');
});

test('extract_text ok but the text is too short / too long is checked again by the lib', () => {
  const s = () => {
    const r = run(toAwaitSource(), text('https://example.com/a.pdf'));
    return onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf' }, ctx()).session;
  };
  const short = onEffectResult(s(), { type: 'extract_text', ok: true, text: 'коротко совсем', resolved_kind: 'pdf' }, ctx());
  assert.deepEqual(short.effects, []);
  assert.match(allText(short), /маловато/);
  assert.match(allText(short), /14 символов/);
  const empty = onEffectResult(s(), { type: 'extract_text', ok: true, text: '', resolved_kind: 'pdf' }, ctx());
  assert.deepEqual(empty.effects, []);
  const long = onEffectResult(s(), { type: 'extract_text', ok: true, text: 'я'.repeat(LIMITS.text_max_chars + 1), resolved_kind: 'pdf' }, ctx());
  assert.deepEqual(long.effects, []);
  assert.equal(long.outgoing[0].text, ERROR_TEXTS.too_long_text);
  const exact = onEffectResult(s(), { type: 'extract_text', ok: true, text: 'я'.repeat(LIMITS.text_max_chars), resolved_kind: 'pdf' }, ctx());
  assert.equal(exact.effects[0].type, 'create_request');
  const pages = onEffectResult(s(), { type: 'extract_text', ok: true, text: TEXT_BODY, pages: 301, resolved_kind: 'pdf' }, ctx());
  assert.deepEqual(pages.effects, []);
  assert.equal(pages.outgoing[0].text, ERROR_TEXTS.too_long_text);
});

test('extract_text result in a stale state is ignored', () => {
  const r = onEffectResult(toAwaitSource(), { type: 'extract_text', ok: true, text: TEXT_BODY }, ctx());
  assert.deepEqual(r.effects, []);
  assert.deepEqual(r.outgoing, []);
});

test('request created after the user cancelled mid-extract is released', () => {
  let r = run(toAwaitSource(), text('https://example.com/a.pdf'));
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, resolved_kind: 'pdf' }, ctx());
  const cancelled = run(r.session, cmd('cancel'));
  assert.equal(cancelled.session, null);
  const late = onEffectResult(null, { type: 'extract_text', ok: true, text: TEXT_BODY }, ctx({ to: { channel: 'telegram', external_chat_id: '111' } }));
  assert.deepEqual(late.effects, []);
});

test('drive folder refuses; Docs document probes; Sheets → unsupported_format', () => {
  const s = toAwaitSource();
  const folder = run(s, text('https://drive.google.com/drive/folders/AbCdEfGhIjKl?token=abc123'));
  assert.deepEqual(folder.effects, []);
  assert.equal(folder.outgoing[0].text, ERROR_TEXTS.folder);
  assertSafeText(allText(folder), 'folder');
  const doc = run(s, text('https://docs.google.com/document/d/AbCdEfGhIjKlMnOp/edit?rtpof=true&sd=true'));
  assert.equal(doc.effects[0].type, 'probe_source');
  assert.equal(doc.effects[0].source_kind, 'gdrive_public');
  assert.equal(doc.effects[0].url, 'https://docs.google.com/document/d/AbCdEfGhIjKlMnOp/edit');
  assert.doesNotMatch(allText(doc), /Проверяю ссылку/);
  const sheet = run(s, text('https://docs.google.com/spreadsheets/d/AbCdEfGhIjKlMnOp/edit'));
  assert.deepEqual(sheet.effects, []);
  assert.equal(sheet.outgoing[0].text, ERROR_TEXTS.unsupported_format);
  assertSafeText(allText(sheet), 'sheets');
});

test('probe errors folder / google_doc / unsupported_format reach the user with their own texts', () => {
  for (const code of ['folder', 'google_doc', 'unsupported_format', 'unsupported_link', 'pdf_scanned', 'too_long_text']) {
    const s = run(toAwaitSource(), text('https://example.com/a.mp4')).session;
    const r = onEffectResult(s, { type: 'probe_source', ok: false, error: code }, ctx());
    assert.equal(r.outgoing[0].text, ERROR_TEXTS[code], code);
    assert.equal(r.session.step, 'await_source');
  }
});

test('error texts are all different from each other (no collapsing into "one file")', () => {
  const codes = ['unsupported_format', 'unsupported_link', 'folder', 'google_doc', 'not_public', 'pdf_scanned', 'too_long_text', 'too_long', 'too_large', 'download_failed', 'text_too_short', 'telegram_file'];
  const seen = new Map();
  for (const code of codes) {
    assert.ok(ERROR_TEXTS[code], `missing ERROR_TEXTS.${code}`);
    assert.ok(!seen.has(ERROR_TEXTS[code]), `${code} duplicates ${seen.get(ERROR_TEXTS[code])}`);
    seen.set(ERROR_TEXTS[code], code);
    assert.ok(/[а-яё]/i.test(ERROR_TEXTS[code]));
  }
  // the misleading old phrase must not come back anywhere except folder (which is about a folder)
  for (const [code, t] of Object.entries(ERROR_TEXTS)) {
    if (code !== 'folder') assert.ok(!/нужна ссылка на один файл/i.test(t), code);
  }
});

test('error texts: meaning of each code (spec table)', () => {
  // unsupported_link: only about the link shape, no format list
  assert.match(ERROR_TEXTS.unsupported_link, /ссылк/);
  assert.ok(!/PDF|DOCX|аудио|видео|папк/i.test(ERROR_TEXTS.unsupported_link));
  // unsupported_format: Sheets/Slides + old .doc; point to Docs / docx / PDF
  for (const w of [/\.doc/, /docx/i, /PDF/, /таблиц/, /презентац/, /Google Документ/]) {
    assert.match(ERROR_TEXTS.unsupported_format, w);
  }
  assert.match(ERROR_TEXTS.folder, /папк/);
  assert.match(ERROR_TEXTS.folder, /один файл/);
  assert.match(ERROR_TEXTS.google_doc, /Google/);
  assert.match(ERROR_TEXTS.google_doc, /docs\.google\.com\/document/);
  assert.match(ERROR_TEXTS.google_doc, /PDF/);
  assert.match(ERROR_TEXTS.google_doc, /DOCX/);
  assert.match(ERROR_TEXTS.pdf_scanned, /скан/);
  assert.match(ERROR_TEXTS.too_long_text, /250000/);
  assert.match(ERROR_TEXTS.too_long_text, /глав/);
  assert.match(ERROR_TEXTS.too_long_text, /по одной/);
  // too_long is only about duration, too_large only about file size
  assert.match(ERROR_TEXTS.too_long, /2 часа/);
  assert.ok(!/символ|МБ/.test(ERROR_TEXTS.too_long));
  assert.match(ERROR_TEXTS.too_large, /40 МБ/);
  assert.ok(!/символ|час/.test(ERROR_TEXTS.too_large));
  assert.match(ERROR_TEXTS.text_too_short, /2000/);
});

test('hints mention PDF/DOCX (links, chat files up to 20 MB, message text)', () => {
  assert.equal(LIMITS.chat_files_enabled, true);
  const prompt = allText(run(run(null, cmd('new')).session, btn('new:course:0')));
  assert.match(prompt, /PDF/);
  assert.match(prompt, /DOCX/);
  assert.match(prompt, /скан/);
  assert.match(prompt, /книг/);
  assert.doesNotMatch(prompt, /небольшим файлом|\d+\s*КБ/);
  assert.match(prompt, /до 20 МБ/);
  assert.match(prompt, /ссылкой/);
  assert.match(prompt, /сообщением/);
  assert.match(prompt, /250000/);
  const refused = allText(run(toAwaitSource(), file({ kind: 'document', name: 'a.doc', size_bytes: 10 })));
  assert.match(refused, /\.doc/);
  assert.doesNotMatch(refused, /\d+\s*КБ/);
  const need = allText(run(toAwaitSource(), text('просто привет')));
  assert.match(need, /ссылк/);
  assert.doesNotMatch(need, /\d+\s*КБ/);
});

test('the whole prompt stays within the Telegram limit and is valid', () => {
  const r = run(run(null, cmd('new')).session, btn('new:course:0'));
  assert.doesNotThrow(() => validateOutgoing(r.outgoing[0]));
  assert.ok(r.outgoing[0].text.length < 1500);
});

test('renderNotification: new codes render their own text and keep the quota', () => {
  for (const code of ['pdf_scanned', 'too_long_text', 'unsupported_format', 'folder', 'google_doc']) {
    const t = renderNotification('request_failed', { error_code: code });
    assert.ok(t.includes(ERROR_TEXTS[code]), code);
    assert.match(t, /Квота не списана/);
  }
});

test('upload ok (media) -> create_request chat_file with inbox_path', () => {
  let r = runFiles(toAwaitSource(), file({ name: 'lec.mp3', size_bytes: 1000 }));
  r = onEffectResult(r.session, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/abc.mp3', name: 'lec.mp3', size_bytes: 1000 }, ctxFiles());
  assert.equal(r.effects[0].type, 'create_request');
  assert.equal(r.effects[0].source_kind, 'chat_file');
  assert.equal(r.effects[0].source.inbox_path, 'inbox/abc.mp3');
});

test('upload ok (text file) -> create_request text; too short text refused', () => {
  const doc = () => runFiles(toAwaitSource(), file({ kind: 'document', name: 'n.txt', mime: 'text/plain', size_bytes: 3000 }));
  const okText = 'слово '.repeat(500);
  let r = onEffectResult(doc().session, { type: 'upload_inbox', ok: true, inbox_path: 'inbox/n.txt', name: 'n.txt', text: okText }, ctxFiles());
  assert.equal(r.effects[0].source_kind, 'text');
  assert.equal(r.effects[0].source.text, okText);
  r = onEffectResult(doc().session, { type: 'upload_inbox', ok: true, name: 'n.txt', text: 'коротко' }, ctxFiles());
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /маловато/);
});

test('upload failure -> human text, back to await_source', () => {
  const s = runFiles(toAwaitSource(), file({ size_bytes: 10 })).session;
  const r = onEffectResult(s, { type: 'upload_inbox', ok: false, error: 'internal' }, ctxFiles());
  assert.equal(r.outgoing[0].text, ERROR_TEXTS.internal);
  assert.equal(r.session.step, 'await_source');
  assert.equal(r.session.data.pending, null);
});

test('file while choosing a course -> hint, session kept', () => {
  const s = run(null, cmd('new')).session;
  const r = run(s, file({ size_bytes: 10 }));
  assert.equal(r.session.step, 'pick_course');
  assert.deepEqual(r.effects, []);
});

// ----------------------------------------------------------- text lecture

test('text of >= 2000 chars -> create_request text without probing', () => {
  const body = 'Это текст лекции. '.repeat(150); // 2700 chars
  const r = run(toAwaitSource(), text(body));
  assert.equal(r.effects.length, 1);
  assert.equal(r.effects[0].type, 'create_request');
  assert.equal(r.effects[0].source_kind, 'text');
  assert.equal(r.effects[0].source.chars, Array.from(body).length);
  assert.equal(r.session.data.pending, 'create');
});

test('long text that contains a link is still a text lecture', () => {
  const body = `${'Абзац лекции. '.repeat(160)} см. https://example.com/x`;
  const r = run(toAwaitSource(), text(body));
  assert.equal(r.effects[0].source_kind, 'text');
});

test('text exactly 2000 chars passes, 1999 is refused', () => {
  assert.equal(run(toAwaitSource(), text('я'.repeat(2000))).effects[0].source_kind, 'text');
  const r = run(toAwaitSource(), text('я'.repeat(1999)));
  assert.deepEqual(r.effects, []);
});

test('text over 250000 chars is refused', () => {
  const r = run(toAwaitSource(), text('я'.repeat(300000)));
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /слишком длинный/);
});

// ----------------------------------------------------------- confirmation

test('create ok -> confirmation card with remaining quota and the success-only phrase', () => {
  const r = toConfirm(2);
  assert.equal(r.session.step, 'confirm');
  assert.equal(r.session.data.request_id, 'req-1');
  const card = r.outgoing[0].text;
  assert.match(card, /Осталось лекций в квоте: 2/);
  assert.match(card, /Квота списывается только если лекция успешно обработана/);
  assert.match(card, /Курс А/);
  assert.match(card, /Яндекс Диск/);
  assert.match(card, /50 МБ/);
  assert.match(card, /1 ч 15 мин/);
  assert.deepEqual(r.outgoing[0].buttons, [[{ id: 'new:ok', label: '▶ Начать' }, { id: 'new:cancel', label: 'Отмена' }]]);
  assertSafeText(card, 'card');
});

test('confirmation card: unlimited quota, new course, text source', () => {
  const t = confirmationText({ course_title: 'Новый', is_new_course: true, source_kind: 'text', chars: 2500 }, null);
  assert.match(t, /Квота: без ограничений/);
  assert.match(t, /\(новый курс\)/);
  assert.match(t, /2500 символов/);
  assert.match(t, /списывается только если лекция успешно обработана/);
  const one = confirmationText({ source_kind: 'chat_file' }, 1);
  assert.match(one, /Осталось лекций в квоте: 1/);
});

test('create_request failures: duplicate stays in await_source; no_quota ends the dialog', () => {
  const s = run(toAwaitSource(), text('https://example.com/a.mp4'));
  const p = onEffectResult(s.session, { type: 'probe_source', ok: true }, ctx());
  const dup = onEffectResult(p.session, { type: 'create_request', ok: false, error: 'duplicate' }, ctx());
  assert.equal(dup.session.step, 'await_source');
  assert.match(allText(dup), /уже есть/);
  const nq = onEffectResult(p.session, { type: 'create_request', ok: false, error: 'no_quota' }, ctx());
  assert.equal(nq.session, null);
  assert.match(allText(nq), /закончились/);
  const unknown = onEffectResult(p.session, { type: 'create_request', ok: false, error: 'zzz' }, ctx());
  assert.equal(unknown.outgoing[0].text, ERROR_TEXTS.internal);
});

test('"Начать" -> confirm_request effect once; second tap ignored', () => {
  const c = toConfirm();
  const r = run(c.session, btn(BTN.OK));
  assert.deepEqual(r.effects, [{ type: 'confirm_request', request_id: 'req-1' }]);
  assert.equal(r.session.data.pending, 'confirm');
  const again = run(r.session, btn(BTN.OK));
  assert.deepEqual(again.effects, []);
  assert.deepEqual(again.outgoing, []);
});

test('confirm ok -> queued message with position, quota not spent yet, session closed', () => {
  const c = toConfirm();
  const r1 = run(c.session, btn(BTN.OK));
  const r = onEffectResult(r1.session, { type: 'confirm_request', ok: true, lecture_id: 'l1', queue_position: 3 }, ctx());
  assert.equal(r.session, null);
  assert.match(allText(r), /Перед вами: 3/);
  assert.match(allText(r), /Квота спишется, только если обработка завершится успешно/);
  const first = onEffectResult(r1.session, { type: 'confirm_request', ok: true, queue_position: 0 }, ctx());
  assert.ok(!/Перед вами/.test(allText(first)));
});

test('confirm refusals: every reason has its own text and releases the request', () => {
  const reasons = Object.keys(CONFIRM_FAIL_TEXTS);
  assert.deepEqual(reasons.sort(), ['bad_state', 'budget_stop', 'busy_user', 'daily_cap', 'no_quota', 'not_owner', 'too_many_failures']);
  for (const reason of reasons) {
    const c = toConfirm();
    const r1 = run(c.session, btn(BTN.OK));
    const r = onEffectResult(r1.session, { type: 'confirm_request', ok: false, reason }, ctx());
    assert.equal(r.session, null, reason);
    assert.equal(r.outgoing[0].text, CONFIRM_FAIL_TEXTS[reason]);
    if (reason === 'bad_state' || reason === 'not_owner') assert.deepEqual(r.effects, []);
    else assert.deepEqual(r.effects, [{ type: 'cancel_request', request_id: 'req-1', notify: false }]);
  }
});

test('text in confirm step -> reminder with the same buttons', () => {
  const c = toConfirm();
  const r = run(c.session, text('ок'));
  assert.equal(r.session.step, 'confirm');
  assert.match(allText(r), /Начать/);
  assert.deepEqual(r.effects, []);
});

test('"Начать" outside the confirm step is a stale button', () => {
  const s = toAwaitSource();
  const r = run(s, btn(BTN.OK));
  assert.deepEqual(r.effects, []);
  assert.match(allText(r), /устарела/);
});

// ----------------------------------------------------------- cancel

test('cancel at every step ends the session; request is released only when it exists', () => {
  const states = [];
  const s1 = run(null, cmd('new')).session;
  states.push(['pick_course', s1]);
  states.push(['new_course_title', run(s1, btn(BTN.NEW_COURSE)).session]);
  states.push(['await_source', toAwaitSource()]);
  states.push(['confirm', toConfirm().session]);

  for (const [name, session] of states) {
    for (const how of [cmd('cancel'), btn(BTN.CANCEL)]) {
      const r = run(session, how);
      assert.equal(r.session, null, name);
      assert.match(allText(r), /отменено/, name);
      if (name === 'confirm') {
        assert.deepEqual(r.effects, [{ type: 'cancel_request', request_id: 'req-1', notify: false }]);
      } else {
        assert.deepEqual(r.effects, [], name);
      }
    }
  }
});

test('/cancel without session: nothing to cancel / queued request is cancelled / processing is not', () => {
  assert.match(allText(run(null, cmd('cancel'))), /нечего отменять/);
  const q = run(null, cmd('cancel'), ctx({ active_request: { request_id: 'r9', status: 'queued' } }));
  assert.deepEqual(q.effects, [{ type: 'cancel_request', request_id: 'r9', notify: true }]);
  const p = run(null, cmd('cancel'), ctx({ active_request: { request_id: 'r9', status: 'processing' } }));
  assert.deepEqual(p.effects, []);
  assert.match(allText(p), /отменить нельзя/);
});

test('cancel_request result: notified only when asked; ok vs refused wording', () => {
  const c = { to: { channel: 'telegram', external_chat_id: '111' } };
  assert.deepEqual(onEffectResult(null, { type: 'cancel_request', ok: true, notify: false }, c).outgoing, []);
  assert.match(allText(onEffectResult(null, { type: 'cancel_request', ok: true, notify: true }, c)), /Квота не списана/);
  assert.match(allText(onEffectResult(null, { type: 'cancel_request', ok: false, notify: true }, c)), /уже обрабатывается/);
});

test('request created after the user cancelled is released', () => {
  const s = run(toAwaitSource(), text('https://example.com/a.mp4')).session;
  const p = onEffectResult(s, { type: 'probe_source', ok: true }, ctx());
  const cancelled = run(p.session, cmd('cancel'));
  assert.equal(cancelled.session, null);
  const late = onEffectResult(null, { type: 'create_request', ok: true, request_id: 'late-1' }, ctx({ to: { channel: 'telegram', external_chat_id: '111' } }));
  assert.deepEqual(late.effects, [{ type: 'cancel_request', request_id: 'late-1', notify: false }]);
});

// ----------------------------------------------------------- idempotency / expiry

test('same event_id twice -> second application is a no-op', () => {
  const s = run(null, cmd('new')).session;
  const e = btn('new:course:0');
  const first = step(s, e, ctx());
  assert.equal(first.session.step, 'await_source');
  const dup = step(first.session, e, ctx());
  assert.deepEqual(dup.outgoing, []);
  assert.deepEqual(dup.effects, []);
  assert.equal(dup.session, first.session);
});

test('"Начать" with the same event_id does not create a second confirm effect', () => {
  const c = toConfirm();
  const e = btn(BTN.OK);
  const first = step(c.session, e, ctx());
  const dup = step(first.session, e, ctx());
  assert.equal(first.effects.length, 1);
  assert.deepEqual(dup.effects, []);
});

test('expired session: text and buttons say it expired; /new starts fresh; request released', () => {
  const c = toConfirm();
  const late = ctx({ now: NOW + (LIMITS.session_ttl_min + 1) * 60000 });
  const t = step(c.session, text('привет'), late);
  assert.equal(t.session, null);
  assert.match(allText(t), /Время ожидания/);
  assert.deepEqual(t.effects, [{ type: 'cancel_request', request_id: 'req-1', notify: false }]);
  const b = step(c.session, btn(BTN.OK), late);
  assert.equal(b.session, null);
  assert.deepEqual(b.effects.map((e) => e.type), ['cancel_request']);
  assert.match(allText(b), /Время ожидания/);
  const n = step(c.session, cmd('new'), late);
  assert.equal(n.session.step, 'pick_course');
  const x = step(c.session, cmd('cancel'), late);
  assert.equal(x.session, null);
});

test('session is alive right up to the TTL', () => {
  const s = run(null, cmd('new')).session;
  const r = step(s, btn('new:course:0'), ctx({ now: NOW + LIMITS.session_ttl_min * 60000 - 1000 }));
  assert.equal(r.session.step, 'await_source');
});

test('every accepted event extends the session', () => {
  const s = run(null, cmd('new')).session;
  const later = NOW + 10 * 60000;
  const r = step(s, btn('new:course:0'), ctx({ now: later }));
  assert.equal(Date.parse(r.session.expires_at), later + LIMITS.session_ttl_min * 60000);
});

test('no session: text / file / stale button hints, nothing created', () => {
  for (const e of [text('привет'), file({ size_bytes: 1 })]) {
    const r = run(null, e);
    assert.equal(r.session, null);
    assert.deepEqual(r.effects, []);
    assert.match(allText(r), /Добавить лекцию/);
  }
  assert.match(allText(run(null, btn('new:ok'))), /устарела/);
});

// ----------------------------------------------------------- misc commands / input

test('/status: no active request, queued, processing, unknown (effect)', () => {
  assert.match(allText(run(null, cmd('status'))), /нет лекций в обработке/);
  assert.match(allText(run(null, cmd('status'))), /Осталось лекций в квоте: 2/);
  assert.match(allText(run(null, cmd('status'), ctx({ active_request: { status: 'queued', queue_position: 1 } }))), /Перед вами: 1/);
  assert.match(allText(run(null, cmd('status'), ctx({ active_request: { status: 'processing' } }))), /обрабатывается/);
  const u = run(null, cmd('status'), { now: NOW });
  assert.deepEqual(u.effects, [{ type: 'show_status' }]);
  assert.ok(!/undefined/.test(allText(run(null, cmd('status'), { now: NOW, active_request: null }))));
});

test('/status keeps an open session untouched', () => {
  const s = toAwaitSource();
  const r = run(s, cmd('status'));
  assert.equal(r.session, s);
});

test('unknown command -> help line, session untouched', () => {
  const s = toAwaitSource();
  const r = run(s, cmd('whatever'));
  assert.equal(r.session, s);
  assert.match(allText(r), /Добавить лекцию/);
});

test('invalid events throw invalid_event without echoing values', () => {
  assert.throws(() => step(null, { channel: 'Bad', kind: 'text' }, ctx()), { code: 'invalid_event' });
  try {
    step(null, { ...text('x'), channel: SECRET_URL }, ctx());
    assert.fail();
  } catch (e) {
    assert.ok(!e.message.includes('secret-path-xyz'));
  }
});

test('parseButton understands only the new: grammar', () => {
  assert.deepEqual(parseButton('new:ok'), { action: 'ok' });
  assert.deepEqual(parseButton('new:cancel'), { action: 'cancel' });
  assert.deepEqual(parseButton('new:newcourse'), { action: 'newcourse' });
  assert.deepEqual(parseButton('new:course:3'), { action: 'course', idx: 3 });
  assert.deepEqual(parseButton('new:page:8'), { action: 'page', offset: 8 });
  for (const bad of ['quiz:ok', 'course:1', 'new:', 'new:course:', 'new:course:-1', 'new:course:1x', 'new:page:99999999', 'new:zzz', '', null, 5]) {
    assert.equal(parseButton(bad), null, String(bad));
  }
});

test('while a probe/upload is in flight, extra messages are ignored', () => {
  const r = run(toAwaitSource(), text('https://example.com/a.mp4'));
  const again = run(r.session, text('https://example.com/b.mp4'));
  assert.deepEqual(again.effects, []);
  assert.deepEqual(again.outgoing, []);
});

test('effect result for a stale pending state is ignored', () => {
  const s = toAwaitSource();
  const r = onEffectResult(s, { type: 'probe_source', ok: true }, ctx());
  assert.deepEqual(r.effects, []);
  assert.deepEqual(r.outgoing, []);
  assert.deepEqual(onEffectResult(s, null, ctx()).effects, []);
});

// ----------------------------------------------------------- text hygiene

test('every static user text is plain: no HTML, no links', () => {
  const texts = [...Object.values(ERROR_TEXTS), ...Object.values(CONFIRM_FAIL_TEXTS)];
  for (const t of texts) assertSafeText(t, t.slice(0, 30));
  for (const t of texts) assert.ok(/[а-яё]/i.test(t), 'Russian text');
});

test('a full happy path never leaks the user link and always produces valid messages', () => {
  let session = null;
  const all = [];
  const feed = (r) => {
    for (const m of r.outgoing) {
      assert.doesNotThrow(() => validateOutgoing(m));
      for (const b of (m.buttons || []).flat()) {
        assert.ok(b.id.startsWith('new:'));
        assert.ok(utf8Bytes(b.id) <= 48);
      }
      all.push(m.text);
    }
    session = r.session;
    return r;
  };
  feed(step(session, cmd('new'), ctx()));
  feed(step(session, btn('new:newcourse'), ctx()));
  let r = feed(step(session, text('Моя психология'), ctx()));
  assert.equal(r.effects[0].type, 'ensure_course');
  feed(onEffectResult(session, { type: 'ensure_course', ok: true, course_id: 'c-happy' }, ctx()));
  r = feed(step(session, text(SECRET_URL), ctx()));
  r = feed(onEffectResult(session, { type: 'probe_source', ok: true, name: 'lecture.mp4', size_bytes: 1e8, duration_sec: 3000 }, ctx()));
  assert.equal(r.effects[0].course_id, 'c-happy');
  assert.equal(r.effects[0].new_course_title, null);
  r = feed(onEffectResult(session, { type: 'create_request', ok: true, request_id: 'r1', quota_remaining: 1 }, ctx()));
  r = feed(step(session, btn('new:ok'), ctx()));
  assert.equal(r.effects[0].type, 'confirm_request');
  feed(onEffectResult(session, { type: 'confirm_request', ok: true, queue_position: 1 }, ctx()));
  assert.equal(session, null);
  assertSafeText(all.join('\n'), 'happy path');
  assert.ok(all.some((t) => /Осталось лекций в квоте: 1/.test(t)));
});

test('the url only travels inside effects / session data, not in messages', () => {
  const r = run(toAwaitSource(), text(SECRET_URL));
  assert.equal(r.effects[0].url, 'https://example.com/secret-path-xyz/lecture.mp4?token=abc123');
  assertSafeText(allText(r), 'probe start');
});

// ----------------------------------------------------------- notifications

test('renderNotification: done', () => {
  const t = renderNotification('request_done', { lecture_title: 'Тема 1', quota_remaining: 1 });
  assert.match(t, /Тема 1/);
  assert.match(t, /готова/);
  assert.match(t, /«Квиз» внизу/);
  assert.match(t, /Осталось лекций в квоте: 1/);
  assert.ok(!/квоте/.test(renderNotification('request_done', {})));
  assert.match(renderNotification('request_done', { quota_remaining: null }), /без ограничений/);
});

test('renderNotification: failed — each code has text, quota stays', () => {
  for (const code of Object.keys(ERROR_TEXTS)) {
    const t = renderNotification('request_failed', { error_code: code });
    assert.ok(t.includes(ERROR_TEXTS[code]), code);
    assert.match(t, /Квота не списана/);
    assertSafeText(t, code);
  }
  const t = renderNotification('request_failed', { error_code: 'budget_exceeded' });
  assert.ok(t.includes(ERROR_TEXTS.pipeline_failed));
  assert.match(renderNotification('request_failed'), /Квота не списана/);
});

test('renderNotification: expired and unknown kind', () => {
  assert.match(renderNotification('request_expired', {}), /Квота не списана/);
  assert.throws(() => renderNotification('weird', {}), { code: 'unknown_notification_kind' });
});

test('renderNotification: titles are sanitised (no links, no HTML)', () => {
  for (const kind of ['request_done', 'request_failed']) {
    const t = renderNotification(kind, { lecture_title: `<i>${SECRET_URL}</i> Тема`, error_code: 'timeout' });
    assertSafeText(t, kind);
    assert.ok(!/[<>]/.test(t));
    assert.match(t, /Тема/);
  }
});

// ----------------------------------------------------------- helpers

test('sanitizeText removes links, tags, control chars, collapses spaces, truncates', () => {
  assert.equal(sanitizeText('a  https://example.com/x?y=1  b'), 'a … b');
  assert.equal(sanitizeText('yadi.sk/i/AbCdEf'), '…');
  assert.equal(sanitizeText('<b>жир</b>\n\tтекст'), 'bжир/b текст');
  assert.equal(sanitizeText(null), '');
  assert.equal(Array.from(sanitizeText('я'.repeat(50), 10)).length, 10);
  assert.equal(sanitizeText('lecture.final.mp4'), 'lecture.final.mp4');
});

test('formatSize / formatDuration', () => {
  assert.equal(formatSize(500), '500 Б');
  assert.equal(formatSize(2048), '2 КБ');
  assert.equal(formatSize(5 * 1024 * 1024 + 300000), '5,3 МБ');
  assert.equal(formatSize(3 * 1024 ** 3), '3 ГБ');
  assert.equal(formatSize(null), null);
  assert.equal(formatSize(-1), null);
  assert.equal(formatDuration(20), 'меньше минуты');
  assert.equal(formatDuration(45 * 60), '45 мин');
  assert.equal(formatDuration(3600), '1 ч');
  assert.equal(formatDuration(4500), '1 ч 15 мин');
  assert.equal(formatDuration(undefined), null);
});

test('error texts mention concrete limits from LIMITS', () => {
  assert.match(ERROR_TEXTS.too_long, /2 часа/);
  assert.match(ERROR_TEXTS.too_large, /4 ГБ/);
  assert.match(ERROR_TEXTS.too_large, /40 МБ/);
  assert.equal(LIMITS.chat_files_enabled, true);
  assert.match(ERROR_TEXTS.too_large, /из чата — до 20 МБ/);
  assert.doesNotMatch(ERROR_TEXTS.too_large, /\d+\s*КБ/);
  assert.ok(!/\d+\s*КБ|\d+\s*МБ/.test(T.fileTooBig));
  assert.match(T.chatFilesDisabled, /Файлы через чат пока не принимаю/);
});

test('quota display never goes negative', () => {
  const done = renderNotification('request_done', { lecture_title: 'x', quota_remaining: -1 });
  assert.match(done, /Осталось лекций в квоте: 0/);
  assert.doesNotMatch(done, /-/);
  assert.match(renderNotification('request_done', { lecture_title: 'x', quota_remaining: 0 }), /Осталось лекций в квоте: 0/);
  assert.match(renderNotification('request_done', { lecture_title: 'x', quota_remaining: 2 }), /Осталось лекций в квоте: 2/);
  const card = confirmationText({ course_title: 'Курс А', source_kind: 'text' }, -3);
  assert.match(card, /Осталось лекций в квоте: 0/);
  assert.doesNotMatch(card, /-:|-3/);
});

test('course title unique: duplicate_course -> friendly neutral text, title step stays open', () => {
  let r = run(null, cmd('new'));
  r = run(r.session, btn(BTN.NEW_COURSE));
  r = run(r.session, text('Физика'));
  r = onEffectResult(r.session, { type: 'ensure_course', ok: false, course_id: null, error: 'duplicate_course' }, ctx());
  assert.equal(r.session.step, 'new_course_title');
  assert.equal(r.session.data.pending, null);
  assert.equal(r.outgoing[0].text, 'Курс с таким названием уже есть — выберите его в списке или придумайте другое название.');
  const other = onEffectResult({ ...r.session, data: { ...r.session.data, pending: 'ensure_course' } }, { type: 'ensure_course', ok: false, course_id: null, error: 'bad_course' }, ctx());
  assert.equal(other.outgoing.length, 1);
  assert.doesNotMatch(other.outgoing[0].text, /уже есть/);
});

test('editor new course shows personal quota, not an unlimited editor workspace', () => {
  const editor = ctx({
    quota_remaining: null,
    personal_quota_remaining: 2,
    courses: [{ id: COURSES[0].id, title: COURSES[0].title, quota_remaining: null }],
  });
  let r = run(null, cmd('new'), editor);
  r = run(r.session, btn(BTN.NEW_COURSE), editor);
  r = run(r.session, text('Новый курс'), editor);
  r = onEffectResult(r.session, { type: 'ensure_course', ok: true, course_id: '00000000-0000-0000-0000-000000000099' }, editor);
  r = run(r.session, text('https://yadi.sk/i/AbCdEf123_-x'), editor);
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, name: 'a.mp3', size_bytes: 1000, duration_sec: 60, resolved_kind: 'audio' }, editor);
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'req-9' }, editor);
  assert.match(r.outgoing[0].text, /Осталось лекций в квоте: 2/);
  assert.doesNotMatch(r.outgoing[0].text, /без ограничений/);
  assert.match(r.outgoing[0].text, /новый курс/);
});

test('existing editor course shows that workspace quota, including unlimited', () => {
  const editor = ctx({
    personal_quota_remaining: 2,
    quota_remaining: 2,
    courses: [{ id: COURSES[0].id, title: 'Чужой', quota_remaining: null }],
  });
  let r = run(null, cmd('new'), editor);
  r = run(r.session, btn(BTN.course(0)), editor);
  r = run(r.session, text('https://yadi.sk/i/AbCdEf123_-x'), editor);
  r = onEffectResult(r.session, { type: 'probe_source', ok: true, name: 'a.mp3', size_bytes: 1000, duration_sec: 60, resolved_kind: 'audio' }, editor);
  r = onEffectResult(r.session, { type: 'create_request', ok: true, request_id: 'req-9' }, editor);
  assert.match(r.outgoing[0].text, /Квота: без ограничений/);
});

test('folder flag off: drive folder still asks for one file', () => {
  const s = toAwaitSource();
  const r = run(s, text('https://drive.google.com/drive/folders/FakeFolder1'), ctx({ folder_upload: false }));
  assert.deepEqual(r.effects, []);
  assert.equal(r.outgoing[0].text, ERROR_TEXTS.folder);
});

test('folder flag on: drive folder lists first, card before any enqueue', () => {
  const s = toAwaitSource();
  const r = run(s, text('https://drive.google.com/drive/u/0/folders/FakeFolder1?usp=sharing'), ctx({ folder_upload: true }));
  assert.equal(r.effects.length, 1);
  assert.equal(r.effects[0].type, 'list_drive_folder');
  assert.equal(r.effects[0].folder_id, 'FakeFolder1');
  assert.equal(r.session.data.pending, 'list');
  const listing = {
    files: [
      { id: 'FakeFile001', name: 'talk.mp3', mimeType: 'audio/mpeg', size: '1000', folder_path: ['2026-04-01 demo'] },
      { id: 'FakeFile002', name: 'notes.pdf', mimeType: 'application/pdf', size: '100', folder_path: ['2026-04-01 demo'] },
    ],
  };
  const card = onEffectResult(r.session, { type: 'list_drive_folder', ok: true, listing }, ctx({ folder_upload: true, personal_quota_remaining: 2 }));
  assert.equal(card.session.step, 'folder_preview');
  assert.equal(card.effects.length, 0);
  assert.match(card.outgoing[0].text, /→ 1 лекция/);
  assert.match(card.outgoing[0].text, /Нажмите «Загрузить», чтобы начать./);
  assert.match(card.outgoing[0].text, /Останется лекций: 1/);
  assert.deepEqual(card.outgoing[0].buttons[0].map((b) => b.label), ['✅ Загрузить', 'Отмена']);
  assertSafeText(card.outgoing[0].text, 'folder card');
  const go = run(card.session, btn('new:upload'), ctx({ folder_upload: true }));
  assert.equal(go.effects[0].type, 'enqueue_folder');
  assert.equal(go.effects[0].plan.lectures.length, 1);
  assert.equal(go.effects[0].plan.lectures[0].origin.folder_path, '2026-04-01 demo');
  assert.ok(go.effects[0].plan.lectures[0].files.some((f) => f.kind === 'pdf'));
  const done = onEffectResult(go.session, { type: 'enqueue_folder', ok: true, created: 1 }, ctx());
  assert.equal(done.session, null);
  assert.match(done.outgoing[0].text, /Принято лекций: 1/);
});

test('folder flag on: documents-only lecture is extracted after upload, then queued as text', () => {
  const s = toAwaitSource();
  const listed = run(s, text('https://disk.yandex.ru/d/FakeKey1'), ctx({ folder_upload: true }));
  assert.equal(listed.effects[0].type, 'probe_source');
  const ask = onEffectResult(listed.session, { type: 'probe_source', ok: false, error: 'folder' }, ctx({ folder_upload: true }));
  const card = onEffectResult(ask.session, {
    type: 'list_yandex_folder',
    ok: true,
    listing: {
      type: 'dir',
      _embedded: {
        items: [
          { type: 'file', name: 'вебинар расшифровка.txt', path: '/вебинар расшифровка.txt', size: 8000, mime_type: 'text/plain' },
          { type: 'file', name: 'slides.pptx', path: '/slides.pptx', size: 2000, mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
        ],
      },
    },
  }, ctx({ folder_upload: true, personal_quota_remaining: 2 }));
  assert.match(card.outgoing[0].text, /Файлы в корне — документы/);
  assert.equal(card.effects.length, 0);
  const go = run(card.session, btn('new:upload'), ctx({ folder_upload: true }));
  assert.equal(go.effects[0].type, 'extract_folder_docs');
  assert.equal(go.effects[0].files.length, 2);
  assert.ok(go.effects[0].files.every((f) => f.url && f.key));
  const body = 'Текст расшифровки. '.repeat(200);
  const queued = onEffectResult(go.session, {
    type: 'extract_folder_docs',
    ok: true,
    files: [
      { key: go.effects[0].files.find((f) => f.kind === 'text').key, ok: true, text: body },
      { key: go.effects[0].files.find((f) => f.kind === 'pptx').key, ok: true, text: 'Текст слайда.' },
    ],
  }, ctx({ folder_upload: true }));
  assert.equal(queued.effects[0].type, 'enqueue_folder');
  assert.equal(queued.effects[0].plan.lectures[0].primary.media_kind, 'text');
  assert.equal(queued.effects[0].plan.lectures[0].primary.source_kind, 'text');
  assert.ok(queued.effects[0].plan.lectures[0].primary.text.startsWith(body.trim()) || queued.effects[0].plan.lectures[0].primary.text.includes('Текст расшифровки'));
  assert.match(queued.effects[0].plan.lectures[0].primary.text, /Дополнительно:/);
  assert.equal(queued.outgoing.length, 0);
});

test('folder flag on: closed link explains how to open access', () => {
  const s = toAwaitSource();
  const listed = run(s, text('https://drive.google.com/drive/folders/FakeFolder1'), ctx({ folder_upload: true }));
  const r = onEffectResult(listed.session, { type: 'list_drive_folder', ok: false, error: 'not_public' }, ctx({ folder_upload: true }));
  assert.match(r.outgoing[0].text, /Все, у кого есть ссылка/);
  assert.match(r.outgoing[0].text, /Поделиться/);
  assert.equal(r.session.step, 'await_source');
});

test('folder flag on: yandex folder from probe is listed, cancel downloads nothing', () => {
  const s = toAwaitSource();
  const probed = run(s, text('https://disk.yandex.ru/d/FakeKey1'), ctx({ folder_upload: true }));
  assert.equal(probed.effects[0].type, 'probe_source');
  const listed = onEffectResult(probed.session, { type: 'probe_source', ok: false, error: 'folder' }, ctx({ folder_upload: true }));
  assert.equal(listed.effects[0].type, 'list_yandex_folder');
  const card = onEffectResult(listed.session, {
    type: 'list_yandex_folder',
    ok: true,
    listing: {
      type: 'dir',
      _embedded: { items: [{ type: 'file', name: 'a.mp3', path: '/a.mp3', size: 10, mime_type: 'audio/mpeg' }] },
    },
  }, ctx({ folder_upload: true, personal_quota_remaining: 1 }));
  assert.equal(card.session.step, 'folder_preview');
  const cancel = run(card.session, btn('new:cancel'), ctx({ folder_upload: true }));
  assert.equal(cancel.session, null);
  assert.deepEqual(cancel.effects, []);
  assert.match(cancel.outgoing[0].text, /отменено/i);
});

test('folder link: Yandex /d/ works when the sandbox has no URL class (flagged user)', () => {
  const RealURL = global.URL;
  global.URL = undefined;
  try {
    const flagged = run(toAwaitSource(), text('https://disk.yandex.ru/d/FakeKey1'), ctx({ folder_upload: true }));
    assert.deepEqual(flagged.effects, [{ type: 'probe_source', source_kind: 'yandex_public', url: 'https://disk.yandex.ru/d/FakeKey1', maybe_folder: true }]);
    const plain = run(toAwaitSource(), text('https://disk.yandex.ru/d/FakeKey1'), ctx({ folder_upload: false }));
    assert.deepEqual(plain.effects, [{ type: 'probe_source', source_kind: 'yandex_public', url: 'https://disk.yandex.ru/d/FakeKey1', maybe_folder: true }]);
  } finally {
    global.URL = RealURL;
  }
});

function docsCardFor(items) {
  const s = toAwaitSource();
  const listed = run(s, text('https://disk.yandex.ru/d/FakeKey1'), ctx({ folder_upload: true }));
  const ask = onEffectResult(listed.session, { type: 'probe_source', ok: false, error: 'folder' }, ctx({ folder_upload: true }));
  const card = onEffectResult(ask.session, { type: 'list_yandex_folder', ok: true, listing: { type: 'dir', _embedded: { items } } }, ctx({ folder_upload: true }));
  return run(card.session, btn('new:upload'), ctx({ folder_upload: true }));
}

test('folder docs: too little text says how many chars, ends dialog, no buttons', () => {
  const go = docsCardFor([{ type: 'file', name: 'Расшифровка.pdf', path: '/Расшифровка.pdf', size: 18000, mime_type: 'application/pdf' }]);
  assert.equal(go.effects[0].type, 'extract_folder_docs');
  const short = 'Процесс согласования договора. '.repeat(60).slice(0, 1352);
  const r = onEffectResult(go.session, { type: 'extract_folder_docs', ok: true, files: [{ key: go.effects[0].files[0].key, ok: true, text: short }] }, ctx({ folder_upload: true }));
  assert.equal(r.effects.length, 0);
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /В документах слишком мало текста для лекции \(1352 символа, нужно от 2 000\)/);
  assert.ok(!r.outgoing[0].buttons || r.outgoing[0].buttons.length === 0);
});

test('folder docs: unreadable file names the file and mentions a scan', () => {
  const go = docsCardFor([{ type: 'file', name: 'Скан.pdf', path: '/Скан.pdf', size: 18000, mime_type: 'application/pdf' }]);
  const r = onEffectResult(go.session, { type: 'extract_folder_docs', ok: true, files: [{ key: go.effects[0].files[0].key, ok: false, text: '', error: 'no_text' }] }, ctx({ folder_upload: true }));
  assert.equal(r.session, null);
  assert.match(r.outgoing[0].text, /Не удалось прочитать файл «Скан\.pdf» — возможно, это скан без текста/);
  assert.ok(!r.outgoing[0].buttons || r.outgoing[0].buttons.length === 0);
});
