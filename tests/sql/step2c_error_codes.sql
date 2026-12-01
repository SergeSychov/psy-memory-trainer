-- psy-memory-trainer / SQL-тест шага 2c (коды отказов PDF/DOCX, миграция 0009)
--
-- Предпосылки: применены 0001..0009, существует роль psy_n8n (без USAGE на служебной схеме расширений).
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sql/step2c_error_codes.sql
-- Запускать вместе со старым tests/sql/step2_quota.sql (он остаётся рабочим и независим от этого файла).
-- Все данные синтетические; транзакция в конце откатывается (ROLLBACK), БД не меняется.
-- Первая же проваленная проверка бросает исключение и останавливает прогон.

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL ROLE psy_n8n;

-- ---------------------------------------------------------------------------
-- (1) Маппинг текста ошибки -> код: новые коды, старые не сломаны
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT * FROM (VALUES
            -- новые коды шага 2c
            ('too_long_text',                      'too_long_text'),
            ('pdf_scanned',                        'pdf_scanned'),
            ('unsupported_format',                 'unsupported_format'),
            ('folder',                             'folder'),
            ('google_doc',                         'google_doc'),
            -- регистр и окружающий текст не мешают
            ('extract_text failed: TOO_LONG_TEXT', 'too_long_text'),
            ('error: pdf_scanned (pages=12)',      'pdf_scanned'),
            -- too_long (длительность) и too_large (размер) остаются самостоятельными кодами
            ('too_long',                           'too_long'),
            ('duration too_long 9000s',            'too_long'),
            ('too_large',                          'too_large'),
            -- старые коды 0008 без изменений
            ('budget_exceeded',                    'budget'),
            ('empty_transcript',                   'no_speech'),
            ('no_speech',                          'no_speech'),
            ('not_public',                         'not_public'),
            ('download_failed',                    'download_failed'),
            -- неизвестное и пустое
            ('something else',                     'pipeline_failed'),
            ('',                                   'pipeline_failed'),
            (NULL,                                 'pipeline_failed')
        ) AS v (input, expected)
    LOOP
        IF psy.lecture_request_error_code(r.input) IS DISTINCT FROM r.expected THEN
            RAISE EXCEPTION '(1) lecture_request_error_code(%) expected %, got %',
                COALESCE(r.input, 'NULL'), r.expected, psy.lecture_request_error_code(r.input);
        END IF;
    END LOOP;

    -- ключевая проверка порядка: too_long_text не перехватывается веткой too_long
    IF psy.lecture_request_error_code('too_long_text') = 'too_long' THEN
        RAISE EXCEPTION '(1) too_long_text must be checked BEFORE too_long';
    END IF;

    RAISE NOTICE 'ok (1) error code mapping (new + old codes, too_long_text before too_long)';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (2) Права и комментарии: EXECUTE у psy_n8n, комментарий колонки перечисляет новые коды
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_comment text;
    v_code text;
BEGIN
    IF current_user <> 'psy_n8n' THEN
        RAISE EXCEPTION '(2) test must run as psy_n8n, got %', current_user;
    END IF;

    IF NOT has_function_privilege('psy_n8n', 'psy.lecture_request_error_code(text)', 'EXECUTE') THEN
        RAISE EXCEPTION '(2) psy_n8n lacks EXECUTE on psy.lecture_request_error_code(text)';
    END IF;

    v_comment := col_description('psy.lecture_requests'::regclass,
        (SELECT a.attnum FROM pg_attribute a
         WHERE a.attrelid = 'psy.lecture_requests'::regclass AND a.attname = 'error_code'));
    FOREACH v_code IN ARRAY ARRAY['unsupported_format', 'folder', 'google_doc', 'pdf_scanned', 'too_long_text',
                                  'too_large', 'too_long', 'not_public', 'download_failed', 'pipeline_failed'] LOOP
        IF v_comment IS NULL OR position(v_code IN v_comment) = 0 THEN
            RAISE EXCEPTION '(2) comment on lecture_requests.error_code must list %', v_code;
        END IF;
    END LOOP;

    -- функция не обращается к служебной схеме расширений
    IF EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'psy' AND p.proname = 'lecture_request_error_code'
          AND p.prosrc ~* 'extensions\s*\.'
    ) THEN
        RAISE EXCEPTION '(2) lecture_request_error_code must not reference the extensions schema';
    END IF;

    RAISE NOTICE 'ok (2) grants and column comment';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (3) Сквозной путь: текстовая заявка (так идёт PDF/DOCX после извлечения) падает с pdf_scanned /
--     too_long_text -> в заявке свой код, в outbox тот же код, квота не списана
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_req uuid;
    v_lec uuid;
    c record;
    n integer;
    v_code text;
    v_expected text;
    i integer;
BEGIN
    SELECT x.user_id, x.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9000000101', '9000000101', 'ci_synth_2c') x;

    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci synthetic course 2c') RETURNING id INTO v_course;

    FOR i IN 1..2 LOOP
        v_expected := CASE i WHEN 1 THEN 'pdf_scanned' ELSE 'too_long_text' END;

        SELECT * INTO c FROM psy.create_lecture_request(
            v_user, 'telegram', v_course, NULL, 'text',
            jsonb_build_object('text', repeat('синтетический текст документа ' || i || ' ', 120), 'name', 'doc.pdf'),
            NULL);
        IF NOT c.ok THEN RAISE EXCEPTION '(3.%) create failed: %', i, c.reason; END IF;
        v_req := c.request_id;

        SELECT * INTO c FROM psy.confirm_lecture_request(v_req, v_user, 1000000, 0.8, 1000000);
        IF NOT c.ok THEN RAISE EXCEPTION '(3.%) confirm failed: %', i, c.reason; END IF;
        v_lec := c.lecture_id;

        UPDATE psy.jobs
        SET status = 'failed', attempts = 3, finished_at = now(), error = 'document ' || v_expected
        WHERE lecture_id = v_lec;

        SELECT count(*) INTO n FROM psy.finalize_pending_requests() f
        WHERE f.request_id = v_req AND f.outcome = 'failed' AND f.error_code = v_expected;
        IF n <> 1 THEN
            RAISE EXCEPTION '(3.%) finalize must report failed/% once, got %', i, v_expected, n;
        END IF;

        SELECT lr.error_code INTO v_code FROM psy.lecture_requests lr WHERE lr.id = v_req;
        IF v_code IS DISTINCT FROM v_expected THEN
            RAISE EXCEPTION '(3.%) error_code expected %, got %', i, v_expected, v_code;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM psy.outbox o
            WHERE o.dedupe_key = 'request_failed:' || v_req::text
              AND o.kind = 'request_failed'
              AND o.payload ->> 'error_code' = v_expected
        ) THEN
            RAISE EXCEPTION '(3.%) outbox request_failed must carry error_code %', i, v_expected;
        END IF;
    END LOOP;

    SELECT count(*) INTO n FROM psy.quota_ledger q WHERE q.workspace_id = v_ws;
    IF n <> 0 THEN RAISE EXCEPTION '(3) ledger must stay empty on failure, got %', n; END IF;
    IF psy.workspace_quota_remaining(v_ws) <> 2 THEN
        RAISE EXCEPTION '(3) quota must stay 2, got %', psy.workspace_quota_remaining(v_ws);
    END IF;

    RAISE NOTICE 'ok (3) failed document requests keep their own error code, no quota spend';
END;
$t$;

ROLLBACK;
