'use strict';

// Synthetic checks only (no course text).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const R = require('./exam_retrieval');

test('namedTerms: content words only, stop words and numbers dropped, stems merge word forms, capped', () => {
  const t = R.namedTerms('Какие основные особенности синтетической квадратуры? Назовите 5 свойств квадратур и пентаграмм.');
  const words = t.map((x) => x.word);
  assert.ok(words.includes('синтетической'));
  assert.ok(words.includes('квадратуры'));
  assert.ok(!words.includes('какие') && !words.includes('основные') && !words.includes('назовите'));
  assert.ok(!words.includes('5'));
  // квадратуры / квадратур share a stem: one term
  assert.equal(new Set(t.map((x) => x.stem)).size, t.length);
  assert.ok(R.namedTerms('альфа бета гамма дельта эпсилон зета этаа ломбардия кораблик подвалы'.repeat(1)).length <= 6);
  assert.deepEqual(R.namedTerms(''), []);
  assert.deepEqual(R.namedTerms(null), []);
});

test('buildQuery: question plus the named terms, bounded', () => {
  const terms = R.namedTerms('Синтетическая квадратура?');
  assert.equal(R.buildQuery('Синтетическая квадратура?', terms), 'Синтетическая квадратура? синтетическая квадратура');
  assert.equal(R.buildQuery('q', []), 'q');
  assert.ok(R.buildQuery('я'.repeat(5000), terms).length <= 2000);
});

const mk = (tag, n = 300) => (tag + ' ').padEnd(n, 'о');

test('rankChunks: crumbs are not offered (existing data untouched), k = 6 by default', () => {
  const cands = [{ text: 'коротко', score: 0.95 }, ...Array.from({ length: 9 }, (_x, i) => ({ text: mk('c' + i), score: 0.8 - i * 0.01 }))];
  const out = R.rankChunks(cands, []);
  assert.equal(out.length, 6);
  assert.ok(out.every((c) => c.text.length >= 200));
  assert.deepEqual(out.map((c) => c.text.slice(0, 2)), ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
  assert.equal(cands.length, 10); // input is not mutated
});

test('rankChunks: only crumbs available -> keep the best ones rather than nothing', () => {
  const out = R.rankChunks([{ text: 'один', score: 0.5 }, { text: 'два', score: 0.4 }], []);
  assert.equal(out.length, 2);
  assert.deepEqual(R.rankChunks([], []), []);
  assert.deepEqual(R.rankChunks(null, []), []);
});

test('rankChunks: a chunk with the rarer named terms overtakes close neighbours but not a far better match', () => {
  const terms = R.namedTerms('Что такое квадратура пентаграммы?');
  const cands = [
    { text: mk('a квадратура'), score: 0.70 },
    { text: mk('b'), score: 0.69 },
    { text: mk('c'), score: 0.68 },
    { text: mk('d'), score: 0.67 },
    { text: mk('e'), score: 0.66 },
    { text: mk('f'), score: 0.65 },
    { text: mk('target квадратура пентаграмма'), score: 0.64 },
    { text: mk('far квадратура пентаграмма'), score: 0.3 },
  ];
  const top = R.rankChunks(cands, terms);
  assert.ok(top.some((c) => c.text.startsWith('target')));
  assert.ok(!top.some((c) => c.text.startsWith('far')), 'the boost is small: it does not rescue a far-off chunk');
  assert.ok(top.find((c) => c.text.startsWith('target')).matched >= 2);
  // terms present in every candidate carry no weight (no reshuffle)
  const same = cands.map((c, i) => ({ text: mk('x' + i + ' квадратура пентаграмма'), score: 0.7 - i * 0.01 }));
  assert.deepEqual(R.rankChunks(same, terms).map((c) => c.text.slice(0, 2)), ['x0', 'x1', 'x2', 'x3', 'x4', 'x5']);
});

test('chunkText: no chunk under the minimum except a lone short text; nothing lost', () => {
  const paras = ['Заголовок', 'а'.repeat(500), 'Подзаголовок', 'б'.repeat(790), 'в'.repeat(1700), 'хвост'];
  const out = R.chunkText(paras.join('\n\n'), 800, 100, 200);
  assert.ok(out.every((c) => c.length >= 200), out.map((c) => c.length).join(','));
  assert.ok(out.every((c) => c.length <= 1000));
  assert.ok(out[0].startsWith('Заголовок'));
  assert.ok(out[out.length - 1].endsWith('хвост'));
  const joined = out.join('');
  assert.ok(joined.includes('б'.repeat(700)));
  assert.deepEqual(R.chunkText('Одно короткое предложение.', 800, 100, 200), ['Одно короткое предложение.']);
  assert.deepEqual(R.chunkText('', 800, 100, 200), []);
});

test('chunkText: ordinary long text still chunks near the target size', () => {
  const text = Array.from({ length: 40 }, (_x, i) => ('Абзац ' + i + ' ').padEnd(350, 'ы')).join('\n\n');
  const out = R.chunkText(text, 800, 100, 200);
  assert.ok(out.length >= 15 && out.length <= 25);
  assert.ok(out.every((c) => c.length >= 200 && c.length <= 1000));
});
