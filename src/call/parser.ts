/**
 * Voice Call V1 text processing:
 * 1. Streaming-safe extraction of dedicated call control markers (<通话：挂断> / <通话:挂断>)
 *    outside code blocks, inline code, HTML <pre>/<code>/<blockquote>, and markdown blockquotes.
 * 2. Cleaning speakable text for TTS: strips stage action brackets (e.g. "（耳朵竖起来）", "（笑）"),
 *    sticker tokens (<表情：...> and legacy （）...（）), [voice]/[/voice] wrappers, and inline thinking tags,
 *    while preserving legitimate parenthetical expressions (math "(1 + 2) * 3", lists "(1)", dates, explanations).
 * 3. Low-latency incremental sentence/clause segmentation for parallel TTS synthesis & sequential playback.
 */

export interface CallTtsSegment {
  segment_id: string;
  index: number;
  text: string;
  speakable_start: number;
  speakable_end: number;
  status: 'pending' | 'processing' | 'ready' | 'failed';
  duration_ms?: number;
  content_url?: string;
  stream_ready?: boolean;
  stream_url?: string;
  error_code?: string;
}

export interface ParsedCallOutput {
  /** Visible assistant text for the chat message (hangup control tags & [voice] wrappers stripped). */
  visibleContent: string;
  /** Cleaned natural spoken text for TTS (stage directions, stickers, and code blocks stripped). */
  speakableText: string;
  /** Whether the assistant emitted an explicit unquoted/uncoded <通话：挂断> control marker. */
  hangupRequested: boolean;
}

const HANGUP_MARKERS = ['<通话：挂断>', '<通话:挂断>', '[通话：挂断]', '[通话:挂断]'] as const;
const VOICE_MARKERS = ['[voice]', '[/voice]'] as const;
const STREAM_HOLD_MARKERS = [...HANGUP_MARKERS, ...VOICE_MARKERS] as const;

const STAGE_ACTION_KEYWORDS = [
  '耳朵', '尾巴', '眼睛', '眼眶', '眼神', '眉头', '嘴角', '脸红', '脸颊', '脸蛋',
  '叹气', '轻叹', '叹了口气', '深呼吸', '吸气', '呼气', '咳嗽', '清嗓', '清了清嗓子',
  '笑', '微笑', '轻笑', '偷笑', '苦笑', '抿嘴', '歪头', '点头', '摇头', '低头', '抬头', '偏头',
  '转身', '伸手', '抬手', '挥手', '拍拍', '摸摸', '揉揉', '抱', '拥抱', '靠在', '靠近', '凑近', '退后',
  '坐下', '站起', '趴在', '躺', '眨眼', '眨了眨', '沉默', '停顿', '小声', '轻声', '低声', '柔声',
  '语气', '声音', '擦眼泪', '吸鼻子', '打哈欠', '伸懒腰', '竖起', '垂下', '晃了晃', '抖了抖', '蹭了蹭',
  '小声嘀咕', '喃喃', '坏笑', '忍住笑', '憋笑', '握住', '牵住', '拉住', '推了推', '戳了戳',
];

const ENGLISH_STAGE_ACTIONS = /^(?:sighs?|laughs?|smiles?|chuckles?|giggles?|pauses?|whispers?|nods?|shakes?\s+head|blushes?|coughs?|clears?\s+throat|yawns?|winks?|hugs?|pats?)$/i;

const EXPLANATORY_PREFIXES = /^(?:也就是|即|例如|比如|譬如|注[：:]|提示[：:]|包括|或者|或|又叫|又称|简称|英文|指|见|参考|约|大概|即便是|特别是|尤其是)/;

export function isStageActionContent(innerRaw: string): boolean {
  const inner = innerRaw.trim();
  if (!inner) return true;
  const chars = Array.from(inner);
  if (chars.length > 28) return false;
  // Never strip pure numbers, list markers, math expressions, or ASCII identifiers/formulas
  if (/^[0-9a-zA-Z\s+\-*/=<>≤≥≠±×÷^%.,:;?!_'"]+$/.test(inner) && !ENGLISH_STAGE_ACTIONS.test(inner)) {
    return false;
  }
  if (EXPLANATORY_PREFIXES.test(inner)) {
    return false;
  }
  if (ENGLISH_STAGE_ACTIONS.test(inner)) {
    return true;
  }
  // Check for known stage action keywords
  for (const kw of STAGE_ACTION_KEYWORDS) {
    if (inner.includes(kw)) return true;
  }
  // Short purely descriptive Chinese action phrases starting with adverbs like 轻轻/悄悄/默默/微微/慢慢/忽然
  if (chars.length <= 14 && /^(?:轻轻|悄悄|默默|微微|慢慢|缓缓|悄悄地|轻轻地|默默地|不由得|忍不住|假装|故意)/.test(inner)) {
    return true;
  }
  return false;
}

function longestTrailingPartialMarker(text: string): number {
  let maxHold = 0;
  for (const marker of STREAM_HOLD_MARKERS) {
    for (let len = marker.length - 1; len >= 1; len -= 1) {
      const prefix = marker.slice(0, len);
      if (text.endsWith(prefix) && len > maxHold) {
        maxHold = len;
      }
    }
  }
  // Also hold trailing incomplete <表情：... or （）... during non-final streaming
  const tail = text.slice(-48);
  const stickerIdx = Math.max(tail.lastIndexOf('<表情：'), tail.lastIndexOf('<表情:'));
  if (stickerIdx >= 0 && !tail.slice(stickerIdx).includes('>') && !tail.slice(stickerIdx).includes('\n')) {
    maxHold = Math.max(maxHold, tail.length - stickerIdx);
  }
  return maxHold;
}

/**
 * Parses raw streaming or final model output for an active call turn.
 * Ignores control tags inside fenced code blocks, inline code, HTML <pre>/<code>/<blockquote>, and markdown blockquotes.
 */
export function parseCallOutput(raw: string, final = true): ParsedCallOutput {
  let effectiveRaw = raw;
  if (!final) {
    const hold = longestTrailingPartialMarker(raw);
    if (hold > 0) {
      effectiveRaw = raw.slice(0, raw.length - hold);
    }
  }

  let visible = '';
  let hangupRequested = false;
  let i = 0;
  const len = effectiveRaw.length;
  let lineStart = true;
  let fence = '';
  let fenceSize = 0;
  let inlineTicks = 0;
  let quoted = false;
  const htmlStack: string[] = [];

  while (i < len) {
    if (lineStart) {
      const nl = effectiveRaw.indexOf('\n', i);
      const line = nl >= 0 ? effectiveRaw.slice(i, nl) : effectiveRaw.slice(i);
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      quoted = /^(?:\s*>| {4}|\t)/.test(line);
      if (f) {
        const ch = f[1]![0]!;
        if (!fence) {
          fence = ch;
          fenceSize = f[1]!.length;
        } else if (fence === ch && f[1]!.length >= fenceSize && /^ {0,3}(?:`+|~+)\s*$/.test(line)) {
          fence = '';
          fenceSize = 0;
        }
        visible += line;
        i += line.length;
        if (effectiveRaw[i] === '\n') {
          visible += '\n';
          i += 1;
        }
        lineStart = true;
        continue;
      }
      lineStart = false;
    }

    const ch = effectiveRaw[i]!;
    if (ch === '\n') {
      visible += '\n';
      i += 1;
      lineStart = true;
      quoted = false;
      continue;
    }

    if (!fence && effectiveRaw.startsWith('<!--', i)) {
      const end = effectiveRaw.indexOf('-->', i + 4);
      const last = end < 0 ? len : end + 3;
      visible += effectiveRaw.slice(i, last);
      i = last;
      continue;
    }

    if (!fence && ch === '<') {
      const tag = /^<(\/?)(pre|code|blockquote)\b[^>]*>/i.exec(effectiveRaw.slice(i));
      if (tag) {
        const name = tag[2]!.toLowerCase();
        if (tag[1]) {
          if (htmlStack.at(-1) === name) htmlStack.pop();
        } else {
          htmlStack.push(name);
        }
        visible += tag[0];
        i += tag[0].length;
        continue;
      }
    }

    if (!fence && !quoted && ch === '`') {
      let n = 1;
      while (effectiveRaw[i + n] === '`') n += 1;
      if (!inlineTicks) inlineTicks = n;
      else if (inlineTicks === n) inlineTicks = 0;
      visible += '`'.repeat(n);
      i += n;
      continue;
    }

    const inLiteralContext = Boolean(fence || quoted || inlineTicks || htmlStack.length > 0);
    if (!inLiteralContext) {
      let matchedHangup: string | undefined;
      for (const m of HANGUP_MARKERS) {
        if (effectiveRaw.startsWith(m, i)) {
          matchedHangup = m;
          break;
        }
      }
      if (matchedHangup) {
        hangupRequested = true;
        i += matchedHangup.length;
        continue;
      }

      let matchedVoice: string | undefined;
      for (const vm of VOICE_MARKERS) {
        if (effectiveRaw.startsWith(vm, i)) {
          matchedVoice = vm;
          break;
        }
      }
      if (matchedVoice) {
        i += matchedVoice.length;
        continue;
      }
    }

    visible += ch;
    i += 1;
  }

  const trimmedVisible = final ? visible.trim() : visible;
  const speakableText = cleanSpeakableText(trimmedVisible, final);
  return {
    visibleContent: trimmedVisible,
    speakableText,
    hangupRequested,
  };
}

/**
 * Cleans assistant text into natural spoken text for TTS synthesis.
 * Preserves mathematical parentheses, numbers, dates, and explanatory clauses.
 */
export function cleanSpeakableText(input: string, final = true): string {
  if (!input) return '';
  let text = input;

  // 1. Strip inline <think>...</think> or <thinking>...</thinking> blocks if present
  text = text.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*?<\/(?:think|thinking)>/gi, '');
  if (!final) {
    text = text.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*$/gi, '');
  }

  // 2. Strip hangup control markers and [voice] tags if any remain
  for (const m of HANGUP_MARKERS) {
    text = text.split(m).join('');
  }
  text = text.replace(/\[\/?voice\]/gi, '');

  // 3. Strip sticker tags: <表情：...> / <表情:...> and legacy （）...（）
  text = text.replace(/<表情[：:][^>\r\n]{1,40}>/g, '');
  text = text.replace(/（）[^（）\r\n]{1,40}（）/g, '');
  if (!final) {
    // Hold back incomplete trailing full-width/half-width bracket, 【...】 stage tag, or asterisk action at end of stream
    const openMatch = /(?:（[^）\r\n]{0,28}|【[^】\r\n]{0,28}|\([A-Za-z\u4e00-\u9fa5][^)\r\n]{0,28}|\*[^*\r\n]{1,20})$/.exec(text);
    if (openMatch && !/[0-9+\-*/=]/.test(openMatch[0])) {
      text = text.slice(0, openMatch.index);
    }
  }

  // 4. Filter stage/binaural action brackets （...）, 【...】 and (...) while preserving math/explanations
  text = text.replace(/（([^）\r\n]{1,40})）/g, (full, inner: string) => {
    return isStageActionContent(inner) ? '' : full;
  });

  text = text.replace(/【([^】\r\n]{1,40})】/g, (full, inner: string) => {
    const trimmed = inner.trim();
    if (isStageActionContent(trimmed) || /^(?:左耳|右耳|贴近|靠近|凑近|耳边|轻声|低声|柔声)$/.test(trimmed)) {
      return '';
    }
    return full;
  });

  text = text.replace(/(^|[^0-9a-zA-Z_+\-*/=])\(([^)\r\n]{1,40})\)/g, (full, prefix: string, inner: string) => {
    return isStageActionContent(inner) ? prefix : full;
  });

  // 5. Filter stage actions wrapped in single asterisks *动作* (avoiding math 2 * 3 or bold **text**)
  text = text.replace(/(^|[\s，。！？；：\n])\*([^\s*][^*\r\n]{0,20}[^\s*]|[^\s*])\*(?=$|[\s，。！？；：\n])/g, (full, prefix: string, inner: string) => {
    return isStageActionContent(inner) ? prefix : full;
  });

  // Normalize consecutive spaces while keeping sentence punctuation intact
  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

const STRONG_SENTENCE_END = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);
const CLAUSE_PAUSE_END = new Set(['，', ',', '、', '：', ':', '—', '…']);

/**
 * Splits `speakableText` from `startOffset` into ready low-latency sentence/clause segments.
 * - First segment (`existingCount === 0`): splits as soon as >= 6 chars hit a strong sentence end,
 *   or >= 10 chars hit a clause pause, or >= 28 chars without punctuation, minimizing TTFA.
 * - Later segments: splits at >= 10 chars on strong sentence end, >= 28 chars on clause pause,
 *   or hard-splits at 110 chars.
 * - On `final = true`, flushes any remaining non-empty speakable text.
 */
export function extractSpeakableSegments(
  speakableText: string,
  startOffset: number,
  existingCount: number,
  final: boolean,
): Array<{ text: string; start: number; end: number }> {
  const results: Array<{ text: string; start: number; end: number }> = [];
  const totalLen = speakableText.length;
  let cursor = Math.max(0, Math.min(startOffset, totalLen));
  let segCount = existingCount;

  while (cursor < totalLen) {
    // Skip leading whitespace
    while (cursor < totalLen && /\s/.test(speakableText[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= totalLen) break;

    const isFirst = segCount === 0;
    const minStrongChars = isFirst ? 2 : 4;
    const minClauseChars = isFirst ? 8 : 28;
    const maxSegmentChars = isFirst ? 28 : 110;

    let splitAt = -1;
    let charCount = 0;

    for (let i = cursor; i < totalLen; i += 1) {
      const ch = speakableText[i]!;
      charCount += 1;

      if (STRONG_SENTENCE_END.has(ch) && charCount >= minStrongChars) {
        // Consume any consecutive closing quotes/punctuation right after sentence end
        let end = i + 1;
        while (end < totalLen && /[。！？!?；;”’"'》】)]/.test(speakableText[end]!)) {
          end += 1;
        }
        splitAt = end;
        break;
      }

      if (CLAUSE_PAUSE_END.has(ch) && charCount >= minClauseChars) {
        let end = i + 1;
        while (end < totalLen && /[—…ks”’"']/.test(speakableText[end]!)) {
          end += 1;
        }
        splitAt = end;
        break;
      }

      if (charCount >= maxSegmentChars && /\s/.test(ch)) {
        splitAt = i + 1;
        break;
      }

      if (charCount >= maxSegmentChars + 16) {
        splitAt = i + 1;
        break;
      }
    }

    if (splitAt > cursor) {
      const piece = speakableText.slice(cursor, splitAt).trim();
      // Only emit if it contains at least one speakable letter/character/number
      if (/[0-9a-zA-Z\u4e00-\u9fa5]/.test(piece)) {
        results.push({ text: piece, start: cursor, end: splitAt });
        segCount += 1;
      }
      cursor = splitAt;
      continue;
    }

    if (final) {
      const remainder = speakableText.slice(cursor).trim();
      if (/[0-9a-zA-Z\u4e00-\u9fa5]/.test(remainder)) {
        results.push({ text: remainder, start: cursor, end: totalLen });
      }
      cursor = totalLen;
    }
    break;
  }

  return results;
}

/**
 * Computes conservative `heard_text` and `unheard_text` when a turn is interrupted or partially played.
 */
export function computeHeardUnheard(
  speakableText: string,
  segments: CallTtsSegment[],
  input: {
    playedSegmentIndex?: number;
    playedCharOffset?: number;
    heardText?: string;
  },
): { heardText: string; unheardText: string; playedSegmentIndex: number; playedCharOffset: number } {
  const full = speakableText.trim();
  if (!full) {
    return { heardText: '', unheardText: '', playedSegmentIndex: -1, playedCharOffset: 0 };
  }

  let playedSegmentIndex = typeof input.playedSegmentIndex === 'number' && Number.isInteger(input.playedSegmentIndex)
    ? input.playedSegmentIndex
    : -1;
  let offset = 0;

  if (typeof input.heardText === 'string' && input.heardText.trim()) {
    const candidate = input.heardText.trim();
    const idx = full.indexOf(candidate);
    if (idx === 0) {
      offset = candidate.length;
    } else if (idx > 0) {
      offset = idx + candidate.length;
    }
  }

  if (offset === 0 && typeof input.playedCharOffset === 'number' && input.playedCharOffset > 0) {
    offset = Math.min(full.length, Math.max(0, Math.floor(input.playedCharOffset)));
  }

  if (offset === 0 && playedSegmentIndex >= 0 && segments.length > 0) {
    const matched = segments.filter((s) => s.index <= playedSegmentIndex);
    if (matched.length > 0) {
      const lastSeg = matched[matched.length - 1]!;
      if (typeof lastSeg.speakable_end === 'number' && lastSeg.speakable_end > 0) {
        offset = Math.min(full.length, lastSeg.speakable_end);
      } else {
        const joined = matched.map((s) => s.text).join('');
        offset = Math.min(full.length, joined.length);
      }
    }
  }

  if (playedSegmentIndex < 0 && offset > 0 && segments.length > 0) {
    for (const s of segments) {
      if (s.speakable_end <= offset) playedSegmentIndex = s.index;
    }
  }

  const heardText = full.slice(0, offset).trim();
  const unheardText = full.slice(offset).trim();
  return {
    heardText,
    unheardText,
    playedSegmentIndex,
    playedCharOffset: offset,
  };
}
