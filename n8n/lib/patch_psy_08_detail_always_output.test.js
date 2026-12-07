'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const script = path.join(__dirname, '..', 'scripts', 'patch_psy_08_detail_always_output.py');

test('hotfix sets alwaysOutputData on the detail node only, and refuses a second run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfix-'));
  const src = path.join(dir, 'in.json');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(src, JSON.stringify({
    nodes: [{ name: 'DB — Exam Detail Item', parameters: {} }, { name: 'DB — Flag Exam Item', alwaysOutputData: true, parameters: {} }],
    connections: {},
  }));
  execFileSync('python3', [script, src, out]);
  const wf = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(wf.nodes[0].alwaysOutputData, true);
  assert.equal(wf.nodes[1].alwaysOutputData, true);
  assert.throws(() => execFileSync('python3', [script, out, path.join(dir, 'again.json')], { stdio: 'pipe' }));
});
