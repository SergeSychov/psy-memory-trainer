'use strict';

/**
 * Retrieval helpers for the exam knowledge base (psy_12 generate/review, chunking).
 * Pure functions, no network, no course texts. Embeddable into n8n Code nodes via embed_libs.
 *
 *   namedTerms(question, opts)       -> [{ word, stem }]   content words of the question (the "named terms")
 *   buildQuery(question, terms)      -> string             question + named terms (embedding / keyword query)
 *   rankChunks(cands, terms, opts)   -> chunks[]           drop tiny chunks, boost term matches, keep top k
 *   chunkText(text, size, overlap, min) -> string[]        paragraph chunker that never leaves crumbs
 *
 * Why (report of the first expert-review runs): of 26 known errors, 9 had the needed passage in the knowledge
 * base but outside the top-3 (rank 4-9), usually for short title-like questions; some top-3 slots were taken by
 * 64-character crumbs (headings). So: more candidates (pool), term boost, no crumbs, k = 6.
 */

const RETRIEVAL = Object.freeze({
  top_k: 6, // fragments given to the generator and the reviewer
  pool: 12, // candidates asked from match_exam_chunks (max 20 there), re-ranked here
  min_chunk_chars: 200, // shorter chunks are merged at chunking time and ignored at query time
  term_boost: 0.04, // max score bonus (cosine scale 0..1) for a chunk that contains all named terms
  max_terms: 6,
});

const STOP = new Set((
  'какой какая какое какие каких какого какому каким какими какую такое такой такая такие этого этой этом этих ' +
  'чтобы чего чему чем сколько когда почему зачем которые которая который которое которых которого ' +
  'верно верное верный неверно утверждение утверждения вариант варианты ответ ответы вопрос ' +
  'относятся относится называется называют понимают понимается выделяют выделяет описывают описывает ' +
  'основные основной основная основное главные главное такое также помимо между через после перед ' +
  'является являются может могут нужно можно должен должна должны будет иметь имеют ' +
  'расскажите опишите назовите перечислите дайте приведите объясните раскройте сравните ' +
  'особенности характеристика характеристики понятие понятия определение определения кратко подробно'
).split(/\s+/));

function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();
}

/** Crude Russian stem: cut the ending, keep >= 4 letters (matches the other word forms of the same lemma). */
function stemOf(w) {
  const keep = w.length >= 10 ? 7 : w.length >= 8 ? 6 : w.length >= 6 ? 5 : 4;
  return w.slice(0, keep);
}

function namedTerms(question, opts) {
  const o = { ...RETRIEVAL, ...(opts || {}) };
  const seen = new Set();
  const words = [];
  for (const w of norm(question).split(' ')) {
    if (w.length < 5 || STOP.has(w) || /^\d+$/.test(w)) continue;
    const stem = stemOf(w);
    if (seen.has(stem)) continue;
    seen.add(stem);
    words.push({ word: w, stem });
  }
  // longer words are more specific; keep the original order among equals
  return words
    .map((t, i) => ({ t, i }))
    .sort((a, b) => b.t.word.length - a.t.word.length || a.i - b.i)
    .slice(0, o.max_terms)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.t);
}

function buildQuery(question, terms) {
  const q = String(question == null ? '' : question).replace(/\s+/g, ' ').trim();
  const t = (terms || []).map((x) => x.word).join(' ');
  return (t ? `${q} ${t}` : q).slice(0, 2000);
}

/**
 * @param {Array<{text:string, score:number}>} cands candidates in score order (best first)
 * @param {Array<{stem:string}>} terms from namedTerms
 * @returns {Array<{text:string, score:number, rank_score:number, matched:number}>}
 */
function rankChunks(cands, terms, opts) {
  const o = { ...RETRIEVAL, ...(opts || {}) };
  const all = (Array.isArray(cands) ? cands : []).filter((c) => c && typeof c.text === 'string' && c.text.trim());
  // existing data keeps its crumbs (nothing is deleted): they are simply not offered to the model
  const usable = all.filter((c) => c.text.trim().length >= o.min_chunk_chars);
  const pool = usable.length ? usable : all.slice(0, o.top_k);
  const ts = (terms || []).filter((t) => t && t.stem);
  const n = pool.length;
  const normed = pool.map((c) => norm(c.text));
  // terms found in every candidate say nothing: weight by inverse document frequency inside the pool
  const weight = ts.map((t) => {
    const df = normed.filter((h) => h.includes(t.stem)).length;
    return Math.max(0, Math.log((n + 1) / (df + 1)));
  });
  const total = weight.reduce((a, b) => a + b, 0);
  const scored = pool.map((c, i) => {
    let got = 0;
    let matched = 0;
    ts.forEach((t, j) => {
      if (normed[i].includes(t.stem)) {
        got += weight[j];
        matched += 1;
      }
    });
    const bonus = total > 0 ? o.term_boost * (got / total) : 0;
    return { text: c.text, score: Number(c.score) || 0, rank_score: (Number(c.score) || 0) + bonus, matched, i };
  });
  scored.sort((a, b) => b.rank_score - a.rank_score || a.i - b.i);
  return scored.slice(0, o.top_k).map(({ i: _i, ...rest }) => rest);
}

/**
 * Paragraph chunker (same shape as before) that does not leave crumbs: a chunk shorter than `min` is merged with
 * the next paragraph (headings stay with their text) and a short tail is appended to the previous chunk, as long
 * as the result stays within size * 1.25.
 */
function chunkText(text, size, overlap, min) {
  const minChars = min == null ? RETRIEVAL.min_chunk_chars : min;
  const hard = Math.floor(size * 1.25);
  const paras = String(text || '')
    .replace(/\r/g, '')
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const out = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const p of paras) {
    if (p.length > size) {
      // a short heading in front of a long paragraph stays with its first slice
      const head = cur && cur.length < minChars ? cur + '\n' : '';
      if (head) cur = '';
      flush();
      const body = head + p;
      for (let i = 0; i < body.length; i += size - overlap) {
        out.push(body.slice(i, i + size));
        if (i + size >= body.length) break;
      }
      continue;
    }
    if (cur && (cur + '\n' + p).length > size && !(cur.length < minChars && (cur + '\n' + p).length <= hard)) flush();
    cur = cur ? cur + '\n' + p : p;
  }
  flush();
  // crumbs left at the end (or between long slices): glue to the previous chunk when it fits
  const res = [];
  for (const c of out) {
    if (c.length < minChars && res.length && (res[res.length - 1] + '\n' + c).length <= hard) res[res.length - 1] += '\n' + c;
    else res.push(c);
  }
  return res;
}

module.exports = { RETRIEVAL, STOP, norm, stemOf, namedTerms, buildQuery, rankChunks, chunkText };
