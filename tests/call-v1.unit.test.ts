import { describe, expect, it } from 'vitest';
import {
  cleanSpeakableText,
  computeHeardUnheard,
  extractSpeakableSegments,
  isStageActionContent,
  parseCallOutput,
  type CallTtsSegment,
} from '../src/call/parser.js';

describe('Voice Call V1 parser & speakable text cleaning', () => {
  it('strips <通话：挂断> outside literal contexts and detects hangupRequested', () => {
    const out = parseCallOutput('那你早点休息，晚安啦。<通话：挂断>', true);
    expect(out.hangupRequested).toBe(true);
    expect(out.visibleContent).toBe('那你早点休息，晚安啦。');
    expect(out.speakableText).toBe('那你早点休息，晚安啦。');
  });

  it('ignores <通话：挂断> inside inline code, fenced code blocks, and markdown blockquotes', () => {
    const inlineCode = parseCallOutput('控制标记的写法是 `<通话：挂断>`，不要随便触发哦。', true);
    expect(inlineCode.hangupRequested).toBe(false);
    expect(inlineCode.visibleContent).toContain('`<通话：挂断>`');

    const fenced = parseCallOutput('示例：\n```\n<通话：挂断>\n```\n继续聊天。', true);
    expect(fenced.hangupRequested).toBe(false);

    const quoted = parseCallOutput('> <通话：挂断>\n上面只是引用。', true);
    expect(quoted.hangupRequested).toBe(false);
  });

  it('holds trailing partial hangup or sticker markers during non-final streaming chunks', () => {
    const chunk1 = parseCallOutput('晚安啦。<通话：挂', false);
    expect(chunk1.hangupRequested).toBe(false);
    expect(chunk1.visibleContent).toBe('晚安啦。');

    const chunk2 = parseCallOutput('晚安啦。<通话：挂断>', true);
    expect(chunk2.hangupRequested).toBe(true);
    expect(chunk2.visibleContent).toBe('晚安啦。');
  });

  it('filters stage action brackets, stickers, and [voice] tags while preserving math and explanations', () => {
    const raw =
      '（耳朵竖起来）[voice]我在听呢！[/voice]<表情：开心>（笑）咱们算个式子 (1 + 2) * 3 = 9，明天（也就是周六）一起去散步吧。*轻轻挥手*';
    const cleaned = cleanSpeakableText(raw, true);

    expect(cleaned).not.toContain('耳朵竖起来');
    expect(cleaned).not.toContain('（笑）');
    expect(cleaned).not.toContain('<表情：开心>');
    expect(cleaned).not.toContain('[voice]');
    expect(cleaned).not.toContain('轻轻挥手');
    expect(cleaned).toContain('我在听呢！');
    expect(cleaned).toContain('(1 + 2) * 3 = 9');
    expect(cleaned).toContain('（也就是周六）');
  });

  it('accurately classifies stage actions vs normal parenthetical expressions', () => {
    expect(isStageActionContent('耳朵竖起来')).toBe(true);
    expect(isStageActionContent('轻轻叹了口气')).toBe(true);
    expect(isStageActionContent('笑')).toBe(true);
    expect(isStageActionContent('sighs')).toBe(true);
    expect(isStageActionContent('1 + 2')).toBe(false);
    expect(isStageActionContent('1')).toBe(false);
    expect(isStageActionContent('也就是明天下午三点')).toBe(false);
  });

  it('segments speakable text into low-latency sentence chunks and computes conservative heard/unheard splits', () => {
    const text = '第一句话已经说完啦。第二句话正在播放中！第三句话还没有来得及播放。';
    const pieces = extractSpeakableSegments(text, 0, 0, true);
    expect(pieces.length).toBe(3);
    expect(pieces[0]!.text).toBe('第一句话已经说完啦。');
    expect(pieces[1]!.text).toBe('第二句话正在播放中！');
    expect(pieces[2]!.text).toBe('第三句话还没有来得及播放。');

    const segments: CallTtsSegment[] = pieces.map((p, idx) => ({
      segment_id: `seg-${idx}`,
      index: idx,
      text: p.text,
      speakable_start: p.start,
      speakable_end: p.end,
      status: 'ready',
    }));

    const split = computeHeardUnheard(text, segments, { playedSegmentIndex: 0 });
    expect(split.heardText).toBe('第一句话已经说完啦。');
    expect(split.unheardText).toBe('第二句话正在播放中！第三句话还没有来得及播放。');
    expect(split.playedSegmentIndex).toBe(0);
  });

  it('strips 【...】 stage/binaural tags and emits short first utterances immediately', () => {
    const cleaned = cleanSpeakableText('【右耳】在呢，【轻声】早安呀！我想在靠近你一点。', true);
    expect(cleaned).toBe('在呢，早安呀！我想在靠近你一点。');

    const segs = extractSpeakableSegments('在呢。今天过得开心吗？', 0, 0, false);
    expect(segs.length).toBe(2);
    expect(segs[0]!.text).toBe('在呢。');
    expect(segs[1]!.text).toBe('今天过得开心吗？');
  });
});
