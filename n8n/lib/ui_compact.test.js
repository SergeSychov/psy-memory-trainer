'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const u = require('./ui_compact');

const rowsRate = [[{ label: '1', id: 'exam:rate:1:3' }, { label: '2', id: 'exam:rate:2:3' }],
  [{ label: '3', id: 'exam:rate:3:3' }, { label: '4', id: 'exam:rate:4:3' }],
  [{ label: 'Проверь', id: 'exam:check:3' }], [{ label: 'Подробнее', id: 'exam:more:3' }],
  [{ label: 'Ошибка', id: 'exam:flag:3' }]];

test('compact keeps primary, hides secondary behind one «Ещё» (shape preserved)', () => {
  const [m] = u.compactList([{ text: 'q', buttons: rowsRate }]);
  // step 3f: under grades «Проверь» (8) and «Подробнее» (16) hide too, only 4 grades + «⋯ Действия» stay
  assert.deepEqual(m.buttons.map((r) => r.length), [2, 2, 1]);
  assert.deepEqual(m.buttons[2], [{ label: '⋯ Действия', id: 'ui:more:25:3' }]);
  assert.ok(m.buttons.flat().every((b) => !/flag|check|exam:more/.test(b.id)));
});

test('answer options + mode switch: mode hides, A–D stay', () => {
  const ad = [[{ label: 'A', id: 'exam:ans:A:0' }, { label: 'B', id: 'exam:ans:B:0' }], [{ label: 'C', id: 'exam:ans:C:0' }, { label: 'D', id: 'exam:ans:D:0' }],
    [{ label: 'Ответить своими словами', id: 'exam:mode:own' }]];
  const [m] = u.compactList([{ text: 'q', buttons: ad }]);
  assert.equal(m.buttons.length, 3);
  assert.deepEqual(m.buttons[2], [{ label: '⋯ Действия', id: 'ui:more:4' }]);
});

test('no secondary or no buttons: untouched; voice button is primary', () => {
  const a = { text: 'x', buttons: [[{ label: 'Дальше', id: 'exam:next:1' }]] };
  const b = { text: 'y', buttons: [[{ label: '🎧 Послушать', id: 'exam:voice:0f0e0d0c-0b0a-4908-8706-050403020100' }]] };
  const c = { text: 'z', buttons: [] };
  assert.deepEqual(u.compactList([a, b, c]), [a, b, c]);
});

test('toggle ids stay under 64 bytes and parse back', () => {
  assert.equal(u.toggleId('more', 7, '1234'), 'ui:more:7:1234');
  assert.deepEqual(u.parseToggle('ui:less:5:12'), { op: 'less', mask: 5, idx: '12' });
  assert.deepEqual(u.parseToggle('ui:more:1'), { op: 'more', mask: 1, idx: '' });
  for (const bad of ['ui:more:0', 'ui:more:32', 'ui:x:1', 'exam:more:1', 'ui:more:1:99999', '']) assert.equal(u.parseToggle(bad), null, bad);
});

test('expand then collapse restores the compact keyboard from the message markup', () => {
  const [m] = u.compactList([{ text: 'q', buttons: rowsRate }]);
  const markup = { inline_keyboard: m.buttons.map((r) => r.map((b) => ({ text: b.label, callback_data: b.id }))) };
  const open = u.toggledRows(markup, u.parseToggle('ui:more:25:3'));
  assert.deepEqual(open.slice(-4).map((r) => r[0].callback_data), ['exam:check:3', 'exam:more:3', 'exam:flag:3', 'ui:less:25:3']);
  assert.equal(open.length, 6);
  const back = u.toggledRows({ inline_keyboard: open }, u.parseToggle('ui:less:25:3'));
  assert.deepEqual(back, markup.inline_keyboard);
  const both = u.toggledRows({ inline_keyboard: [[{ text: 'A', callback_data: 'exam:ans:A:0' }], [{ text: '⋯ Действия', callback_data: 'ui:more:5:0' }]] }, u.parseToggle('ui:more:5:0'));
  assert.deepEqual(both.map((r) => r[0].callback_data), ['exam:ans:A:0', 'exam:flag:0', 'exam:mode:own', 'ui:less:5:0']);
});

test('entities → HTML (utf-16 offsets, escaping)', () => {
  assert.equal(u.entitiesToHtml('a < b & c', []), 'a &lt; b &amp; c');
  assert.equal(u.entitiesToHtml('Привет мир', [{ type: 'bold', offset: 7, length: 3 }]), 'Привет <b>мир</b>');
  assert.equal(u.entitiesToHtml('😀 x', [{ type: 'italic', offset: 3, length: 1 }]), '😀 <i>x</i>');
  assert.equal(u.entitiesToHtml('t', [{ type: 'url', offset: 0, length: 1 }]), 't');
  assert.equal(u.entitiesToHtml('ab', [{ type: 'text_link', offset: 0, length: 2, url: 'https://e.x/?a=1&b="2"' }]), '<a href="https://e.x/?a=1&amp;b=&quot;2&quot;">ab</a>');
});

test('planToggle: ok and failure cases', () => {
  const markup = { inline_keyboard: [[{ text: 'A', callback_data: 'exam:ans:A:0' }], [{ text: '⋯ Действия', callback_data: 'ui:more:1:0' }]] };
  const p = u.planToggle({ chat_id: 5, callback_data: 'ui:more:1:0', callback_query_id: 'q', cb_message: { message_id: 9, text: 'Вопрос <1>', entities: [], markup } });
  assert.equal(p.ok, true);
  assert.equal(p.message_id, 9);
  assert.equal(p.text_html, 'Вопрос &lt;1&gt;');
  assert.equal(p.shape, '1,1,1');
  assert.equal(p.kb.length, 3);
  assert.equal(p.kb[1][0].callback_data, 'exam:flag:0');
  assert.equal(u.planToggle({ chat_id: 5, callback_data: 'ui:more:1:0' }).ok, false);
  assert.equal(u.planToggle({ chat_id: 5, callback_data: 'zzz', cb_message: { message_id: 1, text: 't' } }).ok, false);
});

test('menu rows use only existing menu:* callbacks', () => {
  assert.ok(u.MENU_ROWS.flat().every((b) => /^menu:(quiz|exam|new|stop|help)$/.test(b.callback_data)));
});

test('shape veto keeps the original message', () => {
  const m = { text: 'q', buttons: rowsRate };
  assert.deepEqual(u.compactList([m], () => false), [m]);
});

// ---- step 3f: grading keyboard hides «Проверь мой ответ» and «Подробнее» too ----
test('3f: under grades only the 4 grades + «⋯ Действия» stay; toggle round-trip keeps ids', () => {
  const U = require('./ui_compact');
  const msg = { text: 't', buttons: [
    [{ label: '1', id: 'exam:rate:1:3' }, { label: '2', id: 'exam:rate:2:3' }],
    [{ label: '3', id: 'exam:rate:3:3' }, { label: '4', id: 'exam:rate:4:3' }],
    [{ label: 'Проверь мой ответ', id: 'exam:check:3' }],
    [{ label: 'Подробнее', id: 'exam:more:3' }],
    [{ label: '⚠️ Ошибка в вопросе', id: 'exam:flag:3' }],
  ] };
  const [c] = U.compactList([msg]);
  assert.deepEqual(c.buttons.map((r) => r.length), [2, 2, 1]);
  assert.equal(c.buttons[2][0].id, 'ui:more:25:3');
  const markup = { inline_keyboard: c.buttons.map((r) => r.map((b) => ({ text: b.label, callback_data: b.id }))) };
  const exp = U.toggledRows(markup, U.parseToggle('ui:more:25:3'));
  assert.deepEqual(exp.map((r) => r.map((b) => b.callback_data)), [
    ['exam:rate:1:3', 'exam:rate:2:3'], ['exam:rate:3:3', 'exam:rate:4:3'],
    ['exam:check:3'], ['exam:more:3'], ['exam:flag:3'], ['ui:less:25:3']]);
  const back = U.toggledRows({ inline_keyboard: exp }, U.parseToggle('ui:less:25:3'));
  assert.deepEqual(back.map((r) => r.map((b) => b.callback_data)), [
    ['exam:rate:1:3', 'exam:rate:2:3'], ['exam:rate:3:3', 'exam:rate:4:3'], ['ui:more:25:3']]);
});

test('3f: «Подробнее» stays visible outside a grading keyboard', () => {
  const U = require('./ui_compact');
  const [c] = U.compactList([{ text: 't', buttons: [
    [{ label: 'Дальше ▶', id: 'exam:next:2' }], [{ label: 'Подробнее', id: 'exam:more:2' }],
    [{ label: '⚠️ Ошибка в вопросе', id: 'exam:flag:2' }]] }]);
  assert.deepEqual(c.buttons.map((r) => r.map((b) => b.id)), [['exam:next:2'], ['exam:more:2'], ['ui:more:1:2']]);
});
