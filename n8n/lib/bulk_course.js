'use strict';

/**
 * Bulk course loader, pure part (no network, no DB, no file access).
 *
 * Why: the normal exam-set flow takes at most 3 sources and 1500 chunks. A big course (dozens of
 * lecture files) is loaded once, by the operator, through this tooling instead.
 *
 *   cleanText(raw)                      -> string       (page numbers, OCR noise, headers/footers, hyphenation)
 *   splitLongParagraphs(text, max)      -> string       (sentence-aligned pieces, so chunks do not cut mid-sentence)
 *   stemOf(fileName)                    -> string       (plain / _ocr variants share one stem)
 *   selectDocs(files, opts)             -> { kept[], dropped[] }
 *   dedupeParagraphs(docs)              -> { docs[], removed{name:chars} }
 *   nearDuplicates(docs, opts)          -> [{ a, b, containment }]
 *   splitSectionsByNumberReset(raw)     -> string[]     (one raw list per run of 1,2,3...)
 *   buildChunks(docs, opts)             -> [{ src_idx, ordinal, text }]   (same chunker as psy_12 parse)
 *   estimateEmbed(count, secPerChunk)   -> { seconds, minutes }
 *   planHash(chunks)                    -> short hex id of the loaded material (no content in it)
 *
 * No course content lives here. Tests use synthetic text only.
 */

const crypto = require('node:crypto');
const { chunkText, RETRIEVAL } = require('./exam_retrieval');

const LETTER_RE = /[A-Za-zА-Яа-яЁё]/g;

function letters(text) {
  const m = String(text || '').match(LETTER_RE);
  return m ? m.length : 0;
}

function cleanText(raw) {
  let t = String(raw || '').replace(/\r\n?/g, '\n').replace(/[\f\v]/g, '\n\n');
  t = t.normalize('NFC');
  t = t
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
    .replace(/[^\S\n]+/g, ' ');
  // word split by a hyphen at a line end
  t = t.replace(/([A-Za-zА-Яа-яЁё]{2})-\n([a-zа-яё]{2})/g, '$1$2');

  let lines = t.split('\n').map((l) => l.trim());

  const pageNo = /^(?:стр\.?|страница|page|-)?\s*\d{1,4}\s*(?:\/\s*\d{1,4}|из\s+\d{1,4})?\s*-?$/i;
  lines = lines.filter((l) => {
    if (!l) return true;
    if (pageNo.test(l)) return false;
    // OCR noise: almost no letters in a line that is not a table row or a list marker
    if (l.length >= 4 && !l.includes('|') && letters(l) / l.length < 0.35) return false;
    return true;
  });

  // repeating running headers / footers
  const freq = new Map();
  for (const l of lines) {
    if (l.length < 3 || l.length > 100) continue;
    const k = l.toLowerCase();
    freq.set(k, (freq.get(k) || 0) + 1);
  }
  lines = lines.filter((l) => !(l && l.length >= 3 && l.length <= 100 && (freq.get(l.toLowerCase()) || 0) >= 5));

  const paras = [];
  let cur = [];
  for (const l of lines) {
    if (!l) {
      if (cur.length) paras.push(cur.join(' '));
      cur = [];
    } else cur.push(l);
  }
  if (cur.length) paras.push(cur.join(' '));
  return paras.join('\n\n');
}

function splitLongParagraphs(text, max) {
  const out = [];
  for (const p of String(text || '').split(/\n{2,}/)) {
    if (p.length <= max) {
      out.push(p);
      continue;
    }
    const sentences = p.split(/(?<=[.!?…])\s+(?=[А-ЯЁA-Z«"(\d—-])/);
    let cur = '';
    for (const s of sentences) {
      if (cur && (cur + ' ' + s).length > max) {
        out.push(cur);
        cur = s;
      } else cur = cur ? cur + ' ' + s : s;
    }
    if (cur) out.push(cur);
  }
  return out.join('\n\n');
}

function stemOf(name) {
  return String(name || '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/_ocr$/i, '');
}

/**
 * files: [{ name, text }]  (text = cleaned)
 * opts:  { minLetters = 1500, exclude: RegExp[] }
 * dropped[].reason: excluded_by_pattern | too_short | duplicate_variant
 */
function selectDocs(files, opts = {}) {
  const minLetters = opts.minLetters == null ? 1500 : opts.minLetters;
  const exclude = (opts.exclude || []).map((r) => (r instanceof RegExp ? r : new RegExp(r, 'i')));
  const dropped = [];
  const live = [];
  for (const f of files) {
    const n = letters(f.text);
    if (exclude.some((r) => r.test(f.name))) dropped.push({ name: f.name, reason: 'excluded_by_pattern', letters: n });
    else if (n < minLetters) dropped.push({ name: f.name, reason: 'too_short', letters: n });
    else live.push({ ...f, letters: n });
  }
  const byStem = new Map();
  for (const f of live) {
    const k = stemOf(f.name);
    if (!byStem.has(k)) byStem.set(k, []);
    byStem.get(k).push(f);
  }
  const kept = [];
  for (const group of byStem.values()) {
    // most letters wins; a tie goes to the plain (non-OCR) file
    group.sort((a, b) => b.letters - a.letters || (/_ocr\./i.test(a.name) ? 1 : 0) - (/_ocr\./i.test(b.name) ? 1 : 0));
    kept.push(group[0]);
    for (const loser of group.slice(1)) dropped.push({ name: loser.name, reason: 'duplicate_variant', letters: loser.letters, of: group[0].name });
  }
  kept.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { kept, dropped };
}

function normPara(p) {
  return p.toLowerCase().replace(/[^a-zа-яё0-9]+/g, '');
}

function sha(s, n = 16) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
}

/** A repeated paragraph (>= minLen letters) stays only in the largest document that has it. */
function dedupeParagraphs(docs, minLen = 80) {
  const order = [...docs].sort((a, b) => letters(b.text) - letters(a.text) || (a.name < b.name ? -1 : 1));
  const seen = new Set();
  const outByName = new Map();
  const removed = {};
  for (const d of order) {
    const keep = [];
    let cut = 0;
    for (const p of d.text.split(/\n{2,}/)) {
      const k = normPara(p);
      if (k.length >= minLen) {
        const h = sha(k);
        if (seen.has(h)) {
          cut += p.length;
          continue;
        }
        seen.add(h);
      }
      keep.push(p);
    }
    removed[d.name] = cut;
    outByName.set(d.name, { ...d, text: keep.join('\n\n') });
  }
  return { docs: docs.map((d) => outByName.get(d.name)), removed };
}

function shingles(text, k = 7) {
  const w = text.toLowerCase().match(/[a-zа-яё0-9]+/g) || [];
  const s = new Set();
  for (let i = 0; i + k <= w.length; i += 1) s.add(sha(w.slice(i, i + k).join(' '), 10));
  return s;
}

/** Pairs where the smaller document is mostly contained in the other one. */
function nearDuplicates(docs, opts = {}) {
  const min = opts.min == null ? 0.4 : opts.min;
  const sh = docs.map((d) => ({ name: d.name, set: shingles(d.text), len: d.text.length }));
  const res = [];
  for (let i = 0; i < sh.length; i += 1) {
    for (let j = i + 1; j < sh.length; j += 1) {
      const [small, big] = sh[i].set.size <= sh[j].set.size ? [sh[i], sh[j]] : [sh[j], sh[i]];
      if (!small.set.size) continue;
      let hit = 0;
      for (const h of small.set) if (big.set.has(h)) hit += 1;
      const c = hit / small.set.size;
      if (c >= min) res.push({ a: small.name, b: big.name, containment: Math.round(c * 1000) / 1000 });
    }
  }
  return res.sort((x, y) => y.containment - x.containment);
}

/**
 * One raw list with several sections (1,2,3,… then 1,2,3,… again) -> raw text per section.
 * A short unindented line before the new "1" is a section heading and goes with the new section.
 */
function splitSectionsByNumberReset(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').replace(/\f/g, '\n').split('\n');
  const marker = /^ {0,3}(\d{1,3})(?:[\s.)]|$)/;
  const starts = [0];
  let last = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = marker.exec(lines[i]);
    if (!m) continue;
    const n = Number(m[1]);
    if (n === 1 && last > 1) {
      let s = i;
      let j = i - 1;
      while (j >= 0 && !lines[j].trim()) j -= 1;
      while (j >= 0 && lines[j].trim() && !/^\s/.test(lines[j]) && lines[j].length <= 120 && !marker.test(lines[j])) {
        s = j;
        j -= 1;
      }
      starts.push(s);
    }
    last = n;
  }
  const out = [];
  for (let k = 0; k < starts.length; k += 1) {
    out.push(lines.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : lines.length).join('\n'));
  }
  return out;
}

/** docs: [{ name, text }] -> chunks with src_idx = index in docs. Same chunker and sizes as the psy_12 parse step. */
function buildChunks(docs, opts = {}) {
  const size = opts.chunkChars || RETRIEVAL.chunk_chars || 800;
  const overlap = opts.overlapChars == null ? RETRIEVAL.chunk_overlap_chars || 100 : opts.overlapChars;
  const min = opts.minChunkChars || RETRIEVAL.min_chunk_chars || 200;
  const out = [];
  docs.forEach((d, src_idx) => {
    const prepared = opts.sentenceSplit === false ? d.text : splitLongParagraphs(d.text, size);
    chunkText(prepared, size, overlap, min).forEach((text, ordinal) => out.push({ src_idx, ordinal, text }));
  });
  return out;
}

/**
 * Rough, offline check "is the question's vocabulary in the knowledge base?" (no embeddings, no LLM).
 * For each question: share of its content-word stems (first 5 letters) found together in the single best chunk.
 * Returns per question { ordinal, ratio, best_chunk }; a low ratio means weak coverage for that question.
 */
function lexicalCoverage(questions, chunks) {
  const stems = (t) => {
    const w = String(t || '').toLowerCase().match(/[а-яёa-z]{5,}/g) || [];
    return [...new Set(w.map((x) => x.slice(0, 5)))];
  };
  const chunkStems = chunks.map((c) => new Set(stems(c.text)));
  return questions.map((qn) => {
    const qs = stems(qn.text);
    let best = 0;
    let bestIdx = -1;
    chunkStems.forEach((cs, i) => {
      let hit = 0;
      for (const x of qs) if (cs.has(x)) hit += 1;
      if (hit > best) {
        best = hit;
        bestIdx = i;
      }
    });
    return { ordinal: qn.ordinal, ratio: qs.length ? Math.round((best / qs.length) * 100) / 100 : 0, best_chunk: bestIdx };
  });
}

function estimateEmbed(count, secPerChunk) {
  const seconds = Math.round(count * secPerChunk);
  return { seconds, minutes: Math.round(seconds / 6) / 10 };
}

function planHash(chunks) {
  const h = crypto.createHash('sha1');
  for (const c of chunks) h.update(c.text).update('\u0000');
  return h.digest('hex').slice(0, 12);
}

module.exports = {
  letters,
  cleanText,
  splitLongParagraphs,
  stemOf,
  selectDocs,
  dedupeParagraphs,
  nearDuplicates,
  splitSectionsByNumberReset,
  buildChunks,
  estimateEmbed,
  lexicalCoverage,
  planHash,
};
