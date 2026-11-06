import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('loadChat preserves pending/optimistic messages at bottom, older messages at top, and updates cursor when olderInMem is empty', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');

  assert.match(
    source,
    /olderInMem\s*=\s*c\.messages\.filter\(\s*\(m\)\s*=>\s*!existingIds\.has\(m\.id\)\s*&&\s*typeof m\.seq === "number"\s*&&\s*m\.seq > 0\s*&&\s*m\.seq < minSeq/,
    'olderInMem must strictly filter messages with valid positive seq < minSeq'
  );
  assert.match(
    source,
    /c\.messages\s*=\s*\[\.\.\.olderInMem,\s*\.\.\.raw,\s*\.\.\.pendingInMem\]/,
    'c.messages must place olderInMem at head, raw in middle, and pendingInMem at tail'
  );
  assert.match(
    source,
    /if \(olderInMem\.length === 0\) \{\s*c\._olderCursor = currentPage\.next_cursor \|\| null;/,
    'cursor must be updated when olderInMem is empty even if pendingInMem is non-empty'
  );
});

test('scheduleStreamPaint queues multiple message IDs in the same frame without dropping earlier messages', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');
  const start = source.indexOf('let streamPaintRaf = null;');
  const end = source.indexOf('function processEvent(', start);
  assert.ok(start > 0 && end > start, 'scheduleStreamPaint block must exist');
  const code = source.slice(start, end);

  const painted = [];
  let rafCallback = null;
  const ctx = {
    ui: {
      paint(cid, mid) {
        painted.push([cid, mid]);
      },
    },
    requestAnimationFrame(cb) {
      rafCallback = cb;
      return 1;
    },
    cancelAnimationFrame() {
      rafCallback = null;
    },
  };
  vm.runInNewContext(code + '\nglobalThis.scheduleStreamPaint = scheduleStreamPaint;', ctx);

  // Two different messages in the same conversation update within the same 16ms frame
  ctx.scheduleStreamPaint('conv-1', 'msg-1', false);
  ctx.scheduleStreamPaint('conv-1', 'msg-1', false); // duplicate delta for msg-1
  ctx.scheduleStreamPaint('conv-1', 'msg-2', false); // second message starts/streams in same frame
  assert.equal(painted.length, 0, 'should wait for rAF when immediate is false');
  assert.ok(rafCallback, 'rAF should be scheduled');

  rafCallback();
  assert.deepEqual(painted, [
    ['conv-1', 'msg-1'],
    ['conv-1', 'msg-2'],
  ], 'both msg-1 and msg-2 must be painted in order without dropping msg-1');

  // Test immediate flush when msg-1 is pending in rAF and msg-2 completes immediately
  painted.length = 0;
  ctx.scheduleStreamPaint('conv-1', 'msg-a', false);
  ctx.scheduleStreamPaint('conv-1', 'msg-b', true);
  assert.deepEqual(painted, [
    ['conv-1', 'msg-a'],
    ['conv-1', 'msg-b'],
  ], 'immediate flush must flush all queued messages in order without dropping msg-a');
  assert.equal(rafCallback, null, 'rAF must be cancelled after immediate flush');
});

test('YanlanPaperStream re-renders KaTeX math when transitioning from skipMath:true to skipMath:false with identical text', async () => {
  const paperStreamSource = await fs.readFile(new URL('../paper-stream.js', import.meta.url), 'utf8');
  const renderCalls = [];
  class FakeElement {
    constructor() {
      this.childNodes = [];
    }
    normalize() {}
    appendChild(n) {
      this.childNodes.push(n);
    }
  }
  const ctx = {
    window: null,
    WeakMap,
    document: {
      createElement() {
        return new FakeElement();
      },
    },
    YanlanRichText: {
      renderInto(_el, src, opts) {
        renderCalls.push({ src, skipMath: Boolean(opts?.skipMath) });
      },
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(paperStreamSource, ctx);

  const el = new FakeElement();
  // 1. Stream delta with skipMath: true
  ctx.YanlanPaperStream.render(el, 'Formula $E=mc^2$', true, { skipMath: true });
  assert.equal(renderCalls.length, 1);
  assert.equal(renderCalls[0].skipMath, true);

  // 2. Duplicate stream delta with same text and skipMath: true -> should be cached
  ctx.YanlanPaperStream.render(el, 'Formula $E=mc^2$', true, { skipMath: true });
  assert.equal(renderCalls.length, 1, 'identical text + identical skipMath must hit cache');

  // 3. Stream completes with identical text and skipMath: false -> MUST re-render to run KaTeX!
  ctx.YanlanPaperStream.render(el, 'Formula $E=mc^2$', false, { skipMath: false });
  assert.equal(renderCalls.length, 2, 'transition from skipMath:true to skipMath:false must not be skipped');
  assert.equal(renderCalls[1].skipMath, false);
});

test('loadOlderMessages resets _loadingOlder before UI render and prependOlder decorates chat', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function loadOlderMessages(cid)');
  const fnEnd = source.indexOf('async function loadModels(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const body = source.slice(fnStart, fnEnd);

  const resetBeforePrepend = body.indexOf('c._loadingOlder = false;\n      if (older.length > 0)');
  const prependCall = body.indexOf('ui.prependOlder(cid)');
  assert.ok(resetBeforePrepend > 0 && prependCall > resetBeforePrepend, '_loadingOlder must be reset to false before prependOlder is called');

  const appSource = await fs.readFile(new URL('../../prototypes/diary-v1/app.js', import.meta.url), 'utf8');
  const prependStart = appSource.indexOf('prependOlder(cid) {');
  const prependEnd = appSource.indexOf('paint(cid, activeMessageId) {', prependStart);
  assert.ok(prependStart > 0 && prependEnd > prependStart);
  const prependBody = appSource.slice(prependStart, prependEnd);

  assert.match(
    prependBody,
    /thoughtObservers\.splice\(0\)\.forEach\(\(observer\)\s*=>\s*observer\.disconnect\(\)\);/,
    'prependOlder must disconnect stale thought observers before re-hydrating'
  );
  assert.match(
    prependBody,
    /live\?\.decorateChat\?\.\(cid\);/,
    'prependOlder must re-apply live chat decorations (attachments, footers, last-turn UI) before measuring scrollHeight'
  );
});
