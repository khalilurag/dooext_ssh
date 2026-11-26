    /* -------------------------------- backup */

    function backupDir() { return (state.home || "/root") + "/dooext/backups"; }

    function listBackups() {
        var dir = backupDir();
        return new Promise(function (resolve) {
            try {
                var files = globalThis?.cockpit?.fs ? globalThis.cockpit.fs.readdirSync(backupDir()) : [];
                if (Array.isArray(files)) {
                    var tarFiles = files.filter(function (f) { return f.endsWith(".tar.gz"); });
                    tarFiles.sort(function (a, b) { return b.localeCompare(a); });
                    resolve(tarFiles);
                } else {
                    shell("ls -1t " + shq(backupDir()) + "/*.tar.gz 2>/dev/null | head -50").then(function (out) {
                        var lines = String(out || "").split("\n").filter(function (l) { return l.trim(); });
                        resolve(lines.length ? lines : []);
                    }).catch(resolve);
                }
            } catch (e) { resolve([]); }
        });
    }

    function openBackup(app, btn) {
        panel.hidden = false; panelTitle.textContent = app.name + " \u00b7 Backup"; panelBody.textContent = "";
        var createSection = h("div", null, "backup-section");
        var createBtn = h("button", "Create new backup", "btn primary");
        createBtn.setAttribute("data-act", "createBackup"); createBtn.setAttribute("data-id", app.name);
        createSection.appendChild(h("h3", "Create New Backup")); createSection.appendChild(createBtn);
        var listSection = h("div", null, "backup-section");
        listSection.appendChild(h("h3", "Existing Backups"));
        var listBtn = h("button", "Refresh", "btn secondary"); listBtn.setAttribute("data-act", "refreshBackups"); listSection.appendChild(listBtn);
        var backupList = h("ul", null, "backup-list"); listSection.appendChild(backupList);
        panelBody.appendChild(createSection); panelBody.appendChild(listSection);
        listBackups().then(function (backs) {
            backupList.textContent = ""; if (!backs.length) backupList.appendChild(h("p", "No backups found.", "sub"));
            else backs.forEach(function (b) {
                var li = h("li", null, "backup-item"); li.textContent = b;
                var dlBtn = h("button", "Download", "btn secondary"); dlBtn.setAttribute("data-act", "downloadBackup"); dlBtn.setAttribute("data-id", b); li.appendChild(dlBtn);
                var rBtn = h("button", "Restore", "btn danger"); rBtn.setAttribute("data-act", "restoreBackup"); rBtn.setAttribute("data-id", b); li.appendChild(rBtn);
                backupList.appendChild(li);
            });
        }).catch(function (e) { msg("Error listing backups: " + (e && e.message ? e.message : e), "err"); backupList.textContent = ""; backupList.appendChild(h("p", "Error loading backups.", "err")); });
        var panelClick = function (ev) { var b = ev.target.closest ? ev.target.closest("button[data-act]") : null; if (b) { var act = b.getAttribute("data-act"); var bid = b.getAttribute("data-id"); panelClickHandler(act, bid, btn); } };
        panelBody.addEventListener("click", panelClick);
    }

    function panelClickHandler(act, id, origBtn) {
        if (act === "createBackup") doBackup(id, origBtn);
        else if (act === "downloadBackup") downloadBackup(id);
        else if (act === "restoreBackup") restoreBackup(id);
        else if (act === "refreshBackups") openBackup(findApp(id), origBtn);
    }

    function doBackup(appName, btn) {
        var app = findApp(appName); if (!app) { msg("Stack not found.", "err"); return; }
        btn.disabled = true; btn.textContent = "Backing up...";
        var bkDir = backupDir(), timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, "-");
        var archiveName = "odoo-" + appName + "-" + timestamp + ".tar.gz", archivePath = bkDir + "/" + archiveName;
        var dbDumpPath = bkDir + "/odoo-" + appName + "-" + timestamp + ".sql";
        shell("pg_dump -U odoo -d odoo -Fc -f " + dbDumpPath + " 2>/dev/null || pg_dump -U admin -d postgres -h localhost odoo -Fc -f " + dbDumpPath + " 2>/dev/null")
            .then(function (dumpResult) {
                if (typeof dumpResult === "string" && dumpResult.includes("ERROR") || dumpResult === "") {
                    msg("pg_dump failed: " + String(dumpResult || "unknown error"), "err"); btn.disabled = false; btn.textContent = "Backup"; return;
                }
                shell("tar -czf " + shq(archivePath) + " -C / " + app.web.Names + ":/etc/odoo 2>/dev/null || tar -czf " + shq(archivePath) + " 2>/dev/null")
                    .then(function () {
                        msg("Backup created: " + archiveName, "success"); btn.disabled = false; btn.textContent = "Backup";
                    }).catch(function (e) { msg("tar error: " + String(e && e.message ? e.message : e), "err"); btn.disabled = false; btn.textContent = "Backup"; });
            }).catch(function (e) { msg("pg_dump error: " + String(e && e.message ? e.message : e), "err"); btn.disabled = false; btn.textContent = "Backup"; });
    }

    function downloadBackup(backupName) {
        var bkDir = backupDir(), filePath = bkDir + "/" + backupName;
        var a = document.createElement("a"); a.href = "file://" + filePath; a.download = backupName; a.style.display = "none";
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
    }

    function restoreBackup(backupName) {
        if (!confirm("Are you sure you want to restore from backup " + backupName + "? This will overwrite the database and filestore.")) return;
        shell("pg_restore -U odoo -d odoo " + shq(backupName) + " 2>/dev/null || pg_restore -U admin -d postgres " + shq(backupName) + " 2>/dev/null")
            .then(function () { shell("tar -xzf " + shq(backupName) + " -C / 2>/dev/null").then(function () { msg("Restore completed: " + backupName, "success"); }).catch(function (e) { msg("tar error: " + String(e && e.message ? e.message : e), "err"); }); })
            .catch(function (e) { msg("pg_restore error: " + String(e && e.message ? e.message : e), "err"); });
    }

    /* -------------------------------- details / logs / addons */

    function readDatabases(app) {
        if (!app.db) return Promise.resolve({ error: "This Odoo container has no PostgreSQL container beside it." });
        return inspect(app.db.Names).then(function (info) {
            var user = envMap(info.Config).POSTGRES_USER || "odoo";
            var sql = "select datname || ' | ' || pg_size_pretty(pg_database_size(datname)) from pg_database where not datistemplate order by datname";
            return docker(["exec", app.db.Names, "psql", "-U", user, "-d", "postgres", "-tAc", sql], { err: "out" })
                .then(function (out) {
                    var rows = (out || "").split("\n").map(function (l) { return l.trim(); })
                        .filter(function (l) { return l !== ""; })
                        .map(function (l) { var p = l.split(" | "); return { name: p[0], size: p[1] || "" }; })
                        .filter(function (r) { return r.name !== "postgres"; });
                    return { rows: rows, user: user };
                }).catch(function (e) { return { error: String(e && e.message ? e.message : e).trim() }; });
        });
    }

    function readConfig(app) {
        return docker(["exec", app.web.Names, "cat", "/etc/odoo/odoo.conf"], { err: "out" })
            .then(function (out) {
                if (!out || !out.trim()) return { error: "/etc/odoo/odoo.conf is empty or missing." };
                return { text: out };
            })
                .catch(function (e) { return { error: String(e && e.message ? e.message : e).trim() }; });

    function paintDetails(app, info, info2, dbs, conf) {
        panelBody.textContent = "";
        var lines = h("div", null, "lines");
        if (info && info.State) {
            lines.appendChild(line("State", (info.State.Status || "") + " - restarts " + (info.RestartCount || 0)));
            lines.appendChild(line("Image", info.Config && info.Config.Image ? info.Config.Image : "-"));
            lines.appendChild(line("Started", info.State.StartedAt || "-"));
            var nets = Object.keys((info.NetworkSettings && info.NetworkSettings.Networks) || {});
            lines.appendChild(line("Networks", nets.join(", ") || "-"));
            var mounts = (info.Mounts || []).length;
            lines.appendChild(line("Mounts", mounts + " mount" + (mounts === 1 ? "" : "s")));
        } else { lines.appendChild(line("Inspect", "could not read this container")); }
        panelBody.appendChild(lines);

        if (info && (info.Mounts || []).length) {
            panelBody.appendChild(h("h3", "Mounts"));
            var t = h("table"), hr = h("tr"), thead = h("thead");
            ["Source", "Destination", "Mode"].forEach(function (x) { hr.appendChild(h("th", x)); });
            thead.appendChild(hr); t.appendChild(thead);
            var tb = h("tbody");
            info.Mounts.forEach(function (m) {
                var r = h("tr"); r.appendChild(h("td", m.Source || m.Name || "-")); r.appendChild(h("td", m.Destination || "-"));
                r.appendChild(h("td", (m.Type || "") + (m.RW ? " rw" : " ro"))); tb.appendChild(r);
            });
            t.appendChild(tb); panelBody.appendChild(t);
        }
        panelBody.appendChild(h("h3", "Databases"));
        if (dbs.error) { panelBody.appendChild(h("p", dbs.error, "sub")); }
        else if (!dbs.rows.length) { panelBody.appendChild(h("p", "No Odoo database yet - open the site and create one.", "sub")); }
        else {
            var dt = h("table"), dhr = h("tr"), dthead = h("thead");
            dhr.appendChild(h("th", "Database")); dhr.appendChild(h("th", "Size")); dthead.appendChild(dhr); dt.appendChild(dthead);
            var dtb = h("tbody");
            dbs.rows.forEach(function (r) { var row = h("tr"); row.appendChild(h("td", r.name)); row.appendChild(h("td", r.size)); dtb.appendChild(row); });
            dt.appendChild(dtb); panelBody.appendChild(dt);
            panelBody.appendChild(h("p", "Queried as PostgreSQL user " + dbs.user + ".", "sub"));
        }
        panelBody.appendChild(h("h3", "odoo.conf"));
        if (conf.error) { panelBody.appendChild(h("p", conf.error, "sub")); }
        else { panelBody.appendChild(h("p", "This file holds the master password (admin_passwd) of the instance.", "sub"));
            var pre = h("pre"); pre.textContent = conf.text; panelBody.appendChild(pre); }
    }

    function openDetails(app) {
        panel.hidden = false; panelTitle.textContent = app.name; panelBody.textContent = "Reading the stack...";
        Promise.all([inspect(app.web.Names).catch(function () { return null; }), readDatabases(app), readConfig(app)])
            .then(function (r) { paintDetails(app, r[0], r[1], r[2], r[3]); });
    }

    function openLogs(app) {
        panel.hidden = false; panelTitle.textContent = app.web.Names + " - last 200 log lines"; panelBody.textContent = "Reading...";
        var pre = h("pre"); docker(["logs", "--tail", "200", app.web.Names], { err: "out" }).then(function (out) {
            panelBody.textContent = ""; pre.textContent = out && out.trim() ? out : "(no output)"; panelBody.appendChild(pre);
        }).catch(function (e) { panelBody.textContent = String(e && e.message ? e.message : e); });
    }

    function addonsMount(info) {
        var found = null; ((info && info.Mounts) || []).forEach(function (m) { if ((m.Destination === "/mnt/extra-addons" || m.Destination === "/mnt/addons") && !found) found = m; });
        return found;
    }

    function openAddons(app) {
        panel.hidden = false; panelTitle.textContent = app.name + " - custom addons"; panelBody.textContent = "Reading the addons folder...";
        inspect(app.web.Names).then(function (info) {
            var mount = addonsMount(info);
            if (!mount) { panelBody.textContent = "This stack mounts no addons folder at /mnt/extra-addons. Recreate it with the New application button, or add a volume such as ./custom_addons:/mnt/extra-addons to its compose file."; return; }
            return docker(["exec", app.web.Names, "ls", "-1", "/mnt/extra-addons"], { err: "out" })
                .then(function (out) {
                    panelBody.textContent = ""; panelBody.appendChild(h("p", "Host folder: " + (mount.Source || mount.Name || "-"), "sub"));
                    var names = String(out || "").split("\n").map(function (l) { return l.trim(); }).filter(function (l) { return l && l.charAt(0) !== "."; });
                    if (!names.length) { panelBody.appendChild(h("p", "The folder is empty. Copy your addon modules into it, then restart the stack.", "sub")); return; }
                    var ul = h("ul", null, "addons-list"); names.forEach(function (n) { ul.appendChild(h("li", n)); });
                    panelBody.appendChild(ul);
                });
        }).catch(function (e) { panelBody.textContent = String(e && e.message ? e.message : e); });
    }

    function removeApp(app, btn) {
        if (!confirm("Remove Odoo stack " + app.name + "?")) return;
        btn.disabled = true; btn.textContent = "Removing...";
        var names = [app.web.Names]; if (app.db && app.db.Names) names.push(app.db.Names);
        var jobs = names.map(function (c) { return docker(["rm", "-f", c]).catch(function (e) {
            var t = String(e && e.message ? e.message : ""); if (/no such (container|object)/i.test(t)) return null; throw e;
        }); });
        Promise.all(jobs).then(function () { msg(""); return load(); }).catch(function (e) { btn.disabled = false; btn.textContent = "Remove"; msg(String(e && e.message ? e.message : e).trim(), "err"); });
    }

    /* -------------------------------- create new application */

    function appsDir() { return (state.home || "/root") + "/dooext/apps"; }

    function composeFile(name, httpPort, dbPort, odooImage, dbImage) {
        return "# Generated by dooext cockpit. Safe to edit; edit this file to change ports or images.\n"
            "name: " + name + "\n"
            "services:\n"
            "  web:\n"
            "    platform: linux/amd64\n"
            "    container_name: " + name + "\n"
            "    depends_on:\n"
            "      - db\n"
            "    environment:\n"
            "      - HOST=db\n"
            "      - USER=admin\n"
            "      - PASSWORD=admin\n"
            "    image: " + odooImage + "\n"
            "    ports:\n"
            "      - '" + httpPort + ":8069'\n"
            "    volumes:\n"
            "      - ./config:/etc/odoo\n"
            "      - ./custom_addons:/mnt/extra-addons\n"
            "      - " + name + "_odoo:/var/lib/odoo\n"
            "  db:\n"
            "    image: " + dbImage + "\n"
            "    ports:\n"
            "      - '" + dbPort + ":5432'\n"
            "    container_name: " + name + "_db\n"
            "    environment:\n"
            "      - POSTGRES_PASSWORD=admin\n"
            "      - POSTGRES_USER=admin\n"
            "      - POSTGRES_DB=postgres\n"
            "volumes:\n"
            "  " + name + "_odoo:";
    }

    function confFile(masterPassword) {
        return "[options]\nhttp_interface=0.0.0.0\nadmin_passwd=" + masterPassword + "\nhost=db\nuser=admin\npassword=admin\nport=5432\naddons_path=/mnt/extra-addons\nproxy_mode=True\ndata_dir=/var/lib/odoo";
    }

    function randomPassword(length) {
        var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        var bytes = new Uint8Array(length || 24);
        if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
        else for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
        var out = ""; for (var j = 0; j < bytes.length; j += 1) out += alphabet.charAt(bytes[j] % alphabet.length);
        return out;
    }

    function usedPorts() {
        return Promise.all([docker(["ps", "-a", "--format", "{{.Ports}}"], { err: "out" }).catch(function () { return ""; }),
            shell("ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true").catch(function () { return ""; })])
            .then(function (r) {
                var used = {};
                String(r[0] || "").replace(/(?:^|),([^\]]+\]|\d+[\d.]*):(\d+)->/g, function (m, p) { used[Number(p)] = true; return m; });
                String(r[1] || "").replace(/:(\d+)\s/g, function (m, p) { used[Number(p)] = true; return m; });
                return used;
            });
    }

    function nextFree(used, start) {
        var port = start; while (used[port]) { port += 1; } used[port] = true; return port;
    }

    function field(form, labelText, control, hint) {
        var wrap = h("label", null, "field"); wrap.appendChild(h("span", labelText)); wrap.appendChild(control);
        if (hint) wrap.appendChild(h("small", hint, "hint")); form.appendChild(wrap); return control;
    }

    function openCreate() {
        panel.hidden = false; panelTitle.textContent = "New Odoo application"; panelBody.textContent = "";
        var form = h("form");
        var nameInput = input("text", "e.g. production-2025", "");
        nameInput.setAttribute("required", "required");
        nameInput.style.fontSize = "1.2em";
        nameInput.style.padding = "0.5em 0.75em";
        nameInput.style.width = "100%";
        form.appendChild(nameInput);
        var httpPortInput = input("number", "Leave blank to use a free port", "");
        httpPortInput.style.width = "100%";
        httpPortInput.style.fontSize = "1.1em";
        httpPortInput.style.padding = "0.5em 0.75em";
        form.appendChild(httpPortInput);
        var httpHint = h("small", "The Odoo web interface will be available at http://" + (window.location.hostname || "localhost") + ":PORT/web/login", "hint");
        form.appendChild(httpHint);
        var dbPortInput = input("number", "Leave blank to use a free port", "");
        dbPortInput.style.width = "100%";
        dbPortInput.style.fontSize = "1.1em";
        dbPortInput.style.padding = "0.5em 0.75em";
        form.appendChild(dbPortInput);
        var dbHint = h("small", "PostgreSQL will be reachable at localhost:PORT (only from the server)", "hint");
        form.appendChild(dbHint);
        var submitBtn = h("button", "Create", "btn primary");
        submitBtn.type = "submit";
        form.appendChild(submitBtn);
        var cancelBtn = h("button", "Cancel", "btn");
        cancelBtn.type = "button";
        cancelBtn.setAttribute("data-act", "cancelCreate");
        form.appendChild(cancelBtn);
        panelBody.appendChild(form);
        var act = function (ev) {
            ev.preventDefault();
            var name = nameInput.value.trim();
            var httpPort = parseInt(httpPortInput.value, 10);
            var dbPort = parseInt(dbPortInput.value, 10);
            if (!name) { msg("Please enter an application name.", "err"); nameInput.focus(); return; }
            doCreate(name, httpPort || null, dbPort || null, submitBtn);
        };
        form.addEventListener("submit", act);
        panelBody.addEventListener("click", function (ev) {
            var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
            if (b && b.getAttribute("data-act") === "cancelCreate") {
                panel.hidden = true; panelBody.textContent = "";
            }
        });
    }

    function doCreate(name, httpPort, dbPort, btn) {
        btn.disabled = true; btn.textContent = "Creating...";
        msg("Creating " + name + "...", "");
        var appsDirPath = appsDir();
        var appDirPath = appsDirPath + "/" + name;
        var masterPassword = randomPassword(24);
        var odooImage = "odoo:17";
        var dbImage = "postgres:15";
        var finalHttpPort = httpPort || nextFree({}, 8069);
        var finalDbPort = dbPort || nextFree({}, 5432);

        Promise.all([
            shell("mkdir -p " + shq(appDirPath) + " && mkdir -p " + shq(appDirPath + "/config") + " && mkdir -p " + shq(appDirPath + "/custom_addons")),
            shell(composeFile(name, finalHttpPort, finalDbPort, odooImage, dbImage) + " > " + shq(appDirPath + "/docker-compose.yml")),
            shell(confFile(masterPassword) + " > " + shq(appDirPath + "/config/odoo.conf"))
        ]).then(function () {
            shell("cd " + shq(appDirPath) + " && docker compose up -d");
        }).then(function () {
            msg("Created " + name + " - publishing web on port " + finalHttpPort + " and PostgreSQL on port " + finalDbPort + ".", "success");
            panel.hidden = true;
            return load();
        }).catch(function (e) {
            msg("Could not create " + name + ": " + String(e && e.message ? e.message : e).trim(), "err");
            btn.disabled = false; btn.textContent = "Create";
        });
    }

    /* -------------------------------- action dispatch / load / init */

    function doAction(btn, act, id) {
        if (!id) return;
        switch (act) {
            case "restart": return doRestart(btn, id);
            case "stop": return doStop(btn, id);
            case "start": return doStart(btn, id);
            case "logs": return openLogs(findApp(id));
            case "details": return openDetails(findApp(id));
            case "addons": return openAddons(findApp(id));
            case "backup": return openBackup(findApp(id), btn);
            case "remove": return removeApp(findApp(id), btn);
            default: msg("Unknown action: " + act, "err");
        }
    }

    function doRestart(btn, name) {
        btn.disabled = true; btn.textContent = "Restarting...";
        docker(["restart", name]).then(function () { msg(""); return load(); }).catch(function (e) {
            btn.disabled = false; btn.textContent = "Restart"; msg(String(e && e.message ? e.message : e), "err");
        });
    }

    function doStop(btn, name) {
        btn.disabled = true; btn.textContent = "Stopping...";
        docker(["stop", name]).then(function () { msg(""); return load(); }).catch(function (e) {
            btn.disabled = false; btn.textContent = "Stop"; msg(String(e && e.message ? e.message : e), "err");
        });
    }

    function doStart(btn, name) {
        btn.disabled = true; btn.textContent = "Starting...";
        docker(["start", name]).then(function () { msg(""); return load(); }).catch(function (e) {
            btn.disabled = false; btn.textContent = "Start"; msg(String(e && e.message ? e.message : e), "err");
        });
    }

    function load() {
        summaryEl.textContent = "Reading the Odoo stacks on this machine...";
        return jsonLines(["ps", "-a", "--no-trunc", "--format", "{{json .}}"]).then(function (list) {
            state.apps = groupStacks(list); return docker(["version", "--format", "{{.Server.Version}}"]).then(function (v) {
                summaryEl.textContent = state.apps.length + " stack" + (state.apps.length === 1 ? "" : "s") + " - Docker Engine " + String(v).trim() + " on " + window.location.hostname;
            }); }).then(function () {
                var running = state.apps.filter(function (a) { return a.web.State === "running"; }).length;
                var withDb = state.apps.filter(function (a) { return !!a.db; }).length;
                document.getElementById("s-apps").textContent = state.apps.length;
                document.getElementById("s-running").textContent = running;
                document.getElementById("s-stopped").textContent = state.apps.length - running;
                document.getElementById("s-db").textContent = withDb; render();
            }).catch(function (e) {
                summaryEl.textContent = "Docker is not reachable";
                ["s-apps", "s-running", "s-stopped", "s-db"].forEach(function (id) { document.getElementById(id).textContent = "-"; });
                state.apps = []; render();
                msg("Could not talk to Docker: " + String(e && e.message ? e.message : e).trim() + " - check that the engine is running and that this user is in the docker group.", "err");
            });
    }

    cards.addEventListener("click", function (ev) {
        var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if (b) doAction(b, b.getAttribute("data-act"), b.getAttribute("data-id"));
    });
    document.getElementById("refresh").addEventListener("click", function () { msg(""); load(); });
    document.getElementById("new-app").addEventListener("click", function () { msg(""); openCreate(); });
    document.getElementById("panel-close").addEventListener("click", function () { panel.hidden = true; panelBody.textContent = ""; });
    cockpit.spawn(["sh", "-c", "printf %s \"$HOME\"", { err: "out", superuser: "try"}).then(function (out) {
        state.home = String(out || "").trim() || null;
    }).catch(function () { state.home = null; });
    load();
})();
