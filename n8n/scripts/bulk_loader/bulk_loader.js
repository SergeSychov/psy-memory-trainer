#!/usr/bin/env node
'use strict';

/**
 * Bulk course loader CLI. Generic: all course content comes from a manifest + files OUTSIDE git.
 *
 *   node bulk_loader.js plan  --manifest m.json --out DIR [--sec-per-chunk 0.9]
 *        DRY RUN. Reads files, cleans, dedupes, chunks, parses question lists. No network, no DB.
 *        Writes DIR/plan.json (content, keep it private) and prints a content-free report.
 *   node bulk_loader.js embed --plan DIR/plan.json --ollama http://127.0.0.1:11434 [--limit N] [--batch 8]
 *        Calls Ollama bge-m3 (free, CPU) chunk by chunk. Resumable (DIR/embeddings.jsonl). Needs a tunnel to the VPS.
 *   node bulk_loader.js sql   --plan DIR/plan.json --out DIR
 *        Writes load.sql, next_set_K.sql, share.sql, rollback.sql, status.sql (private, run with psql on the VPS).
 *
 * Nothing here talks to the database or Telegram. See docs/bulk_course_loader.md.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseQuestionList } = require('../../lib/exam_parse');
const B = require('../../lib/bulk_course');
const S = require('../../lib/bulk_sql');

const EMBED_DIM = 1024;
const PSY12_MAX_CHUNKS = 1500; // psy_12 Init constant; the normal parse step would truncate above it
const KB_PER_CHUNK = 14.3; // measured on exam_chunks (text + embedding + tsv + vector index), KB

function arg(argv, name, def) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
}

function readManifest(file) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = path.dirname(path.resolve(file));
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(base, p));
  for (const k of ['courseTitle', 'textDir', 'questionFiles']) if (!m[k]) throw new Error(`manifest.${k} is required`);
  return { ...m, textDir: abs(m.textDir), questionFiles: m.questionFiles.map((f) => ({ ...f, file: abs(f.file) })) };
}

function textHash(t) {
  return crypto.createHash('sha1').update(t).digest('hex').slice(0, 20);
}

/**
 * Knowledge bases: manifest.knowledgeBases = { name: { include: [regex], exclude?: [regex], union?: [kbName] } }.
 * Without it, one KB "all" with every kept file (older manifests).
 * Dedupe and near-duplicate dropping run INSIDE each KB, so a paragraph is never lost from a KB
 * just because another KB also has it.
 */
function kbDocs(name, defs, kept, seen = new Set()) {
  const def = defs[name];
  if (!def) throw new Error(`unknown knowledge base ${name}`);
  if (seen.has(name)) throw new Error(`knowledge base cycle at ${name}`);
  seen.add(name);
  const inc = (def.include || []).map((r) => new RegExp(r, 'i'));
  const exc = (def.exclude || []).map((r) => new RegExp(r, 'i'));
  const out = new Set(kept.filter((d) => inc.some((r) => r.test(d.name)) && !exc.some((r) => r.test(d.name))).map((d) => d.name));
  for (const u of def.union || []) for (const n of kbDocs(u, defs, kept, new Set(seen))) out.add(n);
  return [...out].sort();
}

function buildPlan(m, secPerChunk) {
  const names = fs.readdirSync(m.textDir).filter((n) => /\.txt$/i.test(n)).sort();
  const files = names.map((name) => {
    const raw = fs.readFileSync(path.join(m.textDir, name), 'utf8');
    return { name, rawChars: raw.length, text: B.cleanText(raw) };
  });
  const { kept, dropped } = B.selectDocs(files, { minLetters: m.minLetters, exclude: m.exclude || [] });
  const docIdx = new Map(kept.map((d, i) => [d.name, i]));
  const defs = m.knowledgeBases || { all: { include: ['.'] } };
  const minLetters = m.minLetters || 1500;

  const kbs = {};
  const kbReports = {};
  const usedAnywhere = new Set();
  for (const name of Object.keys(defs)) {
    const members = kbDocs(name, defs, kept).map((n) => kept[docIdx.get(n)]);
    const near = B.nearDuplicates(members, { min: 0.4 });
    const nearDrop = new Map();
    for (const p of near) if (p.containment >= (m.nearDuplicateDrop || 0.85) && !nearDrop.has(p.a)) nearDrop.set(p.a, p.b);
    const live = members.filter((d) => !nearDrop.has(d.name));
    const dd = B.dedupeParagraphs(live);
    const docs = dd.docs.filter((d) => B.letters(d.text) >= minLetters / 2);
    const local = B.buildChunks(docs, { sentenceSplit: m.sentenceSplit });
    const chunks = local.map((c) => ({ src_idx: docIdx.get(docs[c.src_idx].name), ordinal: c.ordinal, text: c.text, h: textHash(c.text) }));
    docs.forEach((d) => usedAnywhere.add(d.name));
    kbs[name] = { chunks };
    kbReports[name] = {
      files: docs.length,
      final_chars: docs.reduce((a, d) => a + d.text.length, 0),
      chunks: chunks.length,
      over_psy12_parse_max_chunks: chunks.length > PSY12_MAX_CHUNKS,
      near_duplicate_dropped: [...nearDrop.entries()].map(([a, b]) => ({ name: a, of: b })),
      dedupe_removed_chars: Object.values(dd.removed).reduce((a, x) => a + x, 0),
      per_file: docs.map((d) => ({ name: d.name, final_chars: d.text.length, chunks: local.filter((c) => docs[c.src_idx] === d).length })),
    };
  }
  const unassigned = kept.filter((d) => !usedAnywhere.has(d.name)).map((d) => d.name);

  const sets = [];
  const setReports = [];
  let k = 0;
  for (const qf of m.questionFiles) {
    const raw = fs.readFileSync(qf.file, 'utf8');
    const sections = qf.split === 'number_reset' ? B.splitSectionsByNumberReset(raw) : [raw];
    if (sections.length !== qf.sets.length) throw new Error(`question file: ${sections.length} sections found, ${qf.sets.length} expected`);
    sections.forEach((sec, i) => {
      const r = parseQuestionList(sec);
      if (!r.ok) throw new Error(`question list ${i + 1} not parsed: ${r.error}`);
      k += 1;
      const def = qf.sets[i];
      const kb = def.kb || Object.keys(defs)[0];
      if (!kbs[kb]) throw new Error(`set ${k}: unknown knowledge base ${kb}`);
      if (def.expect != null && r.questions.length !== def.expect) throw new Error(`set ${k}: ${r.questions.length} questions, expected ${def.expect}`);
      sets.push({ k, title: def.title, kb, questions: r.questions });
      const cov = B.lexicalCoverage(r.questions, kbs[kb].chunks);
      const mean = cov.reduce((a, c) => a + c.ratio, 0) / Math.max(1, cov.length);
      setReports.push({
        k,
        kb,
        chunks: kbs[kb].chunks.length,
        questions: r.questions.length,
        longest_question_chars: Math.max(...r.questions.map((x) => x.text.length)),
        warnings: r.warnings,
        lexical_coverage: {
          mean: Math.round(mean * 100) / 100,
          weak_lt_040: cov.filter((c) => c.ratio < 0.4).map((c) => c.ordinal),
          mid_040_060: cov.filter((c) => c.ratio >= 0.4 && c.ratio < 0.6).length,
          strong_ge_060: cov.filter((c) => c.ratio >= 0.6).length,
        },
      });
    });
  }

  const usedKbs = [...new Set(sets.map((s) => s.kb))];
  const all = usedKbs.flatMap((n) => kbs[n].chunks);
  const unique = new Set(all.map((c) => c.h));
  const planId = B.planHash(all);
  const titles = m.titles || {};
  const plan = {
    planId,
    courseTitle: m.courseTitle,
    setCapUsd: m.setCapUsd == null ? 0.2 : m.setCapUsd,
    docs: kept.map((d) => ({ name: d.name, title: titles[B.stemOf(d.name)] || B.stemOf(d.name) })),
    // where the materials came from (manifest.origin, optional): copied into exam_sources.ref.origin by the SQL
    ...(m.origin && typeof m.origin === 'object' ? { origin: m.origin } : {}),
    sets,
    kbs,
  };
  const items = sets.reduce((a, s) => a + s.questions.length, 0);
  const chunksPerSet = sets.map((s) => kbs[s.kb].chunks.length);
  const report = {
    plan_id: planId,
    files_total: files.length,
    files_kept: kept.length,
    unassigned_files: unassigned,
    dropped: dropped.map(({ name, reason, of, letters }) => ({ name, reason, of, letters })),
    knowledge_bases: kbReports,
    psy12_parse_max_chunks: PSY12_MAX_CHUNKS,
    unique_chunks_to_embed: unique.size,
    embed_estimate: { sec_per_chunk: secPerChunk, ...B.estimateEmbed(unique.size, secPerChunk) },
    sets: setReports,
    items_total: items,
    storage_mb_sets: Math.round((chunksPerSet.reduce((a, x) => a + x, 0) * KB_PER_CHUNK) / 1024),
    db_writes: {
      courses: 1,
      exam_sets: sets.length,
      exam_items: items,
      exam_sources: sets.reduce((a, s) => a + new Set(kbs[s.kb].chunks.map((c) => c.src_idx)).size, 0),
      exam_chunks: chunksPerSet.reduce((a, x) => a + x, 0),
      exam_jobs: sets.length * 3,
    },
  };
  return { plan, report };
}

/** chunk lists of all KBs used by the plan (older plans: plan.chunks) */
function planChunks(plan) {
  if (!plan.kbs) return plan.chunks.map((c) => ({ ...c, h: c.h || textHash(c.text) }));
  return [...new Set(plan.sets.map((s) => s.kb))].flatMap((n) => plan.kbs[n].chunks);
}

async function embedOne(url, text) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url.replace(/\/$/, '') + '/api/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'bge-m3', prompt: text.slice(0, 4000) }),
        signal: AbortSignal.timeout(120000),
      });
      const j = await res.json();
      if (Array.isArray(j.embedding) && j.embedding.length === EMBED_DIM) return j.embedding;
    } catch (_e) {
      /* retry */
    }
  }
  throw new Error('embedding failed after 3 attempts');
}

function loadCache(file) {
  const have = new Map();
  if (fs.existsSync(file)) {
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!l) continue;
      const o = JSON.parse(l);
      if (o.h && Array.isArray(o.e) && o.e.length === EMBED_DIM) have.set(o.h, o.e);
    }
  }
  return have;
}

/** /api/embed with several inputs: same direction as /api/embeddings (cosine 1.0), unit length; ~3x faster on CPU */
async function embedBatch(url, texts) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url.replace(/\/$/, '') + '/api/embed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'bge-m3', input: texts.map((t) => t.slice(0, 4000)) }),
        signal: AbortSignal.timeout(300000),
      });
      const j = await res.json();
      if (Array.isArray(j.embeddings) && j.embeddings.length === texts.length && j.embeddings.every((e) => e.length === EMBED_DIM)) return j.embeddings;
    } catch (_e) {
      /* retry */
    }
  }
  throw new Error('batch embedding failed after 3 attempts');
}

async function cmdEmbed(argv) {
  const planFile = arg(argv, '--plan');
  const url = arg(argv, '--ollama');
  const limit = Number(arg(argv, '--limit', '0')) || Infinity;
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const cache = path.join(path.dirname(planFile), 'embeddings.jsonl');
  const have = loadCache(cache);
  const todo = new Map();
  for (const c of planChunks(plan)) if (!have.has(c.h)) todo.set(c.h, c.text);
  const total = have.size + todo.size;
  let done = 0;
  const t0 = Date.now();
  const batch = Math.max(1, Number(arg(argv, '--batch', '1')) || 1);
  const list = [...todo.entries()].slice(0, Number.isFinite(limit) ? limit : undefined);
  for (let i = 0; i < list.length; i += batch) {
    const part = list.slice(i, i + batch);
    const embs = batch === 1 ? [await embedOne(url, part[0][1])] : await embedBatch(url, part.map((x) => x[1]));
    part.forEach(([h], j) => {
      fs.appendFileSync(cache, JSON.stringify({ h, e: embs[j] }) + '\n', { mode: 0o600 });
      have.set(h, embs[j]);
    });
    done += part.length;
    if (Math.floor(done / 100) !== Math.floor((done - part.length) / 100)) console.log(`embedded ${have.size}/${total}, ${Math.round((Date.now() - t0) / 1000)}s`);
  }
  console.log(`embedded ${have.size}/${total} in ${Math.round((Date.now() - t0) / 1000)}s`);
}

function cmdSql(argv) {
  const planFile = arg(argv, '--plan');
  const out = arg(argv, '--out');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const have = loadCache(path.join(path.dirname(planFile), 'embeddings.jsonl'));
  const attach = (c) => {
    const e = have.get(c.h || textHash(c.text));
    if (e) c.embedding = e;
  };
  if (plan.kbs) Object.values(plan.kbs).forEach((kb) => kb.chunks.forEach(attach));
  else plan.chunks.forEach(attach);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const w = (n, s) => fs.writeFileSync(path.join(out, n), s, { mode: 0o600 });
  // a set whose chunks are not embedded yet is skipped (rerun `sql` after `embed` finishes)
  const tryW = (n, f) => {
    try {
      w(n, f());
    } catch (e) {
      console.log(`skipped ${n}: ${e.message}`);
    }
  };
  tryW('load.sql', () => S.buildLoadSql(plan));
  for (const s of plan.sets.slice(1)) tryW(`next_set_${s.k}.sql`, () => S.buildNextSetSql(plan, s.k));
  w('share.sql', S.buildShareSql(plan));
  w('rollback.sql', S.buildRollbackSql(plan));
  w('status.sql', S.buildStatusSql(plan) + '\n');
  console.log(`written to ${out}`);
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === 'plan') {
    const m = readManifest(arg(argv, '--manifest'));
    const out = arg(argv, '--out');
    const { plan, report } = buildPlan(m, Number(arg(argv, '--sec-per-chunk', '0.9')));
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan), { mode: 0o600 });
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify(report, null, 2));
  } else if (cmd === 'embed') await cmdEmbed(argv);
  else if (cmd === 'sql') cmdSql(argv);
  else {
    console.error('usage: bulk_loader.js plan|embed|sql ...  (see header)');
    process.exit(2);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(String(e && e.message ? e.message : e));
    process.exit(1);
  });
}

module.exports = { buildPlan, readManifest, kbDocs, planChunks };
