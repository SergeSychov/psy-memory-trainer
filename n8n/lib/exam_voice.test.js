'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const v = require('./exam_voice');

const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const ready = { detail_status: 'ready', detail_text: 'текст', voice_enabled: true };

test('callback id fits Telegram 64-byte limit and round-trips', () => {
  const cb = v.voiceCallbackId(ID);
  assert.equal(cb, 'exam:voice:' + ID);
  assert.ok(Buffer.byteLength(cb, 'utf8') <= 64);
  assert.equal(v.parseVoiceCallback(cb), ID);
  assert.equal(v.voiceCallbackId('nope'), null);
  assert.equal(v.parseVoiceCallback('exam:voice:123'), null);
  assert.equal(v.parseVoiceCallback('exam:more:1'), null);
});

test('button only for enabled users and sent detail', () => {
  const list = [{ text: 'a', buttons: [] }, { text: 'b', buttons: [] }];
  const out = v.addVoiceButton(list, ready, ID, 2);
  assert.deepEqual(out[1].buttons, [[{ label: '🎧 Послушать', id: 'exam:voice:' + ID }]]);
  assert.deepEqual(out[0].buttons, []);
  assert.deepEqual(list[1].buttons, [], 'input not mutated');
  assert.deepEqual(v.addVoiceButton(list, { ...ready, voice_enabled: false }, ID, 2), list);
  assert.deepEqual(v.addVoiceButton(list, { ...ready, voice_enabled: 't' }, ID, 2)[1].buttons.length, 1);
  assert.deepEqual(v.addVoiceButton(list, { ...ready, detail_status: 'pending' }, ID, 2), list);
  assert.deepEqual(v.addVoiceButton(list, ready, ID, 0), list);
  assert.deepEqual(v.addVoiceButton(list, null, ID, 2), list);
  const withBtn = [{ text: 'x', buttons: [[{ label: 'k', id: 'exam:next' }]] }];
  assert.deepEqual(v.addVoiceButton(withBtn, ready, ID, 1), withBtn);
});

test('decide: cached / generate / refuse / drop', () => {
  const plan = { chat_id: '1', user_id: 'u', item_id: ID };
  const cached = v.decideVoice(plan, { action: 'cached', tg_file_id: 'F', ordinal: 3 });
  assert.equal(cached.route, 'cached');
  assert.equal(cached.file_id, 'F');
  assert.equal(cached.title, 'Подробнее — вопрос 3');
  const gen = v.decideVoice(plan, { action: 'generate', detail_text: 'abc', text_hash: 'h', ordinal: 1 });
  assert.equal(gen.route, 'generate');
  assert.equal(gen.text_hash, 'h');
  assert.match(gen.message, /Собираю голосовое/);
  assert.equal(gen.file_name, 'podrobnee_1.mp3');
  for (const r of Object.keys(v.REFUSE_TEXT)) {
    const d = v.decideVoice(plan, { action: 'refuse', reason: r });
    assert.equal(d.route, 'refuse');
    assert.equal(d.message, v.REFUSE_TEXT[r]);
  }
  assert.equal(v.decideVoice(plan, {}).route, 'refuse');
  assert.equal(v.decideVoice({}, { action: 'cached', tg_file_id: 'F' }).route, 'drop');
  assert.equal(v.decideVoice(plan, { action: 'generate', detail_text: '  ' }).route, 'refuse');
});

test('voiceResult reads both wrapped and unwrapped Telegram output', () => {
  assert.deepEqual(v.voiceResult({ ok: true, result: { audio: { file_id: 'A', duration: 200, file_size: 10 } } }),
    { ok: true, file_id: 'A', duration_s: 200, bytes: 10 });
  assert.equal(v.voiceResult({ audio: { file_id: 'B' } }).file_id, 'B');
  const bad = v.voiceResult({ error: 'Bad Request: chat not found' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /chat not found/);
});
