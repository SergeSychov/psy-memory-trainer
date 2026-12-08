'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'workflows', 'psy_16_etalon_short.json'), 'utf8'));
const node = (n) => wf.nodes.find((x) => x.name === n);

test('psy_16: no private host or webhook path in git, $1 cap, one request at a time', () => {
  const s = JSON.stringify(wf);
  assert.doesNotMatch(s, /aliyuncs|ws-[a-z0-9]{8,}|psy16-[0-9a-f]{8,}/);
  assert.equal(node('In — Webhook').parameters.path, '__PSY16_WEBHOOK_PATH__');
  assert.match(node('Run — Init').parameters.jsCode, /let qwenBase = '';/);
  assert.match(node('Run — Init').parameters.jsCode, /cap_usd: 0\.05/);
  const http = node('HTTP — Qwen Short');
  assert.equal(http.parameters.options.batching.batch.batchSize, 1);
  assert.equal(http.credentials.httpHeaderAuth.name, 'Qwen DashScope');
});

test('psy_16: rejected rows are marked and never re-requested', () => {
  assert.match(node('DB — Load Items').parameters.query, /etalon_short_prompt_version IS NULL/);
  assert.match(node('DB — Save').parameters.query, /':rejected:'/);
});

test('psy_16: hourly schedule on new rows only, ready sets, review finished, retry is explicit', () => {
  const sch = node('In — Schedule');
  assert.equal(sch.parameters.rule.interval[0].hoursInterval, 1);
  const q = node('DB — Load Items').parameters.query;
  assert.match(q, /s\.status = 'ready'/);
  assert.match(q, /review_status, 'legacy'\) <> 'pending'/);
  assert.match(q, /\(\$2::boolean AND/);
  assert.match(node('DB — Load Items').parameters.options.queryReplacement, /retry === true/);
  assert.match(node('DB — Save').parameters.options.queryReplacement, /etalon_short_v2/);
});
