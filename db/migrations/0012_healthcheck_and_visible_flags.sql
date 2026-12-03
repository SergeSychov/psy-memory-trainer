-- 0012: журнал ежедневных проверок + needs_review остаётся видимым в тренировке.
-- Только добавление: новая таблица, замена finalize_exam_set (видимость), права.
-- Ничего не удаляет и не переписывает существующие строки вопросов.

\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE IF NOT EXISTS psy.healthcheck_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    trigger text NOT NULL,
    verdict text NOT NULL,
    checks_total integer NOT NULL DEFAULT 0,
    checks_failed integer NOT NULL DEFAULT 0,
    problem_codes text[] NOT NULL DEFAULT '{}',
    cost_usd numeric,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT healthcheck_runs_trigger_check CHECK (trigger IN ('manual', 'schedule')),
    CONSTRAINT healthcheck_runs_verdict_check CHECK (verdict IN ('ok', 'problems', 'failed')),
    CONSTRAINT healthcheck_runs_counts_check CHECK (checks_total >= 0 AND checks_failed >= 0 AND checks_failed <= checks_total),
    CONSTRAINT healthcheck_runs_cost_check CHECK (cost_usd IS NULL OR cost_usd >= 0)
);

CREATE INDEX IF NOT EXISTS healthcheck_runs_started_idx
    ON psy.healthcheck_runs (started_at DESC);

COMMENT ON TABLE psy.healthcheck_runs IS
    'Итоги прогонов psy_13_healthcheck. В detail нет ключей, текстов вопросов и идентификаторов чатов.';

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

    SELECT count(*) FILTER (WHERE i.review_status IN ('ok', 'fixed', 'own_words', 'legacy', 'needs_review')),
           count(*) FILTER (WHERE i.review_status NOT IN ('ok', 'fixed', 'own_words', 'legacy', 'needs_review'))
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
    'preparing -> ready: generate done, review done (если задача review есть), все вопросы с эталоном, есть видимые вопросы (ok, fixed, own_words, legacy, needs_review; pending скрыт). Списывает exam_done +1 один раз, при гранте — не списывает. Без шага review pending -> legacy. Пишет outbox exam_ready. reason: already_ready | not_found | bad_state | not_ready.';


DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psy_n8n') THEN
        GRANT SELECT, INSERT, UPDATE ON TABLE psy.healthcheck_runs TO psy_n8n;
        GRANT EXECUTE ON FUNCTION psy.finalize_exam_set(uuid) TO psy_n8n;
    END IF;
END;
$do$;

COMMIT;
