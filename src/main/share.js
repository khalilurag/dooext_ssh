'use strict';

const ssh = require('./ssh');
const parse = require('./lib/system-parse');
const dockerApi = require('./docker-api');
const system = require('./system');

/**
 * Sharing one Odoo site with other people.
 *
 * The stacks this app creates publish their web port on 127.0.0.1, which is the
 * safe default: nothing is reachable from the network, and the app reaches the
 * site through the server. A link to `http://server:9000` only starts working
 * for other people once that port is published on all interfaces, so "share"
 * here means exactly that: change the compose port mapping, bring the project
 * back up, and report the address others can use.
 *
 * Only the web port is touched. The database keeps its loopback binding, the
 * compose file is backed up before the edit, and the mapping is put back by
 * unshare.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
// Ports a browser can open. A published 5432 is a database, not a link to share.
const WEB_PORTS = new Set([80, 443, 3000, 8000, 8069, 8070, 8080, 8081, 8443, 9000, 9001]);
const BACKUP_SUFFIX = '.dooext-backup';

function isLoopback(hostIp) {
  return LOOPBACK.has(String(hostIp || '').trim());
}

/** The published port this container would be shared on: its web port. */
function webPortOf(ports) {
  const list = (ports || []).filter((port) => port && port.hostPort);
  return (
    list.find((port) => port.type === 'tcp' && WEB_PORTS.has(port.containerPort)) ||
    list.find((port) => port.type === 'tcp') ||
    list[0] ||
    null
  );
}

function addressOf(value) {
  // "inet 192.168.101.133/23" → "192.168.101.133"
  const text = String(value || '').replace(/^inet6?\s+/, '');
  return text.split('/')[0];
}

async function info(server, container) {
  const detail = await dockerApi.inspect(server, container);
  if (!detail.ok) return detail;
  const data = detail.detail;
  const web = webPortOf(data.published || []);
  if (!web) return { ok: false, error: 'This container publishes no port, so there is nothing to link to.' };
  const { hostIp, hostPort, containerPort } = web;

  const script = [
    "echo '##addr'",
    'ip -o -4 addr show 2>/dev/null',
    "echo '##listen'",
    `ss -ltn 2>/dev/null | grep -E ':${hostPort}[[:space:]]' || true`,
    "echo '##file'",
    data.composeFile ? `test -f ${ssh.shellQuote(data.composeFile)} && echo yes || echo no` : 'echo no',
    "echo '##backup'",
    data.composeFile ? `test -f ${ssh.shellQuote(data.composeFile + BACKUP_SUFFIX)} && echo yes || echo no` : 'echo no',
  ].join('\n');
  const result = await ssh.run(server, script, { timeoutMs: 30000 });
  const parts = parse.sections(result.stdout);

  const addresses = parse
    .parseInterfaces(parts.addr, '')
    .flatMap((item) => item.addresses)
    .map(addressOf)
    .filter((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value) && !value.startsWith('127.'));

  // The address other people should use: the one this app was told to dial when
  // that is an address at all, otherwise the machine's first real IPv4.
  const dialed = String(server.host || '').trim();
  const host = /^\d+\.\d+\.\d+\.\d+$/.test(dialed) ? dialed : addresses[0] || dialed;

  let firewall = { installed: false, active: false, readable: false, allowed: false };
  const lifted = await system.elevated(server, 'ufw status', { timeoutMs: 20000 });
  const parsedUfw = parse.parseUfw(`${lifted.stdout}${lifted.stderr}`);
  if (parsedUfw.readable) {
    firewall = {
      installed: parsedUfw.installed,
      active: parsedUfw.active,
      readable: true,
      allowed: parsedUfw.rules.some((rule) => String(rule.to).startsWith(String(hostPort))),
    };
  }

  return {
    ok: true,
    share: {
      container: data.name,
      hostPort,
      hostIp,
      containerPort,
      shared: !isLoopback(hostIp),
      // A loopback binding has no address anyone else can open, so it gets no
      // link: the panel offers the loopback path and the publish button instead.
      localUrl: `http://127.0.0.1:${hostPort}`,
      canUnshare: String(parts.backup || '').trim() === 'yes',
      composeFile: data.composeFile || null,
      composeReady: String(parts.file || '').trim() === 'yes',
      listening: String(parts.listen || '').trim(),
      host,
      addresses,
      url: isLoopback(hostIp) ? null : `http://${host}:${hostPort}`,
      firewall,
      restartPolicy: data.restartPolicy,
    },
  };
}

/**
 * Publish the web port on every interface.
 *
 * Touches exactly one line of the compose file — the mapping whose container
 * port is this site's web port — after a backup copy is written, then lets
 * compose recreate the web container. The database mapping is never touched.
 */
async function publish(server, container) {
  const current = await info(server, container);
  if (!current.ok) return current;
  const share = current.share;
  if (share.shared) return { ok: true, share, notes: ['It was already shared on the network.'] };
  if (!share.composeReady) {
    return {
      ok: false,
      error:
        'This container was not started from a compose file this app can read, so its port mapping cannot be changed without recreating it by hand.',
    };
  }

  const read = await ssh.run(server, `cat ${ssh.shellQuote(share.composeFile)}`, { timeoutMs: 30000 });
  if (read.code !== 0) return { ok: false, error: ssh.describeFailure(read) };

  const pattern = new RegExp(`(^\\s*-\\s*['"]?)127\\.0\\.0\\.1:${share.hostPort}:${share.containerPort}(['"]?\\s*$)`, 'm');
  if (!pattern.test(read.stdout)) {
    return {
      ok: false,
      error: `The compose file no longer publishes ${share.hostPort}:${share.containerPort} on 127.0.0.1. Open it in the Files tab and change that line by hand.`,
    };
  }
  const text = read.stdout.replace(pattern, `$1${share.hostPort}:${share.containerPort}$2`);

  const write = [
    `test -f ${ssh.shellQuote(share.composeFile + BACKUP_SUFFIX)} || cp ${ssh.shellQuote(share.composeFile)} ${ssh.shellQuote(
      share.composeFile + BACKUP_SUFFIX,
    )}`,
  ].join('\n');
  const backed = await ssh.run(server, write, { timeoutMs: 30000 });
  if (backed.code !== 0) return { ok: false, error: `Could not back up the compose file: ${ssh.describeFailure(backed)}` };

  const written = await ssh.runInput(server, `cat > ${ssh.shellQuote(share.composeFile)}`, text, { timeoutMs: 30000 });
  if (written.code !== 0) return { ok: false, error: `Could not write the compose file: ${ssh.describeFailure(written)}` };

  const up = await ssh.run(
    server,
    `cd ${ssh.shellQuote(share.composeFile.replace(/\/[^/]+$/, ''))} && docker compose up -d 2>&1`,
    { timeoutMs: 180000 },
  );
  if (up.code !== 0) {
    // Put the file back so a failed start does not leave a half-edited project.
    await ssh.run(
      server,
      `cp ${ssh.shellQuote(share.composeFile + BACKUP_SUFFIX)} ${ssh.shellQuote(share.composeFile)} && cd ${ssh.shellQuote(
        share.composeFile.replace(/\/[^/]+$/, ''),
      )} && docker compose up -d`,
      { timeoutMs: 180000 },
    );
    return { ok: false, error: `Docker could not restart the project: ${ssh.describeFailure(up)}` };
  }

  const notes = [];
  if (share.firewall.readable && share.firewall.active && !share.firewall.allowed) {
    const rule = await system.firewallRule(server, `${share.hostPort}/tcp`, 'allow');
    notes.push(rule.ok ? `Opened ${share.hostPort}/tcp in ufw for the network.` : `ufw would not open the port: ${rule.error}`);
  }

  // The container is recreated, so wait for the new publishing to show up.
  let after = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    after = await info(server, container);
    if (after.ok && after.share.shared) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!after.ok || !after.share.shared) {
    return { ok: false, error: 'The compose file was changed but the container still answers on 127.0.0.1 only. Check the docker output in the Console tab.' };
  }
  return { ok: true, share: after.share, notes };
}

/** Put the loopback binding back, the way it was before sharing. */
async function unshare(server, container) {
  const current = await info(server, container);
  if (!current.ok) return current;
  const share = current.share;
  if (!share.shared) return { ok: true, share, notes: ['It was not shared.'] };
  if (!share.composeReady) return { ok: false, error: 'The compose file for this container could not be read.' };

  const read = await ssh.run(server, `cat ${ssh.shellQuote(share.composeFile)}`, { timeoutMs: 30000 });
  if (read.code !== 0) return { ok: false, error: ssh.describeFailure(read) };

  const pattern = new RegExp(`(^\\s*-\\s*['"]?)(?:0\\.0\\.0\\.0:)?${share.hostPort}:${share.containerPort}(['"]?\\s*$)`, 'm');
  if (!pattern.test(read.stdout)) {
    return { ok: false, error: 'The compose file does not show this port as published, so there is nothing to put back.' };
  }
  const text = read.stdout.replace(pattern, `$1127.0.0.1:${share.hostPort}:${share.containerPort}$2`);

  const written = await ssh.runInput(server, `cat > ${ssh.shellQuote(share.composeFile)}`, text, { timeoutMs: 30000 });
  if (written.code !== 0) return { ok: false, error: `Could not write the compose file: ${ssh.describeFailure(written)}` };

  const up = await ssh.run(
    server,
    `cd ${ssh.shellQuote(share.composeFile.replace(/\/[^/]+$/, ''))} && docker compose up -d 2>&1`,
    { timeoutMs: 180000 },
  );
  if (up.code !== 0) return { ok: false, error: `Docker could not restart the project: ${ssh.describeFailure(up)}` };

  const notes = [];
  if (share.firewall.readable && share.firewall.active && share.firewall.allowed) {
    const rule = await system.firewallRule(server, `${share.hostPort}/tcp`, 'delete');
    if (rule.ok) notes.push(`Closed ${share.hostPort}/tcp again in ufw.`);
  }

  let after = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    after = await info(server, container);
    if (after.ok && !after.share.shared) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!after.ok) return after;
  return { ok: true, share: after.share, notes };
}

/** Open the port in ufw (the share panel's own button). */
async function allowPort(server, port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return { ok: false, error: 'That is not a port number.' };
  return system.firewallRule(server, `${value}/tcp`, 'allow');
}

module.exports = { info, publish, unshare, allowPort, webPortOf, isLoopback };
