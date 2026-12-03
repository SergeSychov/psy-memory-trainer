'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  PUSH_MAX_BYTES,
  PUSH_PATH,
  sanitizeInboxName,
  buildPushBody,
  parsePushResponse,
} = require('./tg_file_push');

test('push cap is 20 MiB; path is internal/push-file', () => {
  assert.equal(PUSH_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(PUSH_PATH, 'internal/push-file');
});

test('buildPushBody accepts a file_id and optional inbox name', () => {
  const a = buildPushBody({ file_id: 'BAADBAADabc-def_12' });
  assert.deepEqual(a, { ok: true, body: { file_id: 'BAADBAADabc-def_12' } });
  const b = buildPushBody({ file_id: 'BAADBAADabc-def_12', inbox_name: 'tg_1_2.pdf' });
  assert.deepEqual(b, { ok: true, body: { file_id: 'BAADBAADabc-def_12', inbox_name: 'tg_1_2.pdf' } });
});

test('buildPushBody rejects URL-like fields (no SSRF smuggling)', () => {
  for (const key of ['url', 'upload_url', 'file_path', 'file_url', 'endpoint', 'host', 'target']) {
    const r = buildPushBody({ file_id: 'BAADBAADabc-def_12', [key]: 'https://evil.example/x' });
    assert.equal(r.ok, false, key);
    assert.equal(r.error, 'bad_request');
  }
});

test('buildPushBody rejects a bad file_id or inbox name', () => {
  assert.equal(buildPushBody({ file_id: 'abc' }).error, 'bad_file_id');
  assert.equal(buildPushBody({ file_id: 'http://evil' }).error, 'bad_file_id');
  assert.equal(buildPushBody({ file_id: '../etc/passwdxxxxx' }).error, 'bad_file_id');
  assert.equal(buildPushBody({ file_id: 'BAADBAADabc-def_12', inbox_name: '../etc' }).error, 'bad_inbox_name');
  assert.equal(buildPushBody({ file_id: 'BAADBAADabc-def_12', inbox_name: 'x.part' }).error, 'bad_inbox_name');
  assert.equal(buildPushBody({ file_id: 'BAADBAADabc-def_12', inbox_name: 'inbox/x.pdf' }).error, 'bad_inbox_name');
  assert.equal(buildPushBody(null).error, 'bad_request');
});

test('sanitizeInboxName matches whisper inbox rules', () => {
  assert.equal(sanitizeInboxName('tg_1_2.pdf'), 'tg_1_2.pdf');
  assert.equal(sanitizeInboxName('a'), 'a');
  assert.equal(sanitizeInboxName('.hidden'), null);
  assert.equal(sanitizeInboxName('x.part'), null);
  assert.equal(sanitizeInboxName(''), null);
});

test('parsePushResponse reads a successful inbox path and size', () => {
  const r = parsePushResponse(200, { ok: true, path: 'inbox/tg_1_2.pdf', size_bytes: 1234 });
  assert.deepEqual(r, { ok: true, path: 'inbox/tg_1_2.pdf', size_bytes: 1234 });
});

test('parsePushResponse does not treat a non-inbox path as trusted', () => {
  const r = parsePushResponse(200, { ok: true, path: '/etc/passwd', size_bytes: 12 });
  assert.deepEqual(r, { ok: true, size_bytes: 12 });
});

test('parsePushResponse maps Worker error codes', () => {
  assert.equal(parsePushResponse(413, { ok: false, error: 'too_large' }).error, 'too_large');
  assert.equal(parsePushResponse(401, { ok: false, error: 'unauthorized' }).error, 'unauthorized');
  assert.equal(parsePushResponse(502, { ok: false }).error, 'upload_failed');
  assert.equal(parsePushResponse(200, { ok: true, size_bytes: 0 }).ok, false);
});
