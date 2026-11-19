export const STICKER_MARKER = '（）';
export const MAX_STICKER_NAME_CHARS = 40;
export const MAX_STICKERS_PER_MESSAGE = 24;

export const STICKER_PROMPT =
  '\n[可选表情包格式]\n在普通聊天正文中，你可以自然地使用（）表情名称（）发送一张表情包（如：（）开心（）、（）抱抱（）），系统会按原文顺序将其渲染为独立表情行。无需调用工具，不要放入代码块，也不必每条消息都用。\n';

export interface ParsedStickerToken {
  occurrenceIndex: number;
  start: number;
  end: number;
  rawToken: string;
  rawName: string;
  trimmedName: string;
}

export interface ResolvedStickerAsset {
  sticker_id: string;
  name: string;
  mime_type: string;
  content_url: string | null;
  available: boolean;
}

export type MessageStickerSegment =
  | {
      index: number;
      kind: 'text';
      text: string;
    }
  | {
      index: number;
      kind: 'sticker';
      sticker_id: string;
      name: string;
      raw_token: string;
      mime_type: string;
      content_url: string | null;
      available: boolean;
    };

function isEscapedAt(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function findUnescapedMarker(source: string, marker: string, from: number, maxEnd = source.length): number {
  let at = from;
  while ((at = source.indexOf(marker, at)) >= 0 && at < maxEnd) {
    if (!isEscapedAt(source, at)) return at;
    at += marker.length;
  }
  return -1;
}

/**
 * Shared user & assistant `（）名称（）` syntax tokenizer.
 * Strictly ignores fenced code blocks, inline code spans, HTML comments/tags/attributes,
 * <pre>/<code>/<script>/<style> blocks, LaTeX math spans, and backslash-escaped `\（）`.
 */
export function parseStickerTokens(raw: string): ParsedStickerToken[] {
  const source = String(raw ?? '');
  if (!source.includes(STICKER_MARKER)) return [];

  const tokens: ParsedStickerToken[] = [];
  const len = source.length;
  let i = 0;
  let lineStart = true;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < len) {
    if (lineStart) {
      const lineEnd = source.indexOf('\n', i);
      const line = lineEnd >= 0 ? source.slice(i, lineEnd) : source.slice(i);
      const stripped = line.replace(/^(?:[ \t]*>[ \t]?)* {0,3}/, '');
      const fenceMatch = /^(`{3,}|~{3,})/.exec(stripped);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const ch = marker[0]!;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = marker.length;
        } else if (ch === fenceChar && marker.length >= fenceLen && /^[ \t\r]*$/.test(stripped.slice(marker.length))) {
          fenceChar = '';
          fenceLen = 0;
        }
        i = lineEnd >= 0 ? lineEnd + 1 : len;
        lineStart = true;
        continue;
      }
      lineStart = false;
    }

    if (fenceChar) {
      const nextNl = source.indexOf('\n', i);
      if (nextNl < 0) break;
      i = nextNl + 1;
      lineStart = true;
      continue;
    }

    const ch = source[i]!;
    if (ch === '\n') {
      i += 1;
      lineStart = true;
      continue;
    }

    // HTML comment <!-- ... -->
    if (source.startsWith('<!--', i)) {
      const closeComment = source.indexOf('-->', i + 4);
      i = closeComment >= 0 ? closeComment + 3 : len;
      continue;
    }

    // HTML block tags <pre>, <code>, <script>, <style> or any HTML tag <tag attr="...">
    if (ch === '<') {
      const blockOpen = /^<(pre|code|script|style)\b[^>]*>/i.exec(source.slice(i));
      if (blockOpen) {
        const tagName = blockOpen[1]!.toLowerCase();
        const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'i');
        const rest = source.slice(i + blockOpen[0].length);
        const closeMatch = closeRe.exec(rest);
        if (closeMatch) {
          i += blockOpen[0].length + closeMatch.index + closeMatch[0].length;
        } else {
          break;
        }
        continue;
      }
      const genericTag = /^<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^>"']*|"[^"]*"|'[^']*')*>/i.exec(source.slice(i));
      if (genericTag) {
        i += genericTag[0].length;
        continue;
      }
    }

    // Inline code span `...`
    if (ch === '`' && !isEscapedAt(source, i)) {
      let tickCount = 1;
      while (source[i + tickCount] === '`') tickCount += 1;
      const tickMarker = '`'.repeat(tickCount);
      let searchFrom = i + tickCount;
      let foundClose = -1;
      while (searchFrom < len) {
        const idx = source.indexOf(tickMarker, searchFrom);
        if (idx < 0) break;
        const prevIsTick = source[idx - 1] === '`';
        const nextIsTick = source[idx + tickCount] === '`';
        if (!prevIsTick && !nextIsTick) {
          foundClose = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (foundClose >= 0) {
        i = foundClose + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }

    // LaTeX math spans: $$...$$, \[...\], \(...\), $...$
    if (!isEscapedAt(source, i)) {
      if (source.startsWith('$$', i)) {
        const closeMath = findUnescapedMarker(source, '$$', i + 2);
        if (closeMath >= 0) {
          i = closeMath + 2;
          continue;
        }
      } else if (source.startsWith('\\[', i)) {
        const closeMath = findUnescapedMarker(source, '\\]', i + 2);
        if (closeMath >= 0) {
          i = closeMath + 2;
          continue;
        }
      } else if (source.startsWith('\\(', i)) {
        const closeMath = findUnescapedMarker(source, '\\)', i + 2);
        if (closeMath >= 0) {
          i = closeMath + 2;
          continue;
        }
      } else if (ch === '$') {
        const lineEnd = source.indexOf('\n', i + 1);
        const bound = lineEnd >= 0 ? lineEnd : len;
        const closeMath = findUnescapedMarker(source, '$', i + 1, bound);
        if (closeMath > i + 1) {
          i = closeMath + 1;
          continue;
        }
      }
    }

    // Sticker token `（）名称（）`
    if (source.startsWith(STICKER_MARKER, i)) {
      const contentStart = i + STICKER_MARKER.length;
      const lineEnd = source.indexOf('\n', contentStart);
      const searchBound = lineEnd >= 0 ? lineEnd : len;
      const closeAt = source.indexOf(STICKER_MARKER, contentStart);

      if (isEscapedAt(source, i)) {
        if (closeAt >= 0 && closeAt < searchBound && closeAt - contentStart <= MAX_STICKER_NAME_CHARS) {
          i = closeAt + STICKER_MARKER.length;
        } else {
          i += STICKER_MARKER.length;
        }
        continue;
      }

      if (closeAt >= 0 && closeAt < searchBound) {
        const rawName = source.slice(contentStart, closeAt);
        const trimmedName = rawName.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
        const codePoints = Array.from(trimmedName);
        if (
          codePoints.length >= 1 &&
          codePoints.length <= MAX_STICKER_NAME_CHARS &&
          !rawName.includes('\r') &&
          !rawName.includes('`') &&
          !rawName.includes('(') &&
          !rawName.includes(')') &&
          !rawName.includes('（') &&
          !rawName.includes('）')
        ) {
          if (tokens.length < MAX_STICKERS_PER_MESSAGE) {
            tokens.push({
              occurrenceIndex: tokens.length,
              start: i,
              end: closeAt + STICKER_MARKER.length,
              rawToken: source.slice(i, closeAt + STICKER_MARKER.length),
              rawName,
              trimmedName,
            });
          }
          i = closeAt + STICKER_MARKER.length;
          continue;
        }
        if (trimmedName.length === 0) {
          // Empty `（）（）`: consume both markers so the second `（）` does not pair with a later `（）`.
          i = closeAt + STICKER_MARKER.length;
          continue;
        }
        // Overlong or invalid interior: advance to `closeAt` so a valid token starting at `closeAt` can still match.
        i = closeAt > i ? closeAt : i + STICKER_MARKER.length;
        continue;
      }
      i += STICKER_MARKER.length;
      continue;
    }

    i += 1;
  }

  return tokens;
}

/**
 * Given raw message text and a map from token `occurrenceIndex` to a resolved sticker asset (or null if unmatched),
 * produces the ordered `text` / `sticker` segments.
 * - Unmatched tokens remain as literal text in their exact original position and merge with adjacent text.
 * - Matched stickers become independent `sticker` segments in exact original order.
 * - Empty / whitespace-only text segments are omitted so no empty bubbles are rendered.
 * - Returns `[]` when no sticker token matched (caller renders normal single-block message).
 */
export function buildMessageStickerSegments(
  raw: string,
  resolutions:
    | ReadonlyMap<number, ResolvedStickerAsset | null>
    | ((token: ParsedStickerToken) => ResolvedStickerAsset | null),
): MessageStickerSegment[] {
  const source = String(raw ?? '');
  const tokens = parseStickerTokens(source);
  if (tokens.length === 0) return [];

  const resolveToken = (t: ParsedStickerToken): ResolvedStickerAsset | null =>
    typeof resolutions === 'function'
      ? resolutions(t)
      : (resolutions.get(t.occurrenceIndex) ?? null);

  const matchedTokens = tokens.filter((t) => resolveToken(t) != null);
  if (matchedTokens.length === 0) return [];

  const rawPieces: Array<
    | { kind: 'text'; text: string; afterSticker: boolean; beforeSticker: boolean }
    | { kind: 'sticker'; token: ParsedStickerToken; asset: ResolvedStickerAsset }
  > = [];

  let cursor = 0;
  for (let idx = 0; idx < matchedTokens.length; idx += 1) {
    const token = matchedTokens[idx]!;
    const asset = resolveToken(token)!;
    if (token.start > cursor) {
      rawPieces.push({
        kind: 'text',
        text: source.slice(cursor, token.start),
        afterSticker: idx > 0,
        beforeSticker: true,
      });
    }
    rawPieces.push({ kind: 'sticker', token, asset });
    cursor = token.end;
  }
  if (cursor < source.length) {
    rawPieces.push({
      kind: 'text',
      text: source.slice(cursor),
      afterSticker: true,
      beforeSticker: false,
    });
  }

  const out: MessageStickerSegment[] = [];
  for (const piece of rawPieces) {
    if (piece.kind === 'sticker') {
      out.push({
        index: out.length,
        kind: 'sticker',
        sticker_id: piece.asset.sticker_id,
        name: piece.asset.name || piece.token.trimmedName,
        raw_token: piece.token.rawToken,
        mime_type: piece.asset.mime_type,
        content_url: piece.asset.content_url,
        available: piece.asset.available,
      });
    } else {
      let text = piece.text;
      // Since a sticker segment already occupies its own standalone row, strip at most one
      // adjacent line break at the sticker boundary while preserving explicit blank lines.
      if (piece.afterSticker) {
        text = text.replace(/^\r?\n/, '');
      }
      if (piece.beforeSticker) {
        text = text.replace(/\r?\n$/, '');
      }
      if (!text.trim()) continue;
      out.push({
        index: out.length,
        kind: 'text',
        text,
      });
    }
  }

  return out;
}
