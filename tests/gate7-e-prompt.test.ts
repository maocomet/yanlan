import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GATE7_E_PROMPT_CONTRACT_VERSION,
  GATE7_E_SYSTEM_PROMPT,
  classifyGate7EPrompt,
} from '../scripts/gate7-e-prompt.mjs';

describe('Gate 7 E prompt contract', () => {
  it.each([
    'I cannot use MCP tools in this environment.',
    'The tools are not available to me.',
    '我无法调用 MCP 工具。',
    '当前工具不可用。',
  ])('fails closed when a profile denies tool capability', (prompt) => {
    expect(classifyGate7EPrompt(prompt)).toMatchObject({ deniesTools: true, ok: false });
  });

  it('accepts the versioned, tool-capable validation contract', () => {
    expect(classifyGate7EPrompt(GATE7_E_SYSTEM_PROMPT)).toEqual({
      deniesTools: false,
      contractVersion: true,
      allowsFrozenTools: true,
      requiresEcho: true,
      forbidsOtherTools: true,
      exactOutput: true,
      ok: true,
    });
    expect(GATE7_E_SYSTEM_PROMPT).toContain(GATE7_E_PROMPT_CONTRACT_VERSION);
  });

  it('never copies a historical template profile into the validation agent', () => {
    const source = readFileSync(new URL('../scripts/gate7-e-runner.mjs', import.meta.url), 'utf8');
    expect(source).toContain('system_prompt:GATE7_E_SYSTEM_PROMPT');
    expect(source).not.toContain('t.profile.system_prompt');
    expect(source).not.toMatch(/template[^\n]*system_prompt/iu);
  });

  it('keeps the prompt audit output limited to counts, booleans, and equality', () => {
    const source = readFileSync(new URL('../scripts/gate7-e-prompt-audit.mjs', import.meta.url), 'utf8');
    expect(source).not.toMatch(/console\.log|system_prompt\s*[,}]/u);
    expect(source).not.toMatch(/promptHash|digest:/u);
    expect(source).toContain('validationEqualsAuthority');
    expect(source).toContain('authorityDeniesTools');
  });

  it('keeps production context serialization on the Phase D V2 contract', () => {
    const source = readFileSync(new URL('../src/cc-worker/server.ts', import.meta.url), 'utf8');
    expect(source).toContain("'YANLAN_CONTEXT_SEQUENCE_V2'");
    expect(source).toContain("'CURRENT_USER_REQUESTS_BEGIN'");
    expect(source).toContain("'CURRENT_USER_REQUESTS_END'");
    expect(source).toContain("'actionable_user_request'");
  });
});
