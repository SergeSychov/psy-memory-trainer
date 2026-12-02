'use strict';

/**
 * Static checks for db/migrations/0011_exam_review.sql (step 3b, expert review of exam questions).
 * Reads the file only — no DB. Behaviour is covered by tests/sql/step3_review.sql (needs a database).
 * The checker itself is exercised on synthetic SQL, which always runs.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'db', 'migrations', '0011_exam_review.sql');

const NEW_COLUMNS = ['review_status', 'review_prompt_version', 'reviewed_at', 'manual_lock', 'gen_flags', 'source_fragments', 'flag_count', 'flagged_at'];
const REQUIRED_FUNCTIONS = ['enqueue_exam_review', 'apply_exam_review', 'exam_flag_quota', 'flag_exam_item', 'finalize_exam_set'];
const STATUSES = ['pending', 'ok', 'fixed', 'own_words', 'needs_review', 'legacy'];
const DROPPABLE_CONSTRAINTS = [
  'exam_items_review_status_check',
  'exam_items_gen_flags_check',
  'exam_items_source_fragments_check',
  'exam_items_flag_count_check',
  'exam_jobs_step_check',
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

  // additive only: no data loss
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

  // idempotent DDL
  for (const m of code.matchAll(/create\s+table\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE TABLE without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+(?:unique\s+)?index\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE INDEX without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/add\s+column\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`ADD COLUMN without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+function\s+([\w."]+)/gi)) v.push(`CREATE FUNCTION without OR REPLACE: ${m[1]}`);

  // no seed data and no backfill outside function bodies (legacy comes from the column DEFAULT)
  if (/\b(insert\s+into|update\s+[\w."]+\s+set|delete\s+from)\b/i.test(top)) v.push('top-level DML is forbidden');

  // required objects
  for (const c of NEW_COLUMNS) {
    if (!new RegExp(`add\\s+column\\s+if\\s+not\\s+exists\\s+${c}\\b`, 'i').test(code)) v.push(`missing column exam_items.${c}`);
  }
  if (!/create\s+table\s+if\s+not\s+exists\s+psy\.exam_item_reviews\b/i.test(code)) v.push('missing table psy.exam_item_reviews');
  for (const f of REQUIRED_FUNCTIONS) {
    if (!new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${f}\\s*\\(`, 'i').test(code)) v.push(`missing function psy.${f}`);
    if (!new RegExp(`grant\\s+execute\\s+on\\s+function\\s+psy\\.${f}\\b`, 'i').test(code)) v.push(`missing GRANT EXECUTE for psy.${f}`);
  }
  if (!/grant\s+select\s*,\s*insert\s*,\s*update\s*,\s*delete\s+on\s+table\s+psy\.exam_item_reviews\s+to\s+psy_n8n/i.test(code)) {
    v.push('missing grant on exam_item_reviews for psy_n8n');
  }

  // legacy backfill for existing rows, pending default for new rows (order matters)
  const reviewCol = /add\s+column\s+if\s+not\s+exists\s+review_status\s+text\s+not\s+null\s+default\s+'legacy'/i.exec(code);
  const setDefault = /alter\s+column\s+review_status\s+set\s+default\s+'pending'/i.exec(code);
  if (!reviewCol) v.push("review_status must be added with DEFAULT 'legacy' (backfills existing rows)");
  if (!setDefault) v.push("review_status default must be switched to 'pending' for new rows");
  if (reviewCol && setDefault && setDefault.index < reviewCol.index) v.push("DEFAULT 'pending' must be set after the column is added");
  for (const s of STATUSES) if (!code.includes(`'${s}'`)) v.push(`review status '${s}' missing`);
  if (!/check\s*\(\s*review_status\s+in\s*\(/i.test(code)) v.push('review_status needs a CHECK');
  if (!/jsonb_typeof\s*\(\s*gen_flags\s*\)\s*=\s*'array'/i.test(code)) v.push('gen_flags must be a JSON array');
  if (!/exam_jobs_step_check[\s\S]*?'parse'[\s\S]*?'embed'[\s\S]*?'generate'[\s\S]*?'review'[\s\S]*?'finalize'/i.test(code)) {
    v.push("exam_jobs step check must allow parse, embed, generate, review, finalize");
  }
  if (!/source\s+in\s*\(\s*'auto'\s*,\s*'user'\s*,\s*'report_only'\s*\)/i.test(code)) v.push('exam_item_reviews.source check');

  // behaviour guards inside functions
  const apply = functionBody(code, 'apply_exam_review');
  if (!/manual_lock/i.test(apply)) v.push('apply_exam_review must respect manual_lock');
  if (!/report_only/i.test(apply)) v.push('apply_exam_review must support report_only (journal only)');
  if (!/for\s+update/i.test(apply)) v.push('apply_exam_review must lock the item row');
  const flag = functionBody(code, 'flag_exam_item');
  if (!/not_owner/.test(flag) || !/limit/.test(flag) || !/exam_flag_quota/.test(flag)) v.push('flag_exam_item: owner check and monthly limit required');
  if (!/step[\s\S]*?'review'|'review'/i.test(flag)) v.push('flag_exam_item must enqueue a review job');
  if (!/20\s*-/.test(functionBody(code, 'exam_flag_quota'))) v.push('flag limit must be 20 per month');
  if (!/europe\/moscow/i.test(functionBody(code, 'exam_flag_quota'))) v.push('flag quota counts a Moscow calendar month');
  const fin = functionBody(code, 'finalize_exam_set');
  if (!/'legacy'/.test(fin)) v.push("finalize_exam_set: sets without a review job must fall back to 'legacy'");
  if (!/step\s*=\s*'review'/i.test(fin)) v.push('finalize_exam_set must wait for the review job');
  if (!/exam_done/.test(fin) || (fin.match(/insert\s+into\s+psy\.quota_ledger/gi) || []).length !== 1) v.push('finalize_exam_set: exactly one quota INSERT (exam_done)');
  if (!/on\s+conflict[\s\S]*?do\s+nothing/i.test(fin)) v.push('finalize_exam_set quota INSERT must be idempotent');
  if (!/hidden_items/.test(fin)) v.push('finalize_exam_set outbox must report hidden_items');

  // no lecture content in the public repo: keep the file prose-only (no urls, no tokens)
  if (/https?:\/\//i.test(sql)) v.push('links are forbidden');
  return v;
}

const exists = fs.existsSync(FILE);
const maybe = (name, fn) => test(name, { skip: !exists && process.env.CI !== 'true' ? 'migration 0011 not present' : false }, fn);

maybe('0011 file exists (required in CI)', () => {
  assert.ok(exists, 'db/migrations/0011_exam_review.sql must exist');
});

maybe('0011 passes every static check', () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  assert.deepEqual(analyze(sql), []);
});

maybe('0011 is marked as a draft with the deploy order', () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  assert.match(sql, /ЧЕРНОВИК/);
  assert.match(sql, /Порядок выкладки/);
});

test('the checker flags destructive and non-idempotent SQL', () => {
  const bad = `BEGIN;
ALTER TABLE psy.exam_items ADD COLUMN review_status text;
DROP TABLE psy.exam_items;
CREATE TABLE psy.x (id int);
UPDATE psy.exam_items SET etalon = 'x';
COMMIT;`;
  const out = analyze(bad).join('\n');
  assert.match(out, /destructive DROP/);
  assert.match(out, /ADD COLUMN without IF NOT EXISTS/);
  assert.match(out, /CREATE TABLE without IF NOT EXISTS/);
  assert.match(out, /top-level DML/);
  assert.match(out, /missing function psy\.apply_exam_review/);
});

test('the checker flags a missing legacy backfill order', () => {
  const sql = `BEGIN;
ALTER TABLE psy.exam_items ALTER COLUMN review_status SET DEFAULT 'pending';
ALTER TABLE psy.exam_items ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'legacy';
COMMIT;`;
  assert.match(analyze(sql).join('\n'), /must be set after the column is added/);
});
