'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { validateNodeFilter, formatCpu, formatMemory } = require('./kube.cjs');

const contexts = [
  { name: 'dev-shanghai', namespace: 'commerce', cluster: 'sh-dev-01', user: 'dev-reader',
    server: 'https://api.sh-dev-01.example.org:6443' },
  { name: 'staging-east', namespace: 'default', cluster: 'east-staging-01', user: 'staging-reader',
    server: 'https://api.east-staging-01.example.org:6443' },
];
const workloads = {
  commerce: [
    'api-gateway', 'api-gateway', 'cart-service', 'catalog-api', 'catalog-api',
    'checkout-api', 'inventory-sync', 'order-worker', 'order-worker', 'payment-api',
    'postgres', 'price-import', 'redis', 'shipping-api', 'storefront', 'storefront',
  ],
  default: ['echo-server', 'web-preview', 'web-preview'],
  'kube-system': ['coredns', 'coredns', 'kube-proxy', 'metrics-server'],
  monitoring: ['grafana', 'prometheus', 'alertmanager'],
};

function resources(context) {
  const dev = context === contexts[0].name;
  const prefix = dev ? 'sh' : 'east';
  const subnet = dev ? 21 : 83;
  const now = Date.now();
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const nodes = ['control-01', 'worker-01', 'worker-02', 'worker-03'].map((suffix, i) => {
    const roles = i ? 'worker' : 'control-plane';
    const cpu = i ? '16' : '4';
    const memory = i ? '32Gi' : '8Gi';
    return {
      uid: `demo-${prefix}-node-${i}`,
      name: `${prefix}-${suffix}`, created: ago(82530 - i * 360), status: 'Ready',
      ip: `10.${subnet}.0.${10 + i}`, roles, version: 'v1.33.3', os: 'Ubuntu 24.04 LTS',
      arch: 'amd64', cpu, memory, unschedulable: false,
      kernel: '6.8.0-31-generic', runtime: 'containerd://1.7.20',
      capacityPods: '110', allocatableCpu: cpu, allocatableMemory: memory, allocatablePods: '110',
      taints: i ? [] : [{ key: 'node-role.kubernetes.io/control-plane', value: '', effect: 'NoSchedule' }],
      conditions: [
        ['MemoryPressure', 'False', 'KubeletHasSufficientMemory', 'kubelet has sufficient memory available'],
        ['DiskPressure', 'False', 'KubeletHasNoDiskPressure', 'kubelet has no disk pressure'],
        ['PIDPressure', 'False', 'KubeletHasSufficientPID', 'kubelet has sufficient PID available'],
        ['Ready', 'True', 'KubeletReady', 'kubelet is posting ready status'],
      ].map(([type, status, reason, message]) => ({
        type, status, reason, message,
        lastTransitionTime: ago(82530 - i * 360), lastHeartbeatTime: ago(0.2),
      })),
      labels: { [`node-role.kubernetes.io/${roles}`]: '', 'kubernetes.io/os': 'linux' },
    };
  });
  const namespaces = Object.keys(workloads).map((name, i) => ({
    name, created: ago(41000 + i * 2900), status: 'Active',
    labels: { 'kubernetes.io/metadata.name': name },
  }));
  const pods = [];
  for (const [namespace, names] of Object.entries(workloads)) {
    for (const app of names) {
      const i = pods.length;
      const status = app === 'price-import' ? 'Succeeded' :
        dev && app === 'inventory-sync' ? 'CrashLoopBackOff' :
        dev && app === 'shipping-api' ? 'Pending' : 'Running';
      const stateful = ['postgres', 'redis', 'prometheus'].includes(app);
      const job = status === 'Succeeded';
      const pending = status === 'Pending';
      // One gateway is running but has not passed its readiness probe yet.
      const ready = status === 'Running' && !(dev && i === 0);
      const restarts = status === 'CrashLoopBackOff' ? 8 : i === 0 ? 1 : 0;
      const version = (0x6b8dfbc88 + names.indexOf(app) * 79483 + subnet).toString(16);
      const suffix = (17392937 + i * 953621).toString(36);
      const parent = stateful ? app : `${app}-${job ? '28818420' : version}`;
      const created = ago(pending ? 2 : (i * 319 + 132) % 4350);
      const containers = (app === 'api-gateway' ? [app, 'envoy'] : [app]).map((name, j) => {
        const state = job ? 'Completed' : status;
        const current = containerState(name, state, j ? true : ready, j ? 0 : restarts, created);
        return {
          name, image: `registry.example.org/${namespace}/${name}:1.${j ? '31.2' : '8.4'}`,
          type: 'app', countsForReady: true, ready: current.ready, restarts: current.restarts, state,
          restartPolicy: '',
          requests: { cpu: j ? '25m' : '100m', memory: j ? '32Mi' : '128Mi' },
          limits: { cpu: j ? '100m' : '500m', memory: j ? '128Mi' : '256Mi' },
          status: current,
        };
      });
      const conditions = [
        ['PodScheduled', status === 'Pending' ? 'False' : 'True',
          status === 'Pending' ? 'Unschedulable' : 'Scheduled',
          status === 'Pending' ? '0/4 nodes are available: 1 node(s) had untolerated taint, 3 Insufficient cpu.'
            : `Successfully assigned ${namespace}/${parent}-${suffix} to ${nodes[1 + i % 3].name}`],
        ['Initialized', status === 'Pending' ? 'False' : 'True',
          status === 'Pending' ? 'ContainersNotInitialized' : 'ContainersReady', ''],
        ['ContainersReady', ready ? 'True' : 'False',
          ready ? 'ContainersReady' : job ? 'PodCompleted' : 'ContainersNotReady',
          ready ? '' : `containers with unready status: [${app}]`],
        ['Ready', ready ? 'True' : 'False',
          ready ? 'ContainersReady' : job ? 'PodCompleted' : status === 'Pending' ? 'PodNotReady' : 'ContainersNotReady',
          ready ? '' : `containers with unready status: [${app}]`],
      ].map(([type, value, reason, message]) => ({
        type, status: value, reason, message, lastTransitionTime: created,
      }));
      pods.push({
        uid: `demo-${subnet}-${i}`,
        name: stateful ? `${app}-0` : `${parent}-${suffix}`, namespace, status, restarts,
        created, labels: { app, team: namespace }, conditions,
        node: pending ? '' : nodes[1 + i % 3].name, ip: pending ? '' : `10.${subnet}.${1 + i % 3}.${18 + i}`,
        owner: `${stateful ? 'StatefulSet' : job ? 'Job' : 'ReplicaSet'}/${parent}`,
        ready: containers.filter(c => c.ready).length, total: containers.length, containers,
      });
    }
  }
  return { pods, namespaces, nodes };
}

function containerState(name, state, ready, restarts, created) {
  const emptyLast = {
    running: false, waiting: '', waitingMessage: '', terminated: false,
    reason: '', message: '', exit: 0, signal: 0, finishedAt: '',
  };
  const base = {
    name, ready: !!ready, started: !!ready, restarts, running: false, waiting: '',
    waitingMessage: '', terminated: false, reason: '', message: '', exit: 0, signal: 0,
    startedAt: '', finishedAt: '', lastState: emptyLast,
  };
  if (state === 'Running') return { ...base, running: true, startedAt: created };
  if (state === 'Completed') {
    return { ...base, terminated: true, reason: 'Completed', finishedAt: new Date(Date.now() - 600_000).toISOString() };
  }
  if (state === 'CrashLoopBackOff') {
    return {
      ...base, waiting: state,
      waitingMessage: `back-off 5m0s restarting failed container=${name}`,
      lastState: {
        ...emptyLast, terminated: true, reason: 'Error', message: 'connection refused', exit: 1,
        finishedAt: new Date(Date.now() - 300_000).toISOString(),
      },
    };
  }
  if (state === 'Pending') {
    return { ...base, waiting: 'ContainerCreating', waitingMessage: 'Container is waiting to start.' };
  }
  return base;
}

function demoEvents(pod) {
  const now = Date.now();
  const at = minutes => new Date(now - minutes * 60_000).toISOString();
  const label = pod.namespace + '/' + pod.name;
  const container = pod.containers?.[0]?.name || pod.name;
  const events = [{
    type: 'Normal', reason: 'Scheduled', count: 1, first: at(60), last: at(60), eventTime: '', seriesLast: '',
    name: label + '.scheduled',
    message: pod.node ? `Successfully assigned ${label} to ${pod.node}` : 'Pod is waiting to be scheduled.',
  }];
  if (pod.status === 'Running') {
    events.unshift({
      type: 'Normal', reason: 'Started', count: 1, first: at(2), last: at(2), eventTime: '', seriesLast: '',
      name: label + '.started', message: `Started container ${container}`,
    });
    events.unshift({
      type: 'Normal', reason: 'Pulled', count: 1, first: at(3), last: at(3), eventTime: '', seriesLast: '',
      name: label + '.pulled', message: 'Successfully pulled image in 1.2s',
    });
  }
  if (pod.status === 'Pending') {
    events.unshift({
      type: 'Warning', reason: 'FailedScheduling', count: 3, first: at(30), last: at(1),
      eventTime: '', seriesLast: '', name: label + '.scheduling',
      message: '0/4 nodes are available: 1 node(s) had untolerated taint, 3 Insufficient cpu.',
    });
  }
  if (pod.status === 'CrashLoopBackOff') {
    events.unshift({
      type: 'Warning', reason: 'BackOff', count: Math.max(1, pod.restarts), first: at(45), last: at(0.2),
      eventTime: '', seriesLast: '', name: label + '.backoff',
      message: `Back-off 5m0s restarting failed container=${container} pod=${label}`,
    });
    events.unshift({
      type: 'Warning', reason: 'Unhealthy', count: 2, first: at(35), last: at(5),
      eventTime: '', seriesLast: '', name: label + '.unhealthy', message: 'Readiness probe failed: connection refused',
    });
  }
  if (pod.status === 'Succeeded') {
    events.unshift({
      type: 'Normal', reason: 'Completed', count: 1, first: at(20), last: at(20), eventTime: '', seriesLast: '',
      name: label + '.completed', message: `Job completed for container ${container}`,
    });
  }
  return events.sort((a, b) => Date.parse(b.last) - Date.parse(a.last));
}

function demoMetrics(resources, kind, namespace) {
  if (kind === 'nodes') {
    return resources.nodes.map((node, i) => {
      const cpuPercent = 12 + ((i * 13) % 50);
      const memoryPercent = 28 + ((i * 17) % 45);
      const cpuMilli = Math.round(Number(node.cpu) * 1000 * cpuPercent / 100);
      const memoryGi = Number(String(node.memory).replace('Gi', ''));
      const memoryBytes = Math.round(memoryGi * 1024 ** 3 * memoryPercent / 100);
      return {
        name: node.name, cpu: formatCpu(cpuMilli), memory: formatMemory(memoryBytes),
        cpuMilli, memoryBytes, cpuPercent, memoryPercent,
      };
    });
  }
  return resources.pods.flatMap((pod, index) => {
    if (namespace !== '*' && pod.namespace !== namespace) return [];
    if (pod.status !== 'Running') return [];
    const containers = pod.containers.map((container, j) => {
      const cpu = 4 + ((index * 17 + j * 13) % 60);
      const memory = (20 + ((index * 11 + j * 23) % 80)) * 1024 * 1024;
      return { name: container.name, cpu: formatCpu(cpu), memory: formatMemory(memory), cpuMilli: cpu, memoryBytes: memory };
    });
    const cpuMilli = containers.reduce((sum, item) => sum + item.cpuMilli, 0);
    const memoryBytes = containers.reduce((sum, item) => sum + item.memoryBytes, 0);
    return [{
      namespace: pod.namespace, name: pod.name,
      cpu: formatCpu(cpuMilli), memory: formatMemory(memoryBytes), cpuMilli, memoryBytes, containers,
    }];
  });
}

function logMessage(app, seq) {
  const id = 10000 + seq;
  if (app === 'inventory-sync') {
    return ['INFO   connecting to postgres', 'WARN   retrying in 2s', 'ERROR  connection refused'][seq % 3];
  }
  if (app === 'price-import') return `INFO   loaded batch=${seq}  rows=200`;
  if (app === 'order-worker') return `INFO   processed order=${id}  queue=orders`;
  if (app === 'redis') return `INFO   memory=142MiB  keys=${id}  hit_rate=98.6%`;
  if (app === 'postgres') return `INFO   checkpoint complete  buffers=${74 + seq % 47}`;
  if (seq % 29 === 0) return 'ERROR  upstream timeout  service=inventory  retry=1';
  if (seq % 11 === 0) return 'WARN   slow query  table=orders  duration=328ms  ' +
    'operation=fetch_recent_orders  rows=128  pool=read_replica  timeout=500ms  ' +
    'region=shanghai  endpoint=/api/v1/orders  request_id=af381cb6-7e63-4691-9fda-' + String(id).padStart(12, '0');
  if (seq % 7 === 0) return 'DEBUG  cache hit  key=catalog:featured';
  const path = ['products', 'checkout', 'orders', 'cart', 'shipping'][seq % 5];
  return `INFO   ${path === 'checkout' ? 'POST' : 'GET '} /api/v1/${path}  200  ${6 + (seq * 17 % 43)}ms`;
}

function demoLogs(row, { container, previous, tail = 500 }) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  let timer;
  function finish(code, signal = null) {
    if (child.stdout.writableEnded) return false;
    clearInterval(timer);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code, signal);
    return true;
  }
  child.kill = (signal = 'SIGTERM') => finish(null, signal);
  queueMicrotask(() => {
    if (child.stdout.writableEnded) return;
    const source = row?.containers.find(c => c.name === container);
    if (!source || row.status === 'Pending' || (previous && !source.restarts)) {
      child.stderr.write('Error from server (BadRequest): container logs are not available');
      return finish(1);
    }
    let seq = 0;
    const last = Date.now() - (previous ? 540_000 : 0);
    function write() {
      const stamp = new Date(last + (++seq - tail) * 400).toISOString();
      const message = logMessage(container, seq);
      child.stdout.write(`${stamp} ${message}  source=${container}\n`);
    }
    for (let i = 0; i < tail; i++) write();
    if (previous || row.status !== 'Running') return finish(0);
    timer = setInterval(write, 400);
  });
  return child;
}

function createDemo() {
  const data = new Map(contexts.map(({ name }) => [name, resources(name)]));
  return {
    async config() { return { current: contexts[0].name, contexts }; },
    async version({ context, signal }) {
      signal?.throwIfAborted();
      return context === contexts[0].name ? 'v1.33.3' : 'v1.33.5';
    },
    async list({ kind, context, namespace, node = '', signal }) {
      signal?.throwIfAborted();
      validateNodeFilter(kind, node);
      const rows = data.get(context)[kind];
      if (kind !== 'pods') return rows;
      return rows.filter(p => (namespace === '*' || p.namespace === namespace) && (!node || p.node === node));
    },
    async events({ context, namespace, uid, signal }) {
      signal?.throwIfAborted();
      if (typeof uid !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(uid)) {
        throw new Error('Pod 标识无效。');
      }
      const pod = data.get(context)?.pods.find(p => p.namespace === namespace && p.uid === uid);
      return pod ? demoEvents(pod) : [];
    },
    async metrics({ context, kind, namespace, signal }) {
      signal?.throwIfAborted();
      if (kind !== 'pods' && kind !== 'nodes') throw new Error('不支持此资源类型。');
      const rows = data.get(context);
      return kind === 'nodes' ? { nodes: demoMetrics(rows, kind, '') }
        : { pods: demoMetrics(rows, kind, namespace) };
    },
    logs(options) {
      const pod = data.get(options.context).pods.find(p =>
        p.namespace === options.namespace && p.name === options.pod);
      return demoLogs(pod, options);
    },
  };
}

module.exports = { createDemo };
