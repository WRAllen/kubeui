'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKube } = require('./kube.cjs');

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 4096 &&
    name === name.trim() && !name.startsWith('-') && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name);
}

function run(env, args, signal) {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile('kubie', args, {
      env, signal, shell: false, windowsHide: true, encoding: 'utf8',
      timeout: 10000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.name === 'AbortError') return reject(error);
      // Kubie diagnostics may include file paths or original config text.
      let message = 'Kubie 读取失败，请检查配置文件和 Kubie 版本。';
      if (error.code === 'ENOENT') message = '找不到 Kubie，请确认已安装并加入 PATH。';
      else if (error.killed) message = 'Kubie 响应超时，请检查配置或升级 Kubie。';
      else if (/could not find any contexts|no contexts found/i.test(stderr)) {
        message = 'Kubie 未找到上下文，请检查配置文件。';
      }
      reject(new Error(message));
    });
    child.stdin?.end();
  });
}

function createKubie({ env = process.env, tmpdir = os.tmpdir() } = {}) {
  const sessions = new Set();

  function temporarySession() {
    // Synchronous creation and cleanup keep every owned directory accounted
    // for even if Electron quits while a child process is still running.
    const dir = fs.mkdtempSync(path.join(tmpdir, 'kubeui-kubie-'));
    const file = path.join(dir, 'config');
    const history = path.join(dir, 'session.json');
    function dispose() {
      if (!sessions.has(dispose)) return;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
      sessions.delete(dispose);
    }
    sessions.add(dispose);
    try {
      if (file.includes(path.delimiter)) throw new Error('临时目录包含配置列表分隔符。');
      fs.chmodSync(dir, 0o700);
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(history, '{"history":[]}', { flag: 'wx', mode: 0o600 });
      // Kubie 0.28 writes to this session instead of spawning a shell. Preserve
      // HOME for normal discovery, namespace history and Kubie's last_context.
      return {
        file, dispose,
        env: { ...env, KUBIE_ACTIVE: '1', KUBIE_SESSION: history, KUBIE_KUBECONFIG: file, KUBECONFIG: file },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  async function verify(session, expected, signal) {
    signal?.throwIfAborted();
    const info = fs.lstatSync(session.file);
    if (!info.isFile() || !info.size || info.nlink !== 1 || (info.mode & 0o077)) {
      throw new Error('Kubie 未生成有效的独立配置，请检查 Kubie 版本。');
    }
    const { current, contexts } = await createKube({ env: session.env }).config({ signal });
    const item = contexts[0];
    if (contexts.length !== 1 || !validName(current) || current !== item.name ||
        (expected !== undefined && expected !== current) || !item.cluster?.trim() || !item.user?.trim()) {
      throw new Error('Kubie 返回的集群配置不完整或与所选上下文不一致。');
    }
    return current;
  }

  async function contexts({ signal } = {}) {
    signal?.throwIfAborted();
    const session = temporarySession();
    try {
      const output = await run(session.env, ['ctx'], signal);
      signal?.throwIfAborted();
      // One available context is selected automatically, even without a TTY.
      if (!output) return [await verify(session, undefined, signal)];
      // Preserve duplicates: selecting one would be ambiguous across files.
      return output.replace(/\n$/, '').split('\n').filter(Boolean);
    } finally {
      session.dispose();
    }
  }

  async function select(name, { signal } = {}) {
    if (!validName(name)) throw new Error('Kubie 上下文名称无效。');
    const matches = (await contexts({ signal })).filter(value => value === name);
    if (!matches.length) throw new Error('Kubie 上下文已不存在，请刷新列表。');
    if (matches.length > 1) throw new Error('Kubie 存在同名上下文，请先消除重名。');
    signal?.throwIfAborted();
    const session = temporarySession();
    try {
      await run(session.env, ['ctx', name], signal);
      await verify(session, name, signal);
      signal?.throwIfAborted();
      return session;
    } catch (error) {
      session.dispose();
      throw error;
    }
  }

  return { contexts, select, dispose() { for (const remove of sessions) remove(); } };
}

module.exports = { createKubie };
