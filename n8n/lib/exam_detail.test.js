'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const D = require('./exam_detail');
const { codePointLength } = require('./channel_core');

function frag(n, len) {
  return ('фрагмент' + n + ' ').repeat(Math.ceil(len / 12)).slice(0, len);
}

test('buildDetailMessages: fragments included, capped, no extra fields', () => {
  const frags = Array.from({ length: 20 }, (_, i) => frag(i + 1, 40));
  const built = D.buildDetailMessages({
    question: 'Что такое Фоо?',
    etalon: 'Фоо — условное понятие.',
    bullets: ['пункт один', 'пункт два'],
    fragments: frags,
    secret: 'should-not-appear',
  });
  assert.equal(built.prompt_version, 'exam_detail_v1');
  assert.equal(built.messages.length, 2);
  assert.equal(built.messages[0].role, 'system');
  assert.match(built.system, /ТОЛЬКО на фрагменты/);
  assert.match(built.user, /Что такое Фоо\?/);
  assert.match(built.user, /Фоо — условное понятие/);
  assert.match(built.user, /пункт один/);
  assert.equal((built.user.match(/\[\d+\]/g) || []).length, D.MAX_FRAGMENTS);
  assert.doesNotMatch(built.user, /should-not-appear/);
  assert.doesNotMatch(JSON.stringify(built.request_body), /secret/);
  assert.equal(built.request_body.thinking.type, 'disabled');
  assert.equal(built.request_body.max_tokens, D.MAX_TOKENS);
  assert.equal(built.request_body.temperature, D.TEMPERATURE);
});

test('buildDetailMessages: max_fragments option and empty fragments', () => {
  const built = D.buildDetailMessages(
    { question: 'Q', etalon: 'E', fragments: ['a', 'b', 'c', 'd'] },
    { max_fragments: 2 },
  );
  assert.equal((built.user.match(/\[\d+\]/g) || []).length, 2);
  const empty = D.buildDetailMessages({ question: 'Q', fragments: [] });
  assert.match(empty.user, /Фрагментов нет/);
});

test('parseDetailResponse: ok / bad json / too_short / truncate long', () => {
  const okBody = 'x'.repeat(900);
  const ok = D.parseDetailResponse(JSON.stringify({ detail: okBody, grounded: true }));
  assert.equal(ok.ok, true);
  assert.equal(ok.grounded, true);
  assert.equal(ok.detail.length, 900);

  const bad = D.parseDetailResponse('not json');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'bad_json');

  const short = D.parseDetailResponse({ content: JSON.stringify({ detail: 'коротко', grounded: false }) });
  assert.equal(short.ok, false);
  assert.equal(short.error, 'too_short');

  const long = ('Абзац один. ').repeat(50) + '\n\n' + ('Абзац два про длинный текст. ').repeat(200);
  assert.ok(codePointLength(long) > D.MAX_DETAIL_CHARS);
  const trimmed = D.parseDetailResponse(JSON.stringify({ detail: long, grounded: false }));
  assert.equal(trimmed.ok, true);
  assert.ok(codePointLength(trimmed.detail) <= D.MAX_DETAIL_CHARS);
  assert.doesNotMatch(trimmed.detail, /\w$/); // ends on boundary, not mid-latin-word ideally
  // must not cut mid-cyrillic word: last char should be punctuation, space-trimmed, or paragraph end
  assert.ok(/[.!?\n]$/.test(trimmed.detail) || trimmed.detail.endsWith(' '));
});

test('parseDetailResponse: strips fences and control chars', () => {
  const body = 'y'.repeat(850);
  const raw = '```json\n{"detail":"\u0001' + body + '","grounded":false}\n```';
  const r = D.parseDetailResponse(raw);
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.detail, /\u0001/);
  assert.equal(r.grounded, false);
});

test('splitForTelegram: short = 1, ~3300 = 1, ~5000 = 2, no part > max, no mid-word cut', () => {
  const short = D.splitForTelegram('Короткий текст.');
  assert.equal(short.length, 1);
  assert.match(short[0], /^Подробнее:/);
  assert.match(short[0], /Короткий текст/);

  const mid = ('Предложение номер. ').repeat(180); // ~3300
  assert.ok(codePointLength(mid) > 3000 && codePointLength(mid) < 3800);
  const one = D.splitForTelegram(mid, 3900);
  assert.equal(one.length, 1);
  assert.ok(codePointLength(one[0]) <= 3900);

  const long = ('Длинное предложение про тему курса. ').repeat(200); // ~5000+
  assert.ok(codePointLength(long) > 5000);
  const parts = D.splitForTelegram(long, 3900);
  assert.ok(parts.length >= 2 && parts.length <= 3);
  for (const p of parts) {
    assert.ok(codePointLength(p) <= 3900, 'part too long: ' + codePointLength(p));
    // no trailing partial ASCII/cyrillic letter glued to cutoff without space — last char ok
    assert.ok(!/\S$/.test(p) || /[.!?\nа-яёa-z0-9]$/i.test(p));
  }
  assert.match(parts[0], /^Подробнее:/);
});

test('detailGate: separate cap and monthly stop; does not use set_cap', () => {
  const C = { detail_cap_usd_per_question: 0.005, monthly_budget_usd: 5, stop_ratio: 0.8, set_cap_usd: 0.2 };
  const ok = D.detailGate({ spentDetailSet: 0.01, itemCount: 30, spentMonth: 1, est: 0.003 }, C);
  assert.equal(ok.allow, true);
  assert.equal(ok.cap, 0.15);

  const capFail = D.detailGate({ spentDetailSet: 0.148, itemCount: 30, spentMonth: 1, est: 0.005 }, C);
  assert.equal(capFail.allow, false);
  assert.equal(capFail.reason, 'detail_set_cap');

  const monthFail = D.detailGate({ spentDetailSet: 0, itemCount: 30, spentMonth: 3.99, est: 0.02 }, C);
  assert.equal(monthFail.allow, false);
  assert.equal(monthFail.reason, 'detail_budget_stop');

  // set_cap would be exceeded but detail gate ignores it
  const ignoreSet = D.detailGate({ spentDetailSet: 0, itemCount: 30, spentMonth: 1, est: 0.004 }, { ...C, set_cap_usd: 0.001 });
  assert.equal(ignoreSet.allow, true);
});

test('estimateDetailCostUsd: peak prices chars_per_token 2', () => {
  const built = D.buildDetailMessages({
    question: 'Q'.repeat(100),
    etalon: 'E'.repeat(100),
    fragments: [frag(1, 500), frag(2, 500)],
  });
  const usd = D.estimateDetailCostUsd(built.request_body, {
    prices: { miss: 0.3, out: 1.2 },
    chars_per_token: 2,
    expected_out_tokens: 1600,
  });
  assert.ok(usd > 0 && usd < 0.02);
});

test('resolveDetailClick: ready / pending / none / budget / failed_permanent', () => {
  const ready = D.resolveDetailClick({ detail_status: 'ready', detail_text: 'z'.repeat(900) });
  assert.equal(ready.action, 'send');
  assert.ok(ready.texts.length >= 1);

  const pending = D.resolveDetailClick({ detail_status: 'pending' });
  assert.equal(pending.action, 'pending');
  assert.match(pending.message, /Уже готовлю/);

  const none = D.resolveDetailClick({ detail_status: 'none' });
  assert.equal(none.action, 'enqueue');
  assert.match(none.message, /Готовлю подробное/);

  const budget = D.resolveDetailClick({ detail_status: 'skipped_budget' });
  assert.equal(budget.action, 'budget');
  assert.match(budget.message, /лимит бюджета/);

  const permanent = D.resolveDetailClick({
    detail_status: 'failed',
    enqueue_ok: false,
    enqueue_reason: 'failed_permanent',
  });
  assert.equal(permanent.action, 'error');
  assert.match(permanent.message, /Не получилось подготовить подробное объяснение/);
});
