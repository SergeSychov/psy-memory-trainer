-- psy-memory-trainer / шаг 2c: PDF и DOCX как источник лекции — новые коды отказов
-- Расширяет psy.lecture_request_error_code (миграция 0008) кодами документов и комментарий
-- к lecture_requests.error_code. Таблицы, ограничения и данные не меняются.
--
-- Применять один раз, после 0008: psql -v ON_ERROR_STOP=1 -f db/migrations/0009_lecture_doc_error_codes.sql
-- Только после явного «ок» владельца (прогон на проде — отдельное подтверждение).
-- 0008 не менять: она уже применена; функция заменяется здесь через CREATE OR REPLACE.
--
-- Правила файла:
--   * одна транзакция (один BEGIN / один COMMIT);
--   * аддитивно: CREATE OR REPLACE функции + COMMENT; CHECK на колонке error_code нет, DROP/DELETE нет;
--   * только встроенные функции (position, lower, COALESCE); служебная схема расширений не нужна;
--   * порядок веток важен: too_long_text проверяется РАНЬШЕ too_long, иначе
--     position('too_long' ...) перехватит too_long_text (это длина текста, а не длительность записи);
--   * никаких имён, ссылок, id и текстов лекций в файле нет.

BEGIN;

-- Код ошибки по тексту ошибки job/лекции (psy_04/05 не меняют статус лекции, а job.error содержит причину).
-- Смысл кодов:
--   too_long_text      — текст длиннее 250000 символов (или документ длиннее 300 страниц);
--   too_long           — только длительность аудио/видео;
--   too_large          — только размер файла;
--   pdf_scanned        — PDF без текстового слоя (скан), OCR не делаем;
--   unsupported_format — формат не поддерживается (не аудио/видео/txt/md/PDF/DOCX);
--   folder             — по ссылке папка, а не один файл;
--   google_doc         — документ/таблица Google, а не файл.
CREATE OR REPLACE FUNCTION psy.lecture_request_error_code(p_error text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT CASE
        WHEN position('budget_exceeded' IN lower(COALESCE(p_error, ''))) > 0 THEN 'budget'
        WHEN position('empty_transcript' IN lower(COALESCE(p_error, ''))) > 0
          OR position('no_speech' IN lower(COALESCE(p_error, ''))) > 0 THEN 'no_speech'
        -- ВАЖНО: раньше too_long, иначе position('too_long') поймает too_long_text
        WHEN position('too_long_text' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long_text'
        WHEN position('too_long' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_long'
        WHEN position('too_large' IN lower(COALESCE(p_error, ''))) > 0 THEN 'too_large'
        WHEN position('pdf_scanned' IN lower(COALESCE(p_error, ''))) > 0 THEN 'pdf_scanned'
        WHEN position('unsupported_format' IN lower(COALESCE(p_error, ''))) > 0 THEN 'unsupported_format'
        WHEN position('google_doc' IN lower(COALESCE(p_error, ''))) > 0 THEN 'google_doc'
        WHEN position('folder' IN lower(COALESCE(p_error, ''))) > 0 THEN 'folder'
        WHEN position('not_public' IN lower(COALESCE(p_error, ''))) > 0 THEN 'not_public'
        WHEN position('download_failed' IN lower(COALESCE(p_error, ''))) > 0 THEN 'download_failed'
        ELSE 'pipeline_failed'
    END;
$fn$;

COMMENT ON FUNCTION psy.lecture_request_error_code(text) IS
    'Код ошибки заявки по тексту ошибки job/лекции. too_long_text проверяется раньше too_long; шаг 2c добавил pdf_scanned, unsupported_format, folder, google_doc, too_long_text.';

COMMENT ON COLUMN psy.lecture_requests.error_code IS
    'not_public | unsupported_link | unsupported_format | folder | google_doc | pdf_scanned | too_large | too_long | too_long_text | download_failed | no_speech | budget | timeout | pipeline_failed | internal';

-- ---------------------------------------------------------------------------
-- Права роли n8n (как в 0006/0007/0008; CREATE OR REPLACE и так сохраняет права)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT EXECUTE ON FUNCTION psy.lecture_request_error_code(text) TO psy_n8n;
    END IF;
END;
$$;

COMMIT;
