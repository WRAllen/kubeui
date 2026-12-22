'use strict';

const childProcess = require('node:child_process');
const { isIPv6 } = require('node:net');

// Project inside kubectl. In particular, don't send kubeconfig credentials, pod env,
// command arguments, annotations, or termination messages to Electron.
const string = (path, fallback = '') => `{{printf "%q" (or ${path} "${fallback}")}}`;
const bool = path => `{{if ${path}}}true{{else}}false{{end}}`;
const object = fields => '{' + Object.entries(fields)
  .map(([key, expression]) => `"${key}":${expression}`).join(',') + '}';
const array = (path, fields) =>
  `[{{range $i, $_ := ${path}}}{{if $i}},{{end}}${object(fields)}{{end}}]`;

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
const container = { name: string('.name'), image: string('.image') };
const state = {
  name: string('.name'),
  ready: bool('.ready'),
  started: bool('.started'),
  restarts: '{{or .restartCount 0}}',
  running: bool('ne .state.running nil'),
  waiting: '{{if ne .state.waiting nil}}' + string('.state.waiting.reason', 'Waiting') + '{{else}}""{{end}}',
  terminated: bool('ne .state.terminated nil'),
  reason: string('.state.terminated.reason'),
  exit: '{{or .state.terminated.exitCode 0}}',
};
const templates = {
  namespaces: array('.items', { ...common, status: string('.status.phase', 'Unknown') }),
  nodes: array('.items', {
    ...common,
    addresses: array('.status.addresses', { type: string('.type'), address: string('.address') }),
    conditions: array('.status.conditions', { type: string('.type'), status: string('.status') }),
    version: string('.status.nodeInfo.kubeletVersion'),
    os: string('(or .status.nodeInfo.osImage .status.nodeInfo.operatingSystem)'),
    arch: string('.status.nodeInfo.architecture'),
    cpu: string('.status.capacity.cpu'),
    memory: string('.status.capacity.memory'),
    unschedulable: bool('.spec.unschedulable'),
  }),
  pods: array('.items', {
    ...common,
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

function nodeRow({ addresses, conditions, ...node }) {
  const ready = conditions.find(c => c.type === 'Ready')?.status;
  const roles = new Set();
  for (const [key, value] of Object.entries(node.labels)) {
    if (key.startsWith('node-role.kubernetes.io/')) roles.add(key.split('/')[1]);
    if (key === 'kubernetes.io/role' && value) roles.add(value);
  }
  return {
    ...node,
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
  const { name, namespace, created, labels, node, ip, owners } = pod;
  const owner = owners.find(o => o.controller) || owners[0];
  const states = new Map([...pod.initStates, ...pod.appStates, ...pod.ephemeralStates]
    .map(s => [s.name, s]));
  const containers = [];
  let ready = 0, total = 0, restarts = 0;
  for (const type of ['init', 'app', 'ephemeral']) {
    for (const spec of pod[type]) {
      const s = states.get(spec.name);
      containers.push({
        name: spec.name, image: spec.image, type, ready: !!s?.ready,
        restarts: s?.restarts ?? 0, state: containerState(s),
      });
      // Kubernetes counts restartable init containers as sidecars for READY.
      if (type === 'app' || (type === 'init' && spec.restartPolicy === 'Always')) {
        total++;
        if (s?.ready) ready++;
      }
      if (type !== 'ephemeral') restarts += s?.restarts ?? 0;
    }
  }
  return {
    name, namespace, created, labels, node, ip, ready, total, restarts, containers,
    status: podStatus(pod, states), owner: owner ? `${owner.kind}/${owner.name}` : '',
  };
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
  function readJSON(args, signal, { timeout = 30000, maxBuffer = 32 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      childProcess.execFile('kubectl', args, {
        ...options, signal, encoding: 'utf8', timeout, maxBuffer,
      }, (error, stdout, stderr) => {
        if (error) return reject(commandError(error, stderr));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('无法解析 kubectl 输出，请检查 kubectl 版本和配置。'));
        }
      });
    });
  }

  function query(args, template, signal) {
    return readJSON([...args, `--output=go-template=${template}`], signal);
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

module.exports = { createKube, validateNodeFilter };
