/**
 * v0.2 Gate 4 §5.2 能力发现与快速失败（Chat Core 层）。
 *
 * 首选能力来源：Gate 1 的 `provider_model.input_modalities`（动态发现，运行时为准）；
 * 允许 Provider adapter **保守覆盖**（只缩不扩）；未知能力一律按不支持处理（本地 422 快速失败，
 * 不向上游发请求）。
 *
 * - `inputModalities`：`provider_model.input_modalities`（Gate 1；空数组/NULL = 未声明 → 不支持）；
 * - `capabilities`：`runtime_config.capabilities` / `external_runtime_config.capabilities`
 *   （前端保存的模型能力快照；`input_modalities` 数组或 `image/file/audio` 布尔均接受）；
 * - `provider`：保守覆盖键（只缩不扩）——`deepseek` 官方文本-only 恒缩；
 *   `glm` 仅保留可验证的 `image`（GLM-4V 系 OpenAI 兼容 image_url），`file`/`audio` 官方契约
 *   不确定 → 恒缩（§5.3 模型级能力不确定时不发送可能无效的多模态请求）。
 */

import type { AttachmentCapabilities } from '../runtime/types.js';
export type { AttachmentCapabilities } from '../runtime/types.js';

/** 全不支持（未知能力 / external 无声明 / 纯文本模型）。 */
export const NO_ATTACHMENT_CAPABILITIES = { image: false, file: false, audio: false } as const;

export interface CapabilitySourceInput {
  /** Provider 名（provider-based；external 为 null）。 */
  provider?: string | null;
  /** `provider_model.input_modalities`（Gate 1；NULL/空 = 未声明 → 不支持）。 */
  inputModalities?: unknown[] | null;
  /** `runtime_config.capabilities` / `external_runtime_config.capabilities`（前端保存的快照）。 */
  capabilities?: Record<string, unknown> | null;
}

/**
 * 解析归一化附件能力。规则：
 * 1. 取 `input_modalities` + `capabilities` 声明模态的并集（大小写不敏感）；
 * 2. 并集为空 / 字段缺失 / 值非字符串 → 对应能力 false（未知按不支持）；
 * 3. Provider 保守覆盖（只缩不扩）：`deepseek` 官方当前仅接受字符串文本 → 恒 false。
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

  // Provider adapter 保守覆盖（只缩不扩）。
  // DeepSeek 官方当前只接受字符串文本（§5.3：图片/PDF/音频必须快速失败或明确走 derived_text）。
  if (input.provider === 'deepseek') {
    out.image = false;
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
