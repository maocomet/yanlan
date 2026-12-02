import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { KiroProcessManager } from '../kiro-acp/index.js';
import { KiroAcpError } from '../kiro-acp/index.js';
import type { AuditLogRepository } from '../repository/index.js';
import { requireSession } from './session-guard.js';

export interface KiroCliRouteDeps {
  processManager: KiroProcessManager;
  auditRepo: AuditLogRepository;
  companionEnabled?: boolean;
}

function toKiroModelDto(
  m: {
    id: string;
    displayName: string;
    creditMultiplier: string | null;
    available: boolean;
  },
  supportsTools: boolean,
) {
  return {
    id: m.id,
    display_name: m.displayName,
    credit_multiplier: m.creditMultiplier,
    available: m.available,
    input_modalities: ['text'],
    supports_streaming: true,
    supports_tools: supportsTools,
  };
}

function mapKiroRouteError(err: unknown): never {
  if (err instanceof KiroAcpError) {
    if (err.kind === 'disabled' || err.kind === 'auth') {
      throw new AppError('provider_unconfigured', { message: err.message, userMessage: err.userMessage });
    }
    if (err.kind === 'invalid_model') {
      throw new AppError('validation_error', { message: err.message, userMessage: err.userMessage });
    }
    if (err.kind === 'timeout') {
      throw new AppError('timeout', { message: err.message, userMessage: err.userMessage });
    }
    throw new AppError('provider_error', { message: err.message, userMessage: err.userMessage });
  }
  throw err;
}

/**
 * Managed Kiro CLI ACP V3 routes (strictly separate from HTTP API-key provider_connection probing).
 */
export function registerKiroCliRoutes(app: FastifyInstance, deps: KiroCliRouteDeps): void {
  app.get('/api/v1/kiro-cli/status', async (req) => {
    requireSession(req);
    const status = await deps.processManager.getStatus();
    return { ...status, companion_enabled: status.enabled && deps.companionEnabled === true };
  });

  app.get('/api/v1/kiro-cli/models', async (req) => {
    requireSession(req);
    if (!deps.processManager.isEnabled()) {
      throw new AppError('provider_unconfigured', {
        message: 'kiro-cli provider is disabled',
        userMessage: 'Kiro CLI 提供商当前未启用',
      });
    }
    try {
      const models = await deps.processManager.getModels();
      const supportsTools = deps.processManager.isToolsEnabled();
      return {
        models: models.map((m) => toKiroModelDto(m, supportsTools)),
        fetched_at: new Date().toISOString(),
        stale: false,
      };
    } catch (err) {
      mapKiroRouteError(err);
    }
  });

  app.post('/api/v1/kiro-cli/models:refresh', async (req) => {
    requireSession(req);
    if (!deps.processManager.isEnabled()) {
      throw new AppError('provider_unconfigured', {
        message: 'kiro-cli provider is disabled',
        userMessage: 'Kiro CLI 提供商当前未启用',
      });
    }
    try {
      const models = await deps.processManager.getModels({ forceRefresh: true });
      const supportsTools = deps.processManager.isToolsEnabled();
      await deps.auditRepo.create({
        actor: 'user',
        action: 'kiro_cli.models_refresh',
        targetType: 'runtime_config',
        targetId: 'kiro-cli',
        after: { models_count: models.length },
        requestId: req.id,
        ip: req.ip,
      });
      return {
        models: models.map((m) => toKiroModelDto(m, supportsTools)),
        refreshed_at: new Date().toISOString(),
        stale: false,
      };
    } catch (err) {
      mapKiroRouteError(err);
    }
  });
}
