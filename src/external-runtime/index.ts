/**
 * 7.3 外部 Runtime 领域层统一出口：External Runtime 配置管理 + Secret persistence adapter。
 * 依赖方向：本层可 import repository / secret（SecretStore 边界）；被 routes（管理 API）与
 * server（composition root）消费；**不反向依赖 Runtime / External 协议**（runtime 解析经
 * createExternalRuntimeChatRuntimeFromConfig 的 resolveTokenByRef 回调）。
 */
export {
  ExternalRuntimeSecretService,
  EXTERNAL_RUNTIME_REF_PREFIX,
} from './external-runtime-secret.js';
export type {
  ExternalRuntimeConfigCreateInput,
  ExternalRuntimeConfigUpdateInput,
  ExternalConnectionTestResult,
} from './external-runtime-secret.js';
