#!/usr/bin/env node
'use strict';

/**
 * Bulk course loader CLI. Generic: all course content comes from a manifest + files OUTSIDE git.
 *
 *   node bulk_loader.js plan  --manifest m.json --out DIR [--sec-per-chunk 0.9]
 *        DRY RUN. Reads files, cleans, dedupes, chunks, parses question lists. No network, no DB.
 *        Writes DIR/plan.json (content, keep it private) and prints a content-free report.
 *   node bulk_loader.js embed --plan DIR/plan.json --ollama http://127.0.0.1:11434 [--limit N]
 *        Calls Ollama bge-m3 (free, CPU) chunk by chunk. Resumable (DIR/embeddings.jsonl). Needs a tunnel to the VPS.
 *   node bulk_loader.js sql   --plan DIR/plan.json --out DIR
 *        Writes load.sql, next_set_K.sql, share.sql, rollback.sql, status.sql (private, run with psql on the VPS).
 *
 * Nothing here talks to the database or Telegram. See docs/bulk_course_loader.md.
 */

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

function buildPlan(m, secPerChunk) {
  const names = fs.readdirSync(m.textDir).filter((n) => /\.txt$/i.test(n)).sort();
  const files = names.map((name) => {
    const raw = fs.readFileSync(path.join(m.textDir, name), 'utf8');
    return { name, rawChars: raw.length, text: B.cleanText(raw) };
  });
  const rawBy = Object.fromEntries(files.map((f) => [f.name, f.rawChars]));
  const { kept, dropped } = B.selectDocs(files, { minLetters: m.minLetters, exclude: m.exclude || [] });

  const near = B.nearDuplicates(kept, { min: 0.4 });
  const nearDrop = new Set();
  for (const p of near) {
    if (p.containment >= (m.nearDuplicateDrop || 0.85)) {
      nearDrop.add(p.a);
      dropped.push({ name: p.a, reason: 'near_duplicate', of: p.b, containment: p.containment });
    }
  }
  const afterNear = kept.filter((d) => !nearDrop.has(d.name));
  const dd = B.dedupeParagraphs(afterNear);
  const docs = dd.docs.filter((d) => B.letters(d.text) >= (m.minLetters || 1500) / 2);
  for (const d of dd.docs) if (!docs.includes(d)) dropped.push({ name: d.name, reason: 'empty_after_dedupe' });

  const chunks = B.buildChunks(docs, { sentenceSplit: m.sentenceSplit });
  const perDoc = docs.map((d, i) => ({
    name: d.name,
    raw_chars: rawBy[d.name],
    clean_chars: files.find((f) => f.name === d.name).text.length,
    dedupe_removed_chars: dd.removed[d.name] || 0,
    final_chars: d.text.length,
    chunks: chunks.filter((c) => c.src_idx === i).length,
  }));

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
      if (def.expect != null && r.questions.length !== def.expect) throw new Error(`set ${k}: ${r.questions.length} questions, expected ${def.expect}`);
      sets.push({ k, title: def.title, questions: r.questions });
      const cov = B.lexicalCoverage(r.questions, chunks);
      const mean = cov.reduce((a, c) => a + c.ratio, 0) / Math.max(1, cov.length);
      setReports.push({
        k,
        lexical_coverage: {
          mean: Math.round(mean * 100) / 100,
          weak_lt_040: cov.filter((c) => c.ratio < 0.4).map((c) => c.ordinal),
          mid_040_060: cov.filter((c) => c.ratio >= 0.4 && c.ratio < 0.6).length,
          strong_ge_060: cov.filter((c) => c.ratio >= 0.6).length,
        },
        questions: r.questions.length,
        longest_question_chars: Math.max(...r.questions.map((x) => x.text.length)),
        warnings: r.warnings,
      });
    });
  }

  const planId = B.planHash(chunks);
  const titles = m.titles || {};
  const plan = {
    planId,
    courseTitle: m.courseTitle,
    setCapUsd: m.setCapUsd == null ? 0.2 : m.setCapUsd,
    docs: docs.map((d) => ({ name: d.name, title: titles[B.stemOf(d.name)] || B.stemOf(d.name) })),
    sets,
    chunks,
  };
  const items = sets.reduce((a, s) => a + s.questions.length, 0);
  const report = {
    plan_id: planId,
    files_total: files.length,
    files_kept: docs.length,
    dropped: dropped.map(({ name, reason, of, letters, containment }) => ({ name, reason, of, letters, containment })),
    per_file: perDoc,
    near_duplicate_pairs_info: near.filter((p) => !nearDrop.has(p.a)).slice(0, 20),
    totals: {
      raw_chars: files.reduce((a, f) => a + f.rawChars, 0),
      final_chars: docs.reduce((a, d) => a + d.text.length, 0),
      chunks: chunks.length,
      avg_chunk_chars: Math.round(chunks.reduce((a, c) => a + c.text.length, 0) / Math.max(1, chunks.length)),
    },
    psy12_max_chunks: PSY12_MAX_CHUNKS,
    over_psy12_max_chunks: chunks.length > PSY12_MAX_CHUNKS,
    embed_estimate: { sec_per_chunk: secPerChunk, ...B.estimateEmbed(chunks.length, secPerChunk) },
    sets: setReports,
    items_total: items,
    storage_mb_kb_for_all_sets: Math.round((chunks.length * KB_PER_CHUNK * sets.length) / 1024),
    storage_mb_incl_student_copies: Math.round((chunks.length * KB_PER_CHUNK * sets.length * 2) / 1024),
    db_writes: {
      courses: 1,
      course_members: 1,
      exam_sets: sets.length,
      exam_items: items,
      exam_sources: docs.length * sets.length,
      exam_chunks: chunks.length * sets.length,
      exam_jobs: sets.length * 3,
      student_copy_sets: sets.length,
    },
  };
  return { plan, report };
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

async function cmdEmbed(argv) {
  const planFile = arg(argv, '--plan');
  const url = arg(argv, '--ollama');
  const limit = Number(arg(argv, '--limit', '0')) || Infinity;
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const cache = path.join(path.dirname(planFile), 'embeddings.jsonl');
  const have = new Map();
  if (fs.existsSync(cache)) {
    for (const l of fs.readFileSync(cache, 'utf8').split('\n')) {
      if (!l) continue;
      const o = JSON.parse(l);
      have.set(o.i, o.e);
    }
  }
  let done = 0;
  const t0 = Date.now();
  for (let i = 0; i < plan.chunks.length && done < limit; i += 1) {
    if (have.has(i)) continue;
    const e = await embedOne(url, plan.chunks[i].text);
    fs.appendFileSync(cache, JSON.stringify({ i, e }) + '\n');
    have.set(i, e);
    done += 1;
    if (done % 50 === 0) console.log(`embedded ${have.size}/${plan.chunks.length}, ${Math.round((Date.now() - t0) / 1000)}s`);
  }
  console.log(`embedded ${have.size}/${plan.chunks.length}`);
}

function cmdSql(argv) {
  const planFile = arg(argv, '--plan');
  const out = arg(argv, '--out');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const cache = path.join(path.dirname(planFile), 'embeddings.jsonl');
  if (fs.existsSync(cache)) {
    for (const l of fs.readFileSync(cache, 'utf8').split('\n')) {
      if (!l) continue;
      const o = JSON.parse(l);
      if (plan.chunks[o.i]) plan.chunks[o.i].embedding = o.e;
    }
  }
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const w = (n, s) => fs.writeFileSync(path.join(out, n), s, { mode: 0o600 });
  w('load.sql', S.buildLoadSql(plan));
  for (const s of plan.sets.slice(1)) w(`next_set_${s.k}.sql`, S.buildNextSetSql(plan, s.k));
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

module.exports = { buildPlan, readManifest };
