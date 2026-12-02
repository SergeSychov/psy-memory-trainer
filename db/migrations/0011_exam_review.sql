-- psy-memory-trainer / шаг 3b: проверка вопросов экзамена «экспертом» (вторая LLM, prompt exam_review_v1)
-- Статус проверки у каждого вопроса, шаг очереди review после generate, журнал вердиктов,
-- жалобы пользователей («Ошибка в вопросе»), защита ручных правок (manual_lock).
--
-- ЧЕРНОВИК: не применять без явного «ок» владельца (прод — отдельное подтверждение).
-- Применять один раз: psql -v ON_ERROR_STOP=1 -f db/migrations/0011_exam_review.sql
-- Предпосылки: применены 0001..0010. SQL-тест: tests/sql/step3_review.sql. Статика: n8n/lib/migration_0011.test.js.
--
-- Порядок выкладки (одно окно): 0011 -> psy_12 (шаг review, Enqueue Review, финализация) -> psy_08 (фильтр
-- статусов в тренировке, кнопка «Ошибка в вопросе»). Старый psy_12 после 0011 продолжает работать:
-- finalize_exam_set без задачи review переводит вопросы набора в legacy (видимые), как до миграции.
--
-- Правила файла (как в 0008 и 0010):
--   * одна транзакция; аддитивно: IF NOT EXISTS / OR REPLACE; данные не удаляются;
--   * существующие вопросы получают review_status = 'legacy' (видны в тренировке, проверка не проводилась);
--   * новые вопросы создаются со статусом 'pending' и не видны в тренировке, пока не пройдут проверку;
--   * текстов вопросов, id, имён, ссылок в файле нет.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. exam_items: статус проверки и вспомогательные поля
--    видны в тренировке: ok, fixed, own_words, legacy
-- ---------------------------------------------------------------------------

ALTER TABLE psy.exam_items
    ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'legacy',
    ADD COLUMN IF NOT EXISTS review_prompt_version text,
    ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
    ADD COLUMN IF NOT EXISTS manual_lock boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS gen_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS source_fragments jsonb,
    ADD COLUMN IF NOT EXISTS flag_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS flagged_at timestamptz;

-- старые строки уже заполнены 'legacy' (DEFAULT при ADD COLUMN); новые начинают с 'pending'
ALTER TABLE psy.exam_items ALTER COLUMN review_status SET DEFAULT 'pending';

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_review_status_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_review_status_check
    CHECK (review_status IN ('pending', 'ok', 'fixed', 'own_words', 'needs_review', 'legacy'));

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_gen_flags_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_gen_flags_check CHECK (jsonb_typeof(gen_flags) = 'array');

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_source_fragments_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_source_fragments_check
    CHECK (source_fragments IS NULL OR jsonb_typeof(source_fragments) = 'array');

ALTER TABLE psy.exam_items DROP CONSTRAINT IF EXISTS exam_items_flag_count_check;
ALTER TABLE psy.exam_items
    ADD CONSTRAINT exam_items_flag_count_check CHECK (flag_count >= 0);

CREATE INDEX IF NOT EXISTS exam_items_review_pending_idx
    ON psy.exam_items (exam_set_id)
    WHERE review_status = 'pending';

CREATE INDEX IF NOT EXISTS exam_items_flagged_idx
    ON psy.exam_items (flagged_at)
    WHERE flagged_at IS NOT NULL;

COMMENT ON COLUMN psy.exam_items.review_status IS
    'pending (ждёт проверки, скрыт) | ok | fixed (исправлен экспертом) | own_words (A-D снят, эталон оставлен) | needs_review (скрыт до ручной проверки) | legacy (до проверки, виден). В тренировке видны ok, fixed, own_words, legacy.';
COMMENT ON COLUMN psy.exam_items.manual_lock IS
    'Ручная правка: автоматическая проверка не меняет содержимое, только может скрыть вопрос (needs_review).';
COMMENT ON COLUMN psy.exam_items.gen_flags IS
    'Метки генератора, например etalon_check_failed, mcq_check_missing: самопроверка модели не прошла или отсутствует.';
COMMENT ON COLUMN psy.exam_items.source_fragments IS
    'Те же 1-3 фрагмента материалов, что видел генератор (массив строк). NULL у старых вопросов: эксперт ищет фрагменты по ключевым словам.';
COMMENT ON COLUMN psy.exam_items.flagged_at IS
    'Жалоба пользователя ждёт проверки (вопрос остаётся виден, пока эксперт не решил иначе).';

-- ---------------------------------------------------------------------------
-- 2. exam_item_reviews: журнал вердиктов эксперта и жалоб (без текстов вопросов)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS psy.exam_item_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    exam_item_id uuid NOT NULL REFERENCES psy.exam_items (id) ON DELETE CASCADE,
    source text NOT NULL,
    user_id uuid REFERENCES psy.users (id) ON DELETE SET NULL,
    -- NULL у жалобы пользователя (вердикта ещё нет)
    verdict text,
    confidence text,
    status_after text,
    -- [{code, severity, part}]: только коды, без цитат
    issues jsonb NOT NULL DEFAULT '[]'::jsonb,
    applied boolean NOT NULL DEFAULT false,
    prompt_version text,
    cost_usd numeric(10, 5),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT exam_item_reviews_source_check CHECK (source IN ('auto', 'user', 'report_only')),
    CONSTRAINT exam_item_reviews_verdict_check CHECK (verdict IS NULL OR verdict IN ('ok', 'fix', 'reject')),
    CONSTRAINT exam_item_reviews_confidence_check CHECK (confidence IS NULL OR confidence IN ('high', 'low')),
    CONSTRAINT exam_item_reviews_issues_check CHECK (jsonb_typeof(issues) = 'array'),
    CONSTRAINT exam_item_reviews_cost_check CHECK (cost_usd IS NULL OR cost_usd >= 0)
);

CREATE INDEX IF NOT EXISTS exam_item_reviews_item_idx
    ON psy.exam_item_reviews (exam_item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS exam_item_reviews_user_month_idx
    ON psy.exam_item_reviews (user_id, created_at)
    WHERE source = 'user';

COMMENT ON TABLE psy.exam_item_reviews IS
    'Журнал: вердикты эксперта (source=auto) и жалобы «Ошибка в вопросе» (source=user). Коды проблем, без текстов вопросов.';

-- ---------------------------------------------------------------------------
-- 3. очередь: шаг review (после generate; для жалобы — одна задача на вопрос)
-- ---------------------------------------------------------------------------

ALTER TABLE psy.exam_jobs DROP CONSTRAINT IF EXISTS exam_jobs_step_check;
ALTER TABLE psy.exam_jobs
    ADD CONSTRAINT exam_jobs_step_check CHECK (step IN ('parse', 'embed', 'generate', 'review', 'finalize'));

COMMENT ON TABLE psy.exam_jobs IS
    'Очередь подготовки набора: parse -> embed -> generate -> review (-> finalize). Для жалобы пользователя: отдельная задача review с payload.item_id на готовом наборе.';

-- enqueue_exam_review: после generate ставит задачу review (идемпотентно). TRUE, если задача создана сейчас.
CREATE OR REPLACE FUNCTION psy.enqueue_exam_review(p_exam_set_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $fn$
DECLARE
    v_n integer;
BEGIN
    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload)
    SELECT s.id, 'review', 'queued', 'exam_review:' || s.id::text, jsonb_build_object('exam_set_id', s.id)
    FROM psy.exam_sets s
    WHERE s.id = p_exam_set_id
      AND s.status = 'preparing'
      AND EXISTS (
          SELECT 1 FROM psy.exam_jobs j
          WHERE j.exam_set_id = s.id AND j.step = 'generate' AND j.status = 'done'
      )
    ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n > 0;
END;
$fn$;

COMMENT ON FUNCTION psy.enqueue_exam_review(uuid) IS
    'preparing + generate done -> ставит задачу review (ключ exam_review:<set>). Повтор безопасен.';

-- ---------------------------------------------------------------------------
-- 4. применение вердикта эксперта к вопросу (одна транзакция, защита manual_lock)
-- ---------------------------------------------------------------------------

-- p_patch: объект с теми полями, которые нужно перезаписать (ключ есть = записать, JSON null = очистить):
--   etalon, bullets, choice_a..choice_d, answer_key, why_wrong, explanation_simple.
CREATE OR REPLACE FUNCTION psy.apply_exam_review(
    p_item_id uuid,
    p_status text,
    p_patch jsonb,
    p_verdict text,
    p_issues jsonb,
    p_confidence text,
    p_prompt_version text,
    p_source text DEFAULT 'auto',
    p_cost_usd numeric DEFAULT NULL
)
RETURNS TABLE (ok boolean, reason text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    i psy.exam_items%ROWTYPE;
    v_patch jsonb := CASE WHEN jsonb_typeof(p_patch) = 'object' THEN p_patch ELSE NULL END;
    v_status text := p_status;
    v_applied boolean := false;
BEGIN
    IF v_status NOT IN ('ok', 'fixed', 'own_words', 'needs_review') THEN
        ok := false; reason := 'bad_status';
        RETURN NEXT;
        RETURN;
    END IF;
    IF p_source NOT IN ('auto', 'report_only') THEN
        ok := false; reason := 'bad_source';
        RETURN NEXT;
        RETURN;
    END IF;

    SELECT * INTO i FROM psy.exam_items x WHERE x.id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN
        ok := false; reason := 'not_found';
        RETURN NEXT;
        RETURN;
    END IF;

    -- ручную правку не перезаписываем: содержимое не меняется, вопрос можно только скрыть
    IF i.manual_lock THEN
        v_patch := NULL;
        IF v_status IN ('fixed', 'own_words') THEN v_status := 'needs_review'; END IF;
        IF v_status = 'ok' AND i.review_status IN ('pending', 'legacy') THEN v_status := i.review_status; END IF;
    END IF;

    -- report_only ничего не меняет в вопросе: только запись в журнал
    IF p_source = 'report_only' THEN
        v_patch := NULL;
    ELSE
        IF v_patch IS NOT NULL THEN
            UPDATE psy.exam_items x
            SET etalon = CASE WHEN v_patch ? 'etalon' THEN v_patch ->> 'etalon' ELSE x.etalon END,
                bullets = CASE WHEN v_patch ? 'bullets' THEN
                              CASE WHEN jsonb_typeof(v_patch -> 'bullets') = 'array' THEN v_patch -> 'bullets' END
                          ELSE x.bullets END,
                choice_a = CASE WHEN v_patch ? 'choice_a' THEN v_patch ->> 'choice_a' ELSE x.choice_a END,
                choice_b = CASE WHEN v_patch ? 'choice_b' THEN v_patch ->> 'choice_b' ELSE x.choice_b END,
                choice_c = CASE WHEN v_patch ? 'choice_c' THEN v_patch ->> 'choice_c' ELSE x.choice_c END,
                choice_d = CASE WHEN v_patch ? 'choice_d' THEN v_patch ->> 'choice_d' ELSE x.choice_d END,
                answer_key = CASE WHEN v_patch ? 'answer_key' THEN NULLIF(v_patch ->> 'answer_key', '') ELSE x.answer_key END,
                why_wrong = CASE WHEN v_patch ? 'why_wrong' THEN
                                CASE WHEN jsonb_typeof(v_patch -> 'why_wrong') = 'object' THEN v_patch -> 'why_wrong' END
                            ELSE x.why_wrong END,
                explanation_simple = CASE WHEN v_patch ? 'explanation_simple' THEN v_patch ->> 'explanation_simple' ELSE x.explanation_simple END
            WHERE x.id = i.id;
            v_applied := true;
        END IF;
        UPDATE psy.exam_items x
        SET review_status = v_status,
            review_prompt_version = p_prompt_version,
            reviewed_at = now(),
            flagged_at = NULL
        WHERE x.id = i.id;
    END IF;

    INSERT INTO psy.exam_item_reviews (
        exam_item_id, source, verdict, confidence, status_after, issues, applied, prompt_version, cost_usd
    )
    VALUES (
        i.id, p_source, NULLIF(p_verdict, ''), NULLIF(p_confidence, ''), v_status,
        CASE WHEN jsonb_typeof(p_issues) = 'array' THEN p_issues ELSE '[]'::jsonb END,
        v_applied, p_prompt_version, p_cost_usd
    );

    ok := true; reason := CASE WHEN i.manual_lock THEN 'locked' ELSE NULL END;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.apply_exam_review(uuid, text, jsonb, text, jsonb, text, text, text, numeric) IS
    'Записывает вердикт эксперта: статус, правки (patch), журнал. manual_lock: правки не применяются, fixed/own_words -> needs_review. source=report_only: только журнал.';

-- ---------------------------------------------------------------------------
-- 5. жалоба пользователя «Ошибка в вопросе»
-- ---------------------------------------------------------------------------

-- Сколько жалоб осталось в этом месяце (по Москве). Лимит 20 на пользователя.
CREATE OR REPLACE FUNCTION psy.exam_flag_quota(p_user_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
AS $fn$
    SELECT GREATEST(
        20 - (
            SELECT count(*)::int
            FROM psy.exam_item_reviews r
            WHERE r.user_id = p_user_id
              AND r.source = 'user'
              AND r.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')
        ),
        0
    );
$fn$;

COMMENT ON FUNCTION psy.exam_flag_quota(uuid) IS
    'Остаток жалоб «Ошибка в вопросе» в текущем месяце (лимит 20 на пользователя).';

-- flag_exam_item: пишет жалобу и ставит задачу review на этот вопрос. Вопрос остаётся видимым.
-- reason: ok | not_found | not_owner | limit | already_flagged
CREATE OR REPLACE FUNCTION psy.flag_exam_item(p_user_id uuid, p_item_id uuid)
RETURNS TABLE (ok boolean, reason text)
LANGUAGE plpgsql
AS $fn$
#variable_conflict use_column
DECLARE
    i psy.exam_items%ROWTYPE;
    s psy.exam_sets%ROWTYPE;
BEGIN
    SELECT * INTO i FROM psy.exam_items x WHERE x.id = p_item_id FOR UPDATE;
    IF NOT FOUND THEN
        ok := false; reason := 'not_found';
        RETURN NEXT;
        RETURN;
    END IF;
    SELECT * INTO s FROM psy.exam_sets x WHERE x.id = i.exam_set_id;
    IF s.user_id IS DISTINCT FROM p_user_id THEN
        ok := false; reason := 'not_owner';
        RETURN NEXT;
        RETURN;
    END IF;
    IF i.flagged_at IS NOT NULL THEN
        ok := true; reason := 'already_flagged';
        RETURN NEXT;
        RETURN;
    END IF;
    IF psy.exam_flag_quota(p_user_id) <= 0 THEN
        ok := false; reason := 'limit';
        RETURN NEXT;
        RETURN;
    END IF;

    UPDATE psy.exam_items x
    SET flag_count = x.flag_count + 1, flagged_at = now()
    WHERE x.id = i.id;

    INSERT INTO psy.exam_item_reviews (exam_item_id, source, user_id, issues)
    VALUES (i.id, 'user', p_user_id, '[]'::jsonb);

    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload)
    VALUES (
        i.exam_set_id, 'review', 'queued',
        'exam_review_flag:' || i.id::text || ':' || (i.flag_count + 1)::text,
        jsonb_build_object('exam_set_id', i.exam_set_id, 'item_id', i.id, 'mode', 'flag')
    )
    ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO NOTHING;

    ok := true; reason := NULL;
    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION psy.flag_exam_item(uuid, uuid) IS
    'Жалоба владельца набора на вопрос: журнал (source=user), flagged_at, задача review с payload.item_id. Лимит 20 в месяц (exam_flag_quota). Вопрос остаётся видимым до вердикта.';

-- ---------------------------------------------------------------------------
-- 6. finalize_exam_set: теперь учитывает review (как 0010, плюс:)
--    * есть задача review у набора -> набор готов только когда она done;
--    * нет задачи review (старый psy_12 / набор без неё) -> pending-вопросы становятся legacy и видны;
--    * ни одного видимого вопроса -> not_ready (psy_12 переведёт набор в failed, квота не списывается);
--    * item_count = число видимых вопросов; в outbox hidden_items = скрытых.
-- ---------------------------------------------------------------------------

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
    v_visible integer;
    v_hidden integer;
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

    -- задача review есть, но не завершена: ждём эксперта
    IF EXISTS (
        SELECT 1 FROM psy.exam_jobs j
        WHERE j.exam_set_id = s.id AND j.step = 'review' AND NOT (j.payload ? 'item_id')
    ) AND NOT EXISTS (
        SELECT 1 FROM psy.exam_jobs j
        WHERE j.exam_set_id = s.id AND j.step = 'review' AND NOT (j.payload ? 'item_id') AND j.status = 'done'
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

    -- набор без шага review (старый psy_12): вопросы не проверялись, но и не прячутся
    IF NOT EXISTS (
        SELECT 1 FROM psy.exam_jobs j
        WHERE j.exam_set_id = s.id AND j.step = 'review' AND NOT (j.payload ? 'item_id')
    ) THEN
        UPDATE psy.exam_items i
        SET review_status = 'legacy'
        WHERE i.exam_set_id = s.id AND i.review_status = 'pending';
    END IF;

    SELECT count(*) FILTER (WHERE i.review_status IN ('ok', 'fixed', 'own_words', 'legacy')),
           count(*) FILTER (WHERE i.review_status NOT IN ('ok', 'fixed', 'own_words', 'legacy'))
    INTO v_visible, v_hidden
    FROM psy.exam_items i
    WHERE i.exam_set_id = s.id;
    IF v_visible = 0 THEN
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
        item_count = v_visible,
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
            'item_count', v_visible,
            'hidden_items', v_hidden,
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
    'preparing -> ready: generate done, review done (если задача review есть), все вопросы с эталоном, есть видимые вопросы. Списывает exam_done +1 один раз, при гранте — не списывает. Без шага review pending -> legacy. Пишет outbox exam_ready. reason: already_ready | not_found | bad_state | not_ready.';

-- ---------------------------------------------------------------------------
-- 7. Права роли n8n (как в 0010)
-- ---------------------------------------------------------------------------

DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE psy.exam_item_reviews TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.enqueue_exam_review(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.apply_exam_review(uuid, text, jsonb, text, jsonb, text, text, text, numeric) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.exam_flag_quota(uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.flag_exam_item(uuid, uuid) TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.finalize_exam_set(uuid) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
