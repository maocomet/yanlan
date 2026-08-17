import type { SettingsRepository } from '../repository/index.js';

/** 限时编辑窗口默认值（第三关 §12.1 候选 300s，顺序书 5.1 按候选实施，待人工/Codex 确认）。 */
export const DEFAULT_MESSAGE_EDIT_WINDOW_SECONDS = 300;
export const EDIT_WINDOW_SETTING_KEY = 'message_edit_window_seconds';

/**
 * 读取限时编辑窗口（秒）：`settings.message_edit_window_seconds`（JSONB value）。
 * 决策（5.1 Review 已确认）：默认 300s；缺失 / 非正整数 → 回退 300s 并记 warning
 * （不阻断编辑链路；`log` 为可选请求 logger，传入 `req.log`）。
 */
export async function readEditWindowSeconds(
  repo: SettingsRepository,
  log?: { warn: (msg: string) => void },
): Promise<number> {
  const v = await repo.get(EDIT_WINDOW_SETTING_KEY);
  if (v === undefined) {
    log?.warn(`settings.${EDIT_WINDOW_SETTING_KEY} 未配置，回退默认 ${DEFAULT_MESSAGE_EDIT_WINDOW_SECONDS}s`);
    return DEFAULT_MESSAGE_EDIT_WINDOW_SECONDS;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    log?.warn(
      `settings.${EDIT_WINDOW_SETTING_KEY} 非法值（${JSON.stringify(v)}），回退默认 ${DEFAULT_MESSAGE_EDIT_WINDOW_SECONDS}s`,
    );
    return DEFAULT_MESSAGE_EDIT_WINDOW_SECONDS;
  }
  return n;
}
