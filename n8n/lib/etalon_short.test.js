'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./etalon_short');

// synthetic text only (no course material)
const etalon = 'Альфа-модель описывает три уровня: базовый, средний и верхний. Базовый уровень отвечает за '
  + 'устойчивость системы, средний уровень отвечает за координацию элементов, верхний уровень отвечает за '
  + 'целеполагание. Переход между уровнями идёт снизу вверх, каждый уровень опирается на предыдущий. '
  + 'Нарушение базового уровня делает неустойчивыми все остальные уровни системы.';
const item = { question_text: 'Что описывает альфа-модель?', etalon, bullets: '["три уровня"]' };

test('buildRequest: system + user, thinking off', () => {
  const b = S.buildRequest(item);
  assert.equal(b.messages.length, 2);
  assert.equal(b.enable_thinking, false);
  assert.match(b.messages[1].content, /КЛЮЧЕВОЕ\n• три уровня/);
  assert.ok(S.estimateCostUsd(b) > 0 && S.estimateCostUsd(b) < 0.001);
});

test('normalizeShort: markers, heading, markdown', () => {
  assert.equal(S.normalizeShort('Суть:\n- **a**\n2) b\n• c'), '• a\n• b\n• c');
  assert.equal(S.normalizeShort('  '), null);
});

test('validateShort: good compression passes', () => {
  const r = S.validateShort('• Альфа-модель: три уровня — базовый, средний, верхний.\n'
    + '• Базовый уровень — устойчивость системы.\n• Средний — координация элементов, верхний — целеполагание.\n'
    + '• Переход снизу вверх: каждый уровень опирается на предыдущий.', item);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('validateShort: rejects invented words, numbers, too long, too few lines', () => {
  const novel = S.validateShort('• Квантовая гравитация определяет пространство.\n• Фотоны излучаются звёздами постоянно.\n'
    + '• Галактики вращаются вокруг чёрных дыр.', item);
  assert.equal(novel.ok, false);
  assert.equal(novel.reason, 'novel_words');
  const num = S.validateShort('• Альфа-модель описывает 7 уровней системы.\n• Базовый уровень отвечает за устойчивость.\n'
    + '• Верхний уровень отвечает за целеполагание системы.', item);
  assert.equal(num.reason, 'novel_number');
  assert.equal(S.validateShort('• a\n• b', item).reason, 'lines');
  assert.equal(S.validateShort(etalon.split('. ').map((x) => '• ' + x).join('\n'), item).ok, false);
  assert.equal(S.validateShort('• x\n• y\n• z', { etalon: 'коротко' }).reason, 'source_short');
});

test('costFromUsage', () => {
  assert.equal(S.costFromUsage({ prompt_tokens: 1e6, completion_tokens: 0 }), 0.05);
});

test('prompt v2: exactly 4 points, merge ideas; v1 kept for history', () => {
  assert.equal(S.PROMPT_VERSION, 'etalon_short_v2');
  assert.match(S.SYSTEM, /РОВНО 4 пункта/);
  assert.match(S.SYSTEM_V1, /3–5 пунктов/);
});
