import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyBuiltScriptEntrypoints } from '../scripts/verify-script-entrypoints.js';

const roots: string[] = [];

function fixture(scripts: Record<string, string>, artifacts: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'yanlan-entrypoints-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
  writeFileSync(join(root, 'tsconfig.scripts.json'), JSON.stringify({
    compilerOptions: { rootDir: '.', outDir: 'dist' },
  }));
  cpSync(resolve('drizzle/baselines/v0.1'), join(root, 'drizzle/baselines/v0.1'), { recursive: true });
  for (const artifact of artifacts) {
    const path = join(root, ...artifact.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('migration script build entrypoints', () => {
  const canonical = ['dist/scripts/migrate.js', 'dist/scripts/verify-migrations.js'];
  const scripts = {
    'db:migrate': 'npm run build:scripts && node dist/scripts/migrate.js',
    'verify:migrations': 'npm run build:scripts && node dist/scripts/verify-migrations.js',
  };

  it('accepts both canonical artifacts regardless of checkout directory name', () => {
    const root = fixture(scripts, canonical);
    expect(verifyBuiltScriptEntrypoints(root)).toEqual([
      ...canonical,
      'drizzle/baselines/v0.1/manifest.json',
    ]);
  });

  it('rejects a package script that embeds the current checkout directory name', () => {
    const root = fixture(scripts, canonical);
    const checkoutName = basename(root);
    const packageScripts = {
      ...scripts,
      'db:migrate': `npm run build:scripts && node dist/${checkoutName}/scripts/migrate.js`,
    };
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: packageScripts }));
    expect(() => verifyBuiltScriptEntrypoints(root)).toThrow('db:migrate 必须指向 dist/scripts/migrate.js');
  });

  it('rejects a source root outside the repository that would embed the checkout name', () => {
    const root = fixture(scripts, canonical);
    writeFileSync(join(root, 'tsconfig.scripts.json'), JSON.stringify({
      compilerOptions: { rootDir: '..', outDir: 'dist' },
    }));
    expect(() => verifyBuiltScriptEntrypoints(root)).toThrow(
      'tsconfig.scripts.json 必须使用仓库根 rootDir=. 与 outDir=dist',
    );
  });

  it('fails closed when either compiled standard entrypoint is missing', () => {
    const root = fixture(scripts, [canonical[0]!]);
    expect(() => verifyBuiltScriptEntrypoints(root)).toThrow(
      'verify:migrations 构建入口不存在：dist/scripts/verify-migrations.js',
    );
  });
});
