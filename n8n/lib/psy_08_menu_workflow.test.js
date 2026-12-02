'use strict';

/**
 * Synthetic checks on the local psy_08 JSON export (built by build_psy_08_telegram_quiz.py --local).
 * No n8n API, no secrets.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WF = path.join(__dirname, '..', 'workflows', 'psy_08_telegram_quiz.json');
const PSY_11_ID = fs
  .readFileSync(path.join(__dirname, '..', 'workflows', 'psy_11_exam_core.id'), 'utf8')
  .trim();

function loadWf() {
  const raw = fs.readFileSync(WF, 'utf8');
  assert.doesNotMatch(raw, /webhookId/);
  const wf = JSON.parse(raw);
  assert.equal(wf.active, false);
  return wf;
}

function nodeByName(wf, name) {
  const n = (wf.nodes || []).find((x) => x.name === name);
  assert.ok(n, `missing node: ${name}`);
  return n;
}

test('psy_08 local export: reply panel on plain outs and welcome, menu inline on help', () => {
  const wf = loadWf();
  const labels = ['Квиз', 'Экзамен', 'Добавить лекцию', 'Стоп', 'Справка'];

  for (const name of [
    'Out — busy',
    'Out — stop_idle',
    'Out — stop',
    'Out — welcome',
    'Out — Ensure Welcome',
    'Out — Intake Plain',
    'Out — Exam Plain',
    'Out — Train Plain',
    'Out — Summary',
  ]) {
    const n = nodeByName(wf, name);
    assert.equal(n.parameters.replyMarkup, 'replyKeyboard', name);
    assert.equal(n.parameters.replyKeyboardOptions.resize_keyboard, true, name);
    assert.equal(n.parameters.replyKeyboardOptions.is_persistent, true, name);
    assert.equal(n.parameters.replyKeyboardOptions.one_time_keyboard, undefined, name);
    const texts = [];
    for (const row of n.parameters.replyKeyboard.rows || []) {
      for (const b of (row.row && row.row.buttons) || []) texts.push(b.text);
    }
    assert.deepEqual(texts, labels, name);
  }

  for (const name of ['Out — help']) {
    const n = nodeByName(wf, name);
    assert.equal(n.parameters.replyMarkup, 'inlineKeyboard', name);
    const cbs = [];
    for (const row of n.parameters.inlineKeyboard.rows || []) {
      for (const b of (row.row && row.row.buttons) || []) {
        cbs.push(b.additionalFields.callback_data);
        assert.ok(Buffer.byteLength(b.additionalFields.callback_data, 'utf8') <= 64);
      }
    }
    assert.deepEqual(cbs, ['menu:quiz', 'menu:exam', 'menu:new', 'menu:stop', 'menu:help'], name);
  }

  // Inline quiz outs must not also carry replyKeyboard.
  const firstQ = nodeByName(wf, 'Out — First Question');
  assert.equal(firstQ.parameters.replyMarkup, 'inlineKeyboard');
  assert.equal(firstQ.parameters.replyKeyboard, undefined);

  const norm = nodeByName(wf, 'Run — Normalize').parameters.jsCode;
  assert.match(norm, /menu:\$\{|menu:\(quiz|MENU_LABEL_TO_CMD|menu_source/);
  assert.match(norm, /'квиз': '\/quiz'/);
  assert.match(norm, /menu:\(quiz\|exam\|new\|stop\|help\)/);

  // /start CODE path still present; invite not rewritten away.
  assert.match(norm, /start_payload/);
  assert.match(norm, /kind: 'invite'/);

  const route = nodeByName(wf, 'Run — Route').parameters.jsCode;
  assert.match(route, /Не понял\. Нажмите кнопку внизу или «Справка»\./);
  assert.doesNotMatch(route, /Не понял сообщение\. Команды:/);

  // psy_11 id pinned from .id file (not "local" once imported).
  const exec = nodeByName(wf, 'Exec — psy_11 Exam Core');
  const wfId = exec.parameters && exec.parameters.workflowId;
  const rawId = typeof wfId === 'string' ? wfId : wfId && wfId.value;
  assert.equal(String(rawId), PSY_11_ID);
  assert.notEqual(PSY_11_ID, 'local');
});

test('psy_08 local export: no filler panel message after /start or new-user welcome', () => {
  const wf = loadWf();
  const names = (wf.nodes || []).map((x) => x.name);
  assert.ok(!names.includes('Out — Welcome Panel'));
  assert.ok(!names.includes('Out — Ensure Welcome Panel'));
  assert.doesNotMatch(JSON.stringify(wf), /Кнопки внизу закрепил/);
  const conns = wf.connections || {};
  for (const src of ['Out — welcome', 'Out — Ensure Welcome']) {
    const c = conns[src];
    assert.ok(!c || !(c.main || []).some((o) => (o || []).length), `${src} must not chain a second send`);
  }
});

// Regression: after DB — Persist Exam Train the render node got the persist row (no `outgoing`) and
// rendered nothing, so the training start sent no message at all.
function runTrainRender(input, nodes) {
  const wf = loadWf();
  const code = nodeByName(wf, 'Run — Train Render').parameters.jsCode;
  const dollar = (name) => {
    if (!(name in nodes)) throw new Error(`no data for ${name}`);
    return { first: () => ({ json: nodes[name] }) };
  };
  const fn = new Function('$input', '$', 'items', code);
  return fn({ first: () => ({ json: input }) }, dollar, [{ json: input }]).map((x) => x.json);
}

test('psy_08 Run — Train Render: persist row as input still renders the train step outgoing', () => {
  const step = {
    chat_id: '1',
    finished: false,
    outgoing: [
      { to: { channel: 'telegram', external_chat_id: '1' }, text: 'Открываю тренировку.' },
      {
        to: { channel: 'telegram', external_chat_id: '1' },
        text: 'Вопрос 1 из 34',
        buttons: [[{ id: 'exam:stop', label: 'Стоп' }]],
        expect: 'text',
      },
    ],
  };
  const persist = { training_id: 't', status: 'active', scratch_id: 's', quiz_stopped: null };
  const rows = runTrainRender(persist, { 'Run — Exam Train Step': step });
  assert.equal(rows.length, 2);
  assert.match(rows[0].out_text, /Открываю тренировку/);
  assert.match(rows[1].out_text, /Вопрос 1 из 34/);
});

test('psy_08 Run — Train Render: state input is used as is; LLM path reads the check map', () => {
  const mk = (text) => ({
    chat_id: '1',
    outgoing: [{ to: { channel: 'telegram', external_chat_id: '1' }, text }],
  });
  const direct = runTrainRender(mk('прямо'), { 'Run — Exam Train Step': mk('шаг') });
  assert.match(direct[0].out_text, /прямо/);
  const viaMap = runTrainRender({ ok: true }, {
    'Run — Exam Train Step': mk('шаг'),
    'Run — Train Check Map': mk('проверка'),
  });
  assert.match(viaMap[0].out_text, /проверка/);
});
