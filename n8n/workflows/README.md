# n8n workflows (psy)

JSON-экспорт и `.id` файлы. Деплой: `python3 n8n/scripts/pull_workflow.py <slug>` / `push_workflow.py <slug>`. Env: `~/.config/psy-memory-trainer/n8n.env` (`N8N_API_URL`, `N8N_API_KEY`). Секреты в git не класть. `pinData` / `staticData` в экспорте быть не должно.

Сводка по плану также в [workflows/README.md](../../workflows/README.md).

## psy_01_ingest_cloud_folder

| | |
|---|---|
| Триггеры | `In — Schedule` (*/15), `In — Manual`, `In — Execute` (`course_id`) — **не активировать** |
| Credentials | `psy Supabase (psy_n8n)`, `Google Drive account` |
| Идемпотентность | `lectures (course_id, external_file_id)`; jobs `extract_audio:<lecture_id>` |
| Читает | `psy.courses` |
| Пишет | `psy.lectures`, `psy.jobs` |
| Успех | новая лекция `queued` + job `extract_audio` queued; kick psy_02 (wait=false) |
| Ошибка | Drive list error → ветка error HTTP (без failed lecture) |

Правило: элементы `folder_path`, начинающиеся с `_`, пропускаются.

## psy_02_extract_audio

| | |
|---|---|
| Триггеры | `In — Manual`, `In — Execute` |
| Credentials | `psy Supabase (psy_n8n)`, `Google Drive account`, `psy Whisper token` |
| Идемпотентность | claim `SKIP LOCKED`; enqueue `transcribe:<lecture_id>` |
| Читает | `psy.jobs`, health whisper |
| Пишет | `psy.jobs`, `psy.lectures` |
| Успех | `audio_ready`, opus в `/data/audio`, job transcribe queued, kick psy_03 |
| Ошибка | `409` → queued (attempts−1); иначе retry queued / после 3 → job+lecture `failed`; cleanup inbox |

Таймауты HTTP: fetch/extract 60 мин.

## psy_03_transcribe

| | |
|---|---|
| Триггеры | `In — Manual`, `In — Execute` |
| Credentials | `psy Supabase (psy_n8n)`, `psy Whisper token` |
| Идемпотентность | claim; upsert `lecture_texts` / `chunks` по ключам; enqueue `konspekt:<lecture_id>` `ON CONFLICT DO NOTHING` |
| Читает | `psy.jobs`, `psy.lectures`, `psy.glossary_terms`. Список курса с диска whisper — по `prompt_key` = `course_id`, в JSON workflow его нет |
| Пишет | `psy.lecture_texts`, `psy.chunks`, `psy.lectures`, `psy.jobs` (в т.ч. job `konspekt`) |
| Успех | `transcribed`, chunks ordinal с 1; opus не удалять; job `konspekt` queued; `Fin — Kick psy_04` (wait=false, `onError: continueRegularOutput`) |
| Ошибка | как в psy_02 (без delete opus) |

`workflow_version` (`psy_03_transcribe_v3`) пишется в `psy.jobs.payload`. v3 добавляет в тело `/transcribe` поле `prompt_key` из `course_id`. Текст списка по-прежнему не в workflow: его читает сервис из файла на хосте. Таймаут transcribe: 180 мин. JSON в git остаётся `active: false`. На инстанс его кладёт только `python3 n8n/scripts/push_workflow.py psy_03_transcribe` после подтверждения владельца. До этого живой n8n шлёт прежний запрос, сервис его принимает.

## Общие правила psy_04 / psy_05

- Имена узлов `{Zone} — {Verb}`: `In` / `Run` / `Load` / `LLM` / `DB` / `Fin` / `Shared` / `NOTE`.
- Порядок: `Run — Init Constants` → `Load — Backfill` (добавить недостающие jobs) → `Run — Create Job` (claim `SKIP LOCKED`, `attempts < 3`, зависший `running` > 4 ч) → `Run — Has Job`.
- DeepSeek **только** через `Shared — DeepSeek*` (HTTP `POST https://api.deepseek.com/chat/completions`, credential `DeepSeek account`, тип `deepSeekApi`). Модель `deepseek-flash`, `thinking: {"type":"disabled"}`. Из `usage` берутся `prompt_tokens`, `completion_tokens`, `prompt_cache_hit_tokens`/`prompt_cache_miss_tokens`.
- Каждый вызов → строка `psy.llm_usage` (`prompt_version`, `workflow_version`, `job_id`, `step`, `prompt_cache_hit_tokens`, `cost_usd`).
- Цены (peak, USD за 1M токенов) лежат в `Run — Init Constants`: miss 0.3, hit 0.006, out 1.2. `monthly_budget_usd = 5`, остановка на 80 %, `max_cost_usd_per_lecture = 0.30`. Через `In — Execute` лимиты можно только **понизить** (`max_cost_usd_per_lecture`, `monthly_budget_usd`, для psy_04 ещё `konspekt_single_call_max_input_tokens`).
- Ошибка: `Fin — Fail Context` → `Fin — Fail Job`. `409` → `queued`, attempts−1. Иначе `queued`, на 3-й попытке job и lecture → `failed`. Исключения (job `failed` сразу, attempts=3, статус лекции **не меняется**): `budget_exceeded`, «cards exist», `empty_transcript`, `empty_konspekt` (LLM не вызывается).
- В SQL `queryReplacement` — массив; JSON передаётся строкой и кастуется `::jsonb`. `workflow_version` пишется в `psy.jobs.payload`.
- Зависит от миграции `0002_llm_versions_and_term_examples.sql` (колонки `llm_usage.*`, `glossary_terms.life_example`, `questions.ordinal_in_subtopic` и partial unique index). Триггеров по расписанию нет: workflow запускаются kick-ом предыдущего шага или вручную (`In — Manual` / backfill).

## psy_04_konspekt

| | |
|---|---|
| Триггеры | `In — Manual`, `In — Execute` (passthrough; опц. `konspekt_single_call_max_input_tokens`, `max_cost_usd_per_lecture`, `monthly_budget_usd` — только вниз) — **не активировать** |
| Credentials | `psy Supabase (psy_n8n)`, `DeepSeek account` |
| Промпты | `konspekt_v2` (single / map-часть), `konspekt_reduce_v1` (склейка); system prompt читается из `prompts/*.md` при сборке |
| Идемпотентность | job `konspekt:<lecture_id>`; `lecture_texts` upsert по `lecture_id`; enqueue `terms:<lecture_id>` `ON CONFLICT DO NOTHING` |
| Читает | `psy.jobs`, `psy.lectures`, `psy.lecture_texts`, `psy.chunks`, `psy.glossary_terms`, `psy.llm_usage` (траты за месяц и по лекции) |
| Пишет | `psy.lecture_texts.konspekt_md` + `llm_model`, `psy.lectures`, `psy.jobs`, `psy.llm_usage` |
| Backfill | `lectures.status = 'transcribed'` без job `konspekt:<id>` → queued |
| Успех | `konspekt_ready`, job `done` (`payload.konspekt_result`: mode, parts, prompt_versions, токены, cost_usd), job `terms` queued, `Fin — Kick psy_05` (wait=false) |
| Ошибка | общие правила; пустой транскрипт / `budget_exceeded` → job `failed`, лекция остаётся в прежнем статусе |

Режим: оценка входа `символов / 2` токенов. `<= konspekt_single_call_max_input_tokens` (80 000) — один вызов. Иначе map: части по ~50 % лимита с перекрытием 1–2 сегмента → `Shared — DeepSeek` на каждую часть → `LLM — Collect Parts` → `LLM — Reduce Prep` → `Shared — DeepSeek Reduce`. Бюджетный предохранитель (`LLM — Budget Guard`) считает прогноз до первого вызова.

## psy_05_terms_questions

| | |
|---|---|
| Триггеры | `In — Manual`, `In — Execute` (passthrough; опц. `max_cost_usd_per_lecture`, `monthly_budget_usd` — только вниз) — **не активировать** |
| Credentials | `psy Supabase (psy_n8n)`, `DeepSeek account` |
| Промпты | `extract_terms_v2`, `fill_term_definitions_v2`, `gen_questions_v5`; валидатор + `subtopic_questions.js` встроены в Code при сборке |
| Kick | `only_subtopic_ordinals: [1,2]`, `skip_terms_extract: true` — догон без extract и без перегенерации других подтем |
| Глоссарий | `definition_source` (`lecture`\|`textbook`); textbook не перезаписывается fill/UPSERT |
| Тезисы | только из своей `##` секции конспекта (`pickOwnKonspektSection`) |
| Фрагменты | konspekt ≤ ~5.5k (секция ± сосед; miss-окно по позиции подтемы), transcript ≤ ~7k (хиты ±1; без chunks — нарезка transcript ~1k) |
| Термины | soft (`parseOk`): пустой extract → course gate / `no_terms_available`; hard parse → Fail Context. Перед MCQ: heuristic + LLM fill пустых definition. MCQ только по терминам **своей** подтемы с definition (без clone-fallback) |
| Merge thin | только при совпавшей `##` и длине primary < 400; score 0 не сливает |
| Идемпотентность | job `terms:<lecture_id>`; `subtopics` по `(lecture_id, ordinal)`; `glossary_terms` по `(course_id, canonical)`; active `questions` по `(subtopic_id, ordinal_in_subtopic) WHERE kind='life_mcq' AND superseded_at IS NULL` |
| Читает | `psy.jobs`, `psy.lectures`, `psy.lecture_texts`, `psy.chunks`, `psy.glossary_terms`, `psy.cards` (только active life_mcq), `psy.llm_usage` |
| Пишет | `psy.glossary_terms`, `psy.subtopics`, `psy.questions` (insert/update active; trim → `superseded_at`, без DELETE), `psy.lectures`, `psy.jobs`, `psy.llm_usage` |
| Backfill | `lectures.status = 'konspekt_ready'` без job `terms:<id>` → queued |
| Успех | `questions_ready`, job `done`, `payload`: `terms_count`, `subtopics_count`, `questions_count`, `short_questions` (подтемы с `< 8` активных), `llm_calls`, `cost_usd` |
| Ошибка | общие правила; active `cards exist` / `empty_konspekt` / budget → job `failed`, лекция не меняется; 0 вопросов всего → job `failed` (`no_questions_generated`) |

Термины: определение из другой лекции не перезаписывается (перезапись только для той же лекции или при пустом определении); `aliases` объединяются; `lecture_id` ставится, если был `NULL`; `life_example` следует за принятым определением. Подтемы вне нового списка удаляются только если карточек нет.

Вопросы (цикл `Run — Loop Subtopics`, batch 1): тезисы фрагмента + свои термины + УЖЕ_ИСПОЛЬЗОВАНО (stem и пары термин–ответ из active вопросов лекции) → `gen_questions_v4` → валидатор (8–12, similarity dedupe) → при нехватке **один** retry → `finalizeQuestions` перемешивает `correct_choice` (seed по stem, доля буквы ≤ 35%) → upsert. Лучше меньше уникальных, чем клоны (`shortfall`). Подтема без своих терминов с definition пропускается (`short_questions`).

**Бюджет (оценка v6):** terms + fill_defs + ~8×(questions±retry). Пиковые цены DeepSeek → ориентир **~$0.06–0.12** на лекцию при 8 подтемах; потолок **$0.30**, цель **≤ $0.10**. Рост vs v5: +1 fill-call (~$0.01–0.02), чуть длиннее user (тезисы/used); экономия — нет clone-fallback и меньше бессмысленных retry.

## psy_08_telegram_quiz

| | |
|---|---|
| Триггер | `In — Telegram` (`message` + `callback_query`), credential **TelegramStudy** (`@natasha_study_bot`) |
| Credentials | `TelegramStudy`, `psy Supabase (psy_n8n)`, `psy Whisper token` (чтение `.txt`/`.md` из `inbox/` через `/source/extract-text`), `psy File Push Secret` (файл из чата: Worker скачивает его у Telegram и сам кладёт в `inbox/`, см. `docs/upload_v1_stage2.md`) |
| Логика | `n8n/lib/quiz_session.js` (встраивается при `build_psy_08_telegram_quiz.py`); без LLM. Диалог `/new` — в `psy_09` (адаптер здесь) |
| Доступ | `/start` создаёт `users` + `workspaces`; курсы — свои (`workspace`) или `course_members`; приглашение `?start=<код>` |
| Команды | `/start`, `/help`, `/quiz`, `/stop`, **`/new`**, **`/exam`** (+ `/cancel`, `/status` — только для диалога загрузки/экзамена); владельцу: `/invite`, `/invites`. Слэш-команды работают как раньше |
| Нижняя панель | постоянный `ReplyKeyboardMarkup` (`resize_keyboard` + `is_persistent`): в простое — «Квиз», «Экзамен», «Добавить лекцию», «Справка» (2+1+1); в режиме — «Стоп», «Справка». Билдер `tg_send(..., reply_keyboard=True)` вешает панель на **все plain**-outs (welcome, plain-ветки intake/exam/train, ошибки, итог, stop…). Сообщения с **inline** клавиатурой панель не дублируют (в Telegram один `reply_markup`); sticky-панель остаётся с прошлого plain. `/start` и welcome нового пользователя: одно сообщение, панель прикреплена к нему самому (отдельного сообщения-«заглушки» нет). Inline `menu:*` — на `/help`. `remove_keyboard` нигде нет |
| Inline меню | Под сообщением — только контекст (курсы, Отмена, ответы A–D). Главное меню на нижней панели, не дублируется inline. Normalize: подписи панели и устаревшие `menu:*` → те же `command`, что `/quiz`…`/help` (точное сравнение после trim; «Квиз по теме» остаётся текстом). В ожидании ввода (`await_source`, список экзамена, «своими словами») кнопки ведут себя как команды, не как текст ответа. Слово «Стоп» в ответе студента = кнопка/команда `/stop` |
| Сессия | 10 MCQ; приоритет неотвеченных; A–D inline; «Дальше»; итог X/10 + подтемы с ошибками |
| Пишет | `psy.users`/`workspaces` (ensure), `psy.invites`/`course_members`, `psy.quiz_sessions`, `psy.cards`, `psy.reviews` |
| Зависимость | миграции `0006_quiz_sessions.sql`, `0007_workspaces_invites.sql`; для `/new` — `0008_lecture_sources_quota.sql` (`psy.intake_sessions`; без неё `Load — Intake Session` мягко падает, квиз работает) и workflow **`psy_09_lecture_core`** (id в `psy_09_lecture_core.id`, `local` до первого импорта; после импорта пересобрать `psy_08 --local`) |
| Адаптер `/exam` (шаг 3) | `Load — Exam Session` (`exam_intake_sessions` + открытая `exam_sessions` + `data`; мягко падает без `0010`) → `Run — Route` **до** `/new`: intake (`/exam`, `/exam_status`, `exam:ok\|cancel\|…\|train:N`, текст/файл при открытом диалоге) → `exam_intake`; тренировка (`exam:ans\|rate\|check\|next\|flag\|more\|mode\|stop`, текст при открытой `exam_sessions`, `/stop`) → `exam_train` (`EXAM_TRAINING_WIRED=True`). Кнопка «Подробнее» (`exam:more:<i>`, `EXAM_DETAIL_WIRED=True`, миграция 0013): кеш `detail_status=ready` → сразу 1–2 сообщения; иначе `enqueue_exam_detail_item` + статусная фраза. Scratch `exam_intake_sessions.data.train=true` не считается открытым intake. `/exam` при открытой загрузке лекции/тренировке и `/new` при открытом экзамене/тренировке — короткий отказ. Intake: `Exec — psy_11` → `Run — Exam Bridge` → при `start_training` handoff в `exam_train`, иначе `IF — Exam Kb`. Тренировка: Load items/cards/session/quota → `exam_session`+FSRS → persist + optional check-answer LLM + flag + detail → `IF — Train Kb`. `/stop` закрывает тренировку (итог) и при необходимости квиз |
| Адаптер `/new` | `Run — Normalize` → `incoming_event` (IncomingEvent: command/text/button/file; `voice`→`audio`) · `Load — Intake Session` · `Run — Route` отдаёт `lecture_intake` **до** старых веток: `/new`, `/cancel`, `/status`, `new:*`, текст/файл при открытой незаистёкшей `intake_sessions` (остальные callbacks квиза не трогаются; `/stop` — квиз; неизвестный пользователь → «Напишите /start») · `LIMITS.chat_files_enabled=false` (до Telegram egress option A): любой файл из чата → отказ до getFile, квота не списывается, `await_source` жив; при `true` снова: файл принятого формата и ≤ `chat_file_max_bytes` (12 КБ) → `TG — Get File` → медиа/`pdf`/`docx`: `HTTP — Whisper Inbox Upload`, `.txt/.md`: декод UTF-8 → `kind=text` → `Exec — psy_09 Lecture Core` (wait) → `Run — Intake Render` (escapeHtml) → `IF — Intake Kb` / `Out — Intake Plain` |
| Версия | `psy_08_telegram_quiz_v4` (v3 + адаптер `/exam`); экспорт: `python3 n8n/scripts/build_psy_08_telegram_quiz.py --local` (без webhookId) |
| Активация | только этот workflow; импорт с сохранением active (как в PR #17); перед activate — `getWebhookInfo` |

## Шаг 2 (загрузка лекции) — библиотеки и workflow-билдеры

Чистые функции (без n8n/DB): `n8n/lib/source_links.js`, `channel_core.js`, `lecture_intake.js`. Миграция `0008_lecture_sources_quota.sql` и эндпоинты whisper `/source/probe`, `/source/fetch`, `/inbox/upload` — в PR-A. Workflow `psy_09_lecture_core`, `psy_10_pipeline_dispatcher`, патч `psy_02` и адаптер `/new` в `psy_08` (v3) — **отдельный PR-B**, после «ок» на миграцию и деплой whisper. JSON собран локально (`--local`, `active=false`, без `webhookId`, `.id` = `local`). **В живой n8n не импортированы.** Адаптер `/new` в `psy_08` (v3) собран локально, квиз не меняет.

**Шаг 2c (PDF/DOCX, ветка `feat/step2c-pdf-docx`):** `lecture_intake.js` получил эффект `extract_text` (вход: `{kind, url}` или `{path}` из `inbox/`) и цепочку `probe_source`/`upload_inbox` → `extract_text` → `create_request` (`source_kind='text'`, текст в `source.text`). Для неё в `psy_09` нужен **третий раунд** эффектов (копия `build_round`; сейчас в билдере 2) и ветка `extract_text` → `POST /source/extract-text` whisper; в `psy_08` pdf/docx из чата уходят в `/inbox/upload` файлом (не декодируются как UTF-8), ядру передаётся `inbox_path` и признак документа (`document=pdf|docx` в эффекте `upload_inbox`). Коды отказов: `unsupported_format`, `unsupported_link`, `folder`, `google_doc`, `pdf_scanned`, `too_long_text`, `too_large`, `too_long`, `not_public`, `download_failed`, `text_too_short` — у каждого своя фраза. Миграция `0009_lecture_doc_error_codes.sql` (маппинг кодов для `finalize_pending_requests`). Билдеры `psy_08`/`psy_09` и whisper — отдельные изменения; в живую n8n ничего не импортировано.

## psy_09_lecture_core

| | |
|---|---|
| Триггер | `In — Execute` (только Execute Workflow; вызывает адаптер канала, `waitForSubWorkflow: true`) — **не активировать** |
| Credentials | `psy Supabase (psy_n8n)`, `psy Whisper token`, для списка папки Google Диска ещё `Google Drive account` (как у psy_01, нового ключа нет) |
| Вход | `IncomingEvent` или `{ incoming_event: {...} }`; допы адаптера (не входят в IncomingEvent): `inbox_path` (файл уже в `inbox/`), `file_text` (текст `.txt/.md`) |
| Выход | один item `{ outgoing: OutgoingMessage[] }` |
| Логика | `source_links.js` + `channel_core.js` + `folder_upload.js` + `lecture_intake.js` встраиваются при сборке (без `require`/`exports`); `step()` и `onEffectResult()` |
| Читает | `psy.resolve_identity`, `psy.intake_sessions`, `psy.courses` (квота workspace курса), `users.folder_upload`, даты и origin лекций курса, `workspace_quota_remaining`, `psy.lecture_requests` (active), `queue_position` |
| Пишет | `psy.intake_sessions` (upsert/DELETE), через SQL-функции: `create_lecture_request`, `confirm_lecture_request`, `cancel_lecture_request`, `enqueue_folder_lectures` |
| Эффекты | `Run — Switch Effect` по `effects[0].type`: `probe_source` · `upload_inbox` · `extract_text` · `create_request` · `confirm_request` · `cancel_request` · `show_status` · `ensure_course` · `list_yandex_folder` (`POST /source/list-folder`, без ключа API) · `list_drive_folder` (`POST /drive/list-folder`, credential `Google Drive account`) · `enqueue_folder` (`psy.enqueue_folder_lectures`) · `extract_folder_docs` (`POST /source/extract-docs`, только после «Загрузить», лекции без аудио). **3 раунда**, линейно. Папка только при `users.folder_upload`. До «Загрузить» файлы не скачиваются |
| Ошибки | HTTP/SQL: `onError: continueRegularOutput`, человеческий текст из lib; ошибка редьюсера/контекста → «внутренняя ошибка» и сессия не трогается |
| Версия | `psy_09_lecture_core_v1`; константы в `Run — Init Constants` (`monthly_budget_usd=5`, `stop_ratio=0.8`, `daily_cap=10`) |
| Экспорт | `python3 n8n/scripts/build_psy_09_lecture_core.py --local` (без API). Без флага скрипт ничего не делает; `--deploy` — только после «ок» владельца |

## psy_10_pipeline_dispatcher

| | |
|---|---|
| Триггер | `In — Schedule`, каждые 2 мин. Единственный новый workflow шага 2, который активируется (после живой проверки и «ок») |
| Credentials | `psy Supabase (psy_n8n)`, `psy Whisper token`, `TelegramStudy` |
| Зачем | после `409 busy` psy_02/psy_03 возвращают job в `queued`, но никто не перезапускает; плюс `finalize` заявок и уведомления |
| Шаги | `DB — Has Queued Jobs` (одна SELECT: queued `extract_audio\|transcribe\|konspekt\|terms` с `attempts<3`, активные/confirming заявки, outbox, уборка inbox) → `IF — Has Work` (нет работы → стоп) → `GET /health` → kick `psy_02`/`psy_03` (только если whisper не busy и есть queued) и `psy_04`/`psy_05` (whisper не нужен) — всё `wait=false`, `onError: continue` → `psy.finalize_pending_requests()` |
| Уборка | строки finalize `outcome=cleanup` → `/files/delete` → `inbox_cleaned_at` |
| Outbox | claim ≤ 20 строк (`attempts+1`, `SKIP LOCKED`, join `user_identities` telegram) → `renderNotification` → Telegram `sendMessage` (HTML + escape, без клавиатуры) → `sent`; при сбое — retry, после 3 попыток `failed` |
| Пишет | `psy.outbox`, `psy.lecture_requests.inbox_cleaned_at`; остальное — внутри `finalize_pending_requests` (статус заявки, квота `+1` только по успеху) |
| Workflow ids | `psy_02`/`03`/`04`/`05` берутся из `.id` при сборке |
| Версия / экспорт | `psy_10_pipeline_dispatcher_v1`; `python3 n8n/scripts/build_psy_10_pipeline_dispatcher.py --local` (`--deploy` — только после «ок») |

## Шаг 3 (режим «Экзамен») — psy_11 и psy_12

Библиотеки: `n8n/lib/exam_parse.js`, `exam_intake.js`, `exam_session.js`, `exam_training.js` (клей адаптера). Миграция `db/migrations/0010_exam_mode.sql`. JSON собран локально (`--local`, `active=false`, без `webhookId`; `psy_11`/`psy_12` `.id` = `local`), **в живую n8n не импортирован**. Общие узлы билдеров — `n8n/scripts/_exam_common.py`.

## psy_11_exam_core

| | |
|---|---|
| Триггер | `In — Execute` (только Execute Workflow из адаптера канала, `waitForSubWorkflow: true`) — **не активировать** |
| Credentials | `psy Supabase (psy_n8n)`, `psy Whisper token` |
| Вход / выход | `IncomingEvent` или `{ incoming_event }` → один item `{ outgoing: OutgoingMessage[] }` (+ флаг `start_training` для адаптера) |
| Логика | `exam_parse.js` + `exam_intake.js` встраиваются при сборке (в модульной обёртке: имена верхнего уровня не пересекаются с `lecture_intake`); `step()` и `onEffectResult()` |
| Эффекты | `probe_source` / `extract_text` (те же HTTP whisper, что в psy_09) · `parse_list` (правила; вызов DeepSeek в билдере не выполняется, при бюджете ≥ 80 % и сбое чтения бюджета — только правила) · `create_exam_set` · `attach_source` · `confirm_exam_set` · `cancel_exam` (→ `fail_exam_set` с `cancelled`) · `show_exam_status` · `start_training` (проверка владельца/готовности, передача адаптеру). **4 раунда**, линейно |
| Пишет | `psy.exam_intake_sessions` (upsert/DELETE), через SQL-функции `create_exam_set`, `confirm_exam_set` (квота не списывается), `fail_exam_set` |
| Экспорт | `python3 n8n/scripts/build_psy_11_exam_core.py --local` |

## psy_12_exam_dispatcher

| | |
|---|---|
| Триггер | `In — Schedule`, каждые 2 мин — **не активировать** до живой проверки и «ок» |
| Credentials | `psy Supabase (psy_n8n)`, `psy Whisper token` (`/source/extract-text`; `GET /health` без токена), `DeepSeek account`, `TelegramStudy` |
| Env (имена) | `OLLAMA_BASE_URL` (дефолт в коде `http://ollama:11434`), `OLLAMA_EMBED_MODEL` (дефолт `bge-m3`, dim 1024); `$env` в try/catch — если закрыт (n8n 2.x), остаются дефолты |
| Очередь | один job за тик: `psy.exam_jobs` `parse` → `embed` → `generate` → `review` → (после ready) `detail` (`SKIP LOCKED`, `attempts<3`); конец — `finalize_exam_set` / опционально `enqueue_exam_detail` (флаг `detail_pregen_enabled`, по умолчанию выкл) / `fail_exam_set` |
| parse | собирает `exam_chunks` из конспектов курса, глоссария и дополнительных материалов (нарезка 800 / перекрытие 100, ≤ 1500 чанков); транскрипты не нарезаются; пусто → `no_knowledge_base`. Доп. файлы уходят в `/source/extract-text` по одному через Loop (у whisper 2 слота, сверх — `409 busy`, и файл пропускался); пока whisper занят — parse тоже ждёт |
| embed | Ollama `/api/embeddings` (bge-m3, 1024), по одному чанку через Loop (параллельные запросы упирались в таймаут 60 с). Пока whisper занят (`/health busy=true`) — пропуск тика. Ollama недоступна → job `done` с пометкой `keyword_fallback`, поиск идёт по `tsv` |
| generate | по вопросу: retrieval (`match_exam_chunks`) → DeepSeek flash (`thinking: disabled`) → эталон только по фрагментам; нет фрагментов → `grounded:false`, `coverage='weak'`. Оценка токенов `символов / 2`; потолок набора **$0.20**, остановка месяца при 80 % от $5; цены miss 0.3 / hit 0.006 / out 1.2; каждый вызов → `psy.llm_usage` с `exam_set_id` |
| detail (0013) | авто-предгенерация **выкл** (`detail_pregen_enabled=false`, порог `detail_pregen_since`); при включении — только наборы `finished_at >= since`, один раз без оживления done/failed. Клик — всегда (`payload.item_id` + notify; ≤2 перезапуска failed → `failed_permanent`). Батч `detail_batch` (5); retrieval 12/24; DeepSeek flash, `exam_detail_v1`, temp 0.3, max_tokens ~2200. Гейт `detailGate` — отдельный потолок `item_count × 0.005` (не `set_cap`); провал → `skipped_budget`. `llm_usage.step=exam_detail`. См. `docs/exam_detailed_explanation.md` |
| Outbox | `exam_ready` / `exam_failed` / `exam_detail` → Telegram (HTML + escape); `cancelled`/`superseded` пропускаются; для `no_knowledge_base`, `budget_stop`, `set_cap`, `generation_incomplete`, `job_timeout` добавлены фразы |
| Экспорт | `python3 n8n/scripts/build_psy_12_exam_dispatcher.py --local` |
| **Перед активацией** | В билдере `psy_10` claim outbox уже ограничен `kind IN (request_done, request_failed, request_expired)` — `exam_*` отдаёт `psy_12`. На живой инстанс фильтр попадёт только после пересборки/импорта `psy_10` (STOP 3, с бэкапом) |

