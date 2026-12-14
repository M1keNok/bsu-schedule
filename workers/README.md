# Надёжная 24/7 синхронизация расписания (Cloudflare Worker + GitHub Actions)

## Архитектура
1. **Cloudflare Worker (`bsu-dropbox-poller`)** — запускается каждую минуту (`* * * * *`), проверяет `ETag` и размер 4 файлов в Dropbox (`1kurs.doc`–`4kurs.docx`) и при изменении мгновенно вызывает `repository_dispatch` (`sync-schedule`) в GitHub Actions.
2. **GitHub Actions (`.github/workflows/update.yml`)** — пересобирает `schedule_data.json` (~36 сек) и пушит в `main`, после чего GitHub Pages обновляется за ~35 сек.
3. **Авторизация через GitHub App** — не зависит от личных PAT-токенов: воркер сам выпускает 1-часовые токены через Web Crypto API (с фолбэком на `GITHUB_TOKEN`, если App ещё не настроен).
4. **Самодиагностика и алерты** — `GET /health` отдаёт статус без запуска сборки; при любом сбое (авторизация, Dropbox, парсер) воркер и GitHub Actions шлют уведомление в Telegram (воркер — с антиспам-кулдауном раз в 6 часов).

---

## Быстрая настройка (один раз)

### 1. GitHub App (рекомендуется вместо личного PAT)
1. Открой **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**:
   - **GitHub App name**: например `bsu-schedule-poller`
   - **Homepage URL**: `https://m1kenok.github.io/bsu-schedule/`
   - **Webhook**: сними галочку `Active`
   - **Repository permissions**: `Contents` → **Read and write** (остальное `No access`)
2. Нажми **Create GitHub App**, скопируй **App ID** и внизу страницы нажми **Generate a private key** (скачается `.pem` файл).
3. В меню слева **Install App** → выбери свой аккаунт → **Only select repositories** → `M1keNok/bsu-schedule` → **Install**.
4. Из адресной строки после установки скопируй число в конце URL (`.../installations/<INSTALLATION_ID>`) — это **Installation ID**.
5. В Cloudflare Worker (**Settings → Variables and Secrets**) добавь как **Secret**:
   - `GITHUB_APP_ID`
   - `GITHUB_APP_INSTALLATION_ID`
   - `GITHUB_APP_PRIVATE_KEY` (полное содержимое `.pem` файла)

*(В качестве временного фолбэка до создания GitHub App можно оставить Secret `GITHUB_TOKEN`.)*

### 2. Cloudflare KV (`POLLER_KV`, бесплатно)
1. В Cloudflare Dashboard → **Storage & Databases → KV** → **Create a namespace** (назови `POLLER_KV`).
2. В воркере `bsu-dropbox-poller` → **Settings → Bindings → Add → KV Namespace**:
   - **Variable name**: `POLLER_KV`
   - **KV namespace**: выбери `POLLER_KV`
3. *(Если используешь автодеплой через GitHub Actions)* — раскомментируй блок `[[kv_namespaces]]` в [`wrangler.toml`](./wrangler.toml) и впиши туда ID этого KV.

### 3. Telegram-алерты об ошибках
Добавь **Secrets** и в Cloudflare Worker, и в **GitHub → Repo Settings → Secrets and variables → Actions**:
- `TELEGRAM_BOT_TOKEN` — токен бота `@paraplan_geo_bot` (из локального `.env`)
- `ADMIN_CHAT_ID` — твой числовой Telegram ID (можно узнать у `@userinfobot` или из `getUpdates`)

### 4. Автодеплой воркера из Git (`.github/workflows/deploy-worker.yml`)
Чтобы любые правки в `workers/**` сами деплоились в Cloudflare, добавь в **GitHub → Repo Settings → Secrets and variables → Actions**:
- `CLOUDFLARE_API_TOKEN` (шаблон *Edit Cloudflare Workers* в Cloudflare → My Profile → API Tokens)
- `CLOUDFLARE_ACCOUNT_ID` (Account ID из правой колонки Cloudflare Dashboard)

---

## Проверка
- Статус последнего минутного тика (read-only): `https://bsu-dropbox-poller.michaeltemu009.workers.dev/health`
- Ручная проверка прямо сейчас: `https://bsu-dropbox-poller.michaeltemu009.workers.dev/`
