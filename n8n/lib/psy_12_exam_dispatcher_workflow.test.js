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

// ---- exam generation: prompt rules and the MCQ guards (synthetic data only) ----

function runGenParse(llmContent, plan) {
  const wf = loadWf();
  const code = nodeByName(wf, 'Run — Gen Parse').parameters.jsCode;
  const C = {
    workflow_name: 't', workflow_version: 'v', llm_model: 'm',
    prices_usd_per_1m: { miss: 0.3, hit: 0.006, out: 1.2 },
    prompt_versions: { generate: 'exam_gen_v3' },
  };
  const item = { item_id: 'it-1', coverage: 'strong', ...plan };
  const resp = { model: 'm', choices: [{ message: { content: JSON.stringify(llmContent) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } };
  const nodes = {
    'Run — Init': { constants: C },
    'DB — Claim Job': { exam_set_id: 'set-1' },
  };
  const dollar = (name) => {
    if (name === 'Run — Gen Build Request') return { all: () => [{ json: item }] };
    if (name in nodes) return { first: () => ({ json: nodes[name] }) };
    throw new Error(`no data for ${name}`);
  };
  const fn = new Function('$', 'items', code);
  const out = fn(dollar, [{ json: resp }]).map((x) => x.json);
  return JSON.parse(out[0].fields_json);
}

const BASE = {
  grounded: true,
  etalon: 'Фоо — условное понятие для проверки разбора.',
  bullets: ['пункт'],
  explanation_simple: 'Пример.',
};
const mcq = (extra) => ({
  correct: 'Фоо — это условное понятие',
  wrong: ['Бар — это условное понятие', 'Баз — это условное понятие', 'Квукс — это условное понятие'],
  why_wrong: ['а', 'б', 'в'],
  ...extra,
});

test('psy_12 generation prompt: polarity, supported pairs, no tell-tale words, self-check; version bumped', () => {
  const wf = loadWf();
  const code = nodeByName(wf, 'Run — Gen Build Request').parameters.jsCode;
  assert.match(code, /полярностью/);
  assert.match(code, /нормальный или положительный случай/);
  assert.match(code, /пар, которые прямо есть во фрагментах/);
  assert.match(code, /«только», «исключительно»/);
  assert.match(code, /key_matches_question/);
  assert.match(code, /one_correct/);
  assert.match(code, /pairs_supported/);
  assert.match(nodeByName(wf, 'Run — Init').parameters.jsCode, /generate: 'exam_gen_v3'/);
});

test('psy_12 Gen Parse: a clean MCQ is kept, answer slot is deterministic', () => {
  const f = runGenParse({ ...BASE, mcq: mcq({ check: { key_matches_question: true, one_correct: true, pairs_supported: true } }) });
  assert.ok(f.answer_key);
  assert.equal(f['choice_' + f.answer_key.toLowerCase()], 'Фоо — это условное понятие');
});

test('psy_12 Gen Parse: self-check false → no MCQ (own-words mode), etalon kept', () => {
  for (const k of ['key_matches_question', 'one_correct', 'pairs_supported']) {
    const f = runGenParse({ ...BASE, mcq: mcq({ check: { key_matches_question: true, one_correct: true, pairs_supported: true, [k]: false } }) });
    assert.equal(f.answer_key, null, k);
    assert.equal(f.choice_a, null, k);
    assert.match(f.etalon, /Фоо/);
  }
});

test('psy_12 Gen Parse: absolutes only in wrong options, or «все перечисленные», drop the MCQ', () => {
  const abs = runGenParse({
    ...BASE,
    mcq: mcq({ wrong: ['Бар — только условное понятие', 'Баз — исключительно условное понятие', 'Квукс — условное понятие'] }),
  });
  assert.equal(abs.answer_key, null);
  const all = runGenParse({ ...BASE, mcq: mcq({ wrong: ['Бар', 'Баз', 'Все перечисленное верно'] }) });
  assert.equal(all.answer_key, null);
  // the word is fine when the correct option has it too
  const both = runGenParse({
    ...BASE,
    mcq: mcq({ correct: 'Фоо — только условное понятие', wrong: ['Бар — только условное понятие', 'Баз — исключительно условное понятие', 'Квукс'] }),
  });
  assert.ok(both.answer_key);
  // a missing check is accepted (older outputs)
  assert.ok(runGenParse({ ...BASE, mcq: mcq() }).answer_key);
});

test('psy_12 generation prompt v3: etalon answers every part of the question, defines named terms, stays on topic', () => {
  const wf = loadWf();
  const code = nodeByName(wf, 'Run — Gen Build Request').parameters.jsCode;
  assert.match(code, /ответить на КАЖДУЮ часть/);
  assert.match(code, /Каждый термин, названный в вопросе, определи/);
  assert.match(code, /Не уходи в соседние темы/);
  assert.match(code, /etalon_check/);
  assert.match(code, /covers_every_part/);
  assert.match(code, /defines_named_terms/);
  assert.match(code, /on_topic/);
});

test('psy_12 Gen Parse: etalon_check does not break parsing and the etalon is kept', () => {
  const f = runGenParse({ ...BASE, etalon_check: { covers_every_part: true, defines_named_terms: true, on_topic: true }, mcq: null });
  assert.match(f.etalon, /Фоо/);
  assert.equal(f.answer_key, null);
});

test('every Code node compiles (no duplicate top-level declarations from embedded bundles)', () => {
  const wf = JSON.parse(fs.readFileSync(WF, 'utf8'));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const bad = [];
  for (const n of wf.nodes) {
    const js = n.parameters && n.parameters.jsCode;
    if (!js) continue;
    try {
      // compile only, never run
      new AsyncFunction('$input', 'items', '$', '$json', js); // eslint-disable-line no-new
    } catch (e) {
      bad.push(`${n.name}: ${e.message}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('embedded lib bundles load at runtime (every require() is embedded in the same node)', () => {
  const wf = JSON.parse(fs.readFileSync(WF, 'utf8'));
  const bad = [];
  for (const n of wf.nodes) {
    const js = n.parameters && n.parameters.jsCode;
    if (!js || !js.includes('const __mods = {};')) continue;
    const start = js.indexOf('const __mods = {};');
    const re = /^const \{[^}]*\} = __mods\['[a-z_]+'\];$/gm;
    let end = -1;
    let m;
    while ((m = re.exec(js))) end = m.index + m[0].length;
    // run only the module bundle part (pure library code, no n8n globals)
    const part = js.slice(start, end);
    try {
      new Function(part)(); // eslint-disable-line no-new-func
    } catch (e) {
      bad.push(`${n.name}: ${e.message}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('detail pregen requeue resets attempts only after a productive batch', () => {
  const wf = JSON.parse(fs.readFileSync(WF, 'utf8'));
  const n = wf.nodes.find((x) => x.name === 'DB — Detail Job Done');
  const sql = n.parameters.query;
  assert.match(sql, /attempts = CASE/);
  assert.match(sql, /\{detail,ready\}/);
  assert.match(sql, /ELSE j\.attempts/);
});
