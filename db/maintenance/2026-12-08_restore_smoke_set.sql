-- 2026-12-08: восстановить служебный набор flag_button_smoke на самом раннем курсе test_course (проверка psy_13). Идемпотентно.
-- Набор в статусе failed, чтобы не попадать в список экзаменов пользователя; вопрос уже отмечен (ожидание проверки already_flagged).
WITH tc AS (SELECT id, user_id FROM psy.courses WHERE title='test_course' ORDER BY created_at, id LIMIT 1),
ws AS (SELECT id FROM psy.workspaces WHERE owner_user_id=(SELECT user_id FROM tc)),
es AS (
  INSERT INTO psy.exam_sets (user_id, workspace_id, course_id, channel, status, title, item_count, error_code, source_kind)
  SELECT tc.user_id, ws.id, tc.id, 'telegram', 'failed', 'flag_button_smoke', 1, 'smoke_stub', 'smoke'
  FROM tc, ws
  WHERE NOT EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.course_id=tc.id AND x.title='flag_button_smoke')
  RETURNING id
),
it AS (
  INSERT INTO psy.exam_items (exam_set_id, ordinal, question_text, etalon, review_status, manual_lock, flag_count, flagged_at)
  SELECT es.id, 1, 'Служебная заглушка для проверки кнопки «Ошибка в вопросе» (не вопрос курса).', 'Служебная заглушка.', 'legacy', true, 1, now()
  FROM es RETURNING id
)
SELECT (SELECT count(*) FROM es) sets, (SELECT count(*) FROM it) items;
