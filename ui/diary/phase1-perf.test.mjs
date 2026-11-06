import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('pMap runs tasks with bounded concurrency', async () => {
  const pMapCode = `
  async function pMap(items, fn, concurrency = 2) {
    const results = [];
    const executing = new Set();
    for (const item of items) {
      const p = Promise.resolve().then(() => fn(item));
      results.push(p);
      executing.add(p);
      const clean = () => executing.delete(p);
      p.then(clean, clean);
      if (executing.size >= concurrency) {
        await Promise.race(executing);
      }
    }
    return Promise.all(results);
  }
  `;
  const context = { results: [], active: 0, maxActive: 0, setTimeout };
  vm.runInNewContext(pMapCode + `
    globalThis.run = async () => {
      return pMap([1, 2, 3, 4], async (x) => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise(r => setTimeout(r, 20));
        active--;
        return x * 10;
      }, 2);
    };
  `, context);
  const out = await context.run();
  assert.deepEqual([...out], [10, 20, 30, 40]);
  assert.equal(context.maxActive, 2, 'concurrency must never exceed 2');
});

test('YanlanRichText with skipMath keeps full HTML sanitization and safe link protection', async () => {
  const richTextSource = await fs.readFile(new URL('../richtext.js', import.meta.url), 'utf8');
  let mathParsed = false;
  const mockGlobal = {
    setTimeout,
    markdownit: () => ({
      disable: () => {},
      inline: { ruler: { before: () => {} } },
      block: { ruler: { before: () => {} } },
      renderer: { rules: {} },
      render: (src) => `<p>${src}</p>`,
    }),
    DOMPurify: {
      sanitize: (html) => html.replace(/<script[\s\S]*?<\/script>/gi, ''),
    },
    renderMathInElement: () => {
      mathParsed = true;
    },
    Element: class Element {
      constructor() {
        this.classList = { remove: () => {}, add: () => {} };
        this.innerHTML = '';
        this.textContent = '';
      }
      querySelectorAll() {
        return [];
      }
    },
  };
  mockGlobal.window = mockGlobal;
  mockGlobal.globalThis = mockGlobal;
  vm.runInNewContext(richTextSource, mockGlobal);

  const el1 = new mockGlobal.Element();
  mathParsed = false;
  const res1 = mockGlobal.YanlanRichText.renderInto(el1, 'Hello $x^2$ <script>alert(1)</script>', { skipMath: true });
  assert.equal(res1.ok, true);
  assert.equal(mathParsed, false, 'KaTeX must be skipped when skipMath: true');
  assert.doesNotMatch(el1.innerHTML, /<script>/, 'XSS script must be removed by DOMPurify even with skipMath');

  const el2 = new mockGlobal.Element();
  mathParsed = false;
  const res2 = mockGlobal.YanlanRichText.renderInto(el2, 'Hello $x^2$', { skipMath: false });
  assert.equal(res2.ok, true);
  assert.equal(mathParsed, true, 'KaTeX must run when skipMath: false');
});

test('loadChat uses first-screen limit=50 and loadOlderMessages prepends older pages', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');
  assert.match(source, /api\("\/conversations\/" \+ enc\(cid\) \+ "\/messages\?limit=50"\)/, 'loadChat must fetch limit=50');
  assert.match(source, /api\(\s*"\/conversations\/" \+ enc\(cid\) \+ "\/messages\?limit=50&cursor=" \+ enc\(c\._olderCursor\)\s*\)/, 'loadOlderMessages must pass cursor and limit=50');
  assert.match(source, /c\.messages = \[\.\.\.older, \.\.\.c\.messages\]/, 'loadOlderMessages must prepend older messages');
});

test('submitAttempt critical path avoids double loadChat and connects to SSE immediately', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');
  const submitStart = source.indexOf('async function submitAttempt(current)');
  const submitEnd = source.indexOf('async function regenerateTurn(', submitStart);
  assert.ok(submitStart > 0 && submitEnd > submitStart);
  const submitBody = source.slice(submitStart, submitEnd);

  // Must not have await loadChat on the happy path between POST /messages and follow(flow)
  const postMsgIdx = submitBody.indexOf('await api("/conversations/" + enc(cid) + "/messages"');
  const cancelCheckIdx = submitBody.indexOf('if (flow.cancel) {');
  const postGenIdx = submitBody.indexOf('await api("/conversations/" + enc(cid) + "/generations"');
  const followIdx = submitBody.indexOf('if (flows.get(cid) === flow) void follow(flow)');

  assert.ok(postMsgIdx > 0 && cancelCheckIdx > postMsgIdx && postGenIdx > cancelCheckIdx && followIdx > postGenIdx);

  // The happy path immediately preceding generation creation
  const betweenMsgAndCancel = submitBody.slice(postMsgIdx, cancelCheckIdx);
  assert.doesNotMatch(betweenMsgAndCancel, /await loadChat/, 'Happy path between POST messages and cancel check must not call loadChat');
  assert.match(betweenMsgAndCancel, /c\.messages\[optimisticIndex\] = mapped/, 'Optimistic message must be replaced in-memory');

  // The path between POST generations and follow(flow)
  const betweenGenAndFollow = submitBody.slice(postGenIdx, followIdx);
  assert.doesNotMatch(betweenGenAndFollow, /await loadChat/, 'Path between POST generations and follow(flow) must not await loadChat');
});
