'use strict';

/**
 * Synthetic checks on the review step of the local psy_12 JSON export (built with --local).
 * No n8n API, no DB, no secrets, no real course text.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WF = path.join(__dirname, '..', 'workflows', 'psy_12_exam_dispatcher.json');
const wf = JSON.parse(fs.readFileSync(WF, 'utf8'));
const node = (name) => {
  const n = wf.nodes.find((x) => x.name === name);
  assert.ok(n, `missing node: ${name}`);
  return n;
};
const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);

const C = {
  workflow_name: 'psy_12_exam_dispatcher',
  workflow_version: 'v',
  llm_model: 'deepseek-flash',
  prices_usd_per_1m: { miss: 0.3, hit: 0.006, out: 1.2 },
  chars_per_token: 2,
  monthly_budget_usd: 5,
  stop_ratio: 0.8,
  // ONE per-set cap for generate + review (no separate review allowance)
  set_cap_usd: 0.2,
  est_review_cost_per_question_usd: 0.0041,
  review_overrun: 1.3,
  max_output_tokens_item: 1100,
  est_output_tokens_item: 450,
  temperature: 0.2,
  top_k: 6,
  match_pool: 12,
  min_chunk_chars: 200,
  term_boost: 0.04,
  max_terms: 6,
  strong_cosine: 0.55,
  strong_ts_rank: 0.05,
  thinking: { type: 'disabled' },
};

function run(name, { items, nodes = {}, all = {} }) {
  const code = node(name).parameters.jsCode;
  const dollar = (n) => {
    if (n in all) return { all: () => all[n].map((json) => ({ json })), first: () => ({ json: all[n][0] }) };
    if (n in nodes) return { first: () => ({ json: nodes[n] }), all: () => [{ json: nodes[n] }] };
    throw new Error(`no data for ${n}`);
  };
  const fn = new Function('$', 'items', code);
  return fn(dollar, items.map((json) => ({ json }))).map((x) => x.json);
}

const FRAGS = ['синтетический фрагмент один', 'синтетический фрагмент два'];
const row = (extra) => ({
  item_id: 'it-1', ordinal: 1, question_text: 'Синтетический вопрос?', etalon: 'Синтетический эталон для проверки.',
  bullets: ['пункт'], choice_a: 'a1', choice_b: 'b1', choice_c: 'c1', choice_d: 'd1', answer_key: 'B', coverage: 'strong',
  gen_flags: [], manual_lock: false, review_status: 'pending', fragments: FRAGS, spent_set_usd: 0, spent_month_usd: 0, ...extra,
});
const mcqResp = (o) => ({
  model: 'm',
  choices: [{ message: { content: JSON.stringify({ stem: { polarity: 'neutral', named_terms: [] }, key_check: { matches_polarity: true, terms_ok: true, counter_argument: '', counter_quote: '', key_is_wrong: false }, own_choice: 'B', own_quote: 'синтетический фрагмент один', also_defensible: [], absurd: [], hint_words: [], pairs_supported: true, issues: [], verdict: 'ok', confidence: 'high', fix: null, ...o }) } }],
  usage: { prompt_tokens: 100, completion_tokens: 40 },
});
const etaResp = (o) => ({
  model: 'm',
  choices: [{ message: { content: JSON.stringify({ covers_every_part: true, defines_named_terms: true, on_topic: true, ungrounded_claims: [], contradiction: false, issues: [], verdict: 'ok', confidence: 'high', fix: null, ...o }) } }],
  usage: { prompt_tokens: 100, completion_tokens: 40 },
});

test('psy_12 review: switch has a review output, unknown step moved to the fallback', () => {
  const rules = node('Run — Switch Step').parameters.rules.values.map((v) => v.outputKey);
  assert.deepEqual(rules, ['parse', 'embed', 'generate', 'review', 'detail']);
  assert.deepEqual(to('Run — Switch Step', 3), ['DB — Review Load Items']);
  assert.deepEqual(to('Run — Switch Step', 4), ['DB — Detail Load Items']);
  assert.deepEqual(to('Run — Switch Step', 5), ['Run — Unknown Step']);
  assert.deepEqual(to('DB — Review Load Items', 0), ['Run — Review Plan']);
  assert.deepEqual(to('Run — Review Plan', 0), ['IF — Review Has Requests']);
  assert.deepEqual(to('IF — Review Has Requests', 0), ['HTTP — Qwen Review']);
  assert.deepEqual(to('IF — Review Has Requests', 1), ['Run — Review Finish']);
  assert.deepEqual(to('HTTP — Qwen Review', 0), ['Run — Review Parse']);
  assert.deepEqual(to('Run — Review Parse', 0), ['DB — Review Save']);
  assert.deepEqual(to('DB — Review Save', 0), ['Run — Review Finish']);
  assert.deepEqual(to('Run — Review Finish', 0), ['IF — Job OK']);
});

test('psy_12 review: Qwen call uses the DashScope header cred, URL from constants, errors continue', () => {
  const n = node('HTTP — Qwen Review');
  assert.equal(n.parameters.authentication, 'genericCredentialType');
  assert.equal(n.parameters.genericAuthType, 'httpHeaderAuth');
  assert.equal(n.credentials.httpHeaderAuth.name, 'Qwen DashScope');
  assert.match(String(n.parameters.url), /critic_compat_base/);
  assert.doesNotMatch(String(n.parameters.url), /aliyuncs|ws-/);
  assert.equal(n.onError, 'continueRegularOutput');
  assert.match(n.parameters.jsonBody, /request_body/);
});

test('psy_12 review: claim, has-work, enqueue and fail-sets know the review step', () => {
  const claim = node('DB — Claim Job').parameters.query;
  assert.match(claim, /c\.step IN \('parse', 'embed', 'generate', 'review', 'detail'\)/);
  // a complaint review runs on a ready set and does not wait for (or block) the set pipeline
  assert.match(claim, /s\.status = 'ready' AND c\.step = 'review' AND \(c\.payload ->> 'item_id'\) IS NOT NULL/);
  assert.match(claim, /p\.step = 'review' AND \(p\.payload ->> 'item_id'\) IS NULL/);
  assert.match(claim, /s\.status = 'ready' AND c\.step = 'detail'/);
  assert.match(node('DB — Has Exam Work').parameters.query, /IN \('parse', 'embed', 'generate', 'review', 'detail'\)/);
  assert.match(node('DB — Enqueue Reviews').parameters.query, /psy\.enqueue_exam_review\(s\.id\)/);
  assert.deepEqual(to('DB — Expire Stale Jobs', 0), ['DB — Enqueue Reviews']);
  assert.deepEqual(to('DB — Enqueue Reviews', 0), ['DB — Finalize Sets']);
  assert.deepEqual(to('DB — Finalize Sets', 0), ['IF — Detail Pregen']);
  assert.deepEqual(to('IF — Detail Pregen', 0), ['DB — Enqueue Details']);
  assert.deepEqual(to('IF — Detail Pregen', 1), ['DB — Fail Sets']);
  assert.deepEqual(to('DB — Enqueue Details', 0), ['DB — Fail Sets']);
  assert.match(
    String(node('IF — Detail Pregen').parameters.conditions.conditions[0].leftValue),
    /detail_pregen_enabled === true/,
  );
  const enqDetail = node('DB — Enqueue Details');
  assert.match(enqDetail.parameters.query, /psy\.enqueue_exam_detail\(s\.id\)/);
  assert.match(enqDetail.parameters.query, /finished_at\s*>=\s*\(\$1::text\)::timestamptz/);
  assert.match(enqDetail.parameters.query, /NULLIF\(\$1::text,\s*''\)\s+IS NOT NULL/);
  assert.match(String(enqDetail.parameters.options.queryReplacement), /detail_pregen_since/);
  const fail = node('DB — Fail Sets').parameters.query;
  assert.match(fail, /j\.step = 'review' AND \(j\.payload ->> 'item_id'\) IS NULL/);
  assert.match(fail, /j\.status IN \('queued', 'running'\)/);
  // terminal detail fail: pending items -> failed (set stays ready); same helper on expire
  assert.match(node('DB — Job Fail').parameters.query, /psy\.fail_exam_detail_pending/);
  assert.match(node('DB — Expire Stale Jobs').parameters.query, /psy\.fail_exam_detail_pending/);
});

test('psy_12 detail pregen: OFF by default; since null; auto SQL gated by finished_at threshold', () => {
  const init = node('Run — Init').parameters.jsCode;
  assert.match(init, /detail_pregen_enabled:\s*false/);
  assert.match(init, /detail_pregen_since:\s*null/);
  assert.match(init, /detail_cap_usd_per_question:\s*0\.005/);
  assert.match(init, /detail:\s*'exam_detail_v1'/);
  const q = node('DB — Enqueue Details').parameters.query;
  assert.doesNotMatch(q, /requeue_exam_detail/);
  assert.match(q, /enqueue_exam_detail/);
});

test('psy_12 review: load SQL takes pending items (set job) or one item (complaint job), stored fragments first', () => {
  const q = node('DB — Review Load Items').parameters.query;
  assert.match(q, /i\.review_status = 'pending'/);
  assert.match(q, /i\.id = NULLIF\(\$2::text, ''\)::uuid/);
  assert.match(q, /COALESCE\(\s*i\.source_fragments,/);
  assert.match(q, /psy\.match_exam_chunks\(i\.exam_set_id, NULL, i\.question_text, 12\)/);
  // old questions: the stored top-6 is not there, so it is recomputed with the same crumb filter and k = 6
  assert.match(q, /length\(x\.text\) >= 200 ORDER BY x\.score DESC LIMIT 6/);
  // one cap per set: the gate reads everything spent on the set (generate + review), not review rows only
  assert.match(q, /spent_set_usd/);
  assert.match(q, /u\.exam_set_id = s\.id\n/);
  assert.doesNotMatch(q, /review_usd/);
  // read-only
  assert.doesNotMatch(q, /\b(insert|update|delete)\b/i);
});

test('psy_12 review: save SQL parameters match placeholders and apply only inside the set', () => {
  const sql = node('DB — Review Save').parameters.query;
  const params = node('DB — Review Save').parameters.options.queryReplacement;
  const maxN = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const given = (params.match(/^\s{2}\S.*$/gm) || []).length;
  assert.equal(maxN, 13);
  assert.equal(given, 13);
  assert.match(sql, /psy\.apply_exam_review\(\$5::uuid, \$6, \(\$7::text\)::jsonb, \$8, \(\$9::text\)::jsonb, \$10, \$11, 'auto', \$12::numeric\)/);
  assert.match(sql, /i\.exam_set_id = \$1::uuid/);
  assert.match(sql, /INSERT INTO psy\.llm_usage/);
});

test('psy_12 review plan: MCQ item gets an MCQ call and an etalon call; no-MCQ item only the etalon call', () => {
  const out = run('Run — Review Plan', {
    nodes: { 'Run — Init': { constants: C } },
    items: [row(), row({ item_id: 'it-2', ordinal: 2, choice_a: null, choice_b: null, choice_c: null, choice_d: null, answer_key: null })],
  });
  assert.deepEqual(out.map((o) => `${o.item_id}:${o.kind}`), ['it-1:mcq', 'it-1:etalon', 'it-2:etalon']);
  const mcq = out[0].request_body;
  assert.equal(mcq.model, 'deepseek-flash');
  assert.equal(mcq.temperature, 0);
  assert.deepEqual(mcq.thinking, { type: 'disabled' });
  assert.equal(mcq.response_format.type, 'json_object');
  const user = mcq.messages[1].content;
  assert.match(user, /ВАРИАНТЫ/);
  assert.match(user, /ОТМЕЧЕННЫЙ КЛЮЧ: B$/); // v2: the marked key is shown last, to be checked before solving
  assert.match(out[1].request_body.messages[1].content, /ЭТАЛОН/);
  assert.ok(out.every((o) => o.projected_total_usd > 0));
});

test('psy_12 review plan: nothing pending -> review_empty; caps stop before any call (fail-closed)', () => {
  assert.deepEqual(run('Run — Review Plan', { nodes: { 'Run — Init': { constants: C } }, items: [{}] }), [{ review_empty: true }]);
  const capped = run('Run — Review Plan', { nodes: { 'Run — Init': { constants: C } }, items: [row({ spent_set_usd: 0.199 })] });
  assert.equal(capped.length, 1);
  assert.equal(capped[0].gate_fail, 'review_set_cap');
  const month = run('Run — Review Plan', { nodes: { 'Run — Init': { constants: C } }, items: [row({ spent_month_usd: 3.999 })] });
  assert.equal(month[0].gate_fail, 'review_budget_stop');
});

test('psy_12 one cap per set: review draws on what generate already spent (no extra allowance on top of $0.20)', () => {
  const nodes = { 'Run — Init': { constants: C } };
  // $0.15 already spent on the set (generate): a $0.05 review is no longer "its own $0.10"
  const near = run('Run — Review Plan', { nodes, items: [row({ spent_set_usd: 0.1995 })] });
  assert.equal(near[0].gate_fail, 'review_set_cap');
  // the same review still passes when the set has headroom under the single cap
  const roomy = run('Run — Review Plan', { nodes, items: [row({ spent_set_usd: 0.15 })] });
  assert.equal(roomy[0].gate_fail, undefined);
  assert.ok(roomy.every((o) => o.request_body));
  // the old model (cap on review spend alone) would have allowed $0.10 more after a full generate
  const full = run('Run — Review Plan', { nodes, items: [row({ spent_set_usd: 0.2 })] });
  assert.equal(full[0].gate_fail, 'review_set_cap');
});

test('psy_12 generate leaves a reserve for the review: generate + review of one set fit the single $0.20 cap', () => {
  const nodes = { 'Run — Init': { constants: C } };
  // six realistic fragments (the new top-6, ~700 characters each)
  const SIX = JSON.stringify(Array.from({ length: 6 }, (_x, k) => ({ text: ('фрагмент ' + k + ' ').padEnd(700, 'а'), score: 0.7 - k * 0.01 })));
  const mk = (n, spent) => Array.from({ length: n }, (_x, i) => ({
    item_id: 'it-' + i, ordinal: i + 1, question_text: 'Синтетический вопрос ' + i + '?',
    spent_set_usd: spent, spent_month_usd: 0, query_embedded: false,
  }));
  const gen = (n, spent) => run('Run — Gen Build Request', {
    nodes, all: { 'Run — Gen Attach Embedding': mk(n, spent) }, items: Array.from({ length: n }, () => ({ chunks: SIX })),
  });
  const small = gen(10, 0);
  assert.equal(small.length, 10);
  assert.equal(small[0].gate_fail, undefined);
  // 34 questions (a normal set): generate (~$0.05) plus the review reserve (34 x 0.0041 = $0.139) fits $0.20;
  // 60 questions reserve $0.246 for the review and generate cannot fit beside it
  assert.equal(gen(34, 0)[0].gate_fail, undefined);
  const big = gen(60, 0);
  assert.equal(big.length, 1);
  assert.equal(big[0].gate_fail, 'set_cap');
  // and the worst case never exceeds the cap: generate projection + reserve <= set cap whenever it passes
  const ok = gen(34, 0);
  const projected = ok[0].projected_total_usd;
  assert.ok(projected + 34 * C.est_review_cost_per_question_usd <= C.set_cap_usd);
});

function parseRun(rows, plan, responses, job = { job_id: 'j1', exam_set_id: 'set-1' }) {
  return run('Run — Review Parse', {
    nodes: { 'Run — Init': { constants: C }, 'DB — Claim Job': job },
    all: { 'Run — Review Plan': plan, 'DB — Review Load Items': rows },
    items: responses,
  });
}
const PLAN_BOTH = [{ item_id: 'it-1', kind: 'mcq' }, { item_id: 'it-1', kind: 'etalon' }];
const FIX = { correct: 'новый верный', wrong: ['н1', 'н2', 'н3'], why_wrong: ['а', 'б', 'в'], explanation_simple: 'пример' };

test('psy_12 review parse: both ok -> ok, usage rows per call, nothing patched', () => {
  const [o] = parseRun([row()], PLAN_BOTH, [mcqResp(), etaResp()]);
  assert.equal(o.apply, true);
  assert.equal(o.status, 'ok');
  assert.equal(o.patch_json, 'null');
  assert.equal(o.prompt_version, 'exam_review_v2');
  const usage = JSON.parse(o.usage_json);
  assert.deepEqual(usage.map((u) => u.step), ['exam_review_mcq', 'exam_review_etalon']);
  assert.ok(o.cost_usd > 0);
});

test('psy_12 review parse: key mismatch with a valid fix -> soft flag only (no rewrite)', () => {
  const [o] = parseRun([row()], PLAN_BOTH, [
    mcqResp({ own_choice: 'C', own_quote: 'синтетический фрагмент два', verdict: 'fix', fix: FIX }),
    etaResp(),
  ]);
  assert.equal(o.status, 'needs_review');
  assert.equal(o.patch_json, 'null');
  assert.deepEqual(JSON.parse(o.issues_json).map((i) => i.code), ['key_mismatch']);
});

test('psy_12 review parse: key mismatch without a fix -> soft flag only (question unchanged)', () => {
  const [o] = parseRun([row()], PLAN_BOTH, [mcqResp({ own_choice: 'C', own_quote: 'синтетический фрагмент два', verdict: 'reject' }), etaResp()]);
  assert.equal(o.status, 'needs_review');
  assert.equal(o.patch_json, 'null');
});

test('psy_12 review parse: etalon problem without a valid fix -> needs_review (visible soft flag)', () => {
  const [o] = parseRun([row()], PLAN_BOTH, [mcqResp(), etaResp({ covers_every_part: false, uncovered_part: 'Синтетический вопрос', uncovered_fragment_quote: 'синтетический фрагмент один', verdict: 'reject' })]);
  assert.equal(o.status, 'needs_review');
  assert.equal(o.apply, true);
  assert.equal(JSON.parse(o.issues_json)[0].code, 'part_uncovered');
});

test('psy_12 review parse v2: a block without a verified quote never hides or rewrites an item (uses the stored fragments)', () => {
  const [o] = parseRun([row()], PLAN_BOTH, [
    mcqResp({ own_choice: 'C', own_quote: 'нет такой цитаты в материалах', verdict: 'reject' }),
    etaResp({ covers_every_part: false, uncovered_part: 'Синтетический вопрос', uncovered_fragment_quote: '', verdict: 'reject' }),
  ]);
  assert.equal(o.status, 'ok');
  assert.equal(o.patch_json, 'null');
  assert.ok(JSON.parse(o.issues_json).every((i) => i.severity === 'soft'));
});

test('psy_12 review parse: manual_lock never gets a patch', () => {
  const [o] = parseRun([row({ manual_lock: true })], PLAN_BOTH, [
    mcqResp({ own_choice: 'C', own_quote: 'синтетический фрагмент два', verdict: 'fix', fix: FIX }),
    etaResp(),
  ]);
  assert.equal(o.status, 'needs_review');
  assert.equal(o.patch_json, 'null');
});

test('psy_12 review parse: a failed or unreadable call leaves the item undecided (retried), usage still logged', () => {
  const failed = parseRun([row()], PLAN_BOTH, [{ error: { message: 'x' } }, etaResp()]);
  assert.equal(failed[0].apply, false);
  assert.equal(failed[0].status, 'pending');
  assert.equal(JSON.parse(failed[0].usage_json).length, 1);
  const garbage = parseRun([row()], PLAN_BOTH, [
    { model: 'm', choices: [{ message: { content: 'not json' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    etaResp(),
  ]);
  assert.equal(garbage[0].apply, false);
});

function finishRun(first, parsed, saved) {
  return run('Run — Review Finish', {
    nodes: { 'DB — Claim Job': { job_id: 'j1', exam_set_id: 'set-1' } },
    all: { 'Run — Review Parse': parsed },
    items: saved || [first],
  });
}

test('psy_12 review finish: gate failure is permanent and fail-closed; empty is done', () => {
  const g = finishRun({ gate_fail: 'review_set_cap', projected_usd: 0.2 });
  assert.equal(g[0].ok, false);
  assert.equal(g[0].permanent, true);
  assert.equal(g[0].code, 'review_set_cap');
  const e = finishRun({ review_empty: true });
  assert.equal(e[0].ok, true);
});

test('psy_12 review finish: all applied -> done with counts; undecided or unsaved -> transient review_incomplete', () => {
  const parsed = [
    { apply: true, status: 'ok', cost_usd: 0.001 },
    { apply: true, status: 'fixed', cost_usd: 0.002 },
    { apply: true, status: 'needs_review', cost_usd: 0.001 },
  ];
  const done = finishRun(null, parsed, [{ applied: 1 }, { applied: 1 }, { applied: 1 }]);
  assert.equal(done[0].ok, true);
  assert.deepEqual(done[0].payload.review.counts, { ok: 1, fixed: 1, own_words: 0, needs_review: 1, pending: 0, legacy: 0 });
  const undecided = finishRun(null, [...parsed.slice(0, 2), { apply: false, status: 'pending' }], [{ applied: 1 }, { applied: 1 }, { applied: 0 }]);
  assert.equal(undecided[0].ok, false);
  assert.equal(undecided[0].permanent, false);
  assert.equal(undecided[0].code, 'review_incomplete');
  const unsaved = finishRun(null, parsed, [{ applied: 1 }, { error: { message: 'x' } }, { applied: 1 }]);
  assert.equal(unsaved[0].code, 'review_incomplete');
});

test('psy_12 review: no real text or ids in the review nodes (only generic prompts)', () => {
  const dump = JSON.stringify(['Run — Review Plan', 'Run — Review Parse', 'DB — Review Load Items', 'DB — Review Save'].map((n) => node(n).parameters));
  assert.doesNotMatch(dump, /https?:\/\//);
  assert.doesNotMatch(dump, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
});

// ---- generation side: source fragments and gen flags ----

function genParse(content, plan) {
  const code = node('Run — Gen Parse').parameters.jsCode;
  const consts = { ...C, prompt_versions: { generate: 'exam_gen_v3' } };
  const nodes = { 'Run — Init': { constants: consts }, 'DB — Claim Job': { exam_set_id: 'set-1' } };
  const dollar = (n) => {
    if (n === 'Run — Gen Build Request') return { all: () => [{ json: { item_id: 'it-1', coverage: 'strong', ...plan } }] };
    return { first: () => ({ json: nodes[n] }) };
  };
  const resp = { model: 'm', choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
  const out = new Function('$', 'items', code)(dollar, [{ json: resp }]).map((x) => x.json);
  return JSON.parse(out[0].fields_json);
}
const GEN = { grounded: true, etalon: 'Синтетический эталон для проверки.', bullets: ['п'], explanation_simple: 'e' };
const GEN_MCQ = { correct: 'верный', wrong: ['н1', 'н2', 'н3'], why_wrong: ['а', 'б', 'в'] };
const OK_CHECK = { covers_every_part: true, defines_named_terms: true, on_topic: true };

test('psy_12 Gen Parse: etalon_check false -> etalon_check_failed flag (item kept); missing -> etalon_check_missing', () => {
  const bad = genParse({ ...GEN, etalon_check: { ...OK_CHECK, covers_every_part: false }, mcq: null });
  assert.deepEqual(bad.gen_flags, ['etalon_check_failed']);
  assert.match(bad.etalon, /эталон/);
  assert.deepEqual(genParse({ ...GEN, etalon_check: OK_CHECK, mcq: null }).gen_flags, []);
  assert.deepEqual(genParse({ ...GEN, mcq: null }).gen_flags, ['etalon_check_missing']);
  const partial = genParse({ ...GEN, etalon_check: { covers_every_part: true }, mcq: null });
  assert.deepEqual(partial.gen_flags, []);
});

test('psy_12 Gen Parse: MCQ self-check missing/failed is flagged; fragments are stored for the reviewer', () => {
  const miss = genParse({ ...GEN, etalon_check: OK_CHECK, mcq: GEN_MCQ }, { source_fragments: ['ф1', 'ф2'] });
  assert.deepEqual(miss.gen_flags, ['mcq_check_missing']);
  assert.deepEqual(miss.source_fragments, ['ф1', 'ф2']);
  assert.ok(miss.answer_key);
  const failed = genParse({ ...GEN, etalon_check: OK_CHECK, mcq: { ...GEN_MCQ, check: { key_matches_question: false } } });
  assert.deepEqual(failed.gen_flags, ['mcq_check_failed']);
  assert.equal(failed.answer_key, null);
  assert.equal(genParse({ ...GEN, etalon_check: OK_CHECK, mcq: null }).source_fragments, null);
});

test('psy_12 generate: build request passes the top-6 fragments to the saved item; save SQL stores them and the flags', () => {
  const build = node('Run — Gen Build Request').parameters.jsCode;
  assert.match(build, /source_fragments: chunks\.map/);
  const q = node('DB — Gen Save Item').parameters.query;
  assert.match(q, /source_fragments = CASE WHEN jsonb_typeof\(d\.j -> 'source_fragments'\) = 'array'/);
  assert.match(q, /gen_flags = CASE WHEN jsonb_typeof\(d\.j -> 'gen_flags'\) = 'array'/);
  assert.match(q, /review_status = 'pending'/);
});

// ---- retrieval (top-6, crumbs, named terms) ------------------------------------------------------

test('psy_12 retrieval: constants, match SQL (pool, search text) and Gen Plan terms', () => {
  const init = node('Run — Init').parameters.jsCode;
  assert.match(init, /top_k: 6,/);
  assert.match(init, /match_pool: 12,/);
  assert.match(init, /min_chunk_chars: 200,/);
  assert.match(init, /est_review_cost_per_question_usd: 0\.0041,/);
  const m = node('DB — Gen Match Chunks');
  assert.match(m.parameters.query, /\$3::text,\s+\$4::int\s*\) m/);
  assert.match(m.parameters.options.queryReplacement, /\$json\.search_text \|\| \$json\.question_text, \$\('Run — Init'\)\.first\(\)\.json\.constants\.match_pool/);
  const out = run('Run — Gen Plan', {
    nodes: { 'Run — Init': { constants: { ...C, ollama_base: '', ollama_embed_model: 'm', embed_dim: 4 } } },
    items: [{ item_id: 'a', ordinal: 1, question_text: 'Расскажите про синтетическую квадратуру и кольцевую пентаграмму.', spent_set_usd: 0, spent_month_usd: 0, chunk_total: 5, chunk_embedded: 0 }],
  });
  assert.ok(out[0].terms.length >= 2 && out[0].terms.length <= 6);
  assert.match(out[0].search_text, /^Расскажите про синтетическую квадратуру/);
  assert.match(out[0].search_text, /квадратуру/);
  assert.equal(out[0].use_embed, false);
});

test('psy_12 retrieval: Gen Build Request keeps 6 fragments, drops crumbs and prefers chunks with the named terms', () => {
  const nodes = { 'Run — Init': { constants: C } };
  const long = (tag, extra = '') => (tag + ' ' + extra + ' ').padEnd(300, 'о');
  const cands = [
    { text: 'Заголовок', score: 0.9 }, // crumb: shortest, best score, still dropped
    { text: long('a1'), score: 0.70 },
    { text: long('a2'), score: 0.69 },
    { text: long('a3'), score: 0.68 },
    { text: long('a4'), score: 0.67 },
    { text: long('a5'), score: 0.66 },
    { text: long('a6'), score: 0.65 },
    { text: long('target', 'квадратура пентаграмма'), score: 0.64 },
    { text: long('a8'), score: 0.50 },
  ];
  const out = run('Run — Gen Build Request', {
    nodes,
    all: { 'Run — Gen Attach Embedding': [{ item_id: 'x', ordinal: 1, question_text: 'Что такое квадратура?', terms: ['квадра', 'пентагр'], spent_set_usd: 0, spent_month_usd: 0, query_embedded: true }] },
    items: [{ chunks: JSON.stringify(cands) }],
  });
  const frags = out[0].source_fragments;
  assert.equal(frags.length, 6);
  assert.ok(!frags.some((f) => f === 'Заголовок'));
  assert.ok(frags.some((f) => f.startsWith('target')), 'the chunk with both terms moved into the top 6');
  assert.equal(out[0].coverage, 'strong');
  // keyword-only candidates (no score above the threshold) stay weak
  const weak = run('Run — Gen Build Request', {
    nodes,
    all: { 'Run — Gen Attach Embedding': [{ item_id: 'x', ordinal: 1, question_text: 'q', terms: [], spent_set_usd: 0, spent_month_usd: 0, query_embedded: true }] },
    items: [{ chunks: JSON.stringify([{ text: long('w'), score: 0.2 }]) }],
  });
  assert.equal(weak[0].coverage, 'weak');
});

test('psy_12 retrieval: Parse Chunk merges crumbs (headings stay with their text)', () => {
  const body = ['Заголовок', 'а'.repeat(500), 'б'.repeat(700), 'хвост'].join('\n\n');
  const out = run('Run — Parse Chunk', {
    nodes: {
      'Run — Init': { constants: { chunk_chars: 800, chunk_overlap_chars: 100, min_chunk_chars: 200, max_chunks: 100 } },
      'DB — Claim Job': { job_id: 'j', exam_set_id: 's' },
    },
    all: {
      'DB — Parse Load Sources': [{ source_id: 'src', kind: 'lecture', text: body }],
      'Run — Parse Split': [],
    },
    items: [],
  });
  const chunks = JSON.parse(out[0].chunks_json);
  assert.ok(chunks.every((c) => c.text.length >= 200), 'no crumbs: ' + chunks.map((c) => c.text.length));
  assert.ok(chunks[0].text.startsWith('Заголовок'));
  assert.ok(chunks[chunks.length - 1].text.endsWith('хвост'));
});
