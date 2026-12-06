'use strict';

/** Static checks for psy_14_exam_voice / psy_15_voice_file JSON (no network). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'workflows');
const raw14 = fs.readFileSync(path.join(dir, 'psy_14_exam_voice.json'), 'utf8');
const raw15 = fs.readFileSync(path.join(dir, 'psy_15_voice_file.json'), 'utf8');
const w14 = JSON.parse(raw14);
const w15 = JSON.parse(raw15);

test('public base and path are placeholders, no hosts or secrets in git', () => {
  assert.match(raw14, /__VOICE_FILE_BASE__\?f=/);
  assert.match(raw15, /"path": "__VOICE_FILE_PATH__"/);
  for (const raw of [raw14, raw15]) {
    assert.doesNotMatch(raw, /https:\/\//);
    assert.doesNotMatch(raw, /pv-[0-9a-f]{32}/);
    assert.doesNotMatch(raw, /sendVoice/);
  }
});

test('psy_14 talks to psy-tts only over the internal network', () => {
  const urls = w14.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest').map((n) => n.parameters.url);
  assert.ok(urls.length >= 2);
  for (const u of urls) assert.match(u, /http:\/\/psy-tts:8080\//);
});

test('psy_15 serves only 32-hex .mp3 names and answers 404 otherwise', () => {
  const chk = w15.nodes.find((n) => n.name === 'Run — Check File').parameters.jsCode;
  assert.match(chk, /\[0-9a-f\]\{32\}\\\\?\.mp3\$/);
  const names = w15.nodes.map((n) => n.name);
  assert.ok(names.includes('Respond — Not Found'));
  assert.equal(w15.settings.saveDataSuccessExecution, 'none');
});

test('every DB call goes through the 0014 functions', () => {
  const q = w14.nodes.filter((n) => n.type === 'n8n-nodes-base.postgres').map((n) => n.parameters.query).join('\n');
  for (const f of ['claim_exam_voice', 'finish_exam_voice', 'fail_exam_voice']) assert.match(q, new RegExp(`psy\\.${f}\\(`));
});
