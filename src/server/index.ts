import { loadConfig, type AppConfig } from '../config/index.js';
import { buildApp } from './app.js';

let config: AppConfig;
try {
  config = loadConfig();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[config] 配置加载失败: ${message}`);
  process.exit(1);
}

const app = buildApp({ config, logger: true });

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
