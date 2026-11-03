import { deepSeekSupportsImages } from '../runtime/deepseek/capabilities.js';
/** Resolve declared modalities conservatively. DeepSeek's /models lacks modality
 * metadata: the officially documented exact Flash ID is the sole image exception,
 * including when an older discovery cache is empty. Pro/unknown IDs remain text-only.
 * Unsupported native parts can still become explicit text placeholders upstream. */

import type { AttachmentCapabilities } from '../runtime/types.js';
export type { AttachmentCapabilities } from '../runtime/types.js';

/** 全不支持（未知能力 / external 无声明 / 纯文本模型）。 */
export const NO_ATTACHMENT_CAPABILITIES = { image: false, file: false, audio: false } as const;

export interface CapabilitySourceInput {
  /** Provider 名（provider-based；external 为 null）。 */
  provider?: string | null;
  model?: string;
  /** `provider_model.input_modalities`（Gate 1；NULL/空 = 未声明 → 不支持）。 */
  inputModalities?: unknown[] | null;
  /** `runtime_config.capabilities` / `external_runtime_config.capabilities`（前端保存的快照）。 */
  capabilities?: Record<string, unknown> | null;
}

/**
 * 解析归一化附件能力。规则：
 * 1. 取 `input_modalities` + `capabilities` 声明模态的并集（大小写不敏感）；
 * 2. 并集为空 / 字段缺失 / 值非字符串 → 对应能力 false（未知按不支持）；
 * 3. DeepSeek 精确匹配官方已验证 Flash 图片能力；未知型号不扩大能力。
 */
export function resolveAttachmentCapabilities(input: CapabilitySourceInput): AttachmentCapabilities {
  const modalities = new Set<string>();
  const collect = (m: unknown): void => {
    if (typeof m === 'string' && m !== '') modalities.add(m.toLowerCase());
  };
  for (const m of input.inputModalities ?? []) collect(m);

  const caps = input.capabilities ?? {};
  const capsMods = caps.input_modalities ?? caps.inputModalities;
  if (Array.isArray(capsMods)) for (const m of capsMods) collect(m);
  if (caps.image === true) modalities.add('image');
  if (caps.file === true) modalities.add('file');
  if (caps.audio === true) modalities.add('audio');

  const out: AttachmentCapabilities = {
    image: modalities.has('image'),
    file: modalities.has('file'),
    audio: modalities.has('audio'),
  };

  // An explicit documented model contract overrides stale discovery metadata only for Flash images.
  if (input.provider === 'deepseek') {
    out.image = deepSeekSupportsImages(input.model);
    out.file = false;
    out.audio = false;
  }
  // GLM 以可验证官方契约为准：vision 系（glm-4v 等）OpenAI 兼容 image_url 可验证；
  // file / audio 官方多模态契约不确定 → 恒缩（不发送可能无效的多模态请求，§5.3）。
  if (input.provider === 'glm') {
    out.file = false;
    out.audio = false;
  }
  return out;
}
