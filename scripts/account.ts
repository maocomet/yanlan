import pg from 'pg';
import { createDb } from '../src/db/db.js';
import { generateRecoveryCode, hashPassword, hashRecoveryCode } from '../src/auth/password.js';
import {
  DeviceSessionRepository,
  UserAccountRepository,
} from '../src/repository/index.js';

/**
 * v0.2 Gate 6 §8.3：单用户账号管理员 CLI（离线直连 DB，应急恢复用）。
 *
 * 场景：用户被锁在门外（忘记密码 / 丢全部设备）时，管理员在 VPS 本机执行恢复。
 * - `create-account <username>`：首次建账号（等价 /auth/setup），输出一次性恢复码；
 * - `reset-password <username>`：重置密码（PASSWORD 环境变量注入）+ 吊销全部设备；
 * - `generate-recovery <username>`：生成新的恢复码（覆盖旧码），仅输出一次；
 * - `revoke-sessions <username>`：吊销该账号全部设备会话；
 * - `list-sessions <username>`：列出设备（不输出 token_hash）。
 *
 * 用法（VPS 本机，需 DATABASE_URL）：
 * ```
 * DATABASE_URL='...' PASSWORD='...' npm run build:scripts && node dist/scripts/account.js reset-password <username>
 * ```
 * 密码绝不从命令行参数传入（避免进 shell history）；恢复码只输出到 stdout。
 */

function usage(): void {
  console.error(`用法:
  node dist/scripts/account.js create-account <username>      # 建账号 + 输出恢复码（PASSWORD env）
  node dist/scripts/account.js reset-password <username>      # 重置密码 + 吊销全部设备（PASSWORD env）
  node dist/scripts/account.js generate-recovery <username>   # 生成新恢复码（覆盖旧码）
  node dist/scripts/account.js revoke-sessions <username>     # 吊销全部设备
  node dist/scripts/account.js list-sessions <username>       # 列出设备`);
}

async function connect(): Promise<{ pool: pg.Pool; accountRepo: UserAccountRepository; sessionRepo: DeviceSessionRepository }> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL 未配置');
  }
  const pool = new pg.Pool({ connectionString: url });
  const db = createDb(pool);
  return { pool, accountRepo: new UserAccountRepository(db), sessionRepo: new DeviceSessionRepository(db) };
}

async function main(): Promise<void> {
  const [cmd, username] = process.argv.slice(2);
  if (cmd === undefined || username === undefined) {
    usage();
    process.exit(1);
  }
  const { pool, accountRepo, sessionRepo } = await connect();
  try {
    const account = await accountRepo.findByUsername(username);
    switch (cmd) {
      case 'create-account': {
        if (account !== undefined) throw new Error(`账号已存在: ${username}`);
        const password = process.env.PASSWORD;
        if (!password || password.length < 10) throw new Error('PASSWORD 必须 ≥10 字符（经环境变量注入）');
        const now = new Date();
        const recoveryCode = generateRecoveryCode();
        const row = await accountRepo.create({
          username,
          passwordHash: await hashPassword(password),
          recoveryCodeHash: hashRecoveryCode(recoveryCode),
          recoveryCreatedAt: now,
          createdAt: now,
          updatedAt: now,
        });
        console.log(`[account] 已创建账号 ${row.username}（${row.id}）`);
        console.log(`[account] 一次性恢复码（请立即抄写保存，仅此一次）: ${recoveryCode}`);
        break;
      }
      case 'reset-password': {
        if (account === undefined) throw new Error(`账号不存在: ${username}`);
        const password = process.env.PASSWORD;
        if (!password || password.length < 10) throw new Error('PASSWORD 必须 ≥10 字符（经环境变量注入）');
        await accountRepo.updatePassword(account.id, await hashPassword(password));
        const revoked = await sessionRepo.revokeAllForUser(account.id);
        console.log(`[account] 已重置 ${account.username} 密码并吊销 ${revoked} 个设备`);
        break;
      }
      case 'generate-recovery': {
        if (account === undefined) throw new Error(`账号不存在: ${username}`);
        const recoveryCode = generateRecoveryCode();
        await accountRepo.setRecoveryCode(account.id, hashRecoveryCode(recoveryCode), new Date());
        console.log(`[account] 已生成新恢复码（覆盖旧码；仅此一次显示）: ${recoveryCode}`);
        break;
      }
      case 'revoke-sessions': {
        if (account === undefined) throw new Error(`账号不存在: ${username}`);
        const revoked = await sessionRepo.revokeAllForUser(account.id);
        console.log(`[account] 已吊销 ${account.username} 全部 ${revoked} 个设备`);
        break;
      }
      case 'list-sessions': {
        if (account === undefined) throw new Error(`账号不存在: ${username}`);
        const sessions = await sessionRepo.listByUser(account.id);
        for (const s of sessions) {
          console.log(`  ${s.id}  ${s.label}  created=${s.createdAt.toISOString()}  revoked=${s.revokedAt?.toISOString() ?? '否'}`);
        }
        if (sessions.length === 0) console.log('[account] 无设备会话');
        break;
      }
      default:
        usage();
        process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('[account] 失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
