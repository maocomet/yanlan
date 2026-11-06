import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('real request path refreshes model cache, invalidates provider changes and rejects late account results', async () => {
  const source = await readFile(new URL('./live.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function request('), end = source.indexOf('  const api = request;', start);
  const context = {Headers, FormData, AbortSignal, Error, JSON, sessionEpoch: 1, authenticated: false, cachedFunctionModels: null, diag: null, knownErrors: {}, window: {}, response: {selection: {model: 'old'}}, fetch: async () => Response.json(context.response)};
  vm.runInNewContext(source.slice(start, end) + '\nglobalThis.request=request', context);
  await context.request('/function-models'); assert.equal(context.cachedFunctionModels.selection.model, 'old');
  context.response = {selection: {model: 'new'}};
  await context.request('/function-models', {method: 'PUT', body: {}}); assert.equal(context.cachedFunctionModels.selection.model, 'new');
  await context.request('/provider-connections/fixture', {method: 'DELETE'}); assert.equal(context.cachedFunctionModels, null);
  context.fetch = async () => {context.sessionEpoch++; return Response.json({selection: {model: 'wrong-account'}});};
  await context.request('/function-models'); assert.equal(context.cachedFunctionModels, null);
});

test('MCP tool cards use selected partner permissions rather than shared first-response metadata', async () => {
  const source = await readFile(new URL('../../prototypes/diary-v1/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function serverTools(s)'), end = source.indexOf('  const localCatalog', start);
  let selected = {_catalog: [{kind: 'mcp', server_id: 's', name: 'fixture_tool', available: false}]};
  const context = {live: {}, partner: () => selected};
  vm.runInNewContext(source.slice(start, end) + '\nglobalThis.tools=serverTools', context);
  assert.equal(context.tools({id: 's', tools: [{available: true}]}).at(0).available, false);
  selected = {_catalog: [{kind: 'mcp', server_id: 's', name: 'fixture_tool', available: true}]};
  assert.equal(context.tools({id: 's', tools: [{available: false}]}).at(0).available, true);
  assert.equal(context.tools({id: 'other', tools: [{available: true}]}).length, 0);
});

test('private clear cancels queued stream paints and clears cached settings with existing memory private state', async () => {
  const source = await readFile(new URL('./live.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function privateClear()'), end = source.indexOf('  async function request(', start);
  const state = Object.fromEntries(['partners','conversations','providers','servers','avatars','memories','people'].map(k => [k, ['fictional-private']]));
  let cancelled = null, cleared = 0;
  const context = {state, cachedFunctionModels: {selection: 'old'}, pendingStreamPaints: new Map([['cid', new Set(['old'])]]), streamPaintRaf: 9, cancelAnimationFrame: id => {cancelled = id;}, window: {YanlanMemoryChecks: {clearPrivateState: () => cleared++}}, usageTracker: null, lastTurnUI: null, turns: new Map(), authenticated: true, sessionEpoch: 1, preferences: {}, remembered: '', sessionStorage: {removeItem() {}}, flows: new Map(), uploads: new Map(), attempts: new Map(), pendingKey: 'fixture', nameTask: null, nameTimer: null, clearTimeout() {}, document: {querySelectorAll: () => []}};
  vm.runInNewContext(source.slice(start, end) + '\nglobalThis.clear=privateClear', context); context.clear();
  assert.equal(cancelled, 9); assert.equal(context.pendingStreamPaints.size, 0); assert.equal(context.cachedFunctionModels, null); assert.equal(cleared, 1); assert.equal(context.authenticated, false);
});
