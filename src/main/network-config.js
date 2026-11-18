'use strict';

/**
 * Configuring one network card: netplan writes what survives a reboot, `ip link`
 * flips the up/down switch that does not.
 *
 * An apply can cut the very SSH connection that asked for it, which is exactly
 * why this goes through netplan.apply: the old file is put back by a systemd
 * timer after three minutes unless the change is kept.
 */

const ssh = require('./ssh');
const netplan = require('./netplan');
const pure = require('./lib/network-config');

function lastLine(result) {
  return `${result.stdout || ''}${result.stderr || ''}`
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
}

/** Write the interface's own netplan file and apply it with the revert armed. */
async function apply(server, payload) {
  const data = payload || {};
  const built = pure.buildInterfaceConfig({ ...(data.form || {}), iface: data.iface || (data.form || {}).iface });
  if (!built.ok) return built;

  const result = await netplan.apply(server, { file: built.file, content: built.content });
  if (!result.ok) return result;

  return {
    ok: true,
    file: built.file,
    content: built.content,
    notes: built.notes || [],
    revertPending: result.revertPending,
    revertSeconds: result.revertSeconds,
    message: [result.message, ...(built.notes || [])].filter(Boolean).join(' '),
  };
}

/**
 * Bring an interface up or down now.
 *
 * Down is refused for the card this app's connection leaves through: it would
 * answer with a dropped session instead of a sentence, and there is no way back
 * in once it is done. Anything else — a spare NIC, a second port — is fair game.
 */
async function setLink(server, payload) {
  const data = payload || {};
  const iface = String(data.iface || '').trim();
  const up = data.up;

  if (!pure.isInterfaceName(iface)) return { ok: false, error: 'Choose an interface from the list.' };
  if (typeof up !== 'boolean') return { ok: false, error: 'Say whether the interface goes up or down.' };

  if (!up) {
    const [route, addrs] = await Promise.all([
      ssh.run(server, 'ip route show default', { timeoutMs: 20000 }),
      ssh.run(server, `ip -o -4 addr show dev ${iface} 2>/dev/null`, { timeoutMs: 20000 }),
    ]);
    const uplink = pure.defaultRouteInterface(route.stdout);
    if (uplink === iface) {
      return {
        ok: false,
        error: `${iface} carries this server's default route — bringing it down would cut the connection you are using.`,
      };
    }
    const host = String((server && server.host) || '').split('/')[0];
    if (host && String(addrs.stdout || '').includes(` ${host}`)) {
      return {
        ok: false,
        error: `${iface} holds ${host}, the address this app is connected to — bringing it down would cut you off.`,
      };
    }
  }

  const result = await netplan.elevated(server, `ip link set dev ${iface} ${up ? 'up' : 'down'}`, { timeoutMs: 30000 });
  if (result.code !== 0) {
    const said = lastLine(result);
    return { ok: false, error: `Could not bring ${iface} ${up ? 'up' : 'down'}: ${said || 'ip link refused'}` };
  }

  const after = await ssh.run(server, `ip -o link show dev ${iface} 2>/dev/null`, { timeoutMs: 20000 });
  const state = /<[^>]*\bUP\b[^>]*>/.test(after.stdout) ? 'up' : 'down';
  return {
    ok: true,
    iface,
    state,
    message: up
      ? `${iface} is up.`
      : `${iface} is down — that lasts until the next reboot or netplan apply.`,
  };
}

module.exports = { apply, setLink };
