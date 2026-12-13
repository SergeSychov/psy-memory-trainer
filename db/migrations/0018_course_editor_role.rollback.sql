-- Откат 0018_course_editor_role.sql: вернуть прежний psy.create_lecture_request и ограничение role = 'student'.
-- Сначала вернуть прежний psy_09 (иначе список курсов редактора останется расширенным, но создание заявки
-- в чужой курс будет отклонено с bad_course).
BEGIN;

CREATE OR REPLACE FUNCTION psy.create_lecture_request(p_user_id uuid, p_channel text, p_course_id uuid, p_new_course_title text, p_source_kind text, p_source jsonb, p_source_hash text DEFAULT NULL::text)
 RETURNS TABLE(ok boolean, reason text, request_id uuid)
 LANGUAGE plpgsql
AS $function$
#variable_conflict use_column
DECLARE
    v_ws uuid;
    v_title text;
    v_hash text;
    v_basis text;
    v_id uuid;
BEGIN
    IF p_channel IS NULL OR p_channel !~ '^[a-z][a-z0-9_]{1,15}$'
       OR p_source_kind IS NULL
       OR p_source_kind NOT IN ('yandex_public', 'gdrive_public', 'direct_url', 'chat_file', 'text')
       OR p_source IS NULL OR jsonb_typeof(p_source) <> 'object' THEN
        ok := false; reason := 'bad_input'; request_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT w.id INTO v_ws FROM psy.workspaces w WHERE w.owner_user_id = p_user_id;
    IF v_ws IS NULL THEN
        ok := false; reason := 'no_workspace'; request_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    -- сериализуем заявки одного пользователя
    PERFORM 1 FROM psy.workspaces w WHERE w.id = v_ws FOR UPDATE;

    v_title := NULL;
    IF p_course_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM psy.courses c WHERE c.id = p_course_id AND c.workspace_id = v_ws
        ) THEN
            ok := false; reason := 'bad_course'; request_id := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    ELSE
        v_title := NULLIF(btrim(COALESCE(p_new_course_title, '')), '');
        IF v_title IS NULL OR char_length(v_title) > 200 THEN
            ok := false; reason := 'bad_course'; request_id := NULL;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    v_hash := NULLIF(btrim(COALESCE(p_source_hash, '')), '');
    IF v_hash IS NULL THEN
        v_basis := CASE p_source_kind
            WHEN 'text' THEN p_source ->> 'text'
            ELSE COALESCE(p_source ->> 'canonical', p_source ->> 'url')
        END;
        IF v_basis IS NOT NULL AND v_basis <> '' THEN
            v_hash := encode(sha256(convert_to(v_basis, 'UTF8')), 'hex');
        END IF;
    END IF;

    IF v_hash IS NOT NULL AND EXISTS (
        SELECT 1
        FROM psy.lecture_requests x
        WHERE x.workspace_id = v_ws
          AND x.source_hash = v_hash
          AND x.status IN ('queued', 'processing', 'done')
    ) THEN
        ok := false; reason := 'duplicate_source'; request_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    UPDATE psy.lecture_requests x
    SET status = 'cancelled', finished_at = now()
    WHERE x.user_id = p_user_id AND x.status = 'confirming';

    INSERT INTO psy.lecture_requests (
        user_id, workspace_id, course_id, new_course_title, channel,
        source_kind, source, source_hash, status
    )
    VALUES (
        p_user_id, v_ws, p_course_id, v_title, p_channel,
        p_source_kind, p_source, v_hash, 'confirming'
    )
    RETURNING id INTO v_id;

    ok := true; reason := NULL; request_id := v_id;
    RETURN NEXT;
END;
$function$;

UPDATE psy.course_members SET role = 'student' WHERE role <> 'student';
ALTER TABLE psy.course_members DROP CONSTRAINT IF EXISTS course_members_role_check;
ALTER TABLE psy.course_members ADD CONSTRAINT course_members_role_check CHECK (role = 'student');
COMMENT ON COLUMN psy.course_members.role IS NULL;

COMMIT;
