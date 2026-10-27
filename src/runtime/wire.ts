/**
 * v0.2 Gate 4b §5.3：Runtime 出站 wire content parts 映射共享工具。
 *
 * 各 Provider adapter（OpenRouter / GLM / DeepSeek）只消费 Chat Core 归一化
 * `NormalizedContentPart`（image/file/audio 的 `dataUrl` 由生命周期执行期瞬态填充——
 * 从附件存储临时 base64 编码，**绝不落库 / 日志 / SSE**），在此映射为各 Provider 官方 wire 形态。
 * base64 仅在上游协议确实要求时于出站请求临时编码（§5.3）。
 */

/** data URL → raw base64（OpenAI 兼容 `input_audio.data` 需要去 `data:<mime>;base64,` 前缀）。 */
export function dataUrlToBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/**
 * MIME → OpenAI 兼容 `input_audio.format`（OpenRouter 官方音频格式映射；不识别 → undefined）。
 * 仅出站请求使用；模型原生音频能力以能力校验层（§5.2）为准。
 */
export function audioWireFormat(mimeType: string): string | undefined {
  const m = mimeType.toLowerCase();
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3';
  if (m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave') return 'wav';
  if (m === 'audio/ogg' || m === 'audio/vorbis') return 'ogg';
  if (m === 'audio/aac' || m === 'audio/x-aac') return 'aac';
  if (m === 'audio/mp4' || m === 'audio/m4a' || m === 'audio/x-m4a') return 'm4a';
  if (m === 'audio/pcm' || m === 'audio/pcm16') return 'pcm16';
  if (m === 'audio/pcm24') return 'pcm24';
  return undefined;
}
