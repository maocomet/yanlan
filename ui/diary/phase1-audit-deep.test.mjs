import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('loadChat preserves pending/optimistic messages at bottom and genuinely older messages at top', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');

  // Verify the exact merge logic in loadChat
  assert.match(
    source,
    /olderInMem\s*=\s*c\.messages\.filter\(\s*\(m\)\s*=>\s*!existingIds\.has\(m\.id\)\s*&&\s*typeof m\.seq === "number"\s*&&\s*m\.seq > 0\s*&&\s*m\.seq < minSeq/,
    'olderInMem must strictly filter messages with valid positive seq < minSeq'
  );
  assert.match(
    source,
    /pendingInMem\s*=\s*c\.messages\.filter\(\s*\(m\)\s*=>\s*!existingIds\.has\(m\.id\)\s*&&\s*\(typeof m\.seq !== "number" \|\| m\.seq <= 0 \|\| m\.seq >= minSeq\)/,
    'pendingInMem must capture unsequenced or pending messages'
  );
  assert.match(
    source,
    /c\.messages\s*=\s*\[\.\.\.olderInMem,\s*\.\.\.raw,\s*\.\.\.pendingInMem\]/,
    'c.messages must place olderInMem at head, raw in middle, and pendingInMem at tail'
  );
});

test('loadOlderMessages resets _loadingOlder before UI render to prevent stuck disabled button', async () => {
  const source = await fs.readFile(new URL('./live.js', import.meta.url), 'utf8');
  const fnStart = source.indexOf('async function loadOlderMessages(cid)');
  const fnEnd = source.indexOf('async function loadModels(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const body = source.slice(fnStart, fnEnd);

  const resetBeforePrepend = body.indexOf('c._loadingOlder = false;\n      if (older.length > 0)');
  const prependCall = body.indexOf('ui.prependOlder(cid)');
  assert.ok(resetBeforePrepend > 0 && prependCall > resetBeforePrepend, '_loadingOlder must be reset to false before prependOlder is called');
});

test('prependOlder disconnects thoughtObservers to prevent memory leaks', async () => {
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
});

test('simulation of chat merge logic with 100 messages and in-flight optimistic message', () => {
  // Simulate backend raw messages (latest 50 of 100: seq 51..100)
  const raw = Array.from({ length: 50 }, (_, i) => ({
    id: `m-${i + 51}`,
    seq: i + 51,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message ${i + 51}`,
  }));

  // Suppose client already has older messages seq 1..50, plus a currently sending optimistic message
  const olderMessages = Array.from({ length: 50 }, (_, i) => ({
    id: `m-${i + 1}`,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message ${i + 1}`,
  }));
  const optimisticMessage = {
    id: 'sending-test-uuid',
    role: 'user',
    text: 'Optimistic in-flight message',
    delivery: 'sending',
    // note: seq is undefined!
  };

  const existingInClient = [...olderMessages, optimisticMessage];

  const minSeq = raw[0].seq ?? 0; // 51
  const existingIds = new Set(raw.map((m) => m.id));
  const hidden = new Set();

  const olderInMem = existingInClient.filter(
    (m) => !existingIds.has(m.id) && typeof m.seq === 'number' && m.seq > 0 && m.seq < minSeq && !hidden.has(m.id)
  );
  const pendingInMem = existingInClient.filter(
    (m) => !existingIds.has(m.id) && (typeof m.seq !== 'number' || m.seq <= 0 || m.seq >= minSeq) && !hidden.has(m.id)
  );

  const merged = [...olderInMem, ...raw, ...pendingInMem];

  // Assertions:
  // 1. Total length is 50 (older) + 50 (raw) + 1 (optimistic) = 101
  assert.equal(merged.length, 101);
  // 2. The first 100 messages are strictly sequential from seq 1 to 100
  for (let i = 0; i < 100; i++) {
    assert.equal(merged[i].seq, i + 1, `Message at index ${i} must have seq ${i + 1}`);
  }
  // 3. The optimistic message MUST be at the very end (index 100), NOT at the top!
  assert.equal(merged[100].id, 'sending-test-uuid');
  assert.equal(merged[100].delivery, 'sending');
  assert.equal(merged[0].id, 'm-1');
});
