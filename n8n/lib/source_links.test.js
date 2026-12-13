'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS, extractUrls, classifySource, checkLimits } = require('./source_links');

const GID = 'AbCdEfGhIjKlMnOpQrStUvWxYz_-0123';

test('LIMITS has the agreed numbers and is frozen', () => {
  assert.equal(LIMITS.default_quota, 2);
  assert.equal(LIMITS.max_duration_sec, 7200);
  assert.equal(LIMITS.duration_tolerance_sec, 60);
  assert.equal(LIMITS.chat_files_enabled, true);
  assert.equal(LIMITS.chat_file_max_bytes, 20 * 1024 * 1024);
  assert.equal(LIMITS.link_max_bytes, 4 * 1024 * 1024 * 1024);
  assert.equal(LIMITS.text_min_chars, 2000);
  assert.equal(LIMITS.exam_list_min_chars, 200);
  assert.ok(LIMITS.exam_list_min_chars < LIMITS.text_min_chars);
  assert.equal(LIMITS.text_max_chars, 250000);
  assert.equal(LIMITS.doc_link_max_bytes, 40 * 1024 * 1024);
  assert.equal(LIMITS.doc_max_pages, 300);
  assert.equal(LIMITS.daily_cap, 10);
  assert.equal(LIMITS.max_failures_24h, 5);
  assert.equal(LIMITS.monthly_budget_usd, 5);
  assert.equal(LIMITS.stop_ratio, 0.8);
  assert.equal(LIMITS.session_ttl_min, 30);
  assert.ok(Object.isFrozen(LIMITS));
});

test('extractUrls: finds links, trims punctuation, keeps order', () => {
  const urls = extractUrls('Вот ссылка: https://example.com/a.mp4, и ещё (https://example.org/b).');
  assert.deepEqual(urls, ['https://example.com/a.mp4', 'https://example.org/b']);
});

test('extractUrls: bare Yandex/Drive hosts get https://', () => {
  assert.deepEqual(extractUrls('yadi.sk/i/abcdef123456'), ['https://yadi.sk/i/abcdef123456']);
  assert.deepEqual(extractUrls('глянь drive.google.com/file/d/X/view'), ['https://drive.google.com/file/d/X/view']);
});

test('extractUrls: empty / non-string / no links', () => {
  assert.deepEqual(extractUrls(''), []);
  assert.deepEqual(extractUrls(null), []);
  assert.deepEqual(extractUrls(undefined), []);
  assert.deepEqual(extractUrls(42), []);
  assert.deepEqual(extractUrls('просто текст без ссылок'), []);
});

test('extractUrls: surfaces dangerous schemes so classify can refuse them', () => {
  const urls = extractUrls('file:///etc/passwd ftp://example.com/x');
  assert.equal(urls.length, 2);
  for (const u of urls) assert.equal(classifySource(u).error, 'unsupported_link');
});

test('extractUrls: capped number of urls', () => {
  const text = Array.from({ length: 50 }, (_, i) => `https://example.com/${i}`).join(' ');
  assert.equal(extractUrls(text).length, LIMITS.max_urls_considered);
});

// ---- Yandex ----

test('yandex: /i/ on disk.yandex.ru, .com and yadi.sk', () => {
  for (const host of ['disk.yandex.ru', 'disk.yandex.com', 'yadi.sk']) {
    const r = classifySource(`https://${host}/i/AbCdEf123_-x`);
    assert.equal(r.kind, 'yandex_public');
    assert.equal(r.canonical, `https://${host}/i/AbCdEf123_-x`);
    assert.equal(r.error, undefined);
    assert.ok(!r.maybe_folder);
  }
});

test('yandex: /d/ is accepted but flagged maybe_folder', () => {
  const r = classifySource('https://yadi.sk/d/AbCdEf123_-x');
  assert.equal(r.kind, 'yandex_public');
  assert.equal(r.maybe_folder, true);
});

test('yandex: tracking params and fragments dropped, uppercase host normalised', () => {
  const r = classifySource('https://DISK.Yandex.RU/i/AbCdEf123?utm_source=tg&fbclid=1#frag');
  assert.equal(r.kind, 'yandex_public');
  assert.equal(r.canonical, 'https://disk.yandex.ru/i/AbCdEf123');
});

test('yandex: subpaths, client pages, short keys are refused', () => {
  for (const u of [
    'https://disk.yandex.ru/d/AbCdEf123/sub/file.mp4',
    'https://disk.yandex.ru/client/disk',
    'https://disk.yandex.ru/i/ab',
    'https://disk.yandex.ru/',
    'https://disk.yandex.ru/x/AbCdEf123',
  ]) {
    assert.equal(classifySource(u).error, 'unsupported_link', u);
  }
});

// ---- Google Drive ----

test('gdrive: file/d/<id>/view, open?id=, uc?id= all give canonical file link', () => {
  const want = `https://drive.google.com/file/d/${GID}/view`;
  for (const u of [
    `https://drive.google.com/file/d/${GID}/view?usp=sharing`,
    `https://drive.google.com/file/d/${GID}/edit`,
    `https://drive.google.com/file/d/${GID}`,
    `https://drive.google.com/open?id=${GID}`,
    `https://drive.google.com/uc?id=${GID}`,
    `https://drive.google.com/uc?export=download&id=${GID}`,
    `https://drive.google.com/u/0/open?id=${GID}`,
  ]) {
    const r = classifySource(u);
    assert.equal(r.kind, 'gdrive_public', u);
    assert.equal(r.canonical, want, u);
  }
});

test('gdrive: id with underscore is accepted (not unsupported_link)', () => {
  // Real Drive ids often contain `_`; character class must keep `_` as a literal.
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  assert.ok(id.includes('_'));
  const r = classifySource(`https://drive.google.com/file/d/${id}/view?usp=sharing`);
  assert.equal(r.kind, 'gdrive_public');
  assert.equal(r.canonical, `https://drive.google.com/file/d/${id}/view`);
  assert.equal(r.error, undefined);
});

test('normalizeLinkText + classify: ZWSP / NBSP / trim around Drive link', () => {
  const { normalizeLinkText, collectSourceUrls, isGdriveId } = require('./source_links');
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const clean = `https://drive.google.com/file/d/${id}/view?usp=sharing`;
  const dirty = `\uFEFF\u200B ${clean}\u00A0\u200C`;
  assert.equal(normalizeLinkText(dirty), clean);
  assert.equal(classifySource(dirty).kind, 'gdrive_public');
  assert.equal(classifySource(dirty).canonical, `https://drive.google.com/file/d/${id}/view`);
  const fromEntities = collectSourceUrls('смотрите файл', [dirty]);
  assert.equal(fromEntities.length, 1);
  assert.equal(classifySource(fromEntities[0]).kind, 'gdrive_public');
  assert.equal(isGdriveId(id), true);
  assert.equal(isGdriveId('short'), false);
});

test('collectSourceUrls: entities first, then text; dedupe', () => {
  const { collectSourceUrls } = require('./source_links');
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const u = `https://drive.google.com/file/d/${id}/view`;
  const urls = collectSourceUrls(`смотрите ${u}`, [u, `\u200B${u}`]);
  assert.equal(urls.length, 1);
  assert.equal(urls[0], u);
});

test('collectSourceUrls: Docs entity + text variants collapse by canonical', () => {
  const { collectSourceUrls } = require('./source_links');
  const id = '1AbCdEfGhI_jKlMnOpQrStUvWxYz0123';
  const a = `https://docs.google.com/document/d/${id}/edit?usp=sharing&rtpof=true&sd=true`;
  const b = `https://docs.google.com/document/d/${id}/edit`;
  const urls = collectSourceUrls(`смотрите ${a}`, [a, b, a]);
  assert.equal(urls.length, 1);
  assert.equal(classifySource(urls[0]).canonical, `https://docs.google.com/document/d/${id}/edit`);
});

test('gdrive: folders get their own code (folder), not unsupported_link', () => {
  for (const u of [`https://drive.google.com/drive/folders/${GID}`, `https://drive.google.com/drive/u/0/folders/${GID}?usp=sharing`]) {
    const r = classifySource(u);
    assert.equal(r.error, 'folder', u);
    assert.equal(r.kind, null);
    assert.equal(r.canonical, null);
  }
});

test('docs.google.com/document/d/<id> → gdrive_public (any query, /edit, /view, /u/N/)', () => {
  const canonical = `https://docs.google.com/document/d/${GID}/edit`;
  for (const u of [
    `https://docs.google.com/document/d/${GID}/edit`,
    `https://docs.google.com/document/d/${GID}/edit?usp=sharing&rtpof=true&sd=true`,
    `https://docs.google.com/document/d/${GID}/view?usp=sharing`,
    `https://docs.google.com/document/u/0/d/${GID}/edit`,
    `https://docs.google.com/document/u/12/d/${GID}/edit?tab=t.0`,
    `https://docs.google.com/document/d/${GID}`,
  ]) {
    const r = classifySource(u);
    assert.equal(r.kind, 'gdrive_public', u);
    assert.equal(r.canonical, canonical, u);
    assert.equal(r.error, undefined, u);
  }
  // underscore / hyphen in id (same isGdriveId)
  const und = 'public_file-id_ABCDEFGH';
  const r2 = classifySource(`https://docs.google.com/document/d/${und}/edit?rtpof=true`);
  assert.equal(r2.kind, 'gdrive_public');
  assert.equal(r2.canonical, `https://docs.google.com/document/d/${und}/edit`);
});

test('Google Sheets / Slides / Forms → unsupported_format (not unsupported_link)', () => {
  for (const u of [
    `https://docs.google.com/spreadsheets/d/${GID}/edit`,
    `https://docs.google.com/presentation/d/${GID}/edit`,
    `https://docs.google.com/forms/d/${GID}/viewform`,
    `https://sheets.google.com/x/${GID}`,
    `https://slides.google.com/x/${GID}`,
    `https://forms.google.com/x/${GID}`,
  ]) {
    const r = classifySource(u);
    assert.equal(r.error, 'unsupported_format', u);
    assert.equal(r.kind, null, u);
  }
});

test('gdrive: bad ids are refused', () => {
  for (const u of [
    'https://drive.google.com/file/d/short/view',
    'https://drive.google.com/open',
    'https://drive.google.com/open?id=bad%20id%20with%20spaces',
    `https://drive.google.com/open?id=${'A'.repeat(201)}`,
    'https://drive.google.com/',
  ]) {
    assert.equal(classifySource(u).error, 'unsupported_link', u);
  }
});

// ---- direct ----

test('direct_url: plain https link, tracking params removed, others kept', () => {
  const r = classifySource('https://Files.Example.com/path/lecture.mp4?token=1&utm_medium=x&fbclid=2#t=10');
  assert.equal(r.kind, 'direct_url');
  assert.equal(r.canonical, 'https://files.example.com/path/lecture.mp4?token=1');
});

test('direct_url: port 443 is fine, other ports are refused', () => {
  assert.equal(classifySource('https://example.com:443/a.mp3').kind, 'direct_url');
  assert.equal(classifySource('https://example.com:8443/a.mp3').error, 'unsupported_link');
  assert.equal(classifySource('https://example.com:80/a.mp3').error, 'unsupported_link');
});

test('direct_url: trailing dot in host is normalised', () => {
  assert.equal(classifySource('https://example.com./a.mp3').canonical, 'https://example.com/a.mp3');
});

test('refuses dangerous / non-https schemes', () => {
  for (const u of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'http://example.com/a.mp4',
    'ftp://example.com/a.mp4',
    'data:text/plain;base64,AAAA',
    'gopher://example.com/',
    '//example.com/a.mp4',
    'example.com/a.mp4',
  ]) {
    assert.equal(classifySource(u).error, 'unsupported_link', u);
  }
});

test('refuses http: even for Yandex / Drive hosts', () => {
  assert.equal(classifySource('http://yadi.sk/i/AbCdEf123').error, 'unsupported_link');
  assert.equal(classifySource(`http://drive.google.com/file/d/${GID}/view`).error, 'unsupported_link');
});

test('refuses IP literals (v4, v6, metadata, obfuscated)', () => {
  for (const u of [
    'https://127.0.0.1/a.mp4',
    'https://[::1]/a.mp4',
    'https://[::ffff:127.0.0.1]/a.mp4',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/a.mp4',
    'https://192.168.1.1/a.mp4',
    'https://8.8.8.8/a.mp4',
    'https://2130706433/a.mp4',
    'https://0x7f.0.0.1/a.mp4',
    'https://0177.0.0.1/a.mp4',
    'https://127.1/a.mp4',
  ]) {
    assert.equal(classifySource(u).error, 'unsupported_link', u);
  }
});

test('refuses localhost and internal-looking hosts', () => {
  for (const u of [
    'https://localhost/a.mp4',
    'https://LOCALHOST/a.mp4',
    'https://foo.localhost/a.mp4',
    'https://printer.local/a.mp4',
    'https://db.internal/a.mp4',
    'https://svc.corp/a.mp4',
    'https://intranet/a.mp4',
    'https://whisper/a.mp4',
  ]) {
    assert.equal(classifySource(u).error, 'unsupported_link', u);
  }
});

test('refuses user:pass@host', () => {
  assert.equal(classifySource('https://user:pass@example.com/a.mp4').error, 'unsupported_link');
  assert.equal(classifySource('https://user@example.com/a.mp4').error, 'unsupported_link');
  assert.equal(classifySource('https://example.com@127.0.0.1/a.mp4').error, 'unsupported_link');
});

test('refuses unicode / punycode hosts', () => {
  assert.equal(classifySource('https://пример.рф/a.mp4').error, 'unsupported_link');
  assert.equal(classifySource('https://xn--e1afmkfd.xn--p1ai/a.mp4').error, 'unsupported_link');
  assert.equal(classifySource('https://exаmple.com/a.mp4').error, 'unsupported_link'); // cyrillic "а"
});

test('refuses garbage, whitespace, control chars, non-strings', () => {
  for (const u of ['', '   ', 'not a url', 'https://', 'https:// example.com', 'https://exa\nmple.com/', 'https://example.com/a b', null, undefined, 5, {}]) {
    assert.equal(classifySource(u).error, 'unsupported_link', String(u));
  }
});

test('refuses very long strings quickly', () => {
  const long = `https://example.com/${'a'.repeat(5000)}`;
  const r = classifySource(long);
  assert.equal(r.error, 'unsupported_link');
  assert.equal(r.canonical, null);
  const huge = `https://example.com/${'a'.repeat(1e6)}`;
  assert.equal(classifySource(huge).error, 'unsupported_link');
  assert.equal(extractUrls(huge).length, 1);
});

test('result never echoes the input url in error results', () => {
  const r = classifySource('https://user:secret-pass@example.com/private/path');
  assert.equal(r.kind, null);
  assert.equal(r.canonical, null);
  assert.ok(!JSON.stringify(r).includes('secret-pass'));
  assert.ok(!JSON.stringify(r).includes('example.com'));
});

test('tracking-only variants canonicalise to the same value (dedupe)', () => {
  const a = classifySource('https://example.com/a.mp4?utm_source=a');
  const b = classifySource('https://example.com/a.mp4?utm_campaign=b&fbclid=zz');
  const c = classifySource('https://example.com/a.mp4');
  assert.equal(a.canonical, c.canonical);
  assert.equal(b.canonical, c.canonical);
});

// ---- limits ----

test('checkLimits: duration ceiling 7200 + 60 tolerance', () => {
  assert.deepEqual(checkLimits({ kind: 'direct_url', duration_sec: 7200 }), { ok: true });
  assert.deepEqual(checkLimits({ kind: 'direct_url', duration_sec: 7260 }), { ok: true });
  assert.deepEqual(checkLimits({ kind: 'direct_url', duration_sec: 7261 }), { ok: false, error: 'too_long' });
});

test('checkLimits: chat_file <= chat_file_max_bytes, link <= 4 GiB', () => {
  assert.equal(checkLimits({ kind: 'chat_file', size_bytes: LIMITS.chat_file_max_bytes }).ok, true);
  assert.deepEqual(checkLimits({ kind: 'chat_file', size_bytes: LIMITS.chat_file_max_bytes + 1 }), { ok: false, error: 'too_large' });
  assert.equal(checkLimits({ kind: 'gdrive_public', size_bytes: 4 * 1024 ** 3 }).ok, true);
  assert.deepEqual(checkLimits({ kind: 'gdrive_public', size_bytes: 4 * 1024 ** 3 + 1 }), { ok: false, error: 'too_large' });
  // 100 MiB is fine for a link but not for a chat file
  assert.equal(checkLimits({ kind: 'yandex_public', size_bytes: 100 * 1024 * 1024 }).ok, true);
  assert.equal(checkLimits({ kind: 'chat_file', size_bytes: 100 * 1024 * 1024 }).ok, false);
});

test('checkLimits: unknown / invalid values pass (re-checked later)', () => {
  assert.equal(checkLimits({ kind: 'direct_url' }).ok, true);
  assert.equal(checkLimits({ kind: 'direct_url', size_bytes: null, duration_sec: null }).ok, true);
  assert.equal(checkLimits({ kind: 'direct_url', duration_sec: NaN }).ok, true);
  assert.equal(checkLimits({ kind: 'direct_url', size_bytes: -1 }).ok, true);
  assert.equal(checkLimits().ok, true);
});

test('checkLimits: too_large is reported before too_long when both exceed', () => {
  assert.equal(checkLimits({ kind: 'chat_file', size_bytes: 1e12, duration_sec: 1e6 }).error, 'too_large');
});

test('checkLimits: text 2000..250000 chars', () => {
  assert.deepEqual(checkLimits({ kind: 'text', text_chars: 200 }), { ok: false, error: 'text_too_short' });
  assert.deepEqual(checkLimits({ kind: 'text', text_chars: 400 }), { ok: false, error: 'text_too_short' });
  assert.deepEqual(checkLimits({ kind: 'text', text_chars: 1999 }), { ok: false, error: 'text_too_short' });
  assert.equal(checkLimits({ kind: 'text', text_chars: 2000 }).ok, true);
  assert.equal(checkLimits({ kind: 'text', text_chars: 250000 }).ok, true);
  assert.equal(checkLimits({ kind: 'text' }).error, 'text_too_short');
});

test('checkLimits: text over 250000 chars is too_long_text (length), never too_large (file size)', () => {
  assert.deepEqual(checkLimits({ kind: 'text', text_chars: 250001 }), { ok: false, error: 'too_long_text' });
  assert.deepEqual(checkLimits({ kind: 'text', text_chars: 5e6 }), { ok: false, error: 'too_long_text' });
  assert.notEqual(checkLimits({ kind: 'text', text_chars: 250001 }).error, 'too_large');
  // size_bytes is used as the fallback measure only for kind=text without text_chars
  assert.equal(checkLimits({ kind: 'text', size_bytes: 250001 }).error, 'too_long_text');
});

test('checkLimits: documents by link <= 40 MiB (pdf/docx/text), media keeps 4 GiB, chat stays at chat_file_max_bytes', () => {
  const MiB = 1024 * 1024;
  for (const resolved_kind of ['pdf', 'docx', 'text']) {
    assert.equal(checkLimits({ kind: 'gdrive_public', resolved_kind, size_bytes: 40 * MiB }).ok, true, resolved_kind);
    assert.deepEqual(checkLimits({ kind: 'gdrive_public', resolved_kind, size_bytes: 40 * MiB + 1 }), { ok: false, error: 'too_large' });
  }
  // media by link is unaffected
  assert.equal(checkLimits({ kind: 'yandex_public', resolved_kind: 'video', size_bytes: 100 * MiB }).ok, true);
  assert.equal(checkLimits({ kind: 'yandex_public', size_bytes: 100 * MiB }).ok, true);
  // chat files: LIMITS.chat_file_max_bytes regardless of kind
  assert.equal(checkLimits({ kind: 'chat_file', resolved_kind: 'pdf', size_bytes: LIMITS.chat_file_max_bytes }).ok, true);
  assert.equal(checkLimits({ kind: 'chat_file', resolved_kind: 'pdf', size_bytes: LIMITS.chat_file_max_bytes + 1 }).error, 'too_large');
  assert.equal(checkLimits({ kind: 'chat_file', size_bytes: LIMITS.chat_file_max_bytes - 1 }).ok, true);
});

test('checkLimits: more than 300 pages is too_long_text; 300 passes; unknown pages pass', () => {
  assert.equal(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf', pages: 300 }).ok, true);
  assert.deepEqual(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf', pages: 301 }), { ok: false, error: 'too_long_text' });
  assert.equal(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf' }).ok, true);
  assert.equal(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf', pages: null }).ok, true);
  assert.equal(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf', pages: NaN }).ok, true);
  // size beats pages when both are over
  assert.equal(checkLimits({ kind: 'direct_url', resolved_kind: 'pdf', pages: 999, size_bytes: 1e10 }).error, 'too_large');
});

test('no URL class (n8n sandbox): every link kind classifies like with URL', () => {
  const samples = [
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit',
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing',
    'https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp',
    'https://disk.yandex.ru/i/AbCdEf123_-x',
    'https://yadi.sk/i/AbCdEf123_-x',
    'https://disk.yandex.ru/d/FakeKey1',
    'https://DISK.Yandex.RU/i/AbCdEf123?utm_source=tg&fbclid=1#frag',
    'https://Files.Example.com/path/lecture.mp4?token=1&utm_medium=x&fbclid=2#t=10',
    'https://example.com:443/a.mp3',
    'https://example.com./a.mp3',
    'https://example.com/лекция.mp3',
    'https://example.com/p?a=b+c&d=e%20f&x=(y)!',
    'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp',
    'http://example.com/a.mp4',
    'http://yadi.sk/i/AbCdEf123',
    'javascript:alert(1)',
    'https://127.0.0.1/a.mp4',
    'https://[::1]/a.mp4',
    'https://2130706433/a.mp4',
    'https://localhost/a.mp4',
    'https://db.internal/a.mp4',
    'https://whisper/a.mp4',
    'https://user:pass@example.com/a.mp4',
    'https://example.com@127.0.0.1/a.mp4',
    'https://пример.рф/a.mp4',
    'https://xn--e1afmkfd.xn--p1ai/a.mp4',
    'https://example.com:8443/a.mp3',
    'https://disk.yandex.ru/d/AbCdEf123/sub/file.mp4',
  ];
  const withUrl = samples.map((u) => classifySource(u));
  const RealURL = global.URL;
  const RealUSP = global.URLSearchParams;
  let noUrl;
  try {
    global.URL = undefined;
    global.URLSearchParams = undefined;
    noUrl = samples.map((u) => classifySource(u));
  } finally {
    global.URL = RealURL;
    global.URLSearchParams = RealUSP;
  }
  samples.forEach((u, i) => assert.deepEqual(noUrl[i], withUrl[i], u));
  assert.equal(noUrl[3].kind, 'yandex_public');
  assert.equal(noUrl[5].maybe_folder, true);
  assert.equal(noUrl[7].kind, 'direct_url');
  assert.equal(noUrl[7].canonical, 'https://files.example.com/path/lecture.mp4?token=1');
  for (const i of [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26]) assert.ok(noUrl[i].error, samples[i]);
});
