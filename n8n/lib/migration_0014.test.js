'use strict';

/**
 * Static checks for db/migrations/0014_exam_voice.sql (step 3d, voice for «Подробнее»).
 * Reads files only — no DB. Behaviour: tests/sql/step3_voice.sql.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SQL = fs.readFileSync(path.join(ROOT, 'db', 'migrations', '0014_exam_voice.sql'), 'utf8');
const RB = fs.readFileSync(path.join(ROOT, 'db', 'migrations', '0014_exam_voice.rollback.sql'), 'utf8');

const FUNCS = ['tts_monthly_limit', 'tts_retry_limit', 'tts_pending_stale_interval',
  'claim_exam_voice', 'finish_exam_voice', 'fail_exam_voice'];

test('single transaction, additive', () => {
  assert.match(SQL, /^BEGIN;/m);
  assert.match(SQL, /^COMMIT;/m);
  assert.doesNotMatch(SQL, /\bDROP\s+(TABLE|COLUMN|FUNCTION)\b/i);
  assert.doesNotMatch(SQL, /\bDELETE\s+FROM\b/i);
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS voice_enabled boolean NOT NULL DEFAULT false/);
});

test('tables and functions exist and are granted to psy_n8n', () => {
  for (const t of ['tts_cache', 'tts_usage']) {
    assert.match(SQL, new RegExp(`CREATE TABLE IF NOT EXISTS psy\\.${t}\\b`));
    assert.match(SQL, new RegExp(`ON TABLE psy\\.${t} TO psy_n8n`));
  }
  for (const f of FUNCS) {
    assert.match(SQL, new RegExp(`CREATE OR REPLACE FUNCTION psy\\.${f}\\(`));
    assert.match(SQL, new RegExp(`GRANT EXECUTE ON FUNCTION psy\\.${f}\\(`));
  }
});

test('limit is 100 per month (Moscow), cache key = text hash + voice + model', () => {
  assert.match(SQL, /tts_monthly_limit\(\)\s*RETURNS integer LANGUAGE sql IMMUTABLE AS \$fn\$ SELECT 100; \$fn\$/);
  assert.match(SQL, /Europe\/Moscow/);
  assert.match(SQL, /PRIMARY KEY \(text_hash, voice, model_version\)/);
  assert.match(SQL, /md5\(i\.detail_text\)/);
});

test('rollback drops everything the migration adds', () => {
  for (const f of FUNCS) assert.match(RB, new RegExp(`DROP FUNCTION IF EXISTS psy\\.${f}\\(`));
  assert.match(RB, /DROP TABLE IF EXISTS psy\.tts_cache/);
  assert.match(RB, /DROP TABLE IF EXISTS psy\.tts_usage/);
  assert.match(RB, /DROP COLUMN IF EXISTS voice_enabled/);
});

test('no ids, links or personal data in migration', () => {
  assert.doesNotMatch(SQL, /https?:\/\//);
  assert.doesNotMatch(SQL, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(SQL, /\b\d{7,}\b/);
});
