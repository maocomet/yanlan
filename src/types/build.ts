import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { name: string; version: string };

/**
 * 服务元信息（/meta 用）。
 * build 标识来源：优先 BUILD_ID 环境变量，其次取 git 短哈希（失败回退 'dev'）。
 */
export const SERVICE_NAME = pkg.name;
export const SERVICE_VERSION = pkg.version;

export function resolveBuildId(): string {
  const explicit = process.env.BUILD_ID;
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cp = require('node:child_process') as any;
    const hash: string = cp.execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return hash.trim();
  } catch {
    return 'dev';
  }
}

export const BUILD_ID = resolveBuildId();
