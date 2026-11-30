/**
 * 6.4 / 6.5 / 2026-07-28 MCP 领域层统一出口。
 */
export {
  MCP_PROTOCOL_VERSION,
  MCP_STATELESS_PROTOCOL_VERSION,
  YANLAN_MCP_CLIENT_INFO,
  MCP_INITIALIZE_TIMEOUT_MS,
  MCP_TOOL_TIMEOUT_MS,
  McpError,
  mcpInitialize,
  mcpDiscover,
  mcpProbe,
  mcpRequest,
  buildStatelessMeta,
  McpClientService,
} from './client.js';
export type {
  McpProtocolMode,
  McpInitializeResult,
  McpDiscoverResult,
  McpProbeResult,
  McpInitializeParams,
  McpToolDefinition,
  McpListToolsResult,
  McpCallResult,
  McpCallToolOptions,
  McpRequestParams,
  McpRequestResult,
  McpServerEndpoint,
  McpClientServiceOptions,
} from './client.js';
export {
  McpServerSecretService,
  MCP_AUTH_TYPES,
  MCP_TRANSPORTS,
  isHttpUrl,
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
export type { OAuthStatus, OAuthDiscoverySummary, OAuthRevokeResult } from './oauth.js';
export {
  InMemoryMcpOAuthStateStore,
  PostgresMcpOAuthStateStore,
} from './oauth-state.js';
export type {
  PendingAuthorization,
  OAuthStateStatus,
  ConsumedStateInspection,
  ConsumeStateResult,
  McpOAuthStateStore,
} from './oauth-state.js';
export {
  McpOAuthClientConfigService,
  detectOAuthProviderProfile,
  isGmailMcpUrl,
  normalizeOAuthScopes,
  GOOGLE_WORKSPACE_MCP_HOSTS,
  GOOGLE_GMAIL_DEFAULT_SCOPES,
  GOOGLE_GMAIL_OPTIONAL_SCOPES,
} from './oauth-config.js';
export type {
  OAuthClientMode,
  OAuthProviderProfile,
  McpOAuthClientRecord,
  McpOAuthClientDto,
  McpOAuthClientSaveInput,
} from './oauth-config.js';
export {
  parseMcpElicitation,
  McpElicitationApprovalService,
  DEFAULT_MCP_ELICITATION_TTL_MS,
} from './elicitation.js';
export type {
  McpElicitationOption,
  ParsedMcpElicitation,
  McpElicitationApprovalDto,
  McpElicitationDecisionInput,
  McpElicitationAudit,
  McpElicitationApprovalServiceOptions,
} from './elicitation.js';
