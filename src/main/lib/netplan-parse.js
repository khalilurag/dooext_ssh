'use strict';

/**
 * Reading and sanity-checking the server's own addressing. netplan decides what
 * address a machine has on boot, so everything here is about showing the truth
 * before anything is written, and refusing the edits that would break YAML.
 */

// Addresses on bridges and container interfaces belong to docker, not to the
// machine's own connection, so they are left out of the server's address list.
const VIRTUAL = /^(lo|docker\d*|br-|veth|virbr|vnet)/;

/** `ip -4 -o addr show` lines: the machine's own IPv4 addresses. */
function parseAddresses(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^\d+:\s+(\S+)\s+inet\s+(\S+)\s*(.*)$/.exec(line);
      if (!match) return null;
      const iface = match[1].split('@')[0];
      if (VIRTUAL.test(iface)) return null;
      const [address, prefix] = match[2].split('/');
      return {
        iface,
        address,
        prefix: Number(prefix) || null,
        cidr: match[2],
        dynamic: /\bdy(namic)?\b/i.test(match[3]),
      };
    })
    .filter(Boolean);
}

/** `ip route show default`: where traffic leaves and through which gateway. */
function parseDefaultRoute(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^default\s+via\s+(\S+)(?:\s+dev\s+(\S+))?/.exec(line.trim());
    if (match) return { gateway: match[1], iface: match[2] || null };
  }
  return null;
}

/**
 * The checks worth doing before a file is written: the two lines netplan needs,
 * no tabs (YAML rejects them), and a size that is not a paste accident.
 */
function validateConfig(text) {
  const value = String(text || '');
  if (!value.trim()) return { ok: false, error: 'The configuration is empty.' };
  if (value.length > 20000) return { ok: false, error: 'That is too long for a netplan file.' };
  if (!/^network:\s*$/m.test(value)) return { ok: false, error: 'A netplan file starts with a "network:" line.' };
  if (!/^\s+version:\s*\d+/m.test(value)) return { ok: false, error: 'It needs a "version: 2" line under network.' };
  if (/\t/.test(value)) return { ok: false, error: 'Use spaces, not tabs — YAML does not accept tabs.' };
  return { ok: true };
}

/**
 * The netplan files as one picture of the machine's interfaces.
 *
 * netplan layers its files: a later file wins key by key, so 60-x.yaml can
 * change only the DNS of an interface that 50-cloud-init.yaml still configures.
 * This merges the files the same way, and remembers which file supplied each
 * entry so the interface form can say where its values came from.
 */
function mergeNetplan(entries) {
  const result = { ethernets: {}, errors: [] };
  (entries || []).forEach((entry) => {
    if (!entry) return;
    if (entry.error) {
      result.errors.push(`${entry.path}: ${entry.error}`);
      return;
    }
    const network = (entry.data && entry.data.network) || {};
    const ethernets = network.ethernets || {};
    Object.keys(ethernets).forEach((name) => {
      const value = ethernets[name] || {};
      const current = result.ethernets[name] || {};
      const next = { ...current, ...value };
      // Nested mappings merge the way netplan merges them; lists are replaced.
      ['nameservers', 'match'].forEach((key) => {
        if (current[key] || value[key]) next[key] = { ...(current[key] || {}), ...(value[key] || {}) };
      });
      next.source = entry.path;
      result.ethernets[name] = next;
    });
    if (network.version) result.version = network.version;
  });
  return result;
}

module.exports = { parseAddresses, parseDefaultRoute, validateConfig, mergeNetplan };
