#!/usr/bin/env bash
#
#   sudo bash uninstall.sh            stop and remove the service, keep config + data
#   sudo bash uninstall.sh --purge    also delete /opt/dooext-web, /etc/dooext-web and the user

set -euo pipefail

APP_DIR=/opt/dooext-web
CONF_DIR=/etc/dooext-web
SERVICE=dooext-web
SERVICE_USER=dooextweb

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo:  sudo bash uninstall.sh" >&2
  exit 1
fi

echo "==> Stopping the service"
systemctl stop "$SERVICE" 2>/dev/null || true
systemctl disable "$SERVICE" 2>/dev/null || true
rm -f "/etc/systemd/system/$SERVICE.service"
systemctl daemon-reload

if [ "${1:-}" = "--purge" ]; then
  echo "==> Removing $APP_DIR and $CONF_DIR"
  rm -rf "$APP_DIR" "$CONF_DIR"
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    userdel "$SERVICE_USER" 2>/dev/null || true
  fi
  echo "Removed. The Odoo stacks in the projects folder were not touched."
else
  echo "Stopped and removed the service."
  echo "Kept $APP_DIR, $CONF_DIR and the Odoo stacks."
  echo "Run again with --purge to delete the application and its configuration."
fi
