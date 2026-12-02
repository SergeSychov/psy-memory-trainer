-- psy-memory-trainer / SQL-тест шага 3b (проверка вопросов экспертом: статусы, шаг review, жалобы)
--
-- Предпосылки: применены 0001..0011, существует роль psy_n8n.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sql/step3_review.sql
-- Все данные синтетические; транзакция в конце откатывается (ROLLBACK).

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL ROLE psy_n8n;

-- ---------------------------------------------------------------------------
-- (1) Набор с шагом review: enqueue, ожидание, статусы, finalize считает видимые
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i1 uuid;
    v_i2 uuid;
    v_i3 uuid;
    c record;
    n integer;
    v_hidden integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9200000001', '9200000001', 'ci_review_1') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci review course') RETURNING id INTO v_course;
    UPDATE psy.workspaces SET lecture_quota = 3 WHERE id = v_ws;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci q one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci q two'),
            jsonb_build_object('ordinal', 3, 'text', 'ci q three')),
        'ci review set');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) confirm failed: %', c.reason; END IF;

    -- новые вопросы начинаются с pending
    IF (SELECT count(*) FROM psy.exam_items WHERE exam_set_id = v_set AND review_status = 'pending') <> 3 THEN
        RAISE EXCEPTION '(1) new items must be pending';
    END IF;

    -- до generate enqueue ничего не ставит
    IF psy.enqueue_exam_review(v_set) THEN
        RAISE EXCEPTION '(1) enqueue before generate must be false';
    END IF;

    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now() WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;

    IF NOT psy.enqueue_exam_review(v_set) THEN
        RAISE EXCEPTION '(1) enqueue after generate must create the job';
    END IF;
    IF psy.enqueue_exam_review(v_set) THEN
        RAISE EXCEPTION '(1) second enqueue must be a no-op';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'review' AND status = 'queued') <> 1 THEN
        RAISE EXCEPTION '(1) exactly one queued review job expected';
    END IF;

    -- пока review не done: finalize ждёт
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'not_ready' THEN
        RAISE EXCEPTION '(1) finalize before review done must be not_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'preparing' THEN
        RAISE EXCEPTION '(1) not_ready must keep preparing';
    END IF;

    SELECT id INTO v_i1 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 1;
    SELECT id INTO v_i2 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 2;
    SELECT id INTO v_i3 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 3;

    -- ok без правок
    SELECT * INTO c FROM psy.apply_exam_review(v_i1, 'ok', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1', 'auto', 0.001);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) apply ok failed: %', c.reason; END IF;

    -- fixed с правкой: ключ и вариант заменены, статус fixed, журнал записан
    SELECT * INTO c FROM psy.apply_exam_review(
        v_i2, 'fixed',
        jsonb_build_object('choice_a', 'ci A', 'choice_b', 'ci B', 'choice_c', 'ci C', 'choice_d', 'ci D', 'answer_key', 'C'),
        'fix', '[{"code":"key_mismatch","severity":"hard"}]'::jsonb, 'high', 'exam_review_v1', 'auto', 0.002);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) apply fixed failed: %', c.reason; END IF;
    IF (SELECT answer_key FROM psy.exam_items WHERE id = v_i2) <> 'C'
       OR (SELECT choice_d FROM psy.exam_items WHERE id = v_i2) <> 'ci D'
       OR (SELECT review_status FROM psy.exam_items WHERE id = v_i2) <> 'fixed'
       OR (SELECT reviewed_at FROM psy.exam_items WHERE id = v_i2) IS NULL THEN
        RAISE EXCEPTION '(1) fixed patch must be applied';
    END IF;
    IF (SELECT count(*) FROM psy.exam_item_reviews WHERE exam_item_id = v_i2 AND applied AND source = 'auto'
        AND issues -> 0 ->> 'code' = 'key_mismatch') <> 1 THEN
        RAISE EXCEPTION '(1) review journal row expected';
    END IF;

    -- own_words: блок A-D снят (null очищает), эталон остаётся
    SELECT * INTO c FROM psy.apply_exam_review(
        v_i3, 'own_words',
        jsonb_build_object('choice_a', NULL, 'choice_b', NULL, 'choice_c', NULL, 'choice_d', NULL, 'answer_key', NULL),
        'reject', '[{"code":"no_correct","severity":"hard"}]'::jsonb, 'high', 'exam_review_v1', 'auto', 0);
    IF NOT c.ok THEN RAISE EXCEPTION '(1) apply own_words failed: %', c.reason; END IF;
    IF (SELECT choice_a FROM psy.exam_items WHERE id = v_i3) IS NOT NULL
       OR (SELECT answer_key FROM psy.exam_items WHERE id = v_i3) IS NOT NULL
       OR (SELECT etalon FROM psy.exam_items WHERE id = v_i3) <> 'ci etalon' THEN
        RAISE EXCEPTION '(1) own_words must clear A-D and keep the etalon';
    END IF;

    -- плохие статусы и неизвестный вопрос
    SELECT * INTO c FROM psy.apply_exam_review(v_i1, 'pending', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1');
    IF c.ok OR c.reason <> 'bad_status' THEN RAISE EXCEPTION '(1) pending is not a valid verdict status'; END IF;
    SELECT * INTO c FROM psy.apply_exam_review(gen_random_uuid(), 'ok', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1');
    IF c.ok OR c.reason <> 'not_found' THEN RAISE EXCEPTION '(1) unknown item must be not_found'; END IF;

    -- review done -> finalize: все 3 видимы, одно списание
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set AND step = 'review';
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok OR c.reason IS NOT NULL THEN
        RAISE EXCEPTION '(1) finalize after review must be ok, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT item_count FROM psy.exam_sets WHERE id = v_set) <> 3 THEN
        RAISE EXCEPTION '(1) item_count must count visible items';
    END IF;
    SELECT count(*) INTO n FROM psy.quota_ledger q WHERE q.exam_set_id = v_set AND q.reason = 'exam_done';
    IF n <> 1 THEN RAISE EXCEPTION '(1) one exam_done expected, got %', n; END IF;
    IF (SELECT (payload ->> 'hidden_items')::int FROM psy.outbox WHERE dedupe_key = 'exam_ready:' || v_set::text) <> 0 THEN
        RAISE EXCEPTION '(1) hidden_items must be 0';
    END IF;

    RAISE NOTICE 'ok (1) review job, statuses, patch, journal, finalize counts visible items';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (2) Скрытые вопросы: needs_review не видны и не считаются; все скрыты -> not_ready
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_ids uuid[];
    c record;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9200000002', '9200000002', 'ci_review_2') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci review course 2') RETURNING id INTO v_course;
    UPDATE psy.workspaces SET lecture_quota = 3 WHERE id = v_ws;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci q one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci q two')),
        'ci review set 2');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now() WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    PERFORM psy.enqueue_exam_review(v_set);
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set AND step = 'review';

    SELECT array_agg(id ORDER BY ordinal) INTO v_ids FROM psy.exam_items WHERE exam_set_id = v_set;

    -- оба pending (эксперт не успел) -> нет видимых -> not_ready
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'not_ready' THEN
        RAISE EXCEPTION '(2) pending items only must be not_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT count(*) FROM psy.quota_ledger WHERE exam_set_id = v_set) <> 0 THEN
        RAISE EXCEPTION '(2) not_ready must not charge';
    END IF;

    PERFORM psy.apply_exam_review(v_ids[1], 'needs_review', NULL, 'reject', '[{"code":"contradiction"}]'::jsonb, 'low', 'exam_review_v1');
    PERFORM psy.apply_exam_review(v_ids[2], 'needs_review', NULL, 'reject', '[]'::jsonb, 'low', 'exam_review_v1');
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'not_ready' THEN
        RAISE EXCEPTION '(2) all hidden must be not_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;

    PERFORM psy.apply_exam_review(v_ids[1], 'ok', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1');
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok THEN RAISE EXCEPTION '(2) one visible item must be enough, got %', c.reason; END IF;
    IF (SELECT item_count FROM psy.exam_sets WHERE id = v_set) <> 1 THEN
        RAISE EXCEPTION '(2) item_count must be 1';
    END IF;
    IF (SELECT (payload ->> 'hidden_items')::int FROM psy.outbox WHERE dedupe_key = 'exam_ready:' || v_set::text) <> 1 THEN
        RAISE EXCEPTION '(2) hidden_items must be 1';
    END IF;

    RAISE NOTICE 'ok (2) hidden items are not counted; no visible items -> not_ready without charge';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (3) manual_lock и report_only: правки не применяются
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i uuid;
    c record;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9200000003', '9200000003', 'ci_review_3') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci review course 3') RETURNING id INTO v_course;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci q one"}]'::jsonb, 'ci review set 3');
    v_set := c.exam_set_id;
    SELECT id INTO v_i FROM psy.exam_items WHERE exam_set_id = v_set;
    UPDATE psy.exam_items
    SET etalon = 'ci manual etalon', choice_a = 'a', choice_b = 'b', choice_c = 'c', choice_d = 'd', answer_key = 'A',
        manual_lock = true, review_status = 'legacy'
    WHERE id = v_i;

    -- report_only: только журнал
    SELECT * INTO c FROM psy.apply_exam_review(v_i, 'fixed', '{"answer_key":"B"}'::jsonb, 'fix', '[]'::jsonb, 'high', 'exam_review_v1', 'report_only');
    IF NOT c.ok THEN RAISE EXCEPTION '(3) report_only failed'; END IF;
    IF (SELECT answer_key FROM psy.exam_items WHERE id = v_i) <> 'A'
       OR (SELECT review_status FROM psy.exam_items WHERE id = v_i) <> 'legacy' THEN
        RAISE EXCEPTION '(3) report_only must not change the item';
    END IF;
    IF (SELECT count(*) FROM psy.exam_item_reviews WHERE exam_item_id = v_i AND source = 'report_only' AND NOT applied) <> 1 THEN
        RAISE EXCEPTION '(3) report_only journal row expected';
    END IF;

    -- manual_lock: fixed -> needs_review, содержимое не тронуто
    SELECT * INTO c FROM psy.apply_exam_review(v_i, 'fixed', '{"answer_key":"B","etalon":"changed"}'::jsonb, 'fix', '[]'::jsonb, 'high', 'exam_review_v1');
    IF NOT c.ok OR c.reason <> 'locked' THEN
        RAISE EXCEPTION '(3) locked item must report locked, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT answer_key FROM psy.exam_items WHERE id = v_i) <> 'A'
       OR (SELECT etalon FROM psy.exam_items WHERE id = v_i) <> 'ci manual etalon'
       OR (SELECT review_status FROM psy.exam_items WHERE id = v_i) <> 'needs_review' THEN
        RAISE EXCEPTION '(3) manual_lock: no edits, hidden for manual review';
    END IF;

    RAISE NOTICE 'ok (3) manual_lock and report_only never edit content';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (4) Жалоба «Ошибка в вопросе»: владелец, лимит 20, повтор, задача review
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_other uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i uuid;
    v_extra uuid[] := ARRAY[]::uuid[];
    c record;
    k integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9200000004', '9200000004', 'ci_review_4') i;
    SELECT i.user_id INTO v_other
    FROM psy.resolve_identity('telegram', '9200000005', '9200000005', 'ci_review_4b') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci review course 4') RETURNING id INTO v_course;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci q one"}]'::jsonb, 'ci review set 4');
    v_set := c.exam_set_id;
    SELECT id INTO v_i FROM psy.exam_items WHERE exam_set_id = v_set;
    UPDATE psy.exam_items SET etalon = 'ci etalon', review_status = 'ok' WHERE id = v_i;

    IF psy.exam_flag_quota(v_user) <> 20 THEN RAISE EXCEPTION '(4) fresh quota must be 20'; END IF;

    SELECT * INTO c FROM psy.flag_exam_item(v_other, v_i);
    IF c.ok OR c.reason <> 'not_owner' THEN RAISE EXCEPTION '(4) other user must get not_owner'; END IF;
    SELECT * INTO c FROM psy.flag_exam_item(v_user, gen_random_uuid());
    IF c.ok OR c.reason <> 'not_found' THEN RAISE EXCEPTION '(4) unknown item must be not_found'; END IF;

    SELECT * INTO c FROM psy.flag_exam_item(v_user, v_i);
    IF NOT c.ok OR c.reason IS NOT NULL THEN RAISE EXCEPTION '(4) owner flag must succeed, got %', c.reason; END IF;
    IF (SELECT flag_count FROM psy.exam_items WHERE id = v_i) <> 1
       OR (SELECT flagged_at FROM psy.exam_items WHERE id = v_i) IS NULL
       OR (SELECT review_status FROM psy.exam_items WHERE id = v_i) <> 'ok' THEN
        RAISE EXCEPTION '(4) flag marks the item but keeps it visible';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'review'
        AND status = 'queued' AND (payload ->> 'item_id')::uuid = v_i) <> 1 THEN
        RAISE EXCEPTION '(4) one review job with item_id expected';
    END IF;
    IF psy.exam_flag_quota(v_user) <> 19 THEN RAISE EXCEPTION '(4) quota must drop to 19'; END IF;

    -- повтор до вердикта: без второй задачи и без списания лимита
    SELECT * INTO c FROM psy.flag_exam_item(v_user, v_i);
    IF NOT c.ok OR c.reason <> 'already_flagged' THEN RAISE EXCEPTION '(4) repeat must be already_flagged'; END IF;
    IF psy.exam_flag_quota(v_user) <> 19
       OR (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'review') <> 1 THEN
        RAISE EXCEPTION '(4) repeat must not add a job or spend quota';
    END IF;

    -- после вердикта метка снимается и можно пожаловаться снова
    PERFORM psy.apply_exam_review(v_i, 'ok', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1');
    IF (SELECT flagged_at FROM psy.exam_items WHERE id = v_i) IS NOT NULL THEN
        RAISE EXCEPTION '(4) verdict must clear flagged_at';
    END IF;
    SELECT * INTO c FROM psy.flag_exam_item(v_user, v_i);
    IF NOT c.ok OR c.reason IS NOT NULL THEN RAISE EXCEPTION '(4) second flag after verdict must work'; END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND step = 'review') <> 2 THEN
        RAISE EXCEPTION '(4) second flag must queue a second job';
    END IF;

    -- лимит: ещё 18 жалоб (всего 20), 21-я -> limit
    FOR k IN 1..18 LOOP
        INSERT INTO psy.exam_item_reviews (exam_item_id, source, user_id) VALUES (v_i, 'user', v_user);
    END LOOP;
    IF psy.exam_flag_quota(v_user) <> 0 THEN RAISE EXCEPTION '(4) quota must be exhausted, got %', psy.exam_flag_quota(v_user); END IF;
    PERFORM psy.apply_exam_review(v_i, 'ok', NULL, 'ok', '[]'::jsonb, 'high', 'exam_review_v1');
    SELECT * INTO c FROM psy.flag_exam_item(v_user, v_i);
    IF c.ok OR c.reason <> 'limit' THEN RAISE EXCEPTION '(4) 21st flag must be limit, got ok=% reason=%', c.ok, c.reason; END IF;

    RAISE NOTICE 'ok (4) flag: owner only, limit 20/month, repeat, review job';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (5) Схема: ограничения и права
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_i uuid;
    c record;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9200000006', '9200000006', 'ci_review_5') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci review course 5') RETURNING id INTO v_course;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci q one"}]'::jsonb, 'ci review set 5');
    v_set := c.exam_set_id;
    SELECT id INTO v_i FROM psy.exam_items WHERE exam_set_id = v_set;

    BEGIN
        UPDATE psy.exam_items SET review_status = 'bogus' WHERE id = v_i;
        RAISE EXCEPTION '(5) bad review_status must be rejected';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        UPDATE psy.exam_items SET gen_flags = '{}'::jsonb WHERE id = v_i;
        RAISE EXCEPTION '(5) gen_flags must be an array';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO psy.exam_item_reviews (exam_item_id, source) VALUES (v_i, 'nobody');
        RAISE EXCEPTION '(5) bad source must be rejected';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO psy.exam_item_reviews (exam_item_id, source, verdict) VALUES (v_i, 'auto', 'maybe');
        RAISE EXCEPTION '(5) bad verdict must be rejected';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO psy.exam_jobs (exam_set_id, step, idempotency_key) VALUES (v_set, 'review', 'ci-review-step');
    EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION '(5) review must be an allowed job step';
    END;

    RAISE NOTICE 'ok (5) constraints: review_status, gen_flags, source, verdict, step review';
END;
$t$;

ROLLBACK;
