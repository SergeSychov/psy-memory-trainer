'use strict';

/**
 * Static checks for db/migrations/0009_lecture_doc_error_codes.sql (step 2c, §4).
 * Reads the file only — no DB. If the file does not exist yet the file-level
 * tests are skipped locally and FAIL when CI=true (so CI cannot go green without it).
 * The checker itself is exercised on synthetic SQL, which always runs.
 * The behaviour of the function is covered by tests/sql/step2c_error_codes.sql (CI db job).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS = path.join(__dirname, '..', '..', 'db', 'migrations');
const FILE = path.join(MIGRATIONS, '0009_lecture_doc_error_codes.sql');
const FILE_0008 = path.join(MIGRATIONS, '0008_lecture_sources_quota.sql');

const NEW_CODES = ['too_long_text', 'pdf_scanned', 'unsupported_format', 'folder', 'google_doc'];
const OLD_CODES = ['budget', 'no_speech', 'too_long', 'too_large', 'not_public', 'download_failed', 'pipeline_failed'];
const COMMENT_CODES = [...NEW_CODES, 'unsupported_link', 'too_large', 'too_long', 'not_public', 'download_failed', 'no_speech', 'budget', 'timeout', 'pipeline_failed', 'internal'];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
}

function lineCount(code, re) {
  return code.split('\n').filter((l) => re.test(l.trim())).length;
}

/** @returns {string[]} list of human-readable violations (empty = clean) */
function analyze(sql) {
  const v = [];
  const code = stripComments(sql);

  // --- transaction shape
  if (lineCount(code, /^begin;$/i) !== 1) v.push('expected exactly one BEGIN;');
  if (lineCount(code, /^commit;$/i) !== 1) v.push('expected exactly one COMMIT;');
  if (lineCount(code, /^rollback;?$/i) !== 0) v.push('ROLLBACK must not be in the file');
  const trimmed = code.trim().toLowerCase();
  if (!trimmed.startsWith('begin;')) v.push('BEGIN; must be the first statement');
  if (!trimmed.endsWith('commit;')) v.push('COMMIT; must be the last statement');

  // --- role / extension safety
  if (/\bextensions\s*\./i.test(code)) v.push('extensions.* is forbidden (psy_n8n has no USAGE)');
  if (/create\s+extension/i.test(code)) v.push('CREATE EXTENSION is forbidden');
  if (/\bset\s+role\b|\balter\s+role\b|\bcreate\s+role\b/i.test(code)) v.push('role changes are forbidden in the migration');

  // --- only the function + comments: no table/column/constraint changes, nothing destructive
  if (/\bdrop\s+/i.test(code)) v.push('DROP is forbidden');
  if (/\btruncate\b/i.test(code)) v.push('TRUNCATE is forbidden');
  if (/\bdelete\s+from\b/i.test(code)) v.push('DELETE FROM is forbidden');
  if (/\balter\s+table\b/i.test(code)) v.push('ALTER TABLE is forbidden (error_code has no CHECK; function + comment only)');
  if (/\bcreate\s+(unique\s+)?(table|index|trigger)\b/i.test(code)) v.push('no new tables/indexes/triggers in this migration');
  if (/\b(insert\s+into|update\s+psy\.)/i.test(code)) v.push('no data changes in this migration');

  // --- the function
  const fn = /create\s+or\s+replace\s+function\s+psy\.lecture_request_error_code\s*\(\s*p_error\s+text\s*\)\s*returns\s+text[\s\S]*?\$(\w*)\$([\s\S]*?)\$\1\$\s*;/i.exec(code);
  if (!fn) {
    v.push('missing CREATE OR REPLACE FUNCTION psy.lecture_request_error_code(p_error text) RETURNS text');
  } else {
    const body = fn[2].toLowerCase();
    if (!/\bimmutable\b/i.test(fn[0])) v.push('function must stay IMMUTABLE (as in 0008)');
    const idx = (code_) => body.indexOf(`position('${code_}' in`);
    for (const c of NEW_CODES) {
      if (idx(c) < 0) v.push(`function does not map ${c}`);
      if (!new RegExp(`then\\s+'${c}'`).test(body)) v.push(`function does not return '${c}'`);
    }
    for (const c of ['budget_exceeded', 'empty_transcript', 'no_speech', 'too_long', 'too_large', 'not_public', 'download_failed']) {
      if (idx(c) < 0) v.push(`function lost the 0008 mapping for ${c}`);
    }
    for (const c of OLD_CODES) {
      if (!new RegExp(`'${c}'`).test(body)) v.push(`function lost the 0008 result ${c}`);
    }
    if (!/else\s+'pipeline_failed'/.test(body)) v.push("default branch must stay 'pipeline_failed'");
    // the key rule: too_long_text BEFORE too_long (position('too_long') would swallow it)
    const iLongText = idx('too_long_text');
    const iLong = idx('too_long');
    if (iLongText >= 0 && iLong >= 0 && iLongText > iLong) v.push('too_long_text must be checked BEFORE too_long');
    if (/extensions\s*\./i.test(body)) v.push('function body must not use extensions.*');
  }

  // --- comments
  if (!/comment\s+on\s+function\s+psy\.lecture_request_error_code\s*\(\s*text\s*\)\s+is/i.test(code)) {
    v.push('COMMENT ON FUNCTION psy.lecture_request_error_code(text) is required');
  }
  const col = /comment\s+on\s+column\s+psy\.lecture_requests\.error_code\s+is\s+'([^']*)'/i.exec(code);
  if (!col) {
    v.push('COMMENT ON COLUMN psy.lecture_requests.error_code is required');
  } else {
    for (const c of COMMENT_CODES) {
      if (!col[1].includes(c)) v.push(`column comment must list ${c}`);
    }
    const iText = col[1].indexOf('too_long_text');
    if (iText < 0) v.push('column comment must list too_long_text');
  }

  // --- grants (guarded by pg_roles)
  if (!/pg_roles/i.test(code) || !/psy_n8n/.test(code)) v.push('GRANT block for psy_n8n (guarded by pg_roles) is required');
  if (!/grant\s+execute\s+on\s+function\s+psy\.lecture_request_error_code\s*\(\s*text\s*\)\s+to\s+psy_n8n/i.test(code)) {
    v.push('missing GRANT EXECUTE on psy.lecture_request_error_code(text) TO psy_n8n');
  }

  // --- nothing sensitive in a public file (comments included)
  const sensitive = [
    [/https?:\/\//i, 'URL'],
    [/[\w.+-]+@[\w-]+\.[\w.-]+/, 'e-mail address'],
    [/\b\d{9,}\b/, 'long numeric id (telegram id?)'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'uuid literal'],
    [/password|passwd|secret|bearer|api[_-]?key|webhook|credential|private[_ ]key/i, 'secret-like word'],
    [/\btoken\b/i, "word 'token'"],
    [/[Сс]ергей|[Нн]аталь[яи]/, 'person name'],
    [/whisper_token|telegram_bot|deepseek_api/i, 'env var name with secret'],
  ];
  for (const [re, label] of sensitive) {
    if (re.test(sql)) v.push(`sensitive content: ${label}`);
  }

  return v;
}

// ------------------------------------------------------------ checker self-tests

const GOOD_SQL = `-- apply once: psql -v ON_ERROR_STOP=1 -f file
BEGIN;
CREATE OR REPLACE FUNCTION psy.lecture_request_error_code(p_error text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT CASE
        WHEN position('budget_exceeded' IN lower(COALESCE(p_error, ''))) > 0 THEN 'budget'
        WHEN position('empty_transcript' IN lower(COALESCE(p_error, ''))) > 0
          OR position('no_speech' IN lower(COALESCE(p_error, ''))) > 0 THEN 'no_speech'
        WHEN position('too_long_text' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long_text'
        WHEN position('too_long' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long'
        WHEN position('too_large' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_large'
        WHEN position('pdf_scanned' IN lower(COALESCE(p_error, ''))) > 0 THEN 'pdf_scanned'
        WHEN position('unsupported_format' IN lower(COALESCE(p_error, ''))) > 0 THEN 'unsupported_format'
        WHEN position('google_doc' IN lower(COALESCE(p_error, ''))) > 0 THEN 'google_doc'
        WHEN position('folder' IN lower(COALESCE(p_error, ''))) > 0 THEN 'folder'
        WHEN position('not_public' IN lower(COALESCE(p_error, ''))) > 0 THEN 'not_public'
        WHEN position('download_failed' IN lower(COALESCE(p_error, ''))) > 0 THEN 'download_failed'
        ELSE 'pipeline_failed'
    END;
$fn$;
COMMENT ON FUNCTION psy.lecture_request_error_code(text) IS 'codes';
COMMENT ON COLUMN psy.lecture_requests.error_code IS 'not_public | unsupported_link | unsupported_format | folder | google_doc | pdf_scanned | too_large | too_long | too_long_text | download_failed | no_speech | budget | timeout | pipeline_failed | internal';
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN GRANT EXECUTE ON FUNCTION psy.lecture_request_error_code(text) TO psy_n8n; END IF; END $$;
COMMIT;
`;

test('checker: synthetic good migration has no violations', () => {
  assert.deepEqual(analyze(GOOD_SQL), []);
});

test('checker: too_long_text after too_long is caught (the position() trap)', () => {
  const swapped = GOOD_SQL
    .replace("        WHEN position('too_long_text' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long_text'\n", '')
    .replace(
      "        WHEN position('too_large' IN",
      "        WHEN position('too_long_text' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long_text'\n        WHEN position('too_large' IN",
    );
  assert.ok(analyze(swapped).some((x) => /BEFORE too_long/.test(x)));
});

test('checker: catches missing new codes, lost old mappings and a changed default', () => {
  for (const c of NEW_CODES) {
    const without = GOOD_SQL.replace(new RegExp(`\\s*WHEN position\\('${c}' IN[^\\n]*THEN '${c}'`), '');
    assert.ok(analyze(without).some((x) => x.includes(c)), c);
  }
  assert.ok(analyze(GOOD_SQL.replace(/\s*WHEN position\('not_public'[^\n]*/, '')).some((x) => /not_public/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("ELSE 'pipeline_failed'", "ELSE 'other'")).some((x) => /default branch/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('IMMUTABLE', 'STABLE')).some((x) => /IMMUTABLE/.test(x)));
});

test('checker: catches transaction problems, extensions.*, destructive / schema changes', () => {
  assert.ok(analyze(GOOD_SQL.replace(/COMMIT;\n$/, '')).some((x) => /COMMIT/.test(x)));
  assert.ok(analyze(`BEGIN;\n${GOOD_SQL}`).some((x) => /exactly one BEGIN/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('lower(COALESCE', 'extensions.lower(COALESCE')).some((x) => /extensions/.test(x)));
  for (const stmt of ['DROP FUNCTION psy.queue_position(uuid);', 'TRUNCATE psy.outbox;', 'DELETE FROM psy.outbox;', 'ALTER TABLE psy.lecture_requests ADD CONSTRAINT x CHECK (true);', 'CREATE TABLE psy.t (a int);', 'UPDATE psy.lecture_requests SET status = status;', 'INSERT INTO psy.outbox DEFAULT VALUES;']) {
    assert.ok(analyze(GOOD_SQL.replace('COMMIT;', `${stmt}\nCOMMIT;`)).length > 0, stmt);
  }
});

test('checker: comments and grants are required', () => {
  assert.ok(analyze(GOOD_SQL.replace(/COMMENT ON COLUMN[^\n]*\n/, '')).some((x) => /COMMENT ON COLUMN/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace(/COMMENT ON FUNCTION[^\n]*\n/, '')).some((x) => /COMMENT ON FUNCTION/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('| pdf_scanned ', '')).some((x) => /pdf_scanned/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace(/DO \$\$[^\n]*\n/, '')).some((x) => /GRANT/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('GRANT EXECUTE', 'GRANT SELECT')).length > 0);
});

test('checker: catches sensitive content (urls, ids, names, secrets, uuids)', () => {
  const add = (s) => GOOD_SQL.replace('COMMIT;', `-- ${s}\nCOMMIT;`);
  for (const bad of ['see https://example.com', 'id 123456789012', 'user@example.com', 'Сергей', 'Наталья', 'password', 'Bearer abc', 'token', '123e4567-e89b-12d3-a456-426614174000', 'webhook']) {
    assert.ok(analyze(add(bad)).some((x) => /sensitive/.test(x)), bad);
  }
});

// ------------------------------------------------------------ the real file

const exists = fs.existsSync(FILE);
const missingMode = process.env.CI ? false : 'db/migrations/0009_lecture_doc_error_codes.sql not created yet';

test('0009 file exists (required in CI)', { skip: exists || !missingMode ? false : missingMode }, () => {
  assert.ok(exists, 'db/migrations/0009_lecture_doc_error_codes.sql is missing');
});

test('0009: static checks (one transaction, function + comments only, order, no sensitive data)', { skip: exists ? false : missingMode }, () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  const violations = analyze(sql);
  assert.deepEqual(violations, [], `\n- ${violations.join('\n- ')}`);
});

test('0009: header says apply once, after 0008, with ON_ERROR_STOP', { skip: exists ? false : missingMode }, () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  const head = sql.split('\n').slice(0, 40).join('\n');
  assert.match(head, /ON_ERROR_STOP=1/);
  assert.match(head, /один раз/i);
  assert.match(head, /0008/);
  assert.match(head, /^\s*--/m);
});

test('0008 is untouched: it still maps too_long without too_long_text (0009 replaces the function)', { skip: fs.existsSync(FILE_0008) ? false : '0008 not found' }, () => {
  const sql = fs.readFileSync(FILE_0008, 'utf8');
  assert.ok(!/too_long_text/.test(sql), '0008 must not be edited: it is already applied in production');
  assert.ok(/position\('too_long' IN/.test(sql));
});
