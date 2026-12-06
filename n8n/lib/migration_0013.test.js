'use strict';

/**
 * Static checks for db/migrations/0013_exam_detail.sql (step 3c, detailed exam explanations).
 * Reads the file only — no DB. Behaviour: tests/sql/step3_detail.sql.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'db', 'migrations', '0013_exam_detail.sql');

const NEW_COLUMNS = [
  'detail_text',
  'detail_status',
  'detail_prompt_version',
  'detail_cost_usd',
  'detail_generated_at',
  'detail_requested_at',
  'detail_attempts',
];
const REQUIRED_FUNCTIONS = [
  'enqueue_exam_detail',
  'requeue_exam_detail',
  'enqueue_exam_detail_item',
  'exam_detail_click_limit',
  'exam_detail_item_retry_limit',
  'exam_detail_click_quota',
  'exam_detail_pending_stale_interval',
  'fail_exam_detail_pending',
];
const STATUSES = ['none', 'pending', 'ready', 'failed', 'skipped_budget'];
const DROPPABLE_CONSTRAINTS = [
  'exam_items_detail_status_check',
  'exam_items_detail_text_len_check',
  'exam_items_detail_cost_check',
  'exam_items_detail_attempts_check',
  'exam_jobs_step_check',
  'outbox_kind_check',
];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
}
function stripDollarBodies(code) {
  return code.replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, ' ');
}
function lineCount(code, re) {
  return code.split('\n').filter((l) => re.test(l.trim())).length;
}
function functionBody(code, name) {
  const m = new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${name}\\s*\\([\\s\\S]*?\\bas\\s+(\\$\\w*\\$)([\\s\\S]*?)\\1`, 'i').exec(code);
  return m ? m[2] : '';
}

/** @returns {string[]} list of violations (empty = clean) */
function analyze(sql) {
  const v = [];
  const code = stripComments(sql);
  const top = stripDollarBodies(code);

  if (lineCount(code, /^begin;$/i) !== 1) v.push('expected exactly one BEGIN;');
  if (lineCount(code, /^commit;$/i) !== 1) v.push('expected exactly one COMMIT;');
  if (lineCount(code, /^rollback;?$/i) !== 0) v.push('ROLLBACK must not be in the file');
  const trimmed = code.trim().toLowerCase();
  if (!trimmed.startsWith('begin;')) v.push('BEGIN; must be the first statement');
  if (!trimmed.endsWith('commit;')) v.push('COMMIT; must be the last statement');

  if (/\bextensions\s*\./i.test(code)) v.push('extensions.* is forbidden (psy_n8n has no USAGE)');
  if (/create\s+extension/i.test(code)) v.push('CREATE EXTENSION is forbidden');
  if (/\bset\s+role\b|\balter\s+role\b|\bcreate\s+role\b/i.test(code)) v.push('role changes are forbidden');
  if (/[\w"]\s*\.\s*gen_random_uuid/i.test(code)) v.push('gen_random_uuid() must not be schema-qualified');

  if (/\bdrop\s+(table|schema|column|function|index|view|type)\b/i.test(code)) v.push('destructive DROP is forbidden');
  if (/\btruncate\b/i.test(code)) v.push('TRUNCATE is forbidden');
  if (/\bdelete\s+from\b/i.test(code)) v.push('DELETE FROM is forbidden');
  if (/\brename\b/i.test(code)) v.push('RENAME is forbidden');
  if (/\balter\s+column\s+[\w"]+\s+(set\s+data\s+)?type\b/i.test(code)) v.push('changing a column type is forbidden');
  for (const m of code.matchAll(/drop\s+constraint\s+(if\s+exists\s+)?([\w."]+)/gi)) {
    if (!m[1]) v.push(`DROP CONSTRAINT without IF EXISTS: ${m[2]}`);
    if (!DROPPABLE_CONSTRAINTS.includes(m[2])) v.push(`unexpected DROP CONSTRAINT: ${m[2]}`);
  }
  for (const m of code.matchAll(/add\s+constraint\s+([\w."]+)/gi)) {
    if (!new RegExp(`drop\\s+constraint\\s+if\\s+exists\\s+${m[1]}\\b`, 'i').test(code)) {
      v.push(`ADD CONSTRAINT needs a preceding DROP CONSTRAINT IF EXISTS: ${m[1]}`);
    }
  }

  for (const m of code.matchAll(/create\s+table\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE TABLE without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+(?:unique\s+)?index\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE INDEX without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/add\s+column\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`ADD COLUMN without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+function\s+([\w."]+)/gi)) v.push(`CREATE FUNCTION without OR REPLACE: ${m[1]}`);

  if (/\b(insert\s+into|update\s+[\w."]+\s+set|delete\s+from)\b/i.test(top)) v.push('top-level DML is forbidden');

  for (const c of NEW_COLUMNS) {
    if (!new RegExp(`add\\s+column\\s+if\\s+not\\s+exists\\s+${c}\\b`, 'i').test(code)) v.push(`missing column exam_items.${c}`);
  }
  if (!/create\s+table\s+if\s+not\s+exists\s+psy\.exam_detail_usage\b/i.test(code)) v.push('missing table psy.exam_detail_usage');
  for (const f of REQUIRED_FUNCTIONS) {
    if (!new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${f}\\s*\\(`, 'i').test(code)) v.push(`missing function psy.${f}`);
    if (!new RegExp(`grant\\s+execute\\s+on\\s+function\\s+psy\\.${f}\\b`, 'i').test(code)) v.push(`missing GRANT EXECUTE for psy.${f}`);
  }
  if (!/grant\s+select\s*,\s*insert\s*,\s*update\s*,\s*delete\s+on\s+table\s+psy\.exam_detail_usage\s+to\s+psy_n8n/i.test(code)) {
    v.push('missing grant on exam_detail_usage for psy_n8n');
  }

  for (const s of STATUSES) if (!code.includes(`'${s}'`)) v.push(`detail status '${s}' missing`);
  if (!/check\s*\(\s*detail_status\s+in\s*\(/i.test(code)) v.push('detail_status needs a CHECK');
  if (!/char_length\s*\(\s*detail_text\s*\)\s*<=\s*4000/i.test(code)) v.push('detail_text length CHECK (<= 4000)');
  if (!/exam_jobs_step_check[\s\S]*?'detail'/i.test(code)) v.push("exam_jobs step check must allow 'detail'");
  if (!/exam_jobs_step_check[\s\S]*?'parse'[\s\S]*?'embed'[\s\S]*?'generate'[\s\S]*?'review'[\s\S]*?'detail'/i.test(code)) {
    v.push('exam_jobs step check must keep parse, embed, generate, review and add detail');
  }
  if (!/'exam_detail'/i.test(code)) v.push("outbox must allow kind 'exam_detail'");

  const enq = functionBody(code, 'enqueue_exam_detail');
  if (!/status\s*=\s*'ready'/i.test(enq)) v.push('enqueue_exam_detail requires ready set');
  if (!/on\s+conflict/i.test(enq)) v.push('enqueue_exam_detail must be idempotent');
  if (!/do\s+nothing/i.test(enq)) v.push('enqueue_exam_detail must DO NOTHING on conflict (no revive)');
  if (/do\s+update/i.test(enq)) v.push('enqueue_exam_detail must NOT revive via DO UPDATE (use requeue_exam_detail)');
  if (!/detail_status\s*=\s*'none'/i.test(enq)) v.push('enqueue_exam_detail auto path only queues items with detail_status=none');
  if (/detail_status\s+in\s*\(\s*'none'\s*,\s*'failed'\s*\)/i.test(enq)) {
    v.push('enqueue_exam_detail must not auto-retry failed items');
  }

  const req = functionBody(code, 'requeue_exam_detail');
  if (!/status\s*=\s*'ready'/i.test(req)) v.push('requeue_exam_detail requires ready set');
  if (!/do\s+update/i.test(req) || !/status\s+in\s*\(\s*'done'\s*,\s*'failed'\s*\)/i.test(req)) {
    v.push('requeue_exam_detail must revive done/failed jobs on conflict');
  }
  if (!/attempts\s*=\s*0/i.test(req)) v.push('requeue_exam_detail revive must reset attempts');
  if (!/detail_status\s+in\s*\(\s*'none'\s*,\s*'failed'\s*\)/i.test(req)) {
    v.push('requeue_exam_detail must cover none|failed items');
  }

  const item = functionBody(code, 'enqueue_exam_detail_item');
  if (!/not_owner/.test(item) || !/limit/.test(item)) v.push('enqueue_exam_detail_item: owner check and monthly limit required');
  if (!/already_pending/.test(item)) v.push('enqueue_exam_detail_item must be idempotent on pending');
  if (!/do\s+update/i.test(item) || !/status\s+in\s*\(\s*'done'\s*,\s*'failed'\s*\)/i.test(item)) {
    v.push('enqueue_exam_detail_item must revive done/failed jobs on conflict');
  }
  if (!/exam_detail_pending_stale_interval\s*\(/i.test(item)) {
    v.push('enqueue_exam_detail_item must treat stale pending via exam_detail_pending_stale_interval');
  }
  if (!/failed_permanent/.test(item)) v.push('enqueue_exam_detail_item must return failed_permanent after retry limit');
  if (!/exam_detail_item_retry_limit\s*\(/i.test(item)) {
    v.push('enqueue_exam_detail_item must consult exam_detail_item_retry_limit');
  }
  if (!/detail_attempts/.test(item)) v.push('enqueue_exam_detail_item must track detail_attempts');
  if (!/enqueue_failed/.test(item)) v.push('enqueue_exam_detail_item must rollback with enqueue_failed');
  if (!/europe\/moscow/i.test(functionBody(code, 'exam_detail_click_quota'))
      && !/europe\/moscow/i.test(item)) {
    v.push('detail click quota counts a Moscow calendar month');
  }
  if (!/100/.test(functionBody(code, 'exam_detail_click_limit'))) v.push('click limit must be 100 per month');
  if (!/2/.test(functionBody(code, 'exam_detail_item_retry_limit'))) v.push('item retry limit must be 2');
  const stale = functionBody(code, 'exam_detail_pending_stale_interval');
  if (!/30\s+minutes/i.test(stale)) v.push('stale pending threshold must be 30 minutes');
  const failPend = functionBody(code, 'fail_exam_detail_pending');
  if (!/detail_status\s*=\s*'failed'/i.test(failPend)) v.push('fail_exam_detail_pending must set detail_status=failed');
  if (!/detail_status\s*=\s*'pending'/i.test(failPend)) v.push('fail_exam_detail_pending must only touch pending items');
  if (!/item_id/i.test(failPend)) v.push('fail_exam_detail_pending must scope by payload.item_id or whole set');

  if (/https?:\/\//i.test(sql)) v.push('links are forbidden');
  return v;
}

const exists = fs.existsSync(FILE);
const maybe = (name, fn) => test(name, { skip: !exists && process.env.CI !== 'true' ? 'migration 0013 not present' : false }, fn);

maybe('0013 file exists (required in CI)', () => {
  assert.ok(exists, 'db/migrations/0013_exam_detail.sql must exist');
});

maybe('0013 passes every static check', () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  assert.deepEqual(analyze(sql), []);
});

maybe('0013 is marked as a draft with the deploy order', () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  assert.match(sql, /ЧЕРНОВИК/);
  assert.match(sql, /Порядок выкладки/);
  assert.match(sql, /detail_pregen_enabled/);
});

test('the checker flags destructive and non-idempotent SQL', () => {
  const bad = `BEGIN;
ALTER TABLE psy.exam_items ADD COLUMN detail_status text;
DROP TABLE psy.exam_items;
CREATE TABLE psy.x (id int);
UPDATE psy.exam_items SET detail_text = 'x';
COMMIT;`;
  const out = analyze(bad).join('\n');
  assert.match(out, /destructive DROP/);
  assert.match(out, /ADD COLUMN without IF NOT EXISTS/);
  assert.match(out, /CREATE TABLE without IF NOT EXISTS/);
  assert.match(out, /top-level DML/);
  assert.match(out, /missing function psy\.enqueue_exam_detail/);
});
