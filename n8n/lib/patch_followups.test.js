'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = (n) => path.join(__dirname, '..', 'scripts', n);

function runPatch(script, wf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const src = path.join(dir, 'in.json');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(src, JSON.stringify(wf));
  execFileSync('python3', [S(script), src, out]);
  const res = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.throws(() => execFileSync('python3', [S(script), out, path.join(dir, 'again.json')], { stdio: 'pipe' }));
  return res;
}

test('psy_13 deterministic course: earliest test_course everywhere, refuses twice', () => {
  const u = "(SELECT c.user_id FROM psy.courses c WHERE c.title = 'test_course')";
  const i = "WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1)";
  const q = `SELECT ${u} a, ${u} b, (SELECT 1 ${i}) c, (SELECT 1 ${i}) d, (SELECT 1 ${i}) e`;
  const out = runPatch('patch_psy_13_deterministic_course.py', { nodes: [{ name: 'Load — DB Integrity', parameters: { query: q } }], connections: {} });
  const nq = out.nodes[0].parameters.query;
  assert.equal((nq.match(/ORDER BY c\.created_at, c\.id/g) || []).length, 5);
  assert.equal((nq.match(/LIMIT 1\)/g) || []).length, 5);
});

test('psy_08 voice order: Route passes the tapped message to psy_14', () => {
  const js = "x\nif (__vm) return reply('exam_voice', '', { voice_item_id: __vm[1] });\ny";
  const out = runPatch('patch_psy_08_voice_order.py', { nodes: [{ name: 'Run — Route', parameters: { jsCode: js } }], connections: {} });
  assert.match(out.nodes[0].parameters.jsCode, /cb_message: norm\.cb_message/);
});

test('psy_14 voice order: Kb node between Decide and Switch, strip + grades after the audio, text fixed', () => {
  const cred = { telegramApi: { id: 'x', name: 'x' } };
  const wf = { nodes: [
    { name: 'Run — Voice Decide', position: [0, 0], parameters: { jsCode: "'Не нашёл этот вопрос. Откройте его заново из экзамена.'" } },
    { name: 'Switch — Voice Route', parameters: {} },
    { name: 'Out — Voice Cached', parameters: {}, credentials: cred },
    { name: 'Out — Voice Audio', parameters: {}, credentials: cred },
  ], connections: { 'Run — Voice Decide': { main: [[{ node: 'Switch — Voice Route', type: 'main', index: 0 }]] } } };
  const out = runPatch('patch_psy_14_voice_order.py', wf);
  const N = Object.fromEntries(out.nodes.map((n) => [n.name, n]));
  assert.match(N['Run — Voice Decide'].parameters.jsCode, /Этот вопрос не найден/);
  assert.equal(out.connections['Run — Voice Decide'].main[0][0].node, 'Run — Voice Kb');
  assert.equal(out.connections['Run — Voice Kb'].main[0][0].node, 'Switch — Voice Route');
  for (const a of ['Out — Voice Cached', 'Out — Voice Audio']) assert.equal(out.connections[a].main[0][0].node, 'Run — Voice Strip Plan');
  assert.equal(out.connections['Edit — Voice Strip Kb'].main[0][0].node, 'Out — Voice Grades');
  assert.equal(N['Out — Voice Grades'].parameters.inlineKeyboard.rows.map((r) => r.row.buttons.length).join(), '2,2,1');
  assert.equal(N['Edit — Voice Strip Kb'].parameters.replyMarkup, 'none');
});

test('psy_13 etalon short patch: columns, codes, 12 checks', () => {
  const wf = { nodes: [
    { name: 'Load — DB Integrity', parameters: { query: 'SELECT 1\n  ) AS smoke_foreign_reason' } },
    { name: 'Run — Score', parameters: { jsCode: "push(String(db.smoke_foreign_reason || '') === 'not_owner', 'smoke_flag_owner_check');\n" } },
    { name: 'Fin — Report', parameters: { jsCode: 'const checks_total = 11;' } },
  ], connections: {} };
  const out = runPatch('patch_psy_13_etalon_short.py', wf);
  assert.match(out.nodes[0].parameters.query, /etalon_short_bad/);
  assert.match(out.nodes[1].parameters.jsCode, /etalon_short_col_missing/);
  assert.match(out.nodes[2].parameters.jsCode, /checks_total = 12/);
});
