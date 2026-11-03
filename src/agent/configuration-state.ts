/**
 * Gate 7.5 的持久配置状态契约。
 *
 * 状态暂存于 agent_profile.user_managed，读取时只接受这里列出的精确值；缺失、未知类型或
 * 未知字符串一律 fail-closed 为 pending。写入只能经 setAgentConfigurationState，普通
 * user_managed patch 不得直接控制业务状态。
 */
export const AGENT_CONFIGURATION_STATES = ['pending', 'ready'] as const;

export type AgentConfigurationState = (typeof AGENT_CONFIGURATION_STATES)[number];

export function readAgentConfigurationState(userManaged: unknown): AgentConfigurationState {
  if (typeof userManaged !== 'object' || userManaged === null || Array.isArray(userManaged)) return 'pending';
  return (userManaged as { configuration_state?: unknown }).configuration_state === 'ready' ? 'ready' : 'pending';
}

export function setAgentConfigurationState(
  userManaged: unknown,
  state: AgentConfigurationState,
): Record<string, unknown> {
  const base = typeof userManaged === 'object' && userManaged !== null && !Array.isArray(userManaged)
    ? userManaged as Record<string, unknown>
    : {};
  return { ...base, configuration_state: state };
}

export function hasConfigurationStatePatch(userManaged: unknown): boolean {
  return typeof userManaged === 'object' && userManaged !== null && !Array.isArray(userManaged)
    && Object.prototype.hasOwnProperty.call(userManaged, 'configuration_state');
}
