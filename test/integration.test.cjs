'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Serve the discovery endpoints too, so every request from the real kubectl
// (including discovery and the pod lookup made by logs) can be checked here.
const creationTimestamp = '2026-01-01T00:00:00Z';
const pod = {
  apiVersion: 'v1', kind: 'Pod',
  metadata: { name: 'web-0', namespace: 'blue', uid: 'pod-uid-1', creationTimestamp, labels: { tier: 'web' } },
  spec: {
    nodeName: 'node-1',
    containers: [{
      name: 'app', image: 'app:1',
      resources: {
        requests: { cpu: '100m', memory: '64Mi' },
        limits: { cpu: '500m', memory: '128Mi' },
      },
    }],
  },
  status: {
    phase: 'Running', podIP: '10.0.0.1',
    conditions: [{
      type: 'Ready', status: 'False', reason: 'ContainersNotReady',
      message: 'containers with unready status: [app]', lastTransitionTime: creationTimestamp,
    }],
    containerStatuses: [{
      name: 'app', ready: false, restartCount: 3,
      state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s' } },
      lastState: { terminated: { reason: 'OOMKilled', message: 'out of memory', exitCode: 137, signal: 9, finishedAt: creationTimestamp } },
    }],
  },
};
const node = {
  apiVersion: 'v1', kind: 'Node',
  metadata: { name: 'node-1', creationTimestamp, labels: { 'node-role.kubernetes.io/worker': '' } },
  spec: { taints: [{ key: 'dedicated', value: 'gpu', effect: 'NoSchedule' }] },
  status: {
    conditions: [{ type: 'Ready', status: 'True' }],
    addresses: [{ type: 'InternalIP', address: '10.0.0.2' }],
    nodeInfo: {
      kubeletVersion: 'v1.32.0', architecture: 'arm64', operatingSystem: 'linux',
      kernelVersion: '6.8.0', containerRuntimeVersion: 'containerd://1.7.20',
    },
    capacity: { cpu: '8', memory: '16Gi' },
    allocatable: { cpu: '7500m', memory: '15Gi', pods: '110' },
  },
};
const ns = {
  apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'blue', creationTimestamp }, status: { phase: 'Active' },
};
const list = item => ({ apiVersion: 'v1', kind: item.kind + 'List', items: [item] });
const event = {
  apiVersion: 'v1', kind: 'Event',
  metadata: { name: 'web-0.1', namespace: 'blue' },
  involvedObject: { kind: 'Pod', namespace: 'blue', name: 'web-0', uid: 'pod-uid-1' },
  type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container', count: 3,
  firstTimestamp: creationTimestamp, lastTimestamp: '2026-01-01T00:05:00Z',
};
const routes = new Map([
  ['/version', { gitVersion: 'v1.32.3+k3s1', gitCommit: 'ignored' }],
  ['/api', { kind: 'APIVersions', versions: ['v1'] }],
  ['/apis', { kind: 'APIGroupList', groups: [] }],
  ['/api/v1', {
    kind: 'APIResourceList', groupVersion: 'v1',
    resources: [
      ...[ns, pod, node].map(({ kind }) => ({
        name: kind.toLowerCase() + 's', kind, namespaced: kind === 'Pod', verbs: ['get', 'list'],
      })),
      { name: 'events', kind: 'Event', namespaced: true, verbs: ['get', 'list'] },
    ],
  }],
  ['/api/v1/namespaces', list(ns)],
  ['/api/v1/nodes', list(node)],
  ['/api/v1/pods', list(pod)],
  ['/api/v1/namespaces/blue/pods', list(pod)],
  ['/api/v1/namespaces/blue/pods/web-0', pod],
  ['/api/v1/namespaces/blue/events', list(event)],
]);

test('real kubectl uses the supplied kubeconfig and only sends GETs to a local fixture', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kubeui-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: dir, USERPROFILE: dir, KUBECONFIG: path.join(dir, 'config'),
  };
  const probe = spawnSync('kubectl', ['version', '--client'], { env });
  if (probe.error?.code === 'ENOENT') return t.skip('kubectl is not installed');
  assert.equal(probe.status, 0, String(probe.error || probe.stderr));

  const requests = [];
  const logPath = '/api/v1/namespaces/blue/pods/web-0/log';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, url });
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (url.pathname === logPath) {
      const line = url.searchParams.get('previous') === 'true' ? '上一次启动' : '实时日志';
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(line + '\n');
    }
    const data = routes.get(url.pathname);
    if (!data) return res.writeHead(404).end();
    const selector = url.searchParams.get('fieldSelector');
    if (data.kind === 'PodList' && selector) {
      const items = data.items.filter(item => selector === 'spec.nodeName=' + item.spec.nodeName);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...data, items }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  });
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('localhost listeners are disabled');
    throw error;
  }
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(env.KUBECONFIG, JSON.stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'mock',
    clusters: [
      { name: 'local', cluster: { server: origin } },
      { name: 'proxy', cluster: { server: origin + '/proxy/cluster?key=hidden#fragment' } },
    ],
    contexts: [
      { name: 'mock', context: { cluster: 'local', namespace: 'blue', user: 'test-reader' } },
      { name: 'fallback', context: { cluster: 'proxy' } },
    ],
    users: [{ name: 'test-reader', user: { token: 'unused-fixture-value' } }],
  }), { mode: 0o600 });

  const kube = require('../src/kube.cjs').createKube({ env });
  const config = await kube.config();
  assert.equal(config.current, 'mock');
  assert.deepEqual(Object.fromEntries(config.contexts.map(c => [c.name, c])), {
    mock: { name: 'mock', namespace: 'blue', cluster: 'local', user: 'test-reader', server: origin },
    fallback: { name: 'fallback', namespace: 'default', cluster: 'proxy', user: '', server: origin },
  });
  assert.deepEqual(Object.keys(config).sort(), ['contexts', 'current']);
  const context = config.current;
  assert.equal(await kube.version({ context }), 'v1.32.3+k3s1');
  const [space] = await kube.list({ kind: 'namespaces', context });
  assert.deepEqual([space.name, space.status], ['blue', 'Active']);
  const [worker] = await kube.list({ kind: 'nodes', context });
  assert.deepEqual([worker.name, worker.status, worker.ip, worker.roles], ['node-1', 'Ready', '10.0.0.2', 'worker']);
  assert.deepEqual([worker.conditions[0].type, worker.conditions[0].status], ['Ready', 'True']);
  assert.deepEqual([worker.allocatableCpu, worker.allocatableMemory, worker.allocatablePods],
    ['7500m', '15Gi', '110']);
  assert.deepEqual([worker.kernel, worker.runtime, worker.taints[0].key, worker.taints[0].effect],
    ['6.8.0', 'containerd://1.7.20', 'dedicated', 'NoSchedule']);
  const [web] = await kube.list({ kind: 'pods', context, namespace: '*' });
  assert.deepEqual([web.name, web.status, web.ready, web.total, web.restarts],
    ['web-0', 'CrashLoopBackOff', 0, 1, 3]);
  assert.equal(web.uid, 'pod-uid-1');
  assert.deepEqual([web.conditions[0].type, web.conditions[0].reason],
    ['Ready', 'ContainersNotReady']);
  assert.deepEqual(web.containers[0].requests, { cpu: '100m', memory: '64Mi' });
  assert.deepEqual(web.containers[0].limits, { cpu: '500m', memory: '128Mi' });
  assert.deepEqual([web.containers[0].status.waitingMessage, web.containers[0].status.lastState.reason,
    web.containers[0].status.lastState.exit], ['back-off 5m0s', 'OOMKilled', 137]);
  const podEvents = await kube.events({ context, namespace: web.namespace, uid: web.uid });
  assert.deepEqual([podEvents[0].reason, podEvents[0].message, podEvents[0].count],
    ['BackOff', 'Back-off restarting failed container', 3]);
  assert.deepEqual(await kube.list({ kind: 'pods', context, namespace: 'blue' }), [web]);
  for (const namespace of ['*', 'blue']) {
    const route = namespace === '*' ? '/api/v1/pods' : '/api/v1/namespaces/blue/pods';
    assert.deepEqual(await kube.list({ kind: 'pods', context, namespace, node: worker.name }), [web]);
    assert.deepEqual(await kube.list({ kind: 'pods', context, namespace, node: 'node-10' }), []);
    const selectors = requests.filter(({ url }) => url.pathname === route)
      .map(({ url }) => url.searchParams.getAll('fieldSelector'));
    assert.deepEqual(selectors, [[], ['spec.nodeName=node-1'], ['spec.nodeName=node-10']]);
  }

  for (const previous of [true, false]) {
    const child = kube.logs({
      context, namespace: web.namespace, pod: web.name, container: web.containers[0].name,
      previous, tail: 100,
    });
    let output = '', errors = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk });
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, errors);
    assert.equal(output.trim(), previous ? '上一次启动' : '实时日志');
    const { searchParams: params } = requests.findLast(({ url }) => url.pathname === logPath).url;
    assert.equal(params.get('tailLines'), '100');
    assert.equal(params.get('container'), 'app');
    assert.equal(params.get('timestamps'), 'true');
    assert.equal(params.get(previous ? 'previous' : 'follow'), 'true');
  }
  for (const { method, url } of requests) assert.equal(method, 'GET', url.pathname);
  for (const route of ['/version', '/api/v1/pods', '/api/v1/namespaces/blue/pods']) {
    assert.ok(requests.some(({ url }) => url.pathname === route), route);
  }
});
