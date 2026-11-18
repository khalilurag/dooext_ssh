'use strict';

/**
 * Pure parsers behind the server view. Nothing here spawns a process, so all of
 * it is unit-tested: the UI is only as good as the reading of `ss`, `ufw`,
 * `systemctl` and `apt` output, which differ enough between Ubuntu releases to
 * deserve their own file.
 */

/** Split a markered report: `##os` starts a section, the lines after it belong to it. */
function sections(text) {
  const raw = {};
  let key = null;
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const marker = /^##(\w+)\s*$/.exec(line);
      if (marker) {
        key = marker[1];
        raw[key] = [];
        return;
      }
      if (key) raw[key].push(line);
    });
  const flat = {};
  Object.keys(raw).forEach((name) => {
    flat[name] = raw[name].join('\n').trim();
  });
  return flat;
}

function parseOsRelease(text) {
  const fields = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
      if (!match) return;
      fields[match[1]] = match[2].replace(/^"|"$/g, '');
    });
  return {
    pretty: fields.PRETTY_NAME || fields.NAME || 'Linux',
    id: fields.ID || '',
    version: fields.VERSION_ID || '',
    codename: fields.VERSION_CODENAME || '',
  };
}

/** /proc/meminfo, first lines only, in bytes. */
function parseMeminfo(text) {
  const values = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^(\w+):\s+(\d+)\s*kB/.exec(line.trim());
      if (match) values[match[1]] = Number(match[2]) * 1024;
    });
  return { total: values.MemTotal || 0, available: values.MemAvailable || 0 };
}

/**
 * `journalctl --list-boots --no-pager`:
 *   -1 <32 hex> Fri 2026-11-13 09:40:00 UTC—Fri 2026-11-13 09:47:02 UTC
 *   0 <32 hex> Fri 2026-11-13 09:47:30 UTC—Fri 2026-11-13 10:02:11 UTC
 * The range is optional in some builds, and the dash can be an em dash or a
 * plain one, so both are accepted.
 */
function parseJournalBoots(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(-?\d+)\s+([0-9a-f]{32})\s*(.*)$/i.exec(line);
      if (!match) return null;
      const range = match[3] || '';
      const parts = range.split(/\s*[—–-]{1,2}\s*(?=\w{3}\s+\d{4})/);
      return {
        index: match[1],
        id: match[2].toLowerCase(),
        from: (parts[0] || '').trim() || null,
        to: (parts[1] || '').trim() || null,
        label: match[1] === '0' ? 'This boot' : match[1] === '-1' ? 'Previous boot' : `Boot ${match[1]}`,
      };
    })
    .filter(Boolean);
}

/** `df -Pk /`: the second line carries the numbers. */
function parseDf(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const row = lines.find((line) => /^\S+\s+\d+\s+\d+\s+\d+\s+\d+%/.test(line));
  if (!row) return null;
  const columns = row.split(/\s+/);
  return {
    filesystem: columns[0],
    total: Number(columns[1]) * 1024,
    used: Number(columns[2]) * 1024,
    available: Number(columns[3]) * 1024,
    percent: columns[4] || '',
    mount: columns[5] || '/',
  };
}

/** Listening sockets from `ss -ltn`, merged per port. */
function parseListeners(text) {
  const byPort = new Map();
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 4 || columns[0] !== 'LISTEN') return;
      const match = /^(.*):(\d{1,5})$/.exec(columns[3]);
      if (!match) return;
      const port = Number(match[2]);
      const address = match[1] || '*';
      const entry = byPort.get(port) || { port, addresses: [] };
      if (!entry.addresses.includes(address)) entry.addresses.push(address);
      byPort.set(port, entry);
    });
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/**
 * `ip -o addr show` — one interface, possibly several addresses per line.
 * and `ip -o link show` — which of those interfaces are up right now.
 * Combined here so the Network tab can show an address next to its state.
 */
function parseInterfaces(addrText, linkText) {
  const byName = new Map();
  const entry = (name) => {
    if (!byName.has(name)) byName.set(name, { name, addresses: [], state: '', mac: '', mtu: null });
    return byName.get(name);
  };

  String(linkText || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const head = /^\d+:\s+([^:@\s]+)[^>]*>/.exec(line);
      if (!head) return;
      const item = entry(head[1]);
      const flags = /<([^>]*)>/.exec(line);
      item.state = flags && /\bUP\b/.test(flags[1]) ? 'up' : 'down';
      const mac = /link\/ether\s+([0-9A-Fa-f:]{17})/.exec(line);
      if (mac) item.mac = mac[1].toLowerCase();
      const mtu = /\bmtu\s+(\d+)/.exec(line);
      if (mtu) item.mtu = Number(mtu[1]);
    });

  String(addrText || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const head = /^\d+:\s+([^:@\s]+)/.exec(line);
      if (!head) return;
      const family = /\b(inet6?)\s+([0-9A-Fa-f:.]+\/\d+)/.exec(line);
      if (!family) return entry(head[1]);
      const item = entry(head[1]);
      const address = `${family[1]} ${family[2]}`;
      if (!item.addresses.includes(address)) item.addresses.push(address);
      return undefined;
    });

  return [...byName.values()]
    .filter((item) => item.name !== 'lo' || item.addresses.length)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `resolvectl dns` — the servers each interface is actually using.
 *
 * The per-link lines are what a DHCP lease handed out, which is the value worth
 * copying when a card is switched from automatic to manual addressing. A
 * server scoped to a link (`fe80::1%ens18`) or a name (`1.1.1.1#lan`) is stored
 * as the plain address, because that is what netplan accepts.
 */
function parseResolveDns(text) {
  const result = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^Link\s+\d+\s+\(([^)]+)\):\s*(.*)$/.exec(line.trim());
      if (!match) return;
      result[match[1]] = match[2]
        .split(/\s+/)
        .map((server) => server.trim().replace(/[%#].*$/, ''))
        .filter(Boolean);
    });
  return result;
}

/** `cat /proc/net/dev` — cumulative bytes each interface has moved. */
function parseNetDev(text) {
  const result = {};
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^\s*([A-Za-z0-9_.@-]+):\s*(.+)$/.exec(line);
      if (!match) return;
      const columns = match[2].trim().split(/\s+/).map(Number);
      if (columns.length < 16 || columns.slice(0, 16).some((value) => !Number.isFinite(value))) return;
      result[match[1]] = { rxBytes: columns[0], txBytes: columns[8] };
    });
  return result;
}

/**
 * Bytes per second between two /proc/net/dev samples. A counter that went
 * backwards means the interface was reset, which is not a negative rate.
 */
function netRates(before, after, seconds = 1) {
  const span = Number(seconds) > 0 ? Number(seconds) : 1;
  const rates = {};
  for (const [name, now] of Object.entries(after || {})) {
    const then = (before || {})[name];
    if (!then) continue;
    rates[name] = {
      rxRate: Math.max(0, Math.round((now.rxBytes - then.rxBytes) / span)),
      txRate: Math.max(0, Math.round((now.txBytes - then.txBytes) / span)),
    };
  }
  return rates;
}

/** `ufw status` — active flag plus the rule table. */

function parseUfw(text) {
  const value = String(text || '');
  const installed = !/command not found|not installed|no such file/i.test(value);
  // `ufw status` needs root. Without it the answer is not "inactive", it is
  // "unknown", and the tab has to say so instead of inventing a firewall.
  const readable = /^Status:/im.test(value);
  const active = /^Status:\s*active/im.test(value);
  const rules = [];
  const lines = value.split(/\r?\n/);
  const separator = lines.findIndex((line) => /^-{2,}\s+-{2,}/.test(line.trim()));
  if (separator >= 0) {
    lines.slice(separator + 1).forEach((line) => {
      const match = /^(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT))?\s{2,}(.+)$/.exec(line.trim());
      if (!match) return;
      rules.push({
        to: match[1].trim(),
        action: match[2].toLowerCase() + (match[3] ? ` ${match[3].toLowerCase()}` : ''),
        from: match[4].trim(),
      });
    });
  }
  return { installed, readable, active, rules, raw: value.trim() };
}

/**
 * `systemctl list-units` plus `list-unit-files`: the first says what is running,
 * the second whether it starts at boot.
 */
function parseUnits(unitsText, filesText) {
  const boot = {};
  String(filesText || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const columns = line.trim().split(/\s+/);
      if (columns.length >= 2 && /\.service$/.test(columns[0])) boot[columns[0]] = columns[1];
    });

  const units = [];
  String(unitsText || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (/^UNIT\s+LOAD\s+ACTIVE\s+SUB/.test(trimmed)) return;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !/\.service$/.test(parts[0])) return;
      units.push({
        unit: parts[0],
        load: parts[1],
        active: parts[2],
        sub: parts[3],
        description: parts.slice(4).join(' '),
        enabled: boot[parts[0]] || 'unknown',
      });
    });
  return units;
}

/** `apt list --upgradable`. */
function parseUpgradable(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^Listing/.test(line) && line.includes('/'))
    .map((line) => {
      const match = /^(\S+)\/(\S+)\s+(\S+)\s+(\S+)/.exec(line);
      if (!match) return null;
      return { name: match[1], repo: match[2], version: match[3], arch: match[4] };
    })
    .filter(Boolean);
}

function dockerVersionFrom(text) {
  const match = /Docker version\s+([^,\s]+)/i.exec(String(text || ''));
  return match ? match[1] : null;
}

function composeVersionFrom(text) {
  const match = /Docker Compose version\s+(v[\d.]+|[\d.]+)/i.exec(String(text || ''));
  return match ? match[1] : null;
}

/** The whole `##` report from `system.overview()`, decoded. */
function parseOverview(report) {
  const part = sections(report);
  const memory = parseMeminfo(part.mem);
  const disk = parseDf(part.disk);
  const client = (part.dockerclient || '').trim();
  const daemon = (part.docker || '').trim();
  const composeText = (part.compose || '').trim();
  const load = (part.load || '')
    .split(/\s+/)
    .slice(0, 3)
    .map(Number)
    .filter((value) => Number.isFinite(value));

  const daemonVersion = /^\d+\.\d+/.test(daemon) ? daemon.split(/\s+/)[0] : null;
  // Installed, but the user cannot reach the socket: a docker group problem,
  // not a broken daemon and definitely not an SSH key problem.
  const permissionDenied = !daemonVersion && /permission denied/i.test(daemon) && /docker/i.test(daemon);

  return {
    os: parseOsRelease(part.os),
    hostname: (part.hostname || '').trim(),
    kernel: (part.kernel || '').trim(),
    cpus: Number((part.cpus || '0').trim()) || null,
    uptimeSeconds: Math.round(Number((part.uptime || '').split(/\s+/)[0]) || 0),
    load,
    memory: {
      total: memory.total,
      available: memory.available,
      used: Math.max(0, memory.total - memory.available),
    },
    disk,
    docker: {
      installed: !!dockerVersionFrom(client),
      client: dockerVersionFrom(client),
      daemon: daemonVersion,
      permissionDenied,
      // "Cannot connect to the Docker daemon" means installed but not running.
      error: daemonVersion ? null : daemon.split(/\r?\n/)[0] || null,
    },
    compose: {
      installed: !!composeVersionFrom(composeText),
      version: composeVersionFrom(composeText) || composeText.split(/\r?\n/)[0] || null,
    },
    sudo: /^yes$/m.test((part.sudo || '').trim()),
    firewall: parseUfw(part.ufw),
    listeners: parseListeners(part.listeners),
  };
}

/** `ls -la --time-style=long-iso`: type, mode, size, date, name (dirs first). */
function parseListing(text) {
  const entries = [];
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const match = /^([-dlbcps])(\S{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/.exec(line);
      if (!match) return;
      const raw = match[6];
      if (raw === '.' || raw === '..') return;
      const kind = match[1] === 'd' ? 'dir' : match[1] === '-' ? 'file' : match[1] === 'l' ? 'link' : 'other';
      const [name, target] = kind === 'link' ? raw.split(' -> ') : [raw, null];
      entries.push({
        name: name.trim(),
        kind,
        mode: match[1] + match[2],
        size: Number(match[3]) || 0,
        modified: `${match[4]} ${match[5]}`,
        target: target || null,
      });
    });

  return entries.sort((a, b) => {
    if ((a.kind === 'dir') !== (b.kind === 'dir')) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * System facts for the System tab: identity, OS, kernel, hardware, CPU, memory,
 * time zone and uptime, all from one ssh round trip.
 */
function parseSystemFacts(report) {
  const part = sections(report);
  const lines = (text) =>
    String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

  const osText = part.os || '';
  const osField = (key) => (new RegExp(`^${key}=(.*)$`, 'm').exec(osText) || [])[1] || null;

  const cpuLines = lines(part.cpuinfo);
  const modelLine = cpuLines.find((line) => /^model name/i.test(line)) || '';
  const cores = Number(cpuLines[cpuLines.length - 1]);
  const load = (lines(part.load)[0] || '').split(/\s+/).filter(Boolean).map(Number).slice(0, 3);

  return {
    hostname: lines(part.hostname)[0] || null,
    fqdn: lines(part.fqdn)[0] || null,
    os: { name: osField('PRETTY_NAME'), id: osField('ID'), version: osField('VERSION_ID') },
    kernel: lines(part.kernel)[0] || null,
    arch: lines(part.arch)[0] || null,
    hardware: lines(part.model).join(' ').trim() || null,
    cpu: { model: modelLine.split(':')[1] ? modelLine.split(':')[1].trim() : null, cores: Number.isFinite(cores) ? cores : null },
    memory: parseMeminfo(part.mem),
    timezone: lines(part.timezone)[0] || null,
    localTime: lines(part.time)[0] || null,
    ntp: lines(part.ntp)[0] === 'yes',
    uptimeSeconds: Number.parseFloat((part.uptime || '').split(/\s+/)[0]) || null,
    bootedAt: lines(part.boot)[0] || null,
    load,
    timezones: lines(part.timezones),
  };
}

/** `ps -eo pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,stat=,comm=,args=` one row per process. */
function parseProcesses(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        user: match[3],
        cpu: Number(match[4]),
        mem: Number(match[5]),
        rssKb: Number(match[6]),
        elapsed: match[7],
        state: match[8],
        name: match[9],
        command: match[10],
      };
    })
    .filter(Boolean);
}

module.exports = {
  parseResolveDns,
  sections,
  parseSystemFacts,
  parseProcesses,
  parseListing,
  parseOsRelease,
  parseMeminfo,
  parseDf,
  parseJournalBoots,
  parseListeners,
  parseInterfaces,
  parseNetDev,
  netRates,
  parseUfw,
  parseUnits,
  parseUpgradable,
  parseOverview,
  dockerVersionFrom,
  composeVersionFrom,
};
