-- Rollback 0020. Sessions stuck on the folder card go back to waiting for a link.
BEGIN;

UPDATE psy.intake_sessions SET step = 'await_source' WHERE step = 'folder_preview';

ALTER TABLE psy.intake_sessions DROP CONSTRAINT IF EXISTS intake_sessions_step_check;
ALTER TABLE psy.intake_sessions
    ADD CONSTRAINT intake_sessions_step_check
    CHECK (step = ANY (ARRAY['pick_course'::text, 'new_course_title'::text, 'await_source'::text, 'confirm'::text]));

COMMIT;
