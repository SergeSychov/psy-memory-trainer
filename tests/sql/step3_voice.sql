-- psy-memory-trainer / SQL-тест шага 3d (озвучка «Подробнее»: флаг, кэш, лимит, общий кэш)
-- Предпосылки: применены 0001..0014, существует роль psy_n8n.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sql/step3_voice.sql
-- Данные синтетические; в конце ROLLBACK.

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL ROLE psy_n8n;

DO $t$
DECLARE
    v_user uuid; v_ws uuid; v_course uuid; v_set uuid; v_i1 uuid; v_i2 uuid;
    v_user2 uuid; v_ws2 uuid; v_course2 uuid; v_set2 uuid; v_j1 uuid;
    c record;
    V constant text := 'ci:voice';
    M constant text := 'ci-model-1';
    v_month date := date_trunc('month', now() AT TIME ZONE 'Europe/Moscow')::date;
BEGIN
    -- два пользователя, у каждого набор из двух вопросов (общий текст «Подробнее» у первых вопросов)
    SELECT i.user_id, i.workspace_id INTO v_user, v_ws
    FROM psy.resolve_identity('telegram', '9300000101', '9300000101', 'ci_voice_1') i;
    SELECT i.user_id, i.workspace_id INTO v_user2, v_ws2
    FROM psy.resolve_identity('telegram', '9300000102', '9300000102', 'ci_voice_2') i;
    INSERT INTO psy.courses (user_id, workspace_id, title) VALUES (v_user, v_ws, 'ci voice course') RETURNING id INTO v_course;
    INSERT INTO psy.courses (user_id, workspace_id, title) VALUES (v_user2, v_ws2, 'ci voice course 2') RETURNING id INTO v_course2;
    SELECT * INTO c FROM psy.create_exam_set(v_user, 'telegram', v_course, 'text', '{}'::jsonb,
        jsonb_build_array(jsonb_build_object('ordinal', 1, 'text', 'ci q1'),
                          jsonb_build_object('ordinal', 2, 'text', 'ci q2')), 'ci voice set');
    v_set := c.exam_set_id;
    SELECT * INTO c FROM psy.create_exam_set(v_user2, 'telegram', v_course2, 'text', '{}'::jsonb,
        jsonb_build_array(jsonb_build_object('ordinal', 1, 'text', 'ci q1')), 'ci voice set 2');
    v_set2 := c.exam_set_id;
    SELECT id INTO v_i1 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 1;
    SELECT id INTO v_i2 FROM psy.exam_items WHERE exam_set_id = v_set AND ordinal = 2;
    SELECT id INTO v_j1 FROM psy.exam_items WHERE exam_set_id = v_set2 AND ordinal = 1;
    UPDATE psy.exam_items SET detail_status = 'ready', detail_text = 'ci shared detail text'
    WHERE id IN (v_i1, v_j1);

    -- (1) флаг выключен
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, M);
    IF c.action <> 'refuse' OR c.reason <> 'not_enabled' THEN RAISE EXCEPTION '(1) got % %', c.action, c.reason; END IF;

    UPDATE psy.users SET voice_enabled = true WHERE id IN (v_user, v_user2);

    -- (2) нет текста «Подробнее»
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i2, V, M);
    IF c.reason <> 'no_detail' THEN RAISE EXCEPTION '(2) got %', c.reason; END IF;

    -- (3) чужой вопрос
    SELECT * INTO c FROM psy.claim_exam_voice(v_user2, v_i1, V, M);
    IF c.reason <> 'not_owner' THEN RAISE EXCEPTION '(3) got %', c.reason; END IF;

    -- (4) первая озвучка: generate, списана 1
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, M);
    IF c.action <> 'generate' OR c.detail_text IS NULL OR c.quota_left <> 99 OR c.ordinal <> 1 THEN
        RAISE EXCEPTION '(4) got % % %', c.action, c.quota_left, c.ordinal; END IF;
    IF (SELECT used FROM psy.tts_usage WHERE user_id = v_user AND month_start = v_month) <> 1 THEN
        RAISE EXCEPTION '(4) usage must be 1'; END IF;

    -- (5) повторный клик во время генерации
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, M);
    IF c.reason <> 'pending' THEN RAISE EXCEPTION '(5) got %', c.reason; END IF;

    -- (6) ошибка: failed + возврат списания
    IF NOT psy.fail_exam_voice(md5('ci shared detail text'), V, M, v_user, 'ci error') THEN
        RAISE EXCEPTION '(6) fail must update'; END IF;
    IF (SELECT used FROM psy.tts_usage WHERE user_id = v_user AND month_start = v_month) <> 0 THEN
        RAISE EXCEPTION '(6) usage must be refunded'; END IF;

    -- (7) снова generate, затем finish -> ready
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, M);
    IF c.action <> 'generate' THEN RAISE EXCEPTION '(7) got %', c.action; END IF;
    IF NOT psy.finish_exam_voice(c.text_hash, V, M, 'ci-file-id', 12.5, 1000) THEN
        RAISE EXCEPTION '(7) finish must update'; END IF;
    IF psy.finish_exam_voice(c.text_hash, V, M, '', 1, 1) THEN
        RAISE EXCEPTION '(7) empty file id must be rejected'; END IF;

    -- (8) кэш: бесплатно
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, M);
    IF c.action <> 'cached' OR c.tg_file_id <> 'ci-file-id' THEN RAISE EXCEPTION '(8) got %', c.action; END IF;
    IF (SELECT used FROM psy.tts_usage WHERE user_id = v_user AND month_start = v_month) <> 1 THEN
        RAISE EXCEPTION '(8) cache hit must be free'; END IF;

    -- (9) копия у другого пользователя с тем же текстом — из общего кэша
    SELECT * INTO c FROM psy.claim_exam_voice(v_user2, v_j1, V, M);
    IF c.action <> 'cached' THEN RAISE EXCEPTION '(9) got %', c.action; END IF;
    IF EXISTS (SELECT 1 FROM psy.tts_usage WHERE user_id = v_user2 AND used > 0) THEN
        RAISE EXCEPTION '(9) shared cache must be free'; END IF;

    -- (10) лимит 100 в месяц
    UPDATE psy.exam_items SET detail_status = 'ready', detail_text = 'ci other text' WHERE id = v_i2;
    UPDATE psy.tts_usage SET used = 100 WHERE user_id = v_user AND month_start = v_month;
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i2, V, M);
    IF c.reason <> 'limit' OR c.quota_left <> 0 THEN RAISE EXCEPTION '(10) got % %', c.reason, c.quota_left; END IF;

    -- (11) другая версия модели = новый ключ кэша
    UPDATE psy.tts_usage SET used = 0 WHERE user_id = v_user AND month_start = v_month;
    SELECT * INTO c FROM psy.claim_exam_voice(v_user, v_i1, V, 'ci-model-2');
    IF c.action <> 'generate' THEN RAISE EXCEPTION '(11) got %', c.action; END IF;

    RAISE NOTICE 'step3_voice: all checks passed';
END;
$t$;

ROLLBACK;
