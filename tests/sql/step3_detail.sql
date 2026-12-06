-- psy-memory-trainer / SQL-тест шага 3c (подробное объяснение: detail_*, шаг detail, клик, лимит)
--
-- Предпосылки: применены 0001..0013, существует роль psy_n8n.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sql/step3_detail.sql
-- Все данные синтетические; транзакция в конце откатывается (ROLLBACK).

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL ROLE psy_n8n;

-- ---------------------------------------------------------------------------
-- (1) Колонки и статусы по умолчанию; авто-enqueue без оживления; ручной requeue
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i1 uuid;
    c record;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9300000001', '9300000001', 'ci_detail_1') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci detail course') RETURNING id INTO v_course;
    UPDATE psy.workspaces SET lecture_quota = 3 WHERE id = v_ws;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci detail q one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci detail q two')),
        'ci detail set');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) confirm failed: %', c.reason; END IF;

    IF (SELECT count(*) FROM psy.exam_items WHERE exam_set_id = v_set AND detail_status = 'none') <> 2 THEN
        RAISE EXCEPTION '(1) new items must start with detail_status=none';
    END IF;
    IF (SELECT count(*) FROM psy.exam_items WHERE exam_set_id = v_set AND detail_attempts = 0) <> 2 THEN
        RAISE EXCEPTION '(1) new items must start with detail_attempts=0';
    END IF;

    -- до ready enqueue ничего не ставит
    IF psy.enqueue_exam_detail(v_set) THEN
        RAISE EXCEPTION '(1) enqueue before ready must be false';
    END IF;

    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now(), review_status = 'legacy' WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) finalize failed: %', c.reason; END IF;

    IF NOT psy.enqueue_exam_detail(v_set) THEN
        RAISE EXCEPTION '(1) enqueue after ready must create the job';
    END IF;
    IF psy.enqueue_exam_detail(v_set) THEN
        RAISE EXCEPTION '(1) second enqueue while queued must be a no-op';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'detail' AND status = 'queued') <> 1 THEN
        RAISE EXCEPTION '(1) exactly one queued detail job expected';
    END IF;

    -- после done авто-путь НЕ оживляет (даже если вопросы failed)
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now(), attempts = 2
    WHERE exam_set_id = v_set AND step = 'detail';
    UPDATE psy.exam_items SET detail_status = 'failed' WHERE exam_set_id = v_set;
    IF psy.enqueue_exam_detail(v_set) THEN
        RAISE EXCEPTION '(1) auto enqueue after done/failed must NOT revive';
    END IF;
    IF (SELECT status FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'detail' AND (payload ->> 'item_id') IS NULL) <> 'done' THEN
        RAISE EXCEPTION '(1) auto path must leave done set detail job as done';
    END IF;

    -- ручной requeue оживляет
    IF NOT psy.requeue_exam_detail(v_set) THEN
        RAISE EXCEPTION '(1) requeue after done/failed must revive the job';
    END IF;
    IF (SELECT status FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'detail' AND (payload ->> 'item_id') IS NULL) <> 'queued' THEN
        RAISE EXCEPTION '(1) requeued set detail job must be queued';
    END IF;
    IF (SELECT attempts FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'detail' AND (payload ->> 'item_id') IS NULL) <> 0 THEN
        RAISE EXCEPTION '(1) requeued set detail job must reset attempts';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'detail' AND (payload ->> 'item_id') IS NULL) <> 1 THEN
        RAISE EXCEPTION '(1) requeue must not create a second set detail job';
    END IF;

    SELECT id INTO v_i1 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 1;
    UPDATE psy.exam_items SET
        detail_text = repeat('x', 900),
        detail_status = 'ready',
        detail_prompt_version = 'exam_detail_v1',
        detail_cost_usd = 0.001,
        detail_generated_at = now()
    WHERE id = v_i1;
    IF (SELECT char_length(detail_text) FROM psy.exam_items WHERE id = v_i1) <> 900 THEN
        RAISE EXCEPTION '(1) detail_text length mismatch';
    END IF;

    BEGIN
        UPDATE psy.exam_items SET detail_text = repeat('y', 4001) WHERE id = v_i1;
        RAISE EXCEPTION '(1) detail_text > 4000 must fail';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    IF psy.exam_detail_item_retry_limit() <> 2 THEN
        RAISE EXCEPTION '(1) retry limit must be 2';
    END IF;

    RAISE NOTICE 'ok (1) columns, auto enqueue no-revive, requeue, length check';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (2) Клик на один вопрос: лимит, идемпотентность pending, already_ready
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_other uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i1 uuid;
    v_i2 uuid;
    c record;
    n integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9300000002', '9300000002', 'ci_detail_2') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci detail click') RETURNING id INTO v_course;
    UPDATE psy.workspaces SET lecture_quota = 3 WHERE id = v_ws;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci click q one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci click q two')),
        'ci click set');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now(), review_status = 'legacy' WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok THEN RAISE EXCEPTION '(2) finalize failed: %', c.reason; END IF;

    SELECT id INTO v_i1 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 1;
    SELECT id INTO v_i2 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 2;

    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'ok' OR c.detail_status <> 'pending' THEN
        RAISE EXCEPTION '(2) first click must enqueue: ok=% reason=% status=%', c.ok, c.reason, c.detail_status;
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 1 THEN
        RAISE EXCEPTION '(2) one item detail job expected';
    END IF;
    IF (SELECT detail_attempts FROM psy.exam_items WHERE id = v_i1) <> 0 THEN
        RAISE EXCEPTION '(2) first click from none must not bump detail_attempts';
    END IF;
    IF psy.exam_detail_click_quota(v_user) <> 99 THEN
        RAISE EXCEPTION '(2) quota after one click must be 99, got %', psy.exam_detail_click_quota(v_user);
    END IF;

    -- повторный клик при pending: без новой задачи и без списания
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'already_pending' THEN
        RAISE EXCEPTION '(2) second click must be already_pending, got %', c.reason;
    END IF;
    IF psy.exam_detail_click_quota(v_user) <> 99 THEN
        RAISE EXCEPTION '(2) quota must not drop on pending repeat';
    END IF;

    UPDATE psy.exam_items SET detail_status = 'ready', detail_text = repeat('z', 900) WHERE id = v_i2;
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i2);
    IF NOT c.ok OR c.reason <> 'already_ready' THEN
        RAISE EXCEPTION '(2) ready item must return already_ready, got %', c.reason;
    END IF;

    -- чужой пользователь
    SELECT i.user_id INTO v_other
    FROM psy.resolve_identity('telegram', '9300000003', '9300000003', 'ci_detail_other') i;
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_other, v_i1);
    IF c.ok OR c.reason <> 'not_owner' THEN
        RAISE EXCEPTION '(2) foreign user must be not_owner';
    END IF;

    -- лимит 100
    INSERT INTO psy.exam_detail_usage (user_id, month_start, used)
    VALUES (
        v_user,
        date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date,
        100
    )
    ON CONFLICT (user_id, month_start) DO UPDATE SET used = 100;
    UPDATE psy.exam_items SET detail_status = 'none' WHERE id = v_i2;
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i2);
    IF c.ok OR c.reason <> 'limit' THEN
        RAISE EXCEPTION '(2) over limit must fail with limit, got %', c.reason;
    END IF;

    -- outbox kind exam_detail accepted
    INSERT INTO psy.outbox (user_id, kind, dedupe_key, payload)
    VALUES (v_user, 'exam_detail', 'ci_detail_outbox_1', jsonb_build_object('texts', jsonb_build_array('hello')));
    SELECT count(*) INTO n FROM psy.outbox WHERE dedupe_key = 'ci_detail_outbox_1';
    IF n <> 1 THEN RAISE EXCEPTION '(2) exam_detail outbox row expected'; END IF;

    RAISE NOTICE 'ok (2) click enqueue, idempotency, quota, outbox';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (3) Повтор после failed/done; stale pending; queued/running без дубля; fail_exam_detail_pending
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i1 uuid;
    v_i2 uuid;
    v_job uuid;
    c record;
    v_quota integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9300000004', '9300000004', 'ci_detail_3') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci detail revive') RETURNING id INTO v_course;
    UPDATE psy.workspaces SET lecture_quota = 3 WHERE id = v_ws;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci revive q one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci revive q two')),
        'ci revive set');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now(), review_status = 'legacy' WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok THEN RAISE EXCEPTION '(3) finalize failed: %', c.reason; END IF;

    SELECT id INTO v_i1 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 1;
    SELECT id INTO v_i2 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 2;

    -- первый клик -> задача; имитируем провал генерации (job done, item failed)
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'ok' THEN
        RAISE EXCEPTION '(3) first click must enqueue, got %', c.reason;
    END IF;
    UPDATE psy.exam_jobs
    SET status = 'done', finished_at = now(), attempts = 1
    WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text;
    UPDATE psy.exam_items SET detail_status = 'failed' WHERE id = v_i1;

    -- повторный клик после failed оживляет ту же queued-задачу (попытка 1 из 2)
    v_quota := psy.exam_detail_click_quota(v_user);
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'ok' OR c.detail_status <> 'pending' THEN
        RAISE EXCEPTION '(3) click after failed must revive: ok=% reason=% status=%', c.ok, c.reason, c.detail_status;
    END IF;
    IF (SELECT detail_attempts FROM psy.exam_items WHERE id = v_i1) <> 1 THEN
        RAISE EXCEPTION '(3) first failed restart must set detail_attempts=1';
    END IF;
    IF (SELECT status FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 'queued' THEN
        RAISE EXCEPTION '(3) revived item job must be queued';
    END IF;
    IF (SELECT attempts FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 0 THEN
        RAISE EXCEPTION '(3) revived item job must reset attempts';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 1 THEN
        RAISE EXCEPTION '(3) revive must not duplicate item job';
    END IF;
    IF psy.exam_detail_click_quota(v_user) <> v_quota - 1 THEN
        RAISE EXCEPTION '(3) revive after failed must spend one click';
    END IF;

    -- queued: повторный клик не дублирует
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'already_pending' THEN
        RAISE EXCEPTION '(3) click while queued must be already_pending, got %', c.reason;
    END IF;

    -- running: тоже без дубля
    UPDATE psy.exam_jobs
    SET status = 'running', started_at = now(), attempts = 1
    WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text;
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'already_pending' THEN
        RAISE EXCEPTION '(3) click while running must be already_pending, got %', c.reason;
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 1 THEN
        RAISE EXCEPTION '(3) running must not create a second job';
    END IF;

    -- stale pending (> 30 min): перезапуск (попытка 2 из 2)
    UPDATE psy.exam_jobs
    SET status = 'done', finished_at = now(), attempts = 2
    WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text;
    UPDATE psy.exam_items
    SET detail_status = 'pending',
        detail_requested_at = now() - psy.exam_detail_pending_stale_interval() - interval '1 minute'
    WHERE id = v_i1;
    v_quota := psy.exam_detail_click_quota(v_user);
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF NOT c.ok OR c.reason <> 'ok' OR c.detail_status <> 'pending' THEN
        RAISE EXCEPTION '(3) stale pending must restart: ok=% reason=% status=%', c.ok, c.reason, c.detail_status;
    END IF;
    IF (SELECT detail_attempts FROM psy.exam_items WHERE id = v_i1) <> 2 THEN
        RAISE EXCEPTION '(3) second restart must set detail_attempts=2';
    END IF;
    IF (SELECT status FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 'queued' THEN
        RAISE EXCEPTION '(3) stale restart must queue the job';
    END IF;
    IF psy.exam_detail_click_quota(v_user) <> v_quota - 1 THEN
        RAISE EXCEPTION '(3) stale restart must spend a click';
    END IF;
    IF (SELECT detail_requested_at > now() - interval '1 minute' FROM psy.exam_items WHERE id = v_i1) IS NOT TRUE THEN
        RAISE EXCEPTION '(3) stale restart must refresh detail_requested_at';
    END IF;

    -- после исчерпания лимита: failed_permanent
    UPDATE psy.exam_jobs
    SET status = 'done', finished_at = now(), attempts = 1
    WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text;
    UPDATE psy.exam_items SET detail_status = 'failed' WHERE id = v_i1;
    SELECT * INTO c FROM psy.enqueue_exam_detail_item(v_user, v_i1);
    IF c.ok OR c.reason <> 'failed_permanent' THEN
        RAISE EXCEPTION '(3) over retry limit must be failed_permanent, got %', c.reason;
    END IF;
    IF (SELECT detail_attempts FROM psy.exam_items WHERE id = v_i1) <> 2 THEN
        RAISE EXCEPTION '(3) failed_permanent must not bump detail_attempts further';
    END IF;
    IF (SELECT status FROM psy.exam_jobs
        WHERE exam_set_id = v_set AND step = 'detail' AND payload ->> 'item_id' = v_i1::text) <> 'done' THEN
        RAISE EXCEPTION '(3) failed_permanent must not revive the job';
    END IF;

    -- окончательный провал задачи: pending -> failed (клик с item_id) — на втором вопросе
    UPDATE psy.exam_items SET detail_status = 'pending', detail_requested_at = now(), detail_attempts = 0 WHERE id = v_i2;
    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload, attempts, started_at)
    VALUES (
        v_set, 'detail', 'running', 'exam_detail_item:' || v_i2::text,
        jsonb_build_object('exam_set_id', v_set, 'item_id', v_i2, 'notify', true), 3, now()
    )
    RETURNING id INTO v_job;
    UPDATE psy.exam_jobs
    SET status = 'failed', error = 'pipeline_failed', finished_at = now()
    WHERE id = v_job;
    IF psy.fail_exam_detail_pending(v_job) <> 1 THEN
        RAISE EXCEPTION '(3) fail_exam_detail_pending(item) must mark 1 pending item';
    END IF;
    IF (SELECT detail_status FROM psy.exam_items WHERE id = v_i2) <> 'failed' THEN
        RAISE EXCEPTION '(3) item must become failed after terminal job fail';
    END IF;

    -- наборная задача: все pending набора
    UPDATE psy.exam_items SET detail_status = 'pending', detail_requested_at = now() WHERE id IN (v_i1, v_i2);
    INSERT INTO psy.exam_jobs (exam_set_id, step, status, idempotency_key, payload, attempts, finished_at)
    VALUES (
        v_set, 'detail', 'failed', 'exam_detail:' || v_set::text,
        jsonb_build_object('exam_set_id', v_set), 3, now()
    )
    ON CONFLICT ON CONSTRAINT exam_jobs_idempotency_key_key DO UPDATE
    SET status = 'failed', attempts = 3, finished_at = now(), payload = EXCLUDED.payload
    RETURNING id INTO v_job;
    IF psy.fail_exam_detail_pending(v_job) <> 2 THEN
        RAISE EXCEPTION '(3) fail_exam_detail_pending(set) must mark 2 pending items';
    END IF;
    IF (SELECT count(*) FROM psy.exam_items WHERE exam_set_id = v_set AND detail_status = 'failed') <> 2 THEN
        RAISE EXCEPTION '(3) both set items must be failed';
    END IF;

    IF psy.exam_detail_pending_stale_interval() <> interval '30 minutes' THEN
        RAISE EXCEPTION '(3) stale interval must be 30 minutes';
    END IF;

    RAISE NOTICE 'ok (3) revive after failed up to limit, failed_permanent, stale, fail pending';
END;
$t$;

ROLLBACK;
