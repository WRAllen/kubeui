'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createKube, parseTopPods, parseTopNodes } = require('../src/kube.cjs');
const { createDemo } = require('../src/demo.cjs');

const context = 'lab (east)/dev@demo';
const request = { context, namespace: 'payments', pod: 'app-2.beta', container: 'main' };

function fixture(t, ...responses) {
  const env = { KUBECONFIG: '/mock/kubie-session' };
  const calls = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, cb) => {
    calls.push({ file, args, options });
    const data = responses.shift();
    if (data instanceof Error) cb(data, '', data.message);
    else cb(null, typeof data === 'string' ? data : JSON.stringify(data), '');
  });
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const child = { file, args, options };
    calls.push(child);
    return child;
  });
  return { kube: createKube({ env }), calls, env };
}

test('re-reads the inherited session and pins queries without rewriting the context', async t => {
  const first = { current: 'one', contexts: [{ name: 'one', namespace: 'default', cluster: 'edge', user: '' }] };
  const next = { current: context, contexts: [{ name: context, namespace: 'payments', cluster: 'demo', user: 'reader' }] };
  const { kube, calls, env } = fixture(t,
    { ...first, clusters: [{ name: 'edge', server: 'https://edge.example.org:6443' }] },
    { ...next, clusters: [{ name: 'demo', server: 'https://demo.example.org:443/' }] },
    [], []);
  const signal = new AbortController().signal;
  assert.deepEqual(await kube.config(), {
    current: 'one', contexts: [{ ...first.contexts[0], server: 'https://edge.example.org:6443' }],
  });
  assert.deepEqual(await kube.config({ signal }), {
    current: context, contexts: [{ ...next.contexts[0], server: 'https://demo.example.org' }],
  });
  await kube.list({ kind: 'pods', context, namespace: '*', signal });
  await kube.list({ kind: 'pods', context, namespace: 'payments' });
  assert.deepEqual(calls[0].args.slice(0, 2), ['config', 'view']);
  assert.match(calls[0].args.at(-1), /\.context\.cluster/);
  assert.match(calls[0].args.at(-1), /\.context\.user/);
  assert.match(calls[0].args.at(-1), /\.cluster\.server/);
  assert.doesNotMatch(calls[0].args.at(-1), /\.users|\.token|\.password|certificate|proxy-url/);
  assert.equal(calls[1].options.signal, signal);
  assert.equal(calls[2].options.signal, signal);
  assert.ok(calls[2].args.includes('--all-namespaces'));
  assert.ok(calls[3].args.includes('--namespace=payments'));
  assert.ok(calls[3].args.includes('--context=' + context));
  for (const { file, args, options } of calls) {
    assert.equal(file, 'kubectl');
    assert.equal(options.env, env);
    assert.equal(options.shell, false);
    assert.ok(options.timeout > 0 && Number.isFinite(options.maxBuffer));
    assert.match(args.at(-1), /^--output=go-template=/);
    assert.doesNotMatch(args.join(' '), /--raw|\.users|\.env|\.annotations|\.command|\.args\b/);
  }
});

test('node scope adds exactly one pod field selector and preserves the namespace', async t => {
  const { kube, calls } = fixture(t, [], [], [], [], []);
  for (const [namespace, node] of [
    ['*', 'worker-02.prod.example.org'], ['blue', '10.0.1.22'], ['*', '2001:db8::3'], ['blue', ''], ['*', undefined],
  ]) {
    await kube.list({ kind: 'pods', context, namespace, node });
    const { args } = calls.at(-1);
    assert.ok(args.includes(namespace === '*' ? '--all-namespaces' : '--namespace=blue'));
    assert.deepEqual(args.filter(a => a.startsWith('--field-selector')),
      node ? ['--field-selector=spec.nodeName=' + node] : []);
  }
});

test('rejects invalid node filters and unrelated resource kinds before querying', async t => {
  const { kube, calls } = fixture(t);
  const demo = createDemo();
  for (const client of [kube, demo]) {
    for (const node of ['--help', 'a..b', 'name,metadata.name=x', 'a=b', 'a/b', 'a b', 'node\n',
      'x'.repeat(254), '::1%scope', 'node;', 'NODE', '*', false, null, ['node-1']]) {
      await assert.rejects(client.list({ kind: 'pods', context, namespace: '*', node }), /节点名称无效/);
    }
    for (const kind of ['namespaces', 'nodes']) {
      await assert.rejects(client.list({ kind, context, node: 'worker-1' }), /只有 Pod/);
    }
  }
  assert.equal(calls.length, 0);
});

test('demo applies exact node and namespace scopes together, excluding unscheduled pods', async () => {
  const demo = createDemo();
  const query = { kind: 'pods', context: (await demo.config()).current, namespace: '*' };
  const all = await demo.list(query);
  const node = all.find(p => p.node).node;
  const onNode = await demo.list({ ...query, node });
  assert.ok(onNode.length && onNode.length < all.length);
  assert.deepEqual(onNode, all.filter(p => p.node === node));
  const namespace = onNode[0].namespace;
  assert.deepEqual(await demo.list({ ...query, node, namespace }), onNode.filter(p => p.namespace === namespace));
  assert.deepEqual(await demo.list({ ...query, node: node.slice(0, -1) }), []);
  assert.deepEqual(await demo.list({ ...query, node: '' }), all);
});

test('context server includes only HTTP(S) origins and never exposes URL secrets', async t => {
  const clusters = [
    { name: 'edge', server: 'https://alice:secret@[2001:db8::1]:6443/k8s/proxy?token=secret#fragment' },
    { name: 'bad', server: 'https://bad host/secret' },
    { name: 'unsupported', server: 'file:///secret' },
    { name: 'empty', server: '' },
  ];
  const contexts = ['bad', 'edge', 'unsupported', 'missing', 'empty'].map(cluster =>
    ({ name: cluster + '-context', namespace: 'blue', cluster, user: 'reader' }));
  const { kube } = fixture(t, { current: 'edge-context', contexts, clusters });
  const config = await kube.config();
  assert.deepEqual(config.contexts.map(c => c.server), ['', 'https://[2001:db8::1]:6443', '', '', '']);
  assert.deepEqual(config.contexts[1], { ...contexts[1], server: 'https://[2001:db8::1]:6443' });
  assert.doesNotMatch(JSON.stringify(config), /alice|secret|proxy|token|fragment/);
});

test('only reads the selected server version with a fixed path and small output limit', async t => {
  const { kube, calls, env } = fixture(t, { gitVersion: 'v1.33.5-rc.1+vendor.2', gitCommit: 'ignored' });
  const signal = new AbortController().signal;
  assert.equal(await kube.version({ context, signal }), 'v1.33.5-rc.1+vendor.2');
  assert.equal(calls.length, 1);
  const [{ file, args, options }] = calls;
  assert.equal(file, 'kubectl');
  assert.deepEqual(args, ['get', '--raw=/version', '--context=' + context, '--request-timeout=5s']);
  assert.equal(options.env, env);
  assert.equal(options.signal, signal);
  assert.equal(options.shell, false);
  assert.ok(options.maxBuffer <= 16384 && options.timeout > 0 && options.timeout < 10000);
});

test('server version is optional and never forwards unexpected data or server errors', async t => {
  const invalid = [new Error('Forbidden: sensitive payload'), {}, null,
    { gitVersion: ['v1.30.0'] }, { gitVersion: 'v1.30.0\nunsafe' }, { gitVersion: 'v1.30.0-' + 'a'.repeat(150) }];
  const { kube, calls } = fixture(t, ...invalid);
  for (const _ of invalid) assert.equal(await kube.version({ context }), '');
  assert.equal(await kube.version({ context: '' }), '');
  assert.equal(calls.length, invalid.length);
});

test('only accepts the three resources and strictly validates log inputs before spawn', async t => {
  const { kube, calls } = fixture(t);
  for (const kind of ['secrets', 'exec', '--raw', '__proto__', 'constructor', ['pods']]) {
    await assert.rejects(kube.list({ kind, context, namespace: '*' }));
  }
  await assert.rejects(kube.list({ kind: 'nodes', context: '' }));
  await assert.rejects(kube.list({ kind: 'pods', context, namespace: '--all' }));
  for (const bad of [
    { context: '\n' }, { context: null }, { namespace: '*' }, { namespace: 'a.b' },
    { namespace: 'x'.repeat(64) }, { pod: '--help' }, { pod: 'a..b' }, { pod: 'deployment/test' },
    { pod: 'x'.repeat(254) }, { container: 'bad;arg' }, { container: '' }, { previous: 'false' },
    { tail: 0 }, { tail: -1 }, { tail: '100' }, { tail: 2001 },
  ]) assert.throws(() => kube.logs({ ...request, ...bad }));
  assert.equal(calls.length, 0);
});

test('streams live logs and snapshots previous logs with bounded line counts', t => {
  const { kube, env } = fixture(t);
  for (const tail of [100, 500, 1000, 2000]) {
    for (const previous of [false, true]) {
      const { file, args, options } = kube.logs({ ...request, previous, tail });
      assert.equal(file, 'kubectl');
      assert.deepEqual(args, [
        'logs', request.pod, '--context=' + context, '--namespace=payments', '--container=main',
        '--tail=' + tail, '--timestamps=true', previous ? '--previous' : '--follow',
      ]);
      assert.equal(options.env, env);
      assert.equal(options.shell, false);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    }
  }
});

test('matches states by name and counts sidecars, excluding ephemeral and completed init from READY', async t => {
  const pod = {
    name: 'p', namespace: 'test', labels: {}, phase: 'Running',
    owners: [{ kind: 'Other', name: 'x' }, { kind: 'ReplicaSet', name: 'rs', controller: true }],
    init: [{ name: 'setup' }, { name: 'proxy', restartPolicy: 'Always' }],
    app: [{ name: 'app' }, { name: 'second' }], ephemeral: [{ name: 'debug' }],
    initStates: [
      { name: 'setup', terminated: true, exit: 0, restarts: 1 },
      { name: 'proxy', running: true, ready: true },
    ],
    appStates: [
      { name: 'second', waiting: 'CrashLoopBackOff', restarts: 7 },
      { name: 'app', running: true, ready: true },
    ],
    ephemeralStates: [],
  };
  const { kube } = fixture(t, [
    pod, { ...pod, deleting: true }, { ...pod, initStates: [] },
    { ...pod, initStates: [{ name: 'setup', waiting: 'ImagePullBackOff' }] },
  ]);
  const [row, deleting, pending, failed] = await kube.list({ kind: 'pods', context, namespace: '*' });
  assert.equal(row.owner, 'ReplicaSet/rs');
  assert.deepEqual([row.ready, row.total, row.restarts], [2, 3, 8]);
  assert.deepEqual(row.containers.filter(c => c.countsForReady).map(c => c.name), ['proxy', 'app', 'second']);
  assert.deepEqual(row.containers.map(c => c.state),
    ['Completed', 'Running', 'Running', 'CrashLoopBackOff', 'Pending']);
  assert.equal(row.containers.at(-1).type, 'ephemeral');
  assert.equal(row.status, 'CrashLoopBackOff');
  assert.equal(deleting.status, 'Terminating');
  assert.equal(pending.status, 'Init:0/2');
  assert.equal(failed.status, 'Init:ImagePullBackOff');
});

test('node status uses Ready, prefers internal IP and de-duplicates roles', async t => {
  const { kube } = fixture(t, [{
    labels: { 'node-role.kubernetes.io/worker': '', 'kubernetes.io/role': 'worker' },
    conditions: [{ type: 'MemoryPressure', status: 'True' }, { type: 'Ready', status: 'False' }],
    addresses: [{ type: 'ExternalIP', address: '192.0.2.1' }, { type: 'InternalIP', address: '10.0.0.3' }],
    unschedulable: true,
  }]);
  const [node] = await kube.list({ kind: 'nodes', context });
  assert.deepEqual([node.roles, node.ip, node.status, node.unschedulable],
    ['worker', '10.0.0.3', 'NotReady', true]);
});

test('never forwards kubectl diagnostic payloads and preserves cancellation', async t => {
  const aborted = Object.assign(new Error('Aborted'), { name: 'AbortError' });
  const { kube } = fixture(t,
    new Error('Forbidden: sensitive payload'), new Error('sensitive payload'), aborted);
  await assert.rejects(kube.list({ kind: 'nodes', context }), /权限/);
  await assert.rejects(kube.config(), err => !err.message.includes('sensitive'));
  await assert.rejects(kube.config(), { name: 'AbortError' });
});

test('projects pod conditions, container resources, state messages and last state', async t => {
  const pod = {
    uid: 'pod-uid-1', name: 'web', namespace: 'blue', labels: { tier: 'web' }, phase: 'Running',
    owners: [], init: [], ephemeral: [],
    app: [{
      name: 'app', image: 'web:1',
      requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '500m', memory: '128Mi' },
    }],
    initStates: [], ephemeralStates: [],
    appStates: [{
      name: 'app', ready: false, started: false, restarts: 4, running: false,
      waiting: 'CrashLoopBackOff', waitingMessage: 'back-off 5m0s',
      terminated: false, reason: '', message: '', exit: 0, signal: 0, startedAt: '', finishedAt: '',
      lastState: {
        running: false, waiting: '', waitingMessage: '', terminated: true,
        reason: 'OOMKilled', message: 'out of memory', exit: 137, signal: 9,
        finishedAt: '2026-01-01T00:00:00Z',
      },
    }],
    conditions: [{
      type: 'Ready', status: 'False', reason: 'ContainersNotReady',
      message: 'containers with unready status: [app]', lastTransitionTime: '2026-01-01T00:00:00Z',
    }],
  };
  const { kube } = fixture(t, [pod]);
  const [row] = await kube.list({ kind: 'pods', context, namespace: 'blue' });
  assert.equal(row.uid, 'pod-uid-1');
  assert.deepEqual(row.conditions, pod.conditions);
  assert.equal(row.status, 'CrashLoopBackOff');
  const container = row.containers[0];
  assert.deepEqual(container.requests, { cpu: '100m', memory: '64Mi' });
  assert.deepEqual(container.limits, { cpu: '500m', memory: '128Mi' });
  assert.equal(container.restartPolicy, '');
  assert.equal(container.status.waitingMessage, 'back-off 5m0s');
  assert.equal(container.status.lastState.terminated, true);
  assert.equal(container.status.lastState.reason, 'OOMKilled');
  assert.equal(container.status.lastState.message, 'out of memory');
  assert.equal(container.status.lastState.exit, 137);
  assert.equal(container.status.lastState.signal, 9);
});

test('reads pod events by UID, normalizes counts and sorts newest first', async t => {
  const old = {
    type: 'Normal', reason: 'Scheduled', message: 'assigned', count: 1,
    first: '2026-01-01T00:00:00Z', last: '2026-01-01T00:00:00Z',
    eventTime: '', seriesLast: '', name: 'ev-scheduled',
  };
  const recent = {
    type: 'Warning', reason: 'BackOff', message: 'restarting failed container', count: '3',
    first: '2026-01-01T00:00:00Z', last: '', eventTime: '',
    seriesLast: '2026-01-01T01:00:00Z', name: 'ev-backoff',
  };
  const { kube, calls } = fixture(t, [old, recent]);
  const signal = new AbortController().signal;
  const events = await kube.events({ context, namespace: 'payments', uid: 'abc-123', signal });
  assert.deepEqual(events.map(event => event.reason), ['BackOff', 'Scheduled']);
  assert.equal(events[0].count, 3);
  assert.equal(calls.length, 1);
  const [{ file, args, options }] = calls;
  assert.equal(file, 'kubectl');
  assert.deepEqual(args.slice(0, 2), ['get', 'events']);
  assert.ok(args.includes('--context=' + context));
  assert.ok(args.includes('--namespace=payments'));
  assert.ok(args.includes('--field-selector=involvedObject.uid=abc-123'));
  assert.match(args.at(-1), /^--output=go-template=/);
  assert.doesNotMatch(args.join(' '), /\.users|\.env\b|\.annotations|\.command/);
  assert.equal(options.signal, signal);
  assert.equal(options.shell, false);
  for (const uid of ['', 'a b', 'a/b', 'x'.repeat(129), null, undefined]) {
    await assert.rejects(kube.events({ context, namespace: 'payments', uid }), /Pod 标识无效/);
  }
  await assert.rejects(kube.events({ context, namespace: 'bad name', uid: 'abc-123' }), /命名空间名称无效/);
  assert.equal(calls.length, 1);
});

test('parses kubectl top pod containers and node usage', () => {
  const pods = parseTopPods([
    'NAMESPACE   POD      NAME     CPU(cores)   MEMORY(bytes)',
    'blue        web-0    app      3m           12Mi',
    'blue        web-0    sidecar  1m           4Mi',
    'blue        other    app      0m           1Mi',
  ].join('\n'), '*');
  assert.equal(pods.length, 2);
  const web = pods.find(pod => pod.name === 'web-0');
  assert.deepEqual([web.namespace, web.cpu, web.cpuMilli, web.memory, web.memoryBytes],
    ['blue', '4m', 4, '16Mi', 16 * 1024 * 1024]);
  assert.deepEqual(web.containers.map(container => container.name), ['app', 'sidecar']);
  assert.equal(web.containers[0].memory, '12Mi');
  assert.equal(parseTopPods('POD NAME CPU(cores) MEMORY(bytes)\napp app 2m 8Mi', 'payments')[0].namespace,
    'payments');
  const legacy = parseTopPods('NAME CONTAINER CPU(cores) MEMORY(bytes)\napp app 2m 8Mi\napp sidecar 1m 2Mi',
    'payments');
  assert.equal(legacy[0].cpu, '3m');
  assert.equal(legacy[0].containers.length, 2);
  const nodes = parseTopNodes('NAME CPU(cores) CPU% MEMORY(bytes) MEMORY%\nnode-1 120m 4% 512Mi 2%\n');
  assert.deepEqual(nodes, [{
    name: 'node-1', cpu: '120m', memory: '512Mi', cpuMilli: 120,
    memoryBytes: 512 * 1024 * 1024, cpuPercent: 4, memoryPercent: 2,
  }]);
});

test('scales container memory and keeps the original quantity and unrounded sum', () => {
  const [pod, edge] = parseTopPods([
    'POD NAME CPU(cores) MEMORY(bytes)',
    'model prefill 3370m 1059734Mi',
    'model decode 5236m 375380Mi',
    'edge small 1m 1023Mi',
    'edge large 1m 1024Mi',
  ].join('\n'), 'default');
  assert.deepEqual(pod.containers.map(c => [c.memory, c.memoryRaw]), [
    ['1.01Ti', '1059734Mi'], ['366.58Gi', '375380Mi'],
  ]);
  assert.equal(pod.memoryBytes, 1435114 * 1024 ** 2);
  assert.equal(pod.memory, '1.37Ti');
  assert.deepEqual(edge.containers.map(c => c.memory), ['1023Mi', '1Gi']);
});

test('reads metrics for pods and nodes and validates targets', async t => {
  const podText = 'NAMESPACE POD NAME CPU(cores) MEMORY(bytes)\nblue web-0 app 3m 12Mi\n';
  const allNamespaces = 'NAMESPACE POD NAME CPU(cores) MEMORY(bytes)\nblue web-0 app 3m 12Mi\ngreen api app 1m 8Mi\n';
  const nodeText = 'NAME CPU(cores) CPU% MEMORY(bytes) MEMORY%\nnode-1 120m 4% 512Mi 2%\n';
  const { kube, calls } = fixture(t, podText, allNamespaces, nodeText,
    new Error('error: Metrics API not available'));
  const pods = await kube.metrics({ context, kind: 'pods', namespace: 'payments' });
  assert.equal(pods.pods[0].name, 'web-0');
  assert.deepEqual(calls[0].args, ['top', 'pods', '--containers', '--context=' + context,
    '--namespace=payments']);
  assert.equal(calls[0].options.shell, false);
  assert.ok(calls[0].options.timeout > 0);
  const all = await kube.metrics({ context, kind: 'pods', namespace: '*' });
  assert.deepEqual(all.pods.map(pod => pod.namespace), ['blue', 'green']);
  assert.ok(calls[1].args.includes('--all-namespaces'));
  assert.ok(!calls[1].args.includes('--namespace=payments'));
  const nodes = await kube.metrics({ context, kind: 'nodes' });
  assert.equal(nodes.nodes[0].name, 'node-1');
  assert.deepEqual(calls[2].args, ['top', 'nodes', '--context=' + context]);
  await assert.rejects(kube.metrics({ context, kind: 'pods', namespace: 'payments' }), /metrics server/);
  await assert.rejects(kube.metrics({ context, kind: 'namespaces', namespace: '*' }), /不支持此资源类型/);
  await assert.rejects(kube.metrics({ context, kind: 'pods', namespace: 'a..b' }), /命名空间名称无效/);
  assert.equal(calls.length, 4);
});

test('demo exposes container states, conditions, events and metrics', async () => {
  const demo = createDemo();
  const { current } = await demo.config();
  const pods = await demo.list({ kind: 'pods', context: current, namespace: 'commerce' });
  const failed = pods.find(pod => pod.name.startsWith('inventory-sync'));
  assert.ok(failed.uid);
  assert.ok(failed.conditions.length);
  assert.equal(failed.containers[0].status.waiting, 'CrashLoopBackOff');
  assert.equal(failed.containers[0].status.lastState.reason, 'Error');
  const events = await demo.events({ context: current, namespace: failed.namespace, uid: failed.uid });
  assert.ok(events.some(event => event.reason === 'BackOff'));
  await assert.rejects(demo.events({ context: current, namespace: failed.namespace, uid: 'bad uid' }),
    /Pod 标识无效/);
  const metrics = await demo.metrics({ context: current, kind: 'pods', namespace: 'commerce' });
  assert.ok(metrics.pods.length > 0);
  assert.ok(metrics.pods.every(pod => pod.namespace === 'commerce'));
  assert.ok(metrics.pods.find(pod => pod.name.startsWith('api-gateway')).containers.length === 2);
  const nodeMetrics = await demo.metrics({ context: current, kind: 'nodes' });
  assert.equal(nodeMetrics.nodes.length, 4);
  assert.ok(Number.isFinite(nodeMetrics.nodes[0].cpuPercent));
});
