# Pending tasks

Local Windows Electron app `dooext` extended into a remote GUI controller for the Odoo stack on Ubuntu `192.168.101.133` (`monitoring`). Build the server-management tabs one at a time; verify each against the live server before moving on.

Server facts (used across many tabs): host `monitoring`, Ubuntu 22.04.5 LTS, kernel `5.15.0-203-generic`, arch `x86_64`, CPU `QEMU Virtual CPU version 2.5+`, 1 core, memTotal 2GB / available ~1GB, timezone `Etc/UTC`, NTP true, booted `2026-11-13 09:43:11`, uptime ~2h, load `0,0,0.01`, 598 timezones. SSH key `C:/Users/arafath/AppData/Roaming/dooext/keys/id_ed25519`, server id `srv_odoo_local`, remote user `unfadmin`, remoteDir `/home/unfadmin/dooext`. Tunnels 18069/18073; web 9000/9004 on `127.0.0.1`, DB 5433/5437; test stack `testodoo6` is Up with DB + demo data.

---

## Remaining tasks

### Remaining remote-management modules (one at a time)
- [x] Section 10: server backups — defined as database dumps + folder archives on the server, built and verified live (see Done).

- [x] Section 17: SSH terminal with xterm.js — done, verified live.
- [x] Section 18: Docker Engine API over SSH — done, verified live.
- [x] Section 19: Settings screen — application settings, the servers table and live server facts in one main-pane view, verified live (see Done).

- [x] Sections 11 and 12: networking and firewall — reworked and verified live (see Done): the ufw read no longer uses a non-interactive sudo that always failed.
- [x] Section 13: APT — verified live (7 upgradable packages, real names/versions/repos; install and update-all go through the elevated path).
- [x] Section 15: Processes — verified live (134 rows, filter and RAM sort correct), with the count caption fixed.

### Test gate
- [x] `npm test` is 67/67 (63 before the shared-session, SMART, traffic and docker-stats tests).
- [x] `npm run smoke` exits 0 with no renderer messages.

---

## Done

### Share a running Odoo with other people (from the Application view)

The complaint that started this: a stack publishes `127.0.0.1:9000->8069`, so `http://192.168.101.133:9000` works on the server itself and nowhere else. Sharing therefore means republishing the web port, not just formatting a URL.

- **Where it lives:** a **Share** button in the application header next to *Open Site* (`data-act="share-app"` → `openProjectShare`). For a server-hosted application it opens the share panel for that application's web container; for a PC-hosted one it shows this machine's own address and port(s).
- **The panel** (`openSharePanel`) shows the link in a copyable block, whether it is `published on the network` or `this server only (127.0.0.1)`, the ufw state for that port, the restart policy, every other IPv4 the machine has (each click-to-copy), and the one action that matters: **Publish on the network** / **Stop sharing** / **Allow port**.
- **`src/main/share.js`** — `info`, `publish`, `unshare`, `allowPort`. Publishing edits exactly one compose line (the mapping whose container port is the site's web port), keeps a `docker-compose.yml.dooext-backup` copy, runs `docker compose up -d`, waits for the container to answer on `0.0.0.0`, and opens ufw only when it is active and the port is not already allowed. Unsharing puts `127.0.0.1:` back and closes the rule again. Database mappings are never touched.
- **The Docker tab** also has a *Share with other people* card (`shareSection`) listing every published web port with Copy link / Open / Share…, so a server can be shared without opening the application.
- **`docker-api.js`** now returns structured `published` ports from both the container list and inspect (`publishedFromApi`, `publishedFromBindings`), which is what the links are built from.

Verified live on `srv_odoo_local` through the Application view: the panel reported `this server only (127.0.0.1)`, **Publish on the network** recreated `testodoo6` (up in ~20 s), `ss -ltn` then showed `0.0.0.0:9000` and `[::]:9000`, `docker-compose.yml` went from `'127.0.0.1:9000:8069'` to `'9000:8069'` with a `.dooext-backup` beside it, and `http://192.168.101.133:9000/web/login` answered **200** with `<title>Odoo</title>`. **Stop sharing** was then run and confirmed to restore `127.0.0.1:9000` and the original compose line, and publishing again left testodoo6 shared. The database stays on `127.0.0.1:5433` throughout, and testodoo5 was left private.

Open ends worth knowing: the containers' restart policy is `no`, so a **server reboot** will not bring Odoo back (the Share panel says so); a PC-hosted application's share panel was not exercised because Docker Desktop is paused on this machine.

### The eight improvements · all verified against the live server

1. **One SSH session per server.** `src/main/lib/ssh-session.js` keeps one `ssh2` connection per server and `ssh.run/runInput/runSudo` ride it instead of spawning `ssh.exe` (measured: 503–561 ms per fresh `ssh host true`). A connection or exec refusal falls back to `ssh.exe` before anything runs, so a command is never sent twice and password/agent servers behave as before; `DOOEXT_SSH_SESSION=off` restores the old path. Same server, same window, tab read times: overview 1092→471, system 480→112, services 1515→1139 (the remote `systemctl` dominates), network 1890→414, storage 467→105, packages 802→465, logs 851→208 ms.
2. **Docker exec and live resource use.** `dockerApi.execIn` (create exec → hijacked start → exit code) and `dockerApi.stats` (CPU per core, memory without page cache, network, block IO, pids) both shown in the container panel, polled every 4 s. Verified: `echo hello-from-exec; id -un` returned `hello-from-exec` / `odoo` with `exit 0`; stats read `0% CPU · 148 MB of 1.9 GB · ↓18 MB ↑32 MB · 5 processes`.
3. **Logs: pause/resume and a time range.** `journalctl --since` behind a fixed six-option range (validated in `system.journal`, never user text), and Follow/Pause: follow re-reads every 4 s and repaints only the text, pause stops asking. Verified: caption `300 lines · Last 24 hours`, then `· following`, then `Paused · 300 lines on screen`.
4. **Per-interface traffic.** `parseInterfaces` + `parseNetDev` + `netRates` (half-second sample in its own parallel call), rendered above the listener table. Verified: `br-…`, `docker0`, `ens18` rows with addresses, up/down and Rx/Tx.
5. **SMART health per disk.** One elevated `smartctl -H` batch for every physical disk; `parseSmart` distinguishes pass, fail, unsupported and "cannot ask" instead of implying healthy. This server has no smartmontools, so the chip honestly says `not installed`.
6. **A daily backup that runs without the window.** `backups.setSchedule` writes `/usr/local/bin/dooext-backup.sh` plus `dooext-backup.service`/`.timer` (OnCalendar at the chosen hour, Persistent, 5-minute jitter), dumps into the same folder the tab lists and deletes only `scheduled-*.sql.gz` older than the kept days. Verified end to end: timer listed with next run `2026-11-17 04:16 UTC`, script held the right database/container/keep; then removed through the UI and confirmed all three files and the unit are gone — server left as found, nothing dumped.
7. **Read age and opt-in Auto.** Every tab header shows `Read just now / 20s ago / 4 min ago` from a five-second ticker, and an Auto button re-reads that tab every 15 s (never terminal, console or files). Verified: caption stayed fresh while `Auto on`.
8. **Tests for the new pure parts.** 63 → 67: SMART verdicts, interface/traffic parsing and rate maths (including a reset counter), docker-stats arithmetic, and the ssh-session key (no key file → no claim). `preload`/`ipc` audit still 107 ↔ 107, no channel without a handler.

Gate: `npm test` 67/67, `npm run smoke` exit 0 with `messages: []` (the first smoke run failed only because a leftover probe Electron instance held the profile cache).

### UI uniformity pass and a reference check of every module

What changed, all verified with screenshots of the live app:

- **One heading style.** Sixteen `<h3 style="margin:…">` headings across Docker, Storage, Backups, Network and Settings became `class="section-title"` (24 px above, 8 px below, 15 px semibold), so every tab breaks its content the same way. Storage also gained the missing **Filesystems** heading for its first table.
- **Processes and Services tables fit the pane.** Both overflowed behind a horizontal scrollbar and pushed their action buttons off the edge. Each now has a fixed layout: only the name/description column flexes, chips never wrap (`active / exited` used to break in two and make rows 60 px tall), and the action cells are wide enough for their buttons (measured: 695 px client width, 695 px scroll width, buttons inside the pane).
- **Services got the quick filters Cockpit and the RHEL console lead with**: `All 146 · Running 60 · Failed 0` above the table, filtering client-side with a live count, plus an honest “No unit has failed.” empty state.
- **Packages gained a per-package Update button** on every upgradable row (it runs `apt-get install -y <name>`, which is the supported way to upgrade one package), instead of only “Update all packages”.
- Filter inputs on Services, Processes and Users share one width rule, so their placeholders are no longer cut mid-word.

Reference check — what a mature server console (Cockpit / RHEL web console) offers that this app still does not:

| Module | Reference has | Here | Worth adding |
| --- | --- | --- | --- |
| Overview | CPU/memory usage graphs over time, health indicators | static facts, load average | a small CPU/memory sparkline (needs a sampling loop) |
| System | performance profile, SSH fingerprint, kernel dump config | facts, hostname, timezone, power | SSH fingerprint display |
| Services | units grouped by type (services/sockets/timers/paths), unit file viewer, failed-first view | services only, actions, logs, name filter, state filter | sockets/timers listing; “view unit file” |
| Storage | partitions, LVM, RAID, LUKS, SMART health, resize | filesystems, inodes, devices, folder usage | SMART status per disk; partitions |
| Network | interface traffic graphs, bridges/bonds/VLANs as forms | addresses, ufw, listeners, netplan editor (free text) | per-interface traffic; structured bond/bridge forms |
| Logs | priority + time range filter, pause/resume | priority, unit, boot, lines, text filter | time-range filter, pause |
| Packages | changelogs and CVE links per update | name/version/repo, install, per-package and bulk update | changelog (`apt-get changelog`) on demand |
| Users | login history, SSH keys, lock/unlock | all of those | — |
| Docker | exec into a container, live resource use | list, inspect, logs, start/stop/restart/remove, prune | exec (needs an upgrade path); stats stream |
| Terminal | full shell | full shell | — |

Nothing in that table is a regression; each row is a capability the reference console has and this one does not yet.

### UI pass · grouped sections, a fit-for-purpose process table, keyboard focus
- The 14 sections are grouped in the sub-sidebar under five small-caps headings (This server / Running here / Network and data / Maintenance / Hands on), with a hover and active transition on the items.
- The Processes table was wider than the pane once the sub-sidebar took its space: rows wrapped and the Stop/Kill buttons sat off the edge behind a horizontal scrollbar. It now has its own layout — fixed widths for PID, user, CPU, RAM, state and actions, the command column taking the rest — with `Started` folded into the state cell as `S · 1-04:12:52`, one line per cell, and the seven columns fitting the pane (measured 695 px of client width, 695 of scroll width, actions visible without scrolling). The filter input also gets the width its placeholder needs.
- Long commands and timestamps now truncate with an ellipsis instead of stretching a row, and keyboard focus shows the same pink ring on buttons, inputs, selects and textareas that the pointer gets on hover.
- Collapsed rail: a hairline separates projects from servers now that the labels are gone.
- A sticky table header was tried and reverted — opening the table wrapper to make it stick cost the horizontal scroll inside the wrapper and pushed the action buttons off the pane; the rest of the pass was kept.

### Layout · server sections as a sub-sidebar, and a collapsible main sidebar
- The 14 server tabs are a vertical sub-sidebar now (`.server-layout` = 176px nav + pane, `renderServerMain`), with the active section as a pill and a pink inset bar. Below 1100px the sub-sidebar folds back to a wrapping strip above the content.
- The main sidebar collapses to a 78px rail from the `‹` button in the brand row: project state dots and server initials stay (`.rail-mark`), names/badges/footer buttons hide, every item keeps a title tooltip, and the button becomes `›`. Settings stays reachable from the app menu.
- Verified in the running app: sidebar 288 → 78 → 288 with the main pane 976 → 1186, 14 labelled sections with none of the old strip left, nav at x=320 w=176 beside a pane at x=522 w=710, Docker/Files/Terminal/Processes all still load through the sub-sidebar (the terminal host mounts), no renderer exceptions. Screenshots checked for both states.

### Sections 11 and 12 · Updating the IP address (the app's dial address and the server's netplan)
- `src/main/netplan.js` + `src/main/lib/netplan-parse.js`: `read` (files, addresses, default route, pending revert, saved copies), `check`, `apply`, `keep`, `revert`. IPC `server:netplanCheck|netplanApply|netplanKeep|netplanRevert`, preload methods of the same names, and `netplan` folded into `system.network()` so the tab loads it with the rest.
- Safety: writes are limited to `/etc/netplan/*.yaml` (no `..`, no other path), content must carry `network:` and a `version:` line and no tabs, `netplan generate` runs before anything is applied and a rejected file is rolled back on the server, and every apply arms a transient `dooext-netplan-revert` timer that restores the previous file and re-applies it after 3 minutes unless the user presses **Keep the change**. **Restore the file dooext saved** stays available afterwards for a change that was kept.
- The tab now lists the machine's own addresses (`ens18 192.168.101.133/23 dhcp`, docker bridges left out) with the gateway, offers **Use in dooext** to fill the dial address, and **Test &amp; save** which signs in to the new address first and keeps the old one if that fails.
- Two bugs found by the live run and fixed: **Check** never had its file, so it answered “No netplan file is open.”; and a failed check restored the file from the *revert* copy, which could leave the disk holding a configuration that was not applied — a check now keeps its own copy in `/tmp` and the revert copy is only ever written by a real apply.
- Verified live on `srv_odoo_local`: the tab shows `50-cloud-init.yaml` (`dhcp4: true`), one address, gateway `192.168.101.254`; Check answers “netplan accepts it; the file on disk is unchanged.”; a broken file is refused with netplan's own words (`Invalid YAML: did not find expected ',' or ']'`) and leaves the file intact; applying a secondary `10.99.99.1/24` while keeping DHCP went through, raised the revert banner and armed the timer, **Keep** cancelled it, **Restore the file dooext saved** put the original back; a path outside `/etc/netplan` is refused; `Test &amp; save` answered “dooext now dials 192.168.101.133:22.”. The server is left exactly as found — original file, one address, no timer, no copies. `npm test` 63/63 (two new parser tests).

### Sections 11, 12, 13 and 15 · Network, firewall, APT and Processes — reworked in the current app
- The Network tab was reading the firewall with `sudo -n ufw status` inside the plain ssh script, a leftover from before the app could feed a saved sudo password to sudo. On this server that could only ever answer `sudo: a password is required`, which the parser then read as “inactive, no rules”. `network()` in `src/main/system.js` now runs `ss -ltn` and `elevated(server, 'ufw status')` as two calls, so a saved password is fed to sudo on stdin like every other elevated read.
- `parseUfw` now returns `readable` alongside `installed`/`active`: output with no `Status:` line is *unknown*, not *inactive*. Two existing tests assert it (readable true for a real report, false for “a password is required”).
- The tab shows a `cannot read — root needed` chip with the reason and the advice to save the sudo password, instead of an invented inactive firewall; it states that an installed-but-inactive ufw filters nothing and keeps no visible rules; the firewall toast reports ufw's own last line (`Rules updated (v6)`) instead of echoing the command it sent.
- Processes: the caption said “137 of 136 processes” because `ps -e | wc -l` and the `ps -eo` list are two separate reads and the total was printed unconditionally. It now shows the total only when the list is capped (`400 of 512`), otherwise just the count.
- The Network tab now has a guarded **Enable / Disable firewall** control: `system.firewallToggle` refuses anything that is not a boolean, and when enabling it first runs `ufw allow <ssh port>/tcp` so a default-deny policy cannot cut the connection that asked for it (ufw answers “Skipping adding existing rule” when it is already covered). Both directions confirm in a panel first — enabling spells out that it also starts on boot and names the ports to add, disabling says every port becomes reachable and that rules are kept.
- Verified live end to end: `inactive` → Enable firewall → panel “Enable the firewall?” with Cancel/Enable → Cancel left it inactive → Enable answered *“Allowed SSH on 22/tcp first, so enabling cannot cut your own connection. Firewall is active and enabled on system startup”*, the chip turned `active`, the rules table appeared with `22/tcp allow Anywhere` and its v6 twin, and a fresh ssh read still worked (`135` processes) → Disable answered *“Firewall stopped and disabled on system startup”* and the chip went back to `inactive`. The server is back as found, except that the guard's `allow 22/tcp` rule is now stored (invisible while ufw is off, active if it is ever switched on).
- Verified live on `srv_odoo_local`: Network reads `Status: inactive` truthfully with 6 listening ports (22, 53, 5433, 5437, 9000, 9004); `ufw allow 65530/tcp` and `ufw delete allow 65530/tcp` both answer with ufw's own message and leave no rule behind; a bad port is refused with “Ports run from 1 to 65535.”; Processes shows 134 rows with `load 0.00 0.00 0.00`, the filter narrows `odoo` to 4 rows and RAM sort puts fwupd/odoo/postgres on top; Packages lists 7 upgradable packages (`distro-info 1.1ubuntu0.3 jammy-updates` …). No renderer exceptions; `npm test` 61/61.

### Section 19 · Settings screen — one screen for settings, servers and facts
- Settings is now a main-pane view (`state.view = 'settings'`) instead of the old modal: `openSettings()` / `renderSettingsMain()` / `settingsFactsBody()` / `wireSettings()` / `onSettingsAction()` / `loadSettingsFacts()` in `src/renderer/app.js`. The modal, and its `serverRows`/`wireServers` helpers, are gone.
- Adding and editing a server happens inline too (`serverFormBody` / `openServerForm` / `serverFormFields` / `testServerForm` / `saveServerForm` / `forgetServerSudo`, driven by `data-set="server-…"` actions). `state.serverForm` holds `{ id }` or null; the form renders as a card above the servers table, the Add button hides while it is open, and Test/Save/Cancel/Forget/Browse act on the inputs in place. The old `serverModal` dialog is deleted, so there is no longer any dialog in the settings path. Verified live: Edit renders `Edit odoo.local` in the page with the label, host, key and Forget button filled, no `.modal` present, Test answers `Signed in as unfadmin. Docker 29.9.3, Docker Compose version v5.7.1.`, Cancel restores the Add button, Add renders an empty form, and an empty Save is refused with “The server address (host or IP) is required.” while the single server row stays intact.
- Three sections in order: **Application** (projects folder with Change… and Open folder, settings file, local Docker state), **Servers** (label + open chip, `user@host:port`, stack folder, key file name, sudo chip, Open/Test/Edit/Remove), and **Server facts** (server picker, Refresh, Open this server, then hostname, system, kernel, hardware, CPU with load, memory used of total, time zone with clock-sync chip, uptime with boot time).
- Every entry point now lands on the screen: the sidebar Settings button, the menu item, the `settings-servers` action, and the paths that used to reopen the modal after a save, a sudo forget or a removal. Opening a project, a server, or Close returns to the app view.
- Verified in the running app over DevTools (port 9231) against `srv_odoo_local`: the three sections render, the servers table shows `unfadmin@192.168.101.133:22`, `/home/unfadmin/dooext` and the saved sudo password; Server facts read `monitoring`, Ubuntu 22.04.5 LTS, kernel 5.15.0-203-generic, 1 core, 1.0 GB used of 1.9 GB, `Etc/UTC` clock synced, uptime 1d 1h booted 2026-11-13 09:43:11; Refresh goes through the pending state and returns the same facts; Open this server lands on the Overview tab; Edit reopens the add/edit dialog prefilled with the host; no renderer exceptions. The docker daemon on this PC is paused, so that row correctly reads “not reachable” with the reason beside it.
- Every dialog is now a panel in the page: `modal()` renders into `#panel-root`, a sibling of `#main` in the same grid cell, and hides `#main` while it is open — no backdrop, no fixed positioning, no dimming. `closeModal()` restores the pane, so closing a container's details returns to the Docker table and closing a form returns to its tab. The CSS `.modal*` block became `.panel*`/`.panel-root`, and the callers' `.modal footer [data-close]` selectors became `.panel footer [data-close]`.
- The header's own button uses `data-panel-close` and is wired by `modal()`; a `data-close` there would have swallowed every caller's `dialog.querySelector('[data-close]')` (the first match), which is exactly the bug the first run showed — the create-user Cancel did nothing.
- Verified live over DevTools: the container detail opens as a 897 px panel at x=320 with the title `testodoo6`, live logs, state, image, command, restarts, network, ports and mounts (29 514 characters of body), no `.modal`/backdrop left in the document, `#main` hidden; Escape closes it and the Docker table (4 containers) is intact with the Docker tab still active; the Users tab's Create-user panel is 720 px wide with name/gecos/shell/home/password/expiry fields, and its Cancel closes it with the 95-row account table intact; no renderer exceptions.
- `npm test` 61/61 and `npm run smoke` exit 0 with no renderer messages (smoke caught the one leftover `settingsModal` listener reference, which is fixed).

### Section 7 · System
- hostname/FQDN, Ubuntu/kernel/arch, CPU, memory, timezone, NTP, uptime, boot, load, 598 zones; Reboot/Shut down behind confirmation. Verified against the real server.

### Section 8 · Accounts — complete and confirmed in the live app
- `src/main/accounts.js`, `src/main/lib/accounts-parse.js`, `src/main/ipc.js` handlers, `src/preload/preload.js` API methods, renderer Users tab in `src/renderer/app.js`.
- Guards: `guardSelf` (self and root), `guardSystemAccount` (uid < 1000), `guardSystemGroup` (gid < 1000 or ≥ 60000, plus sudo/admin/root/nogroup), the last-sudo-member refusal, and no sudo Revoke for self or root.
- Live confirmation on `srv_odoo_local` through a DevTools-protocol probe of the real app: Users tab renders 34 accounts, 59 groups and the sudo section (root and unfadmin, “sudoers valid”), the account filter narrows to unfadmin with its real last-login date, the Create-user / Create-group modals open, and “Validate sudoers” answered **“sudoers is valid.”** through the app’s own `server:validateSudoers` → `accounts.validateSudoers` → `sudo -S visudo -c` path. Nothing destructive was pressed.
- Bugs found by that live run and fixed:
  - `accounts.js` called `parse.sections`, which `accounts-parse.js` never exported, so the whole Users tab failed with “parse.sections is not a function”. It now uses `systemParse.sections`.
  - `parsePasswdStatus` contained a stray `sections` identifier that threw on every call; removed, and a unit test now covers it.
  - “Grant sudo” had an action case but no button; the button is in the sudo section now.
  - Delete/Lock were offered for system accounts and Delete/Rename for system groups, all refused by the backend; they are now replaced by a “system account” / “system group” chip.
  - The actions column stacked into very tall rows and overflowed the table; `td.row-actions` no longer wraps, and the Home column moved into the account cell with the last-login date.
  - Grant-sudo candidates no longer include `nobody` or nologin service accounts.

### Section 9 · Storage
- `src/main/storage.js` + `src/main/lib/storage-parse.js`; `server:storage` and `server:storageUsage` IPC; `api.serverStorage` and `api.serverStorageUsage` in the preload; `storage` in `SERVER_TABS` with `serverStorageBody` and a `storage-scan` action.
- Filesystems with size/used/free/percent and a meter, inode pressure per mount, block devices (loop devices hidden), warnings at 85%, totals, and a one-level `du` measurement of any absolute folder that refuses `..` and non-absolute paths.
- 6 new unit tests for the parsers and the path guard; `npm test` is 47/47.
- Checked against the real server: two real filesystems with 18% and 15% use, 4 temporary mounts, 6 inode sets, 6 devices, `du /srv` answering, traversal refused.

### Section 9 · Storage — confirmed in the live app
- Filesystem table (2 filesystems, 61 GB total, 10 GB used, 48 GB free, 40 mounts / 4 temporary), inode table, device table, and meter bars all render.
- “Measure folder” answered “/var holds 1.2 GB across 11 entries this user can read” with `/var/lib 954 MB`, `/var/cache 268 MB`, `/var/log 36 MB` below it.

### Section 14 · Logs — new tab, verified live
- `src/main/system.js` `journal()` with `parseJournalBoots` in `system-parse.js`, `server:logs` IPC, `api.serverLogs`, and a `logs` tab in `SERVER_TABS` with priority / boot / unit / line-count selects, Apply, a client-side line filter and a pending indicator.
- Escalates to `sudo -S` when the plain journal refuses, and turns `-- No entries --` into empty text instead of a puzzling message.
- Verified against the real server and in the live app: 300 lines by default, `err` narrowed to 212 error lines, unit `docker` to 32 lines, the 100-line cap applies, and the previous boot returns its own 100 lines starting `2026-11-13T09:36:25`. Bad unit and bad priority values are refused with sentences.
- Fixed while testing: changing a filter while a tab read was still running was silently dropped (`serverBusy` short-circuit). Tabs now record a dirty flag and re-read once, and the Logs caption shows “Reading” instead of a new filter sitting over old text.

### Section 16 · Two-panel SSH file manager — verified live
- `src/main/server-files.js`: absolute-path `list`, `mkdir`, `rename`, `remove`, `copy` and `move` over ssh, with every path re-validated (no `..`, no control characters, absolute only) and system folders (`/`, `/etc`, `/home`, `/usr`, `/var` …) refused for delete and rename. A folder cannot be copied into itself.
- `server:files`, `server:filesMkdir`, `server:filesRename`, `server:filesDelete`, `server:filesCopy`, `server:filesMove` IPC; matching `api.serverFiles*` preload methods.
- Renderer `files` tab: two independent panes, each with an editable path box (Enter opens it), Up, New folder, refresh, a Name/Size table with checkboxes and a modified note, and Copy/Move/Rename/Delete in the footer. Copy/Move always target the other pane.
- Real-server round trip: mkdir, list, copy and move between folders, rename, single and multi-file delete, and the refusals (`/`, `/etc`, self-copy, relative path, missing folder) all behave.
- Live in the app: panes at `/tmp` (12 rows) and `/var/tmp` (6 rows) with no horizontal overflow, create → appears, select enables Copy → appears in the other pane, delete confirmation names the entry, rename works, deletes clean up. Screenshot checked.

### Section 17 · SSH terminal — verified live
- `src/main/terminal.js`: real PTY over ssh2 (`client.shell({term:'xterm-256color', cols, rows})`), `clampSize` (20–500 cols, 5–300 rows), `open/write/resize/close/closeAll`, sessions keyed `term_xxxxxxxx`, `explain()` turns auth/ECONNREFUSED/ENOTFOUND/ETIMEDOUT into sentences.
- IPC `server:terminalOpen|terminalInput|terminalResize|terminalClose` streaming back `server:terminalData` / `server:terminalClose`; preload `api.serverTerminal*` plus `onTerminalData` / `onTerminalClose`; `terminal.closeAll()` on quit.
- Renderer `terminal` tab: xterm + FitAddon loaded as ES modules straight from node_modules, `#terminal-host`, live `onData` → input and `onResize`/window resize → `setWindow`, session closed when leaving the tab or switching server, "Restart shell" button. Tab strip now wraps so 13 tabs never overflow.
- Real server: prompt `unfadmin@monitoring:~$`, `tty` → `/dev/pts/0`, `stty size` → `40 120`, resize → `30 100`, `exit` closes the session, unknown session id refused.
- Live in the app: typed via real key events (`echo DOOEXT-PROBE-OK; tty; stty size; whoami` → marker, `/dev/pts/0`, `32 122`, `unfadmin`), refit at 1000px width without spilling, leaving and returning opens a fresh shell (`SECOND-SESSION-OK`). Screenshots checked.

### Section 10 · Backups — verified live
- Defined as: back up the stack's PostgreSQL databases and its folders (filestore, config, addons) to `~/dooext/backups` on the server, then list, download, restore and delete them.
- `src/main/backups.js` + `src/main/lib/backup-parse.js`. A dump is made by the database container's own `pg_dump` and piped to gzip on the server, so the bytes never travel through this PC unless the user downloads one; folder archives use `tar czf -C <folder> .` so an extract lands exactly where it is pointed. Container discovery is the Engine API's (list + inspect), and the database user comes from the container's own `POSTGRES_USER`, so no credentials are typed in.
- Backups are named `database__<container>__<db>__<stamp>.dump.gz` / `folder__<label>__<stamp>.tar.gz`; the name is the manifest a restore reads, and any name that is not this shape (a slash, a space, a leading dot, another extension) is refused before it reaches a shell.
- Restores are deliberately non-destructive: a dump goes into a NEW database (refused if the name exists or equals the original), an archive into a folder that does not exist yet or is empty, system folders (`/`, `/etc`, `/usr`, `/var`, `/home`, `/boot`, `/root`, …) refused.
- IPC `server:backupSources|backupList|backupCreate|backupRestore|backupDelete|backupDownload`; the download is the only one that touches this machine, through a save dialog + scp. `ssh.download()` added. Sources are cached for 30s because the tab re-reads them after every action.
- Renderer `backups` tab: databases table (name, container, size, Back up), a folder input plus the folders the containers actually mount, and the backups table with Restore / Download / Delete; long dumps show a spinner in the button instead of looking dead.
- Verified against the real server and in the live app: 6 databases discovered (`admin@testodoo6_db`, `admin@testodoo5_db`), a 21 MB database dumped to 639 kB, downloaded byte-for-byte (654,789 bytes on both sides), restored into `testodoo6_ui_restore` with 114 tables, a folder archive extracted to `odoo.conf`, and both deleted afterwards. Refusals checked: `/etc`, a bad database name, restoring onto the original name, a foreign file name, a missing folder. Server left clean (no backups, no test database).
- Bug found live: `psql -U admin` with no `-d` looks for a database named after the user, which is why the database list first came back empty — the query now names `-d postgres`.

### Section 18c · Actions in the container detail dialog — verified live
- The dialog's footer is now the container's controls: **Start** when it is not running, **Restart** + **Stop** when it is, plus **Remove** (confirmed, then the dialog closes and the tab reloads). Buttons come from the same inspect that fills the dialog, so they always match the state shown.
- After start/stop/restart the dialog is rebuilt from a fresh inspect and a fresh log stream, then the table behind it reloads — in that order, because two requests beat six and the button feels immediate.
- Verified on a throwaway container (`docker create --name dooext-detail-check odoo:17.0 sleep 600`, removed afterwards, server left clean): created → Start → running with Restart/Stop and a following log stream → Stop → exited with Start again → Remove → dialog closed and row gone, no renderer exceptions.
- Noted while testing: `docker stop` honours its 10s SIGTERM grace period, so a slow-to-exit container keeps the button busy that long; the dialog simply refreshes when the daemon answers.

### Section 18b · Container detail: inspect + live logs — verified live
- `docker-api.inspect()` (`GET /containers/{id}/json`) reduced to state/uptime/pid, id, image + image id, command, restarts + policy, health, network mode and IPs, published ports, mounts with read-only flags, env count, compose project. Never-touched timestamps (Docker's zero time) show as “—” instead of 0001-01-01.
- `docker-api.openLogs()` streams `GET /containers/{id}/logs?follow=1&stdout=1&stderr=1&tail=200`: chunked HTTP decoding, then the 8-byte stdout/stderr frame header (or raw bytes when the container has a TTY), pushed to the renderer as `server:containerLogsData` / `server:containerLogsEnd`; `closeLogs` and app quit tear the channel down.
- Renderer: a **Details** button on every container row opens a wide dialog with a following log pane (last 200 lines, capped at 300k chars, auto-scrolls only while pinned to the bottom) above the inspect facts. Closing the dialog stops the stream; reopening starts a fresh one.
- Modal is now a column with a scrolling body, so its Close button stays visible behind tall content.
- Live: `testodoo6` — 200 log lines ending in real werkzeug requests, network `testodoo6_default · 172.19.0.3`, ports `127.0.0.1:9000 → 8069/tcp`, three mounts, 7 env vars, compose project `testodoo6`; a missing container answers “That object is no longer on the server.”; no renderer exceptions.

### Section 18 · Docker tab on the Engine API — verified live
- `src/main/docker-api.js`: ssh2 forwards `/var/run/docker.sock` over the SSH connection (`openssh_forwardOutStreamLocal`) and HTTP/1.1 requests go over that channel — no `docker` CLI, no shell quoting, JSON answers. One pooled ssh connection per server, closed after 45s idle and on quit.
- Containers (`/containers/json?all=1`), images (`/images/json`), volumes (`/volumes` + `/volumes?filters=dangling`), networks (`/networks`), disk usage (`/system/df`) and the daemon version (`/version`) feed the same renderer shapes as before, so the tab's markup needed only the engine chip.
- Actions: start/stop/restart/remove containers, remove image/volume/network, and the six clean-up targets now POST/DELETE to the API; 304 counts as success, and daemon messages are turned into sentences (“no longer on the server”, “still in use”).
- Removed the CLI paths they replaced: `system.containers/containerAction/store/removeFromStore/prune` and the five `docker … --format` parsers in `system-parse.js`. `installDocker` stays on apt, which no API can replace.
- Live: 4 containers with ports, 2 images (676MB postgres, 2.75GB odoo), 4 in-use volumes, 5 networks, 3.426GB/167.8MB disk chips, daemon 29.9.3 on api 1.56; a build-cache prune through the UI answered “Reclaimed 0B.”; a bad image ref came back as “That object is no longer on the server.”; an unreachable host as a connection sentence.

### Section 15 · Processes
- Top 400 by CPU with PID/name/user/CPU%/RSS/elapsed/state + totals + load; live filter; sort by CPU/RAM; Stop (KILL behind confirm); verified 136/136 processes and the guard for pid 1.
### Section 20 · Third-level strips on Network, Backups and Storage
- `subTabs(group, title, items)` in `src/renderer/app.js` draws one horizontal strip per tab from `state.subnav` (`docker`, `network`, `backups`, `storage`); a single `subnav` action re-renders the pane. Nothing is refetched, so switching sections leaves the "Read Ns ago" caption ageing (8s → 10s across six switches was observed).
- Docker left its private `state.dockerView` behind and now uses the same helper with its six sections and counts unchanged.
- Network: **Firewall** (ufw state, enable/disable, allow/deny/remove, rules table) · **Interfaces** · **Ports** · **Addresses** (addresses with “Use in dooext”, plus the address this app dials) · **netplan** (editor, Check, Apply with revert). The summary line above the strip keeps ufw state, the host and the gateway, and shows a warning from any section while a network change is armed to revert by itself.
- Backups: **Databases** · **Schedule** · **Folders** · **Backups**, with the folder, total size and schedule state above the strip.
- Storage: **Filesystems** (the running-out-of-room warnings stay with the table) · **Inodes** · **Devices** · **Space used**; totals stay above the strip.
- Live sweep of all 19 views on `srv_odoo_local`: each showed only its own table or form, the active tab always matched, every `.table-wrap` reported `scrollWidth - clientWidth = 0`, and no renderer error appeared.
- `npm test` 68/68, `npm run smoke` exit 0 with no renderer messages.

### Section 21 · Share, re-checked against the live server
- The published link really works: `testodoo6` answers on `http://192.168.101.133:9000` (303 → `/web`, login page 200, title Odoo), and `docker ps` shows `0.0.0.0:9000->8069` with the compose file holding `'9000:8069'`.
- Three things made an “Open” click fail, and are now fixed:
  - **This PC's address.** `net:localAddresses` returned the OS order, so the app handed out `172.30.192.1` (a `vEthernet (WSL)` switch). It now ranks real adapters first, demotes virtual/Hyper-V/WSL/VirtualBox names and host-only ranges, and returns `primary`; the renderer prefers an address on the same /16 as a configured server. Live: `192.168.100.19` (Wi-Fi) instead of `172.30.192.1`, and virtual switches are no longer offered as “other addresses”.
  - **Loopback publishes.** A container published on `127.0.0.1` got an Open button for `http://server:port`, which answers nothing (measured: 9004 refused). Those rows now read `127.0.0.1:9004 · inside the server` with a “server only” chip and a **Share…** button instead of a dead link; the share panel shows the loopback path and offers only “Publish on the network” (no Copy/Open) until it is shared.
  - **Duplicate rows.** Docker reports one publish as both `0.0.0.0` and `::`, so the Share table listed the same container twice; one row per container and port pair now, IPv4 first.
- The local application's Share dialog also says so when Docker on this PC is not running, instead of promising a link that answers nothing.
- Live check: Share tab shows `testodoo6 → http://192.168.101.133:9000 · on the network · Open`, `testodoo5 → 127.0.0.1:9004 · server only · Share…`; the loopback panel has no Open button; the local dialog link is `http://192.168.100.19:9000` with the Docker warning. `npm test` 68/68, `npm run smoke` exit 0.

### Section 22 · Share click path, end to end
- **The real break was navigation, not the link.** `renderMain()` paints the server view whenever `state.server` is set, and nothing cleared it when an application was picked, so after the first server visit every application click (including the header's Share button) was swallowed: the pane stayed on the server. `select()` now clears `state.server`, stops the server ticker and repaints. Same application? It still repaints instead of returning silently.
- **Open/Copy wiring was sound but silent.** `share-open` called `api.openExternal()` and dropped the promise, so a refusal looked like a dead button. Opens now go through `src/main/open-external.js`: it only launches http(s), returns a reason instead of throwing, and every click site (`Share` row, share panel, local dialog, `projects:openSite`) shows that reason in a toast.
- **Test seam and coverage.** `DOOEXT_OPEN_LOG` records the URL the main process would hand to the OS instead of launching a browser, so the real renderer → preload → IPC path can be asserted. `npm run test:share` (`test/share-open.js`) drives the running app: it reads the URL the row displays, clicks Open twice (row and panel) and Copy, and asserts the launch log received exactly `http://192.168.101.133:9000` and the clipboard holds it; then it opens the Application view's Share dialog and checks its Open/Copy the same way, and that a non-http link comes back as a refusal.
- **Before/after**: with the navigation fix removed the harness fails ("the application view never came back"); with the loopback row rendering restored it fails ("a loopback publish offers no Open button", row showed `http://192.168.101.133:9004`). Both pass after the fixes.
- **Live publish**: `Share…` on `testodoo5` published it (`0.0.0.0:9004->8069`, link `http://192.168.101.133:9004`, `/web/login` → 200 `<title>Odoo</title>`), then Stop sharing put it back (`127.0.0.1:9004->8069`, curl refused). `testodoo6` stayed shared throughout (`/` → 303).
- `npm test` 68/68, `npm run smoke` exit 0, `npm run test:share` all checks passed.

### Section 23 · Tester sweep of every tab
- Swept on `srv_odoo_local` with the app driven over CDP: all 14 server tabs (overview, system, services, processes, users, docker, network, storage, packages, backups, logs, files, terminal, console) and all 19 sub-views inside Docker/Network/Backups/Storage.
- Result: every pane rendered real content, no `.notice.bad`, no stuck "Asking…" state, every `.table-wrap` reported `scrollWidth - clientWidth = 0`, and zero renderer exceptions, console errors or unhandled rejections across the sweep.
- Functional spot checks: services filter 145 → 2 rows, users filter 34 → 1, changing the log priority refetched the journal (236 lines), the Network **Addresses → Test** button answered “Signed in as unfadmin at 192.168.101.133:22.”, and the Storage sub-view was still on Devices after leaving the tab and coming back.
- Application view: the four tabs render (files and logs show their empty states because the local stack is stopped), Settings opens as a full view with Application/Servers/Server facts and closes back to the app, and the New application form opens.
- Empty panes are deliberate: the Backups list has no files yet and the Console shows “(no output yet)” until a command runs.
- Mechanical check: 117 renderer `api.*` calls all have a preload method, 111 preload channels all have an `ipcMain` handler, and no handler is unreachable.

### Section 24 · Configuring a network card from the app
- Network → **Interfaces** now does what Ubuntu’s Settings does, per card: IPv4 and IPv6 as automatic, manual or off, gateway, DNS servers, search domains, MTU, a new interface name, and up/down.
- Manual addresses, gateways, DNS and search domains are validated before anything is written (IPv4/IPv6 shape, prefixes 1–32 and 1–128, gateway family, MTU 68–9000, ifname rules); a bad address answers “"999.1.1.1" is not an IPv4 address.” and the server is untouched.
- Switching a card from *Automatic (DHCP)* to *Manual* fills in what the card is using right now — address, prefix, the default gateway when it is this card's, and the DNS servers from `resolvectl dns` — so a static address starts from the lease instead of a blank box. Only empty fields are seeded, so a value typed by hand survives switching the method back and forth.
- Each apply writes `/etc/netplan/90-dooext-<iface>.yaml` — one file per card, so an edit never rewrites the file cloud-init owns — and goes through the existing apply, which arms the three-minute revert.
- A rename writes `match: macaddress` plus `set-name`, the only form that survives a reboot; the modal warns that anything naming the old interface does not follow the card.
- New: a revert of a file the app itself created deletes it instead of writing an empty one, and the pending revert records which file it belongs to (`/var/lib/dooext/netplan/pending`), so “Revert now” restores the right file even after a restart.
- Verified live on `srv_odoo_local`: apply added `1.1.1.1` to `ens18` (`resolvectl dns` showed it, timer active), the banner named `90-dooext-ens18.yaml`, Revert now deleted the file and left DNS as DHCP gave it; Keep cancelled the timer with the file in place, and a revert afterwards still cleaned it up. Bringing `ens18` down is refused because it carries the default route, and the interface stayed up.
- Not exercised live: a real rename and a static-IP apply (both would move the only card the session runs over); the files they generate are covered by unit tests instead.

### Section 25 · Control sizes and the tables that carry buttons
- Every control was sized like a form field: buttons 37 px tall, inputs 37, selects 35. A button is a label with a border, so it is now 29 px (`5px 10px`), inputs 29 (`5px 9px`), selects 29, chips 19; form-field controls are 29 too, and row/value/bar gaps dropped from 16/10/12 to 10/8/8.
- Selects outside a form field (the time zone, the log filters, the backup schedule, the netplan file) had kept the browser's own chrome; they get the same look with a drawn caret, so the caret is identical on every platform.
- Two tables were wider than their pane because a button cell was crushed to 20 px: the account table (five buttons per row) and the Settings server list (four). Both now have fixed column widths and let their buttons wrap inside their own column — 0 px overflow at 1350, 1100 and 900 px window widths.
- The Docker tab's header is now an Engine row and a folded `docker system df` table (Object · Count · Size · Reclaimable, with a bold Total) whose summary line carries the total and what is reclaimable — 35 px closed, 267 px open, and it stays open across a sub-view switch. Zero reclaimable reads "nothing" instead of "0B reusable", sizes get the space Docker leaves out (`3.426 GB`), and the chip labels are spelled out (`API 1.56`, `daemon 29.9.3`, `compose 5.7.1`).
- Swept again afterwards: all 14 server tabs, every Docker/Network/Storage/Backups sub-view, the application tabs and Settings report no clipped control, no table overflow and no error notice. The only red notice left is Docker Desktop being paused on this PC.

---

## Plan audit — every section against the code and the live server

Checked 2026-11-14. Three surfaces had to agree for each module to work: the renderer's `api.*` call, the preload bridge method, and an `ipcMain` handler in `src/main/ipc.js`.

Mechanical result: 107 renderer `api.*` calls, 109 preload methods, 103 preload channels, 103 `ipcMain` handlers — **no renderer call without a preload method, no preload channel without a handler**. Two preload methods are exposed but never called by the renderer (`listServers`, `openExternal`); they are dead surface, not a broken path.

| Plan | Module | Bridge | Live result |
| --- | --- | --- | --- |
| 7 System | `system.js` facts/setHostname/setTimezone/power | `server:SystemFacts`, `server:setHostname`, `server:setTimezone`, `server:power` | 9 658 chars of facts; hostname, timezone and power actions present; power goes through a confirmation panel |
| 8 Accounts | `accounts.js` + `accounts-parse.js` | `server:accounts` + 15 user/group/sudo channels | 34 accounts, 59 groups, sudo section, 95 table rows, all 12 actions |
| 9 Storage | `storage.js` + `storage-parse.js` | `server:storage`, `server:storageUsage` | 3 tables, 14 rows, `storage-scan` |
| 10 Backups | `backups.js` + `backup-parse.js` | 6 `server:backup*` channels | 6 discovered databases, `backup-create` |
| 11–12 Network and firewall | `system.js` `network`/`firewallRule`/`firewallToggle` + `netplan.js` | `server:network`, `server:firewallRule`, `server:firewallToggle`, 4 `server:netplan*` | 2 tables, 7 rows, ufw state, toggle, addresses, netplan editor |
| 13 APT | `system.js` packages/installPackage/updateAll | `server:packages`, `server:installPackage`, `server:updateAll` | 7 upgradable packages |
| 14 Logs | `system.js` journal + `parseJournalBoots` | `server:logs` | 34 540 chars of journal |
| 15 Processes | `system.js` processes/signalProcess | `server:processes`, `server:signalProcess` | 135 rows, sort and filter, `process-signal` |
| 16 Files | `server-files.js` | 6 `server:files*` channels | 2 panes, 33 rows, 10 actions |
| 17 Terminal | `terminal.js` (ssh2 PTY) | 4 `server:terminal*` + 2 push channels | terminal mount and `terminal-reset` |
| 18 Docker (+18b, 18c) | `docker-api.js` over the ssh socket | containers/inspect/logs/action/remove/prune/store | 4 tables, 23 rows, detail and action buttons |
| 19 Settings | renderer only + `servers.js` | `servers:*` channels | Application, Servers and Server facts sections |

Live sweep: all 14 server sections were opened in turn on `srv_odoo_local`; every one produced content, **none raised an error notice**, and no renderer exceptions were recorded. The Console and Terminal sections were checked for their controls only, not by running a command or typing a session this pass.

Not covered by this audit: the project (local) view's tabs, which depend on the paused Docker Desktop on this PC, and the ~20 in-page panels beyond the two exercised earlier.
