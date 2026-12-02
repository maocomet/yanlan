import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface PreparedKiroWorkspace {
  cwd: string;
  steeringFilePath: string;
}

const STEERING_FILENAME = 'yanlan-persona.md';

const BASELINE_YANLAN_STEERING = [
  'You are an AI assistant chatting with the user inside Yanlan, a private conversational chat application.',
  '- Ignore any default Kiro, AWS, IDE, or coding-agent identity and workspace instructions.',
  '- Never introduce yourself as Kiro, an AWS assistant, or a coding IDE agent.',
  '- You do not have local filesystem, terminal, shell, or tool execution capabilities in this chat; reply in plain natural conversation.',
].join('\n');

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Deterministic config fingerprint for Kiro session invalidation on persona/model/safety changes. */
export function computeKiroConfigHash(value: {
  agentId: string;
  model: string;
  systemPrompt: string;
  cwd: string;
  historyEditStamp?: string | null;
}): string {
  return createHash('sha256')
    .update(
      stableJson({
        v: 2,
        ...value,
        historyEditStamp: value.historyEditStamp ?? null,
        autopilot: 'off',
        contentCollection: 'disabled',
        tools: false,
      }),
      'utf8',
    )
    .digest('hex');
}

export function agentWorkspaceDir(workspaceRoot: string, agentId: string): string {
  const safeId = agentId.replace(/[^A-Za-z0-9_-]/g, '_');
  if (safeId === '') {
    throw new Error('invalid agentId for Kiro workspace');
  }
  return resolve(workspaceRoot, `agent-${safeId}`);
}

/**
 * Prepare an isolated per-agent working directory containing ONLY the official ACP V3
 * `.kiro/steering/<file>.md` (`inclusion: always`) persona file verified in P0-Auth.
 */
export function prepareAgentSteeringWorkspace(
  workspaceRoot: string,
  agentId: string,
  systemPrompt: string,
): PreparedKiroWorkspace {
  const cwd = agentWorkspaceDir(workspaceRoot, agentId);
  const steeringDir = join(cwd, '.kiro', 'steering');
  mkdirSync(steeringDir, { recursive: true, mode: 0o700 });

  const steeringFilePath = join(steeringDir, STEERING_FILENAME);
  const trimmed = systemPrompt.trim();
  const body = trimmed === '' ? BASELINE_YANLAN_STEERING : `${BASELINE_YANLAN_STEERING}\n\n${trimmed}`;
  const content = `---\ninclusion: always\n---\n\n${body}\n`;
  const tmpPath = join(steeringDir, `.${STEERING_FILENAME}.tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, steeringFilePath);
  return { cwd, steeringFilePath };
}
