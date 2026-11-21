import { describe, it, expect } from 'vitest';
import {
  parseStickerTokens,
  buildMessageStickerSegments,
  STICKER_PROMPT,
} from '../src/stickers/parser.js';
import {
  normalizeStickerName,
  analyzePolarity,
  hasNegationConflict,
  deriveStickerAliases,
  buildStickerEmbeddingText,
  computeLexicalSimilarity,
  cosineSimilarity,
  matchStickerCandidates,
  type MatchableSticker,
} from '../src/stickers/matcher.js';
import {
  validateAndSanitizeStickerUpload,
  sanitizeSvgSticker,
} from '../src/stickers/mime.js';

function makePngBuffer(width = 32, height = 32): Buffer {
  const buf = Buffer.alloc(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeGifBuffer(width = 24, height = 24): Buffer {
  const buf = Buffer.alloc(14);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpegBuffer(width = 40, height = 30): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;
  return buf;
}

function makeWebpVp8xBuffer(width = 48, height = 48): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeSticker(id: string, name: string, embeddingVector?: number[]): MatchableSticker {
  return {
    id,
    name,
    normalizedName: normalizeStickerName(name),
    aliases: deriveStickerAliases(name),
    embeddingVector: embeddingVector ?? null,
  };
}

describe('Stickers V1 Parser (parseStickerTokens & buildMessageStickerSegments)', () => {
  it('parses <表情：名称> tokens in exact order and preserves unmatched tokens as literal text', () => {
    const content = '123<表情：开心>456<表情：猫猫叹气><表情：不存在的表情>789';
    const tokens = parseStickerTokens(content);
    expect(tokens.map((t) => ({ name: t.trimmedName, idx: t.occurrenceIndex }))).toEqual([
      { name: '开心', idx: 0 },
      { name: '猫猫叹气', idx: 1 },
      { name: '不存在的表情', idx: 2 },
    ]);

    const segments = buildMessageStickerSegments(content, (token) => {
      if (token.trimmedName === '开心') {
        return {
          sticker_id: 'stk_happy',
          name: '开心',
          mime_type: 'image/png',
          content_url: '/api/v1/stickers/stk_happy/content',
          available: true,
        };
      }
      if (token.trimmedName === '猫猫叹气') {
        return {
          sticker_id: 'stk_sigh',
          name: '猫猫叹气',
          mime_type: 'image/gif',
          content_url: '/api/v1/stickers/stk_sigh/content',
          available: true,
        };
      }
      return null;
    });

    // Unmatched <表情：不存在的表情> remains literal text merged with 789
    expect(
      segments.map((s) =>
        s.kind === 'text' ? { kind: 'text', text: s.text } : { kind: 'sticker', id: s.sticker_id },
      ),
    ).toEqual([
      { kind: 'text', text: '123' },
      { kind: 'sticker', id: 'stk_happy' },
      { kind: 'text', text: '456' },
      { kind: 'sticker', id: 'stk_sigh' },
      { kind: 'text', text: '<表情：不存在的表情>789' },
    ]);
  });

  it('tracks sequential occurrenceIndex for repeated tokens and tolerates ASCII colon', () => {
    const tokens = parseStickerTokens('<表情：表情>中间<表情:开心>再来<表情：表情>');
    expect(tokens.map((t) => ({ name: t.trimmedName, idx: t.occurrenceIndex }))).toEqual([
      { name: '表情', idx: 0 },
      { name: '开心', idx: 1 },
      { name: '表情', idx: 2 },
    ]);
    // Legacy （）名称（） syntax is no longer parsed for new messages
    expect(parseStickerTokens('123（）开心（）456')).toEqual([]);
  });

  it('strips at most one adjacent newline at sticker boundaries while preserving internal newlines', () => {
    const segments = buildMessageStickerSegments('123\n456\n<表情：开心>\n789\n\n000', () => ({
      sticker_id: 'stk_happy',
      name: '开心',
      mime_type: 'image/png',
      content_url: '/api/v1/stickers/stk_happy/content',
      available: true,
    }));
    expect(
      segments.map((s) => (s.kind === 'text' ? { kind: 'text', text: s.text } : { kind: 'sticker', id: s.sticker_id })),
    ).toEqual([
      { kind: 'text', text: '123\n456' },
      { kind: 'sticker', id: 'stk_happy' },
      { kind: 'text', text: '789\n\n000' },
    ]);
  });

  it('ignores tokens inside fenced code blocks, inline code, HTML tags/attributes, LaTeX math, and escaped \\<表情：...>', () => {
    const complex = [
      '前文\\<表情：转义不解析>正常<表情：开心>',
      '行内代码 `const x = "<表情：开心>";` 不解析',
      '数学公式 $f(x) = <表情：开心>$ 与 $$g(x) = <表情：开心>$$ 不解析',
      'HTML 属性 <div data-note="<表情：开心>">正文<表情：抱抱></div>',
      '```html',
      '<div><表情：代码块内不解析></div>',
      '```',
      '~~~js',
      'console.log("<表情：波浪线代码块不解析>");',
      '~~~',
      '空标记<表情：>与跨行<表情：开\n心>不解析',
    ].join('\n');

    const tokens = parseStickerTokens(complex);
    expect(tokens.map((t) => t.trimmedName)).toEqual(['开心', '抱抱']);

    const segments = buildMessageStickerSegments(complex, (tok) => ({
      sticker_id: `stk_${tok.trimmedName}`,
      name: tok.trimmedName,
      mime_type: 'image/png',
      content_url: `/api/v1/stickers/stk_${tok.trimmedName}/content`,
      available: true,
    }));
    const stickerIds = segments
      .filter((s): s is Extract<typeof s, { kind: 'sticker' }> => s.kind === 'sticker')
      .map((s) => s.sticker_id);
    expect(stickerIds).toEqual(['stk_开心', 'stk_抱抱']);
  });

  it('defines concise STICKER_PROMPT without leaking full sticker gallery', () => {
    expect(STICKER_PROMPT).toContain('<表情：表情名称>');
    expect(STICKER_PROMPT.length).toBeLessThan(120);
  });
});

describe('Stickers V1 4-Stage Matcher, Negation Guard & Evaluation Benchmark', () => {
  const catalog: MatchableSticker[] = [
    makeSticker('stk_happy_1', '开心'),
    makeSticker('stk_happy_2', '开心'),
    makeSticker('stk_sad_1', '难过'),
    makeSticker('stk_sigh_1', '猫猫叹气'),
    makeSticker('stk_pat_1', '摸摸头'),
    makeSticker('stk_sleep_1', '晚安困困'),
    makeSticker('stk_unnamed', ''),
  ];

  it('normalizes names and derives semantic aliases cleanly', () => {
    expect(normalizeStickerName('  开心 ！ ')).toBe('开心');
    expect(normalizeStickerName('Happy_Cat')).toBe('happy_cat');
    const aliases = deriveStickerAliases('开心');
    expect(aliases).not.toContain('开心');
    expect(aliases).toContain('快乐');
    expect(aliases).toContain('高兴');
    expect(buildStickerEmbeddingText('开心', aliases)).toContain('表情名称：开心');
  });

  it('Stage 1: matches exact normalized name and randomly selects among duplicate-name stickers', () => {
    const seen = new Set<string>();
    const counts: Record<string, number> = { stk_happy_1: 0, stk_happy_2: 0 };
    for (let i = 0; i < 40; i += 1) {
      const rng = () => (i % 2 === 0 ? 0.15 : 0.85);
      const outcome = matchStickerCandidates('开心', catalog, { rng });
      expect(outcome.stage).toBe('exact');
      expect(outcome.matched).not.toBeNull();
      expect(outcome.candidates).toHaveLength(2);
      seen.add(outcome.matched!.id);
      counts[outcome.matched!.id] = (counts[outcome.matched!.id] ?? 0) + 1;
    }
    expect(seen.size).toBe(2);
    expect(counts.stk_happy_1).toBe(20);
    expect(counts.stk_happy_2).toBe(20);
  });

  it('Stage 2: matches synonym/alias exact tokens (e.g. 高兴 / 快乐 -> 开心, 哭哭 / 伤心 -> 难过)', () => {
    const outHappy = matchStickerCandidates('高兴', catalog, { rng: () => 0 });
    expect(outHappy.stage).toBe('alias');
    expect(['stk_happy_1', 'stk_happy_2']).toContain(outHappy.matched?.id);

    const outSad = matchStickerCandidates('伤心', catalog, { rng: () => 0 });
    expect(outSad.stage).toBe('alias');
    expect(outSad.matched?.id).toBe('stk_sad_1');
  });

  it('Stage 3: matches high-confidence substring/character overlap (e.g. 叹气 -> 猫猫叹气, 晚安 -> 晚安困困)', () => {
    const outSigh = matchStickerCandidates('叹气', catalog, { rng: () => 0 });
    expect(['alias', 'lexical']).toContain(outSigh.stage);
    expect(outSigh.matched?.id).toBe('stk_sigh_1');

    const outSleep = matchStickerCandidates('晚安', catalog, { rng: () => 0 });
    expect(['alias', 'lexical']).toContain(outSleep.stage);
    expect(outSleep.matched?.id).toBe('stk_sleep_1');
  });

  it('Negation & Antonym Guard: "不开心", "很不开心", "别开心", "没高兴" NEVER match "开心"', () => {
    for (const negQuery of ['不开心', '很不开心', '一点也不开心', '别开心', '没高兴', '不快乐']) {
      expect(analyzePolarity(negQuery).negated).toBe(true);
      expect(hasNegationConflict(negQuery, '开心')).toBe(true);
      expect(computeLexicalSimilarity(negQuery, '开心')).toBe(0);

      // Even if a fake embedding vector claimed 0.99 cosine similarity with "开心", negation guard must block it!
      const fakeCatalogWithVec = catalog.map((c) => ({
        ...c,
        embeddingVector: c.name === '开心' ? [1, 0, 0] : [0, 1, 0],
      }));
      const outcome = matchStickerCandidates(negQuery, fakeCatalogWithVec, {
        queryEmbedding: [0.99, 0.01, 0],
        rng: () => 0,
      });
      expect(outcome.matched?.name).not.toBe('开心');
    }
  });

  it('Stage 4: matches via dedicated Sticker Embedding cosine similarity when lexical stages do not match', () => {
    const vecCatalog: MatchableSticker[] = [
      makeSticker('stk_cheer', '加油打气', [0.92, 0.38, 0.05]),
      makeSticker('stk_sleep', '呼呼大睡', [0.05, 0.12, 0.99]),
    ];
    const queryVec = [0.91, 0.4, 0.04]; // cosine > 0.99 with stk_cheer
    expect(cosineSimilarity(queryVec, vecCatalog[0]!.embeddingVector!)).toBeGreaterThan(0.95);

    const outcome = matchStickerCandidates('旗开得胜', vecCatalog, {
      queryEmbedding: queryVec,
      rng: () => 0,
    });
    expect(outcome.stage).toBe('embedding');
    expect(outcome.matched?.id).toBe('stk_cheer');
  });

  it('returns null (unmatched) for unrelated / non-existent sticker queries', () => {
    const outcome = matchStickerCandidates('量子力学公式推导', catalog);
    expect(outcome.matched).toBeNull();
    expect(outcome.stage).toBe('none');
  });
});

describe('Stickers V1 MIME Validation & AST SVG Sanitizer', () => {
  it('validates PNG, JPEG, GIF, and WebP magic bytes and dimensions', () => {
    const png = validateAndSanitizeStickerUpload(makePngBuffer(64, 48), 'cat.png');
    expect(png.mimeType).toBe('image/png');
    expect(png.width).toBe(64);
    expect(png.height).toBe(48);

    const gif = validateAndSanitizeStickerUpload(makeGifBuffer(80, 80), 'dance.gif');
    expect(gif.mimeType).toBe('image/gif');
    expect(gif.width).toBe(80);
    expect(gif.height).toBe(80);

    const jpg = validateAndSanitizeStickerUpload(makeJpegBuffer(120, 90), 'photo.jpg');
    expect(jpg.mimeType).toBe('image/jpeg');
    expect(jpg.width).toBe(120);
    expect(jpg.height).toBe(90);

    const webp = validateAndSanitizeStickerUpload(makeWebpVp8xBuffer(100, 100), 'sticker.webp');
    expect(webp.mimeType).toBe('image/webp');
    expect(webp.width).toBe(100);
    expect(webp.height).toBe(100);
  });

  it('rejects spoofed non-image magic bytes and oversized dimensions', () => {
    const fakeExe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00not_an_image', 'binary');
    expect(() => validateAndSanitizeStickerUpload(fakeExe, 'evil.png')).toThrow();

    const hugePng = makePngBuffer(8192, 8192);
    expect(() => validateAndSanitizeStickerUpload(hugePng, 'huge.png')).toThrow();
  });

  it('sanitizes SVG via XML AST whitelist, stripping <script>, on*, <foreignObject>, <a> links, external url(), and rejecting XXE <!ENTITY>', () => {
    const maliciousSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="alert(1)">
        <script>fetch('/api/v1/conversations')</script>
        <foreignObject><iframe src="https://evil.example"></iframe></foreignObject>
        <style>@import url("https://evil.example/a.css"); .cls { fill: red; background: url(https://evil.example/b.png); }</style>
        <a href="javascript:alert(2)" xlink:href="https://evil.example"><text>clickjack</text></a>
        <g onclick="evil()"><circle cx="32" cy="32" r="24" onload="bad()" fill="#88aa88"/></g>
      </svg>`,
      'utf8',
    );
    const cleaned = validateAndSanitizeStickerUpload(maliciousSvg, 'bad.svg');
    expect(cleaned.mimeType).toBe('image/svg+xml');
    const svgText = cleaned.bytes.toString('utf8');
    expect(svgText).not.toContain('<script');
    expect(svgText).not.toContain('onload');
    expect(svgText).not.toContain('onclick');
    expect(svgText).not.toContain('foreignObject');
    expect(svgText).not.toContain('javascript:');
    expect(svgText).not.toContain('evil.example');
    expect(svgText).not.toContain('clickjack');
    expect(svgText).toContain('<circle');

    const xxeSvg = Buffer.from(
      `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>`,
      'utf8',
    );
    expect(() => sanitizeSvgSticker(xxeSvg)).toThrow();
  });
});
