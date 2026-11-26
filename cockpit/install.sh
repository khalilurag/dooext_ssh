#!/usr/bin/env bash
# Install the two Dooext Cockpit packages.
#
# Nothing is built and nothing is compiled: a Cockpit package is plain
# HTML/CSS/JS plus a manifest.json, so this script only copies files.
# No Node.js, npm or bundler is involved anywhere.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
packages=(dooext_docker dooext_odoo)
mode="system"
action="install"

usage() {
    cat <<'EOF'
Usage: ./install.sh [--user | --system] [--remove]

  --system   install into /usr/share/cockpit for every user (needs root)  [default]
  --user     install into ~/.local/share/cockpit for this user only (no root)
  --remove   remove the packages from the chosen location
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --user) mode="user" ;;
        --system) mode="system" ;;
        --remove) action="remove" ;;
        -h|--help) usage; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
done

if [ "$mode" = "system" ]; then
    if [ "$(id -u)" -ne 0 ]; then
        echo "A system-wide install needs root: run it with sudo, or use --user" >&2
        echo "to install into ~/.local/share/cockpit instead." >&2
        exit 1
    fi
    target="/usr/share/cockpit"
else
    target="${XDG_DATA_HOME:-$HOME/.local/share}/cockpit"
fi

for pkg in "${packages[@]}"; do
    if [ "$action" = "remove" ]; then
        rm -rf "${target:?}/$pkg"
        echo "removed $target/$pkg"
        continue
    fi
    if [ ! -f "$here/$pkg/manifest.json" ]; then
        echo "missing package: $here/$pkg/manifest.json" >&2
        exit 1
    fi
    install -d "$target/$pkg"
    cp -f "$here/$pkg"/* "$target/$pkg/"
    echo "installed $target/$pkg"
done

if [ "$action" = "install" ]; then
    cat <<EOF

Log out of Cockpit and log back in; both pages are then under "Tools":
  Dooext Docker   containers, images, volumes, networks, log tail, actions
  Dooext Odoo     Odoo stacks, web URL, databases, odoo.conf, logs, actions

Verify that Cockpit sees them:
  cockpit-bridge --packages | grep dooext
EOF
fi
