-- psy-memory-trainer / шаг 3d: озвучка «Подробнее» (кнопка «🎧 Послушать», Piper)
-- Флаг пользователя voice_enabled (по умолчанию выключен), кэш озвучки по хэшу текста + голосу + версии,
-- месячный счётчик новых озвучек (лимит 100 по Москве; выдача из кэша бесплатна).
-- Кэш общий по одинаковому тексту: копия набора у другого пользователя берёт готовый file_id.
--
-- Применять один раз: psql -v ON_ERROR_STOP=1 -f db/migrations/0014_exam_voice.sql
-- Откат: db/migrations/0014_exam_voice.rollback.sql
-- Предпосылки: 0001..0013. SQL-тест: tests/sql/step3_voice.sql. Статика: n8n/lib/migration_0014.test.js.
-- Правила: одна транзакция; аддитивно; текстов, id, имён, ссылок в файле нет.

BEGIN;

-- 1. флаг пользователя
ALTER TABLE psy.users
    ADD COLUMN IF NOT EXISTS voice_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN psy.users.voice_enabled IS
    'Кнопка «🎧 Послушать» под «Подробнее». Включается вручную на пользователя.';

-- 2. кэш озвучки
CREATE TABLE IF NOT EXISTS psy.tts_cache (
    text_hash text NOT NULL,
    voice text NOT NULL,
    model_version text NOT NULL,
    status text NOT NULL DEFAULT 'new',
    tg_file_id text,
    duration_s numeric(8,1),
    bytes integer,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    first_item_id uuid REFERENCES psy.exam_items (id) ON DELETE SET NULL,
    requested_by uuid REFERENCES psy.users (id) ON DELETE SET NULL,
    requested_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (text_hash, voice, model_version),
    CONSTRAINT tts_cache_status_check CHECK (status IN ('new', 'pending', 'ready', 'failed')),
    CONSTRAINT tts_cache_ready_file_check CHECK (status <> 'ready' OR tg_file_id IS NOT NULL),
    CONSTRAINT tts_cache_attempts_check CHECK (attempts >= 0)
);

COMMENT ON TABLE psy.tts_cache IS
    'Озвучка текста «Подробнее»: ключ md5(текст)+голос+версия модели; tg_file_id — файл в Telegram (переиспользуется).';

-- 3. месячный счётчик новых озвучек
CREATE TABLE IF NOT EXISTS psy.tts_usage (
    user_id uuid NOT NULL REFERENCES psy.users (id) ON DELETE CASCADE,
    month_start date NOT NULL,
    used integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month_start),
    CONSTRAINT tts_usage_used_check CHECK (used >= 0)
);

CREATE OR REPLACE FUNCTION psy.tts_monthly_limit()
RETURNS integer LANGUAGE sql IMMUTABLE AS $fn$ SELECT 100; $fn$;

CREATE OR REPLACE FUNCTION psy.tts_retry_limit()
RETURNS integer LANGUAGE sql IMMUTABLE AS $fn$ SELECT 3; $fn$;

CREATE OR REPLACE FUNCTION psy.tts_pending_stale_interval()
RETURNS interval LANGUAGE sql IMMUTABLE AS $fn$ SELECT interval '10 minutes'; $fn$;

-- 4. клик «Послушать»: решение cached / generate / refuse
CREATE OR REPLACE FUNCTION psy.claim_exam_voice(
    p_user_id uuid, p_item_id uuid, p_voice text, p_model_version text)
RETURNS TABLE (action text, reason text, tg_file_id text, text_hash text,
               detail_text text, ordinal integer, quota_left integer)
LANGUAGE plpgsql
AS $function$
#variable_conflict use_column
DECLARE
    v_enabled boolean;
    i psy.exam_items%ROWTYPE;
    v_owner uuid;
    v_hash text;
    c psy.tts_cache%ROWTYPE;
    v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date;
    v_used integer;
BEGIN
    SELECT u.voice_enabled INTO v_enabled FROM psy.users u WHERE u.id = p_user_id;
    IF NOT COALESCE(v_enabled, false) THEN
        action := 'refuse'; reason := 'not_enabled'; RETURN NEXT; RETURN;
    END IF;
    SELECT * INTO i FROM psy.exam_items x WHERE x.id = p_item_id;
    IF NOT FOUND THEN
        action := 'refuse'; reason := 'not_found'; RETURN NEXT; RETURN;
    END IF;
    SELECT s.user_id INTO v_owner FROM psy.exam_sets s WHERE s.id = i.exam_set_id;
    IF v_owner IS DISTINCT FROM p_user_id THEN
        action := 'refuse'; reason := 'not_owner'; RETURN NEXT; RETURN;
    END IF;
    ordinal := i.ordinal;
    IF i.detail_status IS DISTINCT FROM 'ready' OR btrim(COALESCE(i.detail_text, '')) = '' THEN
        action := 'refuse'; reason := 'no_detail'; RETURN NEXT; RETURN;
    END IF;
    v_hash := md5(i.detail_text);
    text_hash := v_hash;

    INSERT INTO psy.tts_cache (text_hash, voice, model_version, status, first_item_id)
    VALUES (v_hash, p_voice, p_model_version, 'new', p_item_id)
    ON CONFLICT DO NOTHING;
    SELECT * INTO c FROM psy.tts_cache x
    WHERE x.text_hash = v_hash AND x.voice = p_voice AND x.model_version = p_model_version
    FOR UPDATE;

    SELECT tu.used INTO v_used FROM psy.tts_usage tu
    WHERE tu.user_id = p_user_id AND tu.month_start = v_month;
    v_used := COALESCE(v_used, 0);
    quota_left := GREATEST(psy.tts_monthly_limit() - v_used, 0);

    IF c.status = 'ready' THEN
        action := 'cached'; reason := 'cache_hit'; tg_file_id := c.tg_file_id;
        RETURN NEXT; RETURN;
    END IF;
    IF c.status = 'pending' AND c.requested_at > now() - psy.tts_pending_stale_interval() THEN
        action := 'refuse'; reason := 'pending'; RETURN NEXT; RETURN;
    END IF;
    IF c.attempts >= psy.tts_retry_limit() AND c.updated_at > now() - interval '1 day' THEN
        action := 'refuse'; reason := 'failed_permanent'; RETURN NEXT; RETURN;
    END IF;
    IF v_used >= psy.tts_monthly_limit() THEN
        action := 'refuse'; reason := 'limit'; RETURN NEXT; RETURN;
    END IF;

    UPDATE psy.tts_cache x SET
        status = 'pending',
        attempts = CASE WHEN c.attempts >= psy.tts_retry_limit() THEN 1 ELSE c.attempts + 1 END,
        requested_at = now(), requested_by = p_user_id,
        first_item_id = COALESCE(x.first_item_id, p_item_id),
        last_error = NULL, updated_at = now()
    WHERE x.text_hash = v_hash AND x.voice = p_voice AND x.model_version = p_model_version;

    INSERT INTO psy.tts_usage AS tu (user_id, month_start, used)
    VALUES (p_user_id, v_month, 1)
    ON CONFLICT (user_id, month_start) DO UPDATE SET used = tu.used + 1, updated_at = now();

    action := 'generate'; reason := 'new';
    detail_text := i.detail_text;
    quota_left := GREATEST(psy.tts_monthly_limit() - v_used - 1, 0);
    RETURN NEXT;
END;
$function$;

COMMENT ON FUNCTION psy.claim_exam_voice(uuid, uuid, text, text) IS
    'Клик «Послушать»: cached (file_id из кэша, бесплатно) / generate (списан 1 из 100 в месяц) / refuse (reason).';

-- 5. готово: сохранить file_id
CREATE OR REPLACE FUNCTION psy.finish_exam_voice(
    p_text_hash text, p_voice text, p_model_version text,
    p_file_id text, p_duration_s numeric, p_bytes integer)
RETURNS boolean
LANGUAGE sql
AS $fn$
    WITH u AS (
        UPDATE psy.tts_cache x SET
            status = 'ready', tg_file_id = p_file_id,
            duration_s = p_duration_s, bytes = p_bytes,
            last_error = NULL, updated_at = now()
        WHERE x.text_hash = p_text_hash AND x.voice = p_voice AND x.model_version = p_model_version
          AND btrim(COALESCE(p_file_id, '')) <> ''
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM u);
$fn$;

-- 6. ошибка: пометить failed и вернуть списанную озвучку
CREATE OR REPLACE FUNCTION psy.fail_exam_voice(
    p_text_hash text, p_voice text, p_model_version text, p_user_id uuid, p_error text)
RETURNS boolean
LANGUAGE plpgsql
AS $fn$
DECLARE
    v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date;
    v_n integer;
BEGIN
    UPDATE psy.tts_cache x SET
        status = 'failed', last_error = left(COALESCE(p_error, ''), 300), updated_at = now()
    WHERE x.text_hash = p_text_hash AND x.voice = p_voice AND x.model_version = p_model_version
      AND x.status = 'pending';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n > 0 AND p_user_id IS NOT NULL THEN
        UPDATE psy.tts_usage tu SET used = GREATEST(tu.used - 1, 0), updated_at = now()
        WHERE tu.user_id = p_user_id AND tu.month_start = v_month;
    END IF;
    RETURN v_n > 0;
END;
$fn$;

-- 7. права роли n8n
DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.tts_cache TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.tts_usage TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.tts_monthly_limit() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.tts_retry_limit() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.tts_pending_stale_interval() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.claim_exam_voice(uuid, uuid, text, text) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.finish_exam_voice(text, text, text, text, numeric, integer) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.fail_exam_voice(text, text, text, uuid, text) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
