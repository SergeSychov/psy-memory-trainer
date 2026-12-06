# Озвучка «Подробнее» (шаг 3d)

Кнопка «🎧 Послушать» под текстом «Подробнее». Голос Piper 1.9, ru_RU denis medium (датасет CC0, движок GPL — отдельный сервис).

## Части

- `services/tts` — внутренний сервис psy-tts (FastAPI + Piper + ffmpeg), только в docker-сети n8n, без публичного порта.
  `/health`, `/synthesize` (токен), `/files/{token}` (токен, TTL 15 мин, не больше 3 скачиваний, 30 запросов/мин).
  Лимит памяти 1280 МБ, 4 CPU, одна озвучка за раз. Страница разбора (~3800 знаков, ~4 мин звука) — ~25 с.
- `db/migrations/0014_exam_voice.sql` — флаг `users.voice_enabled`, кэш `tts_cache` (md5 текста + голос + версия → file_id
  Telegram, общий для копий набора), лимит 100 новых озвучек в месяц (кэш бесплатно). Откат — `0014_exam_voice.rollback.sql`.
- `n8n/lib/exam_voice.js` — кнопка, разбор callback `exam:voice:<uuid>`, решения cached / generate / refuse.
- `psy_14_exam_voice` — вызывается из psy_08; `psy_15_voice_file` — публичная выдача файла по одноразовому имени
  (32 hex), иначе 404, без списков. Путь вебхука в git не хранится (плейсхолдеры, приватный импорт
  `n8n/scripts/import_voice_workflows.py`).
- `n8n/scripts/patch_psy_08_voice.py` — патч живого psy_08 (кнопка, маршрут, ветка в psy_14).
- `psy_13_healthcheck` — проверка `psy-tts /health` (код `tts_health`).

## Почему не sendVoice и не загрузка файлом

В n8n Telegram-узле нет sendVoice, токен бота остаётся в креде → sendAudio (MP3).
Из VPS Telegram доступен только через Cloudflare-прокси, а соединения к Cloudflare из РФ замирают после ~16 КБ
(проверено: 12 КБ проходит, 30 КБ виснет). Поэтому Telegram должен сам скачать MP3 по ссылке.

## Статус (06.12.2026)

Озвучка работает (проверено на реальных разборах), но Telegram не может скачать файл напрямую с VPS
(`failed to get HTTP URL content`). Нужен маршрут в Cloudflare Worker, который отдаёт файл с VPS
(Telegram → Cloudflare → VPS). Это изменение Worker — отдельное «да». До этого psy_08 не патчится, кнопки ни у кого нет.
