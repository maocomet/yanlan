/**
 * Provider 模型发现 · 数据与服务层（v0.2 Gate 1 §2.1）。
 * 规范化模型 DTO / 错误类型：多 Provider（OpenRouter / GLM / DeepSeek）统一输出。
 *
 * Secret 边界：本模块不接触明文 Key——明文仅在 fetch 出站瞬间存在于服务器内存；
 * 日志 / 错误 / 结果一律只含 connection_id / provider / HTTP 状态 / 耗时（任务书 §2.1）。
 */

/** 当前已接入模型发现解析器的 Provider。 */
export type ProviderDiscoveryKind = 'openrouter' | 'glm' | 'deepseek' | 'openai-compatible';

/**
 * 规范化模型 DTO（内部 camelCase）。
 * - `id` = 上游 model_id，**必须原样保存 / 提交**，display_name 仅用于展示（任务书 §2.2）；
 * - 字段可空 / 空数组 = "未声明" → 按不支持处理（Gate 0 D4，**不猜测**）。
 */
export interface NormalizedProviderModel {
  id: string;
  displayName: string | null;
  contextLength: number | null;
  inputModalities: string[];
  outputModalities: string[];
  supportedParameters: string[];
  pricing: Record<string, unknown> | null;
  supportsStreaming: boolean;
  supportsTools: boolean;
  /** 上游是否当前可用（动态发现后按本次返回标记；缓存读回时来自 provider_model.available）。 */
  available: boolean;
  /** 上游原始元数据（排查 / 追溯用，不入对外 DTO 核心字段）。 */
  rawMetadata: unknown;
}

/** 刷新失败原因分类（路由层据此映射错误信封 / 连接状态；仅 401/403 判定为凭据错误）。 */
export type DiscoveryErrorKind =
  | 'auth' // 401/403 → 明确凭据错误
  | 'rate_limit' // 429
  | 'timeout' // AbortController 超时
  | 'network' // 连接中断 / 网络不可达
  | 'too_large' // 响应体超过最大限制
  | 'malformed' // 非 JSON / schema 校验失败
  | 'provider' // 5xx 或其它非预期 HTTP
  | 'unsupported_provider'; // provider 未接入解析器 / base_url 非法

/** 模型发现错误（仅脱敏信息；绝不携带 Key / Authorization / 完整请求体）。 */
export class ModelDiscoveryError extends Error {
  readonly kind: DiscoveryErrorKind;
  readonly httpStatus: number | null;

  constructor(
    kind: DiscoveryErrorKind,
    message: string,
    opts: { httpStatus?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'ModelDiscoveryError';
    this.kind = kind;
    this.httpStatus = opts.httpStatus ?? null;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * 模型列表结果。
 * - `stale=false`：新鲜 / 刷新成功；
 * - `stale=true`：刷新失败，返回**最后一次成功缓存**（不清空列表），`refreshError` 描述失败原因；
 * - `fetchedAt`：最近一次成功抓取时间（stale 时为缓存时间）。
 */
export interface ProviderModelListResult {
  models: NormalizedProviderModel[];
  fetchedAt: Date | null;
  stale: boolean;
  refreshError?: ModelDiscoveryError;
}

/** 最小日志接口（镜像 pino `info(obj, msg)` 形态；测试注入 spy 断言不泄漏 Key）。 */
export interface DiscoveryLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** 空 logger（缺省注入，避免测试 / 未接线路径必须传日志）。 */
export const silentDiscoveryLogger: DiscoveryLogger = {
  info: () => undefined,
  warn: () => undefined,
};
