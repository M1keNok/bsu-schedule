# Мгновенная 24/7 синхронизация расписания (Cloud 1-Min Poller)

Почему стандартный GitHub Actions `schedule` задерживается на 1–10+ часов:
GitHub запускает `cron`-задачи в общей очереди best-effort и молча отбрасывает частые `*/10` триггеры при нагрузке (поэтому в начале декабря сборка запускалась лишь 1–2 раза в сутки).

Напротив, `repository_dispatch` стартует в GitHub Actions **мгновенно (~3 секунды)**, но должен вызываться только тогда, когда на Dropbox реально изменились ETag/размеры файлов.

---

## Вариант 1 (Рекомендуемый): Cloudflare Worker (каждую 1 минуту, бесплатно, 24/7)

У тебя уже есть аккаунт Cloudflare Workers (`*.michaeltemu009.workers.dev`), и этот воркер не требует даже KV-хранилища:

1. В панели Cloudflare Dashboard -> **Workers & Pages** -> **Create Worker** (назови, например, `bsu-dropbox-poller`).
2. Вставь содержимое [`dropbox-poller.js`](./dropbox-poller.js) и нажми **Deploy**.
3. В настройках воркера (**Settings -> Variables and Secrets**) добавь Secret:
   - `GITHUB_TOKEN` = твой GitHub PAT (с правами на `repository_dispatch` / `Contents: Read & Write`).
4. В **Settings -> Triggers -> Cron Triggers** добавь расписание:
   - `* * * * *` (каждую минуту).

Или через Wrangler CLI:
```bash
cd workers
npx wrangler secret put GITHUB_TOKEN
npx wrangler deploy
```

**Итоговая задержка от загрузки в Dropbox до обновления в приложении:** ~1.5–2 минуты (0–60с обнаружение + ~35с сборка GitHub Actions + ~35с деплой GitHub Pages).

---

## Вариант 2: Google Apps Script (если не хочется настраивать Cloudflare)

1. Открой [script.google.com](https://script.google.com) -> **Новый проект**.
2. Вставь код из [`google-apps-script.js`](./google-apps-script.js).
3. В **Настройки проекта -> Свойства скрипта** добавь `GITHUB_TOKEN`.
4. В разделе **Триггеры** добавь минутный триггер для `checkDropboxAndSync` (каждую 1 минуту).

---

## Вариант 3: Локально на Mac (`watch_sync.py`)

Пока Mac включён, можно запустить локальный мгновенный мониторинг (проверка каждые 25 сек + локальная сборка LibreOffice за ~20 сек):
```bash
./venv/bin/python3 watch_sync.py --interval 25
```
