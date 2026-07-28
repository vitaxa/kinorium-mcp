# Kinorium MCP

[![CI](https://github.com/vitaxa/kinorium-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/vitaxa/kinorium-mcp/actions/workflows/ci.yml)
[![Docker Pulls](https://img.shields.io/docker/pulls/gb64/kinorium-mcp)](https://hub.docker.com/r/gb64/kinorium-mcp)

Персональный self-hosted MCP-сервер для ChatGPT. Он периодически синхронизирует профиль Kinorium в SQLite, а все обычные MCP-запросы обслуживает только из локального снимка.

> Проект предназначен для одного владельца и личного VPS. Перед первым live-запуском проверьте актуальные правила Kinorium и допустимость автоматизированного доступа для своего аккаунта. Здесь нет stealth-плагинов, обхода CAPTCHA, ротации прокси или подмены fingerprint.

## Что реализовано

- HTTPS MCP endpoint `/mcp` с двенадцатью инструментами и лимитом 50 записей;
- локальный OAuth 2.1/OIDC на `oidc-provider`: Authorization Code, обязательный PKCE S256, DCR, resource indicators, JWT, refresh rotation и revocation;
- DCR только для public-клиентов ChatGPT с callback на `https://chatgpt.com/connector/oauth/...` или `connector_platform_oauth_redirect`;
- одноразовый администратор с Argon2id-хешем пароля, явный consent, rate limiting, SameSite/HttpOnly cookies и CSRF для административных actions;
- SQLite в WAL-режиме, Kysely repositories, FTS5 для названий и отзывов;
- отдельный Playwright worker: обычный persistent Chromium profile, concurrency 1, паузы, `Retry-After`, exponential backoff и остановка на CAPTCHA/401/403/повторном 429;
- вход в Kinorium через временную сессию обычного системного Chromium/noVNC; пароль, Google OAuth, CAPTCHA и 2FA вводятся прямо на странице Kinorium без Playwright-управления;
- инкрементальная синхронизация каждые 6 часов с jitter ±30 минут, еженедельный reconcile, ежедневное обогащение до 100 личных и 50 рекомендованных карточек;
- персональная лента рекомендаций Kinorium и только обезличенные агрегаты оценок выбранных Kinorium похожих пользователей;
- атомарное применение полностью собранного снимка: незавершённый сбор не заменяет последнюю целостную копию;
- Docker Compose: `app`, `worker`, `browser`, `caddy`.

Playwright подключён лишь к `worker` и `browser`. Точечный запрос peer-оценок ставит задачу в их последовательную очередь; он не запускает браузер из HTTP/MCP-процесса.

## MCP-инструменты

| Tool | Назначение | Scope |
| --- | --- | --- |
| `get_profile_summary` | Сводка профиля и свежесть снимка | `kinorium:read` |
| `search_library` | FTS-поиск и фильтры по статусам, спискам, жанрам, странам, годам, оценкам и датам | `kinorium:read` |
| `get_catalog_item` | Карточка, оценка, просмотры, отзыв и списки | `kinorium:read` |
| `get_peer_rating_evidence` | Анонимные оценки похожих пользователей по точному названию; при отсутствии свежего кэша ставит фильм в неограниченную точечную очередь | `kinorium:read` |
| `list_collections` | Пользовательские списки | `kinorium:read` |
| `get_collection_items` | Элементы списка с теми же фильтрами | `kinorium:read` |
| `get_diary` | История просмотров и повторы | `kinorium:read` |
| `analyze_profile` | Локальные агрегаты по жанру, стране, году, десятилетию, типу и оценке | `kinorium:read` |
| `get_taste_profile` | Положительные и отрицательные признаки вкуса, фильмы-якоря и изменение средней оценки | `kinorium:read` |
| `get_recommendations` | Внешние кандидаты Kinorium с гибридным score и обезличенными оценками похожих пользователей | `kinorium:read` |
| `get_sync_status` | Статус задания без сетевых обращений | `kinorium:read` |
| `sync_now` | Поставить `incremental`, `full_reconcile` или `enrich_missing` в очередь | `kinorium:sync` |

Повторный `sync_now`, пока задание уже активно, возвращает тот же `job_id`. `get_peer_rating_evidence` объединяет дубли одного названия и возвращает свежий кэш до 14 дней; число разных точечных запросов в сутки не ограничено. Он помечен `readOnlyHint: false`, так как добавляет запись в локальную очередь; `sync_now` также имеет `readOnlyHint: false`, `destructiveHint: false`.

`recommendation_score` — относительный сигнал релевантности, а не прогноз личной оценки. По умолчанию просмотренное исключается, watchlist сохраняется с явной пометкой, а порядок объединяет позицию в ленте Kinorium, обезличенный агрегат оценок похожих пользователей и совпадение с локальным профилем вкуса. Имена, ссылки и идентификаторы похожих пользователей не сохраняются.

## Развёртывание на сервере (VDS)

Требуются только Docker Engine с Compose plugin, домен и входящие TCP-порты 80/443. Node.js и npm на сервере не нужны. SQLite и browser profile желательно держать на зашифрованном диске/volume.

Готовые образы доступны на [Docker Hub](https://hub.docker.com/r/gb64/kinorium-mcp):

```bash
docker pull gb64/kinorium-mcp:latest
docker pull gb64/kinorium-mcp-browser:latest
```

Все команды ниже используют `docker-compose.hub.yml`. Сборка из исходников описана в разделе «Разработка».

Настройте `COMPOSE_FILE`, чтобы не указывать файлы в каждой команде:

```bash
cp .env.example .env
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.hub.yml' >> .env
```

1. Создайте секреты (однократно):

   ```bash
   mkdir -p secrets
   chmod 700 secrets
   SETUP_UID="$(id -u)" SETUP_GID="$(id -g)" \
     docker compose --profile setup run --rm setup
   chmod 600 secrets/*
   ```

   Команда откажется перезаписывать существующие секреты. Не переносите локальные тестовые `secrets/`, SQLite или browser profile на сервер.

2. В `.env` задайте минимум:

   ```dotenv
   DOMAIN=kinorium-mcp.example.com
   TZ=Europe/Moscow
   ADMIN_USERNAME=admin
   ```

3. Один раз создайте администратора. Пароль не сохраняется в `.env` или shell history:

   ```bash
   read -rsp "Admin password: " ADMIN_PASSWORD; echo
   export ADMIN_PASSWORD
   docker compose run --rm --no-deps -e ADMIN_PASSWORD app node dist/cli/bootstrap-admin.js
   unset ADMIN_PASSWORD
   ```

4. Запустите весь stack:

   ```bash
   docker compose up -d
   docker compose ps
   docker compose logs --tail=100 caddy app worker browser
   ```

   Caddy сам получает и обновляет TLS-сертификат. Первый выпуск сертификата требует, чтобы DNS уже указывал на сервер, а TCP 80/443 были доступны из Интернета.

5. Проверьте работоспособность:

   ```bash
   curl https://<DOMAIN>/healthz
   curl https://<DOMAIN>/readyz
   curl https://<DOMAIN>/.well-known/oauth-protected-resource
   curl https://<DOMAIN>/.well-known/oauth-authorization-server
   ```

6. Откройте `https://<DOMAIN>/admin`, войдите и нажмите **Connect or reconnect Kinorium**. Во временном браузере самостоятельно выполните вход в Kinorium и нажмите **Done**. Сессия noVNC живёт 15 минут, привязана к admin-сессии и не публикует VNC/CDP напрямую. После подтверждения автоматически ставится первая полная синхронизация.

   Интерактивный Chromium запускается как обычное GUI-приложение. После **Done** browser service подключается к нему по CDP, доступному только на loopback внутри контейнера, проверяет Kinorium `USER_ID` и сохраняет session cookies в защищённый browser volume для worker. CDP не публикуется в Docker network или наружу. Stealth-флаги и подмена fingerprint не применяются.

7. Дождитесь заполнения **Last sync** в `/admin` и проверьте job:

   ```bash
   docker compose logs --tail=200 worker
   docker compose ps
   ```

8. В ChatGPT включите developer mode и создайте custom MCP app с URL `https://<DOMAIN>/mcp`.

Полезные проверки:

```bash
curl https://<DOMAIN>/healthz
curl https://<DOMAIN>/readyz
curl https://<DOMAIN>/.well-known/oauth-protected-resource
curl https://<DOMAIN>/.well-known/oauth-authorization-server
docker compose logs -f app worker browser caddy
```

OAuth и browser cookies редактируются из логов, а чувствительный noVNC route исключён из access log Caddy. Не включайте `secrets/`, SQLite, WAL/SHM-файлы или browser profile в резервные копии без отдельного шифрования.

## Разработка

Нужен Node.js 22 LTS. Локальный `oidc-provider` может предупреждать на non-LTS версиях Node; production image закреплён на Node 22.

```bash
npm ci
npm run check
npm test
npm run build
```

Для локального запуска скопируйте `.env.example`, укажите доступные пути к секретам и выполните:

```bash
npm run db:migrate
npm run bootstrap-admin
npm run dev
npm run dev:worker
```

`ADMIN_PASSWORD` нужен только команде bootstrap и должен быть удалён из окружения сразу после выполнения.

### Полный локальный Compose-тест

Локальный override использует `http://localhost`, чтобы не устанавливать тестовый CA Caddy в системное хранилище. Production Compose остаётся HTTPS.

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.local.yml run --rm \
  -e ADMIN_PASSWORD app node dist/cli/bootstrap-admin.js
```

После bootstrap откройте `http://localhost/admin`. Остановка без удаления SQLite/browser profile:

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml down
```

Для полного сброса локального состояния можно явно добавить `--volumes`; это удалит тестовую SQLite-базу, OAuth-клиентов и persistent browser profile.

## Парсеры Kinorium

Parser-тесты используют только небольшие обезличенные DOM-фикстуры. Разметка Kinorium не является стабильным публичным API, поэтому перед production sync следует проверить selectors на собственных страницах Ratings, Watchlist, Diary, Reviews, Lists, Recommendations и карточках. Если Kinorium изменит DOM, корректируется только [`src/sync/kinorium-parser.ts`](src/sync/kinorium-parser.ts); SQLite/MCP/OAuth слои от него не зависят.

Синхронизация намеренно консервативна:

- одна страница за раз;
- 3–7 секунд между страницами списков;
- 10–20 секунд между карточками;
- максимум три попытки для 429/5xx с учётом `Retry-After`;
- немедленная остановка на CAPTCHA, 401 и 403;
- инкрементальный проход ограничен первыми тремя страницами, а weekly reconcile обходит весь доступный набор.

## Безопасность и эксплуатация

- Access token: 10 минут; refresh token: 30 дней, с ротацией и обнаружением повторного применения средствами `oidc-provider`.
- JWT проверяется по signature, `iss`, `aud/resource`, `exp` и scopes.
- Authorization endpoint отклоняет запрос без канонического `resource`.
- DCR ограничен пятью попытками в час с IP и максимум десятью зарегистрированными ChatGPT-клиентами.
- Signing JWK, session secret и internal browser token передаются через Docker secrets.
- Смена signing key инвалидирует активные access tokens; выполните её в согласованное окно обслуживания.
- Перед обновлением делайте зашифрованный snapshot volume. Для согласованной копии остановите `app` и `worker` либо используйте SQLite backup API; не копируйте отдельно только основной `.sqlite` при активном WAL.

## Структура

```text
src/app/           Fastify, admin, MCP HTTP transport
src/auth/          OAuth provider, JWT verifier, SQLite adapter
src/browser/       одноразовая interactive Chromium/noVNC session
src/db/            schema, WAL и migrations
src/mcp/           schemas, annotations и tool handlers
src/repositories/  только SQLite queries
src/sync/          DOM parser, Kinorium adapter, atomic snapshot writer
src/worker/        scheduler и последовательная очередь
tests/             OAuth, parser, repositories и MCP contracts
```

Официальные требования к Apps/MCP OAuth: [OpenAI Apps SDK — Authentication](https://developers.openai.com/apps-sdk/build/auth/). OAuth provider: [`oidc-provider`](https://github.com/panva/node-oidc-provider).
