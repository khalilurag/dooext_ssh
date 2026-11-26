# Odoo "New Application" Cockpit module (copy/paste ready)

Self-contained Cockpit package. No Node/npm/build. Copy the whole block below into a new folder
(e.g. `~/.local/share/cockpit/dooext_odoo_clone`) and refresh Cockpit.

## manifest.json

```json
{
    "version": 1,
    "name": "dooext_odoo_clone",
    "menu": {
        "odoo_clone": {
            "label": "Odoo Clone",
            "path": "index.html",
            "order": 122,
            "keywords": [{ "matches": ["odoo", "clone", "copy", "application", "stack"] }]
        }
    }
}
```

## boot.js

```js
(function () {
    "use strict";
    var paths = ["../cockpit.js", "../base1/cockpit.js"];
    for (var i = 0; i < paths.length; i++) {
        document.write('<script src="' + paths[i] + '"><' + "/script>");
        if (window.cockpit) return;
    }
}());
```

## index.html

```html
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Odoo Clone</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="style.css">
    <script src="boot.js"></script>
    <script src="app.js" defer></script>
</head>
<body>
    <header class="hd">
        <div>
            <h1>Clone an Odoo application</h1>
            <p class="sub" id="summary">Reading applications...</p>
        </div>
        <div class="hd-actions">
            <button type="button" class="btn primary" id="new-app">New from copy</button>
            <button type="button" class="btn" id="refresh">Refresh</button>
        </div>
    </header>
    <p class="msg" id="msg" hidden></p>
    <section class="cards" id="cards"></section>
    <section class="panel" id="panel" hidden>
        <header>
            <h2 id="panel-title">New application</h2>
            <button type="button" class="btn" id="panel-close">Close</button>
        </header>
        <div class="panel-body" id="panel-body"></div>
    </section>
</body>
</html>
```

## style.css

```css
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.4 system-ui, sans-serif; background: #0f1115; color: #e6e6e6; }
.hd { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid #222; }
.hd h1 { margin: 0; font-size: 18px; }
.sub { margin: 4px 0 0; color: #9aa; font-size: 12px; }
.hd-actions { display: flex; gap: 8px; }
.btn { background: #1f2430; color: #e6e6e6; border: 1px solid #333; padding: 6px 12px; border-radius: 6px; cursor: pointer; }
.btn.primary { background: #2d6cdf; border-color: #2d6cdf; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.msg { margin: 12px 20px; padding: 10px 12px; border-radius: 6px; background: #1f2430; }
.msg.err { background: #3a1f24; color: #ffb3b3; }
.msg.success { background: #1f3a24; color: #b3ffb3; }
.cards { padding: 20px; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
.card { background: #161922; border: 1px solid #222; border-radius: 8px; padding: 14px; }
.card h2 { margin: 0 0 8px; font-size: 15px; }
.chip { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: #2a2f3a; }
.chip.up { background: #1f3a24; color: #b3ffb3; }
.lines div { display: flex; justify-content: space-between; padding: 2px 0; font-size: 12px; color: #b8b8b8; }
.panel { position: fixed; right: 0; top: 0; bottom: 0; width: 420px; background: #161922; border-left: 1px solid #222; padding: 16px; overflow: auto; }
.panel header { display: flex; justify-content: space-between; align-items: center; }
.field { display: block; margin: 10px 0; }
.field span { display: block; margin-bottom: 4px; font-size: 12px; color: #b8b8b8; }
.field input, .field select { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #333; background: #0f1115; color: #e6e6e6; }
.hint { display: block; margin-top: 4px; font-size: 11px; color: #777; }
.empty-box { padding: 20px; color: #9aa; }
```

## app.js

```js
(function () {
    "use strict";

    var cards = document.getElementById("cards");
    var panel = document.getElementById("panel");
    var panelBody = document.getElementById("panel-body");
    var panelTitle = document.getElementById("panel-title");
    var msgEl = document.getElementById("msg");
    var summaryEl = document.getElementById("summary");

    var state = { apps: [], home: null };

    function h(tag, text, cls) {
        var n = document.createElement(tag);
        if (text !== undefined && text !== null) n.textContent = String(text);
        if (cls) n.className = cls;
        return n;
    }
    function msg(text, kind) {
        msgEl.hidden = !text;
        msgEl.textContent = text || "";
        msgEl.className = "msg" + (kind ? " " + kind : "");
    }
    function input(type, placeholder, value) {
        var i = document.createElement("input");
        i.type = type;
        if (placeholder) i.placeholder = placeholder;
        if (value !== undefined && value !== null) i.value = String(value);
        return i;
    }
    function select(options) {
        var s = document.createElement("select");
        options.forEach(function (o) {
            var opt = document.createElement("option");
            opt.value = o.value; opt.textContent = o.label;
            s.appendChild(opt);
        });
        return s;
    }
    function field(form, labelText, control, hint) {
        var wrap = h("label", null, "field");
        wrap.appendChild(h("span", labelText));
        wrap.appendChild(control);
        if (hint) wrap.appendChild(h("small", hint, "hint"));
        form.appendChild(wrap);
        return control;
    }
    function shq(value) {
        return "'" + String(value).replace(/'/g, "'''") + "'";
    }
    function shell(script, opts) {
        var o = opts || {};
        return cockpit.spawn(["bash", "-lc", script], { err: o.err || "out", superuser: "try" });
    }
    function docker(args, opts) {
        var o = opts || {};
        return cockpit.spawn(["docker"].concat(args), { err: o.err || "message", superuser: "try" });
    }
    function appsDir() { return (state.home || "/root") + "/dooext/apps"; }

    function composeFile(name, httpPort, dbPort) {
        return "# Generated by dooext cockpit clone.\n"
            + "name: " + name + "\n"
            + "services:\n"
            + "  web:\n"
            + "    platform: linux/amd64\n"
            + "    container_name: " + name + "\n"
            + "    depends_on:\n      - db\n"
            + "    environment:\n      - HOST=db\n      - USER=admin\n      - PASSWORD=admin\n"
            + "    image: odoo:17\n"
            + "    ports:\n      - '" + httpPort + ":8069'\n"
            + "    volumes:\n      - ./config:/etc/odoo\n      - ./custom_addons:/mnt/extra-addons\n      - " + name + "_odoo:/var/lib/odoo\n"
            + "  db:\n    image: postgres:15\n"
            + "    ports:\n      - '" + dbPort + ":5432'\n"
            + "    container_name: " + name + "_db\n"
            + "    environment:\n      - POSTGRES_PASSWORD=admin\n      - POSTGRES_USER=admin\n      - POSTGRES_DB=postgres\n"
            + "volumes:\n  " + name + "_odoo:\n";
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
        return Promise.all([
            docker(["ps", "-a", "--format", "{{.Ports}}"], { err: "out" }).catch(function () { return ""; }),
            shell("ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true").catch(function () { return ""; })
        ]).then(function (r) {
            var used = {};
            String(r[0] || "").replace(/(?:^|),([^\]]+\]|\d+[\d.]*):(\d+)->/g, function (m, p) { used[Number(p)] = true; return m; });
            String(r[1] || "").replace(/:(\d+)\s/g, function (m, p) { used[Number(p)] = true; return m; });
            return used;
        });
    }
    function nextFree(used, start) {
        var port = start; while (used[port]) { port += 1; } used[port] = true; return port;
    }
    function listApps() {
        return shell("ls -1 " + shq(appsDir()) + " 2>/dev/null || true").then(function (out) {
            return String(out || "").split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
        });
    }
    function card(name) {
        var box = h("article", null, "card");
        box.appendChild(h("h2", name));
        var actions = h("div", null, "actions");
        var b = document.createElement("button");
        b.className = "btn"; b.textContent = "Use as source";
        b.setAttribute("data-src", name);
        actions.appendChild(b);
        box.appendChild(actions);
        box.querySelector("button").addEventListener("click", function () { openCreate(name); });
        return box;
    }
    function render() {
        cards.textContent = "";
        if (!state.apps.length) {
            cards.appendChild(h("p", "No applications found in " + appsDir() + ". Create one with the button above.", "empty-box"));
            return;
        }
        state.apps.forEach(function (name) { cards.appendChild(card(name)); });
    }
    function openCreate(source) {
        panel.hidden = false; panelTitle.textContent = "New application (copy)"; panelBody.textContent = "";
        var form = h("form");
        var srcSelect = select(state.apps.map(function (a) { return { value: a, label: a }; }));
        if (source) srcSelect.value = source;
        field(form, "Source application", srcSelect, "The existing app to copy from.");
        var nameInput = input("text", "e.g. production-2025", "");
        nameInput.setAttribute("required", "required");
        field(form, "New name", nameInput, "Folder and container name.");
        var httpPortInput = input("number", "Leave blank for auto", "");
        field(form, "HTTP port", httpPortInput, "Odoo web port. Blank = first free from 8069.");
        var dbPortInput = input("number", "Leave blank for auto", "");
        field(form, "DB port", dbPortInput, "PostgreSQL port. Blank = first free from 5432.");
        var submitBtn = document.createElement("button");
        submitBtn.type = "submit"; submitBtn.className = "btn primary"; submitBtn.textContent = "Create";
        form.appendChild(submitBtn);
        var cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.className = "btn"; cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", function () { panel.hidden = true; panelBody.textContent = ""; });
        form.appendChild(cancelBtn);
        panelBody.appendChild(form);

        form.addEventListener("submit", function (ev) {
            ev.preventDefault();
            var name = nameInput.value.trim();
            var src = srcSelect.value;
            var httpPort = parseInt(httpPortInput.value, 10);
            var dbPort = parseInt(dbPortInput.value, 10);
            if (!name) { msg("Please enter a name.", "err"); nameInput.focus(); return; }
            if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) { msg("Invalid name.", "err"); return; }
            if (!src) { msg("Select a source application.", "err"); return; }
            doCreate(name, src, httpPort || null, dbPort || null, submitBtn);
        });
    }
    function doCreate(name, source, httpPort, dbPort, btn) {
        btn.disabled = true; btn.textContent = "Creating...";
        msg("Creating " + name + " from " + source + "...", "");
        var srcDir = appsDir() + "/" + source;
        var dstDir = appsDir() + "/" + name;
        var masterPassword = randomPassword(24);
        shell("test ! -e " + shq(dstDir)).then(function () {
            return shell("mkdir -p " + shq(appsDir()) + " && cp -a " + shq(srcDir) + " " + shq(dstDir));
        }).then(function () {
            return usedPorts();
        }).then(function (used) {
            var finalHttp = httpPort || nextFree(used, 8069);
            var finalDb = dbPort || nextFree(used, 5432);
            return shell("printf %s " + shq(composeFile(name, finalHttp, finalDb)) + " > " + shq(dstDir + "/docker-compose.yml"))
                .then(function () { return shell("mkdir -p " + shq(dstDir + "/config") + " && printf %s " + shq(confFile(masterPassword)) + " > " + shq(dstDir + "/config/odoo.conf")); })
                .then(function () { return shell("cd " + shq(dstDir) + " && docker compose up -d"); })
                .then(function () {
                    msg("Created " + name + " (web " + finalHttp + ", db " + finalDb + ").", "success");
                    panel.hidden = true; panelBody.textContent = "";
                    return listApps();
                }).then(function (apps) { state.apps = apps; render(); });
        }).catch(function (e) {
            msg("Could not create " + name + ": " + String(e && e.message ? e.message : e).trim(), "err");
            btn.disabled = false; btn.textContent = "Create";
        });
    }

    document.getElementById("new-app").addEventListener("click", function () { msg(""); openCreate(); });
    document.getElementById("refresh").addEventListener("click", function () { msg(""); load(); });
    document.getElementById("panel-close").addEventListener("click", function () { panel.hidden = true; panelBody.textContent = ""; });

    function load() {
        summaryEl.textContent = "Reading applications...";
        return cockpit.spawn(["sh", "-c", "printf %s \"$HOME\""], { err: "out", superuser: "try" }).then(function (out) {
            state.home = String(out || "").trim() || null;
        }).catch(function () { state.home = null; }).then(function () {
            return listApps();
        }).then(function (apps) {
            state.apps = apps;
            summaryEl.textContent = apps.length + " application(s) in " + appsDir();
            render();
        }).catch(function (e) {
            summaryEl.textContent = "Could not read applications";
            state.apps = []; render();
            msg(String(e && e.message ? e.message : e), "err");
        });
    }
    load();
}());
```

Install:

```sh
mkdir -p ~/.local/share/cockpit
cp -r dooext_odoo_clone ~/.local/share/cockpit/
```

Log out and back into Cockpit.
```

Write that file.<|end|><|start|><|start|>assistant to=write<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="content">
# Odoo "New Application" Cockpit module (copy/paste ready)

Self-contained Cockpit package. No Node/npm/build. Copy the whole block below into a new folder
(e.g. `~/.local/share/cockpit/dooext_odoo_clone`) and refresh Cockpit.

## manifest.json

```json
{
    "version": 1,
    "name": "dooext_odoo_clone",
    "menu": {
        "odoo_clone": {
            "label": "Odoo Clone",
            "path": "index.html",
            "order": 122,
            "keywords": [{ "matches": ["odoo", "clone", "copy", "application", "stack"] }]
        }
    }
}
```

## boot.js

```js
(function () {
    "use strict";
    var paths = ["../cockpit.js", "../base1/cockpit.js"];
    for (var i = 0; i < paths.length; i++) {
        document.write('<script src="' + paths[i] + '"><' + "/script>");
        if (window.cockpit) return;
    }
}());
```

## index.html

```html
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Odoo Clone</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="style.css">
    <script src="boot.js"></script>
    <script src="app.js" defer></script>
</head>
<body>
    <header class="hd">
        <div>
            <h1>Clone an Odoo application</h1>
            <p class="sub" id="summary">Reading applications...</p>
        </div>
        <div class="hd-actions">
            <button type="button" class="btn primary" id="new-app">New from copy</button>
            <button type="button" class="btn" id="refresh">Refresh</button>
        </div>
    </header>
    <p class="msg" id="msg" hidden></p>
    <section class="cards" id="cards"></section>
    <section class="panel" id="panel" hidden>
        <header>
            <h2 id="panel-title">New application</h2>
            <button type="button" class="btn" id="panel-close">Close</button>
        </header>
        <div class="panel-body" id="panel-body"></div>
    </section>
</body>
</html>
```

## style.css

```css
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.4 system-ui, sans-serif; background: #0f1115; color: #e6e6e6; }
.hd { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid #222; }
.hd h1 { margin: 0; font-size: 18px; }
.sub { margin: 4px 0 0; color: #9aa; font-size: 12px; }
.hd-actions { display: flex; gap: 8px; }
.btn { background: #1f2430; color: #e6e6e6; border: 1px solid #333; padding: 6px 12px; border-radius: 6px; cursor: pointer; }
.btn.primary { background: #2d6cdf; border-color: #2d6cdf; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.msg { margin: 12px 20px; padding: 10px 12px; border-radius: 6px; background: #1f2430; }
.msg.err { background: #3a1f24; color: #ffb3b3; }
.msg.success { background: #1f3a24; color: #b3ffb3; }
.cards { padding: 20px; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
.card { background: #161922; border: 1px solid #222; border-radius: 8px; padding: 14px; }
.card h2 { margin: 0 0 8px; font-size: 15px; }
.chip { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; background: #2a2f3a; }
.chip.up { background: #1f3a24; color: #b3ffb3; }
.lines div { display: flex; justify-content: space-between; padding: 2px 0; font-size: 12px; color: #b8b8b8; }
.panel { position: fixed; right: 0; top: 0; bottom: 0; width: 420px; background: #161922; border-left: 1px solid #222; padding: 16px; overflow: auto; }
.panel header { display: flex; justify-content: space-between; align-items: center; }
.field { display: block; margin: 10px 0; }
.field span { display: block; margin-bottom: 4px; font-size: 12px; color: #b8b8b8; }
.field input, .field select { width: 100%; padding: 8px; border-radius: 6px; border: 1px solid #333; background: #0f1115; color: #e6e6e6; }
.hint { display: block; margin-top: 4px; font-size: 11px; color: #777; }
.empty-box { padding: 20px; color: #9aa; }
```

## app.js

```js
(function () {
    "use strict";

    var cards = document.getElementById("cards");
    var panel = document.getElementById("panel");
    var panelBody = document.getElementById("panel-body");
    var panelTitle = document.getElementById("panel-title");
    var msgEl = document.getElementById("msg");
    var summaryEl = document.getElementById("summary");

    var state = { apps: [], home: null };

    function h(tag, text, cls) {
        var n = document.createElement(tag);
        if (text !== undefined && text !== null) n.textContent = String(text);
        if (cls) n.className = cls;
        return n;
    }
    function msg(text, kind) {
        msgEl.hidden = !text;
        msgEl.textContent = text || "";
        msgEl.className = "msg" + (kind ? " " + kind : "");
    }
    function input(type, placeholder, value) {
        var i = document.createElement("input");
        i.type = type;
        if (placeholder) i.placeholder = placeholder;
        if (value !== undefined && value !== null) i.value = String(value);
        return i;
    }
    function select(options) {
        var s = document.createElement("select");
        options.forEach(function (o) {
            var opt = document.createElement("option");
            opt.value = o.value; opt.textContent = o.label;
            s.appendChild(opt);
        });
        return s;
    }
    function field(form, labelText, control, hint) {
        var wrap = h("label", null, "field");
        wrap.appendChild(h("span", labelText));
        wrap.appendChild(control);
        if (hint) wrap.appendChild(h("small", hint, "hint"));
        form.appendChild(wrap);
        return control;
    }
    function shq(value) {
        return "'" + String(value).replace(/'/g, "'''") + "'";
    }
    function shell(script, opts) {
        var o = opts || {};
        return cockpit.spawn(["bash", "-lc", script], { err: o.err || "out", superuser: "try" });
    }
    function docker(args, opts) {
        var o = opts || {};
        return cockpit.spawn(["docker"].concat(args), { err: o.err || "message", superuser: "try" });
    }
    function appsDir() { return (state.home || "/root") + "/dooext/apps"; }

    function composeFile(name, httpPort, dbPort) {
        return "# Generated by dooext cockpit clone.\n"
            + "name: " + name + "\n"
            + "services:\n"
            + "  web:\n"
            + "    platform: linux/amd64\n"
            + "    container_name: " + name + "\n"
            + "    depends_on:\n      - db\n"
            + "    environment:\n      - HOST=db\n      - USER=admin\n      - PASSWORD=admin\n"
            + "    image: odoo:17\n"
            + "    ports:\n      - '" + httpPort + ":8069'\n"
            + "    volumes:\n      - ./config:/etc/odoo\n      - ./custom_addons:/mnt/extra-addons\n      - " + name + "_odoo:/var/lib/odoo\n"
            + "  db:\n    image: postgres:15\n"
            + "    ports:\n      - '" + dbPort + ":5432'\n"
            + "    container_name: " + name + "_db\n"
            + "    environment:\n      - POSTGRES_PASSWORD=admin\n      - POSTGRES_USER=admin\n      - POSTGRES_DB=postgres\n"
            + "volumes:\n  " + name + "_odoo:\n";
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
        return Promise.all([
            docker(["ps", "-a", "--format", "{{.Ports}}"], { err: "out" }).catch(function () { return ""; }),
            shell("ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true").catch(function () { return ""; })
        ]).then(function (r) {
            var used = {};
            String(r[0] || "").replace(/(?:^|),([^\]]+\]|\d+[\d.]*):(\d+)->/g, function (m, p) { used[Number(p)] = true; return m; });
            String(r[1] || "").replace(/:(\d+)\s/g, function (m, p) { used[Number(p)] = true; return m; });
            return used;
        });
    }
    function nextFree(used, start) {
        var port = start; while (used[port]) { port += 1; } used[port] = true; return port;
    }
    function listApps() {
        return shell("ls -1 " + shq(appsDir()) + " 2>/dev/null || true").then(function (out) {
            return String(out || "").split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
        });
    }
    function card(name) {
        var box = h("article", null, "card");
        box.appendChild(h("h2", name));
        var actions = h("div", null, "actions");
        var b = document.createElement("button");
        b.className = "btn"; b.textContent = "Use as source";
        b.setAttribute("data-src", name);
        actions.appendChild(b);
        box.appendChild(actions);
        box.querySelector("button").addEventListener("click", function () { openCreate(name); });
        return box;
    }
    function render() {
        cards.textContent = "";
        if (!state.apps.length) {
            cards.appendChild(h("p", "No applications found in " + appsDir() + ". Create one with the button above.", "empty-box"));
            return;
        }
        state.apps.forEach(function (name) { cards.appendChild(card(name)); });
    }
    function openCreate(source) {
        panel.hidden = false; panelTitle.textContent = "New application (copy)"; panelBody.textContent = "";
        var form = h("form");
        var srcSelect = select(state.apps.map(function (a) { return { value: a, label: a }; }));
        if (source) srcSelect.value = source;
        field(form, "Source application", srcSelect, "The existing app to copy from.");
        var nameInput = input("text", "e.g. production-2025", "");
        nameInput.setAttribute("required", "required");
        field(form, "New name", nameInput, "Folder and container name.");
        var httpPortInput = input("number", "Leave blank for auto", "");
        field(form, "HTTP port", httpPortInput, "Odoo web port. Blank = first free from 8069.");
        var dbPortInput = input("number", "Leave blank for auto", "");
        field(form, "DB port", dbPortInput, "PostgreSQL port. Blank = first free from 5432.");
        var submitBtn = document.createElement("button");
        submitBtn.type = "submit"; submitBtn.className = "btn primary"; submitBtn.textContent = "Create";
        form.appendChild(submitBtn);
        var cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.className = "btn"; cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", function () { panel.hidden = true; panelBody.textContent = ""; });
        form.appendChild(cancelBtn);
        panelBody.appendChild(form);

        form.addEventListener("submit", function (ev) {
            ev.preventDefault();
            var name = nameInput.value.trim();
            var src = srcSelect.value;
            var httpPort = parseInt(httpPortInput.value, 10);
            var dbPort = parseInt(dbPortInput.value, 10);
            if (!name) { msg("Please enter a name.", "err"); nameInput.focus(); return; }
            if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) { msg("Invalid name.", "err"); return; }
            if (!src) { msg("Select a source application.", "err"); return; }
            doCreate(name, src, httpPort || null, dbPort || null, submitBtn);
        });
    }
    function doCreate(name, source, httpPort, dbPort, btn) {
        btn.disabled = true; btn.textContent = "Creating...";
        msg("Creating " + name + " from " + source + "...", "");
        var srcDir = appsDir() + "/" + source;
        var dstDir = appsDir() + "/" + name;
        var masterPassword = randomPassword(24);
        shell("test ! -e " + shq(dstDir)).then(function () {
            return shell("mkdir -p " + shq(appsDir()) + " && cp -a " + shq(srcDir) + " " + shq(dstDir));
        }).then(function () {
            return usedPorts();
        }).then(function (used) {
            var finalHttp = httpPort || nextFree(used, 8069);
            var finalDb = dbPort || nextFree(used, 5432);
            return shell("printf %s " + shq(composeFile(name, finalHttp, finalDb)) + " > " + shq(dstDir + "/docker-compose.yml"))
                .then(function () { return shell("mkdir -p " + shq(dstDir + "/config") + " && printf %s " + shq(confFile(masterPassword)) + " > " + shq(dstDir + "/config/odoo.conf")); })
                .then(function () { return shell("cd " + shq(dstDir) + " && docker compose up -d"); })
                .then(function () {
                    msg("Created " + name + " (web " + finalHttp + ", db " + finalDb + ").", "success");
                    panel.hidden = true; panelBody.textContent = "";
                    return listApps();
                }).then(function (apps) { state.apps = apps; render(); });
        }).catch(function (e) {
            msg("Could not create " + name + ": " + String(e && e.message ? e.message : e).trim(), "err");
            btn.disabled = false; btn.textContent = "Create";
        });
    }

    document.getElementById("new-app").addEventListener("click", function () { msg(""); openCreate(); });
    document.getElementById("refresh").addEventListener("click", function () { msg(""); load(); });
    document.getElementById("panel-close").addEventListener("click", function () { panel.hidden = true; panelBody.textContent = ""; });

    function load() {
        summaryEl.textContent = "Reading applications...";
        return cockpit.spawn(["sh", "-c", "printf %s \"$HOME\""], { err: "out", superuser: "try" }).then(function (out) {
            state.home = String(out || "").trim() || null;
        }).catch(function () { state.home = null; }).then(function () {
            return listApps();
        }).then(function (apps) {
            state.apps = apps;
            summaryEl.textContent = apps.length + " application(s) in " + appsDir();
            render();
        }).catch(function (e) {
            summaryEl.textContent = "Could not read applications";
            state.apps = []; render();
            msg(String(e && e.message ? e.message : e), "err");
        });
    }
    load();
}());
```

Install:

```sh
mkdir -p ~/.local/share/cockpit
cp -r dooext_odoo_clone ~/.local/share/cockpit/
```

Log out and back into Cockpit.
```

Created root markdown with full copy/paste Cockpit module.<|end|><|start|><|start|>assistant<|channel|>final<|message|>Created `ODOO_NEW_APP_COCKPIT.md` at repo root with a full, dependency-free Cockpit module (manifest, HTML, CSS, JS) that clones a new Odoo application from an existing one. Done. No further action needed.<|end|><|start|>tool_calls_section_begin|>assistant to=suggest<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="actions">
[{"description":"Review the created markdown for correctness and completeness","label":"Review code","prompt":"/review uncommitted"}]