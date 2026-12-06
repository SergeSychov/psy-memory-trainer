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
   - лимит кликов (100/мес) — отказ без новой задачи.
4. Нажатие на старом сообщении (другой вопрос) допустимо: показывается подробность того вопроса. Состояние тренировки (фаза, индекс, оценки) не меняется.

Флаг `EXAM_DETAIL_WIRED` в билдере psy_08: при `false` кнопка снимается, тапы игнорируются.

## Поток

```
finalize_exam_set (ready)
  → enqueue_exam_detail(set)          # предгенерация всего набора
  → psy_12 step=detail, batch ≤ 5
       retrieval (detail_top_k=12 / pool=24)
       detailGate (отдельный потолок, не set_cap)
       DeepSeek flash, exam_detail_v1 → exam_items.detail_*
       llm_usage step=exam_detail

клик «Подробнее»
  → enqueue_exam_detail_item(user, item)
       ready → сразу отдать текст из psy_08
       свежий pending (< 30 мин) → «Уже готовлю…» (без новой задачи)
       none / failed / stale pending → pending + поставить/оживить job detail (notify)
         → psy_12 → outbox exam_detail
```

Идемпотентность очереди: ключи `exam_detail:<set>` и `exam_detail_item:<item>` уникальны. При `done`/`failed` повторная постановка **оживляет** ту же строку (`queued`, `attempts=0`); при `queued`/`running` — no-op. Если оживить не удалось — статус вопроса откатывается (`enqueue_failed`), клик не «сгорает» зря. Окончательный провал задачи detail (attempts исчерпаны / expire): `fail_exam_detail_pending` переводит её pending-вопросы в `failed` (набор остаётся `ready`; у review при провале падает весь набор — здесь иначе).

Подробности **не** хранятся в state сессии — адаптер грузит по `item_id`.

## Миграция 0013 (не применять без «да»)

Файл: `db/migrations/0013_exam_detail.sql`.

- `exam_items`: `detail_text`, `detail_status` (`none|pending|ready|failed|skipped_budget`), `detail_prompt_version`, `detail_cost_usd`, `detail_generated_at`, `detail_requested_at`; CHECK длины ≤ 4000.
- `exam_jobs.step` + `detail`.
- `outbox.kind` + `exam_detail`.
- `exam_detail_usage` + лимит кликов 100/мес (Москва).
- `exam_detail_pending_stale_interval()` — 30 минут.
- `enqueue_exam_detail(set)`, `enqueue_exam_detail_item(user, item)` — с оживлением done/failed.
- `fail_exam_detail_pending(job_id)` — pending → failed при терминальном fail задачи (psy_12: Job Fail / Expire Stale Jobs).

SQL-тест: `tests/sql/step3_detail.sql`. Статика: `n8n/lib/migration_0013.test.js`.

## Константы (psy_12 Init)

| Ключ | Значение | Смысл |
|---|---|---|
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
2. **psy_12** `--local` → сверка → импорт inactive → проверка на 1 наборе.
3. **psy_08** `--local` → **сверить дрейф билдера с живым workflow** (как после 54ba4c3: reply-клавиатура, без дублирующего inline-меню) → импорт.

Перед платной пробой: 3–5 вопросов одного набора, смотреть `llm_usage` (`step=exam_detail`) и тексты в Telegram. Если сумма близка к потолку — остановиться.

## Промпт и библиотеки

- `prompts/exam_detail_v1.md`
- `n8n/lib/exam_detail.js` — сборка messages, parse, splitForTelegram, detailGate, estimateDetailCostUsd
- Кнопка `exam:more:<i>` в `exam_session.js`; эффект `show_detail`
