# dooext web

A small web UI for the Odoo **test stacks that live on an Ubuntu server**. It
runs *on* that server, talks to the local Docker socket, and is reached from a
browser over HTTPS — no SSH, no Electron, no build step, no npm dependencies.

It is the browser half of `dooext`, for a machine that is shared: the desktop app
creates and provisions the stacks, this UI lets anyone on the team look at them
and start, stop, restart and read logs without an SSH account.

| Screen | What it shows |
| --- | --- |
| Overview | Host name, OS, kernel, uptime, CPU count, load, memory, disk use of the projects folder, Docker engine + compose versions, every container on the host |
| Projects | Every folder under the projects root with a `docker-compose.yml`/`compose.yaml`, its container state (`2/2 running`), Start / Stop / Restart, logs, and an "Open site" link when `dooext.json` records a published port |
| Files | The projects folder: browse, filter, edit a text file (Save with Ctrl+S), upload, download, create a folder, rename, delete |
| Console | One command at a time as the service user, optionally through `sudo` when `console.sudoPassword` is configured, with quick history |

There is **no SSH anywhere** in this project: every command runs locally with
`child_process` and an argument array, and every path is confined to the projects
root.

## Install on Ubuntu

Requires Node.js **18 or newer** and Docker Engine (already needed for the
stacks). The installer does not install Node or Docker for you; it prints the
NodeSource command if Node is missing.

    sudo bash install.sh

It prompts for the port (default **443**) and the projects folder (default
`/srv/odoo`), then:

- creates the system user `dooextweb` and adds it to the `docker` group;
- copies the app to `/opt/dooext-web`;
- writes `/etc/dooext-web/config.json` (mode 0600);
- installs and starts `dooext-web.service`, with
  `AmbientCapabilities=CAP_NET_BIND_SERVICE` so port 443 needs no root;
- allows the port through `ufw`, if ufw is active;
- asks for the first account (password twice) when none exists.

Open `https://<server-address>/`. The certificate is self-signed on first start
(generated with `openssl` into `/opt/dooext-web/data/certs/`), so the browser
shows one warning; accept it, or switch to a real certificate below.

Uninstall:

    sudo bash uninstall.sh            # stop + remove the unit, keep data
    sudo bash uninstall.sh --purge    # also delete /opt, /etc and the user

## Changing the port later

Edit `port` in `/etc/dooext-web/config.json`, then:

    sudo systemctl restart dooext-web
    sudo ufw allow 8443/tcp     # if you moved off 443 and ufw is on

Port 443 needs the capability grant in the unit; any port above 1024 works
without it. `host` (`0.0.0.0` by default) decides which interface it listens on.

## Accounts

    sudo -u dooextweb node /opt/dooext-web/tools/adduser.js alice
    sudo -u dooextweb node /opt/dooext-web/tools/adduser.js bob --role viewer
    sudo -u dooextweb node /opt/dooext-web/tools/adduser.js --list
    sudo -u dooextweb node /opt/dooext-web/tools/adduser.js bob --delete

Passwords are hashed with scrypt; only the hash is stored. An `admin` may change
things (start/stop, upload, edit, delete, console); a `viewer` gets read-only
access. Sessions are in memory and last 12 hours (`sessionTtlHours`), so a
service restart signs everyone out.

## Configuration

`/etc/dooext-web/config.json`, documented by `config.example.json`:

| Key | Meaning |
| --- | --- |
| `host`, `port` | Listen address and port (default `0.0.0.0:443`) |
| `projectsRoot` | The only folder the UI browses or serves; default `/srv/odoo` |
| `sitePort` | Fallback for the "Open site" link when `dooext.json` has no port |
| `tls.mode` | `selfsigned` (default), `files` (your own key/cert), or `none` (loopback testing only) |
| `tls.certFile`, `tls.keyFile` | Used with `tls.mode: "files"`, e.g. Let's Encrypt files |
| `tls.hostnames` | Extra names for the generated certificate (IPs are detected automatically) |
| `dataDir` | Where the generated certificate lives; default `/opt/dooext-web/data` |
| `console.enabled` | Set `false` to remove the Console tab's ability to run anything |
| `console.allowSudo` + `console.sudoPassword` | Allow root commands, fed to `sudo -S` on stdin (never on a command line) |
| `limits.uploadBytes` | Largest upload accepted (default 50 MB) |
| `limits.textBytes` | Largest file the editor opens or saves (default 1 MB) |
| `limits.commandTimeoutMs` | Console/command timeout (default 120 s) |

Because the config holds password hashes and possibly the sudo password, keep it
`0600` and owned by `dooextweb` (the installer does this).

### Using a real certificate

    tls: { "mode": "files", "certFile": "/etc/letsencrypt/live/odoo.example.com/fullchain.pem",
           "keyFile": "/etc/letsencrypt/live/odoo.example.com/privkey.pem" }

The service user must be able to read both files (for example add it to the
`ssl-cert` group, or copy the pair to `/etc/dooext-web/tls/`).

## Development

    npm start                      # uses ./config.json, port 443
    npm run dev                    # port 8443, TLS off — http://localhost:8443
    npm test                       # unit tests (paths, auth, config, docker parsing)
    node tools/adduser.js admin    # creates ./config.json if it does not exist

Copy `config.example.json` to `config.json` (git-ignored) and point
`projectsRoot` at a folder with a compose stack to try it. `npm run dev` is the
quickest loop: no certificate, no privileged port.

## Limits, stated plainly

- It **manages** stacks; it does not create Odoo databases or new compose
  projects — that stays in the desktop `dooext` app, which also writes
  `dooext.json` with the login/database names shown here.
- "Open site" only links to a published port recorded in `dooext.json`; if the
  stack publishes Odoo on the server's loopback (as `dooext` does for remote
  projects), the link will not work from another machine — use an SSH tunnel or
  put a reverse proxy in front of it.
- The file browser and editor are confined to `projectsRoot`. Symlinks that
  point outside it are refused after resolution.
- Actions run as `dooextweb`, so that user needs to be in the `docker` group and
  to own (or have write access to) the stacks it should manage.
- The session store is in memory: nothing is persisted except the config.

## Layout

    src/server.js      http(s) server, sessions, CSP, static files
    src/api.js         JSON endpoints (projects, files, console, overview)
    src/docker.js      compose discovery, status, start/stop/restart, logs
    src/files.js       confined file browsing, editing, uploads, deletion
    src/exec.js        local command runner (no shell strings from user data)
    src/config.js      config load/validate/save
    src/auth.js        scrypt password hashing and verification
    src/sessions.js    in-memory sessions and cookies
    src/tls.js         self-signed certificate generation / file loading
    src/lib/paths.js   pure path confinement helpers
    src/static/        index.html, app.js, styles.css, favicon
    tools/adduser.js   account CLI
    deploy/            systemd unit template
    test/              node:test suites
