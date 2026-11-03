/**
 * v0.2 Gate 3 附件测试 fixture：最小合法 PDF / WAV / MP3 / M4A / Ogg(Opus) 字节。
 * 全部为测试用假字节，不含真实 Secret（Secret 边界）。魔数可被 detectAttachmentType 识别，
 * 派生探测（页数 / 时长）可解析。
 */

/** 最小 PDF：Catalog + Pages(/Count 2) + 2 个 /Type /Page。 */
export const MIN_PDF: Buffer = Buffer.from(
  [
    '%PDF-1.4',
    '1 0 obj',
    '<< /Type /Catalog /Pages 2 0 R >>',
    'endobj',
    '2 0 obj',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    'endobj',
    '3 0 obj',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    'endobj',
    '4 0 obj',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    'endobj',
    '%%EOF',
    '',
  ].join('\n'),
  'latin1',
);

/** 最小 WAV：PCM 16-bit mono 8kHz，1 秒（data chunk 16000 字节，byteRate 16000）。 */
export const MIN_WAV: Buffer = (() => {
  const buf = Buffer.alloc(44 + 16000);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + 16000, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // audioFormat PCM
  buf.writeUInt16LE(1, 22); // channels
  buf.writeUInt32LE(8000, 24); // sampleRate
  buf.writeUInt32LE(16000, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(16000, 40);
  return buf;
})();

/** 最小 MP3：MPEG1 Layer III 128kbps 帧头 + 填充字节。 */
export const MIN_MP3: Buffer = (() => {
  const buf = Buffer.alloc(512);
  buf[0] = 0xff;
  buf[1] = 0xfb; // MPEG1, Layer III
  buf[2] = 0x90; // bitrate index 9 = 128kbps
  buf[3] = 0x00; // 44100Hz, no padding
  return buf;
})();

/** 最小 M4A：ftyp(M4A ) + moov > mvhd(v0, timescale 1000, duration 2000 → 2 秒)。 */
export const MIN_M4A: Buffer = (() => {
  const buf = Buffer.alloc(28 + 36);
  buf.writeUInt32BE(28, 0); // ftyp size
  buf.write('ftyp', 4, 'latin1');
  buf.write('M4A ', 8, 'latin1');
  buf.writeUInt32BE(0, 12); // minor version
  buf.write('M4A mp42isom', 16, 'latin1'); // compatible brands
  buf.writeUInt32BE(36, 28); // moov size
  buf.write('moov', 32, 'latin1');
  buf.writeUInt32BE(28, 36); // mvhd size
  buf.write('mvhd', 40, 'latin1');
  buf.writeUInt32BE(0, 44); // version + flags
  buf.writeUInt32BE(0, 48); // creation_time
  buf.writeUInt32BE(0, 52); // modification_time
  buf.writeUInt32BE(1000, 56); // timescale
  buf.writeUInt32BE(2000, 60); // duration
  return buf;
})();

/** 最小 Ogg(Opus)：BOS 页(OpusHead, pre-skip 384) + EOS 页(granulepos 48000) → ~0.992 秒。 */
export const MIN_OGG: Buffer = (() => {
  const firstPage = Buffer.alloc(27 + 1 + 19);
  firstPage.write('OggS', 0, 'latin1');
  firstPage[4] = 0; // version
  firstPage[5] = 0x02; // BOS
  firstPage.writeBigUInt64LE(0n, 6); // granulepos
  firstPage.writeUInt32LE(1, 14); // serial
  firstPage.writeUInt32LE(0, 18); // seq
  firstPage.writeUInt32LE(0, 22); // crc（探测不校验）
  firstPage[26] = 1; // page_segments
  firstPage[27] = 19; // segment_table[0]
  firstPage.write('OpusHead', 28, 'latin1');
  firstPage[36] = 1; // version
  firstPage[37] = 1; // channels
  firstPage.writeUInt16LE(384, 38); // pre_skip
  firstPage.writeUInt32LE(48000, 40); // input sample rate
  firstPage.writeUInt16LE(0, 44); // output gain
  firstPage[46] = 0; // mapping family

  const lastPage = Buffer.alloc(27 + 1);
  lastPage.write('OggS', 0, 'latin1');
  lastPage[4] = 0;
  lastPage[5] = 0x04; // EOS
  lastPage.writeBigUInt64LE(48000n, 6); // granulepos
  lastPage.writeUInt32LE(1, 14);
  lastPage.writeUInt32LE(1, 18); // seq 1
  lastPage.writeUInt32LE(0, 22);
  lastPage[26] = 1;
  lastPage[27] = 0; // 空 packet

  return Buffer.concat([firstPage, lastPage]);
})();
