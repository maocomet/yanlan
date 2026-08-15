import { describe, it, expect } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/index.js';

const base: NodeJS.ProcessEnv = {};

describe('4.1 配置加载与校验', () => {
  it('默认值：host/port/1MB bodyLimit/logRedact', () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.port).toBe(4000);
    expect(cfg.nodeEnv).toBe('development');
    expect(cfg.maxRequestBodyBytes).toBe(1024 * 1024);
    expect(cfg.logRedact).toBe(true);
    expect(cfg.authToken).toBeUndefined();
    expect(cfg.databaseUrl).toBeUndefined();
  });

  it('解析显式值；空串视为未配置', () => {
    const cfg = loadConfig({
      HOST: '0.0.0.0',
      PORT: '8080',
      NODE_ENV: 'production',
      AUTH_TOKEN: '  tok  ',
      LOG_REDACT: 'false',
      DATABASE_URL: '',
    });
    expect(cfg.host).toBe('0.0.0.0');
    expect(cfg.port).toBe(8080);
    expect(cfg.nodeEnv).toBe('production');
    expect(cfg.authToken).toBe('tok');
    expect(cfg.logRedact).toBe(false);
    expect(cfg.databaseUrl).toBeUndefined();
  });

  it('非法 PORT / NODE_ENV / LOG_LEVEL / 布尔值抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PORT: '70000' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, NODE_ENV: 'prod' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, LOG_REDACT: 'yes' })).toThrow(ConfigError);
  });
});
