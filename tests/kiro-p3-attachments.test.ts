import { describe, expect, it } from 'vitest';
import { buildKiroPromptText } from '../src/kiro-acp/index.js';
import type { NormalizedInputMessage } from '../src/runtime/types.js';

const request: NormalizedInputMessage[] = [
  {
    messageId: 'archived', role: 'user', content: '历史图片',
    parts: [{
      type: 'derived_text', source: 'placeholder', attachmentId: 'fixture-image',
      processing_mode: 'derived_text', text: '[历史图片未发送给当前模型]',
    }],
  },
  {
    messageId: 'now', role: 'user', content: '请看已提取文本', isTrigger: true,
    parts: [{
      type: 'derived_text', source: 'pdf', attachmentId: 'fixture-pdf',
      processing_mode: 'derived_text', text: '合成 PDF 文本', sourceText: 'unbounded-original fixture',
    }, {
      type: 'derived_text', source: 'audio', attachmentId: 'fixture-transcript',
      processing_mode: 'derived_text', text: '合成附件转写',
    }],
  },
];

describe('Kiro companion attachment text representations', () => {
  it('sends only the bounded text representations in both new and continuation modes', () => {
    for (const mode of ['new', 'load', 'reuse'] as const) {
      const prompt = buildKiroPromptText(request, mode);
      expect(prompt).toContain('请看已提取文本\n合成 PDF 文本\n合成附件转写');
      expect(prompt).not.toContain('unbounded-original fixture');
    }
    expect(buildKiroPromptText(request, 'new')).toContain('[历史图片未发送给当前模型]');
    expect(buildKiroPromptText(request, 'load')).not.toContain('历史图片');
  });

  it('does not turn history or a timestamp into an empty current prompt', () => {
    const empty: NormalizedInputMessage = {
      messageId: 'empty', role: 'user', content: '', isTrigger: true,
      timeContext: { version: 1, kind: 'user', mode: 'first', at: '2026-12-02T00:00:00Z', timezone: 'Asia/Shanghai', rendered_prefix: '[2026-12-02 08:00]' },
    };
    expect(buildKiroPromptText([request[0]!, empty], 'new')).toBe('');
  });
});
