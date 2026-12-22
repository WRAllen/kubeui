'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createLogStream } = require('../src/log-stream.cjs');
const { createDemo } = require('../src/demo.cjs');

function fixture(previous = false) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), signals: [],
    kill(signal) { this.signals.push(signal); this.emit('close', null, signal); },
  });
  return { child, ...createLogStream(child, previous) };
}

test('handles partial UTF-8, ANSI, CRLF, blank lines and the final line once', () => {
  const { child, pull } = fixture();
  const text = Buffer.from('first\r\n\n\x1b[31m日志🔎\x1b[0m\x00\nlast');
  const lines = [];
  for (const byte of text) {
    child.stdout.write(Buffer.from([byte]));
    const batch = pull();
    assert.equal(batch.dropped, false);
    lines.push(...batch.lines);
  }
  assert.deepEqual(lines, ['first', '', '日志🔎']);
  child.emit('close', 0);
  assert.deepEqual(pull(), { lines: ['last'], done: true, dropped: false, error: '' });
  assert.deepEqual(pull().lines, []);
});

test('keeps only the newest 2000 lines and resets the loss indicator', () => {
  const { child, pull } = fixture();
  for (let i = 0; i < 9000; i++) child.stdout.write(i + '\n');
  const batch = pull();
  assert.equal(batch.dropped, true);
  assert.deepEqual(batch.lines, Array.from({ length: 2000 }, (_, i) => String(7000 + i)));
  child.stdout.write('ok\n');
  assert.deepEqual(pull(), { lines: ['ok'], dropped: false, done: false, error: '' });
});

test('paused reader withstands 128 MiB and receives the newest complete lines', () => {
  const { child, pull } = fixture();
  const chunk = Buffer.alloc(65536, 120);
  for (let i = 0; i < 2048; i++) child.stdout.write(chunk);
  child.stdout.write('\nnewest\npart');
  assert.deepEqual(pull(), { lines: ['newest'], dropped: true, done: false, error: '' });
  child.stdout.write('ial\n');
  assert.deepEqual(pull().lines, ['partial']);
});

test('preserves the oldest whole line when the byte ring wraps on a newline', () => {
  const { child, pull } = fixture();
  const row = 'x'.repeat(255) + '\n';
  const full = row.repeat(1024);
  child.stdout.write('discard\n' + full);
  assert.equal(pull().lines.length, 1024);
  child.stdout.write(full);
  child.stdout.write(row);
  assert.equal(pull().lines.length, 1024);
});

test('caps long lines on a character boundary and ignores subsequent fragments', () => {
  const { child, pull } = fixture();
  const body = 'x'.repeat(16383);
  child.stdout.write(body + '值');
  const batch = pull();
  assert.equal(batch.dropped, true);
  assert.deepEqual(batch.lines, [body + ' …[已截断]']);
  child.stdout.write('more');
  assert.deepEqual(pull().lines, []);
  child.stdout.write(' fragments\nnext\n');
  assert.deepEqual(pull().lines, ['next']);
});

test('only the app-generated truncation marker follows the UI language', () => {
  const { child, pull } = fixture();
  const message = '原文 …[已截断]';
  for (const [lang, marker] of [['en', 'truncated'], ['zh-CN', '已截断']]) {
    child.stdout.write(message + '\n' + 'x'.repeat(17000) + '\n');
    assert.deepEqual(pull(lang).lines, [message, 'x'.repeat(16384) + ' …[' + marker + ']']);
  }
});

test('classifies failures without exposing raw stderr, even with a long diagnostic', () => {
  for (const [message, previous, expected] of [
    ['Forbidden', false, /权限/], ['Unauthorized', false, /认证/],
    ['NotFound', false, /Pod/], ['previous container not found', true, /上次/],
    ['waiting to start', false, /未启动/], ['no such host', false, /网络/],
  ]) {
    const { child, pull } = fixture(previous);
    child.stderr.write('sensitive '.repeat(40000) + message);
    child.emit('close', 1);
    const result = pull();
    assert.equal(result.done, true);
    assert.match(result.error, expected);
    assert.doesNotMatch(result.error, /sensitive/);
  }
  const { child, pull } = fixture();
  child.emit('error', Object.assign(new Error('sensitive'), { code: 'ENOENT' }));
  assert.match(pull().error, /找不到 kubectl/);
});

test('manual stop terminates once and discards data from the old stream', () => {
  const { child, pull, stop } = fixture();
  child.stdout.write('old\n');
  stop();
  stop();
  child.stdout.write('late\n');
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.deepEqual(pull(), { lines: [], done: true, error: '', dropped: false });
});

test('consumes 2000 previous-instance lines from the offline demo', async () => {
  const demo = createDemo();
  const { current: context, contexts } = await demo.config();
  const { namespace } = contexts[0];
  const [pod] = await demo.list({ kind: 'pods', context, namespace });
  const child = demo.logs({ context, namespace, pod: pod.name, container: pod.containers[0].name,
    previous: true, tail: 2000 });
  const stream = createLogStream(child, true);
  await once(child, 'close');
  const result = stream.pull();
  assert.equal(result.done, true);
  assert.equal(result.dropped, false);
  assert.equal(result.lines.length, 2000);
});
