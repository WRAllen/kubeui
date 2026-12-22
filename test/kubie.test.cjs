'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKubie } = require('../src/kubie.cjs');
const { createKube } = require('../src/kube.cjs');

// Every child, including the executable probes, sees only a synthetic HOME.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kubeui-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tmpdir = path.join(home, 'tmp');
  const kubeDir = path.join(home, '.kube');
  const stateDir = path.join(home, process.platform === 'darwin' ? 'Library/Application Support' : 'data', 'kubie');
  const state = path.join(stateDir, 'state.json');
  fs.mkdirSync(tmpdir);
  fs.mkdirSync(path.join(kubeDir, 'configs'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(state, JSON.stringify({ last_context: 'terminal', namespace_history: { 'east dev': 'commerce' } }));
  const inherited = path.join(home, 'terminal-config');
  const history = path.join(home, 'terminal-session');
  fs.writeFileSync(inherited, 'unchanged');
  fs.writeFileSync(history, '{"history":[]}');
  const env = {
    PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home,
    XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
    TMPDIR: tmpdir, TMP: tmpdir, TEMP: tmpdir,
    KUBIE_ACTIVE: '1', KUBIE_SESSION: history, KUBIE_KUBECONFIG: inherited, KUBECONFIG: inherited,
  };
  const client = createKubie({ env, tmpdir });
  t.after(() => client.dispose());
  const files = new Map([[history, '{"history":[]}'], [inherited, 'unchanged']]);
  function write(file, cluster, name) {
    const user = cluster + '-reader';
    const data = JSON.stringify({
      apiVersion: 'v1', kind: 'Config', 'current-context': name,
      clusters: [{ name: cluster, cluster: { server: 'https://fixture.invalid' } }],
      users: [{ name: user, user: {} }],
      contexts: [{ name, context: { cluster, user } }],
    });
    const source = path.join(kubeDir, file);
    fs.writeFileSync(source, data);
    files.set(source, data);
  }
  function checkClean() {
    for (const [file, contents] of files) assert.equal(fs.readFileSync(file, 'utf8'), contents);
    assert.deepEqual(fs.readdirSync(tmpdir), []);
  }
  function installed() {
    for (const [name, args] of [['kubie', ['--version']], ['kubectl', ['version', '--client']]]) {
      const probe = childProcess.spawnSync(name, args, { env, timeout: 5000 });
      if (probe.error?.code === 'ENOENT') {
        t.skip(name + ' not installed');
        return false;
      }
      assert.equal(probe.status, 0);
    }
    return true;
  }
  return { client, write, checkClean, installed, tmpdir, last: () => JSON.parse(fs.readFileSync(state)).last_context };
}

test('Kubie discovers split files, remembers namespace and leaves the terminal and source files intact', async t => {
  const { client, write, checkClean, installed, tmpdir, last } = fixture(t);
  if (!installed()) return;
  write('config', 'core', 'primary');
  write('configs/dev.yaml', 'east', 'east dev');
  assert.deepEqual(await client.contexts(), ['east dev', 'primary']);
  checkClean();
  assert.equal(last(), 'terminal');
  const session = await client.select('east dev');
  assert.equal(path.dirname(path.dirname(session.file)), tmpdir);
  assert.equal(fs.statSync(path.dirname(session.file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(session.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(session.env.KUBIE_SESSION).mode & 0o777, 0o600);
  const result = await createKube({ env: session.env }).config();
  const [{ name, namespace, user, cluster }] = result.contexts;
  assert.deepEqual([result.current, name, namespace, user, cluster],
    ['east dev', 'east dev', 'commerce', 'east-reader', 'east']);
  assert.equal(last(), 'east dev');
  session.dispose();
  checkClean();
});

test('single context is discovered from its private config and app cleanup releases all sessions', async t => {
  const { client, write, checkClean, installed } = fixture(t);
  if (!installed()) return;
  write('config', 'core', 'only');
  assert.deepEqual(await client.contexts(), ['only']);
  checkClean();
  const first = await client.select('only');
  const second = await client.select('only');
  assert.notEqual(first.file, second.file);
  client.dispose();
  checkClean();
});

test('duplicate names and unavailable contexts never reach a named Kubie switch', async t => {
  const { client, write, checkClean, installed, last } = fixture(t);
  if (!installed()) return;
  write('config', 'west', 'shared');
  write('configs/dev.yaml', 'east', 'shared');
  assert.deepEqual(await client.contexts(), ['shared', 'shared']);
  await assert.rejects(client.select('shared'), /同名/);
  await assert.rejects(client.select('absent'), /不存在/);
  assert.equal(last(), 'terminal');
  checkClean();
});

test('rejects flags, control characters and canceled calls before spawning', async t => {
  const { client, checkClean } = fixture(t);
  const exec = t.mock.method(childProcess, 'execFile', () => assert.fail('unexpected invocation'));
  for (const invalid of ['-', '--recursive', '-n', 'x\0y', '\n', 'a\rb', ' dev', '', null, ['dev']]) {
    await assert.rejects(client.select(invalid), /无效/);
  }
  await assert.rejects(client.contexts({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(exec.mock.callCount(), 0);
  checkClean();
});

test('cleans temporary files on timeout, cancellation and mismatched output', async t => {
  const { client, checkClean } = fixture(t);
  let mode = 'timeout';
  t.mock.method(childProcess, 'execFile', (file, args, options, cb) => {
    assert.equal(options.shell, false);
    assert.ok(options.timeout > 0);
    if (mode === 'timeout') cb(Object.assign(new Error('private'), { killed: true }), '', 'private');
    else if (mode === 'abort') options.signal.addEventListener('abort', () => cb(options.signal.reason));
    else if (file === 'kubectl') cb(null, JSON.stringify({
      current: 'unexpected', clusters: [], contexts: [{ name: 'unexpected', cluster: 'east', user: 'reader' }],
    }));
    else if (args.length === 1) cb(null, 'dev\nother\n');
    else {
      assert.deepEqual(args, ['ctx', 'dev']);
      fs.writeFileSync(options.env.KUBECONFIG, 'mock');
      cb(null, '');
    }
    return {};
  });
  await assert.rejects(client.contexts(), /超时/);
  checkClean();
  mode = 'abort';
  const controller = new AbortController();
  const pending = client.contexts({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  checkClean();
  mode = 'mismatch';
  await assert.rejects(client.select('dev'), /不一致/);
  checkClean();
});
