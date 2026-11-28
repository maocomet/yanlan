import { AppError } from '../errors/AppError.js';

export interface ActiveAppendItem {
  id: string;
  content: string;
  created_at?: unknown;
}

export interface AppendChange {
  append_id: string;
  action: 'edit' | 'delete';
  before: string;
  after?: string;
}

export type PartialEditOutcome =
  | {
      ok: true;
      nextBody: string;
      appendChanges: AppendChange[];
      changed: boolean;
    }
  | {
      ok: false;
      status: 'no_match' | 'ambiguous' | 'validation_error';
      message: string;
      anchor?: string;
      match_count?: number;
      candidates?: Array<{ snippet: string }>;
    };

export interface ApplyPartialEditsInput {
  body: string;
  appends: ActiveAppendItem[];
  edits: unknown[];
  allowEmptyBody?: boolean;
  maxBodyLength?: number;
}

const DEFAULT_MAX_BODY_LENGTH = 20000;

/** Join existing body and addition using a deterministic newline separator without trimming either string. */
export function appendToBody(existing: string, addition: string): string {
  if (typeof addition !== 'string' || addition.trim().length === 0) {
    throw new AppError('validation_error', { message: '补充正文不能为空' });
  }
  if (existing === '') return addition;
  if (existing.endsWith('\n')) return existing + addition;
  return existing + '\n' + addition;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) break;
    positions.push(idx);
    fromIndex = idx + 1;
  }
  return positions;
}

function contextSnippet(text: string, index: number, needleLength: number): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(text.length, index + needleLength + 30);
  return (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');
}

function previewAnchor(anchor: string): string {
  return anchor.length > 80 ? anchor.slice(0, 80) + '...' : anchor;
}

interface TextSpan {
  start: number;
  end: number;
  replacement: string;
  order: number;
}

type BodyEditKind =
  | { kind: 'replace'; oldText: string; newText: string }
  | { kind: 'insert_before'; anchor: string; text: string }
  | { kind: 'insert_after'; anchor: string; text: string };

function resolveTextEdits(
  baseText: string,
  ops: BodyEditKind[],
): { ok: true; nextText: string } | { ok: false; status: 'no_match' | 'ambiguous' | 'validation_error'; message: string; anchor?: string; match_count?: number; candidates?: Array<{ snippet: string }> } {
  const spans: TextSpan[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    const needle = op.kind === 'replace' ? op.oldText : op.anchor;
    if (needle.length === 0) {
      return { ok: false, status: 'validation_error', message: '编辑定位原文不能为空' };
    }
    const matches = findAllOccurrences(baseText, needle);
    if (matches.length === 0) {
      return {
        ok: false,
        status: 'no_match',
        message: '未找到完全匹配的原文，未做任何修改',
        anchor: previewAnchor(needle),
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        status: 'ambiguous',
        message: '找到多处完全相同文本，请提供包含前后上下文的更长唯一原文',
        anchor: previewAnchor(needle),
        match_count: matches.length,
        candidates: matches.slice(0, 5).map((idx) => ({ snippet: contextSnippet(baseText, idx, needle.length) })),
      };
    }
    const idx = matches[0]!;
    if (op.kind === 'replace') {
      spans.push({ start: idx, end: idx + needle.length, replacement: op.newText, order: i });
    } else if (op.kind === 'insert_before') {
      spans.push({ start: idx, end: idx, replacement: op.text, order: i });
    } else {
      spans.push({ start: idx + needle.length, end: idx + needle.length, replacement: op.text, order: i });
    }
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]!;
    const curr = spans[i]!;
    if (curr.start < prev.end || (curr.start === prev.start && curr.end === prev.end && curr.start === prev.start)) {
      // Allow insert_before + insert_after on adjacent non-overlapping boundary only if not identical zero-length point.
      if (curr.start < prev.end || (prev.start === prev.end && curr.start === curr.end)) {
        return {
          ok: false,
          status: 'validation_error',
          message: '多个编辑位置重叠或插入点冲突，请合并为单条编辑后重试',
        };
      }
    }
  }

  let cursor = 0;
  let out = '';
  for (const span of spans) {
    out += baseText.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  out += baseText.slice(cursor);
  return { ok: true, nextText: out };
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Apply exact literal partial edits atomically against a base card snapshot.
 * Never trims or normalizes untouched content, anchors, or replacements.
 */
export function applyPartialEdits(input: ApplyPartialEditsInput): PartialEditOutcome {
  if (!Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > 50) {
    return { ok: false, status: 'validation_error', message: 'edits 必须为 1 到 50 项的非空数组' };
  }

  const bodyOps: BodyEditKind[] = [];
  const appendToBodyValues: string[] = [];
  const appendOpsById = new Map<
    string,
    {
      delete?: boolean;
      content?: string;
      textOps: BodyEditKind[];
    }
  >();

  for (const rawItem of input.edits) {
    const item = asObject(rawItem);
    if (!item) {
      return { ok: false, status: 'validation_error', message: '每条 edit 必须为对象' };
    }
    const keys = Object.keys(item);
    const hasAppendId = typeof item.append_id === 'string';
    if (hasAppendId) {
      const appendId = item.append_id as string;
      const target = input.appends.find((a) => a.id === appendId);
      if (!target) {
        return { ok: false, status: 'no_match', message: '指定的有效追加记录不存在或已失效', anchor: appendId };
      }
      const bucket = appendOpsById.get(appendId) ?? { textOps: [] };
      if (item.delete === true) {
        if (keys.some((k) => !['append_id', 'delete'].includes(k)) || bucket.delete || bucket.content !== undefined || bucket.textOps.length > 0) {
          return { ok: false, status: 'validation_error', message: '删除追加记录不能与同条追加的其他编辑混用' };
        }
        bucket.delete = true;
      } else if (item.content !== undefined) {
        if (typeof item.content !== 'string' || keys.some((k) => !['append_id', 'content'].includes(k)) || bucket.delete || bucket.content !== undefined || bucket.textOps.length > 0) {
          return { ok: false, status: 'validation_error', message: '整条替换追加记录不能与同条追加的其他编辑混用' };
        }
        bucket.content = item.content;
      } else {
        if (bucket.delete || bucket.content !== undefined) {
          return { ok: false, status: 'validation_error', message: '同一条追加记录存在冲突的编辑操作' };
        }
        const op = parseTextOp(item, ['append_id']);
        if ('error' in op) return { ok: false, status: 'validation_error', message: op.error };
        bucket.textOps.push(op.op);
      }
      appendOpsById.set(appendId, bucket);
      continue;
    }

    if (item.append_to_body !== undefined) {
      if (typeof item.append_to_body !== 'string' || keys.some((k) => k !== 'append_to_body')) {
        return { ok: false, status: 'validation_error', message: 'append_to_body 仅能单独提供字符串文本' };
      }
      if (item.append_to_body.trim().length === 0) {
        return { ok: false, status: 'validation_error', message: 'append_to_body 不能为空白文本' };
      }
      appendToBodyValues.push(item.append_to_body);
      continue;
    }

    const parsed = parseTextOp(item, []);
    if ('error' in parsed) {
      return { ok: false, status: 'validation_error', message: parsed.error };
    }
    bodyOps.push(parsed.op);
  }

  let nextBody = input.body;
  if (bodyOps.length > 0) {
    const resolved = resolveTextEdits(input.body, bodyOps);
    if (!resolved.ok) return resolved;
    nextBody = resolved.nextText;
  }
  for (const extra of appendToBodyValues) {
    nextBody = appendToBody(nextBody, extra);
  }

  if (!input.allowEmptyBody && nextBody.trim().length === 0) {
    return {
      ok: false,
      status: 'validation_error',
      message: '局部编辑不能将正文改为空；如需清空固定资料请使用 memory_clear，删除普通记忆请使用 memory_delete',
    };
  }
  const maxLen = Math.max(input.maxBodyLength ?? DEFAULT_MAX_BODY_LENGTH, input.body.length);
  if (nextBody.length > maxLen) {
    return {
      ok: false,
      status: 'validation_error',
      message: `编辑后正文长度超出上限（${nextBody.length}/${maxLen}）`,
    };
  }

  const appendChanges: AppendChange[] = [];
  for (const [appendId, op] of appendOpsById.entries()) {
    const current = input.appends.find((a) => a.id === appendId)!;
    if (op.delete) {
      appendChanges.push({ append_id: appendId, action: 'delete', before: current.content });
      continue;
    }
    let nextAppend = current.content;
    if (op.content !== undefined) {
      nextAppend = op.content;
    } else if (op.textOps.length > 0) {
      const resolved = resolveTextEdits(current.content, op.textOps);
      if (!resolved.ok) return resolved;
      nextAppend = resolved.nextText;
    }
    if (nextAppend.trim().length === 0) {
      return { ok: false, status: 'validation_error', message: '修改后的追加内容不能为空；如需删除请使用 delete: true' };
    }
    if (nextAppend.length > DEFAULT_MAX_BODY_LENGTH) {
      return { ok: false, status: 'validation_error', message: '修改后的追加内容超出长度限制' };
    }
    if (nextAppend !== current.content) {
      appendChanges.push({ append_id: appendId, action: 'edit', before: current.content, after: nextAppend });
    }
  }

  const changed = nextBody !== input.body || appendChanges.length > 0;
  return { ok: true, nextBody, appendChanges, changed };
}

function parseTextOp(
  item: Record<string, unknown>,
  allowedExtraKeys: string[],
): { op: BodyEditKind } | { error: string } {
  const keys = Object.keys(item).filter((k) => !allowedExtraKeys.includes(k));
  const hasOld = Object.hasOwn(item, 'old_text');
  const hasNew = Object.hasOwn(item, 'new_text');
  const hasBefore = Object.hasOwn(item, 'insert_before');
  const hasAfter = Object.hasOwn(item, 'insert_after');
  const hasText = Object.hasOwn(item, 'text');

  if (hasOld || hasNew) {
    if (!hasOld || !hasNew || typeof item.old_text !== 'string' || typeof item.new_text !== 'string' || keys.some((k) => k !== 'old_text' && k !== 'new_text')) {
      return { error: '替换/删除 edit 必须同时提供字符串 old_text 和 new_text' };
    }
    return { op: { kind: 'replace', oldText: item.old_text, newText: item.new_text } };
  }
  if (hasBefore) {
    if (!hasText || typeof item.insert_before !== 'string' || typeof item.text !== 'string' || keys.some((k) => k !== 'insert_before' && k !== 'text')) {
      return { error: '前置插入 edit 必须同时提供字符串 insert_before 和 text' };
    }
    if (item.text.length === 0) return { error: '插入文本 text 不能为空' };
    return { op: { kind: 'insert_before', anchor: item.insert_before, text: item.text } };
  }
  if (hasAfter) {
    if (!hasText || typeof item.insert_after !== 'string' || typeof item.text !== 'string' || keys.some((k) => k !== 'insert_after' && k !== 'text')) {
      return { error: '后置插入 edit 必须同时提供字符串 insert_after 和 text' };
    }
    if (item.text.length === 0) return { error: '插入文本 text 不能为空' };
    return { op: { kind: 'insert_after', anchor: item.insert_after, text: item.text } };
  }
  return { error: '无效的 edit 项：请提供 old_text+new_text、insert_before+text、insert_after+text、append_to_body 或 append_id' };
}
