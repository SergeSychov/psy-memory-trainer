-- psy-memory-trainer / шаг 3c: подробное объяснение к вопросу экзамена (кнопка «Подробнее», prompt exam_detail_v1)
-- Поля detail_* у вопроса, шаг очереди detail (после ready), постановка в очередь на набор и на один вопрос,
-- месячный лимит кликов, outbox kind exam_detail.
--
-- ЧЕРНОВИК: не применять без явного «ок» владельца (прод — отдельное подтверждение).
-- Применять один раз: psql -v ON_ERROR_STOP=1 -f db/migrations/0013_exam_detail.sql
-- Предпосылки: применены 0001..0012. SQL-тест: tests/sql/step3_detail.sql. Статика: n8n/lib/migration_0013.test.js.
--
-- Порядок выкладки (одно окно, каждый шаг — отдельное «да»): 0013 -> psy_12 (шаг detail) -> psy_08 (кнопка).
-- Старый psy_12 после 0013 продолжает работать: без задачи detail набор и тренировка не ломаются.
--
-- Правила файла (как в 0010/0011):
--   * одна транзакция; аддитивно: IF NOT EXISTS / OR REPLACE; данные не удаляются;
--   * текстов вопросов, id, имён, ссылок в файле нет.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. exam_items: подробное объяснение
-- ---------------------------------------------------------------------------

ALTER TABLE psy.exam_items
    ADD COLUMN IF NOT EXISTS detail_text text,
    ADD COLUMN IF NOT EXISTS detail_status text NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS detail_prompt_version text,
    ADD COLUMN IF NOT EXISTS detail_cost_usd numeric(10, 5),
    ADD COLUMN IF NOT EXISTS detail_generated_at timestamptz,
    ADD COLUMN IF NOT EXISTS detail_requested_at timestamptz;

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_detail_status_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_detail_status_check
    CHECK (detail_status IN ('none', 'pending', 'ready', 'failed', 'skipped_budget'));

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_detail_text_len_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_detail_text_len_check
    CHECK (detail_text IS NULL OR char_length(detail_text) <= 4000);

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_detail_cost_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_detail_cost_check
    CHECK (detail_cost_usd IS NULL OR detail_cost_usd >= 0);

CREATE INDEX IF NOT EXISTS exam_items_detail_pending_idx
    ON psy.exam_items (exam_set_id)
    WHERE detail_status IN ('none', 'pending');

COMMENT ON COLUMN psy.exam_items.detail_status IS
    'none | pending (в очереди/генерация) | ready | failed | skipped_budget (гейт бюджета без вызова LLM)';
COMMENT ON COLUMN psy.exam_items.detail_text IS
    'Подробное объяснение (~1 стр. А4), plain text, до 4000 знаков';

-- ---------------------------------------------------------------------------
-- 2. очередь: шаг detail (после ready набора; клик — задача с payload.item_id)
-- ---------------------------------------------------------------------------

ALTER TABLE psy.exam_jobs DROP CONSTRAINT IF EXISTS exam_jobs_step_check;
ALTER TABLE psy.exam_jobs
    ADD CONSTRAINT exam_jobs_step_check
    CHECK (step IN ('parse', 'embed', 'generate', 'review', 'finalize', 'detail'));

COMMENT ON TABLE psy.exam_jobs IS
    'Очередь подготовки набора: parse -> embed -> generate -> review (-> finalize). После ready: detail (предгенерация или payload.item_id по клику).';

-- ---------------------------------------------------------------------------
-- 3. outbox: exam_detail (готовое объяснение пользователю)
-- ---------------------------------------------------------------------------

ALTER TABLE psy.outbox DROP CONSTRAINT IF EXISTS outbox_kind_check;
ALTER TABLE psy.outbox
    ADD CONSTRAINT outbox_kind_check CHECK (
        kind IN ('request_done', 'request_failed', 'request_expired', 'exam_ready', 'exam_failed', 'exam_detail')
    );

-- ---------------------------------------------------------------------------
-- 4. месячный счётчик кликов «Подробнее» (по Москве), лимит 100
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_detail_usage (
    user_id uuid NOT NULL REFERENCES psy.users (id) ON DELETE CASCADE,
    month_start date NOT NULL,
    used integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month_start),
    CONSTRAINT exam_detail_usage_used_check CHECK (used >= 0)
);

COMMENT ON TABLE psy.exam_detail_usage IS
    'Сколько запросов «Подробнее» по клику пользователь сделал в календарном месяце по Москве; лимит — psy.exam_detail_click_limit().';

CREATE OR REPLACE FUNCTION psy.exam_detail_click_limit()
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT 100;
$fn$;

COMMENT ON FUNCTION psy.exam_detail_click_limit() IS
    'Месячный лимит кликов «Подробнее» на пользователя (100).';

CREATE OR REPLACE FUNCTION psy.exam_detail_click_quota(p_user_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
AS $fn$
    SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM psy.users u WHERE u.id = p_user_id) THEN 0
        ELSE GREATEST(
            psy.exam_detail_click_limit() - COALESCE((
                SELECT cu.used
                FROM psy.exam_detail_usage cu
                WHERE cu.user_id = p_user_id
                  AND cu.month_start = date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date
            ), 0),
            0
        )
    END;
$fn$;

COMMENT ON FUNCTION psy.exam_detail_click_quota(uuid) IS
    'Сколько кликов «Подробнее» осталось в текущем месяце (по Москве). Неизвестный пользователь = 0.';

-- ---------------------------------------------------------------------------
-- 5. постановка в очередь: весь набор (после ready) и один вопрос (по клику)
-- ---------------------------------------------------------------------------

-- enqueue_exam_detail: ready-набор -> задача detail на предгенерацию (идемпотентно).
CREATE OR REPLACE FUNCTION psy.enqueue_exam_detail(p_exam_set_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $fn$
DECLARE
    v_n integer;
BEGIN
    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload)
    SELECT s.id, 'detail', 'queued', 'exam_detail:' || s.id::text, jsonb_build_object('exam_set_id', s.id)
    FROM psy.exam_sets s
    WHERE s.id = p_exam_set_id
      AND s.status = 'ready'
      AND EXISTS (
          SELECT 1 FROM psy.exam_items i
          WHERE i.exam_set_id = s.id AND i.detail_status IN ('none', 'failed')
      )
    ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n > 0;
END;
$fn$;

COMMENT ON FUNCTION psy.enqueue_exam_detail(uuid) IS
    'ready + есть вопросы без готового detail -> ставит задачу detail (ключ exam_detail:<set>). Повтор безопасен.';

-- enqueue_exam_detail_item: клик «Подробнее». Идемпотентно при pending; списывает месячный лимит только при новой задаче.
-- reason: ok | not_found | not_owner | limit | already_pending | already_ready | skipped_budget
CREATE OR REPLACE FUNCTION psy.enqueue_exam_detail_item(p_user_id uuid, p_item_id uuid)
RETURNS TABLE (ok boolean, reason text, detail_status text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    i psy.exam_items%ROWTYPE;
    s psy.exam_sets%ROWTYPE;
    v_limit integer := psy.exam_detail_click_limit();
    v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date;
    v_used integer;
    v_n integer;
BEGIN
    SELECT * INTO i FROM psy.exam_items x WHERE x.id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN
        ok := false; reason := 'not_found'; detail_status := NULL;
        RETURN NEXT;
        RETURN;
    END IF;
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = i.exam_set_id;
    IF s.user_id IS DISTINCT FROM p_user_id THEN
        ok := false; reason := 'not_owner'; detail_status := i.detail_status;
        RETURN NEXT;
        RETURN;
    END IF;
    IF i.detail_status = 'ready' AND btrim(COALESCE(i.detail_text, '')) <> '' THEN
        ok := true; reason := 'already_ready'; detail_status := i.detail_status;
        RETURN NEXT;
        RETURN;
    END IF;
    IF i.detail_status = 'skipped_budget' THEN
        ok := false; reason := 'skipped_budget'; detail_status := i.detail_status;
        RETURN NEXT;
        RETURN;
    END IF;
    IF i.detail_status = 'pending' THEN
        ok := true; reason := 'already_pending'; detail_status := i.detail_status;
        RETURN NEXT;
        RETURN;
    END IF;

    -- списываем клик только когда реально ставим новую генерацию
    INSERT INTO psy.exam_detail_usage AS cu (user_id, month_start, used)
    VALUES (p_user_id, v_month, 1)
    ON CONFLICT (user_id, month_start) DO UPDATE
    SET used = cu.used + 1, updated_at = now()
    WHERE cu.used < v_limit
    RETURNING cu.used INTO v_used;
    IF v_used IS NULL THEN
        ok := false; reason := 'limit'; detail_status := i.detail_status;
        RETURN NEXT;
        RETURN;
    END IF;

    UPDATE psy.exam_items x
    SET detail_status = 'pending',
        detail_requested_at = now()
    WHERE x.id = i.id;

    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload)
    VALUES (
        i.exam_set_id, 'detail', 'queued',
        'exam_detail_item:' || i.id::text,
        jsonb_build_object('exam_set_id', i.exam_set_id, 'item_id', i.id, 'notify', true)
    )
    ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;

    -- если ключ уже был (редкий гоночный повтор) — не считаем ошибкой
    ok := true;
    reason := CASE WHEN v_n > 0 THEN 'ok' ELSE 'already_pending' END;
    detail_status := 'pending';
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.enqueue_exam_detail_item(uuid, uuid) IS
    'Клик владельца: pending + задача detail с payload.item_id (notify). Лимит 100/мес. Повтор при pending без новой задачи и без списания.';

-- ---------------------------------------------------------------------------
-- 6. права роли n8n
-- ---------------------------------------------------------------------------

DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_detail_usage TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_detail_click_limit() TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_detail_click_quota(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.enqueue_exam_detail(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.enqueue_exam_detail_item(uuid, uuid) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
