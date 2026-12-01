-- psy-memory-trainer / шаг 3: режим экзамена
-- Наборы экзаменационных вопросов, база знаний набора (чанки + эмбеддинги), очередь подготовки,
-- диалог /exam, тренировка (сессии, карточки FSRS, оценки), гранты квоты, лимит «проверок ответа».
--
-- Применять один раз: psql -v ON_ERROR_STOP=1 -f db/migrations/0010_exam_mode.sql
-- Только после явного «ок» владельца (прогон на проде — отдельное подтверждение).
-- Предпосылки: применены 0001..0009. SQL-тест: tests/sql/step3_exam.sql.
--
-- Правила файла (как в 0008):
--   * одна транзакция (BEGIN/COMMIT здесь, внешней обёртки нет); аддитивно: IF NOT EXISTS / OR REPLACE /
--     ON CONFLICT; данные не удаляются; seed-данных нет (гранты квоты выдаёт только psy.grant_exam_quota);
--   * только встроенные функции PG15 (gen_random_uuid и т.п.); CREATE EXTENSION нет;
--     роль psy_n8n не имеет USAGE на служебной схеме расширений, поэтому ссылок на неё в файле нет;
--   * тип vector и оператор косинуса берутся динамически из каталога (pg_extension / pg_attribute),
--     а исполняет их только SECURITY DEFINER-функция владельца миграции;
--   * psy.jobs не используется: у неё lecture_id NOT NULL, у экзамена своя очередь psy.exam_jobs;
--   * существующие ограничения quota_ledger_request_reason_key (0008) и пр. не меняются:
--     у строк экзамена request_id = NULL, а NULL в UNIQUE не конфликтуют;
--   * никаких имён, названий курсов, id, ссылок и текстов экзаменов в файле нет;
--   * квота списывается только по успеху (psy.finalize_exam_set), при гранте — не списывается.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. exam_sets: набор вопросов экзамена пользователя по курсу
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_sets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES psy.users (id),
    workspace_id uuid NOT NULL REFERENCES psy.workspaces (id),
    course_id uuid NOT NULL REFERENCES psy.courses (id),
    channel text NOT NULL,
    status text NOT NULL DEFAULT 'collecting',
    -- text | direct_url | yandex_public | gdrive_public | ...; без жёсткого списка
    source_kind text,
    -- откуда взят список вопросов. Может содержать ссылку: в логи, error_detail,
    -- exam_jobs.payload и outbox её не копировать.
    source jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- sha256 канонической ссылки или нормализованного списка вопросов (информационно)
    source_hash text,
    title text,
    item_count integer NOT NULL DEFAULT 0,
    -- без ссылок и без текстов экзамена
    error_code text,
    error_detail text,
    -- true только если реально записана строка exam_done (при гранте остаётся false)
    quota_charged boolean NOT NULL DEFAULT false,
    estimated_cost_usd numeric,
    actual_cost_usd numeric,
    created_at timestamptz NOT NULL DEFAULT now(),
    confirmed_at timestamptz,
    finished_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_sets_channel_check CHECK (channel ~ '^[a-z][a-z0-9_]{1,15}$'),
    CONSTRAINT exam_sets_status_check CHECK (status IN ('collecting', 'preparing', 'ready', 'failed')),
    CONSTRAINT exam_sets_source_kind_check CHECK (source_kind IS NULL OR source_kind ~ '^[a-z][a-z0-9_]{1,31}$'),
    CONSTRAINT exam_sets_source_object_check CHECK (jsonb_typeof(source) = 'object'),
    CONSTRAINT exam_sets_item_count_check CHECK (item_count >= 0),
    CONSTRAINT exam_sets_error_code_check CHECK (error_code IS NULL OR error_code ~ '^[a-z][a-z0-9_]{1,39}$'),
    CONSTRAINT exam_sets_estimated_cost_check CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
    CONSTRAINT exam_sets_actual_cost_check CHECK (actual_cost_usd IS NULL OR actual_cost_usd >= 0)
);

-- один набор «в подготовке» на пользователя (busy_user)
CREATE UNIQUE INDEX IF NOT EXISTS exam_sets_one_preparing_per_user
    ON psy.exam_sets (user_id)
    WHERE status = 'preparing';

-- один черновик на пользователя; новый create_exam_set закрывает прежний как superseded
CREATE UNIQUE INDEX IF NOT EXISTS exam_sets_one_collecting_per_user
    ON psy.exam_sets (user_id)
    WHERE status = 'collecting';

CREATE INDEX IF NOT EXISTS exam_sets_user_id_created_idx
    ON psy.exam_sets (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS exam_sets_status_created_idx
    ON psy.exam_sets (status, created_at);

CREATE INDEX IF NOT EXISTS exam_sets_course_id_idx
    ON psy.exam_sets (course_id);

COMMENT ON TABLE psy.exam_sets IS
    'Набор экзаменационных вопросов. collecting -> preparing (confirm_exam_set) -> ready (finalize_exam_set) | failed (fail_exam_set). Квота списывается только при ready.';
COMMENT ON COLUMN psy.exam_sets.source IS
    'Источник списка вопросов. Может содержать ссылку: не копировать в логи, error_detail, exam_jobs.payload и outbox.';
COMMENT ON COLUMN psy.exam_sets.error_code IS
    'Код без ссылок и текстов; superseded = черновик заменён новым набором.';

DROP TRIGGER IF EXISTS exam_sets_set_updated_at ON psy.exam_sets;
CREATE TRIGGER exam_sets_set_updated_at
    BEFORE UPDATE ON psy.exam_sets
    FOR EACH ROW
    EXECUTE FUNCTION psy.set_updated_at();

-- ---------------------------------------------------------------------------
-- 2. exam_items: вопросы набора (эталон, варианты A-D, пояснения)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_set_id uuid NOT NULL REFERENCES psy.exam_sets (id) ON DELETE CASCADE,
    ordinal integer NOT NULL,
    question_text text NOT NULL,
    etalon text,
    -- массив строк: опорные пункты эталона
    bullets jsonb,
    choice_a text,
    choice_b text,
    choice_c text,
    choice_d text,
    answer_key char(1),
    explanation_simple text,
    -- объект {A..D: пояснение}: почему неверные варианты неверны
    why_wrong jsonb,
    -- насколько вопрос покрыт базой знаний набора
    coverage text NOT NULL DEFAULT 'unknown',
    generated_at timestamptz,
    CONSTRAINT exam_items_set_ordinal_key UNIQUE (exam_set_id, ordinal),
    CONSTRAINT exam_items_ordinal_check CHECK (ordinal >= 1),
    CONSTRAINT exam_items_question_text_check CHECK (btrim(question_text) <> ''),
    CONSTRAINT exam_items_bullets_check CHECK (bullets IS NULL OR jsonb_typeof(bullets) = 'array'),
    CONSTRAINT exam_items_why_wrong_check CHECK (why_wrong IS NULL OR jsonb_typeof(why_wrong) = 'object'),
    CONSTRAINT exam_items_answer_key_check CHECK (answer_key IS NULL OR answer_key IN ('A', 'B', 'C', 'D')),
    CONSTRAINT exam_items_coverage_check CHECK (coverage IN ('strong', 'weak', 'unknown'))
);

COMMENT ON TABLE psy.exam_items IS
    'Вопросы набора. Вопрос без полного блока A-D показывается в режиме «своими словами» (эталон обязателен для ready).';

-- ---------------------------------------------------------------------------
-- 3. exam_sources: из чего собирается база знаний набора
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_sources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_set_id uuid NOT NULL REFERENCES psy.exam_sets (id) ON DELETE CASCADE,
    -- NULL для дополнительных материалов, привязанных только к набору
    course_id uuid REFERENCES psy.courses (id),
    kind text NOT NULL,
    -- ссылки на материалы курса (lecture_id, term_id) и подпись (name).
    -- Для extra_file здесь может лежать ссылка: в логи и outbox не копировать.
    ref jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_sources_kind_check CHECK (
        kind IN ('course_konspekt', 'course_transcript', 'glossary', 'extra_file')
    ),
    CONSTRAINT exam_sources_ref_object_check CHECK (jsonb_typeof(ref) = 'object')
);

CREATE INDEX IF NOT EXISTS exam_sources_exam_set_id_idx
    ON psy.exam_sources (exam_set_id);

COMMENT ON TABLE psy.exam_sources IS
    'Источники базы знаний набора: конспект/транскрипт/глоссарий курса или дополнительный файл.';

-- ---------------------------------------------------------------------------
-- 4. exam_chunks: фрагменты базы знаний + поиск
--    embedding — float4[] размерности 1024 (bge-m3), всегда есть и достаточен сам по себе.
--    embedding_vec — vector(1024), создаётся ниже только если расширение vector уже установлено.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_chunks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_set_id uuid NOT NULL REFERENCES psy.exam_sets (id) ON DELETE CASCADE,
    source_id uuid REFERENCES psy.exam_sources (id) ON DELETE CASCADE,
    -- порядок внутри источника; вместе с source_id делает повторную нарезку идемпотентной
    ordinal integer NOT NULL,
    text text NOT NULL,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('russian'::regconfig, text)) STORED,
    -- bge-m3: ровно 1024 числа; NULL, пока эмбеддинг не посчитан
    embedding float4[],
    CONSTRAINT exam_chunks_ordinal_check CHECK (ordinal >= 0),
    CONSTRAINT exam_chunks_text_check CHECK (btrim(text) <> ''),
    CONSTRAINT exam_chunks_embedding_dim_check CHECK (embedding IS NULL OR cardinality(embedding) = 1024)
);

CREATE UNIQUE INDEX IF NOT EXISTS exam_chunks_set_source_ordinal_key
    ON psy.exam_chunks (exam_set_id, source_id, ordinal) NULLS NOT DISTINCT;

CREATE INDEX IF NOT EXISTS exam_chunks_tsv_idx
    ON psy.exam_chunks USING gin (tsv);

COMMENT ON TABLE psy.exam_chunks IS
    'Фрагменты базы знаний набора. Поиск: косинус по embedding (float4[]) / embedding_vec, запасной путь — tsvector.';
COMMENT ON COLUMN psy.exam_chunks.embedding IS
    'Эмбеддинг bge-m3, размерность 1024 (float4[]). Работает без расширения vector.';

-- Колонка vector(1024) только если расширение уже есть. Расширение здесь не создаётся,
-- имя схемы типа берётся из каталога.
DO $do$
DECLARE
    v_schema text;
BEGIN
    SELECT n.nspname INTO v_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'vector';

    IF v_schema IS NOT NULL THEN
        EXECUTE format(
            'ALTER TABLE psy.exam_chunks ADD COLUMN IF NOT EXISTS embedding_vec %I.vector(1024)',
            v_schema
        );
    END IF;
END;
$do$;

-- ---------------------------------------------------------------------------
-- 5. exam_jobs: очередь подготовки набора (psy.jobs не подходит: lecture_id NOT NULL)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_set_id uuid NOT NULL REFERENCES psy.exam_sets (id) ON DELETE CASCADE,
    step text NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    idempotency_key text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    error text,
    -- без ссылок: источники читаются из exam_sets / exam_sources
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_jobs_idempotency_key_key UNIQUE (idempotency_key),
    CONSTRAINT exam_jobs_step_check CHECK (step IN ('parse', 'embed', 'generate', 'finalize')),
    CONSTRAINT exam_jobs_status_check CHECK (status IN ('queued', 'running', 'done', 'failed')),
    CONSTRAINT exam_jobs_attempts_check CHECK (attempts >= 0),
    CONSTRAINT exam_jobs_payload_object_check CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS exam_jobs_open_idx
    ON psy.exam_jobs (status, step, created_at)
    WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS exam_jobs_exam_set_id_idx
    ON psy.exam_jobs (exam_set_id);

COMMENT ON TABLE psy.exam_jobs IS
    'Очередь подготовки набора: parse -> embed -> generate (-> finalize). Своя очередь, не общая очередь лекций.';

-- ---------------------------------------------------------------------------
-- 6. exam_intake_sessions: состояние диалога /exam (отдельно от intake_sessions)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_intake_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES psy.users (id) ON DELETE CASCADE,
    step text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- идемпотентность входящих событий канала
    last_event_id text,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 minutes'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_intake_sessions_user_id_key UNIQUE (user_id),
    CONSTRAINT exam_intake_sessions_step_check CHECK (
        step IN ('pick_course', 'await_list', 'confirm_list', 'await_sources', 'confirm_prepare', 'pick_action')
    ),
    CONSTRAINT exam_intake_sessions_data_object_check CHECK (jsonb_typeof(data) = 'object')
);

COMMENT ON TABLE psy.exam_intake_sessions IS
    'Диалог /exam: одна сессия на пользователя, новый /exam перезаписывает.';

DROP TRIGGER IF EXISTS exam_intake_sessions_set_updated_at ON psy.exam_intake_sessions;
CREATE TRIGGER exam_intake_sessions_set_updated_at
    BEFORE UPDATE ON psy.exam_intake_sessions
    FOR EACH ROW
    EXECUTE FUNCTION psy.set_updated_at();

-- ---------------------------------------------------------------------------
-- 7. exam_sessions: тренировка по готовому набору
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES psy.users (id),
    exam_set_id uuid NOT NULL REFERENCES psy.exam_sets (id) ON DELETE CASCADE,
    mode text NOT NULL DEFAULT 'choose',
    status text NOT NULL DEFAULT 'active',
    cursor integer NOT NULL DEFAULT 0,
    score_correct integer NOT NULL DEFAULT 0,
    score_total integer NOT NULL DEFAULT 0,
    -- сколько раз за сессию использована «проверка ответа» (месячный лимит — в exam_check_usage)
    check_answer_used integer NOT NULL DEFAULT 0,
    channel text,
    external_chat_id text,
    last_callback_id text,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_sessions_mode_check CHECK (mode IN ('choose', 'own_words')),
    CONSTRAINT exam_sessions_status_check CHECK (
        status IN ('active', 'awaiting_rating', 'awaiting_next', 'done', 'stopped')
    ),
    CONSTRAINT exam_sessions_cursor_check CHECK (cursor >= 0),
    CONSTRAINT exam_sessions_scores_check CHECK (
        score_correct >= 0 AND score_total >= 0 AND score_correct <= score_total
    ),
    CONSTRAINT exam_sessions_check_answer_used_check CHECK (check_answer_used >= 0),
    CONSTRAINT exam_sessions_channel_check CHECK (channel IS NULL OR channel ~ '^[a-z][a-z0-9_]{1,15}$')
);

-- не больше одной открытой тренировки на пользователя
CREATE UNIQUE INDEX IF NOT EXISTS exam_sessions_one_open_per_user
    ON psy.exam_sessions (user_id)
    WHERE status IN ('active', 'awaiting_rating', 'awaiting_next');

CREATE INDEX IF NOT EXISTS exam_sessions_user_id_started_idx
    ON psy.exam_sessions (user_id, started_at DESC);

COMMENT ON TABLE psy.exam_sessions IS
    'Тренировка по набору: режим choose/own_words, курсор, счёт. Канал оценки карточки не зашит в схему (channel text).';

DROP TRIGGER IF EXISTS exam_sessions_set_updated_at ON psy.exam_sessions;
CREATE TRIGGER exam_sessions_set_updated_at
    BEFORE UPDATE ON psy.exam_sessions
    FOR EACH ROW
    EXECUTE FUNCTION psy.set_updated_at();

-- ---------------------------------------------------------------------------
-- 8. exam_cards / exam_reviews: те же поля FSRS, что у psy.cards / psy.reviews
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_cards (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES psy.users (id),
    exam_item_id uuid NOT NULL REFERENCES psy.exam_items (id) ON DELETE CASCADE,
    state smallint NOT NULL DEFAULT 0,
    stability double precision,
    difficulty double precision,
    due timestamptz NOT NULL DEFAULT now(),
    last_review_at timestamptz,
    reps integer NOT NULL DEFAULT 0,
    lapses integer NOT NULL DEFAULT 0,
    elapsed_days double precision,
    scheduled_days double precision,
    CONSTRAINT exam_cards_user_item_key UNIQUE (user_id, exam_item_id),
    CONSTRAINT exam_cards_state_check CHECK (state IN (0, 1, 2, 3)),
    CONSTRAINT exam_cards_reps_check CHECK (reps >= 0 AND lapses >= 0)
);

CREATE INDEX IF NOT EXISTS exam_cards_user_id_due_idx
    ON psy.exam_cards (user_id, due);

CREATE INDEX IF NOT EXISTS exam_cards_exam_item_id_idx
    ON psy.exam_cards (exam_item_id);

COMMENT ON TABLE psy.exam_cards IS
    'Карточки FSRS по вопросам набора; отдельно от psy.cards, чтобы утренний квиз не менялся.';

CREATE TABLE IF NOT EXISTS psy.exam_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    card_id uuid NOT NULL REFERENCES psy.exam_cards (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES psy.users (id),
    rating smallint NOT NULL,
    correct boolean NOT NULL,
    chosen_choice char(1),
    -- без жёсткого списка: голосовой канал фазы 2 добавится строками, без миграции
    channel text NOT NULL DEFAULT 'telegram',
    reviewed_at timestamptz NOT NULL DEFAULT now(),
    check_answer_used boolean NOT NULL DEFAULT false,
    response_ms integer,
    session_id uuid REFERENCES psy.exam_sessions (id) ON DELETE SET NULL,
    CONSTRAINT exam_reviews_rating_check CHECK (rating BETWEEN 1 AND 4),
    CONSTRAINT exam_reviews_chosen_choice_check CHECK (
        chosen_choice IS NULL OR chosen_choice IN ('A', 'B', 'C', 'D')
    ),
    CONSTRAINT exam_reviews_channel_check CHECK (channel ~ '^[a-z][a-z0-9_]{1,15}$'),
    CONSTRAINT exam_reviews_response_ms_check CHECK (response_ms IS NULL OR response_ms >= 0)
);

CREATE INDEX IF NOT EXISTS exam_reviews_card_id_reviewed_at_idx
    ON psy.exam_reviews (card_id, reviewed_at);

CREATE INDEX IF NOT EXISTS exam_reviews_user_id_reviewed_at_idx
    ON psy.exam_reviews (user_id, reviewed_at);

COMMENT ON TABLE psy.exam_reviews IS
    'Оценки карточек экзамена (1-4), как psy.reviews; check_answer_used = оценка после проверки ответа моделью.';

-- ---------------------------------------------------------------------------
-- 9. exam_check_usage: месячный счётчик «проверок ответа» (месяц — по Москве)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_check_usage (
    user_id uuid NOT NULL REFERENCES psy.users (id) ON DELETE CASCADE,
    -- первое число месяца по Москве
    month_start date NOT NULL,
    used integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month_start),
    CONSTRAINT exam_check_usage_used_check CHECK (used >= 0)
);

COMMENT ON TABLE psy.exam_check_usage IS
    'Сколько «проверок ответа» пользователь использовал в календарном месяце по Москве; лимит — psy.exam_check_answer_limit().';

-- ---------------------------------------------------------------------------
-- 10. quota_grants: гранты на подготовку набора без списания квоты
--     Данных нет: выдавать только через psy.grant_exam_quota (проверяет is_system_admin).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.quota_grants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES psy.users (id),
    course_id uuid NOT NULL REFERENCES psy.courses (id),
    kind text NOT NULL DEFAULT 'exam_set',
    granted_by uuid NOT NULL REFERENCES psy.users (id),
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT quota_grants_user_course_kind_key UNIQUE (user_id, course_id, kind),
    CONSTRAINT quota_grants_kind_check CHECK (kind ~ '^[a-z][a-z0-9_]{1,31}$')
);

COMMENT ON TABLE psy.quota_grants IS
    'Гранты: пользователь готовит наборы экзамена по курсу без списания квоты. granted_by — только системный администратор (триггер).';

CREATE OR REPLACE FUNCTION psy.quota_grants_require_admin()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
    IF NEW.granted_by IS NULL OR NOT EXISTS (
        SELECT 1 FROM psy.users u WHERE u.id = NEW.granted_by AND u.is_system_admin
    ) THEN
        RAISE EXCEPTION 'quota_grants: granted_by must be a system admin' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS quota_grants_require_admin ON psy.quota_grants;
CREATE TRIGGER quota_grants_require_admin
    BEFORE INSERT OR UPDATE OF granted_by ON psy.quota_grants
    FOR EACH ROW
    EXECUTE FUNCTION psy.quota_grants_require_admin();

-- ---------------------------------------------------------------------------
-- 11. quota_ledger: строки экзамена
--     Не трогаем quota_ledger_request_reason_key (0008 ссылается на него в ON CONFLICT ON CONSTRAINT):
--     у exam_done/exam_refund request_id = NULL, NULL в UNIQUE не конфликтуют.
-- ---------------------------------------------------------------------------

ALTER TABLE psy.quota_ledger
    ADD COLUMN IF NOT EXISTS exam_set_id uuid REFERENCES psy.exam_sets (id);

ALTER TABLE psy.quota_ledger
    DROP CONSTRAINT IF EXISTS quota_ledger_reason_check;
ALTER TABLE psy.quota_ledger
    ADD CONSTRAINT quota_ledger_reason_check CHECK (
        reason IN ('lecture_done', 'refund', 'admin_adjust', 'exam_done', 'exam_refund')
    );

ALTER TABLE psy.quota_ledger
    DROP CONSTRAINT IF EXISTS quota_ledger_delta_check;
ALTER TABLE psy.quota_ledger
    ADD CONSTRAINT quota_ledger_delta_check CHECK (
        (reason = 'lecture_done' AND delta = 1)
        OR (reason = 'refund' AND delta = -1)
        OR (reason = 'exam_done' AND delta = 1)
        OR (reason = 'exam_refund' AND delta = -1)
        OR (reason = 'admin_adjust' AND delta <> 0)
    );

ALTER TABLE psy.quota_ledger
    DROP CONSTRAINT IF EXISTS quota_ledger_request_required_check;
ALTER TABLE psy.quota_ledger
    ADD CONSTRAINT quota_ledger_request_required_check CHECK (
        request_id IS NOT NULL OR exam_set_id IS NOT NULL OR reason = 'admin_adjust'
    );

-- лекционные причины не несут exam_set_id, экзаменационные — только его
ALTER TABLE psy.quota_ledger
    DROP CONSTRAINT IF EXISTS quota_ledger_subject_check;
ALTER TABLE psy.quota_ledger
    ADD CONSTRAINT quota_ledger_subject_check CHECK (
        (reason IN ('lecture_done', 'refund') AND exam_set_id IS NULL)
        OR (reason IN ('exam_done', 'exam_refund') AND exam_set_id IS NOT NULL AND request_id IS NULL)
        OR reason = 'admin_adjust'
    );

-- идемпотентное списание/возврат по набору
CREATE UNIQUE INDEX IF NOT EXISTS quota_ledger_exam_set_reason_key
    ON psy.quota_ledger (exam_set_id, reason)
    WHERE exam_set_id IS NOT NULL;

COMMENT ON COLUMN psy.quota_ledger.exam_set_id IS
    'Набор экзамена для exam_done (+1) / exam_refund (-1); у лекционных строк NULL.';

-- ---------------------------------------------------------------------------
-- 12. outbox и llm_usage
-- ---------------------------------------------------------------------------

ALTER TABLE psy.outbox
    DROP CONSTRAINT IF EXISTS outbox_kind_check;
ALTER TABLE psy.outbox
    ADD CONSTRAINT outbox_kind_check CHECK (
        kind IN ('request_done', 'request_failed', 'request_expired', 'exam_ready', 'exam_failed')
    );

ALTER TABLE psy.llm_usage
    ADD COLUMN IF NOT EXISTS exam_set_id uuid REFERENCES psy.exam_sets (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS llm_usage_exam_set_id_idx
    ON psy.llm_usage (exam_set_id)
    WHERE exam_set_id IS NOT NULL;

COMMENT ON COLUMN psy.llm_usage.exam_set_id IS
    'Набор экзамена, ради которого сделан вызов (журнал токенов и стоимость набора).';

-- ---------------------------------------------------------------------------
-- 13. Функции квоты и грантов
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION psy.has_exam_quota_grant(p_user_id uuid, p_course_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $fn$
    SELECT EXISTS (
        SELECT 1
        FROM psy.quota_grants g
        WHERE g.user_id = p_user_id
          AND g.course_id = p_course_id
          AND g.kind = 'exam_set'
    );
$fn$;

COMMENT ON FUNCTION psy.has_exam_quota_grant(uuid, uuid) IS
    'true, если у пользователя есть грант exam_set на курс: набор готовится без списания квоты.';

-- grant_exam_quota: единственный штатный путь выдачи; триггер quota_grants_require_admin держит то же правило.
CREATE OR REPLACE FUNCTION psy.grant_exam_quota(
    p_admin_user_id uuid,
    p_user_id uuid,
    p_course_id uuid,
    p_note text DEFAULT NULL
)
RETURNS TABLE (ok boolean, reason text, grant_id uuid)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    v_id uuid;
BEGIN
    IF p_admin_user_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM psy.users u WHERE u.id = p_admin_user_id AND u.is_system_admin
    ) THEN
        ok := false; reason := 'not_admin'; grant_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    IF p_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM psy.users u WHERE u.id = p_user_id) THEN
        ok := false; reason := 'bad_user'; grant_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    IF p_course_id IS NULL OR NOT EXISTS (SELECT 1 FROM psy.courses c WHERE c.id = p_course_id) THEN
        ok := false; reason := 'bad_course'; grant_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    INSERT INTO psy.quota_grants (user_id, course_id, kind, granted_by, note)
    VALUES (p_user_id, p_course_id, 'exam_set', p_admin_user_id, NULLIF(left(COALESCE(p_note, ''), 200), ''))
    ON CONFLICT ON CONSTRAINT quota_grants_user_course_kind_key DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        SELECT g.id INTO v_id
        FROM psy.quota_grants g
        WHERE g.user_id = p_user_id AND g.course_id = p_course_id AND g.kind = 'exam_set';
        ok := true; reason := 'already_granted'; grant_id := v_id;
    ELSE
        ok := true; reason := NULL; grant_id := v_id;
    END IF;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.grant_exam_quota(uuid, uuid, uuid, text) IS
    'Выдаёт грант exam_set (идемпотентно). reason при отказе: not_admin | bad_user | bad_course; already_granted при повторе.';

-- ---------------------------------------------------------------------------
-- 14. Лимит «проверок ответа»: 200 в календарный месяц по Москве
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION psy.exam_check_answer_limit()
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT 200;
$fn$;

COMMENT ON FUNCTION psy.exam_check_answer_limit() IS
    'Месячный лимит «проверок ответа» на пользователя (200).';

CREATE OR REPLACE FUNCTION psy.exam_check_answer_quota(p_user_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
AS $fn$
    SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM psy.users u WHERE u.id = p_user_id) THEN 0
        ELSE GREATEST(
            psy.exam_check_answer_limit() - COALESCE((
                SELECT cu.used
                FROM psy.exam_check_usage cu
                WHERE cu.user_id = p_user_id
                  AND cu.month_start = date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date
            ), 0),
            0
        )
    END;
$fn$;

COMMENT ON FUNCTION psy.exam_check_answer_quota(uuid) IS
    'Сколько «проверок ответа» осталось в текущем месяце (по Москве). Неизвестный пользователь = 0.';

-- consume: атомарно, без гонок (UPSERT с условием used < лимит).
CREATE OR REPLACE FUNCTION psy.consume_exam_check_answer(p_user_id uuid)
RETURNS TABLE (ok boolean, remaining integer)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    v_limit integer := psy.exam_check_answer_limit();
    v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date;
    v_used integer;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM psy.users u WHERE u.id = p_user_id) THEN
        ok := false; remaining := 0;
        RETURN NEXT;
        RETURN;
    END IF;

    INSERT INTO psy.exam_check_usage AS cu (user_id, month_start, used)
    VALUES (p_user_id, v_month, 1)
    ON CONFLICT (user_id, month_start) DO UPDATE
    SET used = cu.used + 1, updated_at = now()
    WHERE cu.used < v_limit
    RETURNING cu.used INTO v_used;

    IF v_used IS NULL THEN
        ok := false; remaining := 0;
    ELSE
        ok := true; remaining := GREATEST(v_limit - v_used, 0);
    END IF;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.consume_exam_check_answer(uuid) IS
    'Списывает одну «проверку ответа» за текущий месяц (по Москве); ok = false, если лимит исчерпан.';

-- ---------------------------------------------------------------------------
-- 15. Жизненный цикл набора
-- ---------------------------------------------------------------------------

-- create_exam_set: набор collecting + вопросы из p_questions [{ordinal, text}].
-- Курс должен быть в workspace пользователя или у пользователя членство (course_members).
-- Прежний черновик пользователя закрывается как failed/superseded (без уведомления).
CREATE OR REPLACE FUNCTION psy.create_exam_set(
    p_user_id uuid,
    p_channel text,
    p_course_id uuid,
    p_source_kind text,
    p_source jsonb,
    p_questions jsonb,
    p_title text
)
RETURNS TABLE (ok boolean, reason text, exam_set_id uuid)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    v_ws uuid;
    v_id uuid;
    v_title text;
    v_source jsonb;
    v_basis text;
    v_hash text;
    v_count integer;
BEGIN
    v_source := COALESCE(p_source, '{}'::jsonb);

    -- до 150 вопросов, до 1000 символов в вопросе (как в разборе списка)
    IF p_user_id IS NULL
       OR p_channel IS NULL OR p_channel !~ '^[a-z][a-z0-9_]{1,15}$'
       OR p_source_kind IS NULL OR p_source_kind !~ '^[a-z][a-z0-9_]{1,31}$'
       OR jsonb_typeof(v_source) <> 'object'
       OR p_questions IS NULL OR jsonb_typeof(p_questions) <> 'array'
       OR jsonb_array_length(p_questions) NOT BETWEEN 1 AND 150 THEN
        ok := false; reason := 'bad_input'; exam_set_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_questions) AS e(v)
        WHERE jsonb_typeof(e.v) <> 'object'
           OR jsonb_typeof(e.v -> 'ordinal') IS DISTINCT FROM 'number'
           OR (e.v ->> 'ordinal') !~ '^[1-9][0-9]{0,3}$'
           OR jsonb_typeof(e.v -> 'text') IS DISTINCT FROM 'string'
           OR btrim(e.v ->> 'text') = ''
           OR char_length(e.v ->> 'text') > 1000
    ) THEN
        ok := false; reason := 'bad_input'; exam_set_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT count(*) INTO v_count FROM jsonb_array_elements(p_questions);
    IF (
        SELECT count(DISTINCT (e.v ->> 'ordinal')::integer)
        FROM jsonb_array_elements(p_questions) AS e(v)
    ) <> v_count THEN
        ok := false; reason := 'bad_input'; exam_set_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT w.id INTO v_ws FROM psy.workspaces w WHERE w.owner_user_id = p_user_id;
    IF v_ws IS NULL THEN
        ok := false; reason := 'no_workspace'; exam_set_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    -- сериализуем наборы одного пользователя
    PERFORM 1 FROM psy.workspaces w WHERE w.id = v_ws FOR UPDATE;

    IF NOT EXISTS (
        SELECT 1
        FROM psy.courses c
        WHERE c.id = p_course_id
          AND (
              c.workspace_id = v_ws
              OR EXISTS (
                  SELECT 1 FROM psy.course_members m
                  WHERE m.course_id = c.id AND m.user_id = p_user_id
              )
          )
    ) THEN
        ok := false; reason := 'bad_course'; exam_set_id := NULL;
        RETURN NEXT;
        RETURN;
    END IF;

    v_title := NULLIF(btrim(left(COALESCE(p_title, ''), 200)), '');

    v_basis := COALESCE(NULLIF(v_source ->> 'canonical', ''), NULLIF(v_source ->> 'url', ''), p_questions::text);
    v_hash := encode(sha256(convert_to(v_basis, 'UTF8')), 'hex');

    UPDATE psy.exam_sets x
    SET status = 'failed', error_code = 'superseded', finished_at = now()
    WHERE x.user_id = p_user_id AND x.status = 'collecting';

    INSERT INTO psy.exam_sets (
        user_id, workspace_id, course_id, channel, status, source_kind, source, source_hash, title, item_count
    )
    VALUES (
        p_user_id, v_ws, p_course_id, p_channel, 'collecting', p_source_kind, v_source, v_hash, v_title, v_count
    )
    RETURNING id INTO v_id;

    INSERT INTO psy.exam_items (exam_set_id, ordinal, question_text)
    SELECT v_id, (e.v ->> 'ordinal')::integer, btrim(e.v ->> 'text')
    FROM jsonb_array_elements(p_questions) AS e(v);

    ok := true; reason := NULL; exam_set_id := v_id;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.create_exam_set(uuid, text, uuid, text, jsonb, jsonb, text) IS
    'Создаёт набор collecting + вопросы [{ordinal,text}]. reason при отказе: bad_input | no_workspace | bad_course.';

-- confirm_exam_set: collecting -> preparing, ставит parse/embed/generate. Квоту НЕ списывает.
CREATE OR REPLACE FUNCTION psy.confirm_exam_set(
    p_exam_set_id uuid,
    p_user_id uuid,
    p_monthly_budget_usd numeric DEFAULT 5,
    p_stop_ratio numeric DEFAULT 0.8,
    p_set_cap_usd numeric DEFAULT 0.20
)
RETURNS TABLE (ok boolean, reason text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    s psy.exam_sets%ROWTYPE;
    v_remaining integer;
    v_month_start timestamptz;
    v_spent numeric;
    v_items integer;
BEGIN
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = p_exam_set_id;
    IF NOT FOUND THEN
        ok := false; reason := 'bad_state';
        RETURN NEXT;
        RETURN;
    END IF;
    IF s.user_id <> p_user_id THEN
        ok := false; reason := 'not_owner';
        RETURN NEXT;
        RETURN;
    END IF;

    -- сначала workspace, потом набор: единый порядок блокировок с finalize_exam_set
    PERFORM 1 FROM psy.workspaces w WHERE w.id = s.workspace_id FOR UPDATE;
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = p_exam_set_id FOR UPDATE;

    IF s.status <> 'collecting' THEN
        ok := false; reason := 'bad_state';
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT count(*) INTO v_items FROM psy.exam_items i WHERE i.exam_set_id = s.id;
    IF v_items = 0 THEN
        ok := false; reason := 'empty_set';
        RETURN NEXT;
        RETURN;
    END IF;

    -- квота (NULL = безлимит) либо грант на курс
    v_remaining := psy.workspace_quota_remaining(s.workspace_id);
    IF v_remaining IS NOT NULL AND v_remaining <= 0
       AND NOT psy.has_exam_quota_grant(s.user_id, s.course_id) THEN
        ok := false; reason := 'no_quota';
        RETURN NEXT;
        RETURN;
    END IF;

    IF EXISTS (
        SELECT 1 FROM psy.exam_sets x
        WHERE x.user_id = s.user_id AND x.status = 'preparing' AND x.id <> s.id
    ) THEN
        ok := false; reason := 'busy_user';
        RETURN NEXT;
        RETURN;
    END IF;

    -- месяц по Москве; стоп при расходе >= бюджет * доля
    IF p_monthly_budget_usd IS NOT NULL THEN
        v_month_start := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow';
        SELECT COALESCE(SUM(lu.cost_usd), 0) INTO v_spent
        FROM psy.llm_usage lu
        WHERE lu.created_at >= v_month_start;
        IF v_spent >= p_monthly_budget_usd * COALESCE(p_stop_ratio, 0.8) THEN
            ok := false; reason := 'budget_stop';
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;

    IF p_set_cap_usd IS NOT NULL AND s.estimated_cost_usd IS NOT NULL
       AND s.estimated_cost_usd > p_set_cap_usd THEN
        ok := false; reason := 'set_cap';
        RETURN NEXT;
        RETURN;
    END IF;

    BEGIN
        UPDATE psy.exam_sets x
        SET status = 'preparing',
            confirmed_at = now(),
            item_count = v_items,
            error_code = NULL,
            error_detail = NULL
        WHERE x.id = s.id;

        -- created_at по возрастанию шагов, чтобы порядок parse -> embed -> generate был однозначным
        INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload, created_at)
        SELECT
            s.id,
            st.step,
            'queued',
            'exam_' || st.step || ':' || s.id::text,
            jsonb_build_object('exam_set_id', s.id, 'set_cap_usd', p_set_cap_usd),
            clock_timestamp() + st.n * interval '1 millisecond'
        FROM (VALUES (1, 'parse'), (2, 'embed'), (3, 'generate')) AS st(n, step)
        ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO NOTHING;
    EXCEPTION
        WHEN unique_violation THEN
            -- exam_sets_one_preparing_per_user: параллельное подтверждение другого набора
            ok := false; reason := 'busy_user';
            RETURN NEXT;
            RETURN;
    END;

    ok := true; reason := NULL;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.confirm_exam_set(uuid, uuid, numeric, numeric, numeric) IS
    'collecting -> preparing, jobs parse/embed/generate; квоту не списывает. reason при отказе: bad_state | not_owner | empty_set | no_quota | busy_user | budget_stop | set_cap.';

-- finalize_exam_set: preparing -> ready. Квота списывается здесь и только здесь (exam_done +1),
-- кроме случая с грантом. Повторный вызов безопасен.
CREATE OR REPLACE FUNCTION psy.finalize_exam_set(p_exam_set_id uuid)
RETURNS TABLE (ok boolean, reason text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    s psy.exam_sets%ROWTYPE;
    v_ws uuid;
    v_grant boolean;
    v_items integer;
    v_open integer;
    v_cost numeric;
BEGIN
    SELECT x.workspace_id INTO v_ws FROM psy.exam_sets x WHERE x.id = p_exam_set_id;
    IF v_ws IS NULL THEN
        ok := false; reason := 'not_found';
        RETURN NEXT;
        RETURN;
    END IF;

    -- порядок блокировок как в confirm_exam_set: workspace, затем набор
    PERFORM 1 FROM psy.workspaces w WHERE w.id = v_ws FOR UPDATE;
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = p_exam_set_id FOR UPDATE;

    IF s.status = 'ready' THEN
        ok := true; reason := 'already_ready';
        RETURN NEXT;
        RETURN;
    END IF;
    IF s.status <> 'preparing' THEN
        ok := false; reason := 'bad_state';
        RETURN NEXT;
        RETURN;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM psy.exam_jobs j
        WHERE j.exam_set_id = s.id AND j.step = 'generate' AND j.status = 'done'
    ) THEN
        ok := false; reason := 'not_ready';
        RETURN NEXT;
        RETURN;
    END IF;

    -- готовность вопроса = непустой эталон (блок A-D необязателен: без него вопрос идёт «своими словами»)
    SELECT count(*), count(*) FILTER (WHERE i.etalon IS NULL OR btrim(i.etalon) = '')
    INTO v_items, v_open
    FROM psy.exam_items i
    WHERE i.exam_set_id = s.id;
    IF v_items = 0 OR v_open > 0 THEN
        ok := false; reason := 'not_ready';
        RETURN NEXT;
        RETURN;
    END IF;

    v_grant := psy.has_exam_quota_grant(s.user_id, s.course_id);

    IF NOT v_grant THEN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason)
        VALUES (s.workspace_id, s.id, 1, 'exam_done')
        ON CONFLICT (exam_set_id, reason) WHERE exam_set_id IS NOT NULL DO NOTHING;
    END IF;

    SELECT COALESCE(SUM(lu.cost_usd), 0) INTO v_cost
    FROM psy.llm_usage lu
    WHERE lu.exam_set_id = s.id;

    UPDATE psy.exam_sets x
    SET status = 'ready',
        quota_charged = NOT v_grant,
        item_count = v_items,
        actual_cost_usd = v_cost,
        error_code = NULL,
        error_detail = NULL,
        finished_at = now()
    WHERE x.id = s.id;

    INSERT INTO psy.outbox (user_id, kind, payload, dedupe_key)
    VALUES (
        s.user_id,
        'exam_ready',
        jsonb_build_object(
            'exam_set_id', s.id,
            'course_id', s.course_id,
            'channel', s.channel,
            'title', s.title,
            'item_count', v_items,
            'quota_charged', NOT v_grant,
            'quota_remaining', psy.workspace_quota_remaining(s.workspace_id)
        ),
        'exam_ready:' || s.id::text
    )
    ON CONFLICT ON CONSTRAINT outbox_dedupe_key_key DO NOTHING;

    ok := true; reason := NULL;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.finalize_exam_set(uuid) IS
    'preparing -> ready: все вопросы с эталоном и job generate done. Списывает exam_done +1 один раз (UNIQUE exam_set_id+reason), при гранте — не списывает. Пишет outbox exam_ready. reason: already_ready (повтор) | not_found | bad_state | not_ready.';

-- fail_exam_set: провал подготовки; квота не списывается.
CREATE OR REPLACE FUNCTION psy.fail_exam_set(
    p_exam_set_id uuid,
    p_error_code text,
    p_error_detail text DEFAULT NULL
)
RETURNS TABLE (ok boolean, reason text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    s psy.exam_sets%ROWTYPE;
    v_code text;
    v_cost numeric;
BEGIN
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = p_exam_set_id FOR UPDATE;
    IF NOT FOUND THEN
        ok := false; reason := 'not_found';
        RETURN NEXT;
        RETURN;
    END IF;
    IF s.status = 'failed' THEN
        ok := true; reason := 'already_failed';
        RETURN NEXT;
        RETURN;
    END IF;
    IF s.status = 'ready' THEN
        ok := false; reason := 'bad_state';
        RETURN NEXT;
        RETURN;
    END IF;

    v_code := CASE
        WHEN p_error_code IS NOT NULL AND p_error_code ~ '^[a-z][a-z0-9_]{1,39}$' THEN p_error_code
        ELSE 'internal'
    END;

    SELECT COALESCE(SUM(lu.cost_usd), 0) INTO v_cost
    FROM psy.llm_usage lu
    WHERE lu.exam_set_id = s.id;

    UPDATE psy.exam_sets x
    SET status = 'failed',
        error_code = v_code,
        error_detail = NULLIF(left(regexp_replace(COALESCE(p_error_detail, ''), 'https?://[^[:space:]]+', '[url]', 'gi'), 300), ''),
        actual_cost_usd = v_cost,
        quota_charged = false,
        finished_at = now()
    WHERE x.id = s.id;

    -- конвейер не должен тратить бюджет на проваленный набор
    UPDATE psy.exam_jobs j
    SET status = 'failed', error = 'set_failed', finished_at = now()
    WHERE j.exam_set_id = s.id AND j.status IN ('queued', 'running');

    INSERT INTO psy.outbox (user_id, kind, payload, dedupe_key)
    VALUES (
        s.user_id,
        'exam_failed',
        jsonb_build_object(
            'exam_set_id', s.id,
            'course_id', s.course_id,
            'channel', s.channel,
            'error_code', v_code
        ),
        'exam_failed:' || s.id::text
    )
    ON CONFLICT ON CONSTRAINT outbox_dedupe_key_key DO NOTHING;

    ok := true; reason := NULL;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.fail_exam_set(uuid, text, text) IS
    'collecting|preparing -> failed; квоту не списывает, снимает хвосты exam_jobs, пишет outbox exam_failed. reason: already_failed (повтор) | not_found | bad_state (набор уже ready).';

-- ---------------------------------------------------------------------------
-- 16. Поиск по базе знаний набора
-- ---------------------------------------------------------------------------

-- Косинусное сходство float4[]: путь без расширения vector.
CREATE OR REPLACE FUNCTION psy.exam_cosine_f4(p_a float4[], p_b float4[])
RETURNS double precision
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $fn$
    SELECT CASE
        WHEN p_a IS NULL OR p_b IS NULL
             OR cardinality(p_a) = 0 OR cardinality(p_a) <> cardinality(p_b) THEN NULL
        ELSE (
            SELECT CASE WHEN s.na = 0 OR s.nb = 0 THEN NULL ELSE s.dot / sqrt(s.na * s.nb) END
            FROM (
                SELECT
                    sum(t.x::float8 * t.y::float8) AS dot,
                    sum(t.x::float8 * t.x::float8) AS na,
                    sum(t.y::float8 * t.y::float8) AS nb
                FROM unnest(p_a, p_b) AS t(x, y)
            ) s
        )
    END;
$fn$;

COMMENT ON FUNCTION psy.exam_cosine_f4(float4[], float4[]) IS
    'Косинусное сходство двух float4[] одинаковой длины; NULL при нулевом векторе или разной длине.';

-- Синхронизация embedding -> embedding_vec (только если колонка vector есть).
-- SECURITY DEFINER: приведение к vector выполняет владелец миграции, роль n8n типа не касается.
CREATE OR REPLACE FUNCTION psy.exam_chunks_sync_embedding_vec()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = psy, pg_catalog
AS $fn$
DECLARE
    v_schema text;
BEGIN
    SELECT tn.nspname INTO v_schema
    FROM pg_attribute a
    JOIN pg_type t ON t.oid = a.atttypid
    JOIN pg_namespace tn ON tn.oid = t.typnamespace
    WHERE a.attrelid = 'psy.exam_chunks'::regclass
      AND a.attname = 'embedding_vec'
      AND a.attnum > 0
      AND NOT a.attisdropped;

    IF v_schema IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.embedding IS NULL OR cardinality(NEW.embedding) <> 1024 THEN
        NEW.embedding_vec := NULL;
    ELSE
        EXECUTE format('SELECT ($1)::%I.vector(1024)', v_schema)
            INTO NEW.embedding_vec
            USING NEW.embedding;
    END IF;
    RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS exam_chunks_sync_embedding_vec ON psy.exam_chunks;
CREATE TRIGGER exam_chunks_sync_embedding_vec
    BEFORE INSERT OR UPDATE OF embedding ON psy.exam_chunks
    FOR EACH ROW
    EXECUTE FUNCTION psy.exam_chunks_sync_embedding_vec();

-- match_exam_chunks: top-N фрагментов набора.
--   1) есть embedding_vec и запрос размерности 1024 -> косинус оператором vector;
--   2) иначе (или если там пусто) -> косинус float4[] (psy.exam_cosine_f4);
--   3) эмбеддинга нет -> tsvector по p_query_text (слова запроса через ИЛИ), ранг ts_rank.
-- SECURITY DEFINER: тип и оператор vector исполняет владелец; сессия psy_n8n к схеме расширений не обращается.
CREATE OR REPLACE FUNCTION psy.match_exam_chunks(
    p_exam_set_id uuid,
    p_query_embedding float4[] DEFAULT NULL,
    p_query_text text DEFAULT NULL,
    p_limit integer DEFAULT 3
)
RETURNS TABLE (chunk_id uuid, text text, score double precision)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = psy, pg_catalog
AS $fn$
#variable_conflict use_column
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 3), 1), 20);
    v_vec_schema text;
    v_q tsquery;
BEGIN
    IF p_exam_set_id IS NULL THEN
        RETURN;
    END IF;

    IF p_query_embedding IS NOT NULL AND cardinality(p_query_embedding) = 1024 THEN
        SELECT tn.nspname INTO v_vec_schema
        FROM pg_attribute a
        JOIN pg_type t ON t.oid = a.atttypid
        JOIN pg_namespace tn ON tn.oid = t.typnamespace
        WHERE a.attrelid = 'psy.exam_chunks'::regclass
          AND a.attname = 'embedding_vec'
          AND a.attnum > 0
          AND NOT a.attisdropped;

        IF v_vec_schema IS NOT NULL THEN
            RETURN QUERY EXECUTE format(
                $q$
                SELECT c.id, c."text", (1 - (c.embedding_vec OPERATOR(%1$I.<=>) ($2)::%1$I.vector(1024)))::double precision
                FROM psy.exam_chunks c
                WHERE c.exam_set_id = $1 AND c.embedding_vec IS NOT NULL
                ORDER BY c.embedding_vec OPERATOR(%1$I.<=>) ($2)::%1$I.vector(1024)
                LIMIT $3
                $q$,
                v_vec_schema
            )
            USING p_exam_set_id, p_query_embedding, v_limit;
            IF FOUND THEN
                RETURN;
            END IF;
        END IF;

        RETURN QUERY
        SELECT r.id, r."text", r.sc
        FROM (
            SELECT c.id, c."text", psy.exam_cosine_f4(c.embedding, p_query_embedding) AS sc
            FROM psy.exam_chunks c
            WHERE c.exam_set_id = p_exam_set_id AND c.embedding IS NOT NULL
        ) r
        WHERE r.sc IS NOT NULL
        ORDER BY r.sc DESC
        LIMIT v_limit;
        IF FOUND THEN
            RETURN;
        END IF;
    END IF;

    IF NULLIF(btrim(COALESCE(p_query_text, '')), '') IS NOT NULL THEN
        v_q := plainto_tsquery('russian'::regconfig, p_query_text);
        IF numnode(v_q) > 0 THEN
            -- вопрос длиннее ключевых слов набора: требуем любое слово, ранжируем по ts_rank
            v_q := replace(v_q::text, ' & ', ' | ')::tsquery;
            RETURN QUERY
            SELECT c.id, c."text", ts_rank(c.tsv, v_q)::double precision
            FROM psy.exam_chunks c
            WHERE c.exam_set_id = p_exam_set_id AND c.tsv @@ v_q
            ORDER BY 3 DESC, c.ordinal
            LIMIT v_limit;
        END IF;
    END IF;
END;
$fn$;

COMMENT ON FUNCTION psy.match_exam_chunks(uuid, float4[], text, integer) IS
    'Top-N фрагментов набора (chunk_id, text, score): косинус vector / float4[], без эмбеддинга — tsvector. SECURITY DEFINER, EXECUTE только у psy_n8n.';

-- ---------------------------------------------------------------------------
-- Права роли n8n (как в 0006/0007/0008)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION psy.match_exam_chunks(uuid, float4[], text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION psy.exam_chunks_sync_embedding_vec() FROM PUBLIC;

DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_sets TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_items TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_sources TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_chunks TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_jobs TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_intake_sessions TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_sessions TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_cards TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_reviews TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_check_usage TO psy_n8n;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.quota_grants TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.quota_grants_require_admin() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.has_exam_quota_grant(uuid, uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.grant_exam_quota(uuid, uuid, uuid, text) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_check_answer_limit() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_check_answer_quota(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.consume_exam_check_answer(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.create_exam_set(uuid, text, uuid, text, jsonb, jsonb, text) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.confirm_exam_set(uuid, uuid, numeric, numeric, numeric) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.finalize_exam_set(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.fail_exam_set(uuid, text, text) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_cosine_f4(float4[], float4[]) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.match_exam_chunks(uuid, float4[], text, integer) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
