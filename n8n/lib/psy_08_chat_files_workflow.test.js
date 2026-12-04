'use strict';

/**
 * Chat files go Telegram -> Cloudflare Worker (push-file) -> whisper /inbox/upload (upload v1, option C).
 * Synthetic checks on the local psy_08 export. No n8n API, no secrets, no hosts.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WF = path.join(__dirname, '..', 'workflows', 'psy_08_telegram_quiz.json');
const raw = fs.readFileSync(WF, 'utf8');
const wf = JSON.parse(raw);
const byName = (n) => {
  const x = wf.nodes.find((k) => k.name === n);
  assert.ok(x, `missing node ${n}`);
  return x;
};
const targets = (from, out = 0) => ((wf.connections[from] || {}).main || [])[out].map((c) => c.node);

test('the old downloading nodes are gone, the Worker push node is wired in', () => {
  assert.ok(!wf.nodes.some((n) => n.name === 'TG — Get File'));
  assert.ok(!wf.nodes.some((n) => n.name === 'HTTP — Whisper Inbox Upload'));
  assert.deepEqual(targets('IF — Intake Needs Download', 0), ['HTTP — Worker Push File']);
  assert.deepEqual(targets('IF — Intake Needs Download', 1), ['Run — Intake Direct']);
  assert.deepEqual(targets('HTTP — Worker Push File'), ['IF — Intake File Is Text']);
  assert.deepEqual(targets('IF — Intake File Is Text', 0), ['HTTP — Whisper Extract Text']);
  assert.deepEqual(targets('HTTP — Whisper Extract Text'), ['Run — Intake Decode Text']);
  assert.deepEqual(targets('IF — Intake File Is Text', 1), ['Run — Intake Attach Inbox']);
  assert.deepEqual(targets('Run — Intake Attach Inbox'), ['IF — Intake Skip Core']);
  assert.deepEqual(targets('Run — Intake Decode Text'), ['IF — Intake Skip Core']);
});

test('push node: Bearer credential by name, JSON body with file_id + inbox_name only, URL stays a placeholder', () => {
  const n = byName('HTTP — Worker Push File');
  assert.equal(n.parameters.method, 'POST');
  assert.equal(n.parameters.authentication, 'genericCredentialType');
  assert.equal(n.parameters.genericAuthType, 'httpBearerAuth');
  assert.equal(n.credentials.httpBearerAuth.name, 'psy File Push Secret');
  assert.equal(n.parameters.url, 'https://push-url.invalid/__PUSH_FILE_URL__');
  assert.match(n.parameters.jsonBody, /file_id: \$\('Run — Route'\)\.first\(\)\.json\.intake_file_id/);
  assert.match(n.parameters.jsonBody, /inbox_name: \$\('Run — Route'\)\.first\(\)\.json\.intake_inbox_name/);
  assert.doesNotMatch(n.parameters.jsonBody, /url|token|secret/i);
  assert.equal(n.onError, 'continueRegularOutput');
});

test('text extraction goes through whisper extract-text with the whisper credential', () => {
  const n = byName('HTTP — Whisper Extract Text');
  assert.match(n.parameters.url, /\/source\/extract-text$/);
  assert.equal(n.credentials.httpBearerAuth.name, 'psy Whisper token');
  assert.match(n.parameters.jsonBody, /'inbox\/' \+ \$\('Run — Route'\)\.first\(\)\.json\.intake_inbox_name/);
});

test('export has no secrets, hosts or tokens (public repo)', () => {
  assert.doesNotMatch(raw, /webhookId/);
  assert.doesNotMatch(raw, /Bearer [A-Za-z0-9]/);
  assert.doesNotMatch(raw, /workers\.dev|inbox\.|internal\/push/i);
  assert.equal((raw.match(/push-url\.invalid/g) || []).length, 1);
  assert.doesNotMatch(raw, /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/);
});

test('Route code: chat files on, 20 MiB ceiling, forwards use the same file fields', () => {
  const code = byName('Run — Route').parameters.jsCode;
  assert.match(code, /const chatFilesEnabled = true;/);
  assert.match(code, /f\.size_bytes <= 20971520/);
  assert.doesNotMatch(code, /12288/);
});

async function runCode(name, { route, input, pushed }) {
  const code = byName(name).parameters.jsCode;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('$', '$input', code);
  const $ = (n) => {
    if (n === 'Run — Route') return { first: () => ({ json: route }) };
    if (n === 'HTTP — Worker Push File') return { first: () => ({ json: pushed }) };
    throw new Error(`unexpected ref ${n}`);
  };
  return fn($, { first: () => ({ json: input }) });
}

const ROUTE = {
  intake_inbox_name: 'tg_1_2.pdf',
  incoming_event: { kind: 'file', external_chat_id: '42', file: { ref: 'r' } },
};

test('attach: Worker ok -> inbox path goes on to psy_09', async () => {
  const out = await runCode('Run — Intake Attach Inbox', {
    route: ROUTE,
    input: { ok: true, path: 'inbox/tg_1_2.pdf', size_bytes: 1234 },
  });
  assert.equal(out[0].json.skip_exec, false);
  assert.equal(out[0].json.inbox_path, 'inbox/tg_1_2.pdf');
});

test('attach: Worker error / empty / http error -> refuse with a clear text, psy_09 is not called', async () => {
  for (const input of [{ ok: false, error: 'too_large' }, { error: { message: 'x' } }, {}, { ok: true, size_bytes: 0 }]) {
    const out = await runCode('Run — Intake Attach Inbox', { route: ROUTE, input });
    assert.equal(out[0].json.skip_exec, true, JSON.stringify(input));
    assert.match(out[0].json.outgoing[0].text, /Не удалось получить файл/);
    assert.equal(out[0].json.outgoing[0].to.external_chat_id, '42');
  }
});

test('decode text: extracted text becomes a text event; push or extract failure refuses', async () => {
  const route = { ...ROUTE, intake_inbox_name: 'tg_1_3.txt' };
  const ok = await runCode('Run — Intake Decode Text', {
    route,
    pushed: { ok: true, size_bytes: 10 },
    input: { text: '\ufeffПривет, лекция', chars: 14 },
  });
  assert.equal(ok[0].json.skip_exec, false);
  assert.equal(ok[0].json.incoming_event.kind, 'text');
  assert.equal(ok[0].json.incoming_event.text, 'Привет, лекция');
  assert.equal(ok[0].json.incoming_event.file, undefined);
  for (const [pushed, input] of [
    [{ ok: false, error: 'telegram_error' }, { text: 'x' }],
    [{ ok: true, size_bytes: 1 }, { error: { message: 'x' } }],
    [{ ok: true, size_bytes: 1 }, { text: '' }],
  ]) {
    const bad = await runCode('Run — Intake Decode Text', { route, pushed, input });
    assert.equal(bad[0].json.skip_exec, true);
    assert.match(bad[0].json.outgoing[0].text, /Не удалось получить файл/);
  }
});
