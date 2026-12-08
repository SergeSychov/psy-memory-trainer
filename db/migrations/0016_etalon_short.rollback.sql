-- Откат 0016_etalon_short.sql. psy_08 читает колонку через to_jsonb(i) ->> 'etalon_short' и не упадёт.
BEGIN;
ALTER TABLE psy.exam_items DROP COLUMN IF EXISTS etalon_short_generated_at;
ALTER TABLE psy.exam_items DROP COLUMN IF EXISTS etalon_short_prompt_version;
ALTER TABLE psy.exam_items DROP COLUMN IF EXISTS etalon_short;
COMMIT;
