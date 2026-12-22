'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createKube } = require('../src/kube.cjs');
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
    else cb(null, JSON.stringify(data), '');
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
    assert.doesNotMatch(args.join(' '), /--raw|\.users|\.env|\.annotations|\.message/);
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
