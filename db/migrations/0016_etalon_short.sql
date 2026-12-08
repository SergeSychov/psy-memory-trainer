-- psy-memory-trainer / шаг 3f: короткий эталон («суть») рядом с полным.
-- exam_items.etalon_short: 3–5 коротких пунктов, сжатие полного эталона без новых фактов.
-- Заполняется пакетным проходом (n8n psy_16_etalon_short), NULL = показывать полный эталон.
-- Показ гейтится флагом users.ui_compact (миграция 0015).
-- Применять: psql -v ON_ERROR_STOP=1 -f db/migrations/0016_etalon_short.sql
-- Откат: db/migrations/0016_etalon_short.rollback.sql (psy_08 читает колонку через to_jsonb, откат безопасен).
BEGIN;
ALTER TABLE psy.exam_items ADD COLUMN IF NOT EXISTS etalon_short text;
ALTER TABLE psy.exam_items ADD COLUMN IF NOT EXISTS etalon_short_prompt_version text;
ALTER TABLE psy.exam_items ADD COLUMN IF NOT EXISTS etalon_short_generated_at timestamptz;
COMMENT ON COLUMN psy.exam_items.etalon_short IS
    'Короткий эталон («суть»): 3–5 пунктов, только факты из etalon. NULL = показывать полный эталон.';
COMMIT;
