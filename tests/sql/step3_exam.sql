-- psy-memory-trainer / SQL-тест шага 3 (режим экзамена: наборы, квота, гранты, поиск, лимит проверок)
--
-- Предпосылки: применены 0001..0010, существует роль psy_n8n (без USAGE на служебной схеме расширений).
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sql/step3_exam.sql
-- Все данные синтетические; транзакция в конце откатывается (ROLLBACK), БД не меняется.
-- Первая же проваленная проверка бросает исключение и останавливает прогон.
-- Тест одинаково проходит с расширением vector и без него (match_exam_chunks выбирает путь сама).

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL ROLE psy_n8n;

-- ---------------------------------------------------------------------------
-- (0) Жизненный цикл: create -> confirm. Квоту не списывает, ставит 3 job, отказы
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_other uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_set2 uuid;
    c record;
    n integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000001', '9100000001', 'ci_exam_0') i;
    SELECT i.user_id INTO v_other
    FROM psy.resolve_identity('telegram', '9100000002', '9100000002', 'ci_exam_0b') i;

    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci exam course 0') RETURNING id INTO v_course;

    -- плохой ввод
    FOR n IN 1..6 LOOP
        SELECT * INTO c FROM psy.create_exam_set(
            v_user,
            CASE WHEN n = 1 THEN 'Bad Channel!' ELSE 'telegram' END,
            v_course, 'text', '{}'::jsonb,
            CASE n
                WHEN 2 THEN '[]'::jsonb
                WHEN 3 THEN '{"a":1}'::jsonb
                WHEN 4 THEN '[{"ordinal":1,"text":"  "}]'::jsonb
                WHEN 5 THEN '[{"ordinal":1,"text":"a"},{"ordinal":1,"text":"b"}]'::jsonb
                WHEN 6 THEN '[{"ordinal":"1","text":"a"}]'::jsonb
                ELSE '[{"ordinal":1,"text":"a"}]'::jsonb
            END,
            'ci');
        IF c.ok OR c.reason <> 'bad_input' THEN
            RAISE EXCEPTION '(0) case % must be bad_input, got ok=% reason=%', n, c.ok, c.reason;
        END IF;
    END LOOP;

    -- чужой курс (нет в workspace и нет членства) и неизвестный пользователь
    SELECT * INTO c FROM psy.create_exam_set(
        v_other, 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"a"}]'::jsonb, 'ci');
    IF c.ok OR c.reason <> 'bad_course' THEN
        RAISE EXCEPTION '(0) foreign course must be bad_course, got ok=% reason=%', c.ok, c.reason;
    END IF;
    SELECT * INTO c FROM psy.create_exam_set(
        gen_random_uuid(), 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"a"}]'::jsonb, 'ci');
    IF c.ok OR c.reason <> 'no_workspace' THEN
        RAISE EXCEPTION '(0) unknown user must be no_workspace, got ok=% reason=%', c.ok, c.reason;
    END IF;

    -- участник курса (студент) может готовить набор по курсу владельца
    INSERT INTO psy.course_members (course_id, user_id, role) VALUES (v_course, v_other, 'student');
    SELECT * INTO c FROM psy.create_exam_set(
        v_other, 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"a"}]'::jsonb, 'ci member');
    IF NOT c.ok THEN RAISE EXCEPTION '(0) course member must be allowed: %', c.reason; END IF;

    -- нормальное создание
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci question one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci question two')),
        'ci set 0');
    IF NOT c.ok OR c.exam_set_id IS NULL THEN RAISE EXCEPTION '(0) create failed: %', c.reason; END IF;
    v_set := c.exam_set_id;

    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'collecting'
       OR (SELECT item_count FROM psy.exam_sets WHERE id = v_set) <> 2
       OR (SELECT count(*) FROM psy.exam_items WHERE exam_set_id = v_set) <> 2
       OR (SELECT workspace_id FROM psy.exam_sets WHERE id = v_set) <> v_ws THEN
        RAISE EXCEPTION '(0) bad created set';
    END IF;

    -- новый черновик закрывает прежний как superseded (без уведомления)
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci question new"}]'::jsonb, 'ci set 0b');
    v_set2 := c.exam_set_id;
    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'failed'
       OR (SELECT error_code FROM psy.exam_sets WHERE id = v_set) <> 'superseded'
       OR (SELECT count(*) FROM psy.outbox WHERE user_id = v_user) <> 0 THEN
        RAISE EXCEPTION '(0) previous draft must be superseded silently';
    END IF;
    v_set := v_set2;

    -- чужой пользователь подтвердить не может; неизвестный набор -> bad_state
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_other, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'not_owner' THEN
        RAISE EXCEPTION '(0) expected not_owner, got ok=% reason=%', c.ok, c.reason;
    END IF;
    SELECT * INTO c FROM psy.confirm_exam_set(gen_random_uuid(), v_user, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'bad_state' THEN
        RAISE EXCEPTION '(0) unknown set must be bad_state, got ok=% reason=%', c.ok, c.reason;
    END IF;

    -- бюджетный стоп и потолок набора не меняют состояние
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 0, 0.8, 1000);
    IF c.ok OR c.reason <> 'budget_stop' THEN
        RAISE EXCEPTION '(0) zero budget must stop, got ok=% reason=%', c.ok, c.reason;
    END IF;
    UPDATE psy.exam_sets SET estimated_cost_usd = 1 WHERE id = v_set;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 0.20);
    IF c.ok OR c.reason <> 'set_cap' THEN
        RAISE EXCEPTION '(0) estimate above cap must stop, got ok=% reason=%', c.ok, c.reason;
    END IF;
    UPDATE psy.exam_sets SET estimated_cost_usd = 0.05 WHERE id = v_set;
    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'collecting' THEN
        RAISE EXCEPTION '(0) refused confirm must keep collecting';
    END IF;

    -- без квоты и без гранта -> no_quota
    UPDATE psy.workspaces SET lecture_quota = 0 WHERE id = v_ws;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'no_quota' THEN
        RAISE EXCEPTION '(0) expected no_quota, got ok=% reason=%', c.ok, c.reason;
    END IF;
    UPDATE psy.workspaces SET lecture_quota = 2 WHERE id = v_ws;

    -- успех: preparing, три job по порядку, квота не тронута
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(0) confirm failed: %', c.reason; END IF;
    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'preparing'
       OR (SELECT confirmed_at FROM psy.exam_sets WHERE id = v_set) IS NULL THEN
        RAISE EXCEPTION '(0) set must be preparing with confirmed_at';
    END IF;
    IF (SELECT string_agg(step, ',' ORDER BY created_at) FROM psy.exam_jobs WHERE exam_set_id = v_set)
       IS DISTINCT FROM 'parse,embed,generate' THEN
        RAISE EXCEPTION '(0) jobs must be parse,embed,generate in order';
    END IF;
    IF EXISTS (SELECT 1 FROM psy.exam_jobs WHERE exam_set_id = v_set AND (status <> 'queued' OR payload::text ~* 'https?:')) THEN
        RAISE EXCEPTION '(0) jobs must be queued without links';
    END IF;
    IF psy.workspace_quota_remaining(v_ws) <> 2
       OR (SELECT count(*) FROM psy.quota_ledger WHERE workspace_id = v_ws) <> 0 THEN
        RAISE EXCEPTION '(0) confirm must not charge quota';
    END IF;

    -- повторный confirm: bad_state, jobs не дублируются
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'bad_state' THEN
        RAISE EXCEPTION '(0) second confirm must be bad_state, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set) <> 3 THEN
        RAISE EXCEPTION '(0) jobs must not be duplicated';
    END IF;

    -- второй набор при активной подготовке -> busy_user
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci question busy"}]'::jsonb, 'ci busy');
    SELECT * INTO c FROM psy.confirm_exam_set(c.exam_set_id, v_user, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'busy_user' THEN
        RAISE EXCEPTION '(0) expected busy_user, got ok=% reason=%', c.ok, c.reason;
    END IF;

    -- finalize до готовности job/эталонов не списывает и не меняет статус
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'not_ready' THEN
        RAISE EXCEPTION '(0) finalize before generate must be not_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'not_ready' THEN
        RAISE EXCEPTION '(0) finalize with empty etalons must be not_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;
    IF (SELECT count(*) FROM psy.quota_ledger WHERE workspace_id = v_ws) <> 0
       OR (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'preparing' THEN
        RAISE EXCEPTION '(0) not_ready must change nothing';
    END IF;

    SELECT * INTO c FROM psy.finalize_exam_set(gen_random_uuid());
    IF c.ok OR c.reason <> 'not_found' THEN
        RAISE EXCEPTION '(0) unknown set must be not_found';
    END IF;

    RAISE NOTICE 'ok (0) create/confirm: guards, 3 ordered jobs, no charge';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (1) Грант: только is_system_admin (функция и триггер)
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_admin uuid;
    v_plain uuid;
    v_student uuid;
    v_ws uuid;
    v_course uuid;
    v_course2 uuid;
    c record;
    n integer;
    v_failed boolean;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_admin, v_ws
    FROM psy.resolve_identity('telegram', '9100000011', '9100000011', 'ci_exam_admin') i;
    SELECT i.user_id INTO v_plain FROM psy.resolve_identity('telegram', '9100000012', '9100000012', 'ci_exam_plain') i;
    SELECT i.user_id INTO v_student FROM psy.resolve_identity('telegram', '9100000013', '9100000013', 'ci_exam_student') i;
    UPDATE psy.users SET is_system_admin = true WHERE id = v_admin;

    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_admin, v_ws, 'ci exam course 1') RETURNING id INTO v_course;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_admin, v_ws, 'ci exam course 1b') RETURNING id INTO v_course2;

    -- через функцию: не админ -> отказ, строки нет
    SELECT * INTO c FROM psy.grant_exam_quota(v_plain, v_student, v_course, 'ci');
    IF c.ok OR c.reason <> 'not_admin' THEN
        RAISE EXCEPTION '(1) non-admin must get not_admin, got ok=% reason=%', c.ok, c.reason;
    END IF;
    SELECT * INTO c FROM psy.grant_exam_quota(NULL, v_student, v_course, 'ci');
    IF c.ok OR c.reason <> 'not_admin' THEN RAISE EXCEPTION '(1) NULL admin must get not_admin'; END IF;
    IF psy.has_exam_quota_grant(v_student, v_course) THEN
        RAISE EXCEPTION '(1) no grant must exist after refusal';
    END IF;

    -- прямой INSERT с granted_by не админа -> ошибка триггера
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_grants (user_id, course_id, granted_by) VALUES (v_student, v_course, v_plain);
    EXCEPTION
        WHEN insufficient_privilege THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(1) direct insert by non-admin must fail'; END IF;

    -- админ: успех, повтор идемпотентен, разные курсы независимы
    SELECT * INTO c FROM psy.grant_exam_quota(v_admin, v_student, v_course, 'ci');
    IF NOT c.ok OR c.reason IS NOT NULL OR c.grant_id IS NULL THEN
        RAISE EXCEPTION '(1) admin grant failed: %', c.reason;
    END IF;
    SELECT * INTO c FROM psy.grant_exam_quota(v_admin, v_student, v_course, 'ci again');
    IF NOT c.ok OR c.reason <> 'already_granted' THEN
        RAISE EXCEPTION '(1) repeat must be already_granted, got ok=% reason=%', c.ok, c.reason;
    END IF;
    SELECT count(*) INTO n FROM psy.quota_grants WHERE user_id = v_student AND course_id = v_course;
    IF n <> 1 THEN RAISE EXCEPTION '(1) exactly one grant row expected, got %', n; END IF;

    IF NOT psy.has_exam_quota_grant(v_student, v_course) THEN RAISE EXCEPTION '(1) grant must be visible'; END IF;
    IF psy.has_exam_quota_grant(v_student, v_course2) OR psy.has_exam_quota_grant(v_plain, v_course) THEN
        RAISE EXCEPTION '(1) grant must be per (user, course)';
    END IF;

    SELECT * INTO c FROM psy.grant_exam_quota(v_admin, gen_random_uuid(), v_course, NULL);
    IF c.ok OR c.reason <> 'bad_user' THEN RAISE EXCEPTION '(1) unknown user must be bad_user'; END IF;
    SELECT * INTO c FROM psy.grant_exam_quota(v_admin, v_student, gen_random_uuid(), NULL);
    IF c.ok OR c.reason <> 'bad_course' THEN RAISE EXCEPTION '(1) unknown course must be bad_course'; END IF;

    -- подмена granted_by на не админа тоже запрещена
    v_failed := false;
    BEGIN
        UPDATE psy.quota_grants SET granted_by = v_plain WHERE user_id = v_student AND course_id = v_course;
    EXCEPTION
        WHEN insufficient_privilege THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(1) update of granted_by to non-admin must fail'; END IF;

    RAISE NOTICE 'ok (1) grant: only is_system_admin (function + trigger)';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (2)+(4) Без гранта: finalize списывает ровно один раз (+1), повтор не добавляет строку
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    c record;
    n integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000021', '9100000021', 'ci_exam_2') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci exam course 2') RETURNING id INTO v_course;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(
            jsonb_build_object('ordinal', 1, 'text', 'ci question one'),
            jsonb_build_object('ordinal', 2, 'text', 'ci question two')),
        'ci set 2');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(2) confirm failed: %', c.reason; END IF;

    IF psy.workspace_quota_remaining(v_ws) <> 2 THEN
        RAISE EXCEPTION '(2) quota must be 2 before finalize';
    END IF;

    -- имитация конвейера; стоимость набора идёт из llm_usage.exam_set_id
    UPDATE psy.exam_items SET etalon = 'ci etalon', generated_at = now() WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;
    INSERT INTO psy.llm_usage (workflow_name, model, prompt_tokens, completion_tokens, cost_usd, exam_set_id)
    VALUES ('ci_exam', 'ci-model', 10, 10, 0.01, v_set), ('ci_exam', 'ci-model', 10, 10, 0.02, v_set);

    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok OR c.reason IS NOT NULL THEN
        RAISE EXCEPTION '(2) first finalize must be ok, got ok=% reason=%', c.ok, c.reason;
    END IF;

    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'ready'
       OR (SELECT quota_charged FROM psy.exam_sets WHERE id = v_set) IS NOT TRUE
       OR (SELECT finished_at FROM psy.exam_sets WHERE id = v_set) IS NULL
       OR (SELECT actual_cost_usd FROM psy.exam_sets WHERE id = v_set) <> 0.03 THEN
        RAISE EXCEPTION '(2) set must be ready, charged, with actual cost 0.03';
    END IF;

    -- (4) квота уменьшилась ровно на 1
    IF psy.workspace_quota_remaining(v_ws) <> 1 THEN
        RAISE EXCEPTION '(4) remaining expected 1, got %', psy.workspace_quota_remaining(v_ws);
    END IF;

    -- (2) повторный finalize идемпотентен
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok OR c.reason <> 'already_ready' THEN
        RAISE EXCEPTION '(2) second finalize must be ok/already_ready, got ok=% reason=%', c.ok, c.reason;
    END IF;
    PERFORM psy.finalize_exam_set(v_set);

    SELECT count(*) INTO n FROM psy.quota_ledger q
    WHERE q.exam_set_id = v_set AND q.reason = 'exam_done' AND q.delta = 1
      AND q.request_id IS NULL AND q.workspace_id = v_ws;
    IF n <> 1 THEN RAISE EXCEPTION '(2) expected exactly one exam_done +1, got %', n; END IF;
    SELECT count(*) INTO n FROM psy.quota_ledger q WHERE q.workspace_id = v_ws;
    IF n <> 1 THEN RAISE EXCEPTION '(2) expected exactly one ledger row, got %', n; END IF;
    IF psy.workspace_quota_remaining(v_ws) <> 1 THEN
        RAISE EXCEPTION '(2) remaining must stay 1 after repeated finalize';
    END IF;

    SELECT count(*) INTO n FROM psy.outbox o
    WHERE o.dedupe_key = 'exam_ready:' || v_set::text AND o.kind = 'exam_ready' AND o.user_id = v_user
      AND (o.payload ->> 'quota_charged')::boolean IS TRUE AND (o.payload ->> 'quota_remaining')::integer = 1;
    IF n <> 1 THEN RAISE EXCEPTION '(2) expected one exam_ready outbox row, got %', n; END IF;
    SELECT count(*) INTO n FROM psy.outbox o WHERE o.user_id = v_user;
    IF n <> 1 THEN RAISE EXCEPTION '(2) outbox must stay at one row, got %', n; END IF;

    -- fail после ready запрещён и ничего не возвращает
    SELECT * INTO c FROM psy.fail_exam_set(v_set, 'internal');
    IF c.ok OR c.reason <> 'bad_state' THEN
        RAISE EXCEPTION '(2) fail on ready set must be bad_state, got ok=% reason=%', c.ok, c.reason;
    END IF;

    RAISE NOTICE 'ok (2)+(4) finalize charges once; remaining 2 -> 1';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (3) С грантом: set ready, но exam_done нет и квота не меняется (даже при нулевой квоте)
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_admin uuid;
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_before integer;
    c record;
BEGIN
    SELECT i.user_id INTO v_admin FROM psy.resolve_identity('telegram', '9100000031', '9100000031', 'ci_exam_adm3') i;
    UPDATE psy.users SET is_system_admin = true WHERE id = v_admin;
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000032', '9100000032', 'ci_exam_3') i;

    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_admin, (SELECT id FROM psy.workspaces WHERE owner_user_id = v_admin), 'ci exam course 3')
    RETURNING id INTO v_course;
    INSERT INTO psy.course_members (course_id, user_id, role) VALUES (v_course, v_user, 'student');

    -- квота исчерпана: без гранта набор не подтвердить, с грантом можно
    UPDATE psy.workspaces SET lecture_quota = 0 WHERE id = v_ws;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci question one"}]'::jsonb, 'ci set 3');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF c.ok OR c.reason <> 'no_quota' THEN
        RAISE EXCEPTION '(3) without grant must be no_quota, got ok=% reason=%', c.ok, c.reason;
    END IF;

    SELECT * INTO c FROM psy.grant_exam_quota(v_admin, v_user, v_course, 'ci');
    IF NOT c.ok THEN RAISE EXCEPTION '(3) grant failed: %', c.reason; END IF;

    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(3) confirm with grant failed: %', c.reason; END IF;

    v_before := psy.workspace_quota_remaining(v_ws);
    UPDATE psy.exam_items SET etalon = 'ci etalon' WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done', finished_at = now() WHERE exam_set_id = v_set;

    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF NOT c.ok THEN RAISE EXCEPTION '(3) finalize with grant failed: %', c.reason; END IF;
    PERFORM psy.finalize_exam_set(v_set);

    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'ready'
       OR (SELECT quota_charged FROM psy.exam_sets WHERE id = v_set) IS NOT FALSE THEN
        RAISE EXCEPTION '(3) set must be ready with quota_charged = false';
    END IF;
    IF EXISTS (SELECT 1 FROM psy.quota_ledger q WHERE q.exam_set_id = v_set OR q.workspace_id = v_ws) THEN
        RAISE EXCEPTION '(3) grant must not write ledger rows';
    END IF;
    IF psy.workspace_quota_remaining(v_ws) IS DISTINCT FROM v_before THEN
        RAISE EXCEPTION '(3) quota must stay unchanged, was % now %', v_before, psy.workspace_quota_remaining(v_ws);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM psy.outbox o
        WHERE o.dedupe_key = 'exam_ready:' || v_set::text AND (o.payload ->> 'quota_charged')::boolean IS FALSE
    ) THEN
        RAISE EXCEPTION '(3) exam_ready outbox row expected with quota_charged = false';
    END IF;

    RAISE NOTICE 'ok (3) grant: ready, no exam_done, quota unchanged';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (5) match_exam_chunks под psy_n8n: без обращений к служебной схеме расширений
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_src uuid;
    v_a float4[] := array_fill(0::float4, ARRAY[1024]);
    v_b float4[] := array_fill(0::float4, ARRAY[1024]);
    v_c float4[] := array_fill(0::float4, ARRAY[1024]);
    c record;
    n integer;
    v_text text;
    v_score double precision;
    v_has_vec boolean;
    v_ok boolean := false;
BEGIN
    IF current_user <> 'psy_n8n' THEN
        RAISE EXCEPTION '(5) test must run as psy_n8n, got %', current_user;
    END IF;

    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000051', '9100000051', 'ci_exam_5') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci exam course 5') RETURNING id INTO v_course;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"ci q"}]'::jsonb, 'ci set 5');
    v_set := c.exam_set_id;

    INSERT INTO psy.exam_sources (exam_set_id, course_id, kind, ref)
    VALUES (v_set, v_course, 'course_konspekt', '{}'::jsonb) RETURNING id INTO v_src;

    v_a[1] := 1;
    v_b[2] := 1;
    v_c[1] := 1; v_c[2] := 1;
    INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text, embedding) VALUES
        (v_set, v_src, 0, 'синтетический фрагмент про яблоки и сад', v_a),
        (v_set, v_src, 1, 'синтетический фрагмент про груши и огород', v_b),
        (v_set, v_src, 2, 'синтетический фрагмент без эмбеддинга про яблоки', NULL);

    -- повторная вставка той же нарезки идемпотентна (ON CONFLICT по уникальному индексу)
    INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text)
    VALUES (v_set, v_src, 0, 'повтор')
    ON CONFLICT (exam_set_id, source_id, ordinal) DO NOTHING;
    SELECT count(*) INTO n FROM psy.exam_chunks WHERE exam_set_id = v_set;
    IF n <> 3 THEN RAISE EXCEPTION '(5) chunks must stay at 3 rows, got %', n; END IF;

    -- размерность эмбеддинга фиксирована (bge-m3 = 1024)
    BEGIN
        INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text, embedding)
        VALUES (v_set, v_src, 9, 'ci', ARRAY[1, 2, 3]::float4[]);
        RAISE EXCEPTION '(5) wrong embedding dimension must be rejected';
    EXCEPTION
        WHEN check_violation THEN NULL;
    END;

    SELECT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'psy.exam_chunks'::regclass AND attname = 'embedding_vec' AND NOT attisdropped
    ) INTO v_has_vec;

    -- по эмбеддингу: ближайший первым, score ~ 1; фрагмент без эмбеддинга не участвует
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, v_a, NULL, 5);
    IF n <> 2 THEN RAISE EXCEPTION '(5) embedding search must return 2 rows, got %', n; END IF;
    SELECT m.text, m.score INTO v_text, v_score
    FROM psy.match_exam_chunks(v_set, v_a, NULL, 5) m ORDER BY m.score DESC LIMIT 1;
    IF v_text <> 'синтетический фрагмент про яблоки и сад' OR v_score < 0.999 THEN
        RAISE EXCEPTION '(5) nearest chunk expected, got % / %', v_text, v_score;
    END IF;
    SELECT m.score INTO v_score FROM psy.match_exam_chunks(v_set, v_a, NULL, 5) m
    WHERE m.text = 'синтетический фрагмент про груши и огород';
    IF abs(v_score) > 0.001 THEN RAISE EXCEPTION '(5) orthogonal chunk must score ~0, got %', v_score; END IF;

    -- p_limit обрезает, косинус учитывает направление, а не длину
    v_c[1] := 5; v_c[2] := 0;
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, v_c, NULL, 1);
    IF n <> 1 THEN RAISE EXCEPTION '(5) limit 1 must return 1 row, got %', n; END IF;
    SELECT m.text INTO v_text FROM psy.match_exam_chunks(v_set, v_c, NULL, 1) m;
    IF v_text <> 'синтетический фрагмент про яблоки и сад' THEN
        RAISE EXCEPTION '(5) scaled vector must match the same chunk, got %', v_text;
    END IF;

    -- без эмбеддинга: tsvector по тексту запроса (слова через ИЛИ)
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, NULL, 'яблоки', 5);
    IF n <> 2 THEN RAISE EXCEPTION '(5) text search must return 2 rows, got %', n; END IF;
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, NULL, 'яблоки и совсем другие слова про груши', 5);
    IF n <> 3 THEN RAISE EXCEPTION '(5) OR-text search must return 3 rows, got %', n; END IF;
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, NULL, 'нет таких слов', 5);
    IF n <> 0 THEN RAISE EXCEPTION '(5) unrelated text must return 0 rows, got %', n; END IF;
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, NULL, NULL, 5);
    IF n <> 0 THEN RAISE EXCEPTION '(5) no query must return 0 rows, got %', n; END IF;

    -- эмбеддинг неверной длины -> запасной путь по тексту
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, ARRAY[1, 2, 3]::float4[], 'груши', 5);
    IF n <> 1 THEN RAISE EXCEPTION '(5) bad-dimension embedding must fall back to text, got % rows', n; END IF;

    -- эмбеддингов нет вообще -> тоже по тексту
    UPDATE psy.exam_chunks SET embedding = NULL WHERE exam_set_id = v_set;
    SELECT count(*) INTO n FROM psy.match_exam_chunks(v_set, v_a, 'груши', 5);
    IF n <> 1 THEN RAISE EXCEPTION '(5) no stored embeddings must fall back to text, got % rows', n; END IF;

    -- чужой/неизвестный набор -> пусто
    SELECT count(*) INTO n FROM psy.match_exam_chunks(gen_random_uuid(), v_a, 'яблоки', 5);
    IF n <> 0 THEN RAISE EXCEPTION '(5) unknown set must return 0 rows'; END IF;

    -- роли n8n служебная схема расширений недоступна, при этом match отработал выше
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions')
       AND has_schema_privilege('psy_n8n', 'extensions', 'USAGE') THEN
        RAISE EXCEPTION '(5) psy_n8n must not have USAGE on the extensions schema';
    END IF;
    BEGIN
        EXECUTE 'SELECT extensions.gen_random_uuid()';
    EXCEPTION
        WHEN OTHERS THEN v_ok := true;
    END;
    IF NOT v_ok THEN RAISE EXCEPTION '(5) extensions.* must be unavailable for psy_n8n'; END IF;

    RAISE NOTICE 'ok (5) match_exam_chunks (vector column present: %): embedding, text, fallbacks, no extensions.*', v_has_vec;
END;
$t$;

-- ---------------------------------------------------------------------------
-- (6) fail_exam_set: статус failed, квота не списывается, уведомление одно, хвосты job сняты
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    c record;
    n integer;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000061', '9100000061', 'ci_exam_6') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci exam course 6') RETURNING id INTO v_course;

    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        '[{"ordinal":1,"text":"ci question one"}]'::jsonb, 'ci set 6');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.confirm_exam_set(v_set, v_user, 1000000, 0.8, 1000);
    IF NOT c.ok THEN RAISE EXCEPTION '(6) confirm failed: %', c.reason; END IF;

    UPDATE psy.exam_jobs SET status = 'done', finished_at = now()
    WHERE exam_set_id = v_set AND step = 'parse';
    INSERT INTO psy.llm_usage (workflow_name, model, prompt_tokens, completion_tokens, cost_usd, exam_set_id)
    VALUES ('ci_exam', 'ci-model', 5, 5, 0.004, v_set);

    SELECT * INTO c FROM psy.fail_exam_set(v_set, 'download_failed', 'cannot fetch https://example.com/ci/x now');
    IF NOT c.ok OR c.reason IS NOT NULL THEN
        RAISE EXCEPTION '(6) fail must be ok, got ok=% reason=%', c.ok, c.reason;
    END IF;

    IF (SELECT status FROM psy.exam_sets WHERE id = v_set) <> 'failed'
       OR (SELECT error_code FROM psy.exam_sets WHERE id = v_set) <> 'download_failed'
       OR (SELECT quota_charged FROM psy.exam_sets WHERE id = v_set) IS NOT FALSE
       OR (SELECT finished_at FROM psy.exam_sets WHERE id = v_set) IS NULL
       OR (SELECT actual_cost_usd FROM psy.exam_sets WHERE id = v_set) <> 0.004 THEN
        RAISE EXCEPTION '(6) set must be failed/download_failed, not charged, cost 0.004';
    END IF;
    IF (SELECT error_detail FROM psy.exam_sets WHERE id = v_set) LIKE '%example.com%' THEN
        RAISE EXCEPTION '(6) url leaked into error_detail';
    END IF;

    SELECT count(*) INTO n FROM psy.quota_ledger q WHERE q.workspace_id = v_ws OR q.exam_set_id = v_set;
    IF n <> 0 THEN RAISE EXCEPTION '(6) failure must not touch the ledger, got % rows', n; END IF;
    IF psy.workspace_quota_remaining(v_ws) <> 2 THEN
        RAISE EXCEPTION '(6) quota must stay 2, got %', psy.workspace_quota_remaining(v_ws);
    END IF;

    IF EXISTS (SELECT 1 FROM psy.exam_jobs WHERE exam_set_id = v_set AND status IN ('queued', 'running')) THEN
        RAISE EXCEPTION '(6) open jobs must be closed';
    END IF;
    IF (SELECT count(*) FROM psy.exam_jobs WHERE exam_set_id = v_set AND status = 'done') <> 1 THEN
        RAISE EXCEPTION '(6) finished job must stay done';
    END IF;

    SELECT count(*) INTO n FROM psy.outbox o
    WHERE o.dedupe_key = 'exam_failed:' || v_set::text AND o.kind = 'exam_failed' AND o.user_id = v_user
      AND o.payload ->> 'error_code' = 'download_failed';
    IF n <> 1 THEN RAISE EXCEPTION '(6) expected one exam_failed outbox row, got %', n; END IF;

    -- повтор ничего не дублирует; finalize после провала отказывает и не списывает
    SELECT * INTO c FROM psy.fail_exam_set(v_set, 'internal');
    IF NOT c.ok OR c.reason <> 'already_failed' THEN
        RAISE EXCEPTION '(6) repeated fail must be already_failed, got ok=% reason=%', c.ok, c.reason;
    END IF;
    UPDATE psy.exam_items SET etalon = 'ci etalon' WHERE exam_set_id = v_set;
    UPDATE psy.exam_jobs SET status = 'done' WHERE exam_set_id = v_set;
    SELECT * INTO c FROM psy.finalize_exam_set(v_set);
    IF c.ok OR c.reason <> 'bad_state' THEN
        RAISE EXCEPTION '(6) finalize after fail must be bad_state, got ok=% reason=%', c.ok, c.reason;
    END IF;
    SELECT count(*) INTO n FROM psy.quota_ledger q WHERE q.workspace_id = v_ws;
    IF n <> 0 THEN RAISE EXCEPTION '(6) no charge after failed set, got % rows', n; END IF;
    SELECT count(*) INTO n FROM psy.outbox o WHERE o.user_id = v_user;
    IF n <> 1 THEN RAISE EXCEPTION '(6) outbox must stay at one row, got %', n; END IF;

    -- плохой код ошибки заменяется на internal; неизвестный набор -> not_found
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"ci q"}]'::jsonb, 'ci set 6b');
    PERFORM psy.fail_exam_set(c.exam_set_id, 'Bad Code With https://example.com/x');
    IF (SELECT error_code FROM psy.exam_sets WHERE id = c.exam_set_id) <> 'internal' THEN
        RAISE EXCEPTION '(6) bad error code must become internal';
    END IF;
    SELECT * INTO c FROM psy.fail_exam_set(gen_random_uuid(), 'internal');
    IF c.ok OR c.reason <> 'not_found' THEN RAISE EXCEPTION '(6) unknown set must be not_found'; END IF;

    RAISE NOTICE 'ok (6) fail_exam_set: no charge, one outbox row, idempotent';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (7) Лимит «проверок ответа»: 200 в месяц по Москве
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_other uuid;
    c record;
BEGIN
    SELECT i.user_id INTO v_user FROM psy.resolve_identity('telegram', '9100000071', '9100000071', 'ci_exam_7') i;
    SELECT i.user_id INTO v_other FROM psy.resolve_identity('telegram', '9100000072', '9100000072', 'ci_exam_7b') i;

    IF psy.exam_check_answer_limit() <> 200 THEN RAISE EXCEPTION '(7) limit must be 200'; END IF;
    IF psy.exam_check_answer_quota(v_user) <> 200 THEN
        RAISE EXCEPTION '(7) fresh user must have 200, got %', psy.exam_check_answer_quota(v_user);
    END IF;

    SELECT * INTO c FROM psy.consume_exam_check_answer(v_user);
    IF NOT c.ok OR c.remaining <> 199 THEN
        RAISE EXCEPTION '(7) first consume: ok=% remaining=%', c.ok, c.remaining;
    END IF;
    IF psy.exam_check_answer_quota(v_user) <> 199 THEN RAISE EXCEPTION '(7) quota must be 199'; END IF;

    IF (SELECT month_start FROM psy.exam_check_usage WHERE user_id = v_user)
       IS DISTINCT FROM date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date THEN
        RAISE EXCEPTION '(7) month_start must be the first day of the Moscow month';
    END IF;

    UPDATE psy.exam_check_usage SET used = 199 WHERE user_id = v_user;
    SELECT * INTO c FROM psy.consume_exam_check_answer(v_user);
    IF NOT c.ok OR c.remaining <> 0 THEN
        RAISE EXCEPTION '(7) 200th consume must be ok with 0 left: ok=% remaining=%', c.ok, c.remaining;
    END IF;
    SELECT * INTO c FROM psy.consume_exam_check_answer(v_user);
    IF c.ok OR c.remaining <> 0 THEN
        RAISE EXCEPTION '(7) 201st consume must be refused: ok=% remaining=%', c.ok, c.remaining;
    END IF;
    IF (SELECT used FROM psy.exam_check_usage WHERE user_id = v_user) <> 200
       OR psy.exam_check_answer_quota(v_user) <> 0 THEN
        RAISE EXCEPTION '(7) counter must stay at 200';
    END IF;

    -- счётчики независимы; прошлый месяц не мешает
    IF psy.exam_check_answer_quota(v_other) <> 200 THEN RAISE EXCEPTION '(7) other user must keep 200'; END IF;
    INSERT INTO psy.exam_check_usage (user_id, month_start, used)
    VALUES (v_other, (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') - interval '1 month')::date, 200);
    IF psy.exam_check_answer_quota(v_other) <> 200 THEN RAISE EXCEPTION '(7) previous month must not count'; END IF;

    -- неизвестный пользователь
    SELECT * INTO c FROM psy.consume_exam_check_answer(gen_random_uuid());
    IF c.ok OR c.remaining <> 0 OR psy.exam_check_answer_quota(gen_random_uuid()) <> 0 THEN
        RAISE EXCEPTION '(7) unknown user must get 0 / refused';
    END IF;

    RAISE NOTICE 'ok (7) exam check answers: 200 per Moscow month';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (8) Журнал квоты и ограничения: старое поведение 0008 не сломано, новое защищено
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_user uuid;
    v_ws uuid;
    v_course uuid;
    v_set uuid;
    v_req uuid;
    c record;
    v_failed boolean;
BEGIN
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9100000081', '9100000081', 'ci_exam_8') i;
    INSERT INTO psy.courses (user_id, workspace_id, title)
    VALUES (v_user, v_ws, 'ci exam course 8') RETURNING id INTO v_course;
    SELECT * INTO c FROM psy.create_exam_set(
        v_user, 'telegram', v_course, 'text', '{}'::jsonb, '[{"ordinal":1,"text":"ci q"}]'::jsonb, 'ci set 8');
    v_set := c.exam_set_id;

    -- ограничение 0008 осталось на месте (ON CONFLICT ON CONSTRAINT в refund/finalize_pending_requests)
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'psy.quota_ledger'::regclass AND conname = 'quota_ledger_request_reason_key' AND contype = 'u'
    ) THEN
        RAISE EXCEPTION '(8) quota_ledger_request_reason_key must still exist';
    END IF;

    -- exam_done без exam_set_id нельзя
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, delta, reason) VALUES (v_ws, 1, 'exam_done');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) exam_done without exam_set_id must be rejected'; END IF;

    -- неверный знак
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, -1, 'exam_done');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) exam_done with delta -1 must be rejected'; END IF;

    -- лекционная причина с exam_set_id нельзя
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, 1, 'lecture_done');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) lecture_done with exam_set_id must be rejected'; END IF;

    -- экзаменационная причина не может нести request_id (лекционная ссылка)
    INSERT INTO psy.lecture_requests (user_id, workspace_id, course_id, channel, source_kind, source, status)
    VALUES (v_user, v_ws, v_course, 'telegram', 'direct_url', '{}'::jsonb, 'failed')
    RETURNING id INTO v_req;
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, request_id, exam_set_id, delta, reason)
        VALUES (v_ws, v_req, v_set, 1, 'exam_done');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) exam_done with request_id must be rejected'; END IF;

    -- admin_adjust по-прежнему без request_id
    INSERT INTO psy.quota_ledger (workspace_id, delta, reason, note) VALUES (v_ws, 1, 'admin_adjust', 'ci');

    -- exam_done и exam_refund по одному набору: по одной строке
    INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, 1, 'exam_done');
    INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, -1, 'exam_refund');
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, 1, 'exam_done');
    EXCEPTION WHEN unique_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) duplicate (exam_set_id, reason) must violate unique'; END IF;
    v_failed := false;
    BEGIN
        INSERT INTO psy.quota_ledger (workspace_id, exam_set_id, delta, reason) VALUES (v_ws, v_set, -1, 'exam_refund');
    EXCEPTION WHEN unique_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) duplicate exam_refund must violate unique'; END IF;

    -- outbox принимает новые виды и по-прежнему отклоняет чужие
    INSERT INTO psy.outbox (user_id, kind, dedupe_key) VALUES (v_user, 'exam_ready', 'ci_exam_8_ready');
    INSERT INTO psy.outbox (user_id, kind, dedupe_key) VALUES (v_user, 'exam_failed', 'ci_exam_8_failed');
    INSERT INTO psy.outbox (user_id, kind, dedupe_key) VALUES (v_user, 'request_done', 'ci_exam_8_old');
    v_failed := false;
    BEGIN
        INSERT INTO psy.outbox (user_id, kind, dedupe_key) VALUES (v_user, 'exam_unknown', 'ci_exam_8_bad');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) unknown outbox kind must be rejected'; END IF;

    -- одна тренировка и один черновик на пользователя
    INSERT INTO psy.exam_sessions (user_id, exam_set_id, channel) VALUES (v_user, v_set, 'telegram');
    v_failed := false;
    BEGIN
        INSERT INTO psy.exam_sessions (user_id, exam_set_id, channel) VALUES (v_user, v_set, 'telegram');
    EXCEPTION WHEN unique_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) second open exam session must be rejected'; END IF;
    UPDATE psy.exam_sessions SET status = 'done', finished_at = now() WHERE user_id = v_user;
    INSERT INTO psy.exam_sessions (user_id, exam_set_id, channel) VALUES (v_user, v_set, 'telegram');

    -- карточки и оценки: поля как у psy.cards / psy.reviews
    INSERT INTO psy.exam_cards (user_id, exam_item_id)
    SELECT v_user, i.id FROM psy.exam_items i WHERE i.exam_set_id = v_set;
    INSERT INTO psy.exam_reviews (card_id, user_id, rating, correct, chosen_choice, check_answer_used, response_ms)
    SELECT k.id, v_user, 3, true, 'A', true, 1500 FROM psy.exam_cards k WHERE k.user_id = v_user;
    v_failed := false;
    BEGIN
        INSERT INTO psy.exam_reviews (card_id, user_id, rating, correct)
        SELECT k.id, v_user, 5, true FROM psy.exam_cards k WHERE k.user_id = v_user;
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) rating 5 must be rejected'; END IF;

    -- intake: одна сессия на пользователя, шаг из списка
    INSERT INTO psy.exam_intake_sessions (user_id, step) VALUES (v_user, 'pick_action');
    v_failed := false;
    BEGIN
        INSERT INTO psy.exam_intake_sessions (user_id, step) VALUES (v_user, 'pick_course');
    EXCEPTION WHEN unique_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) second exam intake session must be rejected'; END IF;
    v_failed := false;
    BEGIN
        UPDATE psy.exam_intake_sessions SET step = 'new_course_title' WHERE user_id = v_user;
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) foreign intake step must be rejected'; END IF;

    -- набор, на который ссылается журнал квоты, удалить нельзя (журнал — источник правды о расходе)
    v_failed := false;
    BEGIN
        DELETE FROM psy.exam_sets WHERE id = v_set;
    EXCEPTION WHEN foreign_key_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION '(8) set with ledger rows must not be deletable'; END IF;

    RAISE NOTICE 'ok (8) ledger/outbox/session constraints';
END;
$t$;

-- ---------------------------------------------------------------------------
-- (9) Права и безопасность функций: EXECUTE у psy_n8n, SECURITY DEFINER у match, нет extensions.*
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
    v_bad text;
BEGIN
    SELECT string_agg(p.proname, ', ') INTO v_bad
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'psy'
      AND p.proname IN (
          'has_exam_quota_grant', 'grant_exam_quota', 'create_exam_set', 'confirm_exam_set',
          'finalize_exam_set', 'fail_exam_set', 'match_exam_chunks', 'exam_check_answer_limit',
          'exam_check_answer_quota', 'consume_exam_check_answer', 'exam_cosine_f4',
          'quota_grants_require_admin', 'exam_chunks_sync_embedding_vec'
      )
      AND p.prosrc ~* 'extensions\s*\.';
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION '(9) functions reference the extensions schema: %', v_bad;
    END IF;

    SELECT string_agg(p.proname, ', ') INTO v_bad
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'psy'
      AND p.proname IN (
          'has_exam_quota_grant', 'grant_exam_quota', 'create_exam_set', 'confirm_exam_set',
          'finalize_exam_set', 'fail_exam_set', 'match_exam_chunks', 'exam_check_answer_limit',
          'exam_check_answer_quota', 'consume_exam_check_answer', 'exam_cosine_f4'
      )
      AND NOT has_function_privilege('psy_n8n', p.oid, 'EXECUTE');
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION '(9) psy_n8n lacks EXECUTE on: %', v_bad;
    END IF;

    -- match_exam_chunks: SECURITY DEFINER + фиксированный search_path, нет EXECUTE у PUBLIC
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'psy' AND p.proname = 'match_exam_chunks' AND p.prosecdef
          AND p.proconfig::text ~ 'search_path=psy, pg_catalog'
    ) THEN
        RAISE EXCEPTION '(9) match_exam_chunks must be SECURITY DEFINER with search_path = psy, pg_catalog';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'psy' AND p.proname IN ('match_exam_chunks', 'exam_chunks_sync_embedding_vec')
          AND (p.proacl IS NULL OR p.proacl::text ~ '(^\{|,)=X/')
    ) THEN
        RAISE EXCEPTION '(9) SECURITY DEFINER functions must not be executable by PUBLIC';
    END IF;

    -- psy.jobs экзамен не использует: у exam_jobs нет lecture_id
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'psy' AND table_name = 'exam_jobs' AND column_name = 'lecture_id'
    ) THEN
        RAISE EXCEPTION '(9) exam_jobs must not have lecture_id';
    END IF;

    RAISE NOTICE 'ok (9) grants and SECURITY DEFINER settings';
END;
$t$;

ROLLBACK;
