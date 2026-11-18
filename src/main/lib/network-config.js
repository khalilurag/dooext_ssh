'use strict';

/**
 * Turning a form into a netplan file, and refusing the forms that would leave a
 * machine unreachable.
 *
 * Everything here is pure: the same functions run in the unit tests, in the
 * renderer's pre-fill and in the main process before a file is written. A reboot
 * is when a bad netplan file really bites, so the checks are deliberately
 * strict about addresses, prefixes and gateway families.
 */

// An interface name has to be safe to put on a command line and in YAML.
const IFACE_RE = /^[A-Za-z0-9_.:@-]{1,32}$/;
// ifnames are capped at 15 characters by the kernel.
const NAME_RE = /^[A-Za-z0-9_.-]{1,15}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_RE = /^[0-9A-Fa-f:.]+$/;
const DOMAIN_RE = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const FILE_RE = /^\/etc\/netplan\/[A-Za-z0-9._-]+\.yaml$/;

const METHODS4 = ['dhcp', 'static', 'off'];
const METHODS6 = ['auto', 'static', 'off'];

function isIpv4(value) {
  const match = IPV4_RE.exec(String(value || '').trim());
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255);
}

function isIpv6(value) {
  const text = String(value || '').trim();
  if (!text || !IPV6_RE.test(text)) return false;
  // One "::" at most, and never more than eight groups.
  const doubles = text.split('::').length - 1;
  if (doubles > 1) return false;
  const groups = text.split(':').filter((part) => part !== '');
  return groups.length <= 8 && groups.every((part) => /^[0-9A-Fa-f]{1,4}$/.test(part));
}

function isInterfaceName(value) {
  return IFACE_RE.test(String(value || '').trim());
}

function isRename(value) {
  return NAME_RE.test(String(value || '').trim());
}

function familyOf(value) {
  if (isIpv4(value)) return 'inet';
  if (isIpv6(value)) return 'inet6';
  return null;
}

/** `192.168.1.5/23` → `{address, prefix}`; null when it is not an address. */
function splitCidr(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const [address, prefix] = text.split('/');
  const family = familyOf(address);
  if (!family) return null;
  const number = prefix == null ? (family === 'inet' ? 32 : 64) : Number(prefix);
  const max = family === 'inet' ? 32 : 128;
  if (!Number.isInteger(number) || number < 0 || number > max) return null;
  return { address, prefix: number, family };
}

function listOf(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** The form the renderer sent, with every field in the shape the writer wants. */
function normalizeForm(form) {
  const data = form || {};
  const ipv4 = METHODS4.includes(data.ipv4) ? data.ipv4 : 'dhcp';
  const ipv6 = METHODS6.includes(data.ipv6) ? data.ipv6 : 'off';
  const mtu = String(data.mtu == null ? '' : data.mtu).trim();
  return {
    iface: String(data.iface || '').trim(),
    mac: String(data.mac || '').trim().toLowerCase(),
    renameTo: String(data.renameTo || '').trim(),
    ipv4,
    address4: String(data.address4 || '').trim(),
    prefix4: String(data.prefix4 == null ? '' : data.prefix4).trim(),
    gateway4: String(data.gateway4 || '').trim(),
    ipv6,
    address6: String(data.address6 || '').trim(),
    prefix6: String(data.prefix6 == null ? '' : data.prefix6).trim(),
    gateway6: String(data.gateway6 || '').trim(),
    dns: listOf(data.dns).slice(0, 8),
    search: listOf(data.search).slice(0, 8),
    mtu: mtu === '' || mtu === 'auto' ? '' : mtu,
  };
}

/**
 * The reasons a configuration would be refused, in the order a person fills the
 * form in. The first one is enough: the modal shows that sentence.
 */
function validateForm(form) {
  const data = normalizeForm(form);
  const fail = (error) => ({ ok: false, error });

  if (!isInterfaceName(data.iface)) return fail(`“${data.iface || 'that'}” is not a network interface name.`);
  if (data.renameTo) {
    if (!isRename(data.renameTo)) return fail('A new interface name is 1–15 letters, digits, dots, dashes or underscores.');
    if (data.renameTo === data.iface) return fail('That is already the interface’s name.');
    if (!data.mac) return fail('Renaming needs the interface’s MAC address, which this server did not report.');
  }

  if (data.ipv4 === 'static') {
    if (!data.address4) return fail('A manual IPv4 address is required.');
    if (!isIpv4(data.address4)) return fail(`“${data.address4}” is not an IPv4 address.`);
    if (!data.prefix4) return fail('A manual IPv4 address needs a prefix, like 24.');
    const prefix = Number(data.prefix4);
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return fail('An IPv4 prefix runs from 1 to 32.');
    if (data.gateway4 && !isIpv4(data.gateway4)) return fail(`“${data.gateway4}” is not an IPv4 gateway.`);
  } else if (data.gateway4 && !isIpv4(data.gateway4)) {
    return fail(`“${data.gateway4}” is not an IPv4 gateway.`);
  }

  if (data.ipv6 === 'static') {
    if (!data.address6) return fail('A manual IPv6 address is required.');
    if (!isIpv6(data.address6)) return fail(`“${data.address6}” is not an IPv6 address.`);
    const prefix = data.prefix6 ? Number(data.prefix6) : 64;
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 128) return fail('An IPv6 prefix runs from 1 to 128.');
    if (data.gateway6 && !isIpv6(data.gateway6)) return fail(`“${data.gateway6}” is not an IPv6 gateway.`);
  } else if (data.gateway6 && !isIpv6(data.gateway6)) {
    return fail(`“${data.gateway6}” is not an IPv6 gateway.`);
  }
  if (data.gateway6 && data.ipv6 === 'off') return fail('An IPv6 gateway needs IPv6 turned on.');

  const badDns = data.dns.find((server) => !familyOf(server));
  if (badDns) return fail(`“${badDns}” is not a DNS server address — they are IP addresses, one per line.`);
  const badDomain = data.search.find((domain) => !DOMAIN_RE.test(domain));
  if (badDomain) return fail(`“${badDomain}” is not a search domain.`);

  if (data.mtu) {
    const mtu = Number(data.mtu);
    if (!Number.isInteger(mtu) || mtu < 68 || mtu > 9000) return fail('An MTU is a whole number from 68 to 9000.');
  }

  return { ok: true, form: data };
}

/** One file per interface, so an edit never rewrites the file cloud-init owns. */
function fileFor(iface) {
  const file = `/etc/netplan/90-dooext-${String(iface || '').trim()}.yaml`;
  return FILE_RE.test(file) ? file : null;
}

function quote(value) {
  return `"${String(value).replace(/"/g, '')}"`;
}

/**
 * The netplan file for one interface. Only the keys this form owns are written;
 * anything else the machine had (routes to other networks, bonds, `optional`)
 * stays in the files netplan already reads.
 */
function buildInterfaceConfig(form) {
  const checked = validateForm(form);
  if (!checked.ok) return checked;
  const data = checked.form;
  const file = fileFor(data.iface);
  if (!file) return { ok: false, error: 'That interface name cannot be used in a netplan file name.' };

  const lines = ['network:', '  version: 2', '  ethernets:', `    ${data.iface}:`];
  const notes = [];

  if (data.mac) {
    lines.push('      match:', `        macaddress: ${quote(data.mac)}`);
  }
  if (data.renameTo) {
    // The old name stays the YAML key: netplan finds the card by MAC and then
    // appoints the new name, which is the only way a rename survives a reboot.
    lines.push(`      set-name: ${quote(data.renameTo)}`);
    notes.push(`${data.iface} becomes ${data.renameTo} once this is applied — scripts, firewall rules and anything else naming ${data.iface} will not follow it.`);
  }

  lines.push(`      dhcp4: ${data.ipv4 === 'dhcp' ? 'true' : 'false'}`);
  if (data.ipv4 === 'static') lines.push('      addresses:', `        - ${quote(`${data.address4}/${data.prefix4}`)}`);

  if (data.ipv6 === 'auto') {
    lines.push('      dhcp6: true', '      accept-ra: true');
  } else {
    lines.push('      dhcp6: false', '      accept-ra: false');
    if (data.ipv6 === 'static') {
      const prefix = data.prefix6 || '64';
      lines.push('      addresses:', `        - ${quote(`${data.address6}/${prefix}`)}`);
    }
  }

  const routes = [];
  if (data.gateway4) routes.push(`        - to: default\n          via: ${quote(data.gateway4)}`);
  if (data.gateway6) routes.push(`        - to: default\n          via: ${quote(data.gateway6)}`);
  if (routes.length) lines.push('      routes:', routes.join('\n'));

  if (data.dns.length || data.search.length) {
    lines.push('      nameservers:');
    if (data.dns.length) {
      lines.push('        addresses:');
      data.dns.forEach((server) => lines.push(`          - ${quote(server)}`));
    }
    if (data.search.length) {
      lines.push('        search:');
      data.search.forEach((domain) => lines.push(`          - ${quote(domain)}`));
    }
  }

  if (data.mtu) lines.push(`      mtu: ${Number(data.mtu)}`);

  return { ok: true, file, content: `${lines.join('\n')}\n`, form: data, notes };
}

/** Which interface the default route leaves through, from `ip route show default`. */
function defaultRouteInterface(text) {
  const match = /^default\s+via\s+\S+(?:\s+dev\s+(\S+))?/m.exec(String(text || ''));
  return match ? match[1] || null : null;
}

/** The form the modal opens with, read back out of what netplan already holds. */
function formFromConfig(iface, config, live) {
  const entry = (config && config.ethernets && config.ethernets[iface]) || {};
  const addresses = Array.isArray(entry.addresses) ? entry.addresses.map(String) : [];
  const v4 = addresses.map((item) => splitCidr(item)).filter((item) => item && item.family === 'inet');
  const v6 = addresses.map((item) => splitCidr(item)).filter((item) => item && item.family === 'inet6');
  const routes = Array.isArray(entry.routes) ? entry.routes : [];
  const gateways = routes
    .map((route) => (route && typeof route === 'object' ? route.via : null))
    .filter(Boolean)
    .map(String);

  const nameservers = (entry.nameservers && entry.nameservers.addresses) || [];
  const search = (entry.nameservers && entry.nameservers.search) || [];

  return {
    iface,
    mac: String(entry.match && entry.match.macaddress ? entry.match.macaddress : (live && live.mac) || '').toLowerCase(),
    renameTo: String(entry['set-name'] || ''),
    ipv4: entry.dhcp4 === true ? 'dhcp' : v4.length || entry.dhcp4 === false ? 'static' : 'off',
    address4: v4.length ? v4[0].address : '',
    prefix4: v4.length ? String(v4[0].prefix) : '',
    gateway4: gateways.find((value) => isIpv4(value)) || '',
    ipv6: entry.dhcp6 === true || entry['accept-ra'] === true ? 'auto' : v6.length ? 'static' : 'off',
    address6: v6.length ? v6[0].address : '',
    prefix6: v6.length ? String(v6[0].prefix) : '',
    gateway6: gateways.find((value) => isIpv6(value)) || '',
    dns: Array.isArray(nameservers) ? nameservers.map(String) : [],
    search: Array.isArray(search) ? search.map(String) : [],
    mtu: entry.mtu ? String(entry.mtu) : '',
  };
}

module.exports = {
  isIpv4,
  isIpv6,
  isInterfaceName,
  normalizeForm,
  validateForm,
  buildInterfaceConfig,
  fileFor,
  defaultRouteInterface,
  formFromConfig,
  splitCidr,
  familyOf,
};
