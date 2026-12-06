# Подробное объяснение в тренировке экзамена («Подробнее»)

Черновик шага 3c. Короткие ответы (эталон 2–5 предложений + A–D) не меняются. После фидбека A–D и сообщения с эталоном появляется кнопка «Подробнее» → текст около одной страницы А4 (цель 2500–3300 знаков, максимум 3800).

## Что видит пользователь

1. Отвечает на вопрос (A–D или своими словами).
2. Видит короткий фидбек / эталон и кнопку **Подробнее** (отдельная строка; порядок остальных кнопок не меняется).
3. Нажатие:
   - если текст уже готов (кеш) — 1–2 сообщения plain text с заголовком «Подробнее:»;
   - если ещё готовится — «Уже готовлю подробное объяснение…»;
   - если нет — «Готовлю подробное объяснение, пришлю через пару минут.» (через пару минут приходит outbox);
   - лимит бюджета — «Подробное объяснение сейчас недоступно (лимит бюджета)»;
   - лимит кликов (100/мес) — отказ без новой задачи;
   - после нескольких неудачных генераций — «Не получилось подготовить подробное объяснение для этого вопроса.» (`failed_permanent`, без новой задачи).
4. Нажатие на старом сообщении (другой вопрос) допустимо: показывается подробность того вопроса. Состояние тренировки (фаза, индекс, оценки) не меняется.

Флаг `EXAM_DETAIL_WIRED` в билдере psy_08: при `false` кнопка снимается, тапы игнорируются.

## Поток

```
finalize_exam_set (ready)
  → IF detail_pregen_enabled                    # по умолчанию ВЫКЛ
       AND finished_at >= detail_pregen_since
       → enqueue_exam_detail(set)               # один раз, БЕЗ оживления done/failed
       → psy_12 step=detail, batch ≤ 5
            retrieval (detail_top_k=12 / pool=24)
            detailGate (отдельный потолок, не set_cap)
            DeepSeek flash, exam_detail_v1 → exam_items.detail_*
            llm_usage step=exam_detail

клик «Подробнее» (всегда, независимо от флага предгенерации)
  → enqueue_exam_detail_item(user, item)
       ready → сразу отдать текст из psy_08
       свежий pending (< 30 мин) → «Уже готовлю…» (без новой задачи)
       failed после retry_limit (2) → failed_permanent
       none / failed / stale pending → pending + поставить/оживить job detail (notify)
         → psy_12 → outbox exam_detail

ручной повтор набора (не из n8n): requeue_exam_detail(set) — оживляет done/failed
```

Идемпотентность очереди: ключи `exam_detail:<set>` и `exam_detail_item:<item>` уникальны.

- **Авто** (`enqueue_exam_detail`): при конфликте — `DO NOTHING` (не оживляет `done`/`failed`). Берёт только вопросы `detail_status=none`.
- **Клик** (`enqueue_exam_detail_item`): при `done`/`failed` оживляет строку (`queued`, `attempts=0`); при `queued`/`running` — no-op. Перезапуск после `failed` (и stale pending) увеличивает `detail_attempts`; после лимита (2) — `failed_permanent` без новой задачи и без списания клика. Если оживить не удалось — статус вопроса откатывается (`enqueue_failed`), клик не «сгорает» зря.
- **Ручной** (`requeue_exam_detail`): оживляет `done`/`failed` набора; n8n сам не вызывает.

Окончательный провал задачи detail (attempts исчерпаны / expire): `fail_exam_detail_pending` переводит её pending-вопросы в `failed` (набор остаётся `ready`; у review при провале падает весь набор — здесь иначе).

Подробности **не** хранятся в state сессии — адаптер грузит по `item_id`.

## Миграция 0013 (не применять без «да»)

Файл: `db/migrations/0013_exam_detail.sql`.

- `exam_items`: `detail_text`, `detail_status` (`none|pending|ready|failed|skipped_budget`), `detail_prompt_version`, `detail_cost_usd`, `detail_generated_at`, `detail_requested_at`, `detail_attempts` (счётчик перезапусков после failed); CHECK длины ≤ 4000.
- `exam_jobs.step` + `detail`.
- `outbox.kind` + `exam_detail`.
- `exam_detail_usage` + лимит кликов 100/мес (Москва).
- `exam_detail_item_retry_limit()` — 2 перезапуска failed/stale на вопрос.
- `exam_detail_pending_stale_interval()` — 30 минут.
- `enqueue_exam_detail(set)` — авто, без оживления.
- `requeue_exam_detail(set)` — ручной повтор с оживлением.
- `enqueue_exam_detail_item(user, item)` — клик, с оживлением и лимитом попыток.
- `fail_exam_detail_pending(job_id)` — pending → failed при терминальном fail задачи (psy_12: Job Fail / Expire Stale Jobs).

SQL-тест: `tests/sql/step3_detail.sql`. Статика: `n8n/lib/migration_0013.test.js`.

## Константы (psy_12 Init)

| Ключ | Значение | Смысл |
|---|---|---|
| `detail_pregen_enabled` | `false` | авто-предгенерация ВЫКЛ; клики работают всегда |
| `detail_pregen_since` | `null` | ISO-время включения; `null`/пусто = авто ничего не ставит; только наборы с `finished_at >=` порога |
| `detail_cap_usd_per_question` | 0.005 | потолок набора = item_count × значение (30 → $0.15) |
| `detail_batch` | 5 | вопросов за тик предгенерации |
| `detail_top_k` / `detail_match_pool` | 12 / 24 | retrieval |
| `detail_max_tokens` | 2200 | ответ модели |
| `detail_temperature` | 0.3 | |
| `prompt_versions.detail` | `exam_detail_v1` | |
| цены peak | miss 0.3 / out 1.2 за 1M, chars/token 2 | как у generate |

Потолок подробностей **отдельный**: не увеличивает и не расходует `set_cap_usd` ($0.20 на generate+review). Плюс общий месячный стоп 80 % от $5.

## Оценка стоимости (peak)

Грубая оценка на вопрос (вход ~system+вопрос+эталон+12 фрагментов ≈ 8–12k знаков → ~4–6k tok in; out ~1.5–2k tok):

| | На вопрос | Набор 30 | Набор 90 |
|---|---|---|---|
| Peak (оценка) | ~$0.003–0.005 | ~$0.09–0.15 | ~$0.27–0.45 |
| Потолок detail | $0.005 | $0.15 | $0.45 |

Вне peak DeepSeek обычно дешевле; гейт и журнал считают по фактическим токенам и peak-константам Init. Карточка подтверждения psy_11 **не** переписывалась под отдельную строку «подробности» (потребовало бы заметный рефактор оценки) — оценка живёт здесь и в Init Constants.

## Порядок выкладки

Каждый шаг — отдельное явное «да» владельца. Прод-миграцию не смешивать с импортом workflow.

1. **Миграция 0013** (отдельное «да»).
2. **psy_12** `--local` → сверка → импорт inactive с `detail_pregen_enabled=false` (предгенерация выкл) → проверка, что клики/очередь click-задач не ломают остальное.
3. **psy_08** `--local` → **сверить дрейф билдера с живым workflow** (как после 54ba4c3: reply-клавиатура, без дублирующего inline-меню) → импорт.
4. **Платная проба** на 3–5 вопросах **через клики** «Подробнее» (не через авто-предгенерацию). Смотреть `llm_usage` (`step=exam_detail`) и тексты в Telegram. Если сумма близка к потолку — остановиться.
5. **Включение предгенерации** — отдельное явное «да»: в Init Constants выставить `detail_pregen_enabled=true` и `detail_pregen_since` = ISO-время включения (старые ready-наборы не трогаются). Пересобрать/импортировать psy_12.

## Промпт и библиотеки

- `prompts/exam_detail_v1.md`
- `n8n/lib/exam_detail.js` — сборка messages, parse, splitForTelegram, detailGate, estimateDetailCostUsd, resolveDetailClick
- Кнопка `exam:more:<i>` в `exam_session.js`; эффект `show_detail`

## Выкладка 6 декабря 2026 (журнал)

- Миграция 0013 применена на проде (0010–0012 уже были). SQL-тест `tests/sql/step3_detail.sql` прошёл (запуск ролью-суперпользователем: у `postgres` в Supabase нет права `SET ROLE psy_n8n`), данные откатились.
- psy_12 импортирован из сборки ветки, активен; поверх сборки перенесены живые настройки адреса Qwen (в git не хранятся). Авто-предгенерация выключена (`detail_pregen_enabled: false`), после импорта новых вызовов LLM нет.
- psy_08 **не** пересобирался целиком: билдер не воспроизводит живой workflow (дрейф: видимость `needs_review`, короткий текст «Ошибка в вопросе», порядок веток клавиатуры, адрес Worker). Изменение «Подробнее» наложено на экспорт живого workflow трёхсторонним слиянием Code-нод (база — сборка d23e8b7, цель — сборка ветки) плюс новые ноды `DB — Exam Detail Item`, `Out — Train (rate_more)`, `Out — Train (stack3)`. JSON в `n8n/workflows/psy_08_telegram_quiz.json` поэтому **не равен** живому; перед следующей полной пересборкой psy_08 дрейф нужно перенести в билдер.
- Бэкапы и скрипты отката — локально у владельца, вне репозитория.
