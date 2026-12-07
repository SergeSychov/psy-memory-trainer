'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const u = require('./ui_compact');
const script = path.join(__dirname, '..', 'scripts', 'patch_psy_08_compact.py');

function pyShapes() {
  const code = `import importlib.util,json
s=importlib.util.spec_from_file_location('p',${JSON.stringify(script)});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
print(json.dumps(m.toggle_shapes()))`;
  return JSON.parse(execFileSync('python3', ['-c', code], { encoding: 'utf8' }));
}

test('every collapsed/expanded keyboard shape the lib can make has an edit node', () => {
  const shapes = new Set(pyShapes());
  const variants = ['2,2,1', '2,2,1,1,1', '2,2,1,1', '1,1,1', '1,1', '1']; // renderer shapes that end with the «Ещё» row
  for (const v of variants) {
    const lens = v.split(',').map(Number);
    const rows = lens.map((n, ri) => Array.from({ length: n }, (_x, bi) => ({ text: `b${ri}${bi}`, callback_data: `exam:next:${ri}${bi}` })));
    rows[rows.length - 1] = [{ text: u.MORE_LABEL, callback_data: 'ui:more:7:1' }];
    const open = u.toggledRows({ inline_keyboard: rows }, u.parseToggle('ui:more:7:1'));
    assert.ok(shapes.has(v), `collapsed ${v}`);
    for (const mask of [1, 2, 4, 3, 5, 6, 7]) {
      const r = u.toggledRows({ inline_keyboard: rows }, u.parseToggle(`ui:more:${mask}:1`));
      assert.ok(shapes.has(r.map((x) => x.length).join(',')), `expanded ${v} mask ${mask}`);
    }
    assert.ok(open.at(-1)[0].text === u.LESS_LABEL);
  }
});

test('patch script is gated, idempotent-guarded and holds no real ids or domains', () => {
  const src = fs.readFileSync(script, 'utf8');
  assert.match(src, /refuse: already patched/);
  assert.match(src, /ui_compact/);
  assert.doesNotMatch(src, /https?:\/\/|\bsk-|\d{8,}|xxaZ/);
});
