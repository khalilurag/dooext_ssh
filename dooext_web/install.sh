#!/usr/bin/env bash
#
# dooext-web installer for Ubuntu.
#
#   sudo bash install.sh
#   sudo PORT=8443 PROJECTS_ROOT=/srv/odoo bash install.sh
#
# Installs to /opt/dooext-web, keeps the configuration in
# /etc/dooext-web/config.json, runs as the unprivileged "dooextweb" user via
# systemd, and grants only CAP_NET_BIND_SERVICE so port 443 works without root.

set -euo pipefail

APP_DIR=/opt/dooext-web
CONF_DIR=/etc/dooext-web
CONF_FILE="$CONF_DIR/config.json"
SERVICE=dooext-web
SERVICE_USER=dooextweb
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo:  sudo bash install.sh" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  cat >&2 <<'MSG'
Node.js 18 or newer is required and was not found.
On Ubuntu 22.04/24.04, install it from NodeSource:

  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt install -y nodejs

Then run this installer again.
MSG
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Node.js $NODE_MAJOR is too old (18+ is required). Install a newer one from NodeSource." >&2
  exit 1
fi

PORT="${PORT:-}"
if [ -z "$PORT" ]; then
  PORT=443
  if [ -t 0 ]; then
    read -r -p "Port for the web UI [443]: " answer || true
    PORT="${answer:-443}"
  fi
fi
case "$PORT" in
  ''|*[!0-9]*) echo "The port must be a number." >&2; exit 1 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "The port must be between 1 and 65535." >&2
  exit 1
fi

ROOT_FOLDER="${PROJECTS_ROOT:-}"
if [ -z "$ROOT_FOLDER" ]; then
  ROOT_FOLDER=/srv/odoo
  if [ -t 0 ]; then
    read -r -p "Folder holding the Odoo stacks [/srv/odoo]: " answer || true
    ROOT_FOLDER="${answer:-/srv/odoo}"
  fi
fi
case "$ROOT_FOLDER" in
  /*) ;;
  *) echo "The projects folder must be an absolute path." >&2; exit 1 ;;
esac

echo "==> Creating the service user"
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi
if getent group docker >/dev/null 2>&1; then
  usermod -aG docker "$SERVICE_USER" || true
fi

echo "==> Installing the application into $APP_DIR"
mkdir -p "$APP_DIR"
for item in src tools deploy package.json README.md config.example.json; do
  rm -rf "$APP_DIR/$item"
  cp -a "$SOURCE_DIR/$item" "$APP_DIR/$item"
done
chown -R root:root "$APP_DIR"
chmod -R a+rX "$APP_DIR"
mkdir -p "$APP_DIR/data"
chown "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/data"
chmod 700 "$APP_DIR/data"

echo "==> Preparing the projects folder $ROOT_FOLDER"
if [ ! -d "$ROOT_FOLDER" ]; then
  mkdir -p "$ROOT_FOLDER"
  chown "$SERVICE_USER:$SERVICE_USER" "$ROOT_FOLDER"
  chmod 755 "$ROOT_FOLDER"
fi

echo "==> Writing the configuration"
mkdir -p "$CONF_DIR"
if [ -f "$CONF_FILE" ]; then
  echo "    Keeping the existing $CONF_FILE (port and users untouched)."
  PORT="$(node -p "require('$CONF_FILE').port")"
else
  node - "$CONF_FILE" "$PORT" "$ROOT_FOLDER" <<'NODE'
const fs = require('fs');
const [file, port, root] = process.argv.slice(2);
const config = {
  host: '0.0.0.0',
  port: Number(port),
  projectsRoot: root,
  sitePort: 8069,
  tls: { mode: 'selfsigned', certFile: '', keyFile: '', hostnames: [] },
  dataDir: '',
  sessionTtlHours: 12,
  console: { enabled: true, allowSudo: true, sudoPassword: '' },
  limits: { uploadBytes: 52428800, textBytes: 1048576, commandTimeoutMs: 120000 },
  users: [],
};
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
NODE
  chown "$SERVICE_USER:$SERVICE_USER" "$CONF_FILE"
  chmod 600 "$CONF_FILE"
fi

echo "==> Installing the systemd service"
install -m 644 "$APP_DIR/deploy/dooext-web.service" "/etc/systemd/system/$SERVICE.service"
sed -i "s|^ExecStart=.*|ExecStart=$NODE_BIN $APP_DIR/src/server.js|" "/etc/systemd/system/$SERVICE.service"
sed -i "s|^ReadWritePaths=.*|ReadWritePaths=$APP_DIR/data $ROOT_FOLDER|" "/etc/systemd/system/$SERVICE.service"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"

echo "==> Opening the firewall (ufw)"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi 'Status: active'; then
  ufw allow "${PORT}/tcp" >/dev/null 2>&1 || true
fi

USERS="$(node -p "Array.isArray(require('$CONF_FILE').users) ? require('$CONF_FILE').users.length : 0")"
if [ "$USERS" = "0" ]; then
  echo
  echo "==> Creating the first account"
  if [ -t 0 ] && [ -t 1 ]; then
    read -r -p "Admin user name [admin]: " ADMIN_NAME || true
    ADMIN_NAME="${ADMIN_NAME:-admin}"
    sudo -u "$SERVICE_USER" "$NODE_BIN" "$APP_DIR/tools/adduser.js" "$ADMIN_NAME"
  else
    echo "    No users yet. Create one with:"
    echo "      sudo -u $SERVICE_USER $NODE_BIN $APP_DIR/tools/adduser.js admin"
  fi
fi

echo
if systemctl is-active --quiet "$SERVICE"; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo "dooext-web is running."
  echo "  URL:    https://${IP:-<server-address>}:$PORT"
  echo "  Config: $CONF_FILE"
  echo "  Logs:   journalctl -u $SERVICE -f"
  echo
  echo "The certificate is self-signed, so the browser warns once."
  echo "To change the port later, edit \"port\" in $CONF_FILE and run: systemctl restart $SERVICE"
else
  echo "The service did not start. Recent log:" >&2
  journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
  exit 1
fi
