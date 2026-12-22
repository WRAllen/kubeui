'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { validateNodeFilter } = require('./kube.cjs');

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
    return {
      name: `${prefix}-${suffix}`, created: ago(82530 - i * 360), status: 'Ready',
      ip: `10.${subnet}.0.${10 + i}`, roles, version: 'v1.33.3', os: 'Ubuntu 24.04 LTS',
      arch: 'amd64', cpu: i ? '16' : '4', memory: i ? '32Gi' : '8Gi', unschedulable: false,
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
      const ready = status === 'Running';
      const restarts = status === 'CrashLoopBackOff' ? 8 : i === 0 ? 1 : 0;
      const version = (0x6b8dfbc88 + names.indexOf(app) * 79483 + subnet).toString(16);
      const suffix = (17392937 + i * 953621).toString(36);
      const parent = stateful ? app : `${app}-${job ? '28818420' : version}`;
      const containers = (app === 'api-gateway' ? [app, 'envoy'] : [app]).map((name, j) => ({
        name, image: `registry.example.org/${namespace}/${name}:1.${j ? '31.2' : '8.4'}`,
        type: 'app', ready, restarts: j ? 0 : restarts, state: job ? 'Completed' : status,
      }));
      pods.push({
        name: stateful ? `${app}-0` : `${parent}-${suffix}`, namespace, status, restarts,
        created: ago(pending ? 2 : (i * 319 + 132) % 4350), labels: { app, team: namespace },
        node: pending ? '' : nodes[1 + i % 3].name, ip: pending ? '' : `10.${subnet}.${1 + i % 3}.${18 + i}`,
        owner: `${stateful ? 'StatefulSet' : job ? 'Job' : 'ReplicaSet'}/${parent}`,
        ready: ready ? containers.length : 0, total: containers.length, containers,
      });
    }
  }
  return { pods, namespaces, nodes };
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
    logs(options) {
      const pod = data.get(options.context).pods.find(p =>
        p.namespace === options.namespace && p.name === options.pod);
      return demoLogs(pod, options);
    },
  };
}

module.exports = { createDemo };
