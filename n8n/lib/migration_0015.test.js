'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', '..', 'db', 'migrations');
const up = fs.readFileSync(path.join(dir, '0015_ui_compact.sql'), 'utf8');
const down = fs.readFileSync(path.join(dir, '0015_ui_compact.rollback.sql'), 'utf8');

test('0015 is one additive transaction with default false', () => {
  assert.match(up, /^BEGIN;/m);
  assert.match(up, /^COMMIT;/m);
  assert.match(up, /ADD COLUMN IF NOT EXISTS ui_compact boolean NOT NULL DEFAULT false/);
  assert.doesNotMatch(up, /\bDROP\b|\bDELETE\b|\bUPDATE\b/i);
  assert.doesNotMatch(up, /[0-9a-f]{8}-[0-9a-f]{4}-|\b\d{7,}\b|https?:\/\//i);
});

test('0015 rollback drops only that column', () => {
  assert.match(down, /DROP COLUMN IF EXISTS ui_compact/);
  assert.doesNotMatch(down, /DROP TABLE/i);
});
