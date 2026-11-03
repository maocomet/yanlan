import { deepSeekSupportsImages } from '../runtime/deepseek/capabilities.js';
import { ModelDiscoveryError, type NormalizedProviderModel } from './types.js';

/**
 * Provider 官方 /models 响应解析器（v0.2 Gate 1 §2.3）。
 * - OpenRouter：`GET {base}/models` → `data[]`（含 architecture / context_length / supported_parameters / pricing）；
 * - DeepSeek：官方 `GET /models` → `data[]`（仅 id / object / owned_by）——保留真实 ID，不硬编码模型名；
 * - GLM：best-effort（官方若无可验证列表端点则返回空 / 由连接测试 indeterminate 兜底，不伪造固定模型）。
 *
 * 解析原则（任务书 §2.1 / Gate 0 D1、D4）：字段可空 / 空数组 = 未声明 → 按不支持处理，**不猜测**；
 * `model_id` 原样保存，display_name 仅用于展示。重复 model_id 去重（首次出现保留）。
 */

/** 从上游响应提取 `data` 数组；结构非法 → malformed（JSON schema 校验）。 */
function extractDataArray(parsed: unknown): unknown[] {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ModelDiscoveryError('malformed', '上游响应结构非法（应为对象）');
  }
  const data = (parsed as Record<string, unknown>).data;
  if (!Array.isArray(data)) {
    throw new ModelDiscoveryError('malformed', '上游响应结构非法（缺少 data 数组）');
  }
  return data;
}

/** 提取 model id（非空字符串）；缺失 / 类型不符 → undefined（跳过该条，不整单失败）。 */
function extractModelId(item: unknown): string | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const id = (item as Record<string, unknown>).id;
  return typeof id === 'string' && id.trim() !== '' ? id : undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x !== '');
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** 统一构造规范化模型（去重在调用方 per-provider 完成）。 */
function buildModel(fields: {
  id: string;
  displayName?: string | null;
  contextLength?: number | null;
  inputModalities?: string[];
  outputModalities?: string[];
  supportedParameters?: string[];
  pricing?: Record<string, unknown> | null;
  supportsStreaming?: boolean;
  supportsTools?: boolean;
  rawMetadata?: unknown;
}): NormalizedProviderModel {
  return {
    id: fields.id,
    displayName: fields.displayName ?? null,
    contextLength: fields.contextLength ?? null,
    inputModalities: fields.inputModalities ?? [],
    outputModalities: fields.outputModalities ?? [],
    supportedParameters: fields.supportedParameters ?? [],
    pricing: fields.pricing ?? null,
    supportsStreaming: fields.supportsStreaming ?? true,
    supportsTools: fields.supportsTools ?? false,
    available: true,
    rawMetadata: fields.rawMetadata ?? null,
  };
}

/** 按 id 去重的通用包装。 */
function dedupeByModelId(items: NormalizedProviderModel[]): NormalizedProviderModel[] {
  const seen = new Set<string>();
  const out: NormalizedProviderModel[] = [];
  for (const m of items) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/**
 * OpenRouter `/models` 解析。
 * 参考官方 contract（openrouter.ai/docs/api/api-reference/models）：`data[]` 每项含
 * `id` / `name` / `context_length` / `architecture.{input_modalities,output_modalities}` /
 * `supported_parameters` / `pricing` / `limits.context_tokens`。
 * 未提供的能力字段 → [] / null（不猜测）；`supports_tools` 由 `supported_parameters` 是否含 `tools` 判定。
 */
export function parseOpenRouterModels(parsed: unknown): NormalizedProviderModel[] {
  const items = extractDataArray(parsed);
  const out: NormalizedProviderModel[] = [];
  for (const item of items) {
    const id = extractModelId(item);
    if (id === undefined) continue;
    const o = (item as Record<string, unknown>) ?? {};
    const arch = asRecord(o.architecture);
    const limits = asRecord(o.limits);
    const contextLength = asNumber(o.context_length) ?? asNumber(limits?.context_tokens) ?? asNumber(arch?.context_length);
    const supported = asStringArray(o.supported_parameters);
    out.push(
      buildModel({
        id,
        displayName: typeof o.name === 'string' && o.name !== '' ? o.name : null,
        contextLength,
        inputModalities: asStringArray(arch?.input_modalities),
        outputModalities: asStringArray(arch?.output_modalities),
        supportedParameters: supported,
        pricing: asRecord(o.pricing),
        supportsStreaming: true, // OpenRouter 平台级流式支持（/models 无逐模型 streaming 字段）
        supportsTools: supported.includes('tools'),
        rawMetadata: item,
      }),
    );
  }
  return dedupeByModelId(out);
}

/**
 * DeepSeek 官方 `GET /models` 解析。响应 `data[]` 仅含 `{ id, object, owned_by }`；
 * 不提供 display_name / context_length / modalities / pricing / parameters——
 * 缺字段保持 null / []；仅精确 Flash 型号按已核实的官方 Vision 契约补充图片模态。
 * **模型 ID 保留上游真实 ID**（如 deepseek-chat），禁止硬编码停用/未来可能变化的模型名。
 */
export function parseDeepSeekModels(parsed: unknown): NormalizedProviderModel[] {
  const items = extractDataArray(parsed);
  const out: NormalizedProviderModel[] = [];
  for (const item of items) {
    const id = extractModelId(item);
    if (id === undefined) continue;
    out.push(
      buildModel({
        id,
        displayName: null,
        contextLength: null,
        inputModalities: deepSeekSupportsImages(id) ? ["text", "image"] : [],
        outputModalities: [],
        supportedParameters: [],
        pricing: null,
        supportsStreaming: true, // DeepSeek chat/completions 平台级流式支持
        supportsTools: false, // 官方未在当前 /models 声明工具能力 → 按不支持（D4）
        rawMetadata: item,
      }),
    );
  }
  return dedupeByModelId(out);
}

/**
 * GLM（智谱 BigModel）`GET /models` best-effort 解析。
 * 若官方返回可验证的 `data[]`（含 id），照常解析；否则连接测试走 indeterminate 兜底
 * （不伪造固定模型 / 不硬编码清单，任务书 §2.3）。
 */
export function parseGlmModels(parsed: unknown): NormalizedProviderModel[] {
  const items = extractDataArray(parsed);
  const out: NormalizedProviderModel[] = [];
  for (const item of items) {
    const id = extractModelId(item);
    if (id === undefined) continue;
    out.push(
      buildModel({
        id,
        displayName: null,
        contextLength: null,
        inputModalities: [],
        outputModalities: [],
        supportedParameters: [],
        pricing: null,
        supportsStreaming: true, // GLM chat/completions 平台级流式支持
        supportsTools: false, // 官方未声明 → 按不支持（D4）
        rawMetadata: item,
      }),
    );
  }
  return dedupeByModelId(out);
}

/** 按 provider 分发解析器（未知 provider → unsupported_provider）。 */
export function parseModelsByProvider(provider: string, parsed: unknown): NormalizedProviderModel[] {
  switch (provider) {
    case 'openrouter':
      return parseOpenRouterModels(parsed);
    case 'openai-compatible':
      // Compatible catalogs may expose OpenRouter-shaped modality metadata. Do not
      // discard declared capabilities or apply DeepSeek's model-ID exceptions.
      return parseOpenRouterModels(parsed);
    case 'deepseek':
      return parseDeepSeekModels(parsed);
    case 'glm':
      return parseGlmModels(parsed);
    default:
      throw new ModelDiscoveryError('unsupported_provider', `provider "${provider}" 模型发现解析器尚未接入`);
  }
}
