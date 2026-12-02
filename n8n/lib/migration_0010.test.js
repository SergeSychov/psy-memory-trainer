'use strict';

/**
 * Static checks for db/migrations/0010_exam_mode.sql (step 3, exam mode).
 * Reads the file only — no DB. If the file does not exist yet the file-level
 * tests are skipped locally and FAIL when CI=true (so CI cannot go green without it).
 * The checker itself is exercised on synthetic SQL, which always runs.
 * Behaviour is covered separately by tests/sql/step3_exam.sql (needs a database).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'db', 'migrations', '0010_exam_mode.sql');

const REQUIRED_TABLES = [
  'exam_sets',
  'exam_items',
  'exam_sources',
  'exam_chunks',
  'exam_jobs',
  'exam_intake_sessions',
  'exam_sessions',
  'exam_cards',
  'exam_reviews',
  'exam_check_usage',
  'quota_grants',
];
const REQUIRED_FUNCTIONS = [
  'has_exam_quota_grant',
  'grant_exam_quota',
  'create_exam_set',
  'confirm_exam_set',
  'finalize_exam_set',
  'fail_exam_set',
  'match_exam_chunks',
  'exam_check_answer_limit',
  'exam_check_answer_quota',
  'consume_exam_check_answer',
  'exam_cosine_f4',
];
// the only constraints 0010 may drop (and re-create): widened checks on 0008 tables
const DROPPABLE_CONSTRAINTS = [
  'quota_ledger_reason_check',
  'quota_ledger_delta_check',
  'quota_ledger_request_required_check',
  'quota_ledger_subject_check',
  'outbox_kind_check',
];

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
}

/** Removes every dollar-quoted body ($fn$ ... $fn$, $do$ ... $do$): what is left is top-level SQL. */
function stripDollarBodies(code) {
  return code.replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, ' ');
}

function lineCount(code, re) {
  return code.split('\n').filter((l) => re.test(l.trim())).length;
}

/** Body of `CREATE TABLE IF NOT EXISTS psy.<name> ( ... );` (up to the closing `);` at line start). */
function tableBody(code, name) {
  const m = new RegExp(`create\\s+table\\s+if\\s+not\\s+exists\\s+psy\\.${name}\\b([\\s\\S]*?)\\n\\s*\\);`, 'i').exec(code);
  return m ? m[1] : '';
}

/** Header of `CREATE OR REPLACE FUNCTION psy.<name>(...)` up to the `AS $fn$` that opens the body. */
function functionHeader(code, name) {
  const m = new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${name}\\s*\\(([\\s\\S]*?)\\bas\\s+\\$\\w*\\$`, 'i').exec(code);
  return m ? m[1] : '';
}

/** Body of a function: text between the dollar quotes that follow its header. */
function functionBody(code, name) {
  const m = new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${name}\\s*\\([\\s\\S]*?\\bas\\s+(\\$\\w*\\$)([\\s\\S]*?)\\1`, 'i').exec(code);
  return m ? m[2] : '';
}

/** @returns {string[]} list of human-readable violations (empty = clean) */
function analyze(sql) {
  const v = [];
  const code = stripComments(sql);
  const top = stripDollarBodies(code);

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
  if (!/gen_random_uuid\s*\(/i.test(code)) v.push('use built-in gen_random_uuid()');
  if (/[\w"]\s*\.\s*gen_random_uuid/i.test(code)) v.push('gen_random_uuid() must not be schema-qualified');
  if ((code.match(/default\s+gen_random_uuid\s*\(\s*\)/gi) || []).length < REQUIRED_TABLES.length - 1) {
    v.push('every uuid primary key needs DEFAULT gen_random_uuid()');
  }

  // --- additive only
  if (/\bdrop\s+(table|schema|column|function|index|view|type)\b/i.test(code)) v.push('destructive DROP is forbidden');
  if (/\btruncate\b/i.test(code)) v.push('TRUNCATE is forbidden');
  if (/\bdelete\s+from\b/i.test(code)) v.push('DELETE FROM is forbidden');
  if (/\brename\b/i.test(code)) v.push('RENAME is forbidden');
  if (/\balter\s+column\s+[\w"]+\s+(set\s+data\s+)?type\b/i.test(code)) v.push('changing a column type is forbidden');
  for (const d of code.match(/drop\s+constraint\s+(if\s+exists\s+)?[\w."]+/gi) || []) {
    const m = /drop\s+constraint\s+(if\s+exists\s+)?([\w."]+)/i.exec(d);
    if (!m[1]) v.push(`DROP CONSTRAINT without IF EXISTS: ${m[2]}`);
    if (!DROPPABLE_CONSTRAINTS.includes(m[2])) v.push(`unexpected DROP CONSTRAINT: ${m[2]}`);
  }
  if (/add\s+constraint\s+quota_ledger_request_reason_key\b/i.test(code)) {
    v.push('quota_ledger_request_reason_key (0008) must not be re-created');
  }
  for (const m of code.matchAll(/add\s+constraint\s+([\w."]+)/gi)) {
    if (!new RegExp(`drop\\s+constraint\\s+if\\s+exists\\s+${m[1].replace(/\./g, '\\.')}\\b`, 'i').test(code)) {
      v.push(`ADD CONSTRAINT needs a preceding DROP CONSTRAINT IF EXISTS: ${m[1]}`);
    }
  }

  // --- idempotent DDL
  for (const m of code.matchAll(/create\s+table\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE TABLE without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+(?:unique\s+)?index\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`CREATE INDEX without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/add\s+column\s+(?!if\s+not\s+exists)([\w."]+)/gi)) v.push(`ADD COLUMN without IF NOT EXISTS: ${m[1]}`);
  for (const m of code.matchAll(/create\s+function\s+([\w."]+)/gi)) v.push(`CREATE FUNCTION without OR REPLACE: ${m[1]}`);
  for (const m of code.matchAll(/create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+([\w."]+)/gi)) {
    const name = m[1].replace(/^psy\./, '');
    if (!new RegExp(`drop\\s+trigger\\s+if\\s+exists\\s+${name.replace(/\./g, '\\.')}\\b`, 'i').test(code)) {
      v.push(`CREATE TRIGGER needs a preceding DROP TRIGGER IF EXISTS: ${m[1]}`);
    }
  }

  // --- no seed data: DML lives only inside function bodies
  if (/\b(insert\s+into|update\s+[\w."]+\s+set|delete\s+from)\b/i.test(top)) v.push('top-level DML (seed data) is forbidden');
  if ((code.match(/insert\s+into\s+psy\.quota_grants\b/gi) || []).length !== 1) {
    v.push('quota_grants: exactly one INSERT (inside grant_exam_quota), no seed rows');
  }

  // --- required objects
  for (const t of REQUIRED_TABLES) {
    if (!new RegExp(`create\\s+table\\s+if\\s+not\\s+exists\\s+psy\\.${t}\\b`, 'i').test(code)) v.push(`missing table psy.${t}`);
  }
  for (const f of REQUIRED_FUNCTIONS) {
    if (!new RegExp(`create\\s+or\\s+replace\\s+function\\s+psy\\.${f}\\s*\\(`, 'i').test(code)) v.push(`missing function psy.${f}`);
    if (!new RegExp(`grant\\s+execute\\s+on\\s+function\\s+psy\\.${f}\\b`, 'i').test(code)) v.push(`missing GRANT EXECUTE for psy.${f}`);
  }

  // --- decisions of step 3
  for (const s of ['collecting', 'preparing', 'ready', 'failed']) if (!code.includes(`'${s}'`)) v.push(`exam set status '${s}' missing`);
  for (const s of ['strong', 'weak', 'unknown']) if (!code.includes(`'${s}'`)) v.push(`coverage '${s}' missing`);
  for (const s of ['course_konspekt', 'course_transcript', 'glossary', 'extra_file']) if (!code.includes(`'${s}'`)) v.push(`source kind '${s}' missing`);
  for (const s of ['parse', 'embed', 'generate', 'finalize']) if (!code.includes(`'${s}'`)) v.push(`job step '${s}' missing`);
  for (const s of ['pick_course', 'await_list', 'confirm_list', 'await_sources', 'confirm_prepare', 'pick_action']) {
    if (!code.includes(`'${s}'`)) v.push(`exam intake step '${s}' missing`);
  }
  for (const s of ['choose', 'own_words', 'active', 'awaiting_rating', 'awaiting_next', 'done', 'stopped']) {
    if (!code.includes(`'${s}'`)) v.push(`exam session value '${s}' missing`);
  }
  for (const k of ['exam_ready', 'exam_failed']) if (!code.includes(`'${k}'`)) v.push(`outbox kind '${k}' missing`);
  if (!/unique\s*\(\s*exam_set_id\s*,\s*ordinal\s*\)/i.test(code)) v.push('exam_items needs UNIQUE (exam_set_id, ordinal)');
  if (!/answer_key[^,]*in\s*\(\s*'A'\s*,\s*'B'\s*,\s*'C'\s*,\s*'D'\s*\)/i.test(code)) v.push('exam_items.answer_key needs CHECK A-D');
  if (!/unique\s*\(\s*idempotency_key\s*\)|idempotency_key\s+text[^,]*unique/i.test(tableBody(code, 'exam_jobs'))) v.push('exam_jobs.idempotency_key must be UNIQUE');
  if (/\blecture_id\b/i.test(tableBody(code, 'exam_jobs'))) v.push('exam_jobs must not have lecture_id (psy.jobs is not used)');
  if (/\bpsy\.jobs\b/i.test(code)) v.push('psy.jobs must not be referenced (lecture_id NOT NULL)');
  if (!/unique\s*\(\s*user_id\s*\)/i.test(tableBody(code, 'exam_intake_sessions'))) v.push('exam_intake_sessions needs UNIQUE (user_id)');
  if (!/unique\s*\(\s*user_id\s*,\s*course_id\s*,\s*kind\s*\)/i.test(tableBody(code, 'quota_grants'))) v.push('quota_grants needs UNIQUE (user_id, course_id, kind)');
  for (const t of ['exam_sets', 'exam_intake_sessions', 'exam_sessions']) {
    if (!new RegExp(`drop\\s+trigger\\s+if\\s+exists\\s+\\w+\\s+on\\s+psy\\.${t}\\b[\\s\\S]*?execute\\s+function\\s+psy\\.set_updated_at\\s*\\(`, 'i').test(code)) {
      v.push(`${t} needs the set_updated_at trigger`);
    }
  }
  if (!/is_system_admin/i.test(functionBody(code, 'grant_exam_quota'))) v.push('grant_exam_quota must check users.is_system_admin');
  const grantTrigger = functionBody(code, 'quota_grants_require_admin');
  if (
    !/create\s+trigger\s+\w+\s+before\s+insert\s+or\s+update\s+of\s+granted_by\s+on\s+psy\.quota_grants\b[\s\S]*?execute\s+function\s+psy\.quota_grants_require_admin\s*\(/i.test(code)
    || !/new\.granted_by/i.test(grantTrigger)
    || !/is_system_admin/i.test(grantTrigger)
  ) {
    v.push('quota_grants trigger must enforce granted_by = system admin');
  }
  if (!/europe\/moscow/i.test(code)) v.push('Moscow calendar month (Europe/Moscow) is required');
  if (!/select\s+200\b/i.test(functionBody(code, 'exam_check_answer_limit'))) v.push('check-answer limit must be 200');
  if (!/insert\s+into\s+psy\.exam_jobs[\s\S]*?'parse'[\s\S]*?'embed'[\s\S]*?'generate'/i.test(functionBody(code, 'confirm_exam_set'))) {
    v.push('confirm_exam_set must enqueue parse, embed, generate');
  }
  if (/insert\s+into\s+psy\.quota_ledger/i.test(functionBody(code, 'confirm_exam_set'))) v.push('confirm_exam_set must not charge the quota');
  if (!/fail_exam_set/i.test(code) || /insert\s+into\s+psy\.quota_ledger/i.test(functionBody(code, 'fail_exam_set'))) {
    v.push('fail_exam_set must exist and must not charge the quota');
  }

  // --- quota_ledger / outbox / llm_usage
  if (!/alter\s+table\s+psy\.quota_ledger\s+add\s+column\s+if\s+not\s+exists\s+exam_set_id\s+uuid\s+references\s+psy\.exam_sets\s*\(\s*id\s*\)/i.test(code)) {
    v.push('quota_ledger.exam_set_id column is required');
  }
  const reasonList = /quota_ledger_reason_check\s+check\s*\(\s*reason\s+in\s*\(([^)]*)\)/i.exec(code);
  if (!reasonList || !reasonList[1].includes("'exam_done'") || !reasonList[1].includes("'exam_refund'")) {
    v.push("quota_ledger reason check must include 'exam_done' and 'exam_refund'");
  }
  for (const old of ['lecture_done', 'refund', 'admin_adjust']) {
    if (reasonList && !reasonList[1].includes(`'${old}'`)) v.push(`quota_ledger reason check must keep '${old}'`);
  }
  if (!/reason\s*=\s*'exam_done'\s+and\s+delta\s*=\s*1\b/i.test(code)) v.push('exam_done must have delta = +1');
  if (!/reason\s*=\s*'exam_refund'\s+and\s+delta\s*=\s*-1\b/i.test(code)) v.push('exam_refund must have delta = -1');
  if (!/request_id\s+is\s+not\s+null\s+or\s+exam_set_id\s+is\s+not\s+null\s+or\s+reason\s*=\s*'admin_adjust'/i.test(code)) {
    v.push('quota_ledger needs request_id OR exam_set_id OR admin_adjust');
  }
  if (!/create\s+unique\s+index\s+if\s+not\s+exists\s+[\w.]+\s+on\s+psy\.quota_ledger\s*\(\s*exam_set_id\s*,\s*reason\s*\)\s*where\s+exam_set_id\s+is\s+not\s+null/i.test(code)) {
    v.push('quota_ledger needs partial UNIQUE (exam_set_id, reason) WHERE exam_set_id IS NOT NULL');
  }
  if (!/insert\s+into\s+psy\.quota_ledger[\s\S]{0,300}?on\s+conflict\s*\(\s*exam_set_id\s*,\s*reason\s*\)\s*where\s+exam_set_id\s+is\s+not\s+null\s+do\s+nothing/i.test(functionBody(code, 'finalize_exam_set'))) {
    v.push('finalize_exam_set must charge with ON CONFLICT (exam_set_id, reason) DO NOTHING');
  }
  if (!/has_exam_quota_grant/i.test(functionBody(code, 'finalize_exam_set'))) v.push('finalize_exam_set must honour has_exam_quota_grant');
  if (!/alter\s+table\s+psy\.llm_usage\s+add\s+column\s+if\s+not\s+exists\s+exam_set_id\s+uuid\s+references\s+psy\.exam_sets\s*\(\s*id\s*\)\s+on\s+delete\s+set\s+null/i.test(code)) {
    v.push('llm_usage.exam_set_id ON DELETE SET NULL is required');
  }

  // --- embeddings: portable float4[] always, vector only when the extension is already there
  const chunks = tableBody(code, 'exam_chunks');
  if (!/embedding\s+float4\[\]/i.test(chunks)) v.push('exam_chunks.embedding float4[] is required');
  if (!/\btsv\s+tsvector\b/i.test(chunks)) v.push('exam_chunks.tsv tsvector is required');
  if (/\bvector\b/i.test(chunks)) v.push('exam_chunks must not use the vector type in CREATE TABLE');
  if (!/1024/.test(code)) v.push('embedding dimension 1024 (bge-m3) must be documented/enforced');
  if (!/pg_extension[\s\S]*?extname\s*=\s*'vector'[\s\S]*?add\s+column\s+if\s+not\s+exists\s+embedding_vec/i.test(code)) {
    v.push('embedding_vec must be added only when pg_extension has vector');
  }

  // --- match_exam_chunks
  const mHead = functionHeader(code, 'match_exam_chunks');
  if (!/security\s+definer/i.test(mHead)) v.push('match_exam_chunks must be SECURITY DEFINER');
  if (!/set\s+search_path\s*=\s*psy\s*,\s*pg_catalog/i.test(mHead)) v.push('match_exam_chunks needs SET search_path = psy, pg_catalog');
  if (!/returns\s+table\s*\(\s*chunk_id\s+uuid\s*,\s*text\s+text\s*,\s*score\s+double\s+precision\s*\)/i.test(mHead)) {
    v.push('match_exam_chunks must return (chunk_id, text, score)');
  }
  if (!/plainto_tsquery/i.test(functionBody(code, 'match_exam_chunks'))) v.push('match_exam_chunks needs the tsvector fallback (plainto_tsquery)');
  if (!/revoke\s+(all|execute)\s+on\s+function\s+psy\.match_exam_chunks\b[^;]*from\s+public/i.test(code)) {
    v.push('REVOKE ... FROM PUBLIC for match_exam_chunks is required');
  }
  if (/grant\s+execute\s+on\s+function\s+psy\.match_exam_chunks\b[^;]*to\s+(?!psy_n8n\b)\w+/i.test(code)) {
    v.push('match_exam_chunks may be granted to psy_n8n only');
  }
  if (/security\s+definer/i.test(code) && !/set\s+search_path/i.test(code)) v.push('SECURITY DEFINER without a fixed search_path');

  // --- grants
  if (!/pg_roles/i.test(code) || !/psy_n8n/.test(code)) v.push('GRANT block for psy_n8n (guarded by pg_roles) is required');
  for (const t of REQUIRED_TABLES) {
    if (!new RegExp(`grant\\s+[\\w\\s,]*on\\s+table\\s+psy\\.${t}\\s+to\\s+psy_n8n`, 'i').test(code)) v.push(`missing table GRANT to psy_n8n for psy.${t}`);
  }

  // --- nothing sensitive in a public file (raw SQL: comments included)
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

const GOOD_SQL = (() => {
  const plain = REQUIRED_FUNCTIONS.filter((f) => !['grant_exam_quota', 'confirm_exam_set', 'finalize_exam_set', 'match_exam_chunks', 'exam_check_answer_limit'].includes(f));
  const fns = plain.map((f) => `CREATE OR REPLACE FUNCTION psy.${f}() RETURNS int LANGUAGE sql AS $fn$ SELECT 1 $fn$;`).join('\n');
  const grants = REQUIRED_TABLES.map((t) => `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.${t} TO psy_n8n;`).join('\n        ')
    + '\n        ' + REQUIRED_FUNCTIONS.map((f) => `GRANT EXECUTE ON FUNCTION psy.${f}() TO psy_n8n;`).join('\n        ');
  return `-- apply once: psql -v ON_ERROR_STOP=1 -f file
BEGIN;
CREATE TABLE IF NOT EXISTS psy.exam_sets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    status text NOT NULL CHECK (status IN ('collecting', 'preparing', 'ready', 'failed'))
);
DROP TRIGGER IF EXISTS exam_sets_set_updated_at ON psy.exam_sets;
CREATE TRIGGER exam_sets_set_updated_at BEFORE UPDATE ON psy.exam_sets FOR EACH ROW EXECUTE FUNCTION psy.set_updated_at();
CREATE TABLE IF NOT EXISTS psy.exam_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_set_id uuid NOT NULL,
    ordinal integer NOT NULL,
    answer_key char(1) CHECK (answer_key IN ('A', 'B', 'C', 'D')),
    coverage text CHECK (coverage IN ('strong', 'weak', 'unknown')),
    UNIQUE (exam_set_id, ordinal)
);
CREATE TABLE IF NOT EXISTS psy.exam_sources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text CHECK (kind IN ('course_konspekt', 'course_transcript', 'glossary', 'extra_file'))
);
CREATE TABLE IF NOT EXISTS psy.exam_chunks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    text text NOT NULL,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('russian'::regconfig, text)) STORED,
    embedding float4[],
    CHECK (embedding IS NULL OR cardinality(embedding) = 1024)
);
DO $do$
DECLARE v_schema text;
BEGIN
    SELECT n.nspname INTO v_schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector';
    IF v_schema IS NOT NULL THEN
        EXECUTE format('ALTER TABLE psy.exam_chunks ADD COLUMN IF NOT EXISTS embedding_vec %I.vector(1024)', v_schema);
    END IF;
END;
$do$;
CREATE TABLE IF NOT EXISTS psy.exam_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    step text CHECK (step IN ('parse', 'embed', 'generate', 'finalize')),
    status text CHECK (status IN ('queued', 'running', 'done', 'failed')),
    idempotency_key text NOT NULL,
    CONSTRAINT exam_jobs_idempotency_key_key UNIQUE (idempotency_key)
);
CREATE TABLE IF NOT EXISTS psy.exam_intake_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    step text CHECK (step IN ('pick_course', 'await_list', 'confirm_list', 'await_sources', 'confirm_prepare', 'pick_action')),
    CONSTRAINT exam_intake_sessions_user_id_key UNIQUE (user_id)
);
DROP TRIGGER IF EXISTS exam_intake_sessions_set_updated_at ON psy.exam_intake_sessions;
CREATE TRIGGER exam_intake_sessions_set_updated_at BEFORE UPDATE ON psy.exam_intake_sessions FOR EACH ROW EXECUTE FUNCTION psy.set_updated_at();
CREATE TABLE IF NOT EXISTS psy.exam_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    mode text CHECK (mode IN ('choose', 'own_words')),
    status text CHECK (status IN ('active', 'awaiting_rating', 'awaiting_next', 'done', 'stopped'))
);
DROP TRIGGER IF EXISTS exam_sessions_set_updated_at ON psy.exam_sessions;
CREATE TRIGGER exam_sessions_set_updated_at BEFORE UPDATE ON psy.exam_sessions FOR EACH ROW EXECUTE FUNCTION psy.set_updated_at();
CREATE TABLE IF NOT EXISTS psy.exam_cards (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE IF NOT EXISTS psy.exam_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE IF NOT EXISTS psy.exam_check_usage (user_id uuid NOT NULL, month_start date NOT NULL, used integer NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS psy.quota_grants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    course_id uuid NOT NULL,
    kind text NOT NULL DEFAULT 'exam_set',
    granted_by uuid NOT NULL,
    CONSTRAINT quota_grants_user_course_kind_key UNIQUE (user_id, course_id, kind)
);
CREATE OR REPLACE FUNCTION psy.quota_grants_require_admin() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM psy.users u WHERE u.id = NEW.granted_by AND u.is_system_admin) THEN RAISE EXCEPTION 'no'; END IF;
    RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS quota_grants_require_admin ON psy.quota_grants;
CREATE TRIGGER quota_grants_require_admin BEFORE INSERT OR UPDATE OF granted_by ON psy.quota_grants FOR EACH ROW EXECUTE FUNCTION psy.quota_grants_require_admin();
ALTER TABLE psy.quota_ledger ADD COLUMN IF NOT EXISTS exam_set_id uuid REFERENCES psy.exam_sets (id);
ALTER TABLE psy.quota_ledger DROP CONSTRAINT IF EXISTS quota_ledger_reason_check;
ALTER TABLE psy.quota_ledger ADD CONSTRAINT quota_ledger_reason_check CHECK (reason IN ('lecture_done', 'refund', 'admin_adjust', 'exam_done', 'exam_refund'));
ALTER TABLE psy.quota_ledger DROP CONSTRAINT IF EXISTS quota_ledger_delta_check;
ALTER TABLE psy.quota_ledger ADD CONSTRAINT quota_ledger_delta_check CHECK (
    (reason = 'exam_done' AND delta = 1) OR (reason = 'exam_refund' AND delta = -1) OR (reason = 'admin_adjust' AND delta <> 0)
);
ALTER TABLE psy.quota_ledger DROP CONSTRAINT IF EXISTS quota_ledger_request_required_check;
ALTER TABLE psy.quota_ledger ADD CONSTRAINT quota_ledger_request_required_check CHECK (
    request_id IS NOT NULL OR exam_set_id IS NOT NULL OR reason = 'admin_adjust'
);
CREATE UNIQUE INDEX IF NOT EXISTS quota_ledger_exam_set_reason_key ON psy.quota_ledger (exam_set_id, reason) WHERE exam_set_id IS NOT NULL;
ALTER TABLE psy.outbox DROP CONSTRAINT IF EXISTS outbox_kind_check;
ALTER TABLE psy.outbox ADD CONSTRAINT outbox_kind_check CHECK (kind IN ('request_done', 'exam_ready', 'exam_failed'));
ALTER TABLE psy.llm_usage ADD COLUMN IF NOT EXISTS exam_set_id uuid REFERENCES psy.exam_sets (id) ON DELETE SET NULL;
${fns}
CREATE OR REPLACE FUNCTION psy.exam_check_answer_limit() RETURNS integer LANGUAGE sql IMMUTABLE AS $fn$ SELECT 200; $fn$;
CREATE OR REPLACE FUNCTION psy.exam_check_answer_quota(p uuid) RETURNS integer LANGUAGE sql AS $fn$ SELECT date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date; $fn$;
CREATE OR REPLACE FUNCTION psy.grant_exam_quota() RETURNS int LANGUAGE plpgsql AS $fn$
BEGIN
    PERFORM 1 FROM psy.users u WHERE u.is_system_admin;
    INSERT INTO psy.quota_grants (user_id, course_id, kind, granted_by) VALUES (NULL, NULL, 'exam_set', NULL) ON CONFLICT ON CONSTRAINT quota_grants_user_course_kind_key DO NOTHING;
    RETURN 1;
END;
$fn$;
CREATE OR REPLACE FUNCTION psy.confirm_exam_set() RETURNS int LANGUAGE plpgsql AS $fn$
BEGIN
    INSERT INTO psy.exam_jobs (step) SELECT st.step FROM (VALUES ('parse'), ('embed'), ('generate')) AS st(step);
    RETURN 1;
END;
$fn$;
CREATE OR REPLACE FUNCTION psy.finalize_exam_set() RETURNS int LANGUAGE plpgsql AS $fn$
BEGIN
    IF NOT psy.has_exam_quota_grant() THEN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (NULL, NULL, 1, 'exam_done')
        ON CONFLICT (exam_set_id, reason) WHERE exam_set_id IS NOT NULL DO NOTHING;
    END IF;
    RETURN 1;
END;
$fn$;
CREATE OR REPLACE FUNCTION psy.match_exam_chunks(p_exam_set_id uuid, p_query_embedding float4[], p_query_text text, p_limit integer DEFAULT 3)
RETURNS TABLE (chunk_id uuid, text text, score double precision)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = psy, pg_catalog
AS $fn$
BEGIN
    RETURN QUERY SELECT c.id, c."text", ts_rank(c.tsv, plainto_tsquery('russian'::regconfig, p_query_text))::double precision FROM psy.exam_chunks c;
END;
$fn$;
REVOKE ALL ON FUNCTION psy.match_exam_chunks(uuid, float4[], text, integer) FROM PUBLIC;
DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        ${grants}
    END IF;
END;
$do$;
COMMIT;
`;
})();

test('checker: synthetic good migration has no violations', () => {
  assert.deepEqual(analyze(GOOD_SQL), []);
});

test('checker: catches extensions.*, CREATE EXTENSION, schema-qualified gen_random_uuid', () => {
  assert.ok(analyze(GOOD_SQL.replace('gen_random_uuid()', 'extensions.gen_random_uuid()')).some((x) => /extensions/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('BEGIN;', 'BEGIN;\nCREATE EXTENSION IF NOT EXISTS vector;')).some((x) => /CREATE EXTENSION/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('BEGIN;', 'BEGIN;\nSET ROLE postgres;')).some((x) => /role/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('DEFAULT gen_random_uuid()', 'DEFAULT pg_catalog.gen_random_uuid()')).some((x) => /schema-qualified/.test(x)));
});

test('checker: catches broken transaction shape', () => {
  assert.ok(analyze(GOOD_SQL.replace(/COMMIT;\n$/, '')).some((x) => /COMMIT/.test(x)));
  assert.ok(analyze(`BEGIN;\n${GOOD_SQL}`).some((x) => /exactly one BEGIN/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('COMMIT;', 'ROLLBACK;\nCOMMIT;')).some((x) => /ROLLBACK/.test(x)));
});

test('checker: catches destructive statements and missing idempotency guards', () => {
  for (const [stmt, re] of [
    ['DROP TABLE psy.users;', /DROP/],
    ['TRUNCATE psy.users;', /TRUNCATE/],
    ['DELETE FROM psy.users;', /DELETE/],
    ['ALTER TABLE psy.users RENAME TO u2;', /RENAME/],
    ['ALTER TABLE psy.users ALTER COLUMN id TYPE text;', /column type/],
    ['ALTER TABLE psy.quota_ledger DROP CONSTRAINT IF EXISTS quota_ledger_request_reason_key;', /unexpected DROP CONSTRAINT/],
    ['ALTER TABLE psy.outbox DROP CONSTRAINT outbox_kind_check;', /without IF EXISTS/],
  ]) {
    assert.ok(analyze(GOOD_SQL.replace('COMMIT;', `${stmt}\nCOMMIT;`)).some((x) => re.test(x)), stmt);
  }
  assert.ok(analyze(GOOD_SQL.replace('CREATE TABLE IF NOT EXISTS psy.exam_cards', 'CREATE TABLE psy.exam_cards')).some((x) => /CREATE TABLE without/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('CREATE UNIQUE INDEX IF NOT EXISTS', 'CREATE UNIQUE INDEX')).some((x) => /INDEX/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('ADD COLUMN IF NOT EXISTS exam_set_id uuid REFERENCES psy.exam_sets (id);', 'ADD COLUMN exam_set_id uuid REFERENCES psy.exam_sets (id);')).some((x) => /ADD COLUMN/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('DROP TRIGGER IF EXISTS exam_sets_set_updated_at ON psy.exam_sets;', '')).some((x) => /DROP TRIGGER/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('ALTER TABLE psy.outbox DROP CONSTRAINT IF EXISTS outbox_kind_check;', '')).some((x) => /preceding DROP CONSTRAINT/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('CREATE OR REPLACE FUNCTION psy.exam_cosine_f4', 'CREATE FUNCTION psy.exam_cosine_f4')).some((x) => /OR REPLACE|missing function/.test(x)));
});

test('checker: catches seed data and extra grant inserts', () => {
  assert.ok(analyze(GOOD_SQL.replace('COMMIT;', "INSERT INTO psy.quota_grants (user_id) VALUES (NULL);\nCOMMIT;")).some((x) => /DML|quota_grants/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('COMMIT;', "UPDATE psy.users SET display_name = NULL;\nCOMMIT;")).some((x) => /DML/.test(x)));
});

test('checker: catches ledger, jobs and quota rule violations', () => {
  assert.ok(analyze(GOOD_SQL.replace(", 'exam_done', 'exam_refund'));", '));')).some((x) => /exam_done/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("reason = 'exam_done' AND delta = 1", "reason = 'exam_done' AND delta = 2")).some((x) => /delta = \+1/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("reason = 'exam_refund' AND delta = -1", "reason = 'exam_refund' AND delta = 1")).some((x) => /delta = -1/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('request_id IS NOT NULL OR exam_set_id IS NOT NULL OR reason', 'request_id IS NOT NULL OR reason')).some((x) => /request_id OR exam_set_id/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('WHERE exam_set_id IS NOT NULL;', ';')).some((x) => /partial UNIQUE/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('ON CONFLICT (exam_set_id, reason) WHERE exam_set_id IS NOT NULL DO NOTHING', '')).some((x) => /ON CONFLICT/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('IF NOT psy.has_exam_quota_grant() THEN', 'IF true THEN')).some((x) => /has_exam_quota_grant/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("('parse'), ('embed'), ('generate')", "('parse')")).some((x) => /enqueue parse, embed, generate/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('idempotency_key text NOT NULL,\n    CONSTRAINT exam_jobs_idempotency_key_key UNIQUE (idempotency_key)', 'idempotency_key text NOT NULL,\n    lecture_id uuid')).some((x) => /idempotency_key|lecture_id/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('COMMIT;', 'SELECT 1 FROM psy.jobs;\nCOMMIT;')).some((x) => /psy\.jobs/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('AND u.is_system_admin) THEN RAISE', 'AND true) THEN RAISE')).some((x) => /system admin/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('SELECT 200;', 'SELECT 100;')).some((x) => /200/.test(x)));
  assert.ok(analyze(GOOD_SQL.replaceAll('Europe/Moscow', 'UTC')).some((x) => /Moscow/.test(x)));
});

test('checker: catches embedding / vector violations', () => {
  assert.ok(analyze(GOOD_SQL.replace('embedding float4[],', 'embedding_x int,')).some((x) => /float4/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('embedding float4[],', 'embedding float4[], embedding_vec vector(1024),')).some((x) => /vector type/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("e.extname = 'vector'", "e.extname = 'other'")).some((x) => /pg_extension/.test(x)));
  assert.ok(analyze(GOOD_SQL.replaceAll('1024', '768')).some((x) => /1024/.test(x)));
});

test('checker: catches match_exam_chunks security violations', () => {
  assert.ok(analyze(GOOD_SQL.replace('SECURITY DEFINER\n', '')).some((x) => /SECURITY DEFINER/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('SET search_path = psy, pg_catalog', 'SET search_path = psy')).some((x) => /search_path/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace(/REVOKE ALL ON FUNCTION psy\.match_exam_chunks[^\n]*\n/, '')).some((x) => /REVOKE/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('COMMIT;', 'GRANT EXECUTE ON FUNCTION psy.match_exam_chunks(uuid, float4[], text, integer) TO PUBLIC;\nCOMMIT;')).some((x) => /psy_n8n only/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("plainto_tsquery('russian'::regconfig, p_query_text)", "to_tsquery(p_query_text)")).some((x) => /plainto_tsquery/.test(x)));
});

test('checker: catches missing required objects and grants', () => {
  assert.ok(analyze(GOOD_SQL.replace('CREATE TABLE IF NOT EXISTS psy.exam_reviews', 'CREATE TABLE IF NOT EXISTS psy.exam_reviewz')).some((x) => /exam_reviews/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace(/psy\.fail_exam_set/g, 'psy.fail_set')).some((x) => /fail_exam_set/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('GRANT EXECUTE ON FUNCTION psy.finalize_exam_set() TO psy_n8n;', '')).some((x) => /GRANT EXECUTE for psy\.finalize_exam_set/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.quota_grants TO psy_n8n;', '')).some((x) => /quota_grants/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('CONSTRAINT exam_intake_sessions_user_id_key UNIQUE (user_id)', 'x int')).some((x) => /exam_intake_sessions/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace('CONSTRAINT quota_grants_user_course_kind_key UNIQUE (user_id, course_id, kind)', 'x int')).some((x) => /quota_grants needs UNIQUE/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("'awaiting_rating', ", '')).some((x) => /awaiting_rating/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("'pick_action'", "'pick_x'")).some((x) => /pick_action/.test(x)));
  assert.ok(analyze(GOOD_SQL.replace("'exam_ready', ", '')).some((x) => /exam_ready/.test(x)));
});

test('checker: catches sensitive content (urls, ids, names, secrets, uuids)', () => {
  const add = (s) => GOOD_SQL.replace('COMMIT;', `-- ${s}\nCOMMIT;`);
  for (const bad of ['see https://example.com', 'id 123456789012', 'user@example.com', 'Сергей', 'Наталья', 'password', 'Bearer abc', 'token', '123e4567-e89b-12d3-a456-426614174000', 'webhook']) {
    assert.ok(analyze(add(bad)).some((x) => /sensitive/.test(x)), bad);
  }
});

// ------------------------------------------------------------ the real file

const exists = fs.existsSync(FILE);
const missingMode = process.env.CI ? false : 'db/migrations/0010_exam_mode.sql not created yet';

test('0010 file exists (required in CI)', { skip: exists || !missingMode ? false : missingMode }, () => {
  assert.ok(exists, 'db/migrations/0010_exam_mode.sql is missing');
});

test('0010: static checks (transaction, extensions, additive, objects, no sensitive data)', { skip: exists ? false : missingMode }, () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  const violations = analyze(sql);
  assert.deepEqual(violations, [], `\n- ${violations.join('\n- ')}`);
});

test('0010: header tells how to apply it', { skip: exists ? false : missingMode }, () => {
  const sql = fs.readFileSync(FILE, 'utf8');
  const head = sql.split('\n').slice(0, 40).join('\n');
  assert.match(head, /ON_ERROR_STOP=1/);
  assert.match(head, /^\s*--/m);
});

test('0010: exam_done / exam_refund and match_exam_chunks contract (explicit)', { skip: exists ? false : missingMode }, () => {
  const code = stripComments(fs.readFileSync(FILE, 'utf8'));
  assert.match(code, /'exam_done'/);
  assert.match(code, /'exam_refund'/);
  assert.match(functionHeader(code, 'match_exam_chunks'), /security\s+definer/i);
  assert.match(functionHeader(code, 'match_exam_chunks'), /set\s+search_path\s*=\s*psy\s*,\s*pg_catalog/i);
  assert.doesNotMatch(code, /\bextensions\s*\./i);
  assert.doesNotMatch(code, /create\s+extension/i);
  assert.match(code, /gen_random_uuid\s*\(\s*\)/);
});
