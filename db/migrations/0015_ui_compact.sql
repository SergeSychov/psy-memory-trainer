-- psy-memory-trainer / шаг 3e: компактный интерфейс (флаг пользователя).
-- users.ui_compact: короткая панель «☰ Меню» вместо больших кнопок снизу, вторичные кнопки под «☰ Ещё».
-- По умолчанию выключено. Включается вручную на пользователя.
-- Применять: psql -v ON_ERROR_STOP=1 -f db/migrations/0015_ui_compact.sql
-- Откат: db/migrations/0015_ui_compact.rollback.sql (сначала верните psy_08 без компактного UI).
BEGIN;
ALTER TABLE psy.users ADD COLUMN IF NOT EXISTS ui_compact boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN psy.users.ui_compact IS
    'Компактный интерфейс бота (панель «☰ Меню», кнопки под «☰ Ещё»). Включается вручную на пользователя.';
COMMIT;
