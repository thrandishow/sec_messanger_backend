# Запуск в Linux через systemd

Приложение запускается от обычной учётной записи. Nginx отдаёт собранный Next.js
и проксирует HTTPS и WebSocket на Rust API. Для клиентов адрес такой же, как в Compose.
В этом режиме у приложения свои сертификаты и своя PostgreSQL. Если переходите
с работающей установки Compose, сначала прочитайте раздел о переносе ниже.

## Зависимости

`start-linux.sh` собирает приложение, но **не устанавливает системные пакеты, Node.js и Rust**.
Если видите `Нужна команда node. См. docs/linux.md.`, проверьте все зависимости ниже:
скрипт останавливается на первой недостающей команде. Ничего переустанавливать в Docker не нужно.

Выполняйте команды в Bash **на сервере** от пользователя, который будет запускать приложение.
В OrbStack это терминал Ubuntu, а не macOS. `sudo` нужен только для системных пакетов.
Если нужные версии уже установлены, переходите к шагу 4.

### 1. Системные пакеты (Ubuntu 24.04 / Debian)

Для новой установки нужны Nginx и PostgreSQL, а для сборки — компилятор,
заголовки библиотек и `pkg-config`. Понадобится доступ к пакетным репозиториям,
а при сборке — к реестрам npm и Cargo либо заполненные кеши.

> **Переносите данные из Compose?** До первого запуска прочитайте раздел
> [«Данные и переход с Compose»](#данные-и-переход-с-compose). Нативная установка
> не подхватит том Docker автоматически. Для переноса из PostgreSQL 17 выберите
> [пакеты PostgreSQL 17](https://www.postgresql.org/download/linux/ubuntu/) вместо
> стандартных `postgresql` и `postgresql-client` ниже: в Ubuntu 24.04 они ставят версию 16.[4]

```bash
sudo apt update && sudo apt install \
  nginx postgresql postgresql-client libpq-dev libssl-dev \
  build-essential pkg-config openssl curl ca-certificates git \
  xz-utils iproute2 util-linux python3
```

### 2. Node.js 24 и npm для сборки веб-интерфейса

Нужна именно ветка **24.x**. Если `node -v` показывает другую версию, не удаляйте
системный Node.js: установите версию для своего пользователя через `nvm`.[1][2]
Если `nvm` уже настроен, достаточно `nvm install 24` и `nvm use 24`.

```bash
set -o pipefail
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
mkdir -p "$NVM_DIR" &&
  curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash &&
  . "$NVM_DIR/nvm.sh" &&
  nvm install 24 && nvm use 24
```

### 3. Rust и Cargo для API, брокера и утилиты управления

Нужны **Rust 1.91.1 или новее** и Cargo. Для первой установки используйте `rustup`.[3]
Если `rustup` уже есть, вместо установки выполните `rustup update stable`.

```bash
set -o pipefail
curl --proto '=https' --tlsv1.2 -fsS https://sh.rustup.rs | sh -s -- -y --profile minimal &&
  . "$HOME/.cargo/env"
```

### 4. Проверка перед запуском

Из каталога `project_back` в том же терминале выполните:

```bash
node --version                 # v24.x.x
npm --version
rustc --version                # 1.91.1 или новее
cargo --version
pg_config --version
pg_bin="${PG_BINDIR:-$(pg_config --bindir)}"
"$pg_bin/postgres" --version
"$pg_bin/initdb" --version
/usr/sbin/nginx -v
systemctl --user show-environment >/dev/null && echo 'systemd --user доступен'
test -r ../project_front/package-lock.json && echo 'project_front найден'
ip -br -4 addr
```

Если `node` или `cargo` не видны в новом терминале, загрузите окружение
(`. "$NVM_DIR/nvm.sh"` и `nvm use 24` для настроенного `nvm`, `. "$HOME/.cargo/env"`
для Rust). Не запускайте `sudo ./start-linux.sh`: скрипту нужна обычная пользовательская
сессия с `systemd --user`. При нескольких версиях PostgreSQL укажите каталог нужной
версии **до проверки и запуска**, например `export PG_BINDIR=/usr/lib/postgresql/17/bin`.

В OrbStack берите IPv4 интерфейса Ubuntu (обычно `eth0`), а не `en0` на Mac.
Например, для `192.168.139.49/24` передайте `192.168.139.49` без `/24`.
Порт `8443` должен быть свободен. Доступ с других устройств проверяется отдельно.

## Первый запуск

Положите `project_back` и `project_front` рядом. Узнайте адрес интерфейса
командой `ip -br -4 addr`. Используйте частный IPv4, доступный клиентам в LAN.
На сервере из `project_back` выполните **без sudo**:

```bash
./start-linux.sh 192.168.1.10
./start-linux.sh admin
```

Первая команда собирает Rust и Next.js, создаёт сертификаты и запускает службы.
Вторая создаёт первого администратора с ником `admin` и запрашивает пароль без эха.
Для другого ника используйте `./start-linux.sh admin alice`.
Скрипт выводит адрес интерфейса. Установите на клиентские устройства публичный
`~/.local/share/shifr-svyaz/runtime/tls/ca.crt` и откройте
`https://192.168.1.10:8443`. [Установка CA на устройства](certificates-sre.md).

| Служба systemd | Где принимает соединения |
| --- | --- |
| `shifr-web.service` | LAN-IP сервера, TCP 8443, HTTPS/WSS |
| `shifr-api.service` | 127.0.0.1:9443, HTTPS |
| `shifr-broker.service` | 127.0.0.1:7000, TCP |
| `shifr-postgres.service` | Unix-сокет в `$XDG_RUNTIME_DIR/shifr-postgres`, TCP выключен |

Закрепите LAN-IP за сервером и разрешите TCP 8443 из своей подсети в firewall.
API подключается к БД как роль `shifr`. PostgreSQL сверяет владельца соединения
через peer-аутентификацию. Доступ к сокету и каталогу установки имеет системная
учётная запись, запустившая установщик.

## Управление

```bash
./start-linux.sh                          # запуск с проверкой HTTPS, без пересборки
systemctl --user stop shifr.target         # остановить приложение и его PostgreSQL
systemctl --user restart shifr.target      # перезапустить все четыре службы
systemctl --user status 'shifr-*.service'
journalctl --user -u shifr-api -u shifr-web -n 80
./start-linux.sh --build                   # обновить после изменения исходников
```

Установщик включает `shifr.target` для пользовательской сессии. Чтобы сервер
поднимался после перезагрузки до входа пользователя и продолжал работу после выхода,
один раз выполните `sudo loginctl enable-linger "$(id -un)"`.
Для проверки с сервера подставьте его IP:

```bash
curl --cacert ~/.local/share/shifr-svyaz/runtime/tls/ca.crt https://192.168.1.10:8443/health/ready
```

Ожидается HTTP 200 с `"status":"ok"` и `"broker":true`. При конфликте портов
проверьте `ss -lntp` и журналы служб. Повторный запуск использует прежние ключи и базу.

## Состояние сервера

Из `~/project_back` от владельца установки, без `sudo`:

```bash
./shifrctl status
./shifrctl --native status   # явно выбрать systemd
./shifrctl --compose status  # явно выбрать Docker Compose
```

Команда не запускает и не перезапускает службы. Если остались обе конфигурации и у нативной установки есть отметка `installed`, только `status` по умолчанию показывает нативную установку и сообщает об этом. Для изменения конфигурации по-прежнему явно выбирайте режим.

Адрес и порт относятся к настроенному веб-входу, а не к внутреннему порту API. Даже при остановке выводится адрес из конфигурации. Отдельно проверяются четыре процесса, `/health/frontend` и `/health/ready` через HTTPS с локальным CA, а также сертификат на диске (цепочка, IP, срок). Время работы относится к API. Нет доступа к диспетчеру служб — «Нет данных», а не «Остановлена». Код 0 означает, что все проверки прошли, 1 — ошибку или неполную готовность. Для просмотра нужны `curl` и `openssl`, для Compose также доступ к Docker.

В веб-версии: **Меню профиля → Управление и аудит → Состояние сервера → Обновить**. Доступно только администратору после обновления API и веб-клиента (`./start-linux.sh --build` пересобирает и перезапускает установку). Панель показывает доступность служб, а не состояние systemd. Если вход или API недоступны, используйте CLI.

QR-код формируется в браузере и содержит только URL веб-интерфейса. Он не передаёт ключи или сессию, не устанавливает доверие к CA и не настраивает маршрутизацию. Для телефона отдельно проверьте доступность адреса с устройства: IP виртуальной машины OrbStack может быть недоступен из Wi-Fi.

## Смена LAN-IP и продление сертификата

Когда новый адрес уже назначен интерфейсу сервера, выполните из `project_back`:

```bash
./shifrctl set-ip --native 192.168.1.25
```

Откройте новый адрес на устройствах. Для продления сертификата на текущем IP выполните `./shifrctl renew-cert --native`. Обе операции используют прежний CA и выполняются от владельца установки без sudo.

## Данные и переход с Compose

Каталог установки — `~/.local/share/shifr-svyaz/`. В нём находятся `pgdata/`,
`.env`, `runtime/` и текущая сборка. Том Docker и системный кластер PostgreSQL
используют отдельные каталоги. Снимайте согласованную копию работающей нативной БД так:

```bash
umask 077
~/.local/share/shifr-svyaz/pg-bin/pg_dump -h "$XDG_RUNTIME_DIR/shifr-postgres" -U shifr -d shifr -Fc > shifr-native.dump
```

Отдельно сохраните `.env` и `runtime/` в защищённом хранилище. Для переноса с Compose:

1. В старой установке остановите запись командой `docker compose stop web api`. Снимите дамп командой `docker compose exec -T postgres pg_dump -U shifr -d shifr -Fc > shifr-compose.dump` после `umask 077`.
2. Чтобы клиенты продолжили доверять прежнему CA при том же LAN-IP, **до первого нативного запуска** создайте `~/.local/share/shifr-svyaz` с правами 700 и скопируйте в него прежние `.env` и `runtime/` с закрытыми правами. У аккаунта установки должен быть доступ к этим файлам. Установщик использует сохранённый IP. Порт 8443 должен быть свободен.
3. Запустите `./start-linux.sh <LAN-IP>`. До открытия сервиса пользователям остановите `web` и `api` и восстановите снимок в **новой нативной установке с пустой историей**. Команда ниже заменяет созданную при первом старте схему.

```bash
systemctl --user stop shifr-web shifr-api
~/.local/share/shifr-svyaz/pg-bin/pg_restore -h "$XDG_RUNTIME_DIR/shifr-postgres" -U shifr -d shifr \
  --clean --if-exists --no-owner --no-acl --single-transaction --exit-on-error < shifr-compose.dump
./start-linux.sh
```

Проверьте вход со старым паролем, историю чата и скачивание вложения.
Храните исходный дамп и том Compose до завершения проверки.

## Sources

[1] https://nodejs.org/en/download — Node.js — установка с nvm
[2] https://github.com/nvm-sh/nvm — nvm — установка и загрузка окружения
[3] https://rust-lang.org/tools/install — Rust — установка rustup и Cargo
[4] https://www.postgresql.org/download/linux/ubuntu — PostgreSQL — пакеты Ubuntu
