import { loadConfig } from '../config/index.js';
import { startApp } from './start.js';

/**
 * 生产启动入口：装配 DB + SecretStore + 生命周期编排 → **启动恢复（DB ready 后、接受请求前）**
 * → listen。配置加载 / 启动恢复 / listen 失败均 fail-fast（process.exit(1)，不静默忽略）。
 */
let config;
let app;
try {
  config = loadConfig();
  app = await startApp({ config, logger: true });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[startup] 启动失败（配置 / boot / 孤儿恢复）: ${message}`);
  process.exit(1);
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
