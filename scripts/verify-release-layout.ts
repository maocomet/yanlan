import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Exercise the compiled verifier against a release-shaped root that has no .git directory. */
export async function verifyReleaseLayout(projectRoot = process.cwd()): Promise<void> {
  const releaseRoot = mkdtempSync(join(projectRoot, '.verify-release-layout-'));
  let materialized: string | undefined;
  const previousCwd = process.cwd();
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    cpSync(join(projectRoot, 'dist', 'scripts'), join(releaseRoot, 'dist', 'scripts'), { recursive: true });
    cpSync(join(projectRoot, 'drizzle', 'baselines', 'v0.1'), join(releaseRoot, 'drizzle', 'baselines', 'v0.1'), { recursive: true });
    cpSync(join(projectRoot, 'package.json'), join(releaseRoot, 'package.json'));
    if (existsSync(join(releaseRoot, '.git'))) throw new Error('temporary release layout unexpectedly contains .git');
    process.chdir(releaseRoot);
    process.env.GIT_CEILING_DIRECTORIES = releaseRoot;
    const verifier = await import(`${pathToFileURL(join(releaseRoot, 'dist', 'scripts', 'verify-migrations.js')).href}?layout=${Date.now()}`);
    materialized = verifier.buildV01MigrationsFolder(releaseRoot) as string;
    const sql = readdirSync(materialized).filter((name) => name.endsWith('.sql')).sort();
    if (sql.length !== 4 || !existsSync(join(materialized, 'meta', '_journal.json'))) {
      throw new Error('release verifier did not materialize v0.1 0000~0003 fixture');
    }
    console.log('[release-layout] dist/scripts verifier materialized v0.1 fixture without .git');
  } finally {
    process.chdir(previousCwd);
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    if (materialized !== undefined) rmSync(materialized, { recursive: true, force: true });
    rmSync(releaseRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) verifyReleaseLayout().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
