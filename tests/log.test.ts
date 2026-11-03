import { describe, it, expect } from 'vitest';
import { pino } from 'pino';
import { Writable } from 'node:stream';
import type { AppConfig } from '../src/config/types.js';
import { loggerOptions, createLogger, REDACT_PATHS } from '../src/log/logger.js';
import { redactSensitive, redactSensitiveText } from '../src/log/redact.js';

const cfg: AppConfig = {
  host: '127.0.0.1',
  port: 4000,
  nodeEnv: 'test',
  logLevel: 'info',
  logRedact: true,
  maxRequestBodyBytes: 1024 * 1024,
};

function captureLog(level: 'info' | 'error', fields: Record<string, unknown>) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  const log = pino({ ...loggerOptions(cfg), base: undefined }, stream);
  log[level](fields, 'test-message');
  return lines.join('');
}

describe('4.1 结构化日志与脱敏', () => {
  it('loggerOptions 在 logRedact=true 时携带脱敏路径', () => {
    const opts = loggerOptions(cfg);
    expect(opts.redact).toBeDefined();
    expect(REDACT_PATHS).toContain('req.headers.authorization');
    expect(REDACT_PATHS).toContain('secret');
  });

  it('含 secret/token 的日志输出被脱敏为 ***，无明文', () => {
    const out = captureLog('info', {
      secret: 'sk-live-abcdef',
      token: 'JWT-SECRET-VALUE',
      visible: 'hello',
    });
    expect(out).not.toContain('sk-live-abcdef');
    expect(out).not.toContain('JWT-SECRET-VALUE');
    expect(out).toContain('***');
    expect(out).toContain('hello');
  });

  it('createLogger 可独立创建 pino 实例', () => {
    const log = createLogger({ ...cfg, logLevel: 'silent' });
    expect(typeof log.info).toBe('function');
    log.silent({ secret: 'x' }, 'no-op');
  });

  it('redactSensitive 递归脱敏敏感键', () => {
    const result = redactSensitive({
      provider: 'openrouter',
      api_key: 'sk-abc',
      nested: { password: 'p@ss', note: 'keep' },
    });
    expect(result).toEqual({
      provider: 'openrouter',
      api_key: '***',
      nested: { password: '***', note: 'keep' },
    });
  });

  it('redactSensitiveText 脱敏连接串、Bearer 与 query token', () => {
    const input =
      'db=postgres://user:db-pass@host/chat authorization: Bearer auth-secret ' +
      'url=https://example.test/run?api_key=sk-live-demo&x=1';
    const out = redactSensitiveText(input);
    expect(out).not.toContain('db-pass');
    expect(out).not.toContain('auth-secret');
    expect(out).not.toContain('sk-live-demo');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('&x=1');
  });

  it('5.1 Review 回归：author_* 不误伤；Authorization/authToken/api_key/password/secret 仍脱敏', () => {
    const result = redactSensitive({
      author_kind: 'user',
      author_id: 'abc-123',
      conversation_id: 'c1',
      authorization: 'Bearer sk-live',
      authToken: 'tok-secret',
      api_key: 'sk-abc',
      password: 'p@ss',
      secret: 's-value',
      auth_token_ref: 'openrouter:key',
    });
    expect(result).toEqual({
      author_kind: 'user',
      author_id: 'abc-123',
      conversation_id: 'c1',
      authorization: '***',
      authToken: '***',
      api_key: '***',
      password: '***',
      secret: '***',
      auth_token_ref: '***',
    });
  });
});

describe('OAuth request privacy',()=>{
  it('omits callback query credentials, arbitrary headers and bodies from request logs',()=>{
    const out=captureLog('info',{req:{method:'GET',url:'/api/v1/mcp-oauth/callback?code=fixture-code&state=fixture-state',headers:{'x-private':'fixture-header'},body:{text:'fixture-private-body'}}});
    expect(out).toContain('/api/v1/mcp-oauth/callback');
    for(const value of ['fixture-code','fixture-state','fixture-header','fixture-private-body'])expect(out).not.toContain(value);
  });
});
