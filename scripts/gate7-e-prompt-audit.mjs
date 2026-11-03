import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GATE7_E_SYSTEM_PROMPT, classifyGate7EPrompt } from './gate7-e-prompt.mjs';

const BASE = 'http://127.0.0.1:4400';

function environmentFile(path) {
  const result = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    if (!line || /^\s*#/u.test(line)) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[line.slice(0, separator).trim()] = value;
  }
  return result;
}

function digest(value) { return createHash('sha256').update(value).digest(); }
function equalPrompt(left, right) { return timingSafeEqual(digest(left), digest(right)); }

const token = environmentFile('/etc/yanlan/gate7-staging.secret.env').AUTH_TOKEN;
if (!token) throw new Error('auth_unavailable');
async function api(path) {
  const response = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`api_${response.status}`);
  return response.json();
}

const listed = (await api('/api/v1/agents?limit=100')).agents;
const details = [];
for (const agent of listed) details.push(await api(`/api/v1/agents/${agent.id}`));
const authorities = details.filter(({ runtime_config: runtime }) =>
  runtime?.runtime_type === 'external'
  && runtime.params?.adapter === 'claude-code'
  && runtime.model === 'sonnet'
  && typeof runtime.external_runtime_config_id === 'string',
);
const validations = details.filter(({ agent }) => typeof agent?.slug === 'string' && agent.slug.startsWith('r37e-'));
const authorityPrompt = authorities.length === 1 ? authorities[0].profile?.system_prompt ?? '' : '';

process.stdout.write(`${JSON.stringify({
  authorityCandidates: authorities.length,
  validationAgents: validations.length,
  authorityDeniesTools: authorities.length === 1 ? classifyGate7EPrompt(authorityPrompt).deniesTools : null,
  authorityEqualsContract: authorities.length === 1 ? equalPrompt(authorityPrompt, GATE7_E_SYSTEM_PROMPT) : null,
  validationDeniesTools: validations.filter(({ profile }) => classifyGate7EPrompt(profile?.system_prompt ?? '').deniesTools).length,
  validationEqualsAuthority: authorities.length === 1
    ? validations.filter(({ profile }) => equalPrompt(profile?.system_prompt ?? '', authorityPrompt)).length
    : null,
  validationEqualsContract: validations.filter(({ profile }) => equalPrompt(profile?.system_prompt ?? '', GATE7_E_SYSTEM_PROMPT)).length,
  contractAccepted: classifyGate7EPrompt(GATE7_E_SYSTEM_PROMPT).ok,
})}\n`);
