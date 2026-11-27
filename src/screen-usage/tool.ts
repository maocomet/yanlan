import { sql } from 'drizzle-orm';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { ToolHandler } from '../tools/types.js';
import type { ScreenUsageService } from './service.js';

export const SCREEN_USAGE_TOOL_NAME = 'get_screen_usage';

export const SCREEN_USAGE_TOOL_DECLARATION: RuntimeToolDeclaration = {
  name: SCREEN_USAGE_TOOL_NAME,
  description:
    '只读查询用户已授权同步的安卓手机屏幕使用时长、解锁次数（Keyguard解除口径）、最近屏幕活动时间及应用前台使用分布（北京时间自然日）。仅按需调用；无记录或数据过期时保持如实说明，不猜测睡眠或离线原因。',
  read_only_hint: true,
  parameters: {
    type: 'object',
    properties: {
      period: {
        type: 'string',
        enum: ['today', 'yesterday', 'last_7_days', 'last_30_days'],
        description: '查询时间范围，默认 today（北京时间自然日）',
      },
      include_apps: {
        type: 'boolean',
        description: '是否附带各应用前台时长列表，默认 true',
      },
      app: {
        type: 'string',
        description: '按应用名称或包名筛选特定应用；存在多个同名或近似包名时会逐一返回',
      },
    },
    additionalProperties: false,
  },
};

export function createScreenUsageToolHandler(service: ScreenUsageService): ToolHandler {
  return async (req, ctx) => {
    const args = (req.arguments && typeof req.arguments === 'object' && !Array.isArray(req.arguments)
      ? req.arguments
      : {}) as Record<string, unknown>;

    const ownerRow = (
      await service.db.execute<{ id: string }>(
        sql`SELECT id FROM user_account ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
    ).rows[0];
    if (!ownerRow) {
      return {
        status: 'failed',
        error: { code: 'tool_error', message: '未找到主账号，无法读取屏幕使用统计' },
      };
    }
    if (!ctx.agentId) {
      return {
        status: 'failed',
        error: { code: 'tool_error', message: '缺少助手身份，无法读取屏幕使用统计' },
      };
    }

    const result = await service.queryUsage(ownerRow.id, {
      period: args.period,
      include_apps: args.include_apps,
      app: args.app,
    });
    return { status: 'completed', result };
  };
}
