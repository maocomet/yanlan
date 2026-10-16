import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const testDir = dirname(fileURLToPath(import.meta.url));
const uiRoot = resolve(testDir, '..');
const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.woff2', 'font/woff2'], ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
]);
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    const file = resolve(uiRoot, `.${pathname === '/' ? '/v6.html' : pathname}`);
    if (file !== uiRoot && !file.startsWith(`${uiRoot}${sep}`)) throw new Error('path traversal');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': mime.get(extname(file)) || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const browserPaths = [
  process.env.YANLAN_TEST_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const executablePath = browserPaths.find(existsSync);
assert.ok(executablePath, '需要本机 Edge/Chrome，或设置 YANLAN_TEST_BROWSER');

const results = [];
function passed(name) { results.push(name); console.log(`PASS ${name}`); }

let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const requests = [];
  const pageErrors = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/v6.html`, { waitUntil: 'load' });
  await page.evaluate(() => {
    document.getElementById('lockScreen')?.classList.add('hidden');
    document.getElementById('sessionScreen')?.classList.remove('visible');
    const host = document.createElement('div');
    host.id = 'gate5TestHost'; host.className = 'bubble';
    host.style.cssText = 'position:fixed;z-index:9999;left:12px;right:12px;top:12px;max-height:70vh;overflow:auto;background:white';
    document.body.appendChild(host);
  });

  const rich = await page.evaluate(() => {
    const raw = [
      '# 中文标题', '', '- 列表', '- [x] 已完成', '', '> 引用', '',
      '| 名称 | 值 |', '| --- | ---: |', '| 水 | H2O |', '',
      '行内 `const literal = "$not_math$"` 与 [安全链接](https://example.com/a/really/long/path?x=1)。', '',
      '```javascript', 'const answer = 42;', 'console.log(answer);', '```', '',
      '行内 $E=mc^2$、\\(a^2+b^2=c^2\\)。', '',
      '$$\\int_0^1 x^2 dx$$', '', '\\[\\frac{1}{2}\\]', '',
      '化学：$\\ce{H2O}$，$\\ce{2H2 + O2 -> 2H2O}$，$\\ce{SO4^2-}$。',
    ].join('\n');
    const host = document.getElementById('gate5TestHost');
    const outcome = YanlanRichText.renderInto(host, raw);
    const link = host.querySelector('a');
    return {
      outcome: outcome.ok,
      heading: Boolean(host.querySelector('h1')),
      table: Boolean(host.querySelector('table')),
      quote: Boolean(host.querySelector('blockquote')),
      taskDisabled: host.querySelector('.task-list-item-checkbox')?.disabled,
      highlighted: Boolean(host.querySelector('.hljs-keyword')),
      codeButton: host.querySelector('[data-copy-code]')?.textContent,
      mathCount: host.querySelectorAll('.katex').length,
      mathInCode: host.querySelectorAll('code .katex').length,
      linkTarget: link?.target,
      linkRel: link?.rel,
    };
  });
  assert.deepEqual(rich, {
    outcome: true, heading: true, table: true, quote: true, taskDisabled: true,
    highlighted: true, codeButton: '复制', mathCount: 7, mathInCode: 0,
    linkTarget: '_blank', linkRel: 'noopener noreferrer',
  });
  passed('Markdown / fenced code / KaTeX / mhchem rendering');

  const xss = await page.evaluate(() => {
    const host = document.getElementById('gate5TestHost');
    const raw = '<script>window.__xss=1</script>\n<img src=x onerror="window.__xss=2">\n<svg onload="window.__xss=3"><script>window.__xss=4</script></svg>\n[坏链接](javascript:alert(1))\n![追踪像素](https://evil.invalid/pixel.png)\n$<img src=x onerror=alert(1)>+x$';
    YanlanRichText.renderInto(host, raw);
    return {
      executed: window.__xss || 0,
      scripts: host.querySelectorAll('script').length,
      images: host.querySelectorAll('img').length,
      svg: host.querySelectorAll('svg').length,
      eventAttrs: host.querySelectorAll('[onerror],[onload],[onclick]').length,
      unsafeHref: [...host.querySelectorAll('[href]')].some((node) => /^javascript:/i.test(node.getAttribute('href'))),
      schemesBlocked: ['javascript:alert(1)', 'data:text/html,x', 'file:///tmp/x', 'vbscript:msgbox(1)'].every((url) => !YanlanRichText.isSafeUrl(url)),
      visible: host.textContent.includes('<script>') && host.textContent.length > 20,
    };
  });
  assert.deepEqual(xss, { executed: 0, scripts: 0, images: 0, svg: 0, eventAttrs: 0, unsafeHref: false, schemesBlocked: true, visible: true });
  passed('XSS corpus: script / event attributes / javascript: / SVG / Math mix');

  const malformed = await page.evaluate(() => {
    const host = document.getElementById('gate5TestHost');
    YanlanRichText.renderInto(host, '# 未闭合\n\n```js\nconst x = 1;\n\n\\(x + 1');
    return { text: host.textContent, htmlLength: host.innerHTML.length, scripts: host.querySelectorAll('script').length };
  });
  assert.ok(malformed.text.includes('const x = 1') && malformed.text.includes('\\(x + 1'));
  assert.ok(malformed.htmlLength > 20 && malformed.scripts === 0);
  passed('Unclosed Markdown fence and formula stay visible');

  const stream = await page.evaluate(async () => {
    const waitUntil = (predicate, timeout = 1000) => new Promise((resolve) => {
      const started = performance.now();
      const poll = () => predicate() || performance.now() - started >= timeout ? resolve(predicate()) : requestAnimationFrame(poll);
      poll();
    });
    const list = document.getElementById('msgList'); list.innerHTML = '';
    const article = createMessageElement({ id: 'throttle-test', role: 'assistant', content: '' }, true); list.appendChild(article);
    for (const delta of ['# ','节','流','标','题','\n\n','**','完','成','**']) handleGenerationEvent('text.delta', { message_id: 'throttle-test', delta });
    const immediate = article.querySelector('.bubble').textContent;
    const rawImmediate = YanlanMessageRaw.read('throttle-test');
    const afterThrottle = await waitUntil(() => Boolean(article.querySelector('h1')) && Boolean(article.querySelector('strong')));

    const selected = createMessageElement({ id: 'selection-test', role: 'assistant', content: '保留选择' }, true); list.appendChild(selected);
    const textNode = selected.querySelector('.bubble p').firstChild;
    const range = document.createRange(); range.selectNodeContents(textNode);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    handleGenerationEvent('text.delta', { message_id: 'selection-test', delta: ' **新增**' });
    await new Promise((done) => setTimeout(done, 130));
    const selectedText = selection.toString();
    const rawWhileSelected = YanlanMessageRaw.read('selection-test');
    selection.removeAllRanges();
    handleGenerationEvent('message.completed', { message_id: 'selection-test', content: '保留选择 **新增** $x^2$' });
    const finalStrong = Boolean(selected.querySelector('strong'));
    const finalMath = Boolean(selected.querySelector('.katex'));
    const generationFinal = createMessageElement({ id: 'generation-final-test', role: 'assistant', content: '' }, true); list.appendChild(generationFinal);
    handleGenerationEvent('text.delta', { message_id: 'generation-final-test', delta: '**generation 完成**' });
    handleGenerationEvent('generation.completed', {});
    const generationFinalStrong = Boolean(generationFinal.querySelector('strong'));
    return { immediate, rawImmediate, afterThrottle, selectedText, rawWhileSelected, finalStrong, finalMath, generationFinalStrong };
  });
  assert.equal(stream.immediate, '');
  assert.equal(stream.rawImmediate, '# 节流标题\n\n**完成**');
  assert.equal(stream.afterThrottle, true);
  assert.equal(stream.selectedText, '保留选择');
  assert.equal(stream.rawWhileSelected, '保留选择 **新增**');
  assert.equal(stream.finalStrong && stream.finalMath, true);
  assert.equal(stream.generationFinalStrong, true);
  passed('75ms SSE throttle, raw buffer, selection guard, final full rerender');

  const rawActions = await page.evaluate(async () => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { copied = value; } } });
    YanlanMessageRaw.edit('selection-test', '编辑后的 **raw**');
    await YanlanMessageRaw.copy('selection-test');
    return { copied, retry: YanlanMessageRaw.retry('selection-test'), strong: Boolean(document.querySelector('[data-message-id="selection-test"] strong')) };
  });
  assert.deepEqual(rawActions, { copied: '编辑后的 **raw**', retry: '编辑后的 **raw**', strong: true });
  passed('Copy / edit / retry read only raw message state');

  const scroll = await page.evaluate(async () => {
    const waitUntil = (predicate, timeout = 1000) => new Promise((resolve) => {
      const started = performance.now();
      const poll = () => predicate() || performance.now() - started >= timeout ? resolve(predicate()) : requestAnimationFrame(poll);
      poll();
    });
    const scroller = document.getElementById('chatScroll');
    const list = document.getElementById('msgList');
    scroller.style.cssText = 'display:block;height:220px;overflow:auto';
    list.innerHTML = Array.from({ length: 40 }, (_, i) => `<div style="height:40px">row ${i}</div>`).join('');
    const article = createMessageElement({ id: 'scroll-test', role: 'assistant', content: 'start' }, true); list.appendChild(article);
    scroller.scrollTop = 0; scroller.dispatchEvent(new Event('scroll'));
    handleGenerationEvent('text.delta', { message_id: 'scroll-test', delta: '\nup' });
    await new Promise((done) => setTimeout(done, 130));
    const stayedUp = scroller.scrollTop === 0;
    scroller.scrollTop = scroller.scrollHeight; scroller.dispatchEvent(new Event('scroll'));
    handleGenerationEvent('text.delta', { message_id: 'scroll-test', delta: '\nfollow' });
    const followed = await waitUntil(() => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 56);
    return { stayedUp, followed };
  });
  assert.deepEqual(scroll, { stayedUp: true, followed: true });
  passed('Auto-scroll pauses on user scroll-up and resumes at bottom');

  const fonts = await page.evaluate(async () => {
    const host = document.getElementById('gate5TestHost');
    applyBackground('cloud');
    const output = {};
    for (const [id, family] of [['zcool','ZCOOL KuaiLe'],['wenkai','LXGW WenKai'],['mashan','Ma Shan Zheng']]) {
      applyFont(id);
      const loaded = await document.fonts.load(`16px "${family}"`, '中文公式代码');
      YanlanRichText.renderInto(host, '中文可读性：`const x = 1` 与 $x^2$');
      const codeBox = host.querySelector('code').getBoundingClientRect();
      const mathBox = host.querySelector('.katex').getBoundingClientRect();
      output[id] = loaded.length > 0
        && getComputedStyle(document.body).fontFamily.includes(family)
        && codeBox.width > 0 && codeBox.height > 0 && mathBox.width > 0 && mathBox.height > 0;
    }
    return { output, background: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() };
  });
  assert.deepEqual(fonts.output, { zcool: true, wenkai: true, mashan: true });
  assert.equal(fonts.background, '#090e20');
  passed('Constellation theme and three local Chinese fonts');

  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => {
    const host = document.getElementById('gate5TestHost');
    YanlanRichText.renderInto(host, '| 很长的列 | 第二列 | 第三列 |\n|---|---|---|\n| abcdefghijklmnopqrstuvwxyz | 1234567890 | 中文内容 |\n\n```text\n01234567890123456789012345678901234567890123456789\n```\n\n[超长链接](https://example.com/abcdefghijklmnopqrstuvwxyz/abcdefghijklmnopqrstuvwxyz/abcdefghijklmnopqrstuvwxyz)');
    const table = host.querySelector('table'); const pre = host.querySelector('pre');
    return {
      viewport: innerWidth,
      documentFits: document.documentElement.scrollWidth <= innerWidth,
      hostFits: host.getBoundingClientRect().right <= innerWidth,
      tableScrollable: table.scrollWidth >= table.clientWidth,
      codeContained: pre.getBoundingClientRect().right <= host.getBoundingClientRect().right + 1,
      linkWrap: host.querySelector('a').getBoundingClientRect().right <= host.getBoundingClientRect().right + 1,
    };
  });
  assert.deepEqual(mobile, { viewport: 390, documentFits: true, hostFits: true, tableScrollable: true, codeContained: true, linkWrap: true });
  passed('390x844 mobile layout: table/code/long URL containment');

  const externalRequests = requests.filter((url) => !url.startsWith(origin));
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(pageErrors, []);
  passed('No runtime CDN/external requests and no page errors');

  console.log(`\n${results.length} browser checks passed with ${executablePath}`);
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
