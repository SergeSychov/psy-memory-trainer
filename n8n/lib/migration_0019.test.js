'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', '..', 'db', 'migrations');
const up = fs.readFileSync(path.join(dir, '0019_folder_upload.sql'), 'utf8');
const down = fs.readFileSync(path.join(dir, '0019_folder_upload.rollback.sql'), 'utf8');

test('0019 adds folder_upload default false and the enqueue function', () => {
  assert.match(up, /^BEGIN;/m);
  assert.match(up, /^COMMIT;/m);
  assert.match(up, /ADD COLUMN IF NOT EXISTS folder_upload boolean NOT NULL DEFAULT false/);
  assert.match(up, /CREATE OR REPLACE FUNCTION psy\.enqueue_folder_lectures/);
  assert.match(up, /reason: bad_input \| too_many_files \| no_workspace \| bad_course \| busy_user \| no_quota \| budget_stop \| daily_cap/);
  assert.match(up, /workspace_quota_remaining\(v_ws\)/);
  assert.match(up, /batch_id/);
  assert.match(up, /'ref', jsonb_build_object\('origin', v_origin\)/);
  assert.doesNotMatch(up, /https?:\/\/[a-z0-9.-]+\./i);
  assert.doesNotMatch(up, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
});

test('0019 keeps a single active request for lectures that are not a folder batch', () => {
  assert.match(up, /COALESCE\(source ->> 'batch_id', ''\) = ''/);
  assert.match(up, /status IN \('queued', 'processing'\)/);
});

test('0019 rollback drops the flag and the function', () => {
  assert.match(down, /DROP FUNCTION IF EXISTS psy\.enqueue_folder_lectures/);
  assert.match(down, /DROP COLUMN IF EXISTS folder_upload/);
  assert.match(down, /CREATE UNIQUE INDEX lecture_requests_one_active_per_user/);
  assert.doesNotMatch(down, /DROP TABLE/i);
});
