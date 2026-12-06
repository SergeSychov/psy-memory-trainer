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

test('psy_08 local export: reply panel on plain outs, welcome and idle help (no duplicate inline menu)', () => {
  const wf = loadWf();
  const idleLabels = ['Квиз', 'Экзамен', 'Добавить лекцию', 'Справка'];

  function keyboardTexts(n) {
    const texts = [];
    for (const row of n.parameters.replyKeyboard.rows || []) {
      for (const b of (row.row && row.row.buttons) || []) texts.push(b.text);
    }
    return texts;
  }

  for (const name of [
    'Out — stop_idle',
    'Out — stop',
    'Out — welcome',
    'Out — Ensure Welcome',
    'Out — Exam Plain Main',
    'Out — Train Plain Main',
    'Out — Intake Plain Main',
    'Out — Summary',
    'Out — help',
  ]) {
    const n = nodeByName(wf, name);
    assert.equal(n.parameters.replyMarkup, 'replyKeyboard', name);
    assert.equal(n.parameters.replyKeyboardOptions.resize_keyboard, true, name);
    assert.equal(n.parameters.replyKeyboardOptions.is_persistent, true, name);
    assert.equal(n.parameters.replyKeyboardOptions.one_time_keyboard, undefined, name);
    assert.deepEqual(keyboardTexts(n), idleLabels, name);
    assert.ok(!keyboardTexts(n).includes('Стоп'), name);
  }

  const modeLabels = ['Стоп', 'Справка'];
  for (const name of [
    'Out — busy',
    'Out — Train Plain Mode',
    'Out — Exam Plain Mode',
    'Out — Intake Plain Mode',
    'Out — help Mode',
  ]) {
    const n = nodeByName(wf, name);
    assert.equal(n.parameters.replyMarkup, 'replyKeyboard', name);
    assert.deepEqual(keyboardTexts(n), modeLabels, name);
    assert.equal(n.parameters.replyKeyboardOptions.is_persistent, true, name);
  }

  // Fallback plains must not flip the current panel.
  for (const name of ['Out — Intake Plain', 'Out — Exam Plain', 'Out — Train Plain']) {
    const n = nodeByName(wf, name);
    assert.equal(n.parameters.replyMarkup, 'none', name);
  }

  // The 4-button main menu lives only on the persistent reply keyboard.
  // An inline copy under help / «Не понял» would duplicate the bottom bar.
  for (const n of wf.nodes || []) {
    const ik = n.parameters && n.parameters.inlineKeyboard;
    if (!ik) continue;
    const cbs = [];
    for (const row of ik.rows || []) {
      for (const b of (row.row && row.row.buttons) || []) {
        const cb = b.additionalFields && b.additionalFields.callback_data;
        if (cb) cbs.push(cb);
      }
    }
    assert.ok(!cbs.includes('menu:quiz'), n.name);
    assert.ok(!cbs.includes('menu:new'), n.name);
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

test('psy_08: train/exam/intake outs are sent one by one through a Loop (no parallel Telegram race)', () => {
  const wf = loadWf();
  const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);
  const expectLoop = (producer, loop, sw, sampleOut) => {
    const l = nodeByName(wf, loop);
    assert.equal(l.type, 'n8n-nodes-base.splitInBatches');
    assert.equal(l.parameters.batchSize, 1);
    assert.ok(to(producer, 0).includes(loop) || to(producer, 1).includes(loop), `${producer} -> ${loop}`);
    assert.deepEqual(to(loop, 1), [sw]);
    assert.deepEqual(to(sampleOut, 0), [loop]);
  };
  expectLoop('Run — Train Render', 'Run — Loop Train Outs', 'IF — Train Kb', 'Out — Train Plain Mode');
  expectLoop('IF — Exam Train Handoff', 'Run — Loop Exam Outs', 'IF — Exam Kb', 'Out — Exam Plain Mode');
  // Exam: handoff false → loop (producer is the IF, output 1)
  assert.deepEqual(to('IF — Exam Train Handoff', 1), ['Run — Loop Exam Outs']);
  assert.deepEqual(to('IF — Exam Train Handoff', 0), ['Load — Exam Train Context']);
  expectLoop('Run — Intake Render', 'Run — Loop Intake Outs', 'IF — Intake Kb', 'Out — Intake Plain Mode');
});

test('psy_08 Train Render: start messages merge, mode panel on the header, question last', () => {
  const step = {
    chat_id: '1',
    finished: false,
    outgoing: [
      { to: { channel: 'telegram', external_chat_id: '1' }, text: 'Открываю тренировку по набору «Курс».' },
      { to: { channel: 'telegram', external_chat_id: '1' }, text: 'Тренировка: «Курс». Вопросов: 34. Остановить — «Стоп» внизу.' },
      {
        to: { channel: 'telegram', external_chat_id: '1' },
        text: 'Вопрос 1 из 34',
        buttons: [[{ id: 'exam:stop', label: 'Стоп' }]],
      },
    ],
  };
  const rows = runTrainRender({ training_id: 't', status: 'active' }, { 'Run — Exam Train Step': step });
  assert.equal(rows.length, 2);
  assert.match(rows[0].out_text, /Открываю тренировку/);
  assert.match(rows[0].out_text, /Тренировка:/);
  assert.equal(rows[0].keyboard_variant, 'plain_mode');
  assert.match(rows[1].out_text, /Вопрос 1 из 34/);
  assert.ok(rows[1].keyboard_variant !== 'plain_mode');
});

test('psy_08 Train Render: rating ack is before the next question', () => {
  const step = {
    chat_id: '1',
    finished: false,
    outgoing: [
      { to: { channel: 'telegram', external_chat_id: '1' }, text: 'Записано: 2 — с трудом.' },
      {
        to: { channel: 'telegram', external_chat_id: '1' },
        text: 'Вопрос 2 из 34',
        buttons: [[{ id: 'exam:stop', label: 'Стоп' }]],
      },
    ],
  };
  const rows = runTrainRender(step, { 'Run — Exam Train Step': step });
  assert.equal(rows[0].out_text, 'Записано: 2 — с трудом.');
  assert.equal(rows[0].keyboard_variant, 'plain_mode');
  assert.match(rows[1].out_text, /Вопрос 2 из 34/);
});

test('psy_08: /help in a mode keeps the mode panel; idle help stays inline', () => {
  const wf = loadWf();
  const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);
  assert.deepEqual(to('IF — Help Mode', 0), ['Out — help Mode']);
  assert.deepEqual(to('IF — Help Mode', 1), ['Out — help']);
  const route = nodeByName(wf, 'Run — Route').parameters.jsCode;
  assert.match(route, /reply_panel: 'mode'/);
  assert.match(route, /Идёт тренировка/);
  assert.doesNotMatch(route, /отмените \(\/cancel\)/);
});

test('psy_08 Train Out templates match keyboards without inline «Стоп»', () => {
  const wf = loadWf();
  const shapeOf = (name) => {
    const n = nodeByName(wf, name);
    const rows = (n.parameters.inlineKeyboard && n.parameters.inlineKeyboard.rows) || [];
    return rows.map((r) => ((r.row && r.row.buttons) || []).length);
  };
  assert.deepEqual(shapeOf('Out — Train (ad)'), [2, 2, 1]);
  assert.deepEqual(shapeOf('Out — Train (rate)'), [2, 2]);
  assert.deepEqual(shapeOf('Out — Train (cancel)'), [1]);
  assert.deepEqual(shapeOf('Out — Train (pair)'), [2]);
  assert.deepEqual(shapeOf('Out — Train (rate_check)'), [2, 2, 1, 1, 1]);
  assert.deepEqual(shapeOf('Out — Train (rate_more)'), [2, 2, 1, 1]);
  assert.deepEqual(shapeOf('Out — Train (stack3)'), [1, 1, 1]);
  assert.deepEqual(shapeOf('Out — Train (stack2)'), [1, 1]);
});

test('psy_08: /start and main-menu commands preempt an open session (Справка does not)', () => {
  const wf = loadWf();
  const route = nodeByName(wf, 'Run — Route').parameters.jsCode;
  assert.match(route, /function preemptFlags/);
  assert.match(route, /welcomeText\([^)]*\),\s*preemptFlags\(\)/);
  assert.doesNotMatch(route, /Сейчас идёт тренировка\. Завершите её/);
  assert.doesNotMatch(route, /У вас уже есть активная сессия\. Завершите её или нажмите «Стоп»\./);
  // Help during a mode still leaves the session alone.
  assert.match(route, /Идёт тренировка: ответьте на вопрос/);
  assert.match(route, /reply_panel: 'mode'/);

  const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);
  assert.ok(to('Run — Switch Action', 0).includes('IF — Preempt Session'));
  // help must not go through preempt
  assert.ok(!to('Run — Switch Action', 1).includes('IF — Preempt Session'));
  assert.deepEqual(to('IF — Preempt Session', 0), ['DB — Preempt Exam Session']);
  assert.deepEqual(to('IF — Preempt Session', 1), ['IF — Resume Action']);
  assert.ok(to('IF — Resume Action', 0).includes('Out — welcome'));
  assert.ok(to('IF — Resume Action', 1).includes('Load — Courses'));
  assert.ok(to('IF — Resume Action', 2).includes('IF — Intake Needs Download'));
  assert.ok(to('IF — Resume Action', 3).includes('Run — Exam Direct'));
  assert.match(route, /cancel_exam_intake: examOpen \|\| examTrainScratch/);
  assert.match(route, /cancel_lecture_intake: intakeOpen/);
});

test('psy_08: «Стоп» cancels quiz, exam train, intakes and leftover training scratch', () => {
  const wf = loadWf();
  const route = nodeByName(wf, 'Run — Route').parameters.jsCode;
  assert.match(route, /const anyOpen = hasOpen \|\| examTrainingOpen \|\| examOpen \|\| intakeOpen \|\| examTrainScratch/);
  assert.match(route, /cancel_exam_intake: examOpen \|\| examTrainScratch/);
  assert.match(route, /cancel_lecture_intake: intakeOpen/);
  assert.match(route, /кнопки «Квиз», «Экзамен» или «Добавить лекцию»/);
  assert.doesNotMatch(route, /Начните новую: кнопка «Квиз»\./);
  assert.doesNotMatch(route, /отмените \(\/cancel\)/);
  assert.doesNotMatch(route, /отправьте \/(exam|cancel|stop|quiz|new)/);

  const to = (src, i) => ((((wf.connections[src] || {}).main || [])[i]) || []).map((c) => c.node);
  assert.deepEqual(to('DB — Stop Session', 0), ['DB — Stop Intakes']);
  assert.deepEqual(to('DB — Stop Intakes', 0), ['Out — stop']);
  const sql = nodeByName(wf, 'DB — Stop Intakes').parameters.query;
  assert.match(sql, /DELETE FROM psy\.exam_intake_sessions/);
  assert.match(sql, /DELETE FROM psy\.intake_sessions/);
});
