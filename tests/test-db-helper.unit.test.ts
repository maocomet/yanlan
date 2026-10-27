import { afterEach, beforeEach, describe, expect, it,vi } from 'vitest';
import { resolveTestDatabaseUrl,retryTestCleanup } from './helpers/test-db.js';

const ENV_KEYS = ['TEST_DATABASE_NAME', 'TEST_DATABASE_URL', 'DATABASE_URL', 'TEST_DB_SSH_HOST', 'SKIP_DB_TESTS'] as const;

const inherited=Object.fromEntries(ENV_KEYS.map(key=>[key,process.env[key]]));
it('retries only an atomic fixture deadlock, without rerunning a test body',async()=>{
 const deadlock=Object.assign(new Error('fictional deadlock'),{code:'40P01'});
 const work=vi.fn().mockRejectedValueOnce(deadlock).mockResolvedValueOnce(undefined),pause=vi.fn(async()=>{});
 await retryTestCleanup(work,pause);expect(work).toHaveBeenCalledTimes(2);expect(pause).toHaveBeenCalledWith(100);
});
it('persistent fixture deadlock is bounded and remains a failure',async()=>{
 const error=Object.assign(new Error('fictional deadlock'),{code:'40P01'}),work=vi.fn().mockRejectedValue(error),pause=vi.fn(async()=>{});
 await expect(retryTestCleanup(work,pause)).rejects.toBe(error);expect(work).toHaveBeenCalledTimes(3);expect(pause).toHaveBeenCalledTimes(2);
});
it('other fixture errors are never retried or swallowed',async()=>{
 const error=Object.assign(new Error('fictional schema error'),{code:'42P01'}),work=vi.fn().mockRejectedValue(error),pause=vi.fn(async()=>{});
 await expect(retryTestCleanup(work,pause)).rejects.toBe(error);expect(work).toHaveBeenCalledTimes(1);expect(pause).not.toHaveBeenCalled();
});
beforeEach(()=>{for(const key of ENV_KEYS)delete process.env[key];});
afterEach(() => {
  for (const key of ENV_KEYS) {if(inherited[key]===undefined)delete process.env[key];else process.env[key]=inherited[key];}
});

describe('test DB helper explicit isolated database boundary', () => {
  it('keeps chat_backend_test as the default exact target', () => {
    process.env.TEST_DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/chat_backend_test';
    expect(resolveTestDatabaseUrl()).toContain('/chat_backend_test');
  });

  it('accepts an explicitly named, matching one-off _test database', () => {
    process.env.TEST_DATABASE_NAME = 'chat_backend_test_gate7r3_empty';
    process.env.TEST_DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/chat_backend_test_gate7r3_empty';
    expect(resolveTestDatabaseUrl()).toContain('/chat_backend_test_gate7r3_empty');
  });

  it('rejects a non-test name and a URL/name mismatch before connecting', () => {
    process.env.TEST_DATABASE_NAME = 'chat_backend_production';
    process.env.TEST_DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/chat_backend_production';
    expect(() => resolveTestDatabaseUrl()).toThrow('明确包含 _test');

    process.env.TEST_DATABASE_NAME = 'chat_backend_test_gate7r3_empty';
    process.env.TEST_DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/chat_backend_test_other';
    expect(() => resolveTestDatabaseUrl()).toThrow('必须指向显式测试库');
  });
});
