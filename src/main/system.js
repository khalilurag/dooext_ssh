'use strict';

const ssh = require('./ssh');
const servers = require('./servers');
const parse = require('./lib/system-parse');
const netplan = require('./netplan');

/**
 * Server management over the same ssh connection the stack actions use: system
 * facts, systemd services, docker, the firewall, apt, and a console for
 * anything else.
 *
 * Privileged work runs as root either with the sudo password saved for that
 * server (fed to `sudo -S` on stdin, so it never shows up in a command line) or,
 * when none is saved, through `sudo -n` for hosts with NOPASSWD sudoers. Every
 * connection is batch mode, so a prompt can never be answered: an elevation that
 * needs a password comes back as a sentence saying how to provide one.
 */

const UNIT_RE = /^[A-Za-z0-9@._:+-]+\.service$/;
const SERVICE_ACTIONS = new Set(['start', 'stop', 'restart', 'reload', 'enable', 'disable']);
const PACKAGE_RE = /^[a-z0-9][a-z0-9+.-]{0,63}$/;
const PORT_RE = /^\d{1,5}(\/(tcp|udp))?$/;

function elevated(server, command, options = {}) {
  const password = server && server.id ? servers.sudoPassword(server.id) : null;
  if (password) return ssh.runSudo(server, command, { ...options, password });
  return ssh.run(server, `sudo -n sh -c ${ssh.shellQuote(command)}`, options);
}

/** Turn an elevation failure into the advice it actually needs. */
function elevationError(result) {
  const text = `${(result && result.stderr) || ''}${(result && result.stdout) || ''}`;
  if (/sorry, try again|incorrect password attempt/i.test(text)) {
    return 'sudo refused the saved password for this server — update it in Settings → Servers.';
  }
  if (/not in the sudoers|password is required|a terminal is required|no tty present|not allowed to run sudo|is not allowed/i.test(text)) {
    return 'This action needs root on the server and sudo wants a password. Save the sudo password for this server in Settings → Servers, or add a NOPASSWD sudoers entry.';
  }
  return ssh.describeFailure(result);
}

function failure(result) {
  return { ok: false, error: ssh.describeFailure(result) };
}

async function overview(server) {
  // A saved password cannot ride along in one script: sudo has to read it from
  // stdin, so those two answers come from their own ssh calls below.
  const password = server && server.id ? servers.sudoPassword(server.id) : null;
  const script = [
    "echo '##os'",
    'cat /etc/os-release 2>/dev/null',
    "echo '##hostname'",
    'hostname',
    "echo '##kernel'",
    'uname -r',
    "echo '##cpus'",
    'nproc',
    "echo '##uptime'",
    'cat /proc/uptime',
    "echo '##load'",
    'cat /proc/loadavg',
    "echo '##mem'",
    'head -5 /proc/meminfo',
    "echo '##disk'",
    'df -Pk / 2>/dev/null',
    "echo '##dockerclient'",
    'docker --version 2>&1',
    "echo '##docker'",
    `docker version --format '{{.Server.Version}}' 2>&1`,
    "echo '##compose'",
    'docker compose version 2>&1',
    "echo '##sudo'",
    password ? "echo 'deferred'" : 'sudo -n true 2>/dev/null && echo yes || echo no',
    "echo '##ufw'",
    password ? "echo 'deferred'" : 'sudo -n ufw status 2>&1',
    "echo '##listeners'",
    'ss -ltn 2>/dev/null',
  ].join('\n');

  const result = await ssh.run(server, script, { timeoutMs: 45000 });
  if (!result.stdout.trim()) return failure(result);

  const overview = parse.parseOverview(result.stdout);
  overview.sudoMode = overview.sudo ? 'nopasswd' : null;

  if (password) {
    const [probe, ufw] = await Promise.all([
      ssh.runSudo(server, 'true', { password, timeoutMs: 20000 }),
      ssh.runSudo(server, 'ufw status', { password, timeoutMs: 20000 }),
    ]);
    overview.sudo = probe.code === 0;
    overview.sudoMode = overview.sudo ? 'password' : null;
    if (probe.code !== 0) overview.sudoError = elevationError(probe);
    if (`${ufw.stdout}${ufw.stderr}`.trim()) overview.firewall = parse.parseUfw(`${ufw.stdout}${ufw.stderr}`);
  }

  return { ok: true, overview };
}

async function services(server) {
  const script = [
    "echo '##units'",
    'systemctl list-units --type=service --all --no-pager --no-legend --plain 2>/dev/null',
    "echo '##files'",
    'systemctl list-unit-files --type=service --no-pager --no-legend 2>/dev/null',
  ].join('\n');

  const result = await ssh.run(server, script, { timeoutMs: 45000 });
  if (!result.stdout.trim()) return failure(result);
  const parts = parse.sections(result.stdout);
  return { ok: true, units: parse.parseUnits(parts.units, parts.files) };
}

async function serviceAction(server, unit, action) {
  if (!UNIT_RE.test(String(unit || ''))) return { ok: false, error: 'That is not a systemd service name.' };
  if (!SERVICE_ACTIONS.has(action)) return { ok: false, error: 'Unknown service action.' };

  const result = await elevated(server, `systemctl ${action} ${unit}`, { timeoutMs: 90000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, unit, action };
}

async function serviceLogs(server, unit, lines = 200) {
  if (!UNIT_RE.test(String(unit || ''))) return { ok: false, error: 'That is not a systemd service name.' };
  const count = Math.min(2000, Math.max(1, Number(lines) || 200));

  const plain = await ssh.run(server, `journalctl -u ${unit} -n ${count} --no-pager 2>&1`, { timeoutMs: 45000 });
  const needsRoot = /insufficient permissions|not seeing messages|No journal files/i.test(plain.stdout);
  if (needsRoot || plain.code !== 0) {
    const lifted = await elevated(server, `journalctl -u ${unit} -n ${count} --no-pager`, { timeoutMs: 45000 });
    if (lifted.code === 0) return { ok: true, unit, text: lifted.stdout.trim() };
    return { ok: false, error: elevationError(lifted), text: lifted.stdout.trim() };
  }
  return { ok: true, unit, text: plain.stdout.trim() };
}

/* ---------------- journal ---------------- */

const JOURNAL_PRIORITIES = new Set(['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug']);
const UNIT_LOOSE_RE = /^[A-Za-z0-9@._:+-]{1,80}$/;

/**
 * The Logs tab: the journal as a whole, optionally narrowed to one unit, one
 * priority or one boot. A non-root user may only read part of the journal, so a
 * refusal is retried through sudo instead of being shown as "empty".
 */
const JOURNAL_SINCE = new Set(['15 min ago', '1 hour ago', '6 hours ago', '24 hours ago', '7 days ago']);

async function journal(server, { priority, unit, boot, lines, since } = {}) {
  const count = Math.min(2000, Math.max(1, Number(lines) || 300));

  const unitText = String(unit || '').trim();
  if (unitText && !UNIT_RE.test(unitText) && !UNIT_LOOSE_RE.test(unitText)) {
    return { ok: false, error: 'That is not a unit name — try docker, ssh or nginx.service.' };
  }

  const priorityText = String(priority || '').trim();
  if (priorityText && !JOURNAL_PRIORITIES.has(priorityText) && !/^[0-7]$/.test(priorityText)) {
    return { ok: false, error: 'Unknown journal priority.' };
  }

  const bootText = String(boot || '').trim();
  if (bootText && bootText !== '0' && !/^-?\d+$/.test(bootText) && !/^[0-9a-f]{32}$/i.test(bootText)) {
    return { ok: false, error: 'That is not a boot this journal knows.' };
  }

  // journalctl reads a clock expression, but only ever one this app chose:
  // dates typed by a user would be another thing to quote and validate.
  const sinceText = String(since || '').trim();
  if (sinceText && !JOURNAL_SINCE.has(sinceText)) {
    return { ok: false, error: 'Unknown time range.' };
  }

  const args = ['--no-pager', '-o', 'short-iso', '-n', String(count)];
  if (unitText) args.push('-u', unitText);
  if (priorityText) args.push('-p', priorityText);
  if (bootText) args.push('-b', bootText);
  if (sinceText) args.push('--since', sinceText);
  const command = `journalctl ${args.map((arg) => ssh.shellQuote(arg)).join(' ')} 2>&1`;

  const plain = await ssh.run(server, command, { timeoutMs: 60000 });
  const plainText = `${plain.stdout || ''}${plain.stderr || ''}`.trim();
  const needsRoot = /insufficient permissions|not seeing messages|no journal files|access denied|permission denied/i.test(plainText);

  let text = plainText;
  let root = false;
  if (plain.code !== 0 || needsRoot) {
    const lifted = await elevated(server, `journalctl ${args.map((arg) => ssh.shellQuote(arg)).join(' ')}`, { timeoutMs: 60000 });
    if (lifted.code === 0) {
      text = `${lifted.stdout || ''}${lifted.stderr || ''}`.trim();
      root = true;
    } else {
      return {
        ok: false,
        error: elevationError(lifted),
        text,
        boots: await journalBoots(server),
      };
    }
  }

  // "-- No entries --" is journalctl's way of saying the filter matched nothing.
  if (/^-- No entries --$/m.test(text)) text = '';
  return {
    ok: true,
    text,
    root,
    unit: unitText || null,
    priority: priorityText || null,
    boot: bootText || '0',
    since: sinceText || null,
    lines: count,
    boots: await journalBoots(server),
  };
}

/** The boot list for the selector, best effort: a failure only hides the menu. */
async function journalBoots(server) {
  const result = await ssh.run(server, 'journalctl --list-boots --no-pager 2>/dev/null', { timeoutMs: 30000 });
  if (result.code !== 0) return [];
  return parse.parseJournalBoots(result.stdout);
}

/**
 * A full Docker Engine install: the official apt repository, the compose
 * plugin, and the SSH user added to the docker group so the app can drive it
 * right away (each action opens a new session, so the group applies at once).
 */
async function installDocker(server, { onProgress = () => {} } = {}) {
  const user = server.user;
  const steps = [
    {
      label: 'Refreshing the apt package list',
      command: 'DEBIAN_FRONTEND=noninteractive apt-get update -qq',
    },
    {
      label: 'Installing the repository prerequisites',
      command: 'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl gnupg',
    },
    {
      label: "Adding Docker's signing key and repository",
      command: [
        '. /etc/os-release',
        'install -m 0755 -d /etc/apt/keyrings',
        'curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc',
        'chmod a+r /etc/apt/keyrings/docker.asc',
        'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list',
      ].join('\n'),
    },
    {
      label: 'Installing Docker Engine and the compose plugin',
      command: 'DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin',
    },
    {
      label: `Enabling docker and allowing ${user} to use it`,
      command: `usermod -aG docker ${user}\nsystemctl enable --now docker`,
    },
  ];

  for (const step of steps) {
    onProgress({ stage: 'docker-install', message: `${step.label}…` });
    // eslint-disable-next-line no-await-in-loop
    const result = await elevated(server, step.command, { timeoutMs: 900000 });
    if (result.code !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
      return { ok: false, error: `${step.label} failed: ${elevationError(result)}${detail ? ` [${detail}]` : ''}` };
    }
  }

  onProgress({ stage: 'docker-install', message: 'Checking the result…' });
  const check = await ssh.run(server, `docker version --format '{{.Server.Version}}' 2>&1`, { timeoutMs: 30000 });
  if (check.code !== 0) {
    return { ok: false, error: `Docker was installed but does not answer yet: ${ssh.describeFailure(check)}` };
  }
  return { ok: true, version: check.stdout.trim() };
}

async function network(server) {
  // The rule list needs root, and a saved password has to be fed to sudo on
  // stdin, so the firewall gets its own call instead of riding along in the
  // script — `sudo -n` in there would only ever answer "a password is required".
  //
  // Traffic is a rate, so it needs two samples: half a second apart, in its own
  // call, in parallel with everything else. Reading it later by hand would make
  // opening the tab cost that wait.
  const script = [
    "echo '##listeners'",
    'ss -ltn 2>/dev/null',
    "echo '##links'",
    'ip -o link show 2>/dev/null',
    "echo '##addr'",
    'ip -o addr show 2>/dev/null',
    // Only a card with a device behind it can be configured: bridges and veth
    // pairs belong to Docker, and netplan has no business owning them.
    "echo '##physical'",
    'for d in /sys/class/net/*; do [ -e "$d/device" ] && basename "$d"; done 2>/dev/null || true',
    // The servers a card is using now: what a switch to manual addressing
    // starts from, since a DHCP lease does not appear in any netplan file.
    "echo '##dns'",
    'resolvectl dns 2>/dev/null || true',
  ].join('\n');
  const trafficScript = [
    "echo '##net1'",
    'cat /proc/net/dev 2>/dev/null',
    'sleep 0.5',
    "echo '##net2'",
    'cat /proc/net/dev 2>/dev/null',
  ].join('\n');

  const [result, sample, firewall, plan] = await Promise.all([
    ssh.run(server, script, { timeoutMs: 30000 }),
    ssh.run(server, trafficScript, { timeoutMs: 30000 }),
    elevated(server, 'ufw status', { timeoutMs: 20000 }),
    netplan.read(server),
  ]);
  if (!result.stdout.trim() && result.code !== 0) return failure(result);

  const parts = parse.sections(result.stdout);
  const sampleParts = parse.sections(sample.stdout);
  const rates = parse.netRates(parse.parseNetDev(sampleParts.net1), parse.parseNetDev(sampleParts.net2), 0.5);
  const physical = new Set(
    String(parts.physical || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const dnsByIface = parse.parseResolveDns(parts.dns);
  const interfaces = parse.parseInterfaces(parts.addr, parts.links).map((item) => ({
    ...item,
    dns: dnsByIface[item.name] || [],
    physical: physical.has(item.name),
    rxRate: (rates[item.name] || {}).rxRate || 0,
    txRate: (rates[item.name] || {}).txRate || 0,
  }));

  return {
    ok: true,
    firewall: parse.parseUfw(`${firewall.stdout}${firewall.stderr}`),
    listeners: parse.parseListeners(parts.listeners),
    interfaces,
    netplan: plan,
  };
}

async function firewallRule(server, port, action) {
  const value = String(port || '').trim();
  if (!PORT_RE.test(value)) return { ok: false, error: 'Use a port like 8069, 8069/tcp or 53/udp.' };
  const number = Number(value.split('/')[0]);
  if (!number || number > 65535) return { ok: false, error: 'Ports run from 1 to 65535.' };
  if (!['allow', 'deny', 'delete'].includes(action)) return { ok: false, error: 'Unknown firewall action.' };

  const command = action === 'delete' ? `ufw delete allow ${value}` : `ufw ${action} ${value}`;
  const result = await elevated(server, command, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };

  const after = await network(server);
  return { ok: true, firewall: after.firewall, listeners: after.listeners, message: result.stdout.trim() };
}

/**
 * Turn ufw on or off. Enabling is the risky direction — a default deny policy
 * with no rule for the SSH port would cut the connection that asked for it — so
 * the SSH port is allowed first, which ufw reports as "Skipping adding existing
 * rule" when it is already covered.
 */
async function firewallToggle(server, enabled) {
  if (typeof enabled !== 'boolean') return { ok: false, error: 'Say whether to enable or disable the firewall.' };

  const sshPort = Number(server && server.port) || 22;
  let note = '';

  if (enabled) {
    const guard = await elevated(server, `ufw allow ${sshPort}/tcp`, { timeoutMs: 30000 });
    if (guard.code !== 0) return { ok: false, error: elevationError(guard) };
    if (!/skipping|existing/i.test(`${guard.stdout}${guard.stderr}`)) note = `Allowed SSH on ${sshPort}/tcp first, so enabling cannot cut your own connection. `;
  }

  const result = await elevated(server, enabled ? 'ufw --force enable' : 'ufw disable', { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };

  const after = await network(server);
  const said = `${result.stdout}${result.stderr}`.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { ok: true, firewall: after.firewall, listeners: after.listeners, message: `${note}${said}`.trim() };
}

async function packages(server) {
  const result = await ssh.run(server, 'apt list --upgradable 2>/dev/null', { timeoutMs: 60000 });
  if (result.code !== 0 && !result.stdout.trim()) return failure(result);
  return { ok: true, upgradable: parse.parseUpgradable(result.stdout) };
}

async function installPackage(server, name, { onProgress = () => {} } = {}) {
  const value = String(name || '').trim();
  if (!PACKAGE_RE.test(value)) return { ok: false, error: 'That does not look like a package name.' };

  onProgress({ stage: 'apt', message: `Installing ${value}…` });
  const result = await elevated(server, `DEBIAN_FRONTEND=noninteractive apt-get install -y ${value}`, { timeoutMs: 900000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result), output: `${result.stdout}${result.stderr}`.trim() };
  return { ok: true, name: value, output: result.stdout.trim() };
}

async function updateAll(server, { onProgress = () => {} } = {}) {
  onProgress({ stage: 'apt', message: 'apt-get update…' });
  const refreshed = await elevated(server, 'DEBIAN_FRONTEND=noninteractive apt-get update -qq', { timeoutMs: 600000 });
  if (refreshed.code !== 0) return { ok: false, error: elevationError(refreshed) };

  onProgress({ stage: 'apt', message: 'Upgrading the installed packages…' });
  const upgraded = await elevated(
    server,
    'DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold upgrade',
    { timeoutMs: 1800000 },
  );
  if (upgraded.code !== 0) return { ok: false, error: elevationError(upgraded), output: `${upgraded.stdout}${upgraded.stderr}`.trim() };
  return { ok: true, output: upgraded.stdout.trim() };
}

/**
 * The console: whatever the user types, run verbatim. It is their server and
 * their ssh key, so no allow-list — but `sudo` is explicit rather than implicit.
 */
async function run(server, command, { sudo = false } = {}) {
  const text = String(command || '').trim();
  if (!text) return { ok: false, error: 'Type a command first.' };

  const result = sudo ? await elevated(server, text, { timeoutMs: 180000 }) : await ssh.run(server, text, { timeoutMs: 180000 });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trimEnd();
  if (result.code === 0) return { ok: true, code: 0, output, error: null };
  return {
    ok: false,
    code: result.code,
    output,
    error: sudo ? elevationError(result) : output.split(/\r?\n/).filter(Boolean).slice(-1)[0] || `Exit code ${result.code}.`,
  };
}

/* ---------------- system facts, power and processes ---------------- */

const HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const TZ_RE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){1,2}$/;
const PROCESS_SIGNALS = new Set(['TERM', 'KILL']);

/** Everything the System tab shows, in one ssh round trip. */
async function systemFacts(server) {
  const script = [
    "echo '##hostname'",
    'hostname',
    "echo '##fqdn'",
    'hostname -f 2>/dev/null',
    "echo '##os'",
    'cat /etc/os-release 2>/dev/null',
    "echo '##kernel'",
    'uname -r',
    "echo '##arch'",
    'uname -m',
    "echo '##model'",
    'cat /sys/devices/virtual/dmi/id/sys_vendor 2>/dev/null; cat /sys/devices/virtual/dmi/id/product_name 2>/dev/null',
    "echo '##cpuinfo'",
    "grep -m1 'model name' /proc/cpuinfo; grep -c '^processor' /proc/cpuinfo",
    "echo '##mem'",
    'head -3 /proc/meminfo',
    "echo '##timezone'",
    'timedatectl show --property=Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null',
    "echo '##time'",
    'date -Is',
    "echo '##ntp'",
    'timedatectl show --property=NTP --value 2>/dev/null',
    "echo '##uptime'",
    'cat /proc/uptime',
    "echo '##boot'",
    'uptime -s 2>/dev/null',
    "echo '##load'",
    'cat /proc/loadavg',
    "echo '##timezones'",
    'timedatectl list-timezones 2>/dev/null',
  ].join('\n');

  const result = await ssh.run(server, script, { timeoutMs: 45000 });
  if (!result.stdout.trim()) return failure(result);
  return { ok: true, facts: parse.parseSystemFacts(result.stdout) };
}

/** Rename the host. Validated first: systemd accepts far less than people expect. */
async function setHostname(server, hostname) {
  const value = String(hostname || '').trim();
  if (!HOSTNAME_RE.test(value)) {
    return { ok: false, error: 'A hostname may only contain letters, digits and inner hyphens (1-63 characters).' };
  }
  const result = await elevated(server, `hostnamectl set-hostname ${ssh.shellQuote(value)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, hostname: value };
}

/** Change the time zone, but only to a zone this server actually ships. */
async function setTimezone(server, zone) {
  const value = String(zone || '').trim();
  if (!TZ_RE.test(value)) return { ok: false, error: 'Pick a time zone such as Europe/Berlin.' };

  const exists = await ssh.run(server, `test -f ${ssh.shellQuote(`/usr/share/zoneinfo/${value}`)} && echo yes || echo no`, {
    timeoutMs: 20000,
  });
  if (!exists.stdout.includes('yes')) return { ok: false, error: `${value} is not a time zone on this server.` };

  const result = await elevated(server, `timedatectl set-timezone ${ssh.shellQuote(value)}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, timezone: value };
}

/** Reboot or power off. The connection dying is the success case here. */
async function power(server, action) {
  if (action !== 'reboot' && action !== 'shutdown') return { ok: false, error: 'Unknown power action.' };
  const result = await elevated(server, action === 'reboot' ? 'systemctl reboot' : 'systemctl poweroff', { timeoutMs: 25000 });
  const text = `${result.stdout || ''}${result.stderr || ''}`;
  if (result.code === 0 || /connection to .* closed|closed by remote host|broken pipe|connection reset/i.test(text)) {
    return { ok: true, action };
  }
  return { ok: false, error: elevationError(result) };
}

/** The busiest processes on the server (top 400 by CPU). */
async function processes(server) {
  const script = [
    "echo '##proc'",
    'ps -eo pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,stat=,comm=,args= --sort=-pcpu 2>/dev/null | head -400',
    "echo '##count'",
    'ps -e --no-headers 2>/dev/null | wc -l',
    "echo '##load'",
    'cat /proc/loadavg',
  ].join('\n');

  const result = await ssh.run(server, script, { timeoutMs: 45000 });
  if (!result.stdout.trim()) return failure(result);
  const parts = parse.sections(result.stdout);
  return {
    ok: true,
    processes: parse.parseProcesses(parts.proc),
    total: Number((parts.count || '').trim()) || null,
    load: (parts.load || '').trim().split(/\s+/).filter(Boolean).slice(0, 3),
  };
}

/** Send SIGTERM or SIGKILL to one process. */
async function signalProcess(server, pid, signal) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target < 2) return { ok: false, error: 'That is not a process id.' };
  if (!PROCESS_SIGNALS.has(signal)) return { ok: false, error: 'Only TERM and KILL are supported.' };

  const result = await elevated(server, `kill -${signal} ${target}`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: elevationError(result) };
  return { ok: true, pid: target, signal };
}

module.exports = {
  elevated,
  elevationError,
  overview,
  systemFacts,
  setHostname,
  setTimezone,
  power,
  processes,
  signalProcess,
  services,
  serviceAction,
  serviceLogs,
  journal,
  installDocker,
  network,
  firewallRule,
  firewallToggle,
  packages,
  installPackage,
  updateAll,
  run,
};
