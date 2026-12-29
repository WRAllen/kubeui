'use strict';

const { writeFile } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { productName, version } = require('../package.json');

// The main process calls this only for --demo --smoke. Drive the real window,
// including preload IPC and the offline log stream, through its visible controls.
module.exports = async win => {
  const run = expression => win.webContents.executeJavaScript(`(() => {
    const $ = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const noHan = text => !/\\p{Script=Han}/u.test(text);
    return (${expression});
  })()`);
  async function wait(expression) {
    const deadline = Date.now() + 5000;
    while (!await run(expression)) {
      if (Date.now() >= deadline) throw new Error('UI timeout: ' + expression);
      await delay(40);
    }
  }
  const click = selector => run(`$('${selector}').click()`);
  async function screenshot(path) {
    if (!path) return;
    await delay(60);
    const image = await win.webContents.capturePage();
    await writeFile(path, image.resize({ width: win.getContentSize()[0] }).toPNG());
  }
  async function set(selector, value, event = 'input', check = 'true') {
    // Verify the result in the same turn as the input, without Enter, blur, or a debounce wait.
    const ok = await run(`($('${selector}').value = ${JSON.stringify(value)},
      $('${selector}').dispatchEvent(new Event('${event}', { bubbles: true })), ${check})`);
    if (!ok) throw new Error(`Immediate filter failed: ${selector} ${value} → ${check}`);
  }
  async function choose(selector, label, partial, count) {
    await click(selector);
    const option = `all('#options button').find(button => button.textContent.trim() === '${label}')`;
    await wait(`!!${option}`);
    const buttons = "all('#options button').length";
    await set('#pickerSearch', partial, 'input', `${buttons} === 1 && !!${option}`);
    await set('#pickerSearch', partial.toLowerCase(), 'input', `${buttons} === 1 && !$('#options').textContent.includes('直接查询')`);
    await set('#pickerSearch', partial + '.', 'input', `${buttons} === 0`);
    await set('#pickerSearch', '', 'input', `${buttons} === ${count}`);
    await run(`${option}.click()`);
  }

  const rows = "all('#grid tbody tr').length";
  const filter = (term, count) => set('#search', term, 'input', `${rows} === ${count}`);
  const exclude = (term, count) => set('#exclude', term, 'input', `${rows} === ${count}`);
  const language = lang => set('#language', lang, 'change', `document.documentElement.lang === '${lang}'`);
  const english = `$('#language').value === 'en' && $('nav [data-kind=namespaces]').textContent.trim() === 'Namespaces' &&
    $('nav [data-kind=nodes]').textContent.trim() === 'Nodes' && $('#excludeBox span').textContent === 'Exclude' &&
    $('#status option').textContent === 'All statuses' && $('#wrap span').textContent === 'Wrap lines'`;
  const lines = "all('#lines .line')";
  const bounded = `${lines}.length > 0 && ${lines}.length < 100`;
  const single = `!!$('#wrap[aria-pressed=false]') && ${bounded} &&
    ${lines}.some(l => l.textContent.length > 200 && l.offsetHeight < 32)`;
  const wrapped = `!!$('#wrap[aria-pressed=true]') && ${bounded} &&
    $('#viewport').scrollWidth <= $('#viewport').clientWidth + 1`;
  const longVisible = `${wrapped} &&
    ${lines}.some(l => l.textContent.length > 200 && l.offsetHeight > 32 &&
      l.getBoundingClientRect().bottom > $('#viewport').getBoundingClientRect().top &&
      l.getBoundingClientRect().top < $('#viewport').getBoundingClientRect().bottom)`;
  const theme = dark => `!!$('button#darkLogs[aria-pressed=${dark}]') &&
    getComputedStyle($('#viewport')).backgroundColor.match(/[0-9]+/g).slice(0,3)
      .reduce((sum, channel) => sum + Number(channel), 0) ${dark ? '<' : '>'} 3 * 127`;
  const following = `!!$('#live.online') && $('#pause').textContent.includes('暂停') &&
    $('#viewport').scrollHeight - $('#viewport').scrollTop <= $('#viewport').clientHeight + 1`;
  const paused = "$('#pause').textContent.includes('继续')";
  const stamped = "!!$('#timestamps[aria-pressed=true]') && !!$('#lines .line time')?.offsetWidth";
  await wait(`${rows} === 16 && $('#dock').hidden && $('#nsName').textContent === 'commerce' &&
    document.documentElement.lang === 'zh-CN' && $('#language').value === 'zh-CN'`);
  assert.equal(await run("$('#appVersion').textContent"), 'v' + version);
  if (process.platform === 'darwin') {
    // app.getName() alone can pass even when macOS still shows Electron.
    const { execFileSync } = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');
    const plist = path.resolve(path.dirname(process.execPath), '../Info.plist');
    const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]));
    const icon = path.resolve(path.dirname(process.execPath), '../Resources/KubeUI.icns');
    assert.equal(info.CFBundleName, productName);
    assert.equal(info.CFBundleDisplayName, productName);
    assert.equal(info.CFBundleShortVersionString, version);
    assert.equal(info.CFBundleVersion, version);
    assert.equal(info.CFBundleIconFile, 'KubeUI.icns');
    assert.equal(fs.readFileSync(icon).subarray(0, 4).toString(), 'icns');
  }
  await wait(`all('thead th button').some(button => button.textContent.trim().startsWith('CPU')) &&
    $('tbody').textContent.includes('21m') && $('tbody').textContent.includes('63Mi')`);
  await wait(`all('tbody button.name span').every(span => span.scrollWidth <= span.clientWidth + 1) &&
    all('tbody tr:first-child td').slice(1, 8).every(td => !!td.title) &&
    $('#grid').scrollWidth <= $('#grid').clientWidth + 1`);
  await wait(`!!$('tbody td.not-ready') &&
    !all('tbody tr').find(row => row.textContent.includes('Succeeded'))?.querySelector('td.not-ready') &&
    !!$('tbody button.events') &&
    $('tbody tr:first-child button.events').getBoundingClientRect().right <
      $('tbody tr:first-child button.logs').getBoundingClientRect().left`);
  assert.equal(await run("$('tbody tr:first-child .pod-actions').firstElementChild.textContent.trim()"), '事件');
  // A running container may still be waiting for its readiness probe.
  assert.equal(await run("$('#grid tbody tr:first-child .not-ready .ready-link').textContent"), '1/2');
  assert.equal(await run("$('#grid tbody tr:nth-child(2) .ready-link').textContent"), '2/2');
  await click('#grid tbody tr:nth-child(3) .ready-link');
  await wait(`$('#details').open && $('.ready-count b')?.textContent === '1/1' &&
    all('.ready-table tbody tr').length === 1 && $('.ready-label.good')?.textContent === '已就绪'`);
  await click('#dismiss');
  await click('#grid tbody tr:first-child .ready-link');
  await wait(`$('#details').open && $('#detailTitle').textContent === '容器列表' &&
    $('.ready-summary strong').textContent === $('#grid tbody button.name').textContent &&
    $('.ready-count b').textContent === '1/2' && all('.ready-table tbody tr').length === 2`);
  assert.deepEqual(await run("all('.ready-table tbody tr').map(tr => [...tr.cells].map(cell => cell.textContent))"), [
    ['api-gateway', 'Running', '未就绪', '1', '4m', '20Mi', '日志'],
    ['envoy', 'Running', '已就绪', '0', '17m', '43Mi', '日志'],
  ]);
  await screenshot(process.env.KUBEUI_READINESS_SCREENSHOT);
  await click('.ready-table .ready-name');
  await wait(`!!$('#facts .container-detail') && $('#facts .detail-back').textContent.includes('返回容器列表')`);
  await click('#facts .detail-back');
  await language('en');
  await wait(`$('#detailTitle').textContent === 'Containers' && noHan($('#facts').textContent) &&
    $('.ready-label.bad')?.textContent === 'Not ready' && $('.ready-label.good')?.textContent === 'Ready' &&
    all('.ready-table th').every(th => th.scrollWidth <= th.clientWidth + 1)`);
  await language('zh-CN');
  await click('.ready-table tbody tr:last-child .logs');
  await wait(`!$('#details').open && $('#container').value === 'envoy' && $('#lines').textContent.includes('source=envoy')`);
  await click('#closeLog');
  await wait("$('#dock').hidden");
  await run("$('tbody tr:first-child button.events').click()");
  await wait(`$('#details').open && $('#detailTitle').textContent.trim() === 'Pod 事件' &&
    all('#facts .event-list .event').length >= 1 && !$('#facts .container-list')`);
  await screenshot(process.env.KUBEUI_EVENT_SCREENSHOT);
  await run("$('#facts .detail-back').click()");
  await wait(`$('#detailTitle').textContent.trim() === '资源详情' &&
    all('#facts .container-item').length === 2 &&
    all('#facts .condition-list .condition').length === 4 &&
    !$('#facts .event-list') && $('#facts').textContent.includes('CPU 用量')`);
  await screenshot(process.env.KUBEUI_DETAIL_SCREENSHOT);
  assert.deepEqual(await run("all('#facts .container-item').map(item => item.dataset.container)"),
    ['api-gateway', 'envoy']);
  await run("$('#facts [data-container=envoy] .container-open').click()");
  await wait(`!!$('#facts .container-detail') && $('#facts').textContent.includes('envoy') &&
    $('#facts').textContent.includes('CPU 请求') && $('#facts').textContent.includes('25m') &&
    $('#facts').textContent.includes('CPU 限制') && $('#facts').textContent.includes('100m') &&
    $('#facts').textContent.includes('内存请求') && $('#facts').textContent.includes('32Mi')`);
  await screenshot(process.env.KUBEUI_CONTAINER_SCREENSHOT);
  await run("$('#facts .detail-back').click()");
  await wait("all('#facts .container-item').length === 2 && !$('#facts .container-detail')");
  await language('en');
  await wait(`document.documentElement.lang === 'en' && noHan($('#facts').textContent) &&
    all('#facts .container-item').length === 2 && !$('#facts .event-list')`);
  await language('zh-CN');
  await wait(`document.documentElement.lang === 'zh-CN' && all('#facts .container-item').length === 2 &&
    $('#facts').textContent.includes('CPU 用量') && $('#details').open`);
  await click('#dismiss');
  await wait("!$('#details').open");
  await click('tbody tr:first-child button.logs');
  await wait(`!$('#dock').hidden && ${single} && ${stamped} && ${theme(false)}`);
  const initial = await run("$('#lines').textContent");
  await wait(`$('#lines').textContent !== ${JSON.stringify(initial)} && ${lines}.length > 0`);
  await screenshot(process.env.KUBEUI_SCREENSHOT);
  await language('en');
  await wait(`${english} && ${single} && $('#pause').textContent.trim() === 'Pause' &&
    $('#logState').textContent === 'Live' && $('tbody .logs').textContent.trim() === 'Logs'`);
  await screenshot(process.env.KUBEUI_EN_SCREENSHOT);
  await language('zh-CN');
  await wait(following);
  await click('#timestamps');
  await wait(`!!$('#timestamps[aria-pressed=false]') && ${bounded} && !$('#lines .line time')?.offsetWidth`);
  await click('#timestamps');
  await wait(stamped);
  await click('#wrap');
  await wait(`${longVisible} && ${following}`);
  await screenshot(process.env.KUBEUI_WRAP_SCREENSHOT);
  await click('#darkLogs');
  await wait(`${theme(true)} && ${longVisible} && ${following}`);
  await wait("window.kube.getDarkLogs()");
  await screenshot(process.env.KUBEUI_DARK_SCREENSHOT);
  await click('#darkLogs');
  await wait(`${theme(false)} && ${following}`);
  await wait("window.kube.getDarkLogs().then(dark => !dark)");
  await click('#pause');
  await wait(paused);

  const [width, height] = win.getSize();
  try {
    win.setSize(950, 640);
    const fits = `innerWidth <= 950 && $('#viewport').clientHeight > 50 && ${wrapped} &&
      all('#terminal .bar, #terminal .log-tools').every(bar => bar.scrollWidth <= bar.clientWidth + 1) &&
      all('#closeLog, #wrap, #timestamps, #darkLogs, #copyLogs, #find').every(el =>
        el.offsetWidth > 0 && el.getBoundingClientRect().right <= innerWidth) &&
      $('tbody button.logs').offsetWidth > 0 &&
      $('tbody button.logs').getBoundingClientRect().right <= $('#grid').getBoundingClientRect().right`;
    await wait(fits);
    // Freeze the demo and place its first long record near the top after resize.
    await run("$('#viewport').scrollTo(0, 9 * parseFloat(getComputedStyle($('#lines')).lineHeight))");
    await wait(`${paused} && ${longVisible}`);
    await screenshot(process.env.KUBEUI_NARROW_SCREENSHOT);
    const record = `${lines}.find(l => l.textContent.includes('request_id=') && l.textContent.includes('000000010011'))`;
    // A restarted demo stream would have fresh timestamps, even for identical messages.
    const stamp = await run(`${record}.querySelector('time').title`);
    await language('en');
    await wait(`${english} && ${fits} && ${longVisible} && $('#pause').textContent.trim() === 'Resume' &&
      $('#logState').textContent === 'Paused' && ${record}?.querySelector('time').title === '${stamp}'`);
    await screenshot(process.env.KUBEUI_EN_NARROW_SCREENSHOT);
    await language('zh-CN');
    // Stay partway through the same record after a width change.
    await run(`$('#viewport').scrollTo(0, ${record}.offsetTop + ${record}.offsetHeight / 2)`);
    await click('#timestamps');
    await wait(`${paused} && ${longVisible} && ${record}.offsetTop < $('#viewport').scrollTop &&
      ${record}.offsetTop + ${record}.offsetHeight > $('#viewport').scrollTop`);
    await click('#timestamps');
    await wait(stamped);
    await set('#find', 'rRo', 'input', `${lines}.length && ${lines}.every(line => line.textContent.includes('ERROR'))`);
    await run("$('#viewport').scrollTo(0, 75)");
    const reading = `!!$('#live.paused') && $('#find').value === 'rRo' && Math.abs($('#viewport').scrollTop - 75) <= 1 &&
      ${lines}.every(line => line.textContent.includes('ERROR'))`;
    await wait(reading);
    await language('en');
    await wait(`${reading} && ${bounded} && noHan($('#matches').textContent)`);
    await language('zh-CN');
    await wait(`${reading} && ${paused}`);
    for (const dark of [true, false]) {
      await click('#darkLogs');
      await wait(`${theme(dark)} && ${reading} && ${stamped} && ${wrapped}`);
    }
    await set('#find', 'eRR.R', 'input', `${lines}.length === 0`);
    await set('#find', '', 'input', `${lines}.some(line => line.textContent.includes('INFO'))`);
    await click('#pause');
    await wait(following);

    // Scrolling into history pauses the feed. Resume must snap to the newest row.
    await run("$('#viewport').scrollTo(0, 0)");
    await wait(`${paused} && $('#viewport').scrollTop === 0`);
    await click('#pause');
    await wait(following);
    await click('#expand');
    await wait(`!!$('main.expanded') && ${wrapped}`);
    await click('#expand');
    await wait(`!$('main.expanded') && ${wrapped}`);
    await click('#wrap');
    await wait(`${single} && ${stamped}`);
    await set('#tail', '100', 'change');
    await click('#previous');
    await wait(`$('#previous').checked && ${lines}.length > 0`);
    await click('#closeLog');
    await wait("$('#dock').hidden && !$('main.expanded')");
  } finally {
    win.setSize(width, height);
  }

  await filter('aTeW', 2);
  await filter('aTeW.', 0);
  await filter('VeNtOrY-sY', 1);
  await wait(`${rows} === 1 && $('tbody').textContent.includes('CrashLoopBackOff')`);
  await click('#grid .not-ready .ready-link');
  await wait(`$('#details').open && $('.ready-count b')?.textContent === '0/1' &&
    all('.ready-table tbody tr').length === 1 && $('.ready-name').textContent === 'inventory-sync' &&
    $('.ready-table .status').textContent === 'CrashLoopBackOff' && $('.ready-label.bad')?.textContent === '未就绪'`);
  await click('#dismiss');
  await exclude('canary', 1);
  await set('#status', 'CrashLoopBackOff', 'change');
  const filtered = `${rows} === 1 && $('#search').value === 'VeNtOrY-sY' &&
    $('#exclude').value === 'canary' && $('#status').value === 'CrashLoopBackOff'`;
  await language('en');
  await wait(`${english} && ${filtered} && noHan($('thead').textContent + $('#search').placeholder + $('#exclude').placeholder)`);
  await exclude('sYnC', 0);
  await wait("!!$('#empty button') && noHan($('#empty').textContent)");
  await exclude('canary', 1);
  await click('tbody button.name');
  await wait(`$('#details').open && $('#facts').textContent.includes('inventory-sync') &&
    $('#details h2').textContent.trim() === 'Resource details' && noHan($('#facts').textContent)`);
  await wait(`$('#facts .condition-list')?.textContent.includes('ContainersReady') && !$('#facts .event-list')`);
  await run("$('#facts [data-container=inventory-sync] .container-open').click()");
  await wait(`!!$('#facts .container-detail') && $('#facts').textContent.includes('Waiting reason') &&
    $('#facts').textContent.includes('Waiting message') &&
    $('#facts').textContent.includes('back-off 5m0s restarting failed container=inventory-sync') &&
    $('#facts').textContent.includes('Previous run') && $('#facts').textContent.includes('Exit code') &&
    $('#facts').textContent.includes('connection refused') && noHan($('#facts').textContent)`);
  await run("$('#facts .detail-back').click()");
  await wait("all('#facts .container-item').length === 1 && !$('#facts .container-detail')");
  await click('#dismiss');
  await language('zh-CN');
  await wait(`${filtered} && $('#excludeBox span').textContent === '不包含' && $('tbody .logs').textContent.trim() === '日志'`);
  await set('#status', '', 'change');
  await exclude('', 1);
  await filter('', 16);
  await wait("!!$('#exclude[type=search]').offsetWidth");
  await exclude('canary, worker', 14);
  await screenshot(process.env.KUBEUI_EXCLUDE_SCREENSHOT);
  await exclude('echo', 16);
  await choose('#namespace', 'default', 'eFa', 5);
  await wait(`${rows} === 2 && $('#exclude').value === 'echo' && !$('tbody').textContent.includes('echo-server')`);
  await choose('#context', 'staging-east', 'g-EaS', 2);
  await wait(`$('#contextName').textContent === 'staging-east' && !$('#exclude').value && ${rows} === 3`);
  await exclude('order-worker', 3);
  await click('nav [data-kind=nodes]');
  await wait(`!$('#exclude').offsetWidth && ${rows} === 4 && $('tbody').textContent.includes('east-worker-01')`);
  await filter('OrKeR', 3);
  await set('#status', 'Ready', 'change');
  await click('thead th:first-child button');
  await filter('OrKeR-02', 1);
  await language('en');
  await wait(`${rows} === 1 && $('tbody button.details')?.textContent.trim() === 'Details' &&
    $('tbody').textContent.includes('View Pods') && noHan($('thead').textContent)`);
  await language('zh-CN');
  await wait("$('tbody button.details')?.textContent.trim() === '详情'");
  const detailsPods = "all('#facts button').some(b => b.textContent.trim() === '查看 Pods')";
  await click('tbody button.details');
  await wait("$('#details').open && !(" + detailsPods + ")");
  await wait("$('#details').open && $('#facts').textContent.includes('east-worker-02') && $('#facts').textContent.includes('Kubelet')");
  await wait("$('#details').open && $('#facts .condition-list')?.textContent.includes('MemoryPressure') && " +
    "$('#facts').textContent.includes('可分配 CPU') && $('#facts').textContent.includes('CPU 用量')");
  // Simulate a node with many labels, including one that needs to wrap.
  await run(`Array.from({ length: 30 }, (_, i) => {
    const item = $('#facts .label-list .fact').cloneNode(false);
    item.textContent = 'scheduling.example.org/group-' + i + '=' + (i ? 'worker' : 'a'.repeat(60));
    $('#facts .label-list').append(item);
  })`);
  const factsBox = "$('#facts')";
  async function checkLabelScroll() {
    await wait(`${factsBox}.clientHeight >= 88 && ${factsBox}.scrollHeight > ${factsBox}.clientHeight &&
      ${factsBox}.scrollWidth <= ${factsBox}.clientWidth &&
      $('#details').scrollHeight <= $('#details').clientHeight + 1`);
    const headerTop = await run("$('#dismiss').getBoundingClientRect().top");
    await run(`${factsBox}.scrollTo(0, ${factsBox}.scrollHeight)`);
    await wait(`${factsBox}.scrollTop > 0 &&
      $('#dismiss').getBoundingClientRect().top === ${headerTop}`);
    await run(`${factsBox}.scrollTo(0, 0)`);
  }
  await checkLabelScroll();
  await screenshot(process.env.KUBEUI_LABEL_SCREENSHOT);
  try {
    win.setSize(950, 640);
    await wait('innerHeight <= 640');
    await checkLabelScroll();
  } finally {
    win.setSize(width, height);
  }
  await click('#dismiss');

  const pods = await require('../src/demo.cjs').createDemo().list({ kind: 'pods', context: 'staging-east', namespace: '*' });
  const scoped = (ns = '全部') => {
    const names = pods.filter(p => p.node === 'east-worker-02' && (ns === '全部' || p.namespace === ns))
      .map(p => p.name).sort().join(',');
    return `!$('#details').open && $('#nodeName')?.textContent.trim() === 'east-worker-02' &&
      $('#nsName').textContent === '${ns}' && !$('#search').value &&
      all('tbody button.name').map(b => b.textContent.trim()).sort().join(',') === '${names}'`;
  };
  const restored = `${rows} === 1 && $('#search').value === 'OrKeR-02' && $('tbody button.name').textContent === 'east-worker-02'
    && $('#status').value === 'Ready' && $('thead th').getAttribute('aria-sort') === 'ascending' && $('#dock').hidden`;
  await click('tbody button.name');
  await wait(`${rows} === 8 && $('#exclude').value === 'order-worker' && !$('tbody').textContent.includes('order-worker')`);
  await exclude('', 9);
  await wait(scoped());
  if (process.env.KUBEUI_NODE_SCREENSHOT) {
    await wait("$('#toast').hidden");
    await screenshot(process.env.KUBEUI_NODE_SCREENSHOT);
  }
  await filter('GaTeWaY', 1);
  await filter('', 9);
  await wait(scoped());
  await choose('#namespace', 'commerce', 'mMeR', 5);
  await wait(scoped('commerce'));
  await exclude('postgres', 4);
  await run("$('tbody tr').setAttribute('data-before-refresh', '')");
  await click('#refresh');
  await wait(`!$('[data-before-refresh]') && $('#exclude').value === 'postgres' && ${rows} === 4`);
  await exclude('', 5);
  await wait(scoped('commerce'));
  await click('tbody button.logs');
  await wait(`!$('#dock').hidden && ${lines}.length > 0`);
  await click('#backNodes');
  await wait(restored);
  await click('tbody tr');
  await wait(scoped());
  await click('nav [data-kind=nodes]');
  await wait(restored);
  await filter('OrKeR-0', 3);
  await filter('', 4);
  await click('nav [data-kind=namespaces]');
  await wait(`!$('#exclude').offsetWidth && ${rows} === 4 && $('tbody').textContent.includes('monitoring')`);
  await filter('NiToR', 1);
  await click('tbody button.name');
  await wait("$('#details').open && " + detailsPods);
  await click('#dismiss');
  await filter('NiToR.', 0);
  await filter('KuBe', 1);
  await filter('zzzz', 0);
  await filter('', 4);

  // Exercise the real table independently of the small demo cluster.
  await set('#interval', '0', 'change');
  const largeList = refresh => run(`import(new URL('./resources.js', document.baseURI).href).then(({ resetTable, display }) => {
    if (!${refresh}) resetTable({ kind: 'pods', context: 'staging-east', namespace: 'default', node: '' }, () => {});
    display(Array.from({ length: 8808 }, (_, i) => ({
      name: 'web-' + i + (i === 4568 ? '-canary-x' : ''), labels: i === 4567 ? { track: 'canary' } : {},
      namespace: 'default', node: '${refresh ? 'worker-new' : 'worker-old'}',
      status: i === 4569 ? 'Pending' : 'Running', ready: 1, total: 1, restarts: 0
    })));
  })`);
  const inView = i => `(() => {
    const row = $('tbody tr[aria-rowindex="${i + 2}"]');
    return ${rows} < 100 && row?.querySelector('button.name').textContent === 'web-${i}' &&
      row.getBoundingClientRect().bottom > $('#grid').getBoundingClientRect().top + $('thead').offsetHeight &&
      row.getBoundingClientRect().top < $('#grid').getBoundingClientRect().bottom;
  })()`;
  await largeList(false);
  await wait(`!$('#pager')?.offsetHeight && $('#count').textContent === '8808' && ${inView(0)}`);
  await run("$('#grid').scrollTo(0, 99 * $('thead').offsetHeight)");
  await wait(`${inView(99)} && ${inView(100)}`);
  // Small scrolls should keep overlapping rows and only fill the new edges.
  await run(`$('tr[aria-rowindex="106"]').dataset.kept = 'yes'`);
  const firstIndex = "Number($('tbody tr').getAttribute('aria-rowindex'))";
  const start = await run(firstIndex);
  await run("$('#grid').scrollBy(0, 4 * $('thead').offsetHeight)");
  await wait(`${firstIndex} > ${start} && !!$('[data-kept]') && ${inView(104)}`);
  await run("$('#grid').scrollBy(0, -4 * $('thead').offsetHeight)");
  await wait(`${firstIndex} === ${start} && !!$('[data-kept]') && ${inView(99)}`);
  const top = await run("$('#grid').scrollTop");
  await largeList(true);
  await wait(`$('#grid').scrollTop === ${top} && ${inView(100)} && $('tbody').textContent.includes('worker-new')`);
  await run("$('#grid').scrollTo(0, $('#grid').scrollHeight)");
  await wait(inView(8807));
  await click('tbody tr:last-child button.name');
  await wait("$('#details').open && $('#facts').textContent.includes('web-8807')");
  await click('#dismiss');
  // The canary is outside the virtual window; the label on web-4567 must not exclude it.
  await set('#exclude', 'CaNaRy', 'input', "$('#count').textContent === '8807 / 8808'");
  await filter('WeB-4567', 1);
  await wait("$('tbody button.name').textContent === 'web-4567' && $('#grid').scrollTop === 0");
  await filter('web-456', 10);
  await exclude('CaNaRy,4560，4561 4562', 7);
  await set('#status', 'Running', 'change', `${rows} === 6`);
  await wait("$('tbody').textContent.includes('web-4567') && !$('tbody').textContent.includes('web-4568')");
  await exclude('web', 0);
  await click('#empty button');
  await wait("!$('#search').value && !$('#exclude').value && !$('#status').value");
  await wait(`$('#count').textContent === '8808' && ${inView(0)}`);
  await click('thead th:first-child button');
  await click('thead th:first-child button');
  await wait(`${rows} < 100 && $('tbody button.name').textContent === 'web-8807'`);

  // Long names should not make the other columns collapse into ellipses.
  await run(`import(new URL('./resources.js', document.baseURI).href).then(({ resetTable, display, setMetrics }) => {
    const names = [
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-decode-g1-0',
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-prefill-g2-0',
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-prefill-g2-1',
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-prefill-g2-2',
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-prefill-g2-3',
      'amslws-03hghof0edhy9e5r8rw7xupo1-t0-smg-g2-0',
    ]
    const cpu = ['5190m', '1400m', '1400m', '1400m', '1620m', '2m']
    const memory = ['501Gi', '583Gi', '583Gi', '583Gi', '149Gi', '3Mi']
    const pods = names.map((name, i) => ({
      name, namespace: 'default', node: 'host-10-119-80-' + (13 + i), status: 'Running',
      ready: i < 4 ? 2 : 1, total: 2, restarts: 0,
      cpuUsage: cpu[i], memUsage: memory[i],
      created: new Date(Date.now() - (i + 1) * 3600e3).toISOString(), labels: {},
    }))
    resetTable({ kind: 'pods', context: 'staging-east', namespace: 'default', node: '' }, () => {})
    display(pods)
    setMetrics({ pods: names.map((name, i) => ({
      name, namespace: 'default', cpu: cpu[i], memory: memory[i],
    })) })
  })`);
  await wait(`$('#count').textContent === '6' && $('tbody').textContent.includes('5190m') &&
    all('tbody button.name span').every(span => span.scrollWidth <= span.clientWidth + 1) &&
    all('tbody tr:first-child td').slice(1, 8).every(td => td.scrollWidth <= td.clientWidth + 1) &&
    $('#grid').scrollWidth <= $('#grid').clientWidth + 1 &&
    $('thead th:first-child').getBoundingClientRect().width < $('#grid').clientWidth / 2`);
  await screenshot(process.env.KUBEUI_WIDTH_SCREENSHOT);

  // Drag a column edge to adjust its width, and double-click the edge to restore auto sizing.
  const drag = await run(`(() => {
    const handle = all('thead .col-resize').find(item => item.dataset.key === 'node')
    const th = handle.closest('th')
    const before = th.getBoundingClientRect().width
    const rect = handle.getBoundingClientRect()
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
    const fire = (target, type, clientX) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, button: 0, pointerId: 11, pointerType: 'mouse', clientX, clientY: y,
    }))
    fire(handle, 'pointerdown', x)
    fire(window, 'pointermove', x + 30)
    fire(window, 'pointerup', x + 30)
    return { before, after: th.getBoundingClientRect().width, title: handle.title,
      cursor: getComputedStyle(handle).cursor,
      grid: [$('#grid').clientWidth, $('#grid').scrollWidth], handles: all('thead .col-resize').length }
  })()`);
  assert.ok(drag.after > drag.before + 29 && drag.after < drag.before + 31, JSON.stringify(drag));
  assert.match(drag.title, /拖动/);
  assert.equal(drag.cursor, 'col-resize');
  assert.ok(drag.handles >= 9);
  await run("window.dispatchEvent(new Event('resize'))");
  await delay(200);
  assert.ok(await run(`Math.abs($('thead th:nth-child(7)').getBoundingClientRect().width - ${drag.after}) < 1`));
  await run(`all('thead .col-resize').find(item => item.dataset.key === 'node').dispatchEvent(
    new MouseEvent('dblclick', { bubbles: true }))`);
  await wait(`Math.abs($('thead th:nth-child(7)').getBoundingClientRect().width - ${drag.before}) < 1`);

  // Keep an open list current without following a replacement Pod with the same name.
  const refreshPod = (uid, ready) => run(`import(new URL('./resources.js', document.baseURI).href).then(({display}) => {
    display([{ uid: '${uid}', name: 'web', namespace: 'default', status: 'Running', labels: {},
      ready: ${ready ? 2 : 1}, total: 2, restarts: 0, containers: [
        {name: 'setup', state: 'Completed', countsForReady: false},
        {name: 'proxy', state: 'Running', countsForReady: true, ready: true, restarts: 0},
        {name: 'web', state: '${ready ? 'Running' : 'CrashLoopBackOff'}', countsForReady: true, ready: ${ready}, restarts: 0},
      ] }])
  })`);
  await refreshPod('original', false);
  await click('#grid .ready-link');
  await wait(`all('.ready-table tbody tr').length === 2 && $('.ready-table .status.bad')?.title === 'CrashLoopBackOff' &&
    $('.ready-table tbody td:nth-child(5)').textContent === '—' && $('.ready-table tbody td:nth-child(6)').textContent === '—'`);
  await refreshPod('original', true);
  await wait(`$('.ready-count b').textContent === '2/2' && all('.ready-label.good').length === 2`);
  const memorySample = require('../src/kube.cjs').parseTopPods([
    'POD NAME CPU(cores) MEMORY(bytes)',
    'web proxy 3370m 1059734Mi',
    'web web 5236m 375380Mi',
  ].join('\n'), 'default');
  await run(`import('./resources.js').then(({setMetrics}) => setMetrics({pods: ${JSON.stringify(memorySample)}}))`);
  assert.deepEqual(await run(`all('.ready-table tbody td:nth-child(6)').map(td => [td.textContent, td.title])`),
    [['1.01Ti', '1059734Mi'], ['366.58Gi', '375380Mi']]);
  await wait(`!!$('#grid td[title="1435114Mi"]') && all('.ready-table td:nth-child(6)').every(td => td.scrollWidth <= td.clientWidth)`);
  await click('.ready-name');
  await wait(`all('#facts dd').some(dd => dd.textContent === '1.01Ti (1059734Mi)' && !dd.title)`);
  await click('#facts .detail-back');
  await click('#dismiss');
  await click('#grid button.name');
  await wait(`all('#facts dd').some(dd => dd.textContent === '1.37Ti (1435114Mi)' && !dd.title)`);
  await click('#dismiss');
  await click('#grid .ready-link');
  await run("import('./resources.js').then(({setMetrics}) => setMetrics(null))");
  await wait(`$('.ready-table tbody td:nth-child(6)').title === '—'`);
  await refreshPod('replacement', true);
  await wait("!$('#details').open");

  // A fresh renderer must load both saved preferences from the isolated smoke profile.
  await language('en');
  await wait("window.kube.getLanguage().then(lang => lang === 'en')");
  await run("window.kube.setDarkLogs(true)");
  await win.loadURL(win.webContents.getURL());
  await wait(`${rows} === 16 && ${theme(true)} && document.documentElement.lang === 'en' && ${english}`);
};
