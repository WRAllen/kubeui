'use strict';

const childProcess = require('node:child_process');
const { isIPv6 } = require('node:net');

// Project inside kubectl. In particular, don't send kubeconfig credentials, pod env,
// command arguments, or annotations to Electron.
const string = (path, fallback = '') => `{{printf "%q" (or ${path} "${fallback}")}}`;
const bool = path => `{{if ${path}}}true{{else}}false{{end}}`;
const object = fields => '{' + Object.entries(fields)
  .map(([key, expression]) => `"${key}":${expression}`).join(',') + '}';
const array = (path, fields) =>
  `[{{range $i, $_ := ${path}}}{{if $i}},{{end}}${object(fields)}{{end}}]`;
const mapString = (path, name) =>
  `{{with ${path}}}{{printf "%q" (or (index . "${name}") "")}}{{else}}""{{end}}`;
const quantity = (section, name) => mapString(`.resources.${section}`, name);

const configTemplate = object({
  current: string('(index . "current-context")'),
  clusters: array('.clusters', { name: string('.name'), server: string('.cluster.server') }),
  contexts: array('.contexts', {
    name: string('.name'),
    namespace: string('.context.namespace', 'default'),
    cluster: string('.context.cluster'),
    user: string('.context.user'),
  }),
});

// Do not send URL credentials, proxy paths, query parameters or fragments to the UI.
function serverOrigin(server) {
  if (typeof server !== 'string' || !/^https?:\/\/[^/\\\s]/i.test(server)) return '';
  return URL.parse(server)?.origin ?? '';
}

const common = {
  name: string('.metadata.name'),
  created: string('.metadata.creationTimestamp'),
  labels: '{ {{$sep := ""}}{{range $k, $v := .metadata.labels}}' +
    '{{$sep}}{{printf "%q:%q" $k $v}}{{$sep = ","}}{{end}}' + '}',
};
const container = {
  name: string('.name'),
  image: string('.image'),
  requests: object({ cpu: quantity('requests', 'cpu'), memory: quantity('requests', 'memory') }),
  limits: object({ cpu: quantity('limits', 'cpu'), memory: quantity('limits', 'memory') }),
};
const lastState = {
  running: bool('ne .lastState.running nil'),
  waiting: string('.lastState.waiting.reason'),
  waitingMessage: string('.lastState.waiting.message'),
  terminated: bool('ne .lastState.terminated nil'),
  reason: string('.lastState.terminated.reason'),
  message: string('.lastState.terminated.message'),
  exit: '{{or .lastState.terminated.exitCode 0}}',
  signal: '{{or .lastState.terminated.signal 0}}',
  finishedAt: string('.lastState.terminated.finishedAt'),
};
const state = {
  name: string('.name'),
  ready: bool('.ready'),
  started: bool('.started'),
  restarts: '{{or .restartCount 0}}',
  running: bool('ne .state.running nil'),
  waiting: '{{if ne .state.waiting nil}}' + string('.state.waiting.reason', 'Waiting') + '{{else}}""{{end}}',
  waitingMessage: string('.state.waiting.message'),
  terminated: bool('ne .state.terminated nil'),
  reason: string('.state.terminated.reason'),
  message: string('.state.terminated.message'),
  exit: '{{or .state.terminated.exitCode 0}}',
  signal: '{{or .state.terminated.signal 0}}',
  startedAt: string('.state.running.startedAt'),
  finishedAt: string('.state.terminated.finishedAt'),
  lastState: object(lastState),
};
const templates = {
  namespaces: array('.items', { ...common, status: string('.status.phase', 'Unknown') }),
  nodes: array('.items', {
    ...common,
    uid: string('.metadata.uid'),
    addresses: array('.status.addresses', { type: string('.type'), address: string('.address') }),
    conditions: array('.status.conditions', {
      type: string('.type'), status: string('.status'), reason: string('.reason'),
      message: string('.message'), lastTransitionTime: string('.lastTransitionTime'),
      lastHeartbeatTime: string('.lastHeartbeatTime'),
    }),
    taints: array('.spec.taints', {
      key: string('.key'), value: string('.value'), effect: string('.effect'),
    }),
    version: string('.status.nodeInfo.kubeletVersion'),
    os: string('(or .status.nodeInfo.osImage .status.nodeInfo.operatingSystem)'),
    arch: string('.status.nodeInfo.architecture'),
    kernel: string('.status.nodeInfo.kernelVersion'),
    runtime: string('.status.nodeInfo.containerRuntimeVersion'),
    cpu: string('.status.capacity.cpu'),
    memory: string('.status.capacity.memory'),
    capacityPods: string('.status.capacity.pods'),
    allocatableCpu: mapString('.status.allocatable', 'cpu'),
    allocatableMemory: mapString('.status.allocatable', 'memory'),
    allocatablePods: mapString('.status.allocatable', 'pods'),
    unschedulable: bool('.spec.unschedulable'),
  }),
  pods: array('.items', {
    ...common,
    uid: string('.metadata.uid'),
    conditions: array('.status.conditions', {
      type: string('.type'), status: string('.status'), reason: string('.reason'),
      message: string('.message'), lastTransitionTime: string('.lastTransitionTime'),
    }),
    namespace: string('.metadata.namespace', 'default'),
    node: string('.spec.nodeName'),
    ip: string('.status.podIP'),
    phase: string('.status.phase', 'Unknown'),
    reason: string('.status.reason'),
    deleting: bool('.metadata.deletionTimestamp'),
    owners: array('.metadata.ownerReferences', {
      name: string('.name'), kind: string('.kind'), controller: bool('.controller'),
    }),
    init: array('.spec.initContainers', { ...container, restartPolicy: string('.restartPolicy') }),
    app: array('.spec.containers', container),
    ephemeral: array('.spec.ephemeralContainers', container),
    initStates: array('.status.initContainerStatuses', state),
    appStates: array('.status.containerStatuses', state),
    ephemeralStates: array('.status.ephemeralContainerStatuses', state),
  }),
};

const eventsTemplate = array('.items', {
  type: string('.type'),
  reason: string('.reason'),
  message: string('.message'),
  count: '{{or .count 1}}',
  first: string('.firstTimestamp'),
  last: string('.lastTimestamp'),
  eventTime: string('.eventTime'),
  seriesLast: string('.series.lastObservedTime'),
  name: string('.metadata.name'),
});

function nodeRow({ addresses, conditions, ...node }) {
  const ready = conditions.find(c => c.type === 'Ready')?.status;
  const roles = new Set();
  for (const [key, value] of Object.entries(node.labels)) {
    if (key.startsWith('node-role.kubernetes.io/')) roles.add(key.split('/')[1]);
    if (key === 'kubernetes.io/role' && value) roles.add(value);
  }
  return {
    ...node,
    conditions,
    status: ready === 'True' ? 'Ready' : ready === 'False' ? 'NotReady' : 'Unknown',
    roles: [...roles].sort().join(', '),
    ip: addresses.find(a => a.type === 'InternalIP')?.address ||
      addresses.find(a => a.type === 'ExternalIP')?.address || '',
  };
}

function containerState(s) {
  if (s?.waiting) return s.waiting;
  if (s?.terminated) return s.reason || (s.exit === 0 ? 'Completed' : `ExitCode:${s.exit}`);
  return s?.running ? 'Running' : 'Pending';
}

function podStatus(pod, states) {
  if (pod.deleting) return pod.reason === 'NodeLost' ? 'Unknown' : 'Terminating';
  if (pod.reason) return pod.reason;
  if (pod.phase === 'Succeeded') return 'Succeeded';
  for (const [index, init] of pod.init.entries()) {
    const s = states.get(init.name);
    if (init.restartPolicy === 'Always' && (s?.started || s?.ready)) continue;
    if (s?.terminated && s.exit === 0) continue;
    if (s?.terminated || (s?.waiting && s.waiting !== 'PodInitializing')) {
      return `Init:${containerState(s)}`;
    }
    return `Init:${index}/${pod.init.length}`;
  }
  for (const s of pod.appStates) {
    if (s.waiting || (s.terminated && s.exit !== 0)) return containerState(s);
  }
  return pod.phase;
}

function podRow(pod) {
  const { uid, name, namespace, created, labels, node, ip, owners, conditions } = pod;
  const owner = owners.find(o => o.controller) || owners[0];
  const states = new Map([...pod.initStates, ...pod.appStates, ...pod.ephemeralStates]
    .map(s => [s.name, s]));
  const containers = [];
  let ready = 0, total = 0, restarts = 0;
  for (const type of ['init', 'app', 'ephemeral']) {
    for (const spec of pod[type]) {
      const s = states.get(spec.name);
      // The readiness table and the Pod's READY fraction must use the same set.
      const countsForReady = type === 'app' || (type === 'init' && spec.restartPolicy === 'Always');
      containers.push({
        name: spec.name, image: spec.image, type, countsForReady, ready: !!s?.ready,
        restarts: s?.restarts ?? 0, state: containerState(s),
        status: s ?? null,
        restartPolicy: spec.restartPolicy ?? '',
        requests: spec.requests ?? {},
        limits: spec.limits ?? {},
      });
      if (countsForReady) {
        total++;
        if (s?.ready) ready++;
      }
      if (type !== 'ephemeral') restarts += s?.restarts ?? 0;
    }
  }
  return {
    uid: uid ?? '', conditions: conditions ?? [],
    name, namespace, created, labels, node, ip, ready, total, restarts, containers,
    status: podStatus(pod, states), owner: owner ? `${owner.kind}/${owner.name}` : '',
  };
}

function eventTimestamp(event) {
  const times = [event.seriesLast, event.last, event.eventTime, event.first]
    .map(value => Date.parse(value)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

function cpuMilli(value) {
  const match = /^([0-9]+(?:\.[0-9]+)?)(n|u|m)?$/.exec(String(value).trim());
  if (!match) return null;
  const number = Number(match[1]);
  if (match[2] === 'n') return number / 1e6;
  if (match[2] === 'u') return number / 1e3;
  if (match[2] === 'm') return number;
  return number * 1000;
}

function memoryBytes(value) {
  const match = /^([0-9]+(?:\.[0-9]+)?)(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/.exec(String(value).trim());
  if (!match) return null;
  const number = Number(match[1]);
  const scales = {
    Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
    k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  };
  return number * (scales[match[2]] ?? 1);
}

function formatCpu(value) {
  if (!Number.isFinite(value)) return '';
  return Math.round(value) + 'm';
}

function formatMemory(value) {
  if (!Number.isFinite(value) || value <= 0) return value === 0 ? '0B' : '';
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti'];
  let unit = 0, size = value;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  const text = unit === 0 ? String(Math.round(size)) : size >= 10 ? String(Math.round(size))
    : size.toFixed(1).replace(/\.0$/, '');
  return text + units[unit];
}

function headerColumns(header) {
  const columns = header.map(name => name.replace(/\s+/g, '').toUpperCase());
  const find = (test, from = 0) => columns.findIndex((name, index) => index >= from && test(name));
  return {
    namespace: columns.indexOf('NAMESPACE'),
    pod: find(name => name === 'POD' || name === 'NAME'),
    container: find(name => name === 'CONTAINER'),
    secondName: columns.indexOf('NAME', columns.indexOf('POD') + 1),
    cpu: find(name => name.startsWith('CPU') && !name.includes('%')),
    cpuPercent: find(name => name.startsWith('CPU') && name.includes('%')),
    memory: find(name => name.startsWith('MEMORY') && !name.includes('%')),
    memoryPercent: find(name => name.startsWith('MEMORY') && name.includes('%')),
  };
}

function parseTopPods(text, namespace = '*') {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 2) return [];
  const header = lines.shift().trim().split(/\s+/);
  const columns = headerColumns(header);
  let pod = columns.pod;
  if (header.map(name => name.replace(/\s+/g, '').toUpperCase()).includes('POD')) {
    pod = columns.pod;
    columns.container = columns.secondName >= 0 ? columns.secondName : columns.container;
  } else if (columns.container >= 0) {
    pod = header.findIndex(name => name.replace(/\s+/g, '').toUpperCase() === 'NAME');
  }
  if (pod < 0 || columns.cpu < 0 || columns.memory < 0) return [];
  const pods = new Map();
  for (const line of lines) {
    const cells = line.trim().split(/\s+/);
    const name = cells[pod];
    if (!name) continue;
    const ns = columns.namespace >= 0 ? cells[columns.namespace]
      : namespace !== '*' ? namespace : '';
    const key = ns + '\u0000' + name;
    let entry = pods.get(key);
    if (!entry) {
      entry = { namespace: ns, name, cpuMilli: 0, memoryBytes: 0, containers: [] };
      pods.set(key, entry);
    }
    const cpu = cpuMilli(cells[columns.cpu]);
    const memory = memoryBytes(cells[columns.memory]);
    if (cpu !== null) entry.cpuMilli += cpu;
    if (memory !== null) entry.memoryBytes += memory;
    if (columns.container >= 0) {
      entry.containers.push({
        name: cells[columns.container] ?? '',
        cpu: cells[columns.cpu], memory: cells[columns.memory],
        cpuMilli: cpu, memoryBytes: memory,
      });
    }
  }
  return [...pods.values()].map(entry => ({
    namespace: entry.namespace, name: entry.name,
    cpu: formatCpu(entry.cpuMilli), memory: formatMemory(entry.memoryBytes),
    cpuMilli: Math.round(entry.cpuMilli), memoryBytes: Math.round(entry.memoryBytes),
    containers: entry.containers,
  }));
}

function parseTopNodes(text) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 2) return [];
  const header = lines.shift().trim().split(/\s+/);
  const columns = headerColumns(header);
  const name = header.findIndex(value => value.replace(/\s+/g, '').toUpperCase() === 'NAME');
  if (name < 0 || columns.cpu < 0 || columns.memory < 0) return [];
  return lines.map(line => {
    const cells = line.trim().split(/\s+/);
    const cpu = cpuMilli(cells[columns.cpu]);
    const memory = memoryBytes(cells[columns.memory]);
    const percent = index => {
      if (index < 0) return null;
      const value = Number(String(cells[index] ?? '').replace('%', ''));
      return Number.isFinite(value) ? value : null;
    };
    return {
      name: cells[name], cpu: formatCpu(cpu), memory: formatMemory(memory),
      cpuMilli: cpu === null ? null : Math.round(cpu), memoryBytes: memory === null ? null : Math.round(memory),
      cpuPercent: percent(columns.cpuPercent), memoryPercent: percent(columns.memoryPercent),
    };
  });
}

function contextArg(context) {
  if (typeof context !== 'string' || !context.trim() || context.length > 4096 ||
      /[\x00-\x1f\x7f]/.test(context)) throw new Error('请选择有效的集群上下文。');
  return `--context=${context}`;
}

const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;
function resourceName(value, kind) {
  const subdomain = kind === 'Pod' || kind === '节点';
  if (typeof value !== 'string' || value.length > (subdomain ? 253 : 63) ||
      !(subdomain ? value.split('.') : [value]).every(label => dnsLabel.test(label))) {
    throw new Error(`${kind}名称无效。`);
  }
  return value;
}

function validateNodeFilter(kind, node) {
  if (node === '') return;
  if (kind !== 'pods') throw new Error('只有 Pod 支持按节点筛选。');
  if (typeof node === 'string' && node.length <= 45 && !node.includes('%') && isIPv6(node)) return;
  resourceName(node, '节点');
}

// Template errors may contain entire input objects. Never echo raw stderr or
// execFile's error.message (which includes stderr) back to the renderer.
function commandError(error, stderr) {
  if (error.name === 'AbortError') return error;
  if (error.code === 'ENOENT') return new Error('找不到 kubectl，请确认已安装并加入 PATH。');
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new Error('返回数据过多，请缩小查询范围后重试。');
  }
  if (error.killed || /timed out|timeout|deadline exceeded/i.test(stderr)) {
    return new Error('查询超时，请检查集群连接或缩小查询范围。');
  }
  if (/forbidden/i.test(stderr)) return new Error('当前账号没有查看此资源的权限。');
  if (/unauthorized|provide credentials|logged in/i.test(stderr)) {
    return new Error('集群认证失败，请重新登录后再刷新。');
  }
  if (/metrics api not available|metrics not available|no matches for kind .*podmetrics/i.test(stderr)) {
    return new Error('无法读取资源用量，请确认 metrics server 可用。');
  }
  if (/context .*does not exist|context .*not found|no context/i.test(stderr)) {
    return new Error('找不到该上下文，请刷新配置或从当前 Kubie 会话重新启动。');
  }
  if (/unable to connect|connection refused|no such host|x509/i.test(stderr)) {
    return new Error('无法连接集群，请检查网络、证书和当前上下文。');
  }
  return new Error('kubectl 查询失败，请检查 kubeconfig 和集群连接。');
}

function createKube({ env = process.env } = {}) {
  const options = { env, shell: false, windowsHide: true };
  function read(args, signal, { timeout = 30000, maxBuffer = 32 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      childProcess.execFile('kubectl', args, {
        ...options, signal, encoding: 'utf8', timeout, maxBuffer,
      }, (error, stdout, stderr) => {
        if (error) return reject(commandError(error, stderr));
        resolve(stdout);
      });
    });
  }

  async function readJSON(args, signal, settings) {
    const stdout = await read(args, signal, settings);
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error('无法解析 kubectl 输出，请检查 kubectl 版本和配置。');
    }
  }

  function query(args, template, signal) {
    return readJSON([...args, `--output=go-template=${template}`], signal);
  }
  function readText(args, signal) {
    return read(args, signal, { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  }

  return {
    async config({ signal } = {}) {
      const { current, clusters, contexts } = await query(['config', 'view'], configTemplate, signal);
      const servers = new Map(clusters.map(c => [c.name, serverOrigin(c.server)]));
      return {
        current,
        contexts: contexts.map(({ name, namespace, cluster, user }) => ({
          name, namespace, cluster, user, server: servers.get(cluster) ?? '',
        })),
      };
    },
    async version({ context, signal }) {
      // Version discovery is optional and can be denied independently of pod access.
      try {
        const args = ['get', '--raw=/version', contextArg(context), '--request-timeout=5s'];
        const { gitVersion } = await readJSON(args, signal, { timeout: 7000, maxBuffer: 16384 });
        if (typeof gitVersion === 'string' && gitVersion.length <= 128 &&
            /^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(gitVersion)) {
          return gitVersion;
        }
      } catch {
        return '';
      }
      return '';
    },
    async list({ kind, context, namespace, node = '', signal }) {
      if (typeof kind !== 'string' || !Object.hasOwn(templates, kind)) {
        throw new Error('不支持此资源类型。');
      }
      validateNodeFilter(kind, node);
      const args = ['get', kind, contextArg(context), '--request-timeout=20s'];
      if (kind === 'pods') {
        args.push(namespace === '*' ? '--all-namespaces' :
          `--namespace=${resourceName(namespace, '命名空间')}`);
        if (node) args.push(`--field-selector=spec.nodeName=${node}`);
      }
      const rows = await query(args, templates[kind], signal);
      if (kind === 'pods') return rows.map(podRow);
      if (kind === 'nodes') return rows.map(nodeRow);
      return rows;
    },
    async events({ context, namespace, uid, signal }) {
      const ns = resourceName(namespace, '命名空间');
      if (typeof uid !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(uid)) {
        throw new Error('Pod 标识无效。');
      }
      const rows = await query([
        'get', 'events', contextArg(context), '--request-timeout=20s',
        `--namespace=${ns}`, `--field-selector=involvedObject.uid=${uid}`,
      ], eventsTemplate, signal);
      return rows
        .map(event => ({ ...event, count: Number.isFinite(Number(event.count)) ? Number(event.count) : 1 }))
        .sort((a, b) => eventTimestamp(b) - eventTimestamp(a))
        .slice(0, 100);
    },
    async metrics({ context, kind, namespace, signal }) {
      contextArg(context);
      if (kind === 'nodes') {
        const text = await readText(['top', 'nodes', contextArg(context)], signal);
        return { nodes: parseTopNodes(text) };
      }
      if (kind !== 'pods') throw new Error('不支持此资源类型。');
      const args = ['top', 'pods', '--containers', contextArg(context)];
      if (namespace === '*') args.push('--all-namespaces');
      else args.push(`--namespace=${resourceName(namespace, '命名空间')}`);
      const text = await readText(args, signal);
      return { pods: parseTopPods(text, namespace) };
    },
    logs({ context, namespace, pod, container, previous = false, tail = 500 }) {
      if (typeof previous !== 'boolean' || ![100, 500, 1000, 2000].includes(tail)) {
        throw new Error('日志参数无效。');
      }
      return childProcess.spawn('kubectl', [
        'logs', resourceName(pod, 'Pod'), contextArg(context),
        `--namespace=${resourceName(namespace, '命名空间')}`,
        `--container=${resourceName(container, '容器')}`, `--tail=${tail}`,
        '--timestamps=true', previous ? '--previous' : '--follow',
      ], { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    },
  };
}

module.exports = { createKube, validateNodeFilter, parseTopPods, parseTopNodes, formatCpu, formatMemory };
