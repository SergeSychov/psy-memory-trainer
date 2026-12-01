'use strict';

// Synthetic data only: fake terms (Фоо, Бар, Баз, Квукс), no real course content.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MIN_QUESTIONS,
  MAX_QUESTIONS,
  parseQuestionList,
  needsLlmAssist,
  formatPreview,
} = require('./exam_parse');

const texts = (r) => r.questions.map((q) => q.text);

test('numbered with "1." — questions and sequential ordinals', () => {
  const r = parseQuestionList('1. Что такое Фоо?\n2. Чем Бар отличается от Баз?\n3. Назовите виды Квукс.');
  assert.equal(r.ok, true);
  assert.equal(r.method, 'rules');
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.questions, [
    { ordinal: 1, text: 'Что такое Фоо?' },
    { ordinal: 2, text: 'Чем Бар отличается от Баз?' },
    { ordinal: 3, text: 'Назовите виды Квукс.' },
  ]);
  assert.equal(needsLlmAssist(r), false);
});

test('numbered with "1)" and fullwidth "1）"', () => {
  const a = parseQuestionList('1) Что такое Фоо?\n2) Чем Бар отличается от Баз?');
  assert.equal(a.ok, true);
  assert.deepEqual(texts(a), ['Что такое Фоо?', 'Чем Бар отличается от Баз?']);
  const b = parseQuestionList('1） Что такое Фоо?\n2） Чем Бар отличается от Баз?');
  assert.equal(b.ok, true);
  assert.equal(b.questions.length, 2);
});

test('dash / en dash / colon markers and "№"', () => {
  const r = parseQuestionList('1 - Что такое Фоо?\n2 – Чем Бар отличается?\n3: Назовите виды Квукс\n№4. Зачем нужен Баз?');
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 4);
  assert.equal(r.questions[0].text, 'Что такое Фоо?');
  assert.equal(r.questions[3].text, 'Зачем нужен Баз?');
});

test('Windows line endings, blank lines and invisible chars', () => {
  const r = parseQuestionList('1.\u200b Что такое Фоо?\r\n\r\n2. Чем Бар отличается?\r\n');
  assert.equal(r.ok, true);
  assert.deepEqual(texts(r), ['Что такое Фоо?', 'Чем Бар отличается?']);
});

test('wrapped lines continue the previous question; text before the list is ignored', () => {
  const r = parseQuestionList('Вопросы к экзамену\n1. Что такое Фоо и чем он\nотличается от Бара?\n2. Назовите виды Квукс');
  assert.equal(r.ok, true);
  assert.equal(r.questions[0].text, 'Что такое Фоо и чем он отличается от Бара?');
  assert.ok(r.warnings.includes('preamble_ignored'));
});

test('"1.5" / "1:30" inside text are not markers', () => {
  const r = parseQuestionList('1.5 литра воды в день');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'too_few');
  const r2 = parseQuestionList('1. Что такое Фоо?\nПример: время 1:30 минуты\n2. Что такое Бар?');
  assert.equal(r2.ok, true);
  assert.equal(r2.questions.length, 2);
  assert.match(r2.questions[0].text, /1:30/);
});

test('fewer than 2 questions fails', () => {
  const one = parseQuestionList('1. Что такое Фоо?');
  assert.equal(one.ok, false);
  assert.equal(one.error, 'too_few');
  assert.equal(one.method, 'rules');
  assert.ok(MIN_QUESTIONS === 2);
  const none = parseQuestionList('Просто абзац без нумерации про Фоо и Бар.');
  assert.equal(none.ok, false);
  assert.deepEqual(none.questions, []);
});

test('empty and non-string input', () => {
  for (const v of ['', '   \n  ', null, undefined, 42]) {
    const r = parseQuestionList(v);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'empty');
    assert.equal(needsLlmAssist(r), true);
  }
});

test('too-short questions are dropped; ok needs >= 2 non-empty left', () => {
  const r = parseQuestionList('1. Что такое Фоо?\n2. Да\n3. Чем Бар отличается?');
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 2);
  assert.deepEqual(r.questions.map((q) => q.ordinal), [1, 2]);
  assert.ok(r.warnings.includes('short_dropped'));

  const bad = parseQuestionList('1. Что такое Фоо?\n2. Да\n3. Нет');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'too_few');
});

test('broken source numbering is renumbered 1..N', () => {
  const r = parseQuestionList('3. Что такое Фоо?\n7. Чем Бар отличается?\n7. Назовите виды Квукс');
  assert.equal(r.ok, true);
  assert.deepEqual(r.questions.map((q) => q.ordinal), [1, 2, 3]);
  assert.ok(r.warnings.includes('renumbered'));
});

test('weak markers (bare "1 Вопрос") need an unbroken 1,2,3 run', () => {
  const ok = parseQuestionList('1 Что такое Фоо?\n2 Чем Бар отличается?\n3 Назовите виды Квукс');
  assert.equal(ok.ok, true);
  assert.ok(ok.warnings.includes('weak_markers'));
  assert.equal(needsLlmAssist(ok), false);
  const no = parseQuestionList('5 групп по Фоо\n9 штук Бара');
  assert.equal(no.ok, false);
});

test('inline list in one line is split but flagged messy', () => {
  const r = parseQuestionList('1. Что такое Фоо? 2. Чем Бар отличается от Баз? 3. Назовите виды Квукс');
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 3);
  assert.ok(r.warnings.includes('inline_split'));
  assert.equal(needsLlmAssist(r), true);
});

test('needsLlmAssist: <2 questions, messy, too_many, missing result', () => {
  assert.equal(needsLlmAssist(parseQuestionList('1. Что такое Фоо?')), true);
  assert.equal(needsLlmAssist(parseQuestionList('1. Что такое Фоо?\n2. Что такое Бар?')), false);
  const long = `1. ${'Очень длинный вопрос про Фоо '.repeat(15)}\n2. Что такое Бар?`;
  const r = parseQuestionList(long);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.includes('long_question'));
  assert.equal(needsLlmAssist(r), true);
  assert.equal(needsLlmAssist(null), true);
  assert.equal(needsLlmAssist({}), true);
  assert.equal(needsLlmAssist({ ok: false, error: 'too_many', questions: [] }), false);
});

test('one giant blob is not a list', () => {
  const blob = 'Фоо и Бар связаны через Баз, а Квукс объясняет почему это так. '.repeat(20);
  const r = parseQuestionList(blob);
  assert.equal(r.ok, false);
  assert.ok(r.meta.input_chars > 500);
  assert.equal(needsLlmAssist(r), true);
});

test('too many questions', () => {
  const lines = Array.from({ length: MAX_QUESTIONS + 1 }, (_, i) => `${i + 1}. Вопрос номер ${i + 1} про Фоо`);
  const r = parseQuestionList(lines.join('\n'));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'too_many');
  assert.equal(r.questions.length, MAX_QUESTIONS);
});

test('formatPreview: short lines, numbering, overflow line', () => {
  const qs = Array.from({ length: 10 }, (_, i) => ({ ordinal: i + 1, text: `Вопрос ${i + 1} про Фоо?` }));
  const lines = formatPreview(qs);
  assert.equal(lines.length, 9);
  assert.equal(lines[0], '1. Вопрос 1 про Фоо?');
  assert.equal(lines[8], '… и ещё 2');
  assert.deepEqual(formatPreview(qs, { max: 10 }).length, 10);
  assert.deepEqual(formatPreview(null), []);
});

test('formatPreview: URLs, markup and control chars are sanitized; long text cut', () => {
  const qs = [
    { ordinal: 1, text: 'Прочитайте https://example.com/secret-path-xyz?token=abc123 и ответьте про Фоо' },
    { ordinal: 2, text: 'Что такое <b>Бар</b>?\u0007' },
    { ordinal: 3, text: `Длинный ${'вопрос '.repeat(40)}` },
  ];
  const lines = formatPreview(qs, { maxChars: 50 });
  const all = lines.join('\n');
  assert.ok(!all.includes('secret-path-xyz'));
  assert.ok(!all.includes('abc123'));
  assert.ok(!/https?:\/\//.test(all));
  assert.ok(!/[<>]/.test(all));
  assert.match(lines[0], /…/);
  assert.match(lines[1], /^2\. Что такое .*Бар.*\?$/);
  assert.ok(Array.from(lines[2]).length <= 53);
  assert.ok(lines[2].endsWith('…'));
});
