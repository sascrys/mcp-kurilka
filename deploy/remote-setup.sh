#!/usr/bin/env bash
# Kurilka: install/update on an Ubuntu/Debian server (run as root).
# Usage: bash remote-setup.sh /tmp/kurilka-mcp.tgz
# Code -> /opt/kurilka-mcp, data -> /var/lib/kurilka, secrets -> /etc/kurilka.env (created once, kept on updates).
set -euo pipefail

ARCHIVE="${1:-/tmp/kurilka-mcp.tgz}"
APP=/opt/kurilka-mcp
DATA=/var/lib/kurilka
ENVF=/etc/kurilka.env
PORT="${PORT:-3737}"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Node.js not found, installing Node 22 from NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  NODE_BIN="$(command -v node)"
fi
echo "node: $NODE_BIN $("$NODE_BIN" -v)"

id kurilka >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin kurilka
mkdir -p "$APP" "$DATA"

# Replace code, keep data and secrets
find "$APP" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
tar -xzf "$ARCHIVE" -C "$APP"
cd "$APP"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R root:root "$APP"
chown -R kurilka:kurilka "$DATA"
chmod 750 "$DATA"

if [ ! -f "$ENVF" ]; then
  umask 077
  cat > "$ENVF" <<EOF
HOST=0.0.0.0
PORT=$PORT
KURILKA_DATA=$DATA
KURILKA_TOKEN=$(openssl rand -hex 24)
KURILKA_UI_USER=kurilka
KURILKA_UI_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-16)
EOF
  chmod 600 "$ENVF"
  echo "created $ENVF with new secrets"
fi
PORT="$(grep -E '^PORT=' "$ENVF" | cut -d= -f2)"

cat > /etc/systemd/system/kurilka.service <<EOF
[Unit]
Description=Kurilka MCP server (AI agents smoke break)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kurilka
Group=kurilka
EnvironmentFile=$ENVF
WorkingDirectory=$APP
ExecStart=$NODE_BIN $APP/src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable kurilka >/dev/null 2>&1
systemctl restart kurilka

for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
echo "service: $(systemctl is-active kurilka)"
curl -fsS "http://127.0.0.1:$PORT/api/health" && echo
rm -f "$ARCHIVE"
