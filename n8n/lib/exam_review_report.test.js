'use strict';

/** Report script: synthetic inputs, a stub model, no network beyond localhost, no real data. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const S = require('../scripts/exam_review_report');

const row = (set, o, extra) => ({
  exam_set_id: set, item_id: `id-${set}-${o}`, ordinal: o, question_text: `Вопрос ${o}?`, etalon: `Эталон ${o}. Фоо — понятие.`,
  bullets: ['а', 'б'], choice_a: 'A1', choice_b: 'B1', choice_c: 'C1', choice_d: 'D1', answer_key: 'B', coverage: 'strong', ...extra,
});
const mkSet = (prefix, n, extra) => ({
  items: Array.from({ length: n }, (_, i) => row(prefix + 'x', i + 1, extra && extra(i + 1))),
  fragments: Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i + 1), [{ text: `фрагмент ${i + 1}`, score: 0.7 }]])),
});

test('csv reader: quotes, doubled quotes, newlines inside fields', () => {
  const rows = S.parseCsv('a,b,c\n1,"x, ""y""",3\n"l1\nl2",,z\n');
  assert.deepEqual(rows, [{ a: '1', b: 'x, "y"', c: '3' }, { a: 'l1\nl2', b: '', c: 'z' }]);
});

test('peak / off-peak tier follows the official UTC windows', () => {
  assert.equal(S.tierAt(new Date('2026-12-02T17:00:00Z')), 'offpeak'); // Wed 20:00 MSK
  assert.equal(S.tierAt(new Date('2026-12-02T07:00:00Z')), 'peak');
  assert.equal(S.tierAt(new Date('2026-12-02T02:00:00Z')), 'peak');
  assert.equal(S.tierAt(new Date('2026-12-05T07:00:00Z')), 'offpeak'); // Saturday
});

test('cases: identical secondary set is skipped (hash compare), differing one is reviewed', () => {
  const a = mkSet('aaaa', 3);
  const b = mkSet('bbbb', 3);
  // ids differ but the content is the same
  const collected = { sets: { aaaa: a, bbbb: b } };
  const built = S.buildCases(collected, { primary: 'aaaa', groups: [] }, () => []);
  assert.equal(built.same_sets.identical, true);
  assert.ok(built.cases.every((c) => c.set === 'primary'));
  assert.equal(built.cases.length, 3);
  const b2 = mkSet('bbbb', 3, (o) => (o === 2 ? { etalon: 'другой эталон' } : {}));
  const built2 = S.buildCases({ sets: { aaaa: a, bbbb: b2 } }, { primary: 'aaaa', groups: [] }, () => []);
  assert.equal(built2.same_sets.identical, false);
  assert.equal(built2.same_sets.differing, 1);
  assert.equal(built2.cases.length, 6);
});

test('cases: pre-fix versions come from the CSV group, parts follow the group kind', () => {
  const a = mkSet('aaaa', 4);
  const csv = [
    { exam_set_id: 'aaaaxfull', ordinal: '2', question_text: 'Q2', etalon: 'old etalon', bullets: '["x"]', choice_a: 'a', choice_b: 'b', choice_c: 'c', choice_d: 'd', answer_key: 'C', id: 'old-2' },
    { exam_set_id: 'aaaaxfull', ordinal: '3', question_text: 'Q3', etalon: 'old etalon 3', bullets: '[]', id: 'old-3' },
    { exam_set_id: 'zzzz', ordinal: '2', question_text: 'other set', id: 'other' },
  ];
  const built = S.buildCases({ sets: { aaaa: a } }, { primary: 'aaaa', groups: [{ kind: 'mcq_key', ordinals: [2], csv: 'f1' }, { kind: 'etalon', ordinals: [3, 9], csv: 'f1' }] }, () => csv);
  const pre = built.cases.filter((c) => c.variant === 'prefix');
  assert.deepEqual(pre.map((c) => [c.kind, c.ordinal, c.parts.join('+')]), [['mcq_key', 2, 'mcq'], ['etalon', 3, 'etalon']]);
  assert.equal(pre[0].item.answer_key, 'C');
  assert.ok(built.notes.some((n) => /no backup row for ordinal 9/.test(n)));
  const cur = built.cases.filter((c) => c.variant === 'current');
  assert.deepEqual(cur.find((c) => c.ordinal === 2).touched, ['mcq_key']);
  assert.deepEqual(cur.find((c) => c.ordinal === 1).touched, []);
});

function stubCall(handler) {
  let calls = 0;
  return {
    get calls() { return calls; },
    fn: async (body) => {
      calls += 1;
      const user = body.messages[1].content;
      const content = handler(body, user);
      return { choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 2000, completion_tokens: 100, prompt_cache_hit_tokens: 0 } };
    },
  };
}

const mcqOk = { own_choice: 'B', also_defensible: [], absurd: [], pairs_supported: true, issues: [] };
const etaOk = { covers_every_part: true, defines_named_terms: true, on_topic: true, ungrounded_claims: [], contradiction: false, issues: [] };

test('run: HARD budget stops before the call that could exceed it; results are resumable', async () => {
  const built = S.buildCases({ sets: { aaaa: mkSet('aaaa', 5) } }, { primary: 'aaaa', groups: [] }, () => []);
  const stub = stubCall((body) => (/own_choice/.test(body.messages[0].content) ? mcqOk : etaOk));
  const first = await S.runCalls(built.cases, { budget: 0.004, call: stub.fn });
  assert.ok(first.stopped && first.stopped.reason === 'budget');
  assert.ok(first.spent_peak <= 0.004);
  assert.ok(first.results.length < 10);
  // each stub call is priced from reported usage: 2000 in * 0.3 + 100 out * 1.2 per 1M
  assert.ok(Math.abs(first.results[0].cost_peak - (2000 * 0.3 + 100 * 1.2) / 1e6) < 1e-9);
  const calls1 = stub.calls;
  const firstLen = first.results.length;
  const second = await S.runCalls(built.cases, { budget: 1, call: stub.fn, results: first.results });
  assert.equal(second.stopped, null);
  assert.equal(second.results.length, 10); // 5 items x (mcq + etalon)
  assert.equal(stub.calls - calls1, 10 - firstLen);
});

test('run: a failing call costs nothing, is recorded, and does not stop the run', async () => {
  const built = S.buildCases({ sets: { aaaa: mkSet('aaaa', 1) } }, { primary: 'aaaa', groups: [] }, () => []);
  let n = 0;
  const r = await S.runCalls(built.cases, { budget: 1, call: async () => { n += 1; throw new Error('http_500 Bearer sk-secret'); } });
  assert.equal(n, 2);
  assert.equal(r.spent_peak, 0);
  assert.ok(r.results.every((x) => x.error && !/sk-secret/.test(x.error)));
});

test('summary: recall on pre-fix versions, false alarms on untouched items only', async () => {
  const set = mkSet('aaaa', 4);
  const csv = [
    { exam_set_id: 'aaaax', ordinal: '1', question_text: 'Вопрос 1?', etalon: 'e', bullets: '[]', choice_a: 'a', choice_b: 'b', choice_c: 'c', choice_d: 'd', answer_key: 'A', id: 'p1' },
    { exam_set_id: 'aaaax', ordinal: '2', question_text: 'Вопрос 2?', etalon: 'e', bullets: '[]', choice_a: 'a', choice_b: 'b', choice_c: 'c', choice_d: 'd', answer_key: 'B', id: 'p2' },
  ];
  const built = S.buildCases({ sets: { aaaa: set } }, { primary: 'aaaa', groups: [{ kind: 'mcq_key', ordinals: [1, 2], csv: 'f' }] }, () => csv);
  // the critic disagrees with the pre-fix key of item 1 only; it flags the etalon of untouched item 4
  const stub = stubCall((body, user) => {
    if (/own_choice/.test(body.messages[0].content)) return user.includes('Вопрос 1?') ? { ...mcqOk, own_choice: 'C', own_quote: 'фрагмент 1' } : mcqOk;
    return user.includes('Вопрос 4?') ? { ...etaOk, defines_named_terms: false, undefined_term: 'Вопрос 4', term_fragment_quote: 'фрагмент 4' } : etaOk;
  });
  const run = await S.runCalls(built.cases, { budget: 1, call: stub.fn });
  const rep = S.summarize(built.cases, run.results);
  assert.equal(rep.recall.mcq_key.n, 2);
  assert.equal(rep.recall.mcq_key.caught, 1);
  assert.deepEqual(rep.recall.mcq_key.missed, [2]);
  assert.equal(rep.false_alarms.untouched_items, 2); // ordinals 3 and 4
  assert.equal(rep.false_alarms.flagged, 1);
  assert.deepEqual(rep.false_alarms.items[0].codes, ['term_undefined']);
  assert.equal(rep.residual_on_fixed.n, 2);
  const md = S.renderReport(rep, { notes: [] });
  assert.match(md, /caught 1 of 2/);
  assert.doesNotMatch(md, /Вопрос \d/); // no question text in the report
});

test('main: no key -> nothing called, exit 3; dry-run needs no key and prints a projection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-'));
  const built = S.buildCases({ sets: { aaaa: mkSet('aaaa', 2) } }, { primary: 'aaaa', groups: [] }, () => []);
  fs.writeFileSync(path.join(dir, 'cases.json'), JSON.stringify(built));
  const logs = [];
  const orig = [console.log, console.error];
  console.log = (m) => logs.push(String(m));
  console.error = (m) => logs.push(String(m));
  try {
    assert.equal(await S.main(['run', '--out', dir], {}), 3);
    assert.equal(await S.main(['run', '--out', dir, '--dry-run'], {}), 0);
  } finally {
    [console.log, console.error] = orig;
  }
  assert.ok(logs.some((l) => /LLM_API_KEY is not set/.test(l)));
  const dry = JSON.parse(logs.find((l) => l.includes('dry_run')));
  assert.equal(dry.calls, 4);
  assert.ok(dry.projected_peak_usd > 0 && dry.projected_offpeak_usd < dry.projected_peak_usd);
  assert.ok(!fs.existsSync(path.join(dir, 'results.jsonl')));
});

test('llmCall talks to LLM_BASE_URL with a bearer key and never echoes it on errors', async () => {
  let seenAuth = null;
  const srv = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    if (req.url.endsWith('/chat/completions') && req.headers.authorization === 'Bearer test-key') {
      res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    } else {
      res.statusCode = 401;
      res.end('no');
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const resp = await S.llmCall({ model: 'm', messages: [] }, { LLM_BASE_URL: base, LLM_API_KEY: 'test-key' });
    assert.equal(resp.usage.prompt_tokens, 1);
    assert.equal(seenAuth, 'Bearer test-key');
    await assert.rejects(() => S.llmCall({}, { LLM_BASE_URL: base, LLM_API_KEY: 'wrong-key' }), (e) => /http_401/.test(e.message) && !/wrong-key/.test(e.message));
    await assert.rejects(() => S.llmCall({}, { LLM_BASE_URL: base }), /LLM_API_KEY is not set/);
  } finally {
    srv.close();
  }
});

test('run (thinking, actual basis): thinking per kind, WORST-case gate never passes the budget, order is respected', async () => {
  const built = S.buildCases({ sets: { aaaa: mkSet('aaaa', 4) } }, { primary: 'aaaa', groups: [] }, () => []);
  const seen = [];
  const stub = stubCall((body) => {
    seen.push([/own_choice/.test(body.messages[0].content) ? 'mcq' : 'etalon', body.thinking.type, body.max_tokens]);
    return /own_choice/.test(body.messages[0].content) ? mcqOk : etaOk;
  });
  const r = await S.runCalls(built.cases, {
    budget: 0.02, budget_basis: 'actual', thinking: { mcq: true, etalon: false }, call: stub.fn,
    order: (calls) => calls.slice().sort((a, b) => (a.part === b.part ? 0 : a.part === 'mcq' ? -1 : 1)),
  });
  assert.deepEqual(seen.slice(0, 4).map((x) => x[0]), ['mcq', 'mcq', 'mcq', 'mcq']);
  assert.ok(seen.filter((x) => x[0] === 'mcq').every((x) => x[1] === 'enabled' && x[2] === 4000));
  assert.ok(seen.filter((x) => x[0] === 'etalon').every((x) => x[1] === 'disabled'));
  assert.ok(r.spent_actual <= 0.02);
  // a budget below one worst-case call (max_tokens of output) stops before the first call
  const tight = await S.runCalls(built.cases, { budget: 0.0005, budget_basis: 'actual', thinking: true, call: stub.fn });
  assert.equal(tight.results.length, 0);
  assert.equal(tight.stopped.reason, 'budget');
});
