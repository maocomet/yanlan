import { describe, expect, it } from 'vitest';
import {
  hasConfigurationStatePatch,
  readAgentConfigurationState,
  setAgentConfigurationState,
} from '../src/agent/configuration-state.js';

describe('Gate 7.5 R1 · agent configuration state contract', () => {
  it('只接受精确 ready；缺失、未知、非法类型全部 fail-closed 为 pending', () => {
    expect(readAgentConfigurationState({ configuration_state: 'ready' })).toBe('ready');
    expect(readAgentConfigurationState({ configuration_state: 'pending' })).toBe('pending');
    for (const value of [undefined, null, {}, [], { configuration_state: 'READY' }, { configuration_state: true }]) {
      expect(readAgentConfigurationState(value)).toBe('pending');
    }
  });

  it('受控写入保留普通 user_managed 字段，且能识别旁路 patch', () => {
    expect(setAgentConfigurationState({ nickname: '岚', configuration_state: 'invalid' }, 'ready')).toEqual({
      nickname: '岚', configuration_state: 'ready',
    });
    expect(hasConfigurationStatePatch({ configuration_state: 'ready' })).toBe(true);
    expect(hasConfigurationStatePatch({ nickname: '岚' })).toBe(false);
  });
});
