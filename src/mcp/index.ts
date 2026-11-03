/**
 * 6.4 / 6.5 MCP 领域层统一出口：streamable-http 协议客户端（initialize / tools/list / tools/call
 * + 会话 + cursor 分页）+ Server auth Secret persistence adapter + 工具发现与统一映射服务。
 * 依赖方向：本层可 import repository / secret（SecretStore 边界）；被 routes（管理 API）与 server
 * （composition root）消费；**不反向依赖 Runtime / Provider 协议 / External**。
 */
export {
  MCP_PROTOCOL_VERSION,
  MCP_INITIALIZE_TIMEOUT_MS,
  MCP_TOOL_TIMEOUT_MS,
  McpError,
  mcpInitialize,
  mcpRequest,
  McpClientService,
} from './client.js';
export type {
  McpInitializeResult,
  McpInitializeParams,
  McpToolDefinition,
  McpListToolsResult,
  McpCallResult,
  McpRequestParams,
  McpRequestResult,
  McpServerEndpoint,
  McpClientServiceOptions,
} from './client.js';
export {
  McpServerSecretService,
  MCP_AUTH_TYPES,
  MCP_TRANSPORTS,
} from './server-secret.js';
export type {
  McpAuthType,
  McpTransport,
  McpServerCreateInput,
  McpServerUpdateInput,
  McpConnectionTestResult,
} from './server-secret.js';
export { MCPToolDiscoveryService } from './discovery.js';
export type { MCPToolDiscoveryDeps, McpDiscoveryLogger } from './discovery.js';
export type { McpDiscoveryResult, McpHydrationResult } from './types.js';
export { McpOAuthService } from './oauth.js';
export type { OAuthStatus } from './oauth.js';
