-- Откат 0021: возвращать нечего. Прежняя версия функции из 0019 не работала у роли psy_n8n
-- (extensions.gen_random_uuid). Чтобы убрать функцию целиком, используйте 0019_folder_upload.rollback.sql.
BEGIN;
COMMIT;
