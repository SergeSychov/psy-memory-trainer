#!/usr/bin/env node
'use strict';

/**
 * Report-only run of the exam reviewer (exam_review_v2) over existing exam sets.
 * ZERO database writes: input is a JSON file from exam_review_collect.py (SELECTs only) and optional
 * CSV backups of earlier item versions; output goes to a private folder, never to git.
 *
 *   node n8n/scripts/exam_review_report.js cases  --collected FILE --truth FILE --out DIR
 *   node n8n/scripts/exam_review_report.js run    --out DIR [--budget 0.15] [--dry-run] [--thinking]
 *   node n8n/scripts/exam_review_report.js report --out DIR
 *
 * truth.json (private): { "primary": "<set prefix>", "groups": [ { "kind": "mcq_key"|"etalon"|"books",
 *   "ordinals": [..], "csv": "<exam_items backup CSV with the PRE-fix content>" } ] }
 *   mcq_key  -> the pre-fix A-D block is reviewed (mcq part)
 *   etalon / books -> the pre-fix etalon is reviewed (etalon part)
 *   Items outside every group are "untouched": any flag on them is a false alarm.
 *
 * run: model calls go to LLM_BASE_URL (default https://api.deepseek.com) with the key from the LLM_API_KEY
 * environment variable (never printed, never written). Sequential, HARD budget: the run stops BEFORE the
 * next call could push the total (priced at the PEAK tariff, an upper bound) over --budget.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const R = require('../lib/exam_review');

const PEAK = { miss: 0.3, hit: 0.006, out: 1.2 };
const OFFPEAK = { miss: 0.15, hit: 0.003, out: 0.6 };

// ------------------------------------------------------------------- helpers

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[k] = true;
      else {
        out[k] = next;
        i += 1;
      }
    } else out._.push(a);
  }
  return out;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

/** Minimal RFC-4180 CSV reader (quoted fields, doubled quotes, newlines inside quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cur);
      cur = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cur);
      cur = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cur += c;
  }
  if (cur !== '' || row.length) {
    row.push(cur);
    rows.push(row);
  }
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] === undefined ? '' : r[i]])));
}

function jsonField(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

function itemFromRow(row) {
  return {
    item_id: row.item_id || row.id,
    ordinal: Number(row.ordinal),
    question_text: row.question_text,
    etalon: row.etalon,
    bullets: jsonField(row.bullets) || [],
    choice_a: row.choice_a || null,
    choice_b: row.choice_b || null,
    choice_c: row.choice_c || null,
    choice_d: row.choice_d || null,
    answer_key: row.answer_key || null,
    explanation_simple: row.explanation_simple || null,
    why_wrong: jsonField(row.why_wrong),
    coverage: row.coverage || 'unknown',
  };
}

function contentHash(item) {
  const h = crypto.createHash('sha256');
  const bullets = Array.isArray(item.bullets) ? item.bullets : jsonField(item.bullets) || [];
  h.update(JSON.stringify([item.question_text, item.etalon, bullets, item.choice_a, item.choice_b, item.choice_c, item.choice_d, item.answer_key]));
  return h.digest('hex').slice(0, 16);
}

/** DeepSeek peak windows (UTC): Mon-Fri 01:00-04:00 and 06:00-10:00. Holidays are ignored (they are off-peak). */
function tierAt(date) {
  const d = date instanceof Date ? date : new Date(date);
  const dow = d.getUTCDay();
  const h = d.getUTCHours();
  const weekday = dow >= 1 && dow <= 5;
  return weekday && ((h >= 1 && h < 4) || (h >= 6 && h < 10)) ? 'peak' : 'offpeak';
}

function usageCost(usage, prices) {
  const u = usage || {};
  const hit = Number(u.prompt_cache_hit_tokens != null ? u.prompt_cache_hit_tokens : (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0) || 0;
  const prompt = Number(u.prompt_tokens) || 0;
  const miss = u.prompt_cache_miss_tokens != null ? Number(u.prompt_cache_miss_tokens) : Math.max(prompt - hit, 0);
  const out = Number(u.completion_tokens) || 0;
  return (miss * prices.miss + hit * prices.hit + out * prices.out) / 1e6;
}

// --------------------------------------------------------------------- cases

/**
 * Build the review cases. Pure: takes parsed inputs, returns { cases, same_sets, notes }.
 * @param {object} collected output of exam_review_collect.py
 * @param {object} truth truth.json
 * @param {(file:string)=>object[]} loadCsv returns item rows of a backup CSV
 */
function buildCases(collected, truth, loadCsv) {
  const sets = collected.sets || {};
  const primary = truth.primary;
  const P = sets[primary];
  if (!P) throw new Error('primary set is not in the collected file');
  const secondaryKeys = Object.keys(sets).filter((k) => k !== primary);
  const byOrd = (arr) => new Map(arr.map((x) => [Number(x.ordinal), x]));
  const primaryItems = byOrd(P.items.map(itemFromRow));
  const notes = [];

  let sameSets = null;
  for (const k of secondaryKeys) {
    const S = byOrd(sets[k].items.map(itemFromRow));
    let identical = S.size === primaryItems.size;
    let differing = 0;
    for (const [o, it] of primaryItems) {
      const other = S.get(o);
      if (!other || contentHash(other) !== contentHash(it)) {
        identical = false;
        differing += 1;
      }
    }
    sameSets = { secondary: k, identical, differing };
    notes.push(identical ? 'secondary set is content-identical to the primary: only the primary is reviewed' : `secondary set differs in ${differing} item(s): it is reviewed too`);
  }

  const touched = new Map(); // ordinal -> kinds
  for (const g of truth.groups || []) for (const o of g.ordinals) touched.set(o, [...(touched.get(o) || []), g.kind]);
  const cases = [];
  const frag = (o) => (P.fragments[String(o)] || []).map((f) => (typeof f === 'string' ? f : f.text));

  for (const g of truth.groups || []) {
    const rows = loadCsv(g.csv).filter((r) => String(r.exam_set_id || '').startsWith(primary));
    const rowByOrd = byOrd(rows);
    for (const o of g.ordinals) {
      const row = rowByOrd.get(o);
      if (!row) {
        notes.push(`group ${g.kind}: no backup row for ordinal ${o}`);
        continue;
      }
      const item = itemFromRow(row);
      cases.push({
        case_id: `pre-${g.kind}-${o}`,
        variant: 'prefix',
        kind: g.kind,
        ordinal: o,
        parts: g.kind === 'mcq_key' ? ['mcq'] : ['etalon'],
        item,
        fragments: frag(o),
      });
    }
  }

  const pushCurrent = (setKey, items, fr) => {
    for (const [o, item] of items) {
      const kinds = touched.get(o) || [];
      cases.push({
        case_id: `cur-${setKey === primary ? 'p' : 's'}-${o}`,
        variant: 'current',
        set: setKey === primary ? 'primary' : 'secondary',
        ordinal: o,
        touched: kinds,
        parts: R.itemHasMcq(item) ? ['mcq', 'etalon'] : ['etalon'],
        item,
        fragments: (fr[String(o)] || []).map((f) => (typeof f === 'string' ? f : f.text)),
      });
    }
  };
  pushCurrent(primary, primaryItems, P.fragments);
  if (sameSets && !sameSets.identical) {
    pushCurrent(sameSets.secondary, byOrd(sets[sameSets.secondary].items.map(itemFromRow)), sets[sameSets.secondary].fragments);
  }
  return { cases, same_sets: sameSets, notes };
}

// ----------------------------------------------------------------------- run

function callList(cases) {
  const calls = [];
  for (const c of cases) for (const part of c.parts) calls.push({ case: c, part });
  return calls;
}

/** Real DeepSeek-compatible call. Key from env, never logged. */
async function llmCall(body, env) {
  const base = String(env.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
  const key = String(env.LLM_API_KEY || '');
  if (!key) throw new Error('LLM_API_KEY is not set');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`http_${res.status}`);
  return JSON.parse(text);
}

/**
 * Sequential run with a HARD budget. `call(body)` -> DeepSeek-style response (injected in tests).
 * Default: stops before a call whose projected PEAK-priced cost would exceed the budget.
 * budget_basis 'actual' (thinking runs): prices of the CURRENT tariff tier, and the gate uses the WORST case
 * of the next call (its whole input plus max_tokens of output), so the total can never pass the budget.
 * opts.thinking: boolean | {mcq,etalon} | (part, state) => boolean; opts.order: (calls) => calls.
 */
async function runCalls(cases, opts) {
  const o = opts || {};
  const budget = Number(o.budget);
  const call = o.call;
  const results = o.results || [];
  const done = new Set(results.map((r) => `${r.case_id}/${r.part}`));
  let spentPeak = results.reduce((a, r) => a + (r.cost_peak || 0), 0);
  let spentActual = results.reduce((a, r) => a + (r.cost_actual || 0), 0);
  let stopped = null;
  const actualBasis = o.budget_basis === 'actual';
  const calls = o.order ? o.order(callList(cases)) : callList(cases);
  for (const { case: c, part } of calls) {
    const key = `${c.case_id}/${part}`;
    if (done.has(key)) continue;
    const think = typeof o.thinking === 'function' ? !!o.thinking(part, { spentActual, results }) : o.thinking && typeof o.thinking === 'object' ? !!o.thinking[part] : !!o.thinking;
    const req = R.buildReviewRequest(part, c.item, c.fragments, { thinking: think });
    const now = new Date();
    let projected;
    if (actualBasis) {
      const prices = tierAt(now) === 'peak' ? PEAK : OFFPEAK;
      projected = R.estimateReviewCostUsd(req.request_body, { prices, out_tokens: req.request_body.max_tokens });
      if (spentActual + projected > budget) {
        stopped = { reason: 'budget', before: key, spent_actual: spentActual, projected };
        break;
      }
    } else {
      projected = R.estimateReviewCostUsd(req.request_body, { prices: PEAK, expected_out_tokens: 320 }) * 1.3;
      if (spentPeak + projected > budget) {
        stopped = { reason: 'budget', before: key, spent_peak: spentPeak, projected };
        break;
      }
    }
    const at = new Date();
    const rec = { case_id: c.case_id, part, at: at.toISOString(), tier: tierAt(at), prompt_version: R.PROMPT_VERSION, thinking: think };
    try {
      const resp = await call(req.request_body);
      const content = String(resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content || '');
      const usage = (resp && resp.usage) || {};
      rec.usage = { prompt_tokens: usage.prompt_tokens || 0, completion_tokens: usage.completion_tokens || 0, cache_hit: usage.prompt_cache_hit_tokens || 0 };
      rec.cost_peak = usageCost(usage, PEAK);
      rec.cost_actual = usageCost(usage, rec.tier === 'peak' ? PEAK : OFFPEAK);
      const parsed = R.parseReviewResponse(part, content, c.item, c.fragments);
      rec.parsed = parsed.ok
        ? { verdict: parsed.verdict, confidence: parsed.confidence, own_choice: parsed.own_choice || null, issues: parsed.issues.map((i) => ({ code: i.code, severity: i.severity })), fix: !!parsed.fix, unverified: parsed.unverified || 0 }
        : { error: parsed.error };
    } catch (e) {
      rec.error = String((e && e.message) || e).replace(/Bearer\s+\S+/g, 'Bearer <hidden>').slice(0, 120);
      rec.cost_peak = 0;
      rec.cost_actual = 0;
    }
    spentPeak += rec.cost_peak || 0;
    spentActual += rec.cost_actual || 0;
    results.push(rec);
    if (o.onResult) o.onResult(rec, { spentPeak, spentActual });
  }
  return { results, spent_peak: spentPeak, spent_actual: spentActual, stopped };
}

// -------------------------------------------------------------------- report

function summarize(cases, results) {
  const res = new Map(results.map((r) => [`${r.case_id}/${r.part}`, r]));
  const verdictOf = (c) => {
    const parts = c.parts.map((p) => res.get(`${c.case_id}/${p}`)).filter(Boolean);
    if (!parts.length || parts.some((r) => !r.parsed || r.parsed.error)) return { missing: true, parts };
    const bad = parts.filter((r) => r.parsed.verdict !== 'ok');
    return { verdict: bad.length ? (bad.every((r) => r.parsed.verdict === 'fix') ? 'fix' : 'reject') : 'ok', parts, codes: parts.flatMap((r) => r.parsed.issues.map((i) => i.code)) };
  };
  const rep = { current: { n: 0, ok: 0, fix: 0, reject: 0, missing: 0, codes: {} }, recall: {}, false_alarms: { untouched_items: 0, flagged: 0, by_code: {}, items: [] }, residual_on_fixed: { n: 0, flagged: 0, by_code: {} }, cost: {} };
  const bump = (m, k) => { m[k] = (m[k] || 0) + 1; };
  for (const c of cases) {
    const v = verdictOf(c);
    if (c.variant === 'current') {
      rep.current.n += 1;
      if (v.missing) rep.current.missing += 1;
      else {
        rep.current[v.verdict] += 1;
        for (const code of v.codes) bump(rep.current.codes, code);
      }
      const touchedParts = (c.touched || []).length > 0;
      if (!touchedParts && !v.missing) {
        rep.false_alarms.untouched_items += 1;
        if (v.verdict !== 'ok') {
          rep.false_alarms.flagged += 1;
          rep.false_alarms.items.push({ ordinal: c.ordinal, verdict: v.verdict, codes: v.codes });
          for (const code of v.codes) bump(rep.false_alarms.by_code, code);
        }
      }
      if (touchedParts && !v.missing) {
        rep.residual_on_fixed.n += 1;
        if (v.verdict !== 'ok') {
          rep.residual_on_fixed.flagged += 1;
          for (const code of v.codes) bump(rep.residual_on_fixed.by_code, code);
        }
      }
    } else {
      const g = (rep.recall[c.kind] = rep.recall[c.kind] || { n: 0, caught: 0, missed: [], missing: 0, by_code: {} });
      g.n += 1;
      if (v.missing) g.missing += 1;
      else if (v.verdict !== 'ok') {
        g.caught += 1;
        for (const code of v.codes) bump(g.by_code, code);
      } else g.missed.push(c.ordinal);
    }
  }
  const sum = (k) => results.reduce((a, r) => a + (r[k] || 0), 0);
  rep.cost = { calls: results.length, errors: results.filter((r) => r.error || (r.parsed && r.parsed.error)).length, spent_peak_usd: Number(sum('cost_peak').toFixed(5)), spent_actual_est_usd: Number(sum('cost_actual').toFixed(5)), prompt_tokens: results.reduce((a, r) => a + ((r.usage && r.usage.prompt_tokens) || 0), 0), completion_tokens: results.reduce((a, r) => a + ((r.usage && r.usage.completion_tokens) || 0), 0) };
  return rep;
}

function renderReport(rep, meta) {
  const L = [`# Exam reviewer report (${R.PROMPT_VERSION}, report-only, no database writes)`, ''];
  if (meta && meta.notes) for (const n of meta.notes) L.push(`- ${n}`);
  L.push('', '## Current items (verdicts)', `n=${rep.current.n}: ok ${rep.current.ok}, fix ${rep.current.fix}, reject ${rep.current.reject}, no answer ${rep.current.missing}`, `issue codes: ${JSON.stringify(rep.current.codes)}`);
  L.push('', '## Recall on pre-fix versions (what the critic caught)');
  for (const [k, g] of Object.entries(rep.recall)) L.push(`- ${k}: caught ${g.caught} of ${g.n}${g.missing ? ` (${g.missing} without answer)` : ''}; missed ordinals: ${g.missed.join(', ') || '-'}; codes ${JSON.stringify(g.by_code)}`);
  L.push('', '## False alarms (items never touched by hand)', `flagged ${rep.false_alarms.flagged} of ${rep.false_alarms.untouched_items}; codes ${JSON.stringify(rep.false_alarms.by_code)}`);
  for (const i of rep.false_alarms.items) L.push(`- ordinal ${i.ordinal}: ${i.verdict} ${JSON.stringify(i.codes)}`);
  L.push('', '## Residual flags on items fixed by hand (critic still disagrees)', `flagged ${rep.residual_on_fixed.flagged} of ${rep.residual_on_fixed.n}; codes ${JSON.stringify(rep.residual_on_fixed.by_code)}`);
  L.push('', '## Cost', JSON.stringify(rep.cost));
  return L.join('\n') + '\n';
}

// ------------------------------------------------------------------------ cli

async function main(argv, env) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const out = args.out;
  if (!cmd || !out) {
    console.error('usage: exam_review_report.js cases|run|report --out DIR (see header)');
    return 2;
  }
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const casesFile = path.join(out, 'cases.json');
  const resultsFile = path.join(out, 'results.jsonl');
  if (cmd === 'cases') {
    const built = buildCases(readJson(args.collected), readJson(args.truth), (f) => parseCsv(fs.readFileSync(f, 'utf8')));
    writeJson(casesFile, built);
    const calls = callList(built.cases).length;
    console.log(JSON.stringify({ cases: built.cases.length, calls, same_sets: built.same_sets, notes: built.notes }));
    return 0;
  }
  const built = readJson(casesFile);
  const prior = fs.existsSync(resultsFile)
    ? fs.readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  if (cmd === 'run') {
    const budget = args.budget ? Number(args.budget) : 0.15;
    const calls = callList(built.cases);
    if (args['dry-run']) {
      let est = 0;
      let estOff = 0;
      for (const { case: c, part } of calls) {
        const req = R.buildReviewRequest(part, c.item, c.fragments);
        est += R.estimateReviewCostUsd(req.request_body, { prices: PEAK, expected_out_tokens: 320 });
        estOff += R.estimateReviewCostUsd(req.request_body, { prices: OFFPEAK, expected_out_tokens: 320 });
      }
      console.log(JSON.stringify({ dry_run: true, calls: calls.length, projected_peak_usd: Number(est.toFixed(4)), projected_offpeak_usd: Number(estOff.toFixed(4)), budget, tier_now: tierAt(new Date()) }));
      return 0;
    }
    if (!env.LLM_API_KEY) {
      console.error('LLM_API_KEY is not set: nothing was called and nothing was spent.');
      return 3;
    }
    const r = await runCalls(built.cases, {
      budget,
      call: (b) => llmCall(b, env),
      results: prior,
      thinking: !!args.thinking,
      onResult: (rec) => fs.appendFileSync(resultsFile, JSON.stringify(rec) + '\n', { mode: 0o600 }),
    });
    console.log(JSON.stringify({ calls_done: r.results.length, spent_peak_usd: Number(r.spent_peak.toFixed(5)), spent_actual_est_usd: Number(r.spent_actual.toFixed(5)), stopped: r.stopped }));
    return 0;
  }
  if (cmd === 'report') {
    const rep = summarize(built.cases, prior);
    fs.writeFileSync(path.join(out, 'report.md'), renderReport(rep, built), { mode: 0o600 });
    writeJson(path.join(out, 'summary.json'), rep);
    console.log(JSON.stringify(rep));
    return 0;
  }
  console.error('unknown command');
  return 2;
}

module.exports = { llmCall, parseArgs, parseCsv, itemFromRow, contentHash, tierAt, usageCost, buildCases, callList, runCalls, summarize, renderReport, main, PEAK, OFFPEAK };

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code), (e) => {
    console.error(String((e && e.message) || e).replace(/Bearer\s+\S+/g, 'Bearer <hidden>'));
    process.exit(1);
  });
}
