-- Откат 0014_exam_voice.sql. Сначала верните psy_08 без кнопки «Послушать» (иначе запрос упадёт на voice_enabled).
BEGIN;
DROP FUNCTION IF EXISTS psy.fail_exam_voice(text, text, text, uuid, text);
DROP FUNCTION IF EXISTS psy.finish_exam_voice(text, text, text, text, numeric, integer);
DROP FUNCTION IF EXISTS psy.claim_exam_voice(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS psy.tts_pending_stale_interval();
DROP FUNCTION IF EXISTS psy.tts_retry_limit();
DROP FUNCTION IF EXISTS psy.tts_monthly_limit();
DROP TABLE IF EXISTS psy.tts_usage;
DROP TABLE IF EXISTS psy.tts_cache;
ALTER TABLE psy.users DROP COLUMN IF EXISTS voice_enabled;
COMMIT;
