# db/migrations

SQL-миграции Postgres/Supabase (pgvector). В kickoff каталог назван `sql/migrations`; канонический путь в этом репозитории — `db/migrations/`.

Таблицы — в [docs/plan.md](../../docs/plan.md): `users`, `courses`, `lectures`, `lecture_texts`, `chunks` (эмбеддинг — отдельным решением), `glossary_terms`, `subtopics`, `questions`, `cards`, `reviews`, `settings`, `llm_usage`, `jobs`.

| Файл | Статус |
|---|---|
| [`0001_init.sql`](0001_init.sql) | схема **`psy`**, на проде |
| [`0002_llm_versions_and_term_examples.sql`](0002_llm_versions_and_term_examples.sql) | `llm_usage` версии/cache/job/step, `glossary_terms.life_example`, `questions.ordinal_in_subtopic` |
| [`0003_questions_superseded.sql`](0003_questions_superseded.sql) | `questions.superseded_at` + `generation`; unique только для active life_mcq |
| [`0004_questions_thesis_nullable_term.sql`](0004_questions_thesis_nullable_term.sql) | `questions.term_id` nullable + `source_kind`/`thesis`; `cards.term_id` nullable — **не применять без «да»** |
| [`0005_glossary_definition_source.sql`](0005_glossary_definition_source.sql) | `glossary_terms.definition_source` (`lecture`\|`textbook`\|NULL); непустые → `lecture` — **не применять без «да»** |
| [`0006_quiz_sessions.sql`](0006_quiz_sessions.sql) | `quiz_sessions` + `reviews.response_ms`/`session_id` |
| [`0007_workspaces_invites.sql`](0007_workspaces_invites.sql) | `workspaces`, `course_members`, `invites`, `users.is_system_admin`, `courses.workspace_id` + backfill — **не применять без ок**; применять один раз: `psql -v ON_ERROR_STOP=1 -f` |
| [`0008_lecture_sources_quota.sql`](0008_lecture_sources_quota.sql) | шаг 2: `user_identities` (+backfill, триггер, `resolve_identity`), `users.telegram_user_id` nullable, `lectures.media_kind` + `text`, `lecture_requests`, `quota_ledger`, `intake_sessions`, `outbox`, функции `create/confirm/cancel/refund_lecture_request`, `finalize_pending_requests`, `workspace_quota_remaining`, `queue_position` — **не применять без ок**; применять один раз: `psql -v ON_ERROR_STOP=1 -f`; SQL-тест: `tests/sql/step2_quota.sql` |
| [`0009_lecture_doc_error_codes.sql`](0009_lecture_doc_error_codes.sql) | шаг 2c (PDF/DOCX): `psy.lecture_request_error_code` (`CREATE OR REPLACE`) + коды `too_long_text` (проверка **раньше** `too_long`), `pdf_scanned`, `unsupported_format`, `folder`, `google_doc`; комментарий `lecture_requests.error_code`; `GRANT EXECUTE` для `psy_n8n`, если роль есть. Таблицы не меняются — **не применять без ок**, на проде нужно отдельное подтверждение; применять один раз, после 0008: `psql -v ON_ERROR_STOP=1 -f`; SQL-тест: `tests/sql/step2c_error_codes.sql` (после `step2_quota.sql`, оба откатываются) |
| [`0010_exam_mode.sql`](0010_exam_mode.sql) | шаг 3 (режим экзамена): `exam_sets/items/sources/chunks/jobs/intake_sessions/sessions/cards/reviews`, `exam_check_usage`, `quota_grants` (+триггер: `granted_by` только `is_system_admin`); `quota_ledger.exam_set_id` + причины `exam_done`/`exam_refund`; `outbox` + `exam_ready`/`exam_failed`; `llm_usage.exam_set_id`; функции `create/confirm/finalize/fail_exam_set`, `has_exam_quota_grant`, `grant_exam_quota`, `match_exam_chunks` (SECURITY DEFINER), `exam_check_answer_quota`, `consume_exam_check_answer`. `embedding float4[1024]` всегда, `embedding_vec vector(1024)` только если расширение уже есть. Расширений не создаёт — **не применять без ок**, на проде нужно отдельное подтверждение; применять один раз, после 0009: `psql -v ON_ERROR_STOP=1 -f`; SQL-тест: `tests/sql/step3_exam.sql`; статика: `n8n/lib/migration_0010.test.js` |

`CREATE EXTENSION` нет: `pgcrypto` / `uuid-ossp` / `vector` уже в `extensions` (на проде — проверить до применения 0010). Эмбеддинги экзамена — в `exam_chunks` (0010): всегда `float4[1024]`, опционально `vector(1024)` если расширение уже есть. Колонки embedding у `psy.chunks` (лекционные сегменты) по-прежнему нет.

Запускать на проде — только после отдельного подтверждения владельца. Локальный файл сам по себе прод не трогает.
