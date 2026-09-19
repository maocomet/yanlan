import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTERNAL_DATABASE_PREFLIGHT_SQL,
  assertMigrationJournal,
  assertV01Fixture,
  buildV01MigrationsFolder,
  verifyExternallyManagedDatabases,
  type ExternalDatabasePreflight,
  type ExternalVerificationOps,
} from '../scripts/verify-migrations.js';
import { assertV01FixtureMatchesGitTag } from '../scripts/verify-v01-fixture-provenance.js';

const BASE_URL = 'postgresql://fixture.invalid/postgres';
const EMPTY_DB = 'gate7_r31_empty_test';
const UPGRADE_DB = 'gate7_r31_upgrade_test';
const V01_UPGRADE_DB = 'gate8_v01_upgrade_test';
const UPGRADE_0012_DB = 'gate8_0012_upgrade_test';

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

function emptyState(name: string): ExternalDatabasePreflight {
  return { currentDatabase: name, publicUserRelationCount: 0, migrationJournalExists: false };
}

function ops(inspectDatabase: ExternalVerificationOps['inspectDatabase']): ExternalVerificationOps {
  return {
    inspectDatabase: vi.fn(inspectDatabase),
    runMigrations: vi.fn(async () => undefined),
    assertFullSchema: vi.fn(async () => undefined),
    verify0010Upgrade: vi.fn(async () => undefined),
    verifyV01Upgrade: vi.fn(async () => undefined),
    verify0012Upgrade: vi.fn(async () => undefined),
    dropDatabase: vi.fn(async () => undefined),
  };
}

beforeEach(() => { vi.restoreAllMocks(); });

describe('migration journal contract', () => {
  it('accepts the repository migration chain through 0013', () => {
    expect(() => assertMigrationJournal()).not.toThrow();
  });

  it('validates the release-vendored v0.1 fixture and materializes exactly 0000~0003', () => {
    expect(() => assertV01Fixture()).not.toThrow();
    const dir = buildV01MigrationsFolder();
    try {
      expect(dir).toContain('drizzle-v01-fixture-');
      expect(readdirSync(dir).filter((name) => name.endsWith('.sql'))).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('proves the vendored bytes match the authoritative annotated tag in a Git worktree', () => {
    expect(() => assertV01FixtureMatchesGitTag()).not.toThrow();
  });

  it('fails closed on fixture hash drift or an undeclared extra file', () => {
    const root = mkdtempSync(join(tmpdir(), 'v01-fixture-test-'));
    try {
      cpSync('drizzle/baselines/v0.1', join(root, 'drizzle/baselines/v0.1'), { recursive: true });
      writeFileSync(join(root, 'drizzle/baselines/v0.1/drizzle/0001_closed_deadpool.sql'), 'tampered');
      expect(() => assertV01Fixture(root)).toThrow('SHA-256 不匹配');
      rmSync(join(root, 'drizzle/baselines/v0.1'), { recursive: true, force: true });
      cpSync('drizzle/baselines/v0.1', join(root, 'drizzle/baselines/v0.1'), { recursive: true });
      writeFileSync(join(root, 'drizzle/baselines/v0.1/extra.sql'), 'extra');
      expect(() => assertV01Fixture(root)).toThrow('实际文件集不匹配');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('externally-managed migration verifier preflight', () => {
  it('allows four distinct empty _test databases before running verification', async () => {
    const dependencies = ops(async (url) => emptyState(databaseName(url)));
    await verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies);
    expect(dependencies.inspectDatabase).toHaveBeenCalledTimes(4);
    expect(dependencies.runMigrations).toHaveBeenCalledTimes(2);
    expect(dependencies.assertFullSchema).toHaveBeenCalledTimes(2);
    expect(dependencies.verify0010Upgrade).toHaveBeenCalledOnce();
    expect(dependencies.verifyV01Upgrade).toHaveBeenCalledOnce();
    expect(dependencies.verify0012Upgrade).toHaveBeenCalledOnce();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it.each([
    ['ordinary table', 'r'],
    ['partitioned table', 'p'],
    ['view', 'v'],
    ['materialized view', 'm'],
    ['sequence', 'S'],
    ['foreign table', 'f'],
    ['index', 'i'],
    ['partitioned index', 'I'],
    ['composite relation', 'c'],
  ])('rejects a public %s (%s) before migration and never drops either target', async () => {
    const dependencies = ops(async (url) => ({ ...emptyState(databaseName(url)), publicUserRelationCount: 1 }));
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies))
      .rejects.toThrow(`空库验证目标 ${EMPTY_DB} 非空`);
    expect(dependencies.inspectDatabase).toHaveBeenCalledTimes(4);
    expect(dependencies.runMigrations).not.toHaveBeenCalled();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it('counts every pg_class relation in public instead of filtering selected relkinds', () => {
    expect(EXTERNAL_DATABASE_PREFLIGHT_SQL).toContain("n.nspname = 'public'");
    expect(EXTERNAL_DATABASE_PREFLIGHT_SQL).toContain('AS public_user_relation_count');
    expect(EXTERNAL_DATABASE_PREFLIGHT_SQL).not.toMatch(/relkind\s+(?:IN|=)/iu);
  });

  it('rejects a nonempty upgrade target after both read-only checks but before migration', async () => {
    const dependencies = ops(async (url) => {
      const name = databaseName(url);
      return { ...emptyState(name), publicUserRelationCount: name === UPGRADE_DB ? 1 : 0 };
    });
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies))
      .rejects.toThrow(`0010 升级验证目标 ${UPGRADE_DB} 非空`);
    expect(dependencies.inspectDatabase).toHaveBeenCalledTimes(4);
    expect(dependencies.runMigrations).not.toHaveBeenCalled();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it('treats an existing Drizzle journal as nonempty and does not expose the base URL', async () => {
    const dependencies = ops(async (url) => {
      const name = databaseName(url);
      return { ...emptyState(name), migrationJournalExists: name === EMPTY_DB };
    });
    let message = '';
    try { await verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toBe(`空库验证目标 ${EMPTY_DB} 非空`);
    expect(message).not.toContain(BASE_URL);
    expect(message).not.toContain('fixture.invalid');
    expect(dependencies.runMigrations).not.toHaveBeenCalled();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it('rejects unsafe names and identical targets without connecting', async () => {
    const unsafe = ops(async (url) => emptyState(databaseName(url)));
    await expect(verifyExternallyManagedDatabases(BASE_URL, 'production', UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, unsafe))
      .rejects.toThrow('明确包含 _test');
    expect(unsafe.inspectDatabase).not.toHaveBeenCalled();

    const identical = ops(async (url) => emptyState(databaseName(url)));
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, EMPTY_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, identical))
      .rejects.toThrow('四个验证目标必须使用不同的 _test 数据库');
    expect(identical.inspectDatabase).not.toHaveBeenCalled();
  });

  it('fails closed on current_database mismatch before migration', async () => {
    const dependencies = ops(async () => emptyState('different_test'));
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies))
      .rejects.toThrow(`数据库名不匹配（期望 ${EMPTY_DB}）`);
    expect(dependencies.runMigrations).not.toHaveBeenCalled();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it('finishes both read-only inspections when either inspection fails', async () => {
    const dependencies = ops(async (url) => {
      const name = databaseName(url);
      if (name === EMPTY_DB) throw new Error('synthetic inspection failure');
      return emptyState(name);
    });
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies))
      .rejects.toThrow(`空库验证目标 ${EMPTY_DB} 无法完成只读空库检查`);
    expect(dependencies.inspectDatabase).toHaveBeenCalledTimes(4);
    expect(dependencies.runMigrations).not.toHaveBeenCalled();
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });

  it('never drops externally-managed targets when migration later fails', async () => {
    const dependencies = ops(async (url) => emptyState(databaseName(url)));
    vi.mocked(dependencies.runMigrations).mockRejectedValueOnce(new Error('synthetic migration failure'));
    await expect(verifyExternallyManagedDatabases(BASE_URL, EMPTY_DB, UPGRADE_DB, V01_UPGRADE_DB, UPGRADE_0012_DB, dependencies))
      .rejects.toThrow('synthetic migration failure');
    expect(dependencies.dropDatabase).not.toHaveBeenCalled();
  });
});
