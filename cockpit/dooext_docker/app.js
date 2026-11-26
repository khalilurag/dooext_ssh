/*
 * Dooext Docker — a Cockpit package that drives the Docker Engine through the
 * docker CLI over the Cockpit bridge. No Node.js, no bundler, no npm: one
 * plain script that runs in the browser Cockpit already gives you.
 */
(function () {
    "use strict";

    var TAB = String.fromCharCode(9);

    var view = document.getElementById("view");
    var panel = document.getElementById("panel");
    var panelBody = document.getElementById("panel-body");
    var panelTitle = document.getElementById("panel-title");
    var msgEl = document.getElementById("msg");
    var engineEl = document.getElementById("engine");
    var dfEl = document.getElementById("df-chip");

    var state = {
        view: "containers",
        containers: [],
        images: [],
        volumes: [],
        networks: [],
        df: [],
        stats: {}
    };

    /* ---------------------------------------------------------------- dom */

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

    function stateChip(value) {
        var s = value || "unknown";
        var cls = s === "running" ? "up" : (s === "exited" || s === "created" ? "off" : "warn");
        return h("span", s, "chip " + cls);
    }

    function table(headers, rows, empty) {
        var wrap = h("div", null, "table-wrap");
        var t = h("table");
        var thead = h("thead");
        var hr = h("tr");
        headers.forEach(function (x) { hr.appendChild(h("th", x)); });
        thead.appendChild(hr);
        t.appendChild(thead);

        var tb = h("tbody");
        if (!rows.length) {
            var r0 = h("tr");
            var td0 = h("td", empty || "Nothing here.", "empty");
            td0.colSpan = headers.length;
            r0.appendChild(td0);
            tb.appendChild(r0);
        }
        rows.forEach(function (cells) {
            var r = h("tr");
            cells.forEach(function (c) {
                var td = h("td");
                if (c && c.nodeType) {
                    td.appendChild(c);
                } else {
                    td.textContent = c === null || c === undefined ? "—" : String(c);
                }
                r.appendChild(td);
            });
            tb.appendChild(r);
        });
        t.appendChild(tb);
        wrap.appendChild(t);
        return wrap;
    }

    /* -------------------------------------------------------------- docker */

    function docker(args, opts) {
        var o = opts || {};
        return cockpit.spawn(["docker"].concat(args), { err: o.err || "message", superuser: "try", ...o });
    }

    function jsonLines(args) {
        return docker(args).then(function (out) {
            return String(out || "").split("\n")
                .filter(function (l) { return l.trim() !== ""; })
                .map(function (l) {
                    try {
                        return JSON.parse(l);
                    } catch (e) {
                        return null;
                    }
                })
                .filter(function (o) { return !!o; });
        });
    }

    function shortId(id) {
        return String(id || "").replace(/^sha256:/, "").slice(0, 12);
    }

    function cleanName(name) {
        return String(name || "").trim().replace(/^\//, "");
    }

    /* ------------------------------------------------------------ rendering */

    function render() {
        view.textContent = "";
        Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
            t.classList.toggle("active", t.getAttribute("data-view") === state.view);
        });

        if (state.view === "images") {
            renderImages();
        } else if (state.view === "volumes") {
            renderVolumes();
        } else if (state.view === "networks") {
            renderNetworks();
        } else {
            renderContainers();
        }
    }

    function statsFor(name) {
        var s = state.stats[cleanName(name)];
        if (!s || !s.cpu) {
            return null;
        }
        return "CPU " + s.cpu + " · mem " + s.mem + " (" + s.memPerc + ")";
    }

    function renderContainers() {
        var rows = state.containers.map(function (c) {
            var name = c.Names || shortId(c.ID);
            var running = c.State === "running";
            var actions = h("div", null, "row-actions");
            if (running) {
                actions.appendChild(button("Restart", "restart", name));
                actions.appendChild(button("Stop", "stop", name));
            } else {
                actions.appendChild(button("Start", "start", name));
            }
            actions.appendChild(button("Logs", "logs", name));
            actions.appendChild(button("Remove", "rm", name, "danger"));

            var nameCell = h("div", null, "cn");
            nameCell.appendChild(h("span", name, "cn-name"));
            var st = running ? statsFor(name) : null;
            if (st) {
                nameCell.appendChild(h("span", st, "cn-stats"));
            }
            return [nameCell, stateChip(c.State), c.Image, c.Ports || "—", actions];
        });
        view.appendChild(table(
            ["Container", "State", "Image", "Ports", "Actions"],
            rows,
            "No containers on this machine."
        ));
    }

    function renderImages() {
        var rows = state.images.map(function (i) {
            var ref = i.Repository === "<none>" ? shortId(i.ID) : i.Repository + ":" + i.Tag;
            var actions = h("div", null, "row-actions");
            actions.appendChild(button("Remove", "rmi", i.ID, "danger"));
            return [ref, shortId(i.ID), i.Size, i.CreatedSince || i.CreatedAt, actions];
        });
        view.appendChild(table(
            ["Image", "ID", "Size", "Created", "Actions"],
            rows,
            "No images on this machine."
        ));
    }

    function renderVolumes() {
        var rows = state.volumes.map(function (v) {
            var actions = h("div", null, "row-actions");
            actions.appendChild(button("Remove", "rmv", v.Name, "danger"));
            return [v.Name, v.Driver, v.Scope || "local", actions];
        });
        view.appendChild(table(
            ["Volume", "Driver", "Scope", "Actions"],
            rows,
            "No volumes on this machine."
        ));
    }

    function renderNetworks() {
        var rows = state.networks.map(function (n) {
            var actions = h("div", null, "row-actions");
            actions.appendChild(button("Remove", "rmn", n.ID, "danger"));
            return [n.Name, n.Driver, n.Scope || "local", shortId(n.ID), actions];
        });
        view.appendChild(table(
            ["Network", "Driver", "Scope", "ID", "Actions"],
            rows,
            "No networks on this machine."
        ));
    }

    /* -------------------------------------------------------------- actions */

    function openLogs(name) {
        panelTitle.textContent = name + " · last 200 log lines";
        panelBody.textContent = "Reading…";
        panel.hidden = false;
        docker(["logs", "--tail", "200", name], { err: "out" }).then(function (out) {
            panelBody.textContent = out && out.trim() ? out : "(no output)";
        }).catch(function (e) {
            panelBody.textContent = String(e && e.message ? e.message : e);
        });
    }

    function doAction(btn, act, id) {
        if (act === "logs") {
            openLogs(id);
            return;
        }

        var run = null;
        var question = "";
        if (act === "start") {
            run = ["start", id];
        } else if (act === "stop") {
            run = ["stop", id];
        } else if (act === "restart") {
            run = ["restart", id];
        } else if (act === "rm") {
            run = ["rm", "-f", id];
            question = "Remove container " + id + " and everything it holds?";
        } else if (act === "rmi") {
            run = ["rmi", id];
            question = "Remove this image?";
        } else if (act === "rmv") {
            run = ["volume", "rm", id];
            question = "Remove volume " + id + "?";
        } else if (act === "rmn") {
            run = ["network", "rm", id];
            question = "Remove network " + id + "?";
        }

        if (!run || (question && !window.confirm(question))) {
            return;
        }

        var label = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Working…";
        docker(run).then(function () {
            msg("");
            return load();
        }).catch(function (e) {
            btn.disabled = false;
            btn.textContent = label;
            msg(String(e && e.message ? e.message : e).trim(), "err");
        });
    }

    /* ----------------------------------------------------------------- load */

    function dfSummary() {
        var parts = [];
        state.df.forEach(function (d) {
            var key = (d.Type || "").toLowerCase();
            if (d.Size && (key === "images" || key === "containers" || key === "volumes")) {
                parts.push((d.Type || key) + " " + d.Size);
            }
        });
        return parts.join(" · ");
    }

    /**
     * Live per-container CPU/memory, read once per Refresh. Kept out of the
     * main load path so a slow or unavailable `docker stats` can never stop
     * the container list from rendering.
     */
    function loadStats() {
        var format = "{{.Name}}" + TAB + "{{.CPUPerc}}" + TAB + "{{.MemUsage}}" + TAB + "{{.MemPerc}}";
        return docker(["stats", "--no-stream", "--format", format], { err: "out" })
            .then(function (out) {
                var stats = {};
                String(out || "").split("\n").forEach(function (line) {
                    if (!line.trim()) {
                        return;
                    }
                    var parts = line.split(TAB);
                    var name = cleanName(parts[0]);
                    if (!name) {
                        return;
                    }
                    stats[name] = {
                        cpu: String(parts[1] || "").trim(),
                        mem: String(parts[2] || "").trim(),
                        memPerc: String(parts[3] || "").trim()
                    };
                });
                state.stats = stats;
            })
            .catch(function () {
                state.stats = {};
            });
    }

    function load() {
        engineEl.textContent = "Reading the Docker daemon…";
        return Promise.all([
            jsonLines(["ps", "-a", "--no-trunc", "--format", "{{json .}}"]),
            jsonLines(["images", "--format", "{{json .}}"]),
            jsonLines(["volume", "ls", "--format", "{{json .}}"]),
            jsonLines(["network", "ls", "--format", "{{json .}}"]),
            jsonLines(["system", "df", "--format", "{{json .}}"]).catch(function () { return []; })
        ]).then(function (r) {
            state.containers = r[0];
            state.images = r[1];
            state.volumes = r[2];
            state.networks = r[3];
            state.df = r[4];
            return docker(["version", "--format", "{{.Server.Version}}"]).then(function (v) {
                engineEl.textContent = "Docker Engine " + String(v).trim() + " on " + window.location.hostname;
            }).catch(function () {
                engineEl.textContent = "Docker Engine on " + window.location.hostname;
            });
        }).then(function () {
            var running = state.containers.filter(function (c) { return c.State === "running"; }).length;
            document.getElementById("s-containers").textContent = state.containers.length;
            document.getElementById("s-running").textContent = running;
            document.getElementById("s-images").textContent = state.images.length;
            document.getElementById("s-volumes").textContent = state.volumes.length;
            document.getElementById("s-networks").textContent = state.networks.length;
            dfEl.textContent = dfSummary();
            render();
            // Stats land after the list is already on screen, then only the
            // container view is repainted.
            loadStats().then(function () {
                if (state.view === "containers") {
                    render();
                }
            });
        }).catch(function (e) {
            engineEl.textContent = "Docker is not reachable";
            dfEl.textContent = "";
            msg(
                "Could not talk to Docker: " + String(e && e.message ? e.message : e).trim() +
                " — check that the engine is running and that this user is in the docker group.",
                "err"
            );
            render();
        });
    }

    /* ----------------------------------------------------------------- init */

    view.addEventListener("click", function (ev) {
        var b = ev.target.closest ? ev.target.closest("button[data-act]") : null;
        if (b) {
            doAction(b, b.getAttribute("data-act"), b.getAttribute("data-id"));
        }
    });

    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) {
        t.addEventListener("click", function () {
            state.view = t.getAttribute("data-view");
            render();
        });
    });

    document.getElementById("refresh").addEventListener("click", function () {
        msg("");
        load();
    });

    document.getElementById("panel-close").addEventListener("click", function () {
        panel.hidden = true;
        panelBody.textContent = "";
    });

    load();
}());
