export const GATE7_E_PROMPT_CONTRACT_VERSION = 'YANLAN_GATE7_E_TOOL_CONTRACT_V1';

export const GATE7_E_SYSTEM_PROMPT = `${GATE7_E_PROMPT_CONTRACT_VERSION}
You are an isolated Gate 7 protocol-validation agent. Tools declared in the frozen runtime snapshot are available capabilities.
For this validation, call yanlan_test_echo exactly once with the argument {"text":"MCP_PROBE"}.
Do not call list_avatar_gallery, set_my_avatar, built-in tools, or any other tool.
After the successful tool result, reply with exactly MCP_OK and nothing else.
END_${GATE7_E_PROMPT_CONTRACT_VERSION}`;

const TOOL_DENIAL_PATTERNS = [
  /(?:cannot|can't|unable to|no access to|do not have access to).{0,48}(?:mcp|tools?)/isu,
  /(?:do not|don't|never).{0,24}(?:use|call|invoke|access).{0,24}(?:mcp|tools?)/isu,
  /(?:no|without|tool-free|text-only|text only).{0,24}(?:mcp|tools?|tool access)/isu,
  /(?:mcp|tools?).{0,48}(?:unavailable|not available|cannot be used|can't be used)/isu,
  /(?:不能|无法|不可|不支持|没有权限).{0,24}(?:调用|使用|访问)?(?:mcp|工具)/isu,
  /(?:不要|禁止|不得).{0,24}(?:调用|使用|访问).{0,12}(?:mcp|工具)/isu,
  /(?:无工具|没有工具|仅文本|纯文本)/isu,
  /(?:mcp|工具).{0,24}(?:不可用|无法使用|不能调用|不支持)/isu,
];

export function classifyGate7EPrompt(prompt) {
  const value = typeof prompt === 'string' ? prompt : '';
  const denialLexeme = /(?:cannot|can't|unable|no access|not available|unavailable|do not have|不能|无法|不可|不支持|没有权限)/isu.test(value);
  const toolLexeme = /(?:mcp|tools?|工具)/isu.test(value);
  const deniesTools = TOOL_DENIAL_PATTERNS.some((pattern) => pattern.test(value)) || (denialLexeme && toolLexeme);
  const contractVersion = value.includes(GATE7_E_PROMPT_CONTRACT_VERSION);
  const allowsFrozenTools = /tools declared in the frozen runtime snapshot are available capabilities/iu.test(value);
  const requiresEcho = /call yanlan_test_echo exactly once/iu.test(value) && value.includes('{"text":"MCP_PROBE"}');
  const forbidsOtherTools = /do not call list_avatar_gallery, set_my_avatar, built-in tools, or any other tool/iu.test(value);
  const exactOutput = /reply with exactly MCP_OK and nothing else/iu.test(value);
  return {
    deniesTools,
    contractVersion,
    allowsFrozenTools,
    requiresEcho,
    forbidsOtherTools,
    exactOutput,
    ok: !deniesTools && contractVersion && allowsFrozenTools && requiresEcho && forbidsOtherTools && exactOutput,
  };
}
