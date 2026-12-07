-- Откат 0015_ui_compact.sql. Сначала вернуть psy_08 без компактного UI (иначе запрос на ui_compact упадёт).
BEGIN;
ALTER TABLE psy.users DROP COLUMN IF EXISTS ui_compact;
COMMIT;
