import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertV01Fixture } from './verify-migrations.js';

const STANDARD_ENTRYPOINTS = {
  'db:migrate': 'dist/scripts/migrate.js',
  'verify:migrations': 'dist/scripts/verify-migrations.js',
} as const;

type PackageJson = { scripts?: Record<string, string> };
type ScriptsTsconfig = { compilerOptions?: { rootDir?: string; outDir?: string } };

function commandEntrypoint(command: string): string | undefined {
  const lastCommand = command.split('&&').at(-1)?.trim();
  const match = lastCommand?.match(/^node\s+([^\s]+)$/u);
  return match?.[1]?.replaceAll('\\', '/');
}

/** 验证标准 migration npm scripts 与本次构建的真实稳定入口一致。 */
export function verifyBuiltScriptEntrypoints(projectRoot = process.cwd()): string[] {
  const packageJson = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8')) as PackageJson;
  const tsconfig = JSON.parse(
    readFileSync(resolve(projectRoot, 'tsconfig.scripts.json'), 'utf8').replace(/^\s*\/\/.*$/gmu, ''),
  ) as ScriptsTsconfig;
  if (tsconfig.compilerOptions?.rootDir !== '.' || tsconfig.compilerOptions.outDir !== 'dist') {
    throw new Error('tsconfig.scripts.json 必须使用仓库根 rootDir=. 与 outDir=dist');
  }
  const verified: string[] = [];

  for (const [scriptName, expectedEntrypoint] of Object.entries(STANDARD_ENTRYPOINTS)) {
    const command = packageJson.scripts?.[scriptName];
    if (!command) throw new Error(`package.json 缺少 ${scriptName}`);
    const actualEntrypoint = commandEntrypoint(command);
    if (actualEntrypoint !== expectedEntrypoint) {
      throw new Error(`${scriptName} 必须指向 ${expectedEntrypoint}，实际为 ${actualEntrypoint ?? '无法解析'}`);
    }
    const artifact = resolve(projectRoot, ...expectedEntrypoint.split('/'));
    if (!statSync(artifact, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${scriptName} 构建入口不存在：${expectedEntrypoint}`);
    }
    verified.push(expectedEntrypoint);
  }

  assertV01Fixture(projectRoot);
  verified.push('drizzle/baselines/v0.1/manifest.json');

  return verified;
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const verified = verifyBuiltScriptEntrypoints();
  console.log(`[script-entrypoints] verified ${verified.join(', ')}`);
}
