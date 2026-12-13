#!/usr/bin/env bash
# Installs the hive on a clean Ubuntu 24.04 as a server, and starts it.
#
#   sudo bash scripts/install-server.sh [--entrance-workers N] [--fill-orders ROWS] [--no-start] [--force]
#
# What it does, in order (running it again updates the code and keeps the data and the secrets):
#   1. Docker Engine from Docker's apt repository (not Docker Desktop), with the Compose plugin;
#   2. Node.js 24 from NodeSource's apt repository;
#   3. a system user `hive` (in the docker group), the code in /opt/hive, `npm ci`;
#   4. secrets in /etc/hive: the pollen secret for every service, the entrance's signing key for the
#      entrance alone (the orchestrator hands its environment to the cells, so the key is not there);
#   5. systemd units: hive-infra (Postgres, PgBouncer, NATS, MinIO in Docker: `hive up`), then queen,
#      quorum, orchestrator, collector, keeper, guard, entrance, stream; all under hive.target.
#      No turbo and no watch: each service is `node apps/<service>/src/main.ts`, restarted if it fails.
#      The orchestrator's unit stops only the orchestrator (KillMode=process): when it crashes the cells
#      keep serving and the restarted orchestrator adopts them (ADR-0010);
#   6. one log for every service, /var/log/hive/hive.log (rotated daily, kept 7 days); the cells' own logs
#      in /opt/hive/.hive/logs, as on any machine.
#
# Everything listens on 127.0.0.1 only. The passwords between the services are still the repository's
# public development ones (hive-*-dev): fine on a laptop or behind a firewall, not on an open server.
#
# Options:
#   --entrance-workers N   the entrance in N processes on one port (HIVE_ENTRANCE_WORKERS; default 1,
#                          as on the Windows runs, for the comparison)
#   --fill-orders ROWS     after the start, fill orders.orders up to ROWS rows shaped like the load
#                          generator's (the Windows full run 113624 started at 424399)
#   --no-start             install and enable, do not start
#   --force                go on on a system other than Ubuntu 24.04
set -Eeuo pipefail

HIVE_USER=hive
HIVE_DIR=/opt/hive
HIVE_STATE=/var/lib/hive
HIVE_ETC=/etc/hive
HIVE_LOGS=/var/log/hive
NODE_MAJOR=24
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICES=(queen quorum orchestrator collector keeper guard entrance stream)

workers=""
fill_rows=""
start=1
force=0
while [ $# -gt 0 ]; do
  case "$1" in
    --entrance-workers) workers="${2:?--entrance-workers needs a number}"; shift 2 ;;
    --fill-orders) fill_rows="${2:?--fill-orders needs a number}"; shift 2 ;;
    --no-start) start=0; shift ;;
    --force) force=1; shift ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done
if [ -n "$workers" ] && ! [[ "$workers" =~ ^[1-9][0-9]*$ ]]; then echo "--entrance-workers: a whole number from 1" >&2; exit 2; fi
if [ -n "$fill_rows" ] && ! [[ "$fill_rows" =~ ^[0-9]+$ ]]; then echo "--fill-orders: a whole number" >&2; exit 2; fi

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
fail() { printf '\033[31mошибка:\033[0m %s\n' "$*" >&2; exit 1; }
trap 'fail "остановилось на строке $LINENO: $BASH_COMMAND"' ERR

# ---------------------------------------------------------------------------------------------- checks
[ "$(id -u)" -eq 0 ] || fail "нужен root: sudo bash $0 $*"
. /etc/os-release
if [ "${ID:-}" != ubuntu ] || [ "${VERSION_ID:-}" != 24.04 ]; then
  [ "$force" -eq 1 ] || fail "скрипт для Ubuntu 24.04, а здесь ${PRETTY_NAME:-неизвестная система} (--force, чтобы всё равно)"
  note "не Ubuntu 24.04 (${PRETTY_NAME:-?}): продолжаю по --force"
fi
# the hive's Postgres image downloads WAL-G for amd64 (infra/postgres/Dockerfile)
[ "$(dpkg --print-architecture)" = amd64 ] || fail "нужен amd64: образ Postgres улья берёт WAL-G для amd64, а здесь $(dpkg --print-architecture)"
[ -f "$SOURCE/package.json" ] && [ -f "$SOURCE/tools/hive.ts" ] || fail "скрипт должен лежать в scripts/ репозитория улья ($SOURCE не похож на него)"

export DEBIAN_FRONTEND=noninteractive

step "Базовые пакеты"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg rsync openssl
install -m 0755 -d /etc/apt/keyrings

# ------------------------------------------------------------------------------------------ docker engine
step "Docker Engine"
if docker compose version >/dev/null 2>&1 && dpkg -s docker-ce >/dev/null 2>&1; then
  note "уже стоит: $(docker --version)"
else
  for old in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
    if dpkg -s "$old" >/dev/null 2>&1; then note "убираю $old: мешает пакетам Docker"; apt-get remove -y -q "$old"; fi
  done
  # as https://docs.docker.com/engine/install/ubuntu/ says
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  cat > /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  apt-get update -q
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker >/dev/null
note "$(docker --version); $(docker compose version)"

# ------------------------------------------------------------------------------------------------ node
step "Node.js $NODE_MAJOR"
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" = "$NODE_MAJOR" ]; then
  note "уже стоит: $(node --version)"
else
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
  note "$(node --version), npm $(npm --version)"
fi
NODE="$(command -v node)"

# ------------------------------------------------------------------------------------------ user, code
step "Пользователь $HIVE_USER и код в $HIVE_DIR"
if ! id "$HIVE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$HIVE_STATE" --create-home --shell /usr/sbin/nologin "$HIVE_USER"
fi
usermod -aG docker "$HIVE_USER"
install -d -o "$HIVE_USER" -g "$HIVE_USER" -m 0750 "$HIVE_DIR" "$HIVE_STATE"
if [ "$SOURCE" != "$HIVE_DIR" ]; then
  # what the hive makes for itself stays: its data, keys, registry, logs and runs are not in the source
  rsync -a --delete \
    --exclude '.git/' --exclude 'node_modules/' --exclude '.turbo/' --exclude 'dist/' \
    --exclude '/.hive/' --exclude '/.runs/' --exclude '/infra/.env.backup' --exclude '/infra/.env.files' \
    "$SOURCE/" "$HIVE_DIR/"
  note "код скопирован из $SOURCE"
fi
chown -R "$HIVE_USER:$HIVE_USER" "$HIVE_DIR"
as_hive() { runuser -u "$HIVE_USER" -- env HOME="$HIVE_STATE" "$@"; }
(cd "$HIVE_DIR" && as_hive npm ci --no-audit --no-fund --loglevel=error)
note "зависимости установлены"

# ---------------------------------------------------------------------------------------------- secrets
step "Секреты в $HIVE_ETC"
install -d -o root -g "$HIVE_USER" -m 0750 "$HIVE_ETC"
# a value is made once and kept on every later run
keep_or_make() { # file key command…
  local file="$1" key="$2"; shift 2
  touch "$file"
  # in single quotes: systemd takes a backslash in a bare value for an escape and would eat the key's \n
  if ! grep -q "^${key}=" "$file"; then printf "%s='%s'\n" "$key" "$("$@")" >> "$file"; note "$key создан в $file"; fi
}
set_value() { # file key value
  local file="$1" key="$2" value="$3"
  touch "$file"
  if grep -q "^${key}=" "$file"; then sed -i "s|^${key}=.*|${key}=${value}|" "$file"; else printf '%s=%s\n' "$key" "$value" >> "$file"; fi
}
pollen_secret() { openssl rand -hex 32; }
# one line: systemd's EnvironmentFile holds a value per line, the entrance reads \n as a line break
entrance_key() { openssl genpkey -algorithm ed25519 | awk 'BEGIN { ORS = "\\n" } { print }' | sed 's/\\n$//'; }

keep_or_make "$HIVE_ETC/hive.env" HIVE_POLLEN_SECRET pollen_secret
keep_or_make "$HIVE_ETC/entrance.env" HIVE_ENTRANCE_KEY entrance_key
if [ -n "$workers" ]; then set_value "$HIVE_ETC/entrance.env" HIVE_ENTRANCE_WORKERS "$workers"; fi
grep -q '^HIVE_ENTRANCE_WORKERS=' "$HIVE_ETC/entrance.env" || set_value "$HIVE_ETC/entrance.env" HIVE_ENTRANCE_WORKERS 1
chown root:"$HIVE_USER" "$HIVE_ETC/hive.env" "$HIVE_ETC/entrance.env"
chmod 0640 "$HIVE_ETC/hive.env" "$HIVE_ETC/entrance.env"
note "вход: $(grep '^HIVE_ENTRANCE_WORKERS=' "$HIVE_ETC/entrance.env" | cut -d= -f2) процесс(ов)"

# -------------------------------------------------------------------------------------------------- logs
step "Журнал в $HIVE_LOGS"
install -d -o "$HIVE_USER" -g "$HIVE_USER" -m 0750 "$HIVE_LOGS"
cat > /etc/logrotate.d/hive <<EOF
$HIVE_LOGS/*.log {
  daily
  rotate 7
  compress
  delaycompress
  missingok
  notifempty
  # the services keep the file open (O_APPEND): copy and truncate, nobody needs restarting
  copytruncate
}
EOF

# ------------------------------------------------------------------------------------------------ units
step "Службы systemd"
UNITS=/etc/systemd/system
common_service() { # the [Service] lines every hive process shares
  cat <<EOF
User=$HIVE_USER
Group=$HIVE_USER
EnvironmentFile=$HIVE_ETC/hive.env
Environment=HOME=$HIVE_STATE
StandardOutput=append:$HIVE_LOGS/hive.log
StandardError=append:$HIVE_LOGS/hive.log
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
LimitNOFILE=65536
EOF
}

cat > "$UNITS/hive-infra.service" <<EOF
[Unit]
Description=Hive infrastructure: Postgres, PgBouncer, NATS, MinIO in Docker (hive up)
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target
PartOf=hive.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=$HIVE_DIR
# the first start builds the Postgres image and pulls the others
TimeoutStartSec=1200
ExecStart=$NODE $HIVE_DIR/tools/hive.ts up
ExecStop=/usr/bin/docker compose -f $HIVE_DIR/infra/docker-compose.yml stop
$(common_service)
EOF

for service in "${SERVICES[@]}"; do
  args=""
  extra=""
  case "$service" in
    stream) args=" --live" ;; # the live hive from NATS on 8787: the console and the load runs read it
    entrance) extra="EnvironmentFile=$HIVE_ETC/entrance.env" ;;
    orchestrator) extra="# a crash or a restart of the orchestrator alone leaves the cells serving: the next one adopts them.
# systemctl stop still drains them (the orchestrator does that on SIGTERM), hence the longer stop.
KillMode=process
TimeoutStopSec=60" ;;
  esac
  cat > "$UNITS/hive-$service.service" <<EOF
[Unit]
Description=Hive $service
Requires=hive-infra.service
After=hive-infra.service
PartOf=hive.target

[Service]
Type=simple
WorkingDirectory=$HIVE_DIR/apps/$service
ExecStart=$NODE $HIVE_DIR/apps/$service/src/main.ts$args
Restart=always
RestartSec=2
$(common_service)
$extra
EOF
done

wants="hive-infra.service $(printf 'hive-%s.service ' "${SERVICES[@]}")"
cat > "$UNITS/hive.target" <<EOF
[Unit]
Description=The hive: infrastructure and every service
Wants=$wants
After=$wants

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable hive.target >/dev/null 2>&1
note "hive.target включён: улей поднимается при загрузке"

if [ "$start" -eq 0 ]; then
  step "Готово, не запускаю (--no-start)"
  note "запуск: sudo systemctl start hive.target"
  exit 0
fi

# ------------------------------------------------------------------------------------------------ start
step "Запуск (первый раз долго: собирается образ Postgres)"
# an update: the services restart on the new code; the infrastructure keeps running
if systemctl is-active --quiet hive-infra.service; then
  systemctl restart "${SERVICES[@]/#/hive-}"
fi
systemctl start hive.target

wait_for() { # what url seconds [any: any HTTP answer will do, not only 2xx]
  local what="$1" url="$2" seconds="$3" fail_flag="-f" i
  [ "${4:-}" = any ] && fail_flag=""
  for ((i = 0; i < seconds; i += 2)); do
    if curl $fail_flag -sS -o /dev/null --max-time 2 "$url" 2>/dev/null; then note "$what: отвечает"; return 0; fi
    sleep 2
  done
  return 1
}
wait_for "инфраструктура" http://127.0.0.1:8222/healthz 1200 || fail "NATS не поднялся: journalctl -u hive-infra; tail $HIVE_LOGS/hive.log"
wait_for "вход 127.0.0.1:8080" http://127.0.0.1:8080/health 180 || fail "вход не отвечает: tail -n 50 $HIVE_LOGS/hive.log"
wait_for "сота orders через вход" http://127.0.0.1:8080/v1/cells/letok/orders/health/ready 300 || fail "сота orders не готова: tail -n 50 $HIVE_LOGS/hive.log"
wait_for "сота receipts через вход" http://127.0.0.1:8080/v1/cells/letok/receipts/health/ready 300 || fail "сота receipts не готова: tail -n 50 $HIVE_LOGS/hive.log"
wait_for "поток 127.0.0.1:8787" http://127.0.0.1:8787/ 60 any || note "поток не ответил: прогону он нужен (journalctl -u hive-stream)"

if [ -n "$fill_rows" ]; then
  step "Заполняю orders до $fill_rows строк"
  (cd "$HIVE_DIR" && as_hive "$NODE" tools/loadtest/fill.ts --rows "$fill_rows")
fi

step "Улей работает"
systemctl --no-pager --plain list-units 'hive*' --type=service --type=target | sed -n '1,20p'
cat <<EOF

  Состояние:   systemctl status hive.target 'hive-*'
  Журнал:      tail -f $HIVE_LOGS/hive.log
  Остановить:  sudo systemctl stop hive.target      Обновить код: sudo bash $SOURCE/scripts/install-server.sh

  Прогон с тем же зерном, что на Windows (ступени 50…1000 по 120 с, зерно 42, 200 ключей):
    sudo powerprofilesctl set performance 2>/dev/null; закройте лишние программы, ноутбук — от сети
    cd $HIVE_DIR && sudo -u $HIVE_USER -H npm run loadtest -- --hive-log $HIVE_LOGS/hive.log
  Отчёт — в $HIVE_DIR/.runs/<прогон>/report.md
EOF
