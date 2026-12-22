'use strict';

const { stripVTControlCharacters } = require('node:util');

const CAPACITY = 256 * 1024;
const MAX_LINE = 16 * 1024;
const MAX_LINES = 2000;
const LF = 10;

function failure(stderr, previous) {
  if (/forbidden/i.test(stderr)) return '当前账号没有查看此容器日志的权限。';
  if (/unauthorized|provide credentials|logged in/i.test(stderr)) return '集群认证失败，请重新登录。';
  if (/notfound|pods? .* not found/i.test(stderr)) return 'Pod 已不存在，请刷新列表。';
  if (/waiting to start|containercreating|podinitializing/i.test(stderr)) return '容器尚未启动，请稍后重试。';
  if (/timeout|timed out|connection refused|no such host|unable to connect|x509/i.test(stderr)) {
    return '无法连接集群，请检查网络和当前上下文。';
  }
  if (previous) return '没有可用的上次容器日志，请切回当前实例。';
  return '日志读取失败，请检查容器状态后重试。';
}

function createLogStream(child, previous = false) {
  // Keep bytes in a fixed-size ring. Even a paused UI must keep draining stdout.
  const ring = Buffer.alloc(CAPACITY);
  let cursor = 0, size = 0, skipPartial = false, dropped = false;
  let done = false, error = '', stderr = '', killTimer;

  child.stdout.on('data', chunk => {
    if (done) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size + bytes.length > CAPACITY) {
      dropped = true;
      // Only skip the oldest line if the overwrite actually bisected it.
      const before = bytes.length > CAPACITY ? bytes[bytes.length - CAPACITY - 1] :
        ring[(cursor + bytes.length - 1) % CAPACITY];
      skipPartial = before !== LF;
    }
    if (bytes.length >= CAPACITY) {
      bytes.copy(ring, 0, bytes.length - CAPACITY);
      cursor = 0;
      size = CAPACITY;
    } else {
      const copied = bytes.copy(ring, cursor);
      if (copied < bytes.length) bytes.copy(ring, 0, copied);
      cursor = (cursor + bytes.length) % CAPACITY;
      size = Math.min(CAPACITY, size + bytes.length);
    }
  });

  function clean(line, language) {
    const cut = line.length > MAX_LINE;
    let end = line.length;
    if (cut) {
      dropped = true;
      end = MAX_LINE;
      while ((line[end] & 0xc0) === 0x80) end--; // Preserve complete UTF-8 characters.
    }
    const text = stripVTControlCharacters(line.toString('utf8', 0, end))
      .replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    return cut ? text + (language === 'en' ? ' …[truncated]' : ' …[已截断]') : text;
  }

  function drain(language) {
    if (!size) return [];
    let bytes = cursor >= size ? ring.subarray(cursor - size, cursor) :
      Buffer.concat([ring.subarray(CAPACITY + cursor - size), ring.subarray(0, cursor)]);
    if (skipPartial) {
      const first = bytes.indexOf(LF);
      if (first < 0) { size = 0; return []; }
      bytes = bytes.subarray(first + 1);
      skipPartial = false;
    }
    // Leave the trailing partial line in the ring, including any split UTF-8 sequence.
    size = done ? 0 : bytes.length - bytes.lastIndexOf(LF) - 1;
    if (size > MAX_LINE) { size = 0; skipPartial = true; }
    let end = bytes.length - size;
    const lines = [];
    // Scan backwards so even a flood of tiny lines costs at most MAX_LINES decodes.
    while (end > 0 && lines.length < MAX_LINES) {
      const stop = bytes[end - 1] === LF ? end - 1 : end;
      const begin = stop ? bytes.lastIndexOf(LF, stop - 1) + 1 : 0;
      lines.push(clean(bytes.subarray(begin, stop), language));
      end = begin;
    }
    if (end > 0) dropped = true;
    return lines.reverse();
  }

  child.stderr.on('data', chunk => {
    if (done) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderr = (stderr + bytes.subarray(-8192).toString('utf8')).slice(-8192);
  });
  child.once('close', code => {
    clearTimeout(killTimer);
    if (!done && code !== 0) error = failure(stderr, previous);
    done = true;
    stderr = '';
  });

  function stop() {
    if (done) return;
    done = true;
    size = 0;
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    killTimer.unref();
    child.kill('SIGTERM');
  }

  function onError(err) {
    if (done) return;
    error = err.code === 'ENOENT' ? '找不到 kubectl，请确认已安装并加入 PATH。' : failure(stderr, previous);
    stop();
  }
  child.on('error', onError);
  child.stdout.on('error', onError);
  child.stderr.on('error', onError);

  return {
    pull(language = 'zh-CN') {
      const result = { lines: drain(language), done, error, dropped };
      dropped = false;
      return result;
    },
    stop,
  };
}

module.exports = { createLogStream };
