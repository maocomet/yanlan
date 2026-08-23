/**
 * v0.2 Gate 4b §5.3 · Runtime 出站 wire 映射单元测试（无 DB / 无真实网络）。
 *
 * 覆盖各 Provider adapter 对归一化 `NormalizedContentPart` 的官方 wire 映射：
 * - OpenRouter：image → `image_url`、file → `file`（filename + file_data data URL）、
 *   audio → `input_audio`（raw base64 + 官方 format）、derived_text → text part；
 *   纯文本消息 content 保持 string（向后兼容）；缺 dataUrl → 快速失败（不伪造 wire）；
 * - DeepSeek：官方仅字符串文本——derived_text 拼接进 content；image/file/audio → 快速失败；
 * - GLM：vision 系 image → `image_url`；file/audio → 快速失败（契约不确定不发送）。
 * base64 仅出现在**出站请求体**（捕获断言），不落库 / 日志 / SSE。
 */
import { describe, expect, it } from 'vitest';
import { DeepSeekRuntime } from '../src/runtime/deepseek/runtime.js';
import { ChatRuntimeError } from '../src/runtime/errors.js';
import { GlmRuntime } from '../src/runtime/glm/runtime.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import type { NormalizedContentPart, NormalizedGenerateRequest } from '../src/runtime/types.js';

const API_KEY = 'sk-gate4b-unit-fake';

type AnyRuntime = OpenRouterRuntime | DeepSeekRuntime | GlmRuntime;

/** 构造带 parts 的请求（image/file/audio 携带 dataUrl——生命周期出站前瞬态填充的真实形态）。 */
function makePartRequest(messages: Array<{ content: string; parts: NormalizedContentPart[] }>): NormalizedGenerateRequest {
  return {
    generationId: 'gen_4b',
    conversationId: 'conv_4b',
    agentId: 'agent_4b',
    model: 'fake-model',
    systemPrompt: '你是檐岚。',
    messages: messages.map((m) => ({ messageId: 'msg_4b', role: 'user', content: m.content, parts: m.parts, isTrigger: true })),
  };
}

/** 运行 generate()（stream:false）并捕获请求体；fetchImpl 注入 runtime（不访问真实网络）。 */
async function capturedBody(
  make: (fetchImpl: typeof fetch) => AnyRuntime,
  req: NormalizedGenerateRequest,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  const fetchImpl = async (_url: unknown, init?: { body?: string }) => {
    body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-4b',
        object: 'chat.completion',
        created: 1,
        model: 'fake-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const runtime = make(fetchImpl);
  await runtime.generate(req);
  return body!;
}

const makeOpenRouter: (f: typeof fetch) => AnyRuntime = (f) =>
  new OpenRouterRuntime({ apiKey: API_KEY, baseUrl: 'http://fake/api/v1', model: 'fake-model', fetchImpl: f });
const makeDeepSeek: (f: typeof fetch) => AnyRuntime = (f) =>
  new DeepSeekRuntime({ apiKey: API_KEY, baseUrl: 'http://fake', model: 'fake-model', fetchImpl: f });
const makeGlm: (f: typeof fetch) => AnyRuntime = (f) =>
  new GlmRuntime({ apiKey: API_KEY, baseUrl: 'http://fake/api/paas/v4', model: 'fake-model', fetchImpl: f });

describe('Gate 4b · Runtime 出站 wire 映射', () => {
  it('OpenRouter：image → image_url；file → file(file_data)；audio → input_audio；derived_text → text part', async () => {
    const body = await capturedBody(makeOpenRouter, {
      ...makePartRequest([
        {
          content: '附件如下',
          parts: [
            { type: 'derived_text', attachmentId: 'att_pdf', source: 'pdf', text: 'PDF 提取文本', processing_mode: 'derived_text', filename: 'doc.pdf' },
            { type: 'image', attachmentId: 'att_img', mimeType: 'image/png', filename: 'photo.png', dataUrl: 'data:image/png;base64,aW1n' },
            { type: 'file', attachmentId: 'att_file', mimeType: 'application/pdf', filename: 'report.pdf', dataUrl: 'data:application/pdf;base64,ZmlsZQ==' },
            { type: 'audio', attachmentId: 'att_audio', mimeType: 'audio/wav', filename: 'voice.wav', dataUrl: 'data:audio/wav;base64,YXVkaW8=' },
          ],
        },
      ]),
      model: 'openai/gpt-4o',
    });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const user = messages.find((m) => m.role === 'user')!;
    expect(user.content).toEqual([
      { type: 'text', text: '附件如下' },
      { type: 'text', text: 'PDF 提取文本' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } },
      { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,ZmlsZQ==' } },
      { type: 'input_audio', input_audio: { data: 'YXVkaW8=', format: 'wav' } },
    ]);
  });

  it('OpenRouter：纯附件无文字（content="" + 图片）→ 只发 image_url，**无 text part**', async () => {
    const body = await capturedBody(makeOpenRouter, {
      ...makePartRequest([
        { content: '', parts: [{ type: 'image', attachmentId: 'att_img', mimeType: 'image/png', filename: 'photo.png', dataUrl: 'data:image/png;base64,aW1n' }] },
      ]),
      model: 'openai/gpt-4o',
    });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const user = messages.find((m) => m.role === 'user')!;
    expect(user.content).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } }]);
  });

  it('OpenRouter：纯文本消息 content 保持 string（向后兼容，无 content parts 数组）', async () => {
    const body = await capturedBody(makeOpenRouter, {
      generationId: 'gen_4b',
      conversationId: 'conv_4b',
      agentId: 'agent_4b',
      model: 'fake-model',
      systemPrompt: '你是檐岚。',
      messages: [{ messageId: 'msg_4b', role: 'user', content: '纯文本', isTrigger: true }],
    });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.find((m) => m.role === 'user')!.content).toBe('纯文本');
  });

  it('OpenRouter：image 缺 dataUrl → 快速失败（不伪造 wire、不静默丢弃）', async () => {
    const req = makePartRequest([
      { content: '', parts: [{ type: 'image', attachmentId: 'att_img', mimeType: 'image/png', filename: 'photo.png' }] },
    ]);
    await expect(capturedBody(makeOpenRouter, req)).rejects.toBeInstanceOf(ChatRuntimeError);
  });

  it('DeepSeek：官方仅字符串文本——derived_text 拼接进 content（明确走派生文本）', async () => {
    const body = await capturedBody(makeDeepSeek, {
      ...makePartRequest([
        {
          content: '读 PDF',
          parts: [{ type: 'derived_text', attachmentId: 'att_pdf', source: 'pdf', text: 'PDF 提取文本', processing_mode: 'derived_text', filename: 'doc.pdf' }],
        },
      ]),
      model: 'deepseek-chat',
    });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.find((m) => m.role === 'user')!.content).toBe('读 PDF\nPDF 提取文本');
  });

  it('DeepSeek：image → 快速失败（禁止伪造兼容）', async () => {
    const req = makePartRequest([
      { content: '', parts: [{ type: 'image', attachmentId: 'att_img', mimeType: 'image/png', filename: 'photo.png', dataUrl: 'data:image/png;base64,aW1n' }] },
    ]);
    await expect(capturedBody(makeDeepSeek, req)).rejects.toBeInstanceOf(ChatRuntimeError);
  });

  it('GLM：vision 系 image → image_url（可验证官方契约）', async () => {
    const body = await capturedBody(makeGlm, {
      ...makePartRequest([
        { content: '这是什么', parts: [{ type: 'image', attachmentId: 'att_img', mimeType: 'image/png', filename: 'photo.png', dataUrl: 'data:image/png;base64,aW1n' }] },
      ]),
      model: 'glm-4v',
    });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.find((m) => m.role === 'user')!.content).toEqual([
      { type: 'text', text: '这是什么' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1n' } },
    ]);
  });

  it('GLM：file → 快速失败（file 多模态契约不确定，不发送可能无效的请求）', async () => {
    const req = makePartRequest([
      { content: '', parts: [{ type: 'file', attachmentId: 'att_pdf', mimeType: 'application/pdf', filename: 'doc.pdf', dataUrl: 'data:application/pdf;base64,ZmlsZQ==' }] },
    ]);
    await expect(capturedBody(makeGlm, req)).rejects.toBeInstanceOf(ChatRuntimeError);
  });
});
