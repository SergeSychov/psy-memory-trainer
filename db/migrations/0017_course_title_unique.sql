-- psy-memory-trainer: уникальные названия курсов внутри рабочего пространства (2026-12-08).
-- Ключ: workspace_id + название без учёта регистра и лишних пробелов.
-- Почему по workspace, а не по user_id: список курсов в боте строится по workspace (psy_09 Load — Context),
-- и оригинальный test_course лежит в чужом workspace (создан для третьего пользователя) — по user_id он был бы дублем.
-- Перед применением: дублей по этому ключу нет (проверено 2026-12-08).
-- psy.confirm_lecture_request при дубле названия возвращает ok=false, reason='duplicate_course' (раньше — bad_state).
-- Откат: db/migrations/0017_course_title_unique.rollback.sql
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS courses_workspace_title_norm_uidx
  ON psy.courses (workspace_id, lower(regexp_replace(btrim(title), '\s+', ' ', 'g')));
COMMENT ON INDEX psy.courses_workspace_title_norm_uidx IS
  'Названия курсов уникальны в рабочем пространстве без учёта регистра и пробелов.';

CREATE OR REPLACE FUNCTION psy.confirm_lecture_request(p_request_id uuid, p_user_id uuid, p_monthly_budget_usd numeric DEFAULT 5, p_stop_ratio numeric DEFAULT 0.8, p_daily_cap integer DEFAULT 10)
 RETURNS TABLE(ok boolean, reason text, lecture_id uuid, queue_position integer)
 LANGUAGE plpgsql
AS $function$
#variable_conflict use_column
DECLARE
    r psy.lecture_requests%ROWTYPE;
    v_remaining integer;
    v_month_start timestamptz;
    v_day_start timestamptz;
    v_spent numeric;
    v_course uuid;
    v_lecture uuid;
    v_kind text;
    v_dur integer;
    v_size bigint;
    v_max_bytes bigint;
    v_status text;
    v_text text;
    v_cons text;
BEGIN
    SELECT * INTO r FROM psy.lecture_requests x WHERE x.id = p_request_id;
    IF NOT FOUND THEN
        ok := false; reason := 'bad_state'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;
    IF r.user_id <> p_user_id THEN
        ok := false; reason := 'not_owner'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    -- сериализует подтверждения одного пользователя (один workspace на пользователя)
    PERFORM 1 FROM psy.workspaces w WHERE w.id = r.workspace_id FOR UPDATE;

    SELECT * INTO r FROM psy.lecture_requests x WHERE x.id = p_request_id FOR UPDATE;
    IF r.status <> 'confirming' THEN
        ok := false; reason := 'bad_state'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    v_remaining := psy.workspace_quota_remaining(r.workspace_id);
    IF v_remaining IS NOT NULL AND v_remaining <= 0 THEN
        ok := false; reason := 'no_quota'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    IF EXISTS (
        SELECT 1 FROM psy.lecture_requests x
        WHERE x.user_id = r.user_id AND x.status IN ('queued', 'processing')
    ) THEN
        ok := false; reason := 'busy_user'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    IF r.source_hash IS NOT NULL AND EXISTS (
        SELECT 1 FROM psy.lecture_requests x
        WHERE x.workspace_id = r.workspace_id
          AND x.source_hash = r.source_hash
          AND x.id <> r.id
          AND x.status IN ('queued', 'processing', 'done')
    ) THEN
        ok := false; reason := 'duplicate_source'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    -- месяц/сутки считаем по Москве (timezone по умолчанию в users)
    IF p_monthly_budget_usd IS NOT NULL THEN
        v_month_start := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
        SELECT COALESCE(SUM(lu.cost_usd), 0) INTO v_spent
        FROM psy.llm_usage lu
        WHERE lu.created_at >= v_month_start;
        IF v_spent >= p_monthly_budget_usd * COALESCE(p_stop_ratio, 0.8) THEN
            ok := false; reason := 'budget_stop'; lecture_id := NULL; queue_position := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    IF p_daily_cap IS NOT NULL THEN
        v_day_start := date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
        IF (
            SELECT count(*) FROM psy.lecture_requests x WHERE x.confirmed_at >= v_day_start
        ) >= p_daily_cap THEN
            ok := false; reason := 'daily_cap'; lecture_id := NULL; queue_position := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    IF (
        SELECT count(*) FROM psy.lecture_requests x
        WHERE x.user_id = r.user_id
          AND x.status = 'failed'
          AND x.finished_at >= now() - interval '24 hours'
    ) >= 5 THEN
        ok := false; reason := 'too_many_failures'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    -- минимальная проверка источника (полная валидация — в lib/probe)
    IF r.source_kind = 'text' THEN
        v_text := r.source ->> 'text';
        IF v_text IS NULL OR char_length(v_text) < 2000 OR char_length(v_text) > 250000 THEN
            ok := false; reason := 'bad_source'; lecture_id := NULL; queue_position := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    ELSIF r.source_kind = 'chat_file' THEN
        IF COALESCE(r.source ->> 'inbox_path', '') = '' THEN
            ok := false; reason := 'bad_source'; lecture_id := NULL; queue_position := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    ELSIF COALESCE(r.source ->> 'url', '') = '' THEN
        ok := false; reason := 'bad_source'; lecture_id := NULL; queue_position := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    BEGIN
        -- курс
        IF r.course_id IS NULL THEN
            INSERT INTO psy.courses (user_id, workspace_id, title, drive_folder_id)
            VALUES (r.user_id, r.workspace_id, r.new_course_title, NULL)
            RETURNING id INTO v_course;
        ELSE
            SELECT c.id INTO v_course
            FROM psy.courses c
            WHERE c.id = r.course_id AND c.workspace_id = r.workspace_id;
            IF v_course IS NULL THEN
                ok := false; reason := 'bad_course'; lecture_id := NULL; queue_position := NULL;
                RETURN NEXT;
                RETURN;
            END IF;
        END IF;

        -- лекция
        v_kind := CASE
            WHEN r.source_kind = 'text' THEN 'text'
            WHEN r.source ->> 'resolved_kind' = 'audio' THEN 'audio'
            ELSE 'video'
        END;
        v_dur := CASE
            WHEN (r.source ->> 'duration_sec') ~ '^[0-9]{1,6}(\.[0-9]+)?$'
                THEN round((r.source ->> 'duration_sec')::numeric)::integer
            ELSE NULL
        END;
        v_size := CASE
            WHEN (r.source ->> 'size_bytes') ~ '^[0-9]{1,15}$'
                THEN (r.source ->> 'size_bytes')::bigint
            ELSE NULL
        END;
        v_status := CASE WHEN r.source_kind = 'text' THEN 'transcribed' ELSE 'queued' END;
        v_max_bytes := CASE WHEN r.source_kind = 'chat_file' THEN 20971520 ELSE 4294967296 END;

        INSERT INTO psy.lectures (
            course_id, external_file_id, title, media_kind, duration_sec, status, source_meta
        )
        VALUES (
            v_course,
            'req:' || r.id::text,
            NULLIF(left(COALESCE(r.source ->> 'name', ''), 200), ''),
            v_kind,
            v_dur,
            v_status,
            jsonb_strip_nulls(jsonb_build_object(
                'request_id', r.id,
                'source_kind', r.source_kind,
                'size_bytes', v_size,
                'duration_sec', v_dur
            ))
        )
        RETURNING id INTO v_lecture;

        IF r.source_kind = 'text' THEN
            -- текст идёт мимо скачивания/ASR: сразу в транскрипт и в конспект
            INSERT INTO psy.lecture_texts (lecture_id, transcript)
            VALUES (v_lecture, v_text);

            INSERT INTO psy.jobs (lecture_id, step, status, idempotency_key, payload)
            VALUES (
                v_lecture, 'konspekt', 'queued', 'konspekt:' || v_lecture::text,
                jsonb_build_object('source', 'lecture_request', 'request_id', r.id)
            );
        ELSE
            -- ссылка берётся из lecture_requests.source, в payload её нет
            INSERT INTO psy.jobs (lecture_id, step, status, idempotency_key, payload)
            VALUES (
                v_lecture, 'extract_audio', 'queued', 'extract_audio:' || v_lecture::text,
                jsonb_build_object(
                    'source_kind', r.source_kind,
                    'inbox_path', CASE WHEN r.source_kind = 'chat_file' THEN r.source ->> 'inbox_path' ELSE NULL END,
                    'max_bytes', v_max_bytes,
                    'max_duration_sec', 7200,
                    'duration_tolerance_sec', 60,
                    'request_id', r.id
                )
            );
        END IF;

        UPDATE psy.lecture_requests x
        SET status = 'queued',
            confirmed_at = now(),
            course_id = v_course,
            lecture_id = v_lecture,
            -- текст уже скопирован в lecture_texts
            source = x.source - 'text'
        WHERE x.id = r.id;
    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_cons = CONSTRAINT_NAME;
            ok := false;
            reason := CASE v_cons
                WHEN 'lecture_requests_one_active_per_user' THEN 'busy_user'
                WHEN 'lecture_requests_dedupe_source' THEN 'duplicate_source'
                WHEN 'courses_workspace_title_norm_uidx' THEN 'duplicate_course'
                ELSE 'bad_state'
            END;
            lecture_id := NULL;
            queue_position := NULL;
            RETURN NEXT;
            RETURN;
    END;

    ok := true;
    reason := NULL;
    lecture_id := v_lecture;
    queue_position := psy.queue_position(r.id);
    RETURN NEXT;
END;
$function$;

COMMIT;
