-- psy-memory-trainer: загрузка папки по ссылке (migration 0019).
-- users.folder_upload: флаг на пользователя, по умолчанию выключен (как ui_compact и voice_enabled).
-- psy.enqueue_folder_lectures: после кнопки «Загрузить» ставит пачку лекций в очередь.
-- Квоту не списывает (списание по-прежнему только в finalize при успехе).
-- Обычное правило «одна заявка queued/processing на пользователя» сохраняется для заявок без batch_id.
-- Пачка папки несёт source.batch_id, поэтому несколько её заявок могут ждать вместе:
-- пока они queued, новая одиночная лекция всё равно не стартует (проверка busy_user).
-- Откат: db/migrations/0019_folder_upload.rollback.sql
-- Сначала верните psy_09 без папки, иначе запрос на users.folder_upload упадёт.
BEGIN;

ALTER TABLE psy.users
    ADD COLUMN IF NOT EXISTS folder_upload boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN psy.users.folder_upload IS
    'Приём публичной папки Google Диска или Яндекс Диска в «Добавить лекцию». Включается вручную на пользователя.';

-- Пачка папки: несколько queued-заявок одного пользователя. Одиночные заявки (без batch_id) по-прежнему одни.
DROP INDEX IF EXISTS psy.lecture_requests_one_active_per_user;
CREATE UNIQUE INDEX lecture_requests_one_active_per_user
    ON psy.lecture_requests (user_id)
    WHERE status IN ('queued', 'processing')
      AND COALESCE(source ->> 'batch_id', '') = '';

CREATE OR REPLACE FUNCTION psy.enqueue_folder_lectures(
    p_user_id uuid,
    p_channel text,
    p_course_id uuid,
    p_plan jsonb,
    p_monthly_budget_usd numeric DEFAULT 5,
    p_stop_ratio numeric DEFAULT 0.8,
    p_daily_cap integer DEFAULT 10
)
RETURNS TABLE (ok boolean, reason text, created integer)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    v_own uuid;
    v_ws uuid;
    v_course_ws uuid;
    v_n integer;
    v_remaining integer;
    v_month_start timestamptz;
    v_day_start timestamptz;
    v_spent numeric;
    v_batch text;
    v_item jsonb;
    v_primary jsonb;
    v_origin jsonb;
    v_files jsonb;
    v_kind text;
    v_media text;
    v_url text;
    v_name text;
    v_path text;
    v_hash text;
    v_ext text;
    v_dur integer;
    v_size bigint;
    v_title text;
    v_date text;
    v_lecture uuid;
    v_req uuid;
    v_drive text;
    v_text text;
BEGIN
    IF p_channel IS NULL OR p_channel !~ '^[a-z][a-z0-9_]{1,15}$'
       OR p_course_id IS NULL
       OR p_plan IS NULL OR jsonb_typeof(p_plan) <> 'object'
       OR jsonb_typeof(p_plan -> 'lectures') <> 'array' THEN
        ok := false; reason := 'bad_input'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    IF COALESCE((p_plan ->> 'file_count') ~ '^[0-9]+$', false)
       AND (p_plan ->> 'file_count')::int > 60 THEN
        ok := false; reason := 'too_many_files'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT w.id INTO v_own FROM psy.workspaces w WHERE w.owner_user_id = p_user_id;
    IF v_own IS NULL THEN
        ok := false; reason := 'no_workspace'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;
    v_ws := v_own;

    SELECT c.workspace_id INTO v_course_ws FROM psy.courses c WHERE c.id = p_course_id;
    IF v_course_ws IS NULL THEN
        ok := false; reason := 'bad_course'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;
    IF v_course_ws <> v_own AND EXISTS (
        SELECT 1 FROM psy.course_members m
        WHERE m.course_id = p_course_id AND m.user_id = p_user_id AND m.role IN ('editor', 'owner')
    ) THEN
        v_ws := v_course_ws;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM psy.courses c WHERE c.id = p_course_id AND c.workspace_id = v_ws
    ) THEN
        ok := false; reason := 'bad_course'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT count(*) INTO v_n
    FROM jsonb_array_elements(p_plan -> 'lectures') AS e(item)
    WHERE (
        e.item -> 'primary' ->> 'media_kind' IN ('audio', 'video')
        AND e.item -> 'primary' ->> 'source_kind' IN ('yandex_public', 'gdrive_public')
        AND COALESCE(e.item -> 'primary' ->> 'url', '') LIKE 'https://%'
      ) OR (
        e.item -> 'primary' ->> 'media_kind' = 'text'
        AND char_length(COALESCE(e.item -> 'primary' ->> 'text', '')) >= 2000
      );

    IF v_n < 1 OR v_n > 60 THEN
        ok := false; reason := CASE WHEN v_n > 60 THEN 'too_many_files' ELSE 'bad_input' END;
        created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    PERFORM 1 FROM psy.workspaces w WHERE w.id = v_own FOR UPDATE;
    IF v_ws <> v_own THEN
        PERFORM 1 FROM psy.workspaces w WHERE w.id = v_ws FOR UPDATE;
    END IF;

    IF EXISTS (
        SELECT 1 FROM psy.lecture_requests x
        WHERE x.user_id = p_user_id AND x.status IN ('queued', 'processing')
    ) THEN
        ok := false; reason := 'busy_user'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    v_remaining := psy.workspace_quota_remaining(v_ws);
    IF v_remaining IS NOT NULL AND v_remaining < v_n THEN
        ok := false; reason := 'no_quota'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    IF p_monthly_budget_usd IS NOT NULL THEN
        v_month_start := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
        SELECT COALESCE(SUM(lu.cost_usd), 0) INTO v_spent
        FROM psy.llm_usage lu
        WHERE lu.created_at >= v_month_start;
        IF v_spent >= p_monthly_budget_usd * COALESCE(p_stop_ratio, 0.8) THEN
            ok := false; reason := 'budget_stop'; created := 0;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    IF p_daily_cap IS NOT NULL THEN
        v_day_start := date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
        IF (
            SELECT count(*) FROM psy.lecture_requests x WHERE x.confirmed_at >= v_day_start
        ) + v_n > p_daily_cap THEN
            ok := false; reason := 'daily_cap'; created := 0;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    v_batch := 'b' || replace(extensions.gen_random_uuid()::text, '-', '');
    created := 0;

    FOR v_item IN SELECT e.item FROM jsonb_array_elements(p_plan -> 'lectures') AS e(item)
    LOOP
        v_primary := v_item -> 'primary';
        v_kind := v_primary ->> 'source_kind';
        v_media := v_primary ->> 'media_kind';
        v_url := v_primary ->> 'url';
        v_text := v_primary ->> 'text';
        IF v_media = 'text' THEN
            IF v_text IS NULL OR char_length(v_text) < 2000 THEN
                CONTINUE;
            END IF;
            IF char_length(v_text) > 250000 THEN
                v_text := left(v_text, 249940) || E'\n\nТекст обрезан по лимиту 250000 символов.';
            END IF;
            v_kind := 'text';
        ELSIF v_media NOT IN ('audio', 'video')
           OR v_kind NOT IN ('yandex_public', 'gdrive_public')
           OR COALESCE(v_url, '') NOT LIKE 'https://%' THEN
            CONTINUE;
        END IF;
        v_name := NULLIF(left(COALESCE(v_primary ->> 'name', ''), 200), '');
        v_path := NULLIF(left(COALESCE(v_primary ->> 'yandex_path', ''), 1024), '');
        v_title := NULLIF(left(COALESCE(v_item ->> 'title', ''), 200), '');
        v_date := NULLIF(v_item ->> 'lecture_date', '');
        IF v_date IS NOT NULL AND v_date !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
            v_date := NULL;
        END IF;
        v_origin := CASE
            WHEN jsonb_typeof(v_item -> 'origin') = 'object' THEN v_item -> 'origin'
            ELSE '{}'::jsonb
        END;
        v_files := CASE
            WHEN jsonb_typeof(v_item -> 'files') = 'array' THEN v_item -> 'files'
            ELSE '[]'::jsonb
        END;
        v_drive := NULLIF(left(COALESCE(v_primary ->> 'drive_id', ''), 200), '');
        v_hash := encode(sha256(convert_to(
            CASE WHEN v_media = 'text'
                THEN COALESCE(v_origin ->> 'folder_url', '') || '|' || COALESCE(v_origin ->> 'folder_path', '') || '|documents'
                ELSE v_url || '|' || COALESCE(v_path, '') || '|' || COALESCE(v_name, '')
            END, 'UTF8')), 'hex');
        v_ext := 'fld:' || v_hash;
        v_dur := CASE
            WHEN (v_primary ->> 'duration_sec') ~ '^[0-9]{1,6}(\.[0-9]+)?$'
                THEN round((v_primary ->> 'duration_sec')::numeric)::integer
            ELSE NULL
        END;
        v_size := CASE
            WHEN (v_primary ->> 'size_bytes') ~ '^[0-9]{1,15}$'
                THEN (v_primary ->> 'size_bytes')::bigint
            ELSE NULL
        END;

        IF EXISTS (
            SELECT 1 FROM psy.lectures l
            WHERE l.course_id = p_course_id
              AND l.external_file_id IN (v_ext, COALESCE(v_drive, v_ext))
        ) OR EXISTS (
            SELECT 1 FROM psy.lecture_requests x
            WHERE x.workspace_id = v_ws
              AND x.source_hash = v_hash
              AND x.status IN ('queued', 'processing', 'done')
        ) THEN
            CONTINUE;
        END IF;

        INSERT INTO psy.lectures (
            course_id, external_file_id, title, media_kind, duration_sec, status, source_meta
        )
        VALUES (
            p_course_id,
            v_ext,
            v_title,
            v_media,
            v_dur,
            CASE WHEN v_media = 'text' THEN 'transcribed' ELSE 'queued' END,
            jsonb_strip_nulls(jsonb_build_object(
                'source_kind', v_kind,
                'size_bytes', v_size,
                'duration_sec', v_dur,
                'lecture_date', v_date,
                'file_name', v_name,
                'ref', jsonb_build_object('origin', v_origin),
                'files', v_files
            ))
        )
        RETURNING id INTO v_lecture;

        IF v_media = 'text' THEN
            INSERT INTO psy.lecture_texts (lecture_id, transcript)
            VALUES (v_lecture, v_text);
        END IF;

        INSERT INTO psy.lecture_requests (
            user_id, workspace_id, course_id, channel, source_kind, source, source_hash,
            status, confirmed_at, lecture_id
        )
        VALUES (
            p_user_id, v_ws, p_course_id, p_channel, v_kind,
            jsonb_strip_nulls(jsonb_build_object(
                'url', v_url,
                'name', v_name,
                'yandex_path', v_path,
                'size_bytes', v_size,
                'duration_sec', v_dur,
                'resolved_kind', NULLIF(v_primary ->> 'resolved_kind', ''),
                'max_bytes', 4294967296,
                'batch_id', v_batch,
                'ref', jsonb_build_object('origin', v_origin),
                'files', v_files
            )),
            v_hash,
            'queued',
            now(),
            v_lecture
        )
        RETURNING id INTO v_req;

        UPDATE psy.lectures l
        SET source_meta = l.source_meta || jsonb_build_object('request_id', v_req)
        WHERE l.id = v_lecture;

        IF v_media = 'text' THEN
            INSERT INTO psy.jobs (lecture_id, step, status, idempotency_key, payload)
            VALUES (
                v_lecture, 'konspekt', 'queued', 'konspekt:' || v_lecture::text,
                jsonb_build_object('source', 'folder_upload', 'request_id', v_req)
            );
        ELSE
            INSERT INTO psy.jobs (lecture_id, step, status, idempotency_key, payload)
            VALUES (
                v_lecture, 'extract_audio', 'queued', 'extract_audio:' || v_lecture::text,
                jsonb_strip_nulls(jsonb_build_object(
                    'source_kind', v_kind,
                    'url', v_url,
                    'yandex_path', v_path,
                    'max_bytes', 4294967296,
                    'max_duration_sec', 7200,
                    'duration_tolerance_sec', 60,
                    'request_id', v_req
                ))
            );
        END IF;

        created := created + 1;
    END LOOP;

    IF created = 0 THEN
        ok := false; reason := 'bad_input'; created := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    ok := true; reason := NULL;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.enqueue_folder_lectures(uuid, text, uuid, jsonb, numeric, numeric, integer) IS
    'Пачка лекций из папки. Квоту не списывает. reason: bad_input | too_many_files | no_workspace | bad_course | busy_user | no_quota | budget_stop | daily_cap.';

DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT EXECUTE ON FUNCTION psy.enqueue_folder_lectures(uuid, text, uuid, jsonb, numeric, numeric, integer) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
