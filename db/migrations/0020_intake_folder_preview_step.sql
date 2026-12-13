-- 0020: allow intake step 'folder_preview' (folder link card waits for «Загрузить»).
-- Migration 0019 added folder upload but not this step, so saving the card failed
-- intake_sessions_step_check and «Загрузить» was answered as a stale button.
BEGIN;

ALTER TABLE psy.intake_sessions DROP CONSTRAINT IF EXISTS intake_sessions_step_check;
ALTER TABLE psy.intake_sessions
    ADD CONSTRAINT intake_sessions_step_check
    CHECK (step = ANY (ARRAY['pick_course'::text, 'new_course_title'::text, 'await_source'::text, 'confirm'::text, 'folder_preview'::text]));

COMMIT;
