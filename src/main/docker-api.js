'use strict';

const crypto = require('crypto');
const fs = require('fs');

const { Client } = require('ssh2');

const servers = require('./servers');

/**
 * The Docker tab's data and actions, spoken to the Docker Engine API instead of
 * shelling out to the `docker` CLI.
 *
 * The daemon only listens on a unix socket, so the socket is the transport: ssh2
 * forwards /var/run/docker.sock over the SSH connection already in use
 * (`openssh_forwardOutStreamLocal`), and plain HTTP/1.1 requests go over that
 * channel. Nothing has to be installed on the server beyond sshd and Docker
 * itself, no command line is quoted, and answers arrive as JSON rather than as
 * terminal text that has to be parsed back apart.
 *
 * One ssh connection per server is kept open for a short idle window so the
 * Docker tab's four parallel reads share it, then closed on its own.
 */

const SOCKET_PATH = '/var/run/docker.sock';
const IDLE_MS = 45000;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONTAINER_ACTIONS = new Set(['start', 'stop', 'restart', 'rm']);
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,191}$/;
const VOLUME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,191}$/;
const NETWORK_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,191}$/;
const PRUNE_PATHS = {
  containers: '/containers/prune',
  images: '/images/prune?filters=%7B%22dangling%22%3A%7B%22true%22%3Atrue%7D%7D',
  'images-all': '/images/prune?filters=%7B%22dangling%22%3A%7B%22false%22%3Atrue%7D%7D',
  volumes: '/volumes/prune',
  networks: '/networks/prune',
  builder: '/build/prune',
};

const pools = new Map();
// Live `docker logs --follow` streams, keyed by the id the renderer holds.
const logSessions = new Map();

/* ---------------- ssh connection pool ---------------- */

function poolKey(server) {
  return server.id || `${server.user}@${server.host}`;
}

function drop(key) {
  const entry = pools.get(key);
  if (!entry) return;
  pools.delete(key);
  clearTimeout(entry.timer);
  try {
    entry.client.end();
  } catch {
    /* already closed */
  }
}

function touch(key) {
  const entry = pools.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => drop(key), IDLE_MS);
  // An idle pool must never be the reason the app (or a test) stays alive.
  if (entry.timer.unref) entry.timer.unref();
}

function openClient(server) {
  if (!server || !server.host) return Promise.reject(new Error('That server is not configured any more.'));
  if (!server.identityFile) return Promise.reject(new Error('This server has no SSH key file configured.'));

  let privateKey;
  try {
    privateKey = fs.readFileSync(server.identityFile);
  } catch {
    return Promise.reject(new Error(`The SSH key at ${server.identityFile} could not be read.`));
  }

  const client = new Client();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          client.end();
        } catch {
          /* already closed */
        }
        reject(error);
      } else {
        resolve(client);
      }
    };
    const timer = setTimeout(() => finish(new Error('ETIMEDOUT')), 20000);

    client.on('ready', () => finish(null));
    client.on('error', (error) => finish(error));
    client.connect({
      host: server.host,
      port: server.port,
      username: server.user,
      privateKey,
      readyTimeout: 20000,
      keepaliveInterval: 20000,
      keepaliveCountMax: 3,
    });
  });
}

async function connectionFor(server) {
  const key = poolKey(server);
  if (pools.has(key)) {
    const entry = pools.get(key);
    touch(key);
    return entry.client;
  }

  const client = await openClient(server);
  const entry = { client, timer: null };
  pools.set(key, entry);
  client.on('close', () => {
    if (pools.get(key) === entry) pools.delete(key);
  });
  client.on('error', () => drop(key));
  touch(key);
  return client;
}

/** ssh-level failures as sentences, the way the rest of the app reports them. */
function explainSsh(error) {
  const text = String((error && error.message) || error || '');
  if (/all configured authentication methods failed|authentication failure|permission denied \(/i.test(text)) {
    return 'The server refused this SSH key. Check the user name and the private key file for this server.';
  }
  if (/ECONNREFUSED/i.test(text)) return 'The server refused the connection on its SSH port.';
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return 'Cannot resolve the server name.';
  if (/ETIMEDOUT|timed out/i.test(text)) return 'The SSH connection timed out — is the server reachable from this network?';
  return text || 'The SSH connection failed.';
}

/**
 * The socket itself can refuse us in ways that are worth naming: "no such file"
 * means Docker is not installed (or listens elsewhere), and a refusal on a live
 * socket is the docker group.
 */
function explainSocket(error) {
  const text = String((error && error.message) || error || '');
  if (/no such file|not found/i.test(text)) {
    return 'Docker is not installed on this server, or its socket is not at /var/run/docker.sock.';
  }
  if (/administratively prohibited|open failed|forwarding/i.test(text)) {
    return 'The server does not allow forwarding its Docker socket over SSH (sshd AllowStreamLocalForwarding).';
  }
  if (/permission denied|access denied/i.test(text)) {
    return 'The SSH user cannot open Docker’s socket. On the server run sudo usermod -aG docker <user> and reconnect.';
  }
  return text || 'The Docker socket could not be opened over SSH.';
}

/* ---------------- HTTP over an ssh channel ---------------- */

function dechunk(buffer) {
  const parts = [];
  let offset = 0;
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = parseInt(buffer.slice(offset, lineEnd).toString('latin1'), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    parts.push(buffer.slice(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/** Split a raw HTTP/1.1 answer into its status, headers and (de-chunked) body. */
function parseHttpResponse(buffer) {
  const split = buffer.indexOf('\r\n\r\n');
  if (split < 0) return null;
  const head = buffer.slice(0, split).toString('latin1').split('\r\n');
  const status = Number((head[0] || '').split(' ')[1]) || 0;
  const headers = {};
  head.slice(1).forEach((line) => {
    const colon = line.indexOf(':');
    if (colon < 0) return;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  });
  let body = buffer.slice(split + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) body = dechunk(body);
  else if (headers['content-length']) body = body.slice(0, Number(headers['content-length']) || body.length);
  return { status, headers, body };
}

/** One request/response over the forwarded socket channel. */
function transmit(stream, method, path, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const lines = [`${method} ${path} HTTP/1.1`, 'Host: docker', 'Accept: application/json', 'Connection: close'];
    if (payload) {
      lines.push('Content-Type: application/json', `Content-Length: ${payload.length}`);
    }
    const head = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    const chunks = [];
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stream.close();
      } catch {
        /* already closed */
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish({ ok: false, error: 'The Docker daemon did not answer in time.' }), timeoutMs);

    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => finish(read()));
    stream.on('close', () => finish(read()));
    stream.on('error', (error) => finish({ ok: false, error: explainSocket(error) }));

    const read = () => {
      const parsed = parseHttpResponse(Buffer.concat(chunks));
      if (!parsed) return { ok: false, error: 'The Docker daemon sent an answer this app could not read.' };
      let data = null;
      const text = parsed.body.toString('utf8').trim();
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      return { ok: true, status: parsed.status, data };
    };

    stream.write(Buffer.concat([head, payload || Buffer.alloc(0)]));
  });
}

function daemonMessage(response) {
  if (response.data && typeof response.data === 'object' && response.data.message) return String(response.data.message);
  return typeof response.data === 'string' ? response.data : '';
}

/** Turn a refused HTTP answer into the sentence it deserves. */
function httpError(response, fallback) {
  const message = daemonMessage(response).trim();
  if (/no such (container|object|image|volume|network)|not found/i.test(message)) {
    return fallback || 'That object is no longer on the server.';
  }
  if (/is using it|is in use|has active endpoints|still in use|conflict/i.test(message)) {
    return 'This object is still in use. Stop or remove whatever uses it first.';
  }
  if (/permission denied/i.test(message)) {
    return 'The Docker daemon refused this request for this user.';
  }
  return message || `The Docker daemon refused the request (HTTP ${response.status}).`;
}

/**
 * One Engine API call. Everything below is written in terms of it, so the
 * socket handling, timeouts and error sentences live in exactly one place.
 */
/** Open the daemon's socket as a channel on an existing ssh connection. */
function forwardSocket(client) {
  return new Promise((resolve) => {
    client.openssh_forwardOutStreamLocal(SOCKET_PATH, (error, channel) => {
      if (error) resolve({ ok: false, error: explainSocket(error) });
      else resolve({ ok: true, channel });
    });
  });
}

async function call(server, method, path, body, { timeoutMs = 60000 } = {}) {
  let client;
  try {
    client = await connectionFor(server);
  } catch (error) {
    return { ok: false, error: explainSsh(error) };
  }

  const stream = await forwardSocket(client);
  if (!stream.ok) {
    drop(poolKey(server));
    return stream;
  }

  const response = await transmit(stream.channel, method, path, body, timeoutMs);
  if (!response.ok) {
    drop(poolKey(server));
    return response;
  }

  touch(poolKey(server));
  // 304 is Docker's "already in that state" for start/stop, which is a success.
  if (response.status >= 400) return { ok: false, error: httpError(response), status: response.status };
  return { ok: true, status: response.status, data: response.data };
}

/* ---------------- formatting ---------------- */

function formatSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0B';
  if (value < 1000) return `${Math.round(value)}B`;
  const units = ['kB', 'MB', 'GB', 'TB', 'PB'];
  let size = value / 1000;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit += 1;
  }
  // Docker prints four significant digits: 44.63MB, 620.7MB, 1.234GB.
  const scaled = size >= 100 ? size.toFixed(1) : size >= 10 ? size.toFixed(2) : size.toFixed(3);
  return `${scaled.replace(/\.?0+$/, '')}${units[unit]}`;
}

function timeAgo(createdSeconds) {
  const seconds = Math.max(0, Math.round(Number(createdSeconds) || 0));
  const steps = [
    [60, 1, 'second'],
    [3600, 60, 'minute'],
    [86400, 3600, 'hour'],
    [604800, 86400, 'day'],
    [2629800, 604800, 'week'],
    [31557600, 2629800, 'month'],
  ];
  for (const [limit, unit, name] of steps) {
    if (seconds < limit) {
      const count = Math.max(1, Math.round(seconds / unit));
      return `${count} ${name}${count === 1 ? '' : 's'} ago`;
    }
  }
  const years = Math.max(1, Math.round(seconds / 31557600));
  return `${years} year${years === 1 ? '' : 's'} ago`;
}

function formatPorts(ports) {
  if (!Array.isArray(ports)) return '';
  return ports
    .map((port) => {
      const protocol = port.Type ? `/${port.Type}` : '';
      const host = port.PublicPort ? `${port.IP || '0.0.0.0'}:${port.PublicPort}->` : '';
      return `${host}${port.PrivatePort}${protocol}`;
    })
    .join(', ');
}

/* ---------------- API answers in the shapes the tab renders ---------------- */

function containersFromApi(list) {
  if (!Array.isArray(list)) return [];
  return list.map((container) => ({
    id: String(container.Id || '').slice(0, 12),
    image: container.Image || '',
    names: (container.Names || []).map((name) => String(name).replace(/^\//, '')).join(', '),
    status: container.Status || container.State || '',
    ports: formatPorts(container.Ports),
    // Structured, because a shared link needs the host port and the interface it
    // answers on, not a sentence with arrows in it.
    published: publishedFromApi(container.Ports),
  }));
}

/**
 * The published side of `NetworkSettings.Ports`, the shape inspect returns:
 * `{"8069/tcp": [{HostIp: "127.0.0.1", HostPort: "9000"}]}`.
 */
function publishedFromBindings(ports) {
  const entries = ports && typeof ports === 'object' ? Object.entries(ports) : [];
  const list = [];
  entries.forEach(([containerPort, bindings]) => {
    const [port, protocol] = String(containerPort).split('/');
    (Array.isArray(bindings) ? bindings : []).forEach((binding) => {
      const hostPort = Number(binding && binding.HostPort);
      if (!hostPort) return;
      list.push({
        hostIp: (binding && binding.HostIp) || '0.0.0.0',
        hostPort,
        containerPort: Number(port),
        type: protocol || 'tcp',
      });
    });
  });
  return list;
}

/** The published side of a container's ports: what a browser could open. */
function publishedFromApi(ports) {
  if (!Array.isArray(ports)) return [];
  return ports
    .filter((port) => port && port.PublicPort)
    .map((port) => ({
      hostIp: port.IP || '0.0.0.0',
      hostPort: Number(port.PublicPort),
      containerPort: Number(port.PrivatePort),
      type: port.Type || 'tcp',
    }));
}

function splitImageTag(reference) {
  const colon = reference.lastIndexOf(':');
  const slash = reference.lastIndexOf('/');
  if (colon <= slash) return { repository: reference, tag: 'latest' };
  return { repository: reference.slice(0, colon), tag: reference.slice(colon + 1) };
}

function imagesFromApi(list, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(list)) return [];
  return list.map((image) => {
    const reference = (image.RepoTags || []).find((tag) => tag && !String(tag).startsWith('<none>'));
    const dangling = !reference;
    const parts = dangling ? { repository: '<none>', tag: '<none>' } : splitImageTag(reference);
    return {
      id: String(image.Id || '').replace(/^sha256:/, '').slice(0, 12),
      repository: parts.repository,
      tag: parts.tag,
      size: formatSize(image.Size),
      created: timeAgo(nowSeconds - Number(image.Created || 0)),
      dangling,
    };
  });
}

const DANGLING_VOLUMES = '/volumes?filters=%7B%22dangling%22%3A%5B%22true%22%5D%7D';

/**
 * `/volumes` leaves UsageData out, so "unused" comes from the daemon's own
 * dangling filter — a volume nothing references is the only kind it will remove.
 */
function volumesFromApi(payload, unusedNames = new Set()) {
  const list = (payload && payload.Volumes) || [];
  if (!Array.isArray(list)) return [];
  return list.map((volume) => ({
    name: volume.Name,
    driver: volume.Driver || '',
    scope: volume.Scope || '',
    unused: unusedNames.has(volume.Name),
  }));
}

function networksFromApi(list) {
  if (!Array.isArray(list)) return [];
  return list.map((network) => ({
    id: String(network.Id || '').slice(0, 12),
    name: network.Name || '',
    driver: network.Driver || '',
    scope: network.Scope || '',
  }));
}

function sumBy(list, pick) {
  return list.reduce((total, entry) => total + (Number(pick(entry)) || 0), 0);
}

/**
 * `docker system df` as the daemon reports it. Reclaimable stays conservative:
 * only objects nothing references count, so the number can only under-promise.
 */
function usageFromApi(df, unusedVolumes = new Set()) {
  const images = (df && df.Images) || [];
  const containers = (df && df.Containers) || [];
  const volumes = (df && df.Volumes) || [];
  const buildCache = (df && df.BuildCache) || [];

  const liveImages = new Set(containers.map((container) => container.ImageID).filter(Boolean));
  const reclaimableImages = images.filter(
    (image) => !(image.RepoTags || []).some((tag) => tag && !String(tag).startsWith('<none>')) && !liveImages.has(image.Id),
  );

  return [
    {
      type: 'Images',
      count: images.length,
      size: formatSize(sumBy(images, (image) => image.Size)),
      reclaimable: formatSize(sumBy(reclaimableImages, (image) => image.Size)),
    },
    {
      type: 'Containers',
      count: containers.length,
      size: formatSize(sumBy(containers, (container) => container.SizeRw)),
      reclaimable: formatSize(
        sumBy(
          containers.filter((container) => container.State !== 'running'),
          (container) => container.SizeRw,
        ),
      ),
    },
    {
      type: 'Local Volumes',
      count: volumes.length,
      size: formatSize(sumBy(volumes, (volume) => (volume.UsageData && volume.UsageData.Size) || 0)),
      reclaimable: formatSize(
        sumBy(
          volumes.filter((volume) => unusedVolumes.has(volume.Name)),
          (volume) => (volume.UsageData && volume.UsageData.Size) || 0,
        ),
      ),
    },
    {
      type: 'Build Cache',
      count: buildCache.length,
      size: formatSize(sumBy(buildCache, (entry) => entry.Size)),
      reclaimable: formatSize(
        sumBy(
          buildCache.filter((entry) => !entry.InUse),
          (entry) => entry.Size,
        ),
      ),
    },
  ];
}

/** `/version` in the shape `dockerRow()` already knows how to render. */
function engineFromApi(version) {
  return {
    installed: true,
    // The tab's chip reads "client …" for the CLI version; here it is the API.
    clientLabel: 'api',
    client: (version && version.ApiVersion) || '',
    daemon: (version && version.Version) || '',
    permissionDenied: false,
  };
}

/* ---------------- the Docker tab ---------------- */

async function containers(server) {
  const response = await call(server, 'GET', '/containers/json?all=1');
  if (!response.ok) return response;
  return { ok: true, containers: containersFromApi(response.data) };
}

async function containerAction(server, container, action) {
  if (!CONTAINER_RE.test(String(container || ''))) return { ok: false, error: 'That is not a container id or name.' };
  if (!CONTAINER_ACTIONS.has(action)) return { ok: false, error: 'Unknown container action.' };

  const id = encodeURIComponent(container);
  const response =
    action === 'rm'
      ? await call(server, 'DELETE', `/containers/${id}?force=1`)
      : await call(server, 'POST', `/containers/${id}/${action}`);
  if (!response.ok) return { ok: false, error: response.error };
  return { ok: true, container, action };
}

/** Images, volumes, networks, disk usage and the daemon version, in parallel. */
async function store(server) {
  const [images, volumes, dangling, networks, df, version] = await Promise.all([
    call(server, 'GET', '/images/json'),
    call(server, 'GET', '/volumes'),
    call(server, 'GET', DANGLING_VOLUMES),
    call(server, 'GET', '/networks'),
    call(server, 'GET', '/system/df'),
    call(server, 'GET', '/version'),
  ]);

  if (!images.ok) return { ok: false, error: images.error };

  const unusedVolumes = new Set(((dangling.ok && dangling.data && dangling.data.Volumes) || []).map((volume) => volume.Name));
  const nowSeconds = Math.floor(Date.now() / 1000);
  return {
    ok: true,
    images: imagesFromApi(images.data, nowSeconds),
    volumes: volumes.ok ? volumesFromApi(volumes.data, unusedVolumes) : [],
    networks: networks.ok ? networksFromApi(networks.data) : [],
    usage: df.ok ? usageFromApi(df.data, unusedVolumes) : [],
    engine: version.ok ? engineFromApi(version.data) : null,
    // A partial failure is worth showing instead of pretending it is empty.
    error: volumes.ok ? (df.ok ? null : df.error) : volumes.error,
  };
}

async function removeFromStore(server, kind, ref) {
  const value = String(ref || '').trim();
  if (!value) return { ok: false, error: 'Nothing to remove.' };

  const patterns = { image: IMAGE_RE, volume: VOLUME_RE, network: NETWORK_RE };
  const paths = { image: '/images/', volume: '/volumes/', network: '/networks/' };
  const nouns = { image: 'image', volume: 'volume', network: 'network' };
  if (!patterns[kind]) return { ok: false, error: 'Unknown docker object.' };
  if (!patterns[kind].test(value)) return { ok: false, error: `That is not a ${nouns[kind]} id or name.` };

  const response = await call(server, 'DELETE', `${paths[kind]}${encodeURIComponent(value)}`, undefined, { timeoutMs: 120000 });
  if (!response.ok) {
    return { ok: false, error: response.error || `That ${nouns[kind]} could not be removed.` };
  }
  return { ok: true, kind, ref: value, output: `${nouns[kind]} removed` };
}

async function prune(server, target) {
  if (!PRUNE_PATHS[target]) return { ok: false, error: 'Unknown cleanup target.' };
  const response = await call(server, 'POST', PRUNE_PATHS[target], undefined, { timeoutMs: 600000 });
  if (!response.ok) return { ok: false, error: response.error };

  const reclaimed = formatSize((response.data && response.data.SpaceReclaimed) || 0);
  return { ok: true, target, reclaimed, output: `${reclaimed} reclaimed` };
}

/* ---------------- one container in detail ---------------- */

function isoAgo(value, nowSeconds) {
  const time = Date.parse(value || '');
  if (!Number.isFinite(time)) return null;
  // Docker writes the zero time for "never", which is not a real timestamp.
  if (String(value).startsWith('0001-01-01')) return null;
  return timeAgo(nowSeconds - time / 1000);
}

function portsFromApi(ports) {
  const entries = ports && typeof ports === 'object' ? Object.entries(ports) : [];
  return entries.map(([containerPort, bindings]) => {
    const list = Array.isArray(bindings) ? bindings : [];
    if (!list.length) return { container: containerPort, host: null };
    return {
      container: containerPort,
      host: list.map((binding) => `${binding.HostIp || '0.0.0.0'}:${binding.HostPort}`).join(', '),
    };
  });
}

/** `/containers/{id}/json` reduced to the facts this app shows. */
function inspectFromApi(data, nowSeconds = Math.floor(Date.now() / 1000)) {
  const state = (data && data.State) || {};
  const config = (data && data.Config) || {};
  const host = (data && data.HostConfig) || {};
  const settings = (data && data.NetworkSettings) || {};

  const command = [...(config.Entrypoint || []), ...(config.Cmd || [])].join(' ').trim();
  const restart = host.RestartPolicy || {};
  const restartPolicy = restart.Name ? `${restart.Name}${restart.MaximumRetryCount ? ` (${restart.MaximumRetryCount} retries)` : ''}` : 'no';
  const health = state.Health
    ? { status: state.Health.Status, failing: state.Health.FailingStreak || 0, last: ((state.Health.Log || [])[0] || {}).Output || '' }
    : null;

  return {
    id: String((data && data.Id) || '').slice(0, 12),
    name: String((data && data.Name) || '').replace(/^\//, ''),
    image: config.Image || '',
    imageId: String((data && data.Image) || '').replace(/^sha256:/, '').slice(0, 12),
    created: isoAgo(data && data.Created, nowSeconds),
    status: state.Status || 'unknown',
    running: Boolean(state.Running),
    exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
    started: isoAgo(state.StartedAt, nowSeconds),
    finished: isoAgo(state.FinishedAt, nowSeconds),
    restarts: Number(state.RestartCount) || 0,
    oomKilled: Boolean(state.OOMKilled),
    pid: state.Pid || null,
    command,
    restartPolicy,
    networkMode: host.NetworkMode || 'default',
    autoRemove: Boolean(host.AutoRemove),
    tty: Boolean(config.Tty),
    envCount: (config.Env || []).length,
    // Only the database user is worth surfacing: the rest of the environment is
    // where passwords live, so it stays out of the UI entirely.
    postgresUser: ((config.Env || []).find((entry) => String(entry).startsWith('POSTGRES_USER=')) || '').slice('POSTGRES_USER='.length) || null,
    composeProject: (config.Labels || {})['com.docker.compose.project'] || null,
    // Where the project lives on the server: sharing edits this file.
    composeFile:
      String((config.Labels || {})['com.docker.compose.project.config_files'] || '').split(',')[0].trim() || null,
    composeDir: (config.Labels || {})['com.docker.compose.project.working_dir'] || null,
    mounts: ((data && data.Mounts) || []).map((mount) => ({
      type: mount.Type,
      source: mount.Source || mount.Name || '',
      destination: mount.Destination,
      readOnly: mount.RW === false,
    })),
    ports: portsFromApi(settings.Ports),
    published: publishedFromBindings(settings.Ports),
    networks: Object.entries(settings.Networks || {}).map(([name, network]) => ({
      name,
      ip: network.IPAddress || '',
      gateway: network.Gateway || '',
    })),
    health,
  };
}

async function inspect(server, container) {
  const name = String(container || '').trim();
  if (!CONTAINER_RE.test(name)) return { ok: false, error: 'That is not a container id or name.' };
  const response = await call(server, 'GET', `/containers/${encodeURIComponent(name)}/json`);
  if (!response.ok) return { ok: false, error: response.error };
  return { ok: true, detail: inspectFromApi(response.data) };
}

/* ---------------- live logs ---------------- */

/**
 * Docker answers a chunked HTTP stream, and inside it the logs are framed with
 * an 8-byte header per write (stdout/stderr tag, three zero bytes, then a
 * big-endian length) unless the container was given a TTY, in which case the
 * bytes are just the bytes. Both are decoded as they arrive.
 */
function createChunkedDecode(onData) {
  let buffer = Buffer.alloc(0);
  let remaining = 0;
  let needGap = false;
  let ended = false;

  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (!ended) {
      if (remaining > 0) {
        const take = Math.min(remaining, buffer.length);
        if (take === 0) return;
        onData(buffer.slice(0, take));
        buffer = buffer.slice(take);
        remaining -= take;
        if (remaining === 0) needGap = true;
        continue;
      }
      if (needGap) {
        if (buffer.length < 2) return;
        buffer = buffer.slice(2);
        needGap = false;
        continue;
      }
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd < 0) return;
      const size = parseInt(buffer.slice(0, lineEnd).toString('latin1').trim(), 16);
      buffer = buffer.slice(lineEnd + 2);
      if (!Number.isFinite(size) || size <= 0) {
        ended = true;
        return;
      }
      remaining = size;
    }
  };
}

function createFrameDecode(tty, onText) {
  if (tty) return (data) => onText(data.toString('utf8'));
  let buffer = Buffer.alloc(0);
  return (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 8) {
      const size = buffer.readUInt32BE(4);
      if (buffer.length < 8 + size) return;
      const payload = buffer.slice(8, 8 + size);
      buffer = buffer.slice(8 + size);
      if (payload.length) onText(payload.toString('utf8'));
    }
  };
}

/**
 * Follow one container's logs. `events.onData(sessionId, text)` streams output,
 * `events.onEnd(sessionId)` says the stream finished (container stopped, or the
 * renderer closed it). Resolves once the daemon has answered, so "no logs" and
 * "still connecting" are different states in the UI.
 */
async function openLogs(server, container, options = {}, events = {}) {
  const name = String(container || '').trim();
  if (!CONTAINER_RE.test(name)) return { ok: false, error: 'That is not a container id or name.' };
  const tail = Math.min(2000, Math.max(1, Number(options.tail) || 200));

  const detail = await inspect(server, name);
  if (!detail.ok) return detail;

  let client;
  try {
    client = await connectionFor(server);
  } catch (error) {
    return { ok: false, error: explainSsh(error) };
  }

  const socket = await forwardSocket(client);
  if (!socket.ok) {
    drop(poolKey(server));
    return socket;
  }

  const channel = socket.channel;
  const sessionId = `logs_${crypto.randomBytes(4).toString('hex')}`;
  const tty = Boolean(detail.detail.tty);
  const query = `stdout=1&stderr=1&follow=1&tail=${tail}`;

  return new Promise((resolve) => {
    let settled = false;
    // head → refused | stream, once the daemon's answer is readable.
    let mode = 'head';
    let head = Buffer.alloc(0);
    let refusal = Buffer.alloc(0);
    let status = 0;
    let deliver = null;

    const timer = setTimeout(() => {
      if (mode === 'head') fail('The Docker daemon sent no logs in time.');
    }, 20000);

    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      logSessions.delete(sessionId);
      try {
        channel.close();
      } catch {
        /* already closed */
      }
      resolve({ ok: false, error: message });
    };

    const end = () => {
      if (mode === 'head') return fail('The Docker daemon closed the log stream without sending anything.');
      if (mode === 'refused') {
        let message = '';
        try {
          message = JSON.parse(refusal.toString('utf8')).message || '';
        } catch {
          message = refusal.toString('utf8').trim();
        }
        return fail(message || `The Docker daemon refused the log stream (HTTP ${status}).`);
      }
      if (!logSessions.has(sessionId)) return undefined;
      logSessions.delete(sessionId);
      touch(poolKey(server));
      if (events.onEnd) events.onEnd(sessionId);
      return undefined;
    };

    channel.on('data', (chunk) => {
      if (mode === 'refused') {
        refusal = Buffer.concat([refusal, chunk]);
        return;
      }
      if (mode === 'stream') {
        if (deliver) deliver(chunk);
        return;
      }

      head = Buffer.concat([head, chunk]);
      const split = head.indexOf('\r\n\r\n');
      if (split < 0) return;
      const parsed = parseHttpResponse(head.slice(0, split + 4));
      const rest = head.slice(split + 4);
      head = Buffer.alloc(0);
      status = parsed ? parsed.status : 0;

      if (!parsed || parsed.status >= 400) {
        // The reason is in the body, which arrives just before the daemon closes.
        mode = 'refused';
        refusal = rest;
        return;
      }

      mode = 'stream';
      clearTimeout(timer);
      logSessions.set(sessionId, { channel, sessionId });
      const frames = createFrameDecode(tty, (text) => {
        if (events.onData) events.onData(sessionId, text);
      });
      deliver = /chunked/i.test(parsed.headers['transfer-encoding'] || '') ? createChunkedDecode(frames) : frames;
      settled = true;
      resolve({ ok: true, sessionId, tty, tail });
      if (rest.length) deliver(rest);
    });

    channel.on('end', end);
    channel.on('close', end);
    channel.on('error', (error) => (mode === 'stream' ? end() : fail(explainSocket(error))));

    const lines = [
      `GET /containers/${encodeURIComponent(name)}/logs?${query} HTTP/1.1`,
      'Host: docker',
      'Accept: application/json',
      'Connection: close',
    ];
    channel.write(Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'));
  });
}

function closeLogs(sessionId) {
  const session = logSessions.get(sessionId);
  if (!session) return { ok: true, closed: false };
  logSessions.delete(sessionId);
  try {
    session.channel.close();
  } catch {
    /* already closed */
  }
  return { ok: true, closed: true };
}

/* ---------------- exec ---------------- */

/**
 * Run one command inside a container and collect its output.
 *
 * Two Engine API calls: create the exec (POST /containers/{id}/exec, a normal
 * JSON answer), then start it attached (POST /exec/{id}/start), which the
 * daemon hijacks and streams as the same framed/chunked body logs use. The exit
 * code is a third, ordinary call afterwards, because a stream that simply ends
 * cannot tell 0 from 127.
 */
async function execIn(server, container, command, { timeoutMs = 120000 } = {}) {
  const name = String(container || '').trim();
  if (!CONTAINER_RE.test(name)) return { ok: false, error: 'That is not a container id or name.' };
  const line = String(command || '').trim();
  if (!line) return { ok: false, error: 'Type a command to run in the container.' };
  if (line.length > 4000) return { ok: false, error: 'That command is too long to run from here.' };

  const created = await call(server, 'POST', `/containers/${encodeURIComponent(name)}/exec`, {
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Cmd: ['/bin/sh', '-lc', line],
  });
  if (!created.ok) return created;
  const execId = created.data && created.data.Id;
  if (!execId) return { ok: false, error: 'The Docker daemon did not return an exec id.' };

  let client;
  try {
    client = await connectionFor(server);
  } catch (error) {
    return { ok: false, error: explainSsh(error) };
  }
  const socket = await forwardSocket(client);
  if (!socket.ok) {
    drop(poolKey(server));
    return socket;
  }

  const channel = socket.channel;
  const output = await new Promise((resolve) => {
    let settled = false;
    let mode = 'head';
    let head = Buffer.alloc(0);
    let refusal = Buffer.alloc(0);
    let status = 0;
    let text = '';
    let deliver = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        channel.close();
      } catch {
        /* already closed */
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish({ text, timedOut: true }), timeoutMs);

    const frames = () => createFrameDecode(false, (chunk) => {
      text += chunk;
      if (text.length > 200000) text = text.slice(text.length - 200000);
    });

    channel.on('data', (chunk) => {
      if (mode === 'refused') {
        refusal = Buffer.concat([refusal, chunk]);
        return;
      }
      if (mode === 'stream') {
        if (deliver) deliver(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const split = head.indexOf('\r\n\r\n');
      if (split < 0) return;
      const parsed = parseHttpResponse(head.slice(0, split + 4));
      const rest = head.slice(split + 4);
      head = Buffer.alloc(0);
      status = parsed ? parsed.status : 0;
      if (!parsed || parsed.status >= 400) {
        mode = 'refused';
        refusal = rest;
        return;
      }
      mode = 'stream';
      const decode = frames();
      deliver = /chunked/i.test(parsed.headers['transfer-encoding'] || '') ? createChunkedDecode(decode) : decode;
      if (rest.length) deliver(rest);
    });

    const end = () => {
      if (mode === 'refused') {
        let message = '';
        try {
          message = JSON.parse(refusal.toString('utf8')).message || '';
        } catch {
          message = refusal.toString('utf8').trim();
        }
        finish({ error: message || `The Docker daemon refused the command (HTTP ${status}).` });
        return;
      }
      finish({ text });
    };

    channel.on('end', end);
    channel.on('close', end);
    channel.on('error', (error) => finish({ error: explainSocket(error) }));

    const body = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
    const lines = [
      `POST /exec/${encodeURIComponent(execId)}/start HTTP/1.1`,
      'Host: docker',
      'Content-Type: application/json',
      `Content-Length: ${body.length}`,
      'Connection: close',
    ];
    channel.write(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), body]));
  });

  if (output.error) return { ok: false, error: output.error };

  // The exit code is only readable once the command is no longer running.
  let code = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const info = await call(server, 'GET', `/exec/${encodeURIComponent(execId)}/json`);
    if (info.ok && info.data && !info.data.Running) {
      code = info.data.ExitCode;
      break;
    }
    if (!info.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return { ok: true, text: output.text, code, timedOut: Boolean(output.timedOut), command: line };
}

/* ---------------- live resource use ---------------- */

/**
 * One sample of a container's CPU, memory, network and disk use.
 *
 * CPU is the same arithmetic the docker CLI does: the container's delta over
 * the host's delta, times the number of cores it may run on. Memory subtracts
 * the page cache, which is what makes `docker stats` differ from `free`.
 */
function statsFromApi(payload) {
  const data = payload || {};
  const cpu = data.cpu_stats || {};
  const before = data.precpu_stats || {};
  const cores = Number(cpu.online_cpus) || (cpu.cpu_usage && cpu.cpu_usage.percpu_usage ? cpu.cpu_usage.percpu_usage.length : 0) || 1;
  const cpuDelta = Number((cpu.cpu_usage || {}).total_usage || 0) - Number((before.cpu_usage || {}).total_usage || 0);
  const systemDelta = Number(cpu.system_cpu_usage || 0) - Number(before.system_cpu_usage || 0);
  const cpuPercent = cpuDelta > 0 && systemDelta > 0 ? (cpuDelta / systemDelta) * cores * 100 : 0;

  const memory = data.memory_stats || {};
  const stats = memory.stats || {};
  const cache = Number(stats.total_inactive_file || stats.inactive_file || stats.cache || 0);
  const used = Math.max(0, Number(memory.usage || 0) - cache);
  const limit = Number(memory.limit || 0);

  let rx = 0;
  let tx = 0;
  for (const network of Object.values(data.networks || {})) {
    rx += Number(network.rx_bytes || 0);
    tx += Number(network.tx_bytes || 0);
  }

  let read = 0;
  let write = 0;
  for (const entry of ((data.blkio_stats || {}).io_service_bytes_recursive || [])) {
    const op = String(entry.op || '').toLowerCase();
    if (op === 'read') read += Number(entry.value || 0);
    if (op === 'write') write += Number(entry.value || 0);
  }

  return {
    cpuPercent: Math.round(cpuPercent * 10) / 10,
    memoryUsed: used,
    memoryLimit: limit,
    memoryPercent: limit ? Math.round((used / limit) * 1000) / 10 : 0,
    networkRx: rx,
    networkTx: tx,
    blockRead: read,
    blockWrite: write,
    pids: Number((data.pids_stats || {}).current || 0),
  };
}

async function stats(server, container) {
  const name = String(container || '').trim();
  if (!CONTAINER_RE.test(name)) return { ok: false, error: 'That is not a container id or name.' };
  const response = await call(server, 'GET', `/containers/${encodeURIComponent(name)}/stats?stream=false&one-shot=true`, undefined, {
    timeoutMs: 30000,
  });
  if (!response.ok) return response;
  return { ok: true, stats: statsFromApi(response.data) };
}

/** Close every pooled connection and live log stream (app quit). */
function closeAll() {
  [...logSessions.keys()].forEach(closeLogs);
  [...pools.keys()].forEach(drop);
}

module.exports = {
  SOCKET_PATH,
  containers,
  containerAction,
  store,
  removeFromStore,
  prune,
  inspect,
  openLogs,
  closeLogs,
  closeAll,
  // Exported for tests: the parts that can be checked without a server.
  containersFromApi,
  publishedFromApi,
  publishedFromBindings,
  imagesFromApi,
  volumesFromApi,
  networksFromApi,
  usageFromApi,
  inspectFromApi,
  engineFromApi,
  createChunkedDecode,
  createFrameDecode,
  statsFromApi,
  stats,
  execIn,
  logSessions,
  formatSize,
  formatPorts,
  timeAgo,
  parseHttpResponse,
  dechunk,
  pools,
};
