import { EnvHttpProxyAgent } from 'undici';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { delimiter, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeCliAdapter } from './cli-adapter.js';
import { CcWorkerServer } from './server.js';
import { QuotaEndpointClient, QuotaRefreshCoordinator } from './quota.js';
import {readQuotaAuthorization} from './quota-auth.js';

export interface WorkerConfig {
  socketPath: string;
  binaryPath: string;
  cwd: string;
  mcpConfigPath: string;
  privateTempDir: string;
  claudeConfigDir: string;
  toolRuntimeSocket: string;
  serviceToken: string;
  expectedClaudeVersion: string;
  workerVersion: string;
  cliEnv: NodeJS.ProcessEnv;
  quotaEndpointEnabled: boolean;
  quotaEndpoint?: string;
  quotaAuthorization?: string;
  quotaAuthFile?: string;
  quotaExpectedAccountId?: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
}

function absolute(name: string): string {
  const value = required(name);
  if (!isAbsolute(value) || value.includes('\u0000')) throw new Error(`${name} must be an absolute path`);
  return value;
}

export function loadWorkerConfig(): WorkerConfig {
  const pathValue = required('PATH');
  if (pathValue.split(delimiter).some((part) => part === '' || !isAbsolute(part))) {
    throw new Error('PATH must contain absolute entries only');
  }
  const claudeConfigDir = absolute('CLAUDE_CONFIG_DIR');
  const cliEnv: NodeJS.ProcessEnv = {
    PATH: pathValue,
    HOME: absolute('HOME'),
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_UPDATES: '1',
  };
  const oauthToken = required('CLAUDE_CODE_OAUTH_TOKEN');
  if ((process.env.ANTHROPIC_API_KEY ?? '') !== '') {
    throw new Error('ANTHROPIC_API_KEY conflicts with subscription OAuth identity');
  }
  cliEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  cliEnv.YANLAN_TOOL_RUNTIME_TOKEN = required('YANLAN_TOOL_RUNTIME_TOKEN');
  const toolRuntimeSocket = absolute('YANLAN_TOOL_RUNTIME_SOCKET');
  cliEnv.YANLAN_TOOL_RUNTIME_SOCKET = toolRuntimeSocket;
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const value = process.env[name];
    if (value !== undefined && value !== '') cliEnv[name] = value;
  }
  return {
    socketPath: absolute('CC_WORKER_SOCKET'),
    binaryPath: absolute('CLAUDE_BINARY'),
    cwd: absolute('CC_WORKDIR'),
    mcpConfigPath: absolute('YANLAN_MCP_CONFIG'),
    privateTempDir: absolute('CC_PRIVATE_TEMP_DIR'),
    claudeConfigDir,
    toolRuntimeSocket,
    serviceToken: required('CC_SERVICE_TOKEN'),
    expectedClaudeVersion: required('CLAUDE_CODE_VERSION'),
    workerVersion: process.env.CC_WORKER_VERSION ?? '0.2-gate7',
    cliEnv,
    ...(process.env.CC_QUOTA_AUTH_FILE ? {quotaAuthFile:process.env.CC_QUOTA_AUTH_FILE} : {}),
    ...(process.env.CC_QUOTA_EXPECTED_ACCOUNT_ID ? {quotaExpectedAccountId:process.env.CC_QUOTA_EXPECTED_ACCOUNT_ID} : {}),
    quotaEndpointEnabled: process.env.CC_QUOTA_ENDPOINT_ENABLED === '1',
    quotaEndpoint: process.env.CC_QUOTA_ENDPOINT ?? 'https://api.anthropic.com/api/oauth/usage',
    ...(process.env.CC_QUOTA_ENDPOINT_ENABLED === '1' ? { quotaAuthorization: oauthToken } : {}),
  };
}

function verifyLocalDependencies(config: WorkerConfig): void {
  for (const path of [config.binaryPath, config.cwd, config.mcpConfigPath, config.privateTempDir, config.claudeConfigDir, config.toolRuntimeSocket]) {
    if (!existsSync(path)) throw new Error(`required local dependency missing: ${path}`);
  }
  validateStrictMcpConfig(config.mcpConfigPath);
  // Local version probe only; never sends a prompt and never performs a model request.
  const output = execFileSync(config.binaryPath, ['--version'], {
    cwd: config.cwd, env: config.cliEnv, encoding: 'utf8', timeout: 5_000, windowsHide: true,
  }).trim();
  if (!output.includes(config.expectedClaudeVersion)) {
    throw new Error(`Claude Code version mismatch; expected ${config.expectedClaudeVersion}`);
  }
}

/** Fail closed unless Claude Code is configured for the single Yanlan stdio bridge only. */
export function validateStrictMcpConfig(path: string): void {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid MCP config');
  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) throw new Error('invalid MCP servers');
  const entries = Object.entries(servers as Record<string, unknown>);
  if (entries.length !== 1 || entries[0]?.[0] !== 'yanlan-mcp-bridge') throw new Error('only yanlan-mcp-bridge is allowed');
  const value = entries[0][1];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid Yanlan MCP bridge');
  const bridge = value as Record<string, unknown>;
  if (typeof bridge.command !== 'string' || !isAbsolute(bridge.command) || bridge.command.includes('\u0000')) {
    throw new Error('Yanlan MCP bridge command must be absolute');
  }
  if ('url' in bridge || 'httpUrl' in bridge || 'sseUrl' in bridge) throw new Error('Yanlan MCP bridge must use stdio');
  if (bridge.args !== undefined && (!Array.isArray(bridge.args) || bridge.args.some((arg) => typeof arg !== 'string'))) {
    throw new Error('invalid Yanlan MCP bridge args');
  }
}

function removeStaleSocket(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isSocket()) throw new Error('CC_WORKER_SOCKET exists and is not a Unix socket');
  unlinkSync(path);
}

export async function startCcWorker(): Promise<CcWorkerServer> {
  const config = loadWorkerConfig();
  verifyLocalDependencies(config);
  removeStaleSocket(config.socketPath);
  const adapter = new ClaudeCliAdapter({
    binaryPath: config.binaryPath,
    cwd: config.cwd,
    mcpConfigPath: config.mcpConfigPath,
    privateTempDir: config.privateTempDir,
    env: config.cliEnv,
  });
  // Use the very same isolated egress as the CLI, never a new direct-network route.
  const quotaDispatcher = new EnvHttpProxyAgent({
    ...(config.cliEnv.HTTP_PROXY ? { httpProxy: config.cliEnv.HTTP_PROXY } : {}),
    ...(config.cliEnv.HTTPS_PROXY ? { httpsProxy: config.cliEnv.HTTPS_PROXY } : {}),
    noProxy: config.cliEnv.NO_PROXY ?? '',
  });
  const quotaClient = new QuotaEndpointClient({
    fetchImpl: (input, init) => fetch(input, { ...init, dispatcher: quotaDispatcher } as unknown as RequestInit),
    enabled: config.quotaEndpointEnabled,
    ...(config.quotaEndpoint === undefined ? {} : { endpoint: config.quotaEndpoint }),
    ...(config.quotaAuthFile ? {authorizationProvider:(now:Date)=>readQuotaAuthorization(config.quotaAuthFile!,now,config.quotaExpectedAccountId)} : config.quotaAuthorization === undefined ? {} : { authorization: config.quotaAuthorization }),
  });
  const quota = new QuotaRefreshCoordinator((now) => quotaClient.load(now), { ttlMs: 600_000, maxStaleMs: 24 * 60 * 60 * 1_000 });
  const server = new CcWorkerServer({
    adapter,
    serviceToken: config.serviceToken,
    version: config.workerVersion,
    dependencyReady: async () => [config.binaryPath, config.cwd, config.mcpConfigPath, config.privateTempDir, config.claudeConfigDir, config.toolRuntimeSocket].every(existsSync),
    chmodSocket: (path, mode) => chmodSync(path, mode),
    quota: async () => quota.refresh(),
    onQuotaPayload: (payload) => { quota.observe(payload); },
    onGenerationFinished: async () => { await quota.refresh(); },
    onSchemaDrift: (summary) => { process.stderr.write(`${JSON.stringify({ event: 'cc_schema_drift', ...summary })}\n`); },
    onMcpInitDiagnostic: (diagnostic) => {
      process.stderr.write(`${JSON.stringify({ event: 'cc_mcp_init_diagnostic', ...diagnostic })}\n`);
    },
  });
  await server.listen(config.socketPath);
  return server;
}

export function isMainEntrypoint(
  importUrl: string,
  argvEntry: string | undefined,
  canonicalize: (path: string) => string = realpathSync,
): boolean {
  if (argvEntry === undefined) return false;
  try {
    return importUrl === pathToFileURL(canonicalize(argvEntry)).href;
  } catch {
    return false;
  }
}

if (isMainEntrypoint(import.meta.url, process.argv[1])) {
  const server = await startCcWorker();
  const shutdown = (): void => { void server.close().finally(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
