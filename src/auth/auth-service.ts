import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import { TransactionManager, type DbClient } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import { DeviceSessionRepository, UserAccountRepository, type DeviceSessionRow } from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { constantTimeEqual } from './authenticator.js';
import { DEFAULT_SESSION_TTL_MS, type IssuedSession } from './device-session.js';
import { DUMMY_PASSWORD_HASH, generateRecoveryCode, hashPassword, hashRecoveryCode, verifyPassword } from './password.js';

/**
 * v0.2 Gate 6 §8.3：账号服务——setup / login / recover 的业务与安全编排。
 *
 * Codex 审查修复：
 * - **DB singleton**：setup 依赖 `user_account_singleton_idx`（partial unique on (true)），
 *   并发第二个 setup 触发 23505 → 409 `account_already_exists`（杜绝 TOCTOU 抢占）；
 * - **防枚举 dummy scrypt**：账号不存在时对提交密码跑 `verifyPassword(password, DUMMY_PASSWORD_HASH)`
 *   使时序一致（不枚举账号）；
 * - **recover 事务化**：消费恢复码 + 重置密码 + 吊销全部设备 + 签发新会话在同一 DB 事务内原子完成，
 *   任一步失败整体回滚（恢复码不被消耗）。
 */

const USER_ACCOUNT_SINGLETON_UQ = 'user_account_singleton_idx';

export interface AuthServiceDeps {
  tx: TransactionManager;
  accountRepo: UserAccountRepository;
  sessionRepo: DeviceSessionRepository;
  ttlMs: number;
  /**
   * 测试注入：替换 recover 事务内使用的仓储工厂（`sessionRepoFactory` 抛错可验证事务回滚）。
   * 生产不提供 → 默认 `new UserAccountRepository(client)` / `new DeviceSessionRepository(client)`。
   */
  recoverRepoFactory?: {
    account?: (client: DbClient) => Pick<UserAccountRepository, 'consumeRecoveryCode' | 'updatePassword'>;
    session?: (client: DbClient) => Pick<DeviceSessionRepository, 'revokeAllForUser' | 'create'>;
  };
}

export interface SessionMeta {
  label?: string;
  userAgent?: string;
  ipAddress?: string;
}

export interface SetupResult {
  account: { id: string; username: string };
  recoveryCode: string;
}

export interface LoginResult extends IssuedSession {
  account: { id: string; username: string };
}

export interface RecoverResult {
  account: { id: string; username: string };
  revokedSessions: number;
  session: DeviceSessionRow;
  token: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 生成设备会话 token（32B base64url）并构造 device_session 行。 */
function buildSessionRow(userId: string, meta: SessionMeta, ttlMs: number): { token: string; row: Parameters<DeviceSessionRepository['create']>[0] } {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs);
  return {
    token,
    row: {
      id: ulid(),
      userId,
      tokenHash: hashToken(token),
      label: meta.label,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      expiresAt,
    },
  };
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  /** 是否已初始化账号（setup 路由「初始化后统一 409」前置判断）。 */
  async hasAccount(): Promise<boolean> {
    return (await this.deps.accountRepo.count()) > 0;
  }

  /** 首次初始化账号；DB singleton 冲突 → 409 account_already_exists。返回恢复码（仅此一次）。 */
  async setupAccount(username: string, password: string): Promise<SetupResult> {
    const passwordHash = await hashPassword(password);
    const recoveryCode = generateRecoveryCode();
    const now = new Date();
    let account;
    try {
      account = await this.deps.accountRepo.create({
        username,
        passwordHash,
        recoveryCodeHash: hashRecoveryCode(recoveryCode),
        recoveryCreatedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      if (isPgUniqueViolation(err, USER_ACCOUNT_SINGLETON_UQ) || isPgUniqueViolation(err, 'user_account_username_uq')) {
        throw new AppError('account_already_exists', { message: 'account already exists', userMessage: '账号已存在，请直接登录' });
      }
      throw err;
    }
    return { account: { id: account.id, username: account.username }, recoveryCode };
  }

  /**
   * 登录：账号不存在也跑 dummy scrypt（时序一致，不枚举）；成功签发 device session。
   * 返回 `{ account, session, token }`——token 仅此一次（写入 HttpOnly cookie）。
   */
  async login(username: string, password: string, meta: SessionMeta): Promise<LoginResult> {
    const account = await this.deps.accountRepo.findByUsername(username);
    // 账号不存在 → 对 dummy 哈希校验提交密码（恒定时间，防枚举）。
    const ok = account === undefined
      ? await verifyPassword(password, DUMMY_PASSWORD_HASH)
      : await verifyPassword(password, account.passwordHash);
    if (!ok) {
      throw new AppError('invalid_credentials', { message: 'invalid username or password', userMessage: '用户名或密码不正确' });
    }
    const issued = buildSessionRow(account!.id, meta, this.deps.ttlMs);
    const session = await this.deps.sessionRepo.create(issued.row);
    return { account: { id: account!.id, username: account!.username }, session, token: issued.token };
  }

  /**
   * 一次性恢复码恢复：消费码 + 重置密码 + 吊销全部设备 + 签发新会话 **同一事务**。
   * 任一步失败 → 整体回滚（恢复码不被消耗，密码不变，旧设备仍有效）。
   */
  async recoverAccount(
    username: string,
    recoveryCode: string,
    newPassword: string,
    meta: SessionMeta,
  ): Promise<RecoverResult> {
    const account = await this.deps.accountRepo.findByUsername(username);
    if (account === undefined || account.recoveryCodeHash === null) {
      throw new AppError('recovery_code_invalid', { message: 'invalid recovery code', userMessage: '恢复码不正确或已使用' });
    }
    const submittedHash = hashRecoveryCode(recoveryCode.trim().toUpperCase());
    if (!constantTimeEqual(submittedHash, account.recoveryCodeHash)) {
      throw new AppError('recovery_code_invalid', { message: 'invalid recovery code', userMessage: '恢复码不正确或已使用' });
    }

    const passwordHash = await hashPassword(newPassword);
    return this.deps.tx.tx(async (client) => {
      const acctRepo = this.deps.recoverRepoFactory?.account?.(client) ?? new UserAccountRepository(client);
      const sessRepo = this.deps.recoverRepoFactory?.session?.(client) ?? new DeviceSessionRepository(client);
      // 原子条件消费：expected = 本次验证的 submittedHash。若验证后被轮换，0 行 → 拒绝（旧码不能消费新码）。
      const consumed = await acctRepo.consumeRecoveryCode(account.id, submittedHash);
      if (!consumed) {
        throw new AppError('recovery_code_invalid', { message: 'recovery code already used or rotated', userMessage: '恢复码已使用' });
      }
      await acctRepo.updatePassword(account.id, passwordHash);
      const revoked = await sessRepo.revokeAllForUser(account.id);
      const issued = buildSessionRow(account.id, meta, this.deps.ttlMs);
      const session = await sessRepo.create(issued.row);
      return { account: { id: account.id, username: account.username }, revokedSessions: revoked, session, token: issued.token };
    });
  }
}

/** 缺省 TTL（与 DeviceSessionService 一致）。 */
export const AUTH_SERVICE_DEFAULT_TTL_MS = DEFAULT_SESSION_TTL_MS;
