import { describe, expect, it } from 'vitest';
import { resolveAttachmentCapabilities } from '../src/chat/capabilities.js';
import {
  buildPartForAttachment,
  downgradeUnsupportedParts,
  validatePartsAgainstCapabilities,
} from '../src/context/attachment-parts.js';
import { AppError } from '../src/errors/AppError.js';
import type { AttachmentAssetRow, AttachmentDerivativeRow } from '../src/repository/index.js';
import type { AttachmentCapabilities, NormalizedContentPart } from '../src/runtime/types.js';

/**
 * v0.2 Gate 4 §5.1/§5.2 单元测试（无 DB）：
 * - attachment-parts.ts：buildPartForAttachment 按资源状态 + 模型能力生成 content part；
 *   边界行为与错误码（§5.4）确定：unsupported_attachment / attachment_processing /
 *   attachment_invalid（encrypted / no_text / failed）/ attachment_too_large；
 * - capabilities.ts：resolveAttachmentCapabilities 首选 input_modalities + capabilities 快照，
 *   Provider adapter 保守覆盖（deepseek 恒 text-only），未知按不支持。
 */

const NO_CAPS: AttachmentCapabilities = { image: false, file: false, audio: false };
const ALL_CAPS: AttachmentCapabilities = { image: true, file: true, audio: true };

function asset(overrides: Partial<AttachmentAssetRow> = {}): AttachmentAssetRow {
  return {
    id: 'att_1',
    storageKey: 'sk-123',
    originalName: 'photo.png',
    mimeType: 'image/png',
    sizeBytes: 100,
    sha256: 'a'.repeat(64),
    kind: 'image',
    status: 'ready',
    metadata: { width: 10, height: 10 },
    createdAt: new Date(),
    ...overrides,
  };
}

function derivative(overrides: Partial<AttachmentDerivativeRow> = {}): AttachmentDerivativeRow {
  return {
    id: 'der_1',
    attachmentId: 'att_1',
    kind: 'pdf_text',
    status: 'ready',
    textContent: 'extracted pdf text',
    storageKey: null,
    metadata: {},
    errorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function expectAppError(fn: () => unknown, code: string): AppError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppError);
  const e = caught as AppError;
  expect(e.code).toBe(code);
  return e;
}

describe('buildPartForAttachment · 图片', () => {
  it('支持模型 → image part（attachmentId/mime/filename/sha256/sizeBytes/metadata）', () => {
    const part = buildPartForAttachment(asset(), [], ALL_CAPS, 'vision-model');
    expect(part).toEqual({
      type: 'image',
      attachmentId: 'att_1',
      mimeType: 'image/png',
      filename: 'photo.png',
      sha256: 'a'.repeat(64),
      sizeBytes: 100,
      metadata: { width: 10, height: 10 },
    });
  });

  it('不支持模型 → 422 unsupported_attachment（指出文件名/类型/模型，不向上游发请求）', () => {
    const e = expectAppError(() => buildPartForAttachment(asset(), [], NO_CAPS, 'text-model'), 'unsupported_attachment');
    expect(e.technicalDetails).toMatchObject({ attachment_id: 'att_1', kind: 'image', mime_type: 'image/png', model: 'text-model' });
    expect(e.userMessage).toContain('photo.png');
    expect(e.userMessage).toContain('图片');
  });
});

describe('buildPartForAttachment · PDF', () => {
  const pdf = asset({ id: 'att_pdf', kind: 'pdf', mimeType: 'application/pdf', originalName: 'doc.pdf' });

  it('模型支持 file → 原生 file part（OpenRouter 等 file 输入路径）', () => {
    const part = buildPartForAttachment(pdf, [], { ...ALL_CAPS, file: true }, 'file-model');
    expect(part).toMatchObject({ type: 'file', attachmentId: 'att_pdf', mimeType: 'application/pdf', filename: 'doc.pdf' });
  });

  it('不支持 file + pdf_text ready → derived_text part（processing_mode=derived_text + derivativeId 版本）', () => {
    const d = derivative({ id: 'der_pdf', kind: 'pdf_text', textContent: 'PDF 文本内容' });
    const part = buildPartForAttachment(pdf, [d], { ...NO_CAPS, file: false }, 'text-model');
    expect(part).toEqual({
      type: 'derived_text',
      attachmentId: 'att_pdf',
      source: 'pdf',
      text: 'PDF 文本内容',
      filename: 'doc.pdf',
      sizeBytes: 100,
      sha256: pdf.sha256,
      derivativeId: 'der_pdf',
      processing_mode: 'derived_text',
      metadata: { width: 10, height: 10 },
    });
  });

  it('不支持 file 且无 pdf_text 派生 → 409 attachment_processing（未就绪，请稍后重试）', () => {
    expectAppError(() => buildPartForAttachment(pdf, [], NO_CAPS, 'text-model'), 'attachment_processing');
  });

  it('pdf_text pending / processing → 409 attachment_processing', () => {
    expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'pending' })], NO_CAPS, 'm'),
      'attachment_processing',
    );
    expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'processing' })], NO_CAPS, 'm'),
      'attachment_processing',
    );
  });

  it('pdf_text failed + error_code=encrypted（加密 PDF）→ 422 attachment_invalid，userMessage 指明密码保护', () => {
    const e = expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'failed', errorCode: 'encrypted' })], NO_CAPS, 'm'),
      'attachment_invalid',
    );
    expect(e.technicalDetails).toMatchObject({ reason: 'encrypted' });
    expect(e.userMessage).toContain('密码保护');
  });

  it('pdf_text ready 但 text 为空（无文本扫描 PDF）→ 422 attachment_invalid（no_text）', () => {
    const e = expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'ready', textContent: '   ' })], NO_CAPS, 'm'),
      'attachment_invalid',
    );
    expect(e.technicalDetails).toMatchObject({ reason: 'no_text' });
  });

  it('pdf_text failed + error_code=too_large（解析结果超限）→ 413 attachment_too_large', () => {
    expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'failed', errorCode: 'too_large' })], NO_CAPS, 'm'),
      'attachment_too_large',
    );
  });

  it('pdf_text failed + 其它 error_code（解析失败）→ 422 attachment_invalid', () => {
    expectAppError(
      () => buildPartForAttachment(pdf, [derivative({ status: 'failed', errorCode: 'boom' })], NO_CAPS, 'm'),
      'attachment_invalid',
    );
  });
});

describe('buildPartForAttachment · 音频', () => {
  const audio = asset({ id: 'att_audio', kind: 'audio', mimeType: 'audio/mpeg', originalName: 'voice.mp3' });

  it('模型支持原生音频 → audio part（明确能力标记，不冒充转写）', () => {
    const part = buildPartForAttachment(audio, [], ALL_CAPS, 'audio-model');
    expect(part).toMatchObject({ type: 'audio', attachmentId: 'att_audio', mimeType: 'audio/mpeg', filename: 'voice.mp3' });
  });

  it('不支持原生音频 + audio_transcript ready → derived_text 降级（processing_mode=derived_text，不冒充原生音频能力）', () => {
    const d = derivative({ id: 'der_tr', kind: 'audio_transcript', textContent: '音频转写文本' });
    const part = buildPartForAttachment(audio, [d], { ...NO_CAPS, audio: false }, 'text-model');
    expect(part).toMatchObject({ type: 'derived_text', source: 'audio', text: '音频转写文本', derivativeId: 'der_tr', processing_mode: 'derived_text' });
  });

  it('不支持原生音频 + 无可用转写 → 422 unsupported_attachment（不静默丢弃）', () => {
    const e = expectAppError(() => buildPartForAttachment(audio, [], NO_CAPS, 'text-model'), 'unsupported_attachment');
    expect(e.technicalDetails).toMatchObject({ kind: 'audio', model: 'text-model', transcript_status: null });
    expect(e.userMessage).toContain('音频');
  });
});

describe('validatePartsAgainstCapabilities · 发送前能力校验', () => {
  const imagePart: NormalizedContentPart = { type: 'image', attachmentId: 'a1', mimeType: 'image/png' };
  const filePart: NormalizedContentPart = { type: 'file', attachmentId: 'a2', mimeType: 'application/pdf', filename: 'd.pdf' };
  const audioPart: NormalizedContentPart = { type: 'audio', attachmentId: 'a3', mimeType: 'audio/mpeg' };
  const derivedPart: NormalizedContentPart = {
    type: 'derived_text',
    attachmentId: 'a4',
    source: 'pdf',
    text: 'text',
    processing_mode: 'derived_text',
  };

  it('支持的 parts 通过；不支持 → 422 unsupported_attachment（指出 part kind 与模型）', () => {
    expect(() => validatePartsAgainstCapabilities([imagePart, filePart, audioPart], ALL_CAPS, 'm')).not.toThrow();
    const e = expectAppError(
      () => validatePartsAgainstCapabilities([imagePart, filePart, audioPart, derivedPart], NO_CAPS, 'm'),
      'unsupported_attachment',
    );
    expect(e.technicalDetails).toMatchObject({ kind: 'image', model: 'm' });
  });

  it('derived_text / text 任何文本模型可消费（不校验）', () => {
    expect(() => validatePartsAgainstCapabilities([derivedPart, { type: 'text', text: 'x' }], NO_CAPS, 'm')).not.toThrow();
  });
});

describe('resolveAttachmentCapabilities · 能力来源与保守覆盖', () => {
  it('首选 input_modalities（Gate 1 provider_model），大小写不敏感', () => {
    expect(resolveAttachmentCapabilities({ provider: 'openrouter', inputModalities: ['text', 'Image'] })).toEqual({
      image: true,
      file: false,
      audio: false,
    });
  });

  it('runtime_config.capabilities 快照补充：input_modalities 数组或 image/file/audio 布尔', () => {
    expect(
      resolveAttachmentCapabilities({ provider: 'openrouter', capabilities: { input_modalities: ['image', 'file'] } }),
    ).toEqual({ image: true, file: true, audio: false });
    expect(
      resolveAttachmentCapabilities({ provider: 'openrouter', capabilities: { image: true, audio: true } }),
    ).toEqual({ image: true, file: false, audio: true });
  });

  it('未知 / 未声明（NULL / 空数组 / 无字段）→ 一律按不支持', () => {
    expect(resolveAttachmentCapabilities({})).toEqual(NO_CAPS);
    expect(resolveAttachmentCapabilities({ provider: 'openrouter', inputModalities: [] })).toEqual(NO_CAPS);
    expect(resolveAttachmentCapabilities({ provider: 'openrouter', capabilities: {} })).toEqual(NO_CAPS);
  });

  it('Provider adapter 保守覆盖（只缩不扩）：deepseek 官方当前仅文本 → 恒 false', () => {
    // 即使 provider_model 声称 image，deepseek 也缩为不支持（官方当前只接受字符串文本）。
    expect(resolveAttachmentCapabilities({ provider: 'deepseek', inputModalities: ['image', 'file', 'audio'], capabilities: { image: true } })).toEqual(
      NO_CAPS,
    );
  });
});

describe('API unsupported attachment placeholders',()=>{
 it.each(['openrouter','glm','deepseek','openai-compatible'])('keeps text generation possible for %s without pretending to read attachments',provider=>{
  const caps=resolveAttachmentCapabilities({provider});
  for(const kind of ['image','pdf','audio','document'] as const){
   const p=buildPartForAttachment(asset({kind,mimeType:{image:'image/png',pdf:'application/pdf',audio:'audio/wav',document:'application/octet-stream'}[kind]}),[],caps,'text-only',true);
   expect(p).toMatchObject({type:'derived_text',source:'placeholder',attachmentId:'att_1'});
   if(kind==='image')expect(p).toMatchObject({text:'photo.png',metadata:{reason:'unsupported_modality'}});
   else expect('text' in p && p.text).toContain('无法读取');
  }
 });
 it('retains supported native input and downgrades historical parts without mutating frozen data',()=>{
  const image=buildPartForAttachment(asset(),[],ALL_CAPS,'vision',true);expect(image.type).toBe('image');
  const original=JSON.stringify(image);const result=downgradeUnsupportedParts([image],NO_CAPS,'text');
  expect(result[0]).toMatchObject({type:'derived_text',source:'placeholder',text:'photo.png'});expect(JSON.stringify(image)).toBe(original);
 });
 it('does not bypass attachment ownership or readiness checks',()=>{
  expect(()=>buildPartForAttachment(asset({ownerUserId:null}),[],NO_CAPS,'text',true)).toThrow();
  expect(()=>buildPartForAttachment(asset({status:'deleted'}),[],NO_CAPS,'text',true)).toThrow();
 });
});

describe('documented DeepSeek Flash vision',()=>{
 it('enables only documented exact Flash ID, even with stale discovery metadata',()=>{
  expect(resolveAttachmentCapabilities({provider:'deepseek',model:'deepseek-flash',inputModalities:[]})).toEqual({image:true,file:false,audio:false});
  for(const model of ['deepseek-v4-pro','deepseek-chat','unknown','deepseek-flash-made-up'])expect(resolveAttachmentCapabilities({provider:'deepseek',model,capabilities:{image:true,file:true,audio:true}})).toEqual(NO_CAPS);
 });
 it('keeps unknown document formats as placeholders even when file capability means PDF',()=>{
  expect(buildPartForAttachment(asset({kind:'other',originalName:'fictional.docx'}),[],ALL_CAPS,'fictional',true)).toMatchObject({type:'derived_text',source:'placeholder'});
 });
});
