# Сириус.Биотех

Android-приложение для участников саммита. В нём доступны программа и новости, поиск участников по интересам, рекомендации SiriusAI, чаты, встречи и навигация по площадке.

**Для обычного запуска достаточно установить [Sirius-Biotech.apk](./Sirius-Biotech.apk) на Android 8.0 или новее.** Приложение самостоятельно подключается к [действующему серверу](https://176.124.219.176/health) по HTTPS. Docker, Python и локальная база на телефоне не нужны. Для входа и обмена данными нужен интернет. Карты и граф маршрутов по зданию входят в APK.

[Репозиторий](https://github.com/trikkk4090/SiriusBiotechMobileApp) · [История main](https://github.com/trikkk4090/SiriusBiotechMobileApp/commits/main/) · [SHA-256 обоих APK](./APK-SHA256SUMS) · [Пример настроек сервера](./server-config/server.env.example)

## Как проверить проект

| Задача | Что запустить | Как войти |
|---|---|---|
| Открыть приложение с действующим API | [Sirius-Biotech.apk](./Sirius-Biotech.apk) | «По коду из письма» или пароль существующего аккаунта |
| Проверить чат, каталог, новости и программу без внешней почты | [Sirius-Expert.apk](./Sirius-Expert.apk) и локальное демо | Две готовые вымышленные учётные записи ниже |
| Проверить PostgreSQL и настоящую модель SiriusAI | Тот же локальный APK и отдельный стенд с моделью | Создать два профиля через Mailpit |

На GitHub откройте нужный APK и выберите **Download raw file**. Оба APK подписаны отладочным ключом для проверки. У них разные идентификаторы, их можно установить рядом. Для сверки SHA-256 выполните в PowerShell `Get-FileHash .\Sirius-*.apk -Algorithm SHA256` или в Linux `sha256sum -c APK-SHA256SUMS`.

### Действующий сервер

1. Откройте [GET /health](https://176.124.219.176/health). Для готового сервера ожидаются `ok: true`, `database: "postgresql"`, `model: "ready"`. Корень сайта не содержит веб-интерфейса.
2. При `accessOpen: true` и `openRegistration: true` выберите «По коду из письма», укажите доступный вам адрес и введите шестизначный код. При закрытой регистрации нужен допуск организатора. Для проверки используйте отдельный почтовый адрес и вымышленные данные профиля.
3. Ознакомьтесь с условиями форума, заполните анкету и откройте раздел «Люди». Действующая база общая. Для повторяемых экспериментов используйте локальные стенды.

В приложении одна роль с доступом к API — участник. «Студент», «Спикер», «Партнёр», «Организатор» и другие категории профиля не дают административных прав. Внешняя редакционная панель поставляет новости и программу через сервер. У неё отдельный доступ. Пароли реальных пользователей и операторов в репозитории отсутствуют.

## Получение исходников

```sh
git clone --branch main https://github.com/trikkk4090/SiriusBiotechMobileApp.git
cd SiriusBiotechMobileApp
git log --oneline -10
```

Команды ниже выполняются из корня проекта. Обычный клон включает историю и все 15 частей весов модели (около 710 МБ). Git LFS не требуется. Для первой сборки нужен доступ к реестрам зависимостей.

## Сборка и установка Android

Понадобятся JDK 21, Android SDK Platform 35, Build Tools 34.0.0 и Platform Tools. Укажите путь к JDK в `JAVA_HOME`, к SDK в `ANDROID_HOME` или задайте `sdk.dir` в локальном `local.properties`. Можно открыть корень в Android Studio и выбрать JDK 21 для Gradle.

```powershell
.\gradlew.bat :app:assembleDebug :app:assembleLocal
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb install -r app/build/outputs/apk/local/app-local.apk
```

В Linux и macOS замените `.\gradlew.bat` на `./gradlew`. Для установки готового APK подставьте вместо пути к сборке имя файла, например `adb install -r Sirius-Biotech.apk`.

| Вариант | Идентификатор и настройки |
|---|---|
| `debug` | `ru.sirius.biotech` · готовый Sirius-Biotech.apk. HTTPS из `siriusReleaseApiBaseUrl` в [gradle.properties](./gradle.properties). Для своей сборки можно указать `-PsiriusDebugApiBaseUrl=https://api.example.org/` |
| `local` | `ru.sirius.biotech.local` · готовый Sirius-Expert.apk. На экране входа доступен выбор локального адреса |
| `vps` | `ru.sirius.biotech.vps` · дополнительная HTTPS-сборка для параллельной установки, задача `:app:assembleVps` |
| `release` | `:app:assembleRelease` требует собственный ключ и переменные `SIRIUS_RELEASE_KEYSTORE`, `SIRIUS_RELEASE_ALIAS`, `SIRIUS_RELEASE_STORE_PASSWORD`, `SIRIUS_RELEASE_KEY_PASSWORD` |

Для другого HTTPS-сервера задайте базовый URL без `/api/v1`, логина, параметров и фрагмента. Общий параметр — `-PsiriusReleaseApiBaseUrl=https://api.example.org/`. Менять адрес действующей сборки на телефоне нельзя.

## Локальная проверка

Понадобится Docker Desktop с Linux-контейнерами или Docker Engine с Compose, поддерживающим `--wait` и `!override`. На первом запуске дождитесь сборки образов. У стендов разные тома, базы и порты. Почтовые ящики общие для всех пользователей соответствующего стенда на этом компьютере. Используйте только вымышленные адреса `@example.test`.

### Быстрое демо с готовыми аккаунтами

Запустите `start-demo.cmd` в Windows или выполните на любой платформе

```sh
docker compose up --build -d --wait
```

Проверьте [локальный API](http://127.0.0.1:18080/health) — ожидаются `ok: true` и `demo: true`. Здесь работают SQLite, [Mailpit](http://127.0.0.1:8025) и подбор по совпадениям интересов без запуска нейросети. При первом запуске создаются восемь профилей, новости и сессии.

В **Sirius-Expert.apk** нажмите «Сервер → Изменить», укажите адрес из таблицы ниже, нажмите «Подключить» и выберите **«По паролю»**. Для демо используйте уже созданные аккаунты.

| Участник | Логин | Пароль только для локального демо |
|---|---|---|
| Лиза | `lisa@example.test` | `SiriusDemo2026` |
| Павел | `pavel@example.test` | `SiriusDemo2026` |

Откройте новости и программу, добавьте сессию в избранное и проверьте сохранение. Войдите под вторым аккаунтом на другом устройстве, отправьте сообщение и проверьте получение. При наличии свободного будущего слота предложите встречу и подтвердите её со второго устройства. Для проверки уведомлений разрешите их в Android.

### PostgreSQL и SiriusAI с локальной почтой

Windows — `start-synthetic.cmd`. Linux и macOS — `sh start-server.sh --synthetic` (нужен OpenSSL). Скрипты создают случайные пароли PostgreSQL в `server-config/synthetic/`. Сохраните эти файлы при повторном использовании томов.

1. Дождитесь `database: "postgresql"`, `mail: "mailpit"` и `model: "ready"` в [локальном /health](http://127.0.0.1:8080/health). Сразу после правки анкеты возможен статус `indexing`.
2. Подключите локальный APK к порту 8080. Выберите «По коду из письма». Введите `review1@example.test`, возьмите код из [Mailpit](http://127.0.0.1:8026) и подтвердите почту в течение 10 минут. Аналогично создайте `review2@example.test`. У этих аккаунтов нет заранее заданных паролей.
3. Заполните анкеты, у одной укажите интерес «нейробиология», у другой «нейронауки». После индексации проверьте рекомендации в разделе «Люди». Ожидается связь по близкой теме. На новой базе новости и программа могут быть пустыми.

### Как подключиться и остановить стенд

| Устройство | Демо | PostgreSQL и SiriusAI |
|---|---|---|
| Эмулятор Android Studio | `10.0.2.2:18080` | `10.0.2.2:8080` |
| Телефон с USB-отладкой | `adb reverse tcp:18080 tcp:18080`, затем `127.0.0.1:18080` | `adb reverse tcp:8080 tcp:8080`, затем `127.0.0.1:8080` |

После переподключения USB повторите `adb reverse`. Для смены стенда выйдите из аккаунта. Локальная сборка принимает HTTP только для этих двух адресов. Если порт занят, задайте переменные из [.env.example](./.env.example) в окружении терминала перед запуском и замените порт в адресе и командах.

```sh
docker compose ps
docker compose logs --tail=40 api
docker compose down
docker compose -f compose.main.yaml -f compose.synthetic.yaml --profile synthetic -p sirius-review-ai down
```

Первые три команды относятся к демо, последняя останавливает стенд с моделью. Для его диагностики замените `down` на `ps` или `logs --tail=40 api`. Тома сохраняются, почта Mailpit временная.

## Архитектура и точки входа

| Компонент | Назначение и исходники |
|---|---|
| Android | [MainActivity.kt](app/src/main/java/ru/sirius/biotech/MainActivity.kt) открывает интерфейс. [AccountFlow.kt](app/src/main/java/ru/sirius/biotech/AccountFlow.kt) задаёт подключение, вход и работу с API. [ForumPush.kt](app/src/main/java/ru/sirius/biotech/ForumPush.kt) получает уведомления с сервера. [SBS](vendor/sbs-navigator/) рассчитывает маршруты внутри здания. |
| API | [main/start.mjs](backend/main/start.mjs) читает конфигурацию, [pg/api.mjs](backend/pg/api.mjs) запускает HTTP-сервер. Открытая проверка — `GET /health`. Вход — `/api/v1/auth/*`. Профиль, каталог, рекомендации, чаты, встречи, новости и программа — `/api/v1/*` с токеном сессии. |
| Данные | [schema.sql](backend/pg/schema.sql) и [migrate.mjs](backend/pg/migrate.mjs) создают схему PostgreSQL. [auth.mjs](backend/pg/auth.mjs) проверяет доступ. [forum.mjs](backend/pg/forum.mjs) содержит внутренние операции управления форумом. [server.mjs](backend/server.mjs) включает SQLite только для демо. |
| Рекомендации | [recommendations.mjs](backend/recommendations.mjs) передаёт интересы и описание профиля локальному [worker.py](backend/ai/worker.py) через стандартные потоки. Дообученная RuBERT классифицирует текст по 288 тегам. Сервер исключает недоступные пары. Внешний сервис ИИ не нужен. |
| Интеграции | Внешняя почта через SMTP либо Gmail API, панель публикаций через [content.mjs](backend/pg/content.mjs), опциональный внешний роутер через [venue-routing.mjs](backend/venue-routing.mjs). Caddy на VPS публикует только `/health` и `/api/v1/*`. |

## Зависимости и проверка модели

- Android — Gradle 9.6.0 с [контрольной суммой дистрибутива](gradle/wrapper/gradle-wrapper.properties), AGP 8.7.3, Kotlin 2.0.21, Compose BOM 2024.12.01, Activity Compose 1.10.0, Navigation Compose 2.8.5, Material 3. [Плагины](build.gradle.kts), [зависимости приложения](app/build.gradle.kts) и [Gradle lock-файл](app/gradle.lockfile).
- Сервер — Node.js 24, pnpm 11.25.0, pg 8.23.1, PostgreSQL 17, Mailpit 1.35.1. [package.json](backend/package.json), [pnpm-lock.yaml](backend/pnpm-lock.yaml). Docker использует `pnpm install --prod --ignore-scripts --frozen-lockfile`.
- Модель и медиа — Python 3.13, PyTorch 2.16.0 CPU, Transformers 5.27.1, Safetensors 0.8.0 и PyAV 19.1.0. [Полный список с точными версиями](backend/ai/requirements.txt), [сборка CPU-образа](backend/Dockerfile.main), [контрольные суммы](backend/ai/SHA256SUMS), [авторство](backend/ai/NOTICE.txt) и [лицензия](backend/ai/LICENSE-APACHE-2.0.txt).

Для отдельного запуска классификатора на Windows с Python 3.13 выполните

```powershell
cd backend/ai
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m sirius.predict "нейробиология"
```

На Linux используйте окружение из Dockerfile.main с CPU-сборкой PyTorch. При первом запуске модель собирается из `best.safetensors.part-01` … `part-15`. Для объединённого файла потребуется ещё 710 МБ. При ошибке SHA-256 проверьте полноту клона. Ожидаемый результат команды — JSON с тегом `neuroscience`. Веса и токенизатор читаются с диска.

## Своя установка сервера

Для локального API со своей почтой скопируйте [server.env.example](server-config/server.env.example) в `server-config/public/server.env`. Задайте SMTP-хост, порт, режим TLS, адрес отправителя и учётные данные. Для подключения редакционной панели укажите вместе `SIRIUS_CONTENT_BASE_URL` и `SIRIUS_CONTENT_ADMIN_CODE`. Без них сервер читает локальные публикации. Не помещайте секреты в APK, Git или параметры командной строки.

Запустите `start-server.cmd` или `sh start-server.sh`. API доступен на [127.0.0.1:8080](http://127.0.0.1:8080/health). Используйте отдельный порт, если запущен стенд с моделью. При создании обычной базы форум закрыт. Перед открытием оператор задаёт правила, сроки хранения, контакт, даты и допуски через внутренние функции `updateForum` и `setAdmission`. Публичного административного входа в мобильном API нет. Остановка — `docker compose -f compose.main.yaml down`.

Для разбора серверной конфигурации в репозитории есть два дополнительных варианта. Они требуют подготовленной инфраструктуры и для проверки приложения не нужны.

- [Защищённый профиль Linux](compose.secure.yaml) запускается через `sh start-server.sh --secure`. Используются отдельные каталоги на LUKS (`SIRIUS_DB_DIR`, `SIRIUS_STATE_DIR`, `SIRIUS_LEDGER_DIR`, `SIRIUS_BACKUP_DIR`), журнал `deletions.jsonl` с UUID установки в первой строке и отдельный файл ключа резервных копий `SIRIUS_BACKUP_KEY_FILE` с 64 шестнадцатеричными символами. API работает с ролью `sirius_runtime`.
- [VPS](compose.vps.yaml) — [Caddy](deploy/Caddyfile), PostgreSQL, API и резервные копии. [Сборщик пакета](tools/package-vps.py) использует Docker и образы `postgres:17-bookworm`, `caddy:2-alpine` на Linux amd64. [Установщик](start-vps.sh) предназначен для переноса существующего сервера на отдельную машину с systemd. Ему нужны `SIRIUS_HOST` в `/etc/default/sirius-vps` и приватный экспорт БД с контрольной суммой. В публичной копии этих данных нет. Не запускайте установщик на рабочем компьютере.

Для воспроизводимой проверки на чистой машине используйте демо или стенд с Mailpit. Рабочие базы, переписка, файлы допусков, OAuth-токены, ключи подписи и почтовые пароли в поставку не входят.
