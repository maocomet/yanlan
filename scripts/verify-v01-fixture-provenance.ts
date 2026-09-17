import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertV01Fixture } from './verify-migrations.js';

const TAG = 'v0.1-backend';
const TAG_OBJECT = 'e39282546b83900446aa5a539ec9089e0dc99099';
const COMMIT = 'dce2192247928336ec0629bafe8c4f7315f58b60';
const FILES = [
  'drizzle/0000_steady_the_hunter.sql',
  'drizzle/0001_closed_deadpool.sql',
  'drizzle/0002_smiling_captain_britain.sql',
  'drizzle/0003_empty_sharon_carter.sql',
  'drizzle/meta/_journal.json',
] as const;

function git(args: string[], encoding?: BufferEncoding): string | Buffer {
  return execFileSync('git', args, encoding === undefined
    ? { stdio: ['ignore', 'pipe', 'pipe'] }
    : { encoding, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Development-only proof that the vendored release fixture matches the annotated tag byte-for-byte. */
export function assertV01FixtureMatchesGitTag(projectRoot = process.cwd()): void {
  const fixtureRoot = assertV01Fixture(projectRoot);
  const tagObject = String(git(['rev-parse', TAG], 'utf8')).trim();
  const commit = String(git(['rev-parse', `${TAG}^{commit}`], 'utf8')).trim();
  if (tagObject !== TAG_OBJECT || commit !== COMMIT) throw new Error('v0.1-backend tag identity mismatch');
  for (const relative of FILES) {
    const fromTag = git(['show', `${TAG}:${relative}`]);
    const vendored = readFileSync(join(fixtureRoot, ...relative.slice('drizzle/'.length).split('/')));
    if (!Buffer.isBuffer(fromTag) || !vendored.equals(fromTag)) {
      throw new Error(`vendored v0.1 fixture differs from tag: ${relative}`);
    }
  }
}

export function main(projectRoot = process.cwd()): void {
  try {
    if (String(git(['rev-parse', '--is-inside-work-tree'], 'utf8')).trim() !== 'true') {
      console.log('[v0.1-provenance] skipped: Git worktree unavailable');
      return;
    }
  } catch {
    console.log('[v0.1-provenance] skipped: Git worktree unavailable');
    return;
  }
  assertV01FixtureMatchesGitTag(projectRoot);
  console.log(`[v0.1-provenance] ${TAG_OBJECT} -> ${COMMIT}, 5 files byte-identical`);
}

const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) main();
