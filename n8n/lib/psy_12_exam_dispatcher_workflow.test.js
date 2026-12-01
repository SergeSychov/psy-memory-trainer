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

test('psy_12: extra files go to whisper extract-text one at a time through a Loop (2 slots, 409 busy beyond)', () => {
  const wf = loadWf();
  const n = nodeByName(wf, 'HTTP — Extract Extra Text');
  assert.match(n.parameters.url, /\/source\/extract-text$/);
  // a failed file is still skipped, not fatal for the job
  assert.ok(n.onError === 'continueRegularOutput' || n.continueOnFail === true);
  const loop = nodeByName(wf, 'Run — Loop Extra Files');
  assert.equal(loop.type, 'n8n-nodes-base.splitInBatches');
  assert.equal(loop.parameters.batchSize, 1);
  const out = (src, i) => ((wf.connections[src] || {}).main || [])[i] || [];
  const to = (src, i) => out(src, i).map((c) => c.node);
  assert.deepEqual(to('IF — Parse Needs Fetch', 0), ['Run — Loop Extra Files']);
  assert.deepEqual(to('IF — Parse Needs Fetch', 1), ['Run — Parse Chunk']);
  assert.deepEqual(to('Run — Loop Extra Files', 0), ['Run — Parse Chunk']);
  assert.deepEqual(to('Run — Loop Extra Files', 1), ['HTTP — Extract Extra Text']);
  assert.deepEqual(to('HTTP — Extract Extra Text', 0), ['Run — Loop Extra Files']);
});

test('psy_12: Ollama embeddings (chunks and questions) are sent one by one through Loops', () => {
  const wf = loadWf();
  const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);
  for (const [gate, loop, httpNode, next] of [
    ['IF — Embed Can Call', 'Run — Loop Chunk Embeddings', 'HTTP — Ollama Embeddings', 'Run — Embed Collect'],
    ['IF — Gen Use Embed', 'Run — Loop Query Embeddings', 'HTTP — Ollama Query Embedding', 'Run — Gen Attach Embedding'],
  ]) {
    const l = nodeByName(wf, loop);
    assert.equal(l.type, 'n8n-nodes-base.splitInBatches');
    assert.equal(l.parameters.batchSize, 1);
    assert.deepEqual(to(gate, 0), [loop]);
    assert.deepEqual(to(gate, 1), [next]);
    assert.deepEqual(to(loop, 0), [next]);
    assert.deepEqual(to(loop, 1), [httpNode]);
    assert.deepEqual(to(httpNode, 0), [loop]);
  }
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
