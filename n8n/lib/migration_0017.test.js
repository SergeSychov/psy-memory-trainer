'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'db', 'migrations', f), 'utf8');

test('0017: unique index per workspace on normalized title, confirm maps duplicate, rollback restores', () => {
  const up = rd('0017_course_title_unique.sql');
  const down = rd('0017_course_title_unique.rollback.sql');
  assert.match(up, /CREATE UNIQUE INDEX IF NOT EXISTS courses_workspace_title_norm_uidx\s+ON psy\.courses \(workspace_id, lower\(regexp_replace\(btrim\(title\)/);
  assert.match(up, /WHEN 'courses_workspace_title_norm_uidx' THEN 'duplicate_course'/);
  assert.match(down, /DROP INDEX IF EXISTS psy\.courses_workspace_title_norm_uidx/);
  assert.doesNotMatch(down, /duplicate_course/);
});
