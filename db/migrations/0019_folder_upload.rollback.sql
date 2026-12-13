-- Откат 0019_folder_upload.sql.
-- Сначала верните psy_09 без приёма папки (иначе запрос на users.folder_upload упадёт).
-- Если у пользователя ещё есть несколько queued-заявок одной папки (source.batch_id),
-- снимите лишние (status cancelled) до восстановления уникального индекса — иначе CREATE INDEX не пройдёт.
BEGIN;

DROP FUNCTION IF EXISTS psy.enqueue_folder_lectures(uuid, text, uuid, jsonb, numeric, numeric, integer);

DROP INDEX IF EXISTS psy.lecture_requests_one_active_per_user;
CREATE UNIQUE INDEX lecture_requests_one_active_per_user
    ON psy.lecture_requests (user_id)
    WHERE status IN ('queued', 'processing');

ALTER TABLE psy.users DROP COLUMN IF EXISTS folder_upload;

COMMIT;
