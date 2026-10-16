import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTestDatabaseUrl } from './helpers/test-db.js';

const ENV_KEYS = ['TEST_DATABASE_NAME', 'TEST_DATABASE_URL', 'DATABASE_URL', 'TEST_DB_SSH_HOST', 'SKIP_DB_TESTS'] as const;

const inherited=Object.fromEntries(ENV_KEYS.map(key=>[key,process.env[key]]));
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
