'use strict';

/**
 * Synthetic checks on the local psy_12 JSON export (built by build_psy_12_exam_dispatcher.py --local).
 * No n8n API, no secrets.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WF = path.join(__dirname, '..', 'workflows', 'psy_12_exam_dispatcher.json');

function loadWf() {
  const raw = fs.readFileSync(WF, 'utf8');
  assert.doesNotMatch(raw, /webhookId/);
  const wf = JSON.parse(raw);
  assert.equal(wf.active, false);
  return wf;
}

function nodeByName(wf, name) {
  const n = (wf.nodes || []).find((x) => x.name === name);
  assert.ok(n, `missing node: ${name}`);
  return n;
}

test('psy_12: extra files go to whisper extract-text one at a time (single-slot, 409 busy otherwise)', () => {
  const wf = loadWf();
  const n = nodeByName(wf, 'HTTP — Extract Extra Text');
  assert.match(n.parameters.url, /\/source\/extract-text$/);
  const batch = n.parameters.options && n.parameters.options.batching && n.parameters.options.batching.batch;
  assert.ok(batch, 'batching is set');
  assert.equal(batch.batchSize, 1);
  assert.ok(Number(batch.batchInterval) >= 0);
  // a failed file is still skipped, not fatal for the job
  assert.ok(n.onError === 'continueRegularOutput' || n.continueOnFail === true);
});

test('psy_12: busy whisper holds parse as well as embed', () => {
  const wf = loadWf();
  const claim = nodeByName(wf, 'DB — Claim Job');
  const q = claim.parameters.query;
  assert.match(q, /NOT \(\$1::boolean AND c\.step IN \('parse', 'embed'\)\)/);
  assert.match(claim.parameters.options.queryReplacement, /skip_embed/);
  const flags = nodeByName(wf, 'Run — Health Flags');
  assert.match(flags.parameters.jsCode, /skip_embed: busy/);
});
