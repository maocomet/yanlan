/**
 * v0.2 Gate 3 · 附件派生探测单元测试（纯函数，不依赖 DB）：
 * - PDF 页数探测：/Count 优先、无 /Count 按 /Type /Page 统计、无可识别 → undefined；
 * - WAV / MP3 / MP4(M4A) / Ogg(Opus) 时长探测；
 * - 扫描限制（scanLimitBytes 太小 → 关键区段不在窗口内）→ undefined；
 * - 超时（timeoutMs=0 → 计时器先于 fs I/O 触发）→ undefined；
 * - 未知 MIME / 非法头 → undefined（探测失败不影响原文件可下载）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeAudioDuration, probeImageDimensions, probePdfPages } from '../src/attachment/probe.js';
import { MIN_PDF, MIN_WAV, MIN_MP3, MIN_M4A, MIN_OGG } from './helpers/attachment-fixtures.js';
import { MIN_PNG } from './helpers/image-fixtures.js';

const DEFAULT_OPTS = { timeoutMs: 2000, scanLimitBytes: 16 * 1024 * 1024 };

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-att-probe-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, buf: Buffer): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return p;
}

describe('v0.2 Gate 3 · probeImageDimensions（图片尺寸，复用 avatar 解析器）', () => {
  it('最小合法 PNG → 1×1', () => {
    expect(probeImageDimensions(MIN_PNG, 'image/png')).toEqual({ width: 1, height: 1 });
  });
});

describe('v0.2 Gate 3 · probePdfPages', () => {
  it('Pages 树 /Count 优先（MIN_PDF /Count 2）', async () => {
    const pdf = write('a.pdf', MIN_PDF);
    await expect(probePdfPages(pdf, DEFAULT_OPTS)).resolves.toEqual({ pages: 2 });
  });

  it('/Count N 是权威总数（含未展开 Kids）', async () => {
    const many = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj',
        '<< /Type /Catalog /Pages 2 0 R >>',
        'endobj',
        '2 0 obj',
        '<< /Type /Pages /Kids [3 0 R] /Count 5 >>',
        'endobj',
        '3 0 obj',
        '<< /Type /Page /Parent 2 0 R >>',
        'endobj',
        '%%EOF',
        '',
      ].join('\n'),
      'latin1',
    );
    const pdf = write('b.pdf', many);
    await expect(probePdfPages(pdf, DEFAULT_OPTS)).resolves.toEqual({ pages: 5 });
  });

  it('无 /Count 时按 /Type /Page 统计（排除 /Pages）', async () => {
    const noCount = Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj',
        '<< /Type /Page /MediaBox [0 0 100 100] >>',
        'endobj',
        '2 0 obj',
        '<< /Type /Page /MediaBox [0 0 100 100] >>',
        'endobj',
        '%%EOF',
        '',
      ].join('\n'),
      'latin1',
    );
    const pdf = write('c.pdf', noCount);
    await expect(probePdfPages(pdf, DEFAULT_OPTS)).resolves.toEqual({ pages: 2 });
  });

  it('无可识别页数 → undefined（不抛错）', async () => {
    const pdf = write('d.pdf', Buffer.from('this is not a pdf at all', 'latin1'));
    await expect(probePdfPages(pdf, DEFAULT_OPTS)).resolves.toBeUndefined();
  });

  it('扫描限制：scanLimitBytes 太小 → 页数标记不在窗口内 → undefined', async () => {
    const pdf = write('e.pdf', MIN_PDF);
    await expect(probePdfPages(pdf, { timeoutMs: 2000, scanLimitBytes: 10 })).resolves.toBeUndefined();
  });

  it('超时（timeoutMs=0，计时器先于 fs I/O 触发）→ undefined', async () => {
    const pdf = write('f.pdf', Buffer.alloc(1024 * 1024, 0x30)); // 1MB 文件保证 I/O 慢于 0ms 计时器
    await expect(probePdfPages(pdf, { timeoutMs: 0, scanLimitBytes: 16 * 1024 * 1024 })).resolves.toBeUndefined();
  });
});

describe('v0.2 Gate 3 · probeAudioDuration', () => {
  it('WAV 时长（MIN_WAV 1 秒：dataSize 16000 / byteRate 16000）', async () => {
    const wav = write('1.wav', MIN_WAV);
    const res = await probeAudioDuration(wav, 'audio/wav', DEFAULT_OPTS);
    expect(res).toBeDefined();
    expect(res!.durationSeconds).toBeCloseTo(1, 5);
  });

  it('MP3 时长（MIN_MP3 512 字节 @128kbps → 0.032 秒）', async () => {
    const mp3 = write('2.mp3', MIN_MP3);
    const res = await probeAudioDuration(mp3, 'audio/mpeg', DEFAULT_OPTS);
    expect(res).toBeDefined();
    expect(res!.durationSeconds).toBeCloseTo(0.032, 5);
  });

  it('MP4 / M4A 时长（MIN_M4A mvhd timescale 1000 / duration 2000 → 2 秒）', async () => {
    const m4a = write('3.m4a', MIN_M4A);
    const res = await probeAudioDuration(m4a, 'audio/mp4', DEFAULT_OPTS);
    expect(res).toBeDefined();
    expect(res!.durationSeconds).toBeCloseTo(2, 5);
  });

  it('Ogg(Opus) 时长（MIN_OGG (48000-384)/48000 ≈ 0.992 秒）', async () => {
    const ogg = write('4.ogg', MIN_OGG);
    const res = await probeAudioDuration(ogg, 'audio/ogg', DEFAULT_OPTS);
    expect(res).toBeDefined();
    expect(res!.durationSeconds).toBeCloseTo(0.992, 5);
  });

  it('Ogg 扫描限制：tail 窗口不覆盖 EOS 页 → undefined', async () => {
    const ogg = write('5.ogg', MIN_OGG);
    // EOS 页（含 granulepos）在文件尾部；scanLimitBytes=20 的窗口从 size-20 起，不覆盖 EOS 的 OggS
    await expect(
      probeAudioDuration(ogg, 'audio/ogg', { timeoutMs: 2000, scanLimitBytes: 20 }),
    ).resolves.toBeUndefined();
  });

  it('未知 MIME → undefined（不做猜测）', async () => {
    const bin = write('6.bin', MIN_WAV);
    await expect(probeAudioDuration(bin, 'text/plain', DEFAULT_OPTS)).resolves.toBeUndefined();
  });

  it('WAV 非法头 / 过短 → undefined（不抛错）', async () => {
    const bad = write('7.wav', Buffer.from('not a wav at all', 'latin1'));
    await expect(probeAudioDuration(bad, 'audio/wav', DEFAULT_OPTS)).resolves.toBeUndefined();
    const tiny = write('8.wav', Buffer.from('RIFF', 'latin1'));
    await expect(probeAudioDuration(tiny, 'audio/wav', DEFAULT_OPTS)).resolves.toBeUndefined();
  });

  it('超时（timeoutMs=0）→ undefined（WAV 路径同样受超时保护）', async () => {
    const wav = write('9.wav', MIN_WAV);
    await expect(
      probeAudioDuration(wav, 'audio/wav', { timeoutMs: 0, scanLimitBytes: 16 * 1024 * 1024 }),
    ).resolves.toBeUndefined();
  });
});
