# dooext

Local Odoo development environment manager for Windows — an actively developed
successor to [DevOdoo](https://www.devodoo.com/), which is closed source and no
longer maintained (its upstream repository returns 404 and its auto-updater
points at a dead URL).

`dooext` does what DevOdoo did — one folder per Odoo environment, docker-compose
based, with a GUI — but from editable source, and it fixes the two defects that
made the old build fail on Windows:

| DevOdoo behaviour | dooext |
| --- | --- |
| Wrote `platform: windows/amd64` into `docker-compose.yml`, so the Linux-only `odoo`/`postgres` images refused to start | Writes `platform: linux/amd64` |
| Wrote no `http_interface`, so Odoo 19+ bound `127.0.0.1` inside the container and the site was unreachable | Writes `http_interface=0.0.0.0` |
| Created the project but never the Odoo database, so "Open Site" always showed Odoo's "create your first database" form, and the only credentials it displayed were PostgreSQL's | Creating a project starts the stack and installs the Odoo database with the login/password you pick, then "Open Site" opens the login page. Odoo and PostgreSQL credentials are listed separately |
| Copy button only on the master password | Copy button on every value, plus a copyable PostgreSQL DSN |
| Stopped development in Dec 2021 | Source in `src/`, unit tests, a boot smoke test, and a functional self-test |

## Install (Windows)

    dist/dooext-Setup-0.2.3.exe

Double-click it; it is a per-user NSIS installer (no administrator rights
needed) that can also change the install directory. It creates a Start-menu and
desktop shortcut for `dooext`. Uninstall via *Settings → Apps* or the shortcut
in the install folder.

The installer is unsigned, so Windows SmartScreen will show a "Windows protected
your PC" prompt — choose *More info → Run anyway*.

## Development

    npm install          # electron + electron-builder (dev dependencies only)
    npm start            # run the app from source
    npm test             # 18 unit tests for the pure logic (ports, config, naming, metadata)
    npm run smoke        # boot the real app headlessly, report renderer errors
    npm run selftest     # create/repair/remove a project in a temp folder
    npm run verify-provision  # start a real throwaway stack and prove the database + login work
    npm run dist         # build the NSIS installer into dist/
    npm run pack         # build an unpacked app into dist/win-unpacked/
    npm run check-package  # after pack/dist: bundle contents + packaged app boot + rendered rows

`npm run smoke`, `npm run selftest`, `npm run verify-provision` and
`npm run check-package` exit non-zero on failure, so they work as a pre-build
gate. None of them touches your real projects folder: the self-test and the
provisioning check point the app at a temporary directory and restore your
setting afterwards (the provisioning check does start real containers, then
deletes them with the app's own delete path).

`npm run smoke` and `check-package` need dooext to be closed, because a second
copy bails out on the single-instance lock.

## Layout

    src/main/            Electron main process (Node)
      main.js            window + lifecycle (+ the DOOEXT_SMOKE hook)
      ipc.js             every IPC channel the renderer may call
      projects.js        scan / create / repair / remove / export projects
      docker.js          docker + docker compose wrapper (never throws), local or over ssh
      ssh.js             ssh.exe/scp.exe wrapper: batch mode, key only, never throws
      servers.js         the remote servers dooext can drive (host/user/key/folder)
      tunnel.js          one `ssh -N -L` port forward per remote project
      hosts.js           hosts-file entry management, incl. UAC fallback
      odoo-http.js       health checks, database create/list, session authenticate
      provision.js       creates the Odoo database and verifies the sign-in
      settings.js        user settings; adopts the DevOdoo projects folder
      lib/               dependency-free, unit-tested logic
        compose.js       docker-compose.yml generation + parsing
        odoo-conf.js     odoo.conf generation + parsing
        ports.js         host-port reading, free-port selection
        names.js         project name validation, path containment
        countries.js     ISO country codes for the create-database form
        project-meta.js  dooext.json: the Odoo login/password/database per project
    src/preload/         contextBridge API (the renderer's only bridge)
    src/renderer/        UI: index.html, styles.css, app.js
    tools/               icon generator, smoke test, self-test, provisioning check, package check
    test/                node:test suites
    build/icon.ico       generated app/installer icon

## What a project looks like

Projects live in the folder shown at the bottom of the sidebar. By default
`dooext` adopts `%USERPROFILE%\devodoo\Apps` when it exists (so existing
environments appear immediately) and otherwise uses `%USERPROFILE%\dooext\Apps`.
Change it under *Settings*.

Each project is a normal docker-compose stack you can also drive by hand:

    <root>/<name>/docker-compose.yml     web = odoo, db = postgres, both pinned linux/amd64
    <root>/<name>/dooext.json            the Odoo login/password/country dooext created
    <root>/<name>/config/odoo.conf       http_interface=0.0.0.0 + generated master password
    <root>/<name>/addons/                extra addons, mounted at /mnt/extra-addons
    <root>/<name>/data/odoo/             Odoo data directory
    <root>/<name>/volumes/               spare

Ports are chosen from `9000-9100` (web) and `5433-5533` (postgres), skipping
anything another project claims, any port published by a running container, and
anything already listening (Windows' Docker proxy is invisible to a plain bind
probe, so `docker ps` is consulted too). A hosts entry
`127.0.0.1 <name>.local # dooext` is added on create when the process may write
to the hosts file; if not, the UI offers an explicit "Add hosts entry" button
that raises the normal Windows UAC prompt.

## Feature notes

### Two kinds of credentials (the thing that used to confuse everybody)

Odoo ships an empty PostgreSQL server and no Odoo database, so a fresh stack
answers with its "create your first database" form — and DevOdoo only ever
showed the *PostgreSQL* user, which cannot sign in to Odoo. dooext separates and
states both:

- **Odoo sign-in** — the account created inside Odoo (`admin` / the password you
  chose), which is what the site asks for. Shown on *Overview* and on *Database*.
- **PostgreSQL** — the database server behind Odoo, for psql/DBeaver/pgAdmin.

New projects are provisioned end to end: creating one starts the stack, waits
for Odoo, creates the database over the same request Odoo's own selector form
makes (`/web/database/create`, master password from `config/odoo.conf`), and
verifies the sign-in with `/web/session/authenticate`. "Open Site" then goes to
`/web/login`. Uncheck *Start it and create the database now* to keep creation
instant and do it later.

- **Open Site** checks the instance first: if it has no database, dooext creates
  one (same credentials) before opening the browser, so imported DevOdoo
  projects stop landing on the first-run form.
- **Repair** rewrites a project created by DevOdoo (`platform: windows/amd64` →
  `linux/amd64`, adds `http_interface=0.0.0.0`) and leaves the master password,
  ports and everything else untouched. It is idempotent.
- **Create database** (Database tab) does the same provisioning manually, for an
  imported project or a dropped database; it never silently adds a *second*
  database, because two databases make Odoo show a picker instead of a login.
- **Delete** runs `docker compose down -v`, removes the folder (optionally keeps
  it) and cleans the hosts entry. Only lines carrying dooext's `# dooext` marker
  are ever deleted: a hand-written entry for the same domain is reported in the
  result instead of being removed.
- **Export** zips the project folder via Windows' own `Compress-Archive`.
- **Open in VS Code** checks that the configured `editorCommand` (default
  `code`) is on `PATH` first; if it is missing you get a message telling you
  what to install or edit, rather than a button that does nothing.
- The app never throws raw exceptions at you: every IPC call answers
  `{ ok: false, error }` and the UI turns it into a toast.

## Remote servers (Ubuntu)

The same app manages Odoo stacks on an Ubuntu server as well as on this PC.
"Remote" is just a target a project is created on — everything else (database
creation, sign-in check, repair, credentials, logs) is the same code path.

### Preparing the server, once

    # a dedicated user, key-only SSH
    sudo adduser --disabled-password --gecos "" dooext
    sudo mkdir -p /srv/dooext && sudo chown dooext: /srv/dooext

    # Docker Engine + the compose plugin (from Docker's official repository)
    sudo apt install docker-ce docker-compose-plugin
    sudo usermod -aG docker dooext

    # only SSH is exposed; Odoo is reached through a tunnel
    sudo ufw allow 22/tcp

Copy your public key into `dooext@server:~/.ssh/authorized_keys` (or use
`ssh-copy-id`), then in dooext open **Settings → Servers → Add server** with the
host, SSH port, user, the private key file and the folder. **Test** proves the
key, `docker` and the compose plugin in one go. No password is stored and every
connection runs in batch mode, so a missing key is a message instead of a hang.

### How a remote application works

- The project folder stays on this PC (`%USERPROFILE%\dooext\Apps\<name>`) and
  is the source of truth: `docker-compose.yml`, `config/odoo.conf`, `addons/`,
  `dooext.json`.
- Ports are picked from what the *server* already listens on (`ss -ltn` plus its
  `docker ps`), so a local listener cannot make a remote stack collide.
- The compose file publishes Odoo on the server's loopback only
  (`127.0.0.1:9000:8069`), so nothing has to be open on the internet.
- **Start** copies the folder with `scp`, then runs `docker compose up -d` over
  ssh. **Copy files to server** does the copy on its own (handy after editing
  `addons/`).
- Odoo is reached through `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`,
  opened on demand (Open Site, Start, Open tunnel) and closed when the app quits.
  The browser therefore opens `http://localhost:<local port>/web/login`.
- Logs, container state, **Open Shell** (a real ssh session in the project
  folder) and **Open in VS Code** (VS Code's own SSH remote) work on the server.
- **Export** streams a `.tar.gz` of the folder from the server; a local project
  still exports a `.zip`.
- **Files** (a project tab) browses the folder on the server: open a text file in
  an editor and save it back, upload files or a whole addons folder, delete an
  entry, or tail a file. Writes are sent over ssh stdin as base64 so the remote
  shell cannot mangle them, and every path is confined to the project folder —
  `..` is refused. For container output use the Logs tab instead.

### Checking it

    npm run verify-remote     # skips unless DOOEXT_REMOTE_HOST is set

    DOOEXT_REMOTE_HOST=203.0.113.10 DOOEXT_REMOTE_USER=dooext \
    DOOEXT_REMOTE_KEY=%USERPROFILE%\.ssh\id_ed25519 npm run verify-remote

It creates a throwaway project on that server, provisions its database, checks
the login page through the tunnel, and deletes the application again. The
folder it leaves on the server is reported; remove it by hand.

### Limits

- No SFTP browsing: the folder buttons open the local copy, which is where you
  edit `addons/`.
- The server folder survives "Delete" (the dialog says so) — dooext never
  removes files it did not copy in this session.
- One stack folder per project, and no rsync of a remote filestore.

## Server management

Every configured server also has its own view: click it under **Servers** in the
sidebar. This is the "server management GUI" half of dooext — it drives the same
ssh connection the stacks use, and nothing is polled: each tab is read when you
open it or press **⟳ Refresh**.

| Tab | What it does |
| --- | --- |
| Overview | OS, kernel, CPUs, uptime and load, memory, disk use, Docker and compose versions, how `sudo` is unlocked (saved password, password-less, or not at all), ufw state, listening ports |
| Services | Every systemd service with its running state and boot state, filterable; **Start / Stop / Restart** and **Logs** (journalctl, last 200 lines) |
| Docker | Engine and compose versions, **Install Docker Engine** when it is missing, how much disk docker uses, and containers, images, volumes and networks with Start / Stop / Restart / Remove. **Clean up** removes stopped containers, unused images (or all unused images), unused volumes and networks, and the build cache — only what nothing uses; removals ask first |
| Network | ufw status and rules, **Allow / Deny / Remove allow** for a port, and the ports the server listens on |
| Packages | What `apt` can upgrade, **Update all packages**, and **Install** a package by name |
| Console | Any command, run as the SSH user — tick **sudo** to run it as root. Quick buttons for `uptime`, `df -h`, `free -m`, `docker ps`, `ss -ltn`, `journalctl` |

### Root actions need a way to unlock sudo

Services, firewall rules, package installs and the console's **sudo** toggle run
as root. Every connection is batch mode, so a password prompt can never be
answered interactively. Two ways to make it work:

**Save the sudo password for the server** — dooext stores it in its own settings,
encrypted with the Windows keystore (DPAPI), and hands it to `sudo -S` on stdin.
It never reaches the renderer, is never written in clear text, and never appears
on a command line. Nothing has to change on the server. Clear it again with
**Forget saved sudo password** in the same dialog.

**Or make sudo password-less for that user** — dooext falls back to `sudo -n`
when no password is saved:

    # /etc/sudoers.d/dooext  (as root, via visudo -f)
    dooext ALL=(ALL) NOPASSWD: ALL

A scoped list of commands looks tidier but does not work here: dooext runs
elevated commands as `sudo -n sh -c '…'`, and sudo matches `sh`, not what is
inside it. Either allow `/bin/sh` (equivalent to `ALL`) or use the saved password.

Either way a refusal becomes a sentence, not a hang: *sudo wants a password* or
*sudo refused the saved password*.
Without it the view is read-only: overview, services, containers and logs still
work, but service actions, firewall changes and installing packages do not.

### Installing Docker from the app

**Install Docker Engine** on the Docker tab (or the button on Overview) adds
Docker's official apt repository, installs `docker-ce`, `docker-ce-cli`,
`containerd.io`, `docker-buildx-plugin` and `docker-compose-plugin`, enables the
daemon, and adds the SSH user to the `docker` group so the app can use it
immediately. It needs root — the saved sudo password or password-less sudo.
Nothing else is installed behind your back: no package is upgraded until you
press **Update all packages**.

## Ideas for the next iteration

- Multiple databases per project (create/duplicate/drop/backup-restore).
- A "pillow"/mount the enterprise addons folder, `odoo-bin` shell helpers.
- Remember the last chosen country and demo-data preference per machine.
- Code signing so SmartScreen stops complaining.
- Auto-update (electron-builder supports an NSIS update feed).

## Relationship to the old app

Nothing is shared with the installed DevOdoo build: `dooext` has its own window,
its own settings file (`%APPDATA%\dooext\config.json`) and its own installer, and
it only *reads and writes project folders*. The asar patch and backups created
earlier live in `../devodoo-patch/` if you ever want to restore DevOdoo exactly
as shipped.
#   d o o e x t _ s s h  
 