'use strict';

// Synthetic data only: fake terms (Фоо, Бар, Баз, Квукс), no real course content.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const B = require('./bulk_course');
const S = require('./bulk_sql');

const para = (w, n) => Array.from({ length: n }, (_, i) => `Фоо ${w} бар баз квукс номер ${i}. Синтетический абзац про вымышленные понятия.`).join('\n\n');

test('cleanText: page numbers, noise, hyphenation, running header', () => {
  const header = 'Колонтитул Фоо';
  const raw = [header, 'Фоо бар-\nбаз квукс абзац.', '12', '~ . , \' : ;', header, header, header, header, '', 'Второй абзац Фоо.'].join('\n');
  const t = B.cleanText(raw);
  assert.ok(!t.includes('Колонтитул'));
  assert.ok(!/\n12\n/.test('\n' + t + '\n'));
  assert.ok(t.includes('барбаз'));
  assert.ok(!t.includes('~'));
  assert.ok(t.includes('Второй абзац'));
});

test('selectDocs: too short, excluded, plain vs _ocr keeps the one with more letters', () => {
  const files = [
    { name: 'a.txt', text: 'я'.repeat(200) },
    { name: 'b.txt', text: 'я'.repeat(2000) },
    { name: 'b_ocr.txt', text: 'я'.repeat(5000) },
    { name: 'c.txt', text: 'я'.repeat(3000) },
    { name: 'scratch_d.txt', text: 'я'.repeat(3000) },
  ];
  const { kept, dropped } = B.selectDocs(files, { exclude: ['^scratch_'] });
  assert.deepEqual(kept.map((d) => d.name), ['b_ocr.txt', 'c.txt']);
  const why = Object.fromEntries(dropped.map((d) => [d.name, d.reason]));
  assert.deepEqual(why, { 'a.txt': 'too_short', 'scratch_d.txt': 'excluded_by_pattern', 'b.txt': 'duplicate_variant' });
});

test('dedupeParagraphs: a repeated paragraph stays in the largest document only', () => {
  const shared = 'Общий абзац про Фоо и Бар. '.repeat(6);
  const big = { name: 'big.txt', text: [para('альфа', 10), shared].join('\n\n') };
  const small = { name: 'small.txt', text: [shared, 'Уникальный хвост Фоо.'].join('\n\n') };
  const r = B.dedupeParagraphs([small, big]);
  assert.ok(r.docs[1].text.includes('Общий абзац'));
  assert.ok(!r.docs[0].text.includes('Общий абзац'));
  assert.ok(r.removed['small.txt'] > 0);
});

test('nearDuplicates finds a contained document', () => {
  const a = { name: 'a', text: para('альфа', 40) };
  const b = { name: 'b', text: para('альфа', 20) };
  const c = { name: 'c', text: Array.from({ length: 20 }, (_, i) => `Совсем другой текст ${i} без общих слов: Хрум Зам Тик Так Лот Мох ${i * 7}.`).join('\n\n') };
  const r = B.nearDuplicates([a, b, c], { min: 0.5 });
  assert.equal(r.length, 1);
  assert.equal(r[0].a, 'b');
  assert.ok(r[0].containment >= 0.9);
});

test('splitSectionsByNumberReset: sections with headings and a form feed', () => {
  const raw = [
    'Заголовок общий', '', 'Раздел А', '1   Вопрос Фоо один?', '2   Вопрос Бар два?', '    продолжение два', '',
    '\fРаздел Б', '1   Вопрос Баз один?', '2   Вопрос Квукс два?', '3   Вопрос три?',
  ].join('\n');
  const s = B.splitSectionsByNumberReset(raw);
  assert.equal(s.length, 2);
  assert.ok(s[0].includes('Раздел А') && !s[0].includes('Раздел Б'));
  assert.ok(s[1].startsWith('Раздел Б') || s[1].includes('Раздел Б'));
  assert.ok(s[1].includes('Вопрос три'));
});

test('buildChunks: sentence-aligned, within the psy_12 size, src_idx and ordinals', () => {
  const docs = [{ name: 'a', text: para('альфа', 60) }, { name: 'b', text: para('бета', 5) }];
  const ch = B.buildChunks(docs);
  assert.ok(ch.length > 5);
  assert.ok(ch.every((c) => c.text.length <= 1000));
  assert.deepEqual([...new Set(ch.map((c) => c.src_idx))], [0, 1]);
  const o = ch.filter((c) => c.src_idx === 0).map((c) => c.ordinal);
  assert.deepEqual(o, o.map((_, i) => i));
});

test('splitLongParagraphs breaks a wall of text at sentence ends', () => {
  const wall = Array.from({ length: 40 }, (_, i) => `Предложение номер ${i} про Фоо.`).join(' ');
  const out = B.splitLongParagraphs(wall, 300).split('\n\n');
  assert.ok(out.length > 3);
  assert.ok(out.every((p) => p.length <= 300 && p.endsWith('.')));
});

test('lexicalCoverage: covered question scores higher than an uncovered one', () => {
  const chunks = [{ text: 'Квукс базовая теория фокусировки внимания и доминанты' }];
  const [a, b] = B.lexicalCoverage([{ ordinal: 1, text: 'Опишите теорию доминанты внимания' }, { ordinal: 2, text: 'Расскажите про совершенно другое явление' }], chunks);
  assert.ok(a.ratio > b.ratio);
});

test('planHash depends on text only and is short hex', () => {
  const h = B.planHash([{ text: 'Фоо' }, { text: 'Бар' }]);
  assert.match(h, /^[0-9a-f]{12}$/);
  assert.notEqual(h, B.planHash([{ text: 'Фоо' }]));
});

function plan(withEmb = true) {
  const chunks = [
    { src_idx: 0, ordinal: 0, text: "Фоо 'бар'\tбаз\\квукс\nстрока", embedding: withEmb ? Array(1024).fill(0.123456789) : undefined },
  ];
  return {
    planId: B.planHash(chunks),
    courseTitle: "Курс 'Фоо'",
    setCapUsd: 0.2,
    docs: [{ name: 'a.txt', title: 'Документ А' }],
    sets: [
      { k: 1, title: 'Набор 1', questions: [{ ordinal: 1, text: 'Что такое Фоо?' }] },
      { k: 2, title: 'Набор 2', questions: [{ ordinal: 1, text: 'Что такое Бар?' }] },
    ],
    chunks,
  };
}

test('SQL: load script is one transaction, escapes COPY data and quotes, marks parse/embed done', () => {
  const sql = S.buildLoadSql(plan());
  assert.ok(sql.startsWith('\\set ON_ERROR_STOP on'));
  assert.equal((sql.match(/^BEGIN;$/gm) || []).length, 1);
  assert.equal((sql.match(/^COMMIT;$/gm) || []).length, 1);
  assert.ok(sql.includes("'Курс ''Фоо'''"));
  assert.ok(sql.includes("Фоо 'бар'\\tбаз\\\\квукс\\nстрока"));
  assert.ok(sql.includes('{0.1234568,'));
  assert.ok(sql.includes('psy.create_exam_set') && sql.includes('psy.confirm_exam_set'));
  assert.ok(sql.includes("IN ('parse', 'embed')"));
  assert.ok(!/\bDELETE\b|DROP TABLE|TRUNCATE/i.test(sql));
});

test('SQL: load refuses chunks without embeddings', () => {
  assert.throws(() => S.buildLoadSql(plan(false)), /without embedding/);
});

function kbPlan() {
  const emb = Array(1024).fill(0.5);
  const c = (src_idx, ordinal, text) => ({ src_idx, ordinal, text, h: B.planHash([{ text }]), embedding: emb });
  return {
    planId: 'abcdef123456',
    courseTitle: 'Курс Фоо',
    setCapUsd: 0.2,
    docs: [{ name: 'a.txt', title: 'А' }, { name: 'b.txt', title: 'Б' }, { name: 'c.txt', title: 'В' }],
    sets: [
      { k: 1, title: 'Набор 1', kb: 'one', questions: [{ ordinal: 1, text: 'Что такое Фоо?' }] },
      { k: 2, title: 'Набор 2', kb: 'two', questions: [{ ordinal: 1, text: 'Что такое Бар?' }] },
    ],
    kbs: { one: { chunks: [c(0, 0, 'Фоо один'), c(1, 0, 'Бар один')] }, two: { chunks: [c(2, 0, 'Баз два'), c(2, 1, 'Квукс два'), c(2, 2, 'Еще')] } },
  };
}

test('SQL: per-set knowledge bases, each set gets only its own chunks and sources', () => {
  const p = kbPlan();
  const load = S.buildLoadSql(p);
  assert.ok(load.includes('Фоо один') && !load.includes('Баз два'));
  assert.ok(load.includes("IF n <> 2 THEN"));
  const next = S.buildNextSetSql(p, 2);
  assert.ok(next.includes('Баз два') && !next.includes('Фоо один'));
  assert.ok(next.includes("IF n <> 3 THEN") && next.includes('owner_busy') && next.includes('first_set_missing'));
  assert.ok(next.includes('"idx":2') && !next.includes('"idx":0'));
  assert.throws(() => S.buildNextSetSql(p, 1));
  p.kbs.two.chunks[0].embedding = undefined;
  assert.throws(() => S.buildNextSetSql(p, 2), /without embedding/);
});

test('kbDocs: include patterns and union of knowledge bases', () => {
  const { kbDocs } = require('../scripts/bulk_loader/bulk_loader');
  const kept = ['X_1.txt', 'X_2.txt', 'Y_1.txt', 'Z_1.txt'].map((name) => ({ name }));
  const defs = { x: { include: ['^X_'] }, y: { include: ['^Y_'], exclude: ['nothing'] }, xy: { union: ['x', 'y'] }, bad: { union: ['bad'] } };
  assert.deepEqual(kbDocs('x', defs, kept), ['X_1.txt', 'X_2.txt']);
  assert.deepEqual(kbDocs('xy', defs, kept), ['X_1.txt', 'X_2.txt', 'Y_1.txt']);
  assert.throws(() => kbDocs('bad', defs, kept), /cycle/);
  assert.throws(() => kbDocs('nope', defs, kept), /unknown/);
});

test('SQL: share uses a psql var and no Telegram; rollback by marker', () => {
  const p = plan();
  const share = S.buildShareSql(p);
  assert.ok(share.includes(":'student_id'") && share.includes('quota_charged') && share.includes('course_members'));
  assert.ok(!/telegram_user_id|outbox/i.test(share), 'sharing must not touch Telegram/outbox');
  const rb = S.buildRollbackSql(p);
  assert.ok(rb.includes(`bulk:${p.planId}:%`) && rb.includes('DELETE FROM psy.exam_sets'));
});
