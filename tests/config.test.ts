import { describe, it, expect } from 'vitest';
import { ConfigError, loadConfig, DEFAULT_RATE_LIMIT_GLOBAL_PER_MIN, DEFAULT_RATE_LIMIT_MESSAGES_PER_MIN, DEFAULT_RATE_LIMIT_GENERATIONS_PER_MIN, DEFAULT_RATE_LIMIT_UPLOAD_PER_HOUR } from '../src/config/index.js';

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

  it('8.0 RATE_LIMIT_*：缺省关闭 + §16 §12 ① 阈值默认', () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.rateLimitEnabled).toBe(false);
    expect(cfg.rateLimitGlobalPerMin).toBe(DEFAULT_RATE_LIMIT_GLOBAL_PER_MIN);
    expect(cfg.rateLimitMessagesPerMin).toBe(DEFAULT_RATE_LIMIT_MESSAGES_PER_MIN);
    expect(cfg.rateLimitGenerationsPerMin).toBe(DEFAULT_RATE_LIMIT_GENERATIONS_PER_MIN);
    expect(cfg.rateLimitUploadPerHour).toBe(DEFAULT_RATE_LIMIT_UPLOAD_PER_HOUR);
  });

  it('8.0 RATE_LIMIT_*：显式开启 + 覆盖阈值；非法阈值抛 ConfigError', () => {
    const cfg = loadConfig({
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_GLOBAL_PER_MIN: '120',
      RATE_LIMIT_MESSAGES_PER_MIN: '10',
      RATE_LIMIT_GENERATIONS_PER_MIN: '3',
      RATE_LIMIT_UPLOAD_PER_HOUR: '1',
    });
    expect(cfg.rateLimitEnabled).toBe(true);
    expect(cfg.rateLimitGlobalPerMin).toBe(120);
    expect(cfg.rateLimitMessagesPerMin).toBe(10);
    expect(cfg.rateLimitGenerationsPerMin).toBe(3);
    expect(cfg.rateLimitUploadPerHour).toBe(1);
    expect(() => loadConfig({ ...base, RATE_LIMIT_GLOBAL_PER_MIN: '-1' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, RATE_LIMIT_MESSAGES_PER_MIN: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, RATE_LIMIT_ENABLED: 'yes' })).toThrow(ConfigError);
  });
});
