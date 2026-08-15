import { buildApp } from './app.js';

const HOST = process.env.HOST ?? '127.0.0.1';
const rawPort = process.env.PORT ?? '4000';
const PORT = Number.parseInt(rawPort, 10);

if (Number.isNaN(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`[config] 非法 PORT=${rawPort}`);
  process.exit(1);
}

const app = buildApp({ logger: true });

try {
  await app.listen({ host: HOST, port: PORT });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
