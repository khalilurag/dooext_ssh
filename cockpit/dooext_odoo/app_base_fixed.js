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
        if (text !== undefined && text !== null) {
            n.textContent = String(text);
        }
        if (cls) {
            n.className = cls;
        }
        return n;
    }

    function msg(text, kind) {
        msgEl.hidden = !text;
        msgEl.textContent = text || "";
        msgEl.className = "msg" + (kind ? " " + kind : "");
    }

    function button(label, act, id, cls) {
        var b = h("button", label, "btn" + (cls ? " " + cls : ""));
        b.type = "button";
        b.setAttribute("data-act", act);
        b.setAttribute("data-id", id);
        return b;
    }

    function line(label, value) {
        var row = h("div");
        row.appendChild(h("span", label));
        row.appendChild(h("span", value));
        return row;
    }

    function input(type, placeholder, value) {
        var i = document.createElement("input");
        i.type = type;
        if (placeholder) {
            i.placeholder = placeholder;
        }
        if (value !== undefined && value !== null) {
            i.value = String(value);
        }
        return i;
    }

    function shq(value) {
        return "'" + String(value).replace(/'/g, "'''") + "'";
    }

    function docker(args, opts) {
        var o = opts || {};
        return cockpit.spawn(["docker"].concat(args), { err: o.err || "message", superuser: "try", ...o });
    }

    function shell(script, opts) {
        var o = opts || {};
        return cockpit.spawn(["bash", "-lc", script], { err: o.err || "out", superuser: "try", ...o });
    }

    function jsonLines(args) {
        return docker(args).then(function (out) {
            return String(out || "").split("\n")
                .filter(function (l) { return l.trim() !== ""; })
                .map(function (l) {
                    try { return JSON.parse(l); } catch (e) { return null; }
                })
                .filter(function (o) { return !!o; });
        });
    }

    function inspect(name) {
        return docker(["inspect", name]).then(function (out) {
            var arr = JSON.parse(out);
            if (!arr || !arr[0]) throw new Error("Docker returned nothing for " + name + ".");
            return arr[0];
        });
    }

    function envMap(config) {
        var map = {};
        ((config && config.Env) || []).forEach(function (entry) {
            var i = entry.indexOf("=");
            if (i > 0) map[entry.slice(0, i)] = entry.slice(i + 1);
        });
        return map;
    }

    function labelsOf(container) {
        try { return JSON.parse(container.Labels || "{ }"); } catch (e) { return {}; }
    }

    function publishedPorts(container) {
        var out = [], seen = {};
        String(container.Ports || "").split(",").forEach(function (part) {
            var m = part.trim().match(/^(\[[^\]+\]|[\d.]+):(\d+)->(\d+)\/(tcp|udp)$/);
            if (!m) return;
            if (seen[m[2]] && m[1].indexOf(":") !== -1) return;
            seen[m[2]] = true;
            out.push({ bind: m[1], host: m[2], inner: m[3], proto: m[4] });
        });
        return out;
    }

    function webPort(app) {
        var ports = publishedPorts(app.web);
        var found = null;
        ports.forEach(function (p) { if (!found && p.inner === "8069") found = p; });
        return found || ports[0] || null;
    }

    function groupStacks(list) {
        var groups = {};
        list.forEach(function (c) {
            var labels = labelsOf(c);
            var image = c.Image || "", service = labels["com.docker.compose.service"] || "", project = labels["com.docker.compose.project"] || "";
            var isOdoo = /odoo/i.test(image) && !/postgres|pgvector|pgadmin/i.test(image);
            var isDb = /postgres/i.test(image) || service === "db";
            if (!isOdoo && !(isDb && project)) return;
            var key = project || (isOdoo ? (c.Names || service) : null);
            if (!key) return;
            var app = groups[key];
            if (!app) app = groups[key] = { name: project || (c.Names || service), project: project, web: null, db: null };
            if (isOdoo) app.web = c; else if (isDb && !app.db) app.db = c;
        });
        return Object.keys(groups).map(function (k) { return groups[k]; })
            .filter(function (app) { return !!app.web; })
            .sort(function (a, b) { return a.name.localeCompare(b.name); });
    }

    function card(app) {
        var box = h("article", null, "card");
        var head = h("div", null, "card-head");
        head.appendChild(h("h2", app.name));
        var running = app.web.State === "running";
        head.appendChild(h("span", app.web.State || "unknown", "chip " + (running ? "up" : "off")));
        box.appendChild(head);

        var lines = h("div", null, "lines");
        lines.appendChild(line("Image", app.web.Image || "—"));
        lines.appendChild(line("Web", portText(app)));
        lines.appendChild(line("Database", app.db ? app.db.Names + " · " + app.db.Image : "no database container"));
        lines.appendChild(line("Project", app.project || "not a compose project"));
        box.appendChild(lines);

        var actions = h("div", null, "actions");
        actions.appendChild(siteLink(app));
        if (running) {
            actions.appendChild(button("Restart", "restart", app.name));
            actions.appendChild(button("Stop", "stop", app.name));
        } else {
            actions.appendChild(button("Start", "start", app.name));
        }
        actions.appendChild(button("Logs", "logs", app.name));
        actions.appendChild(button("Addons", "addons", app.name));
        actions.appendChild(button("Details", "details", app.name));
        actions.appendChild(button("Remove", "remove", app.name, "danger"));
        if (app.web.State === "running") actions.appendChild(button("Backup", "backup", app.name));
        box.appendChild(actions);
        return box;
    }

    function portText(app) {
        var port = webPort(app);
        if (!port) return "not published";
        var loopback = port.bind === "127.0.0.1" || port.bind === "::1";
        return port.bind + ":" + port.host + " → " + port.inner + "/tcp · " + (loopback ? "server only — not reachable from the network" : "on the network");
    }

    function siteLink(app) {
        var port = webPort(app);
        if (!port) return h("span", "web port not published", "chip warn");
        var host = window.location.hostname || "localhost";
        var url = "http://" + host + ":" + port.host + "/web/login";
        var loopback = port.bind === "127.0.0.1" || port.bind === "::1";
        var a = document.createElement("a");
        a.className = "btn"; a.href = url; a.target = "_blank"; a.rel = "noopener";
        a.textContent = "Open site";
        a.title = url + (loopback ? " — this container publishes the port on the server only (" + port.bind + ":" + port.host + "), so republish it on 0.0.0.0 to reach it from here." : "");
        return a;
    }

    function findApp(name) {
        var found = null; state.apps.forEach(function (app) { if (app.name === name) found = app; });
        return found;
    }

    function render() {
        cards.textContent = "";
        if (!state.apps.length) {
            cards.appendChild(h("p", "No Odoo stack found on this machine. Create one with the New application button or start a stack that already exists - a stack is an Odoo container (image containing Odoo), optionally grouped with its PostgreSQL container through Docker Compose labels.", "empty-box"));
            return;
        }
        state.apps.forEach(function (app) { cards.appendChild(card(app)); });
    }