import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GenerationCreateService,
  GenerationLifecycleService,
  GenerationRetryService,
  GenerationRunRegistry,
} from '../src/chat/index.js';
import {
  ContextAssembler,
  HistoryBuilder,
  TriggerSelector,
  buildPartsFromFrozenLinks,
} from '../src/context/index.js';
import { TransactionManager } from '../src/db/db.js';
import { AppError } from '../src/errors/AppError.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { responsesFetch } from '../src/runtime/openai-compatible/responses.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import type { NormalizedGenerateRequest, StreamResult } from '../src/runtime/types.js';
import { RuntimeRegistry, type ChatRuntime } from '../src/runtime/index.js';
import {
  CcSessionBindingRepository,
  ActorRepository,
  AgentProfileRepository,
  AttachmentAssetRepository,
  AttachmentDerivativeRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationAttachmentLinkRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageAttachmentRepository,
  MessageRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
  type ActorRow,
  type AttachmentAssetRow,
  type ConversationRow,
  type MessageRow,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { GenerationEventBus } from '../src/sse/live-bus.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * v0.2 Gate 4 §5.1/§5.2/§5.5 DB 集成测试（chat_backend_test）：
 * - ContextAssembler 读 message_attachment → 有序 content parts（图片 / PDF file / derived_text）；
 * - Generation 创建事务冻结附件快照（generation_attachment_link.snapshot.content_part）；
 * - 能力校验发送前失败（不支持 → unsupported_attachment，**零上游调用 / 零 Generation**）；
 * - retry 复用原 Generation 附件快照；消息软删 / 附件软删后历史快照一致；
 * - 生命周期执行：runtime 收到含附件 parts 的 NormalizedGenerateRequest（e2e）；
 * - 附件资源缺失 → attachment_integrity_error（不向上游发请求）。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

function fakeSlug(prefix: string): string {
  return `${prefix}-${ulid().toLowerCase()}`;
}

runIfDb('Gate 4a · 附件进上下文（chat_backend_test）', () => {
  let t: TestDb;
  let ownerUserId: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
    ownerUserId = (await new UserAccountRepository(t.db).create({
      username: 'gate4a-attachment-owner',
      passwordHash: 'test-only-hash',
    })).id;
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  // ── seed helpers ───────────────────────────────────────────────

  async function seedAgent(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  /** external runtime_config（capabilities 为模型附件能力快照，前端保存）。 */
  async function seedExternalRuntime(
    agentId: string,
    opts: { capabilities?: Record<string, unknown>; model?: string } = {},
  ): Promise<{ external: { id: string }; config: { id: string } }> {
    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl: 'http://127.0.0.1:9/mock',
      authTokenRef: 'mock-ext-token-ref',
      capabilities: {},
    });
    const config = await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: opts.model ?? 'mock',
      params: {},
      capabilities: opts.capabilities ?? {},
      externalRuntimeConfigId: external.id,
    });
    return { external, config };
  }

  async function userMsg(conversationId: string, content: string): Promise<MessageRow> {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
    });
  }

  async function seedAsset(
    opts: { kind?: AttachmentAssetRow['kind']; mimeType?: string; filename?: string; sha256?: string } = {},
  ): Promise<AttachmentAssetRow> {
    return new AttachmentAssetRepository(t.db).create({
      ownerUserId,
      storageKey: `test-${ulid().toLowerCase()}`,
      originalName: opts.filename ?? 'photo.png',
      mimeType: opts.mimeType ?? 'image/png',
      sizeBytes: 100,
      sha256: opts.sha256 ?? 'b'.repeat(64),
      kind: opts.kind ?? 'image',
      status: 'ready',
      metadata: { width: 10, height: 10 },
    });
  }

  /** 给消息绑定附件（message_attachment，ordinal 递增）。 */
  async function bindAttachments(messageId: string, assetIds: string[]): Promise<void> {
    const repo = new MessageAttachmentRepository(t.db);
    for (let i = 0; i < assetIds.length; i += 1) {
      await repo.create({
        messageId,
        attachmentId: assetIds[i]!,
        ordinal: i,
        role: 'user',
        createdAt: new Date(),
      });
    }
  }

  /** 造一条带附件消息（content 可为 '' 表示纯附件）。 */
  async function seedMessageWithAttachments(
    convId: string,
    content: string,
    assetIds: string[],
  ): Promise<MessageRow> {
    const m = await userMsg(convId, content);
    await bindAttachments(m.id, assetIds);
    return m;
  }

  /** 完整 seed 链：agent + profile + external runtime + conv + 带附件消息。 */
  async function seedChain(
    opts: {
      content?: string;
      assets?: Array<{ kind?: AttachmentAssetRow['kind']; mimeType?: string; filename?: string; sha256?: string }>;
      caps?: Record<string, unknown>;
      model?: string;
    } = {},
  ): Promise<{ agent: ActorRow; conv: ConversationRow; message: MessageRow; assets: AttachmentAssetRow[] }> {
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, { capabilities: opts.caps ?? {}, model: opts.model });
    const conv = await seedConversation(agent.id);
    const assets: AttachmentAssetRow[] = [];
    for (const a of opts.assets ?? []) assets.push(await seedAsset(a));
    const message = await seedMessageWithAttachments(conv.id, opts.content ?? '', assets.map((x) => x.id));
    return { agent, conv, message, assets };
  }

  // ── service factories（手工装配，注入 Gate 4a 附件 deps；不走 buildApp） ──

  function makeAssembler(loadPlainText?: (asset:AttachmentAssetRow)=>Promise<string|null>): ContextAssembler {
    return new ContextAssembler({
      agentProfile: new AgentProfileRepository(t.db),
      triggerSelector: new TriggerSelector({ messages: new MessageRepository(t.db) }),
      historyBuilder: new HistoryBuilder({
        generations: new GenerationRepository(t.db),
        links: new GenerationMessageLinkRepository(t.db),
        attachmentLinks: new GenerationAttachmentLinkRepository(t.db),
      }),
      attachmentParts: {
        loadPlainText,
        messageAttachments: new MessageAttachmentRepository(t.db),
        assets: new AttachmentAssetRepository(t.db),
        derivatives: new AttachmentDerivativeRepository(t.db),
      },
    });
  }

  function makeCreateService(opts: { cc?:boolean; executor?: (id: string) => void | Promise<void>;loadPlainText?:(asset:AttachmentAssetRow)=>Promise<string|null> } = {}): GenerationCreateService {
    return new GenerationCreateService({
      tx: new TransactionManager(t.db),
      ...(opts.cc ? {ccSessionBindingRepo:new CcSessionBindingRepository(t.db)} : {}),
      conversationRepo: new ConversationRepository(t.db),
      generationRepo: new GenerationRepository(t.db),
      runtimeConfigRepo: new RuntimeConfigRepository(t.db),
      providerConnectionRepo: new ProviderConnectionRepository(t.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(t.db),
      providerModelRepo: new ProviderModelRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      assembler: makeAssembler(opts.loadPlainText),
      executor: opts.executor,
      log: { info: () => {}, warn: () => {} },
    });
  }

  function makeRetryService(): GenerationRetryService {
    return new GenerationRetryService({
      tx: new TransactionManager(t.db),
      generationRepo: new GenerationRepository(t.db),
      conversationRepo: new ConversationRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
      attachmentLinkRepo: new GenerationAttachmentLinkRepository(t.db),
      log: { info: () => {}, warn: () => {} },
    });
  }

  function makeLifecycleService(
    registry: RuntimeRegistry,
    opts: { assetRepo?: Pick<AttachmentAssetRepository, 'listByIds'>; loadAttachmentDataUrl?:(id:string)=>Promise<string> } = {},
  ): GenerationLifecycleService {
    return new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
      generationRepo: new GenerationRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry,
      secretStore: new InMemorySecretStore(KEY_B64),
      runRegistry: new GenerationRunRegistry(),
      attachmentLinkRepo: new GenerationAttachmentLinkRepository(t.db),
      assetRepo: opts.assetRepo ?? new AttachmentAssetRepository(t.db),
      loadAttachmentDataUrl: opts.loadAttachmentDataUrl,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
  }

  /** 捕获请求的 fake runtime（最小事件序列 → generation completed；减少 DB 轮次以适配隧道稳定性）。 */
  function makeCapturingRuntime(captured: NormalizedGenerateRequest[]): ChatRuntime {
    return {
      runtimeType: 'fake',
      async stream(req, deps): Promise<StreamResult> {
        captured.push(req);
        await deps.sink('generation.started', {
          generation_id: req.generationId,
          conversation_id: req.conversationId,
          agent_id: req.agentId,
          model: req.model,
          started_at: new Date().toISOString(),
        });
        await deps.sink('generation.completed', {
          generation_id: req.generationId,
          status: 'completed',
          message_ids: [],
          finished_at: new Date().toISOString(),
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, accuracy: 'official' },
        });
        return { status: 'completed', messageIds: [] };
      },
      async generate() {
        throw new Error('not used');
      },
      async abort() {
        return 'completed';
      },
      async status() {
        return { status: 'ok', service: 'fake' };
      },
      async usage() {
        return { accuracy: 'unavailable' };
      },
    };
  }

  // ── 用例 ──────────────────────────────────────────────────────
  it.each(['claude-opus-5-5','claude-sonnet-4-5-20250929'])('Claude P native images and frozen text reach lifecycle without saved capability edits: %s', async model => {
    const {agent,conv,message,assets}=await seedChain({content:'fictional file request',assets:[{kind:'image',filename:'fictional.png',mimeType:'image/png'},{kind:'other',filename:'fictional.html',mimeType:'text/html'},{kind:'pdf',filename:'unparsed.pdf',mimeType:'application/pdf'}]});
    const configs=new RuntimeConfigRepository(t.db), config=(await configs.findByAgent(agent.id))!;
    await configs.update(config.id,{model,params:{adapter:'claude-code'},capabilities:{}});
    const created=await makeCreateService({cc:true,loadPlainText:async asset=>asset.originalName.endsWith('.html')?'fictional immutable HTML <h1>cat</h1>':null}).create({conversationId:conv.id});
    const links=await new GenerationAttachmentLinkRepository(t.db).listByGeneration(created.generationId);
    expect(buildPartsFromFrozenLinks(links).get(message.id)).toMatchObject([{type:'image',attachmentId:assets[0]!.id},{type:'derived_text',source:'text_file',text:'fictional immutable HTML <h1>cat</h1>'},{type:'derived_text',source:'placeholder',filename:'unparsed.pdf'}]);
    const captured:NormalizedGenerateRequest[]=[];const registry=new RuntimeRegistry();registry.register('external',()=>makeCapturingRuntime(captured));
    const loadIds:string[]=[];
    await makeLifecycleService(registry,{loadAttachmentDataUrl:async id=>{loadIds.push(id);return 'data:image/png;base64,'+MIN_PNG.toString('base64');}}).run(created.generationId);
    expect(loadIds).toEqual([assets[0]!.id]);expect(captured[0]!.params).toMatchObject({adapter:'claude-code',cc_session:{mode:'new'}});
    expect(captured[0]!.messages.find(m=>m.isTrigger)?.parts?.[0]).toMatchObject({type:'image',dataUrl:expect.stringContaining('data:image/png;base64,')});
    const stored=await new GenerationRepository(t.db).findById(created.generationId);
    expect(stored?.status).toBe('completed');expect(JSON.stringify(stored)).not.toContain(MIN_PNG.toString('base64'));
    expect(JSON.stringify(links)).not.toContain('data:image');
    expect((await configs.findByAgent(agent.id))?.capabilities).toEqual({});
  });

  it.each(['chat-stream','chat-json','responses-json'])('compatible cached vision metadata reaches actual image wire: %s',async mode=>{
    const {agent,conv,message,assets}=await seedChain({content:'fictional image question',assets:[{kind:'image',filename:'fictional.png',mimeType:'image/png'}]});
    const connection=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'fictional-compatible',baseUrl:'https://fixture.example/v1',keyRef:'fixture-key',apiKeyCiphertext:Buffer.from('fictional-ciphertext'),enabled:1});
    const configs=new RuntimeConfigRepository(t.db),config=(await configs.findByAgent(agent.id))!,model='fixture-vision';
    await configs.update(config.id,{runtimeType:'openai-compatible',providerConnectionId:connection.id,externalRuntimeConfigId:null,model,capabilities:{}});
    await new ProviderModelRepository(t.db).upsertMany(connection.id,[{modelId:model,inputModalities:[],rawMetadata:{id:model,architecture:{input_modalities:['text','image']}}}],new Date());
    const created=await makeCreateService().create({conversationId:conv.id});
    const links=await new GenerationAttachmentLinkRepository(t.db).listByGeneration(created.generationId);
    expect(buildPartsFromFrozenLinks(links).get(message.id)).toMatchObject([{type:'image'}]);
    const wires:Record<string,unknown>[]=[],dataUrl='data:image/png;base64,'+MIN_PNG.toString('base64');
    const fetchImpl:typeof fetch=async(_url,init)=>{
      wires.push(JSON.parse(String(init?.body)));
      if(mode==='responses-json')return Response.json({id:'fixture-response',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'fictional visible answer'}]}],usage:{input_tokens:10,output_tokens:3}});
      const choice={index:0,finish_reason:'stop'};
      return mode==='chat-json'?Response.json({choices:[{...choice,message:{role:'assistant',content:'fictional visible answer'}}],usage:{prompt_tokens:10,completion_tokens:3}}):new Response('data: '+JSON.stringify({choices:[{...choice,delta:{content:'fictional visible answer'}}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    };
    const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional-only',model,params:{stream:mode==='chat-stream'},fetchImpl:mode==='responses-json'?responsesFetch(fetchImpl):fetchImpl,runtimeIdentity:'openai-compatible'}));
    await makeLifecycleService(registry,{loadAttachmentDataUrl:async id=>{expect(id).toBe(assets[0]!.id);return dataUrl;}}).run(created.generationId);
    expect((await new GenerationRepository(t.db).findById(created.generationId))?.status).toBe('completed');expect(wires).toHaveLength(1);
    const wire=wires[0]!;
    if(mode==='responses-json')expect(JSON.stringify(wire.input)).toContain('"type":"input_image","image_url":"'+dataUrl+'"');
    else expect((wire.messages as {role:string;content:unknown}[]).find(m=>m.role==='user')?.content).toContainEqual({type:'image_url',image_url:{url:dataUrl}});
    expect(JSON.stringify(links)).not.toContain('base64');
    const current=await new ProviderModelRepository(t.db).findByConnectionAndModel(connection.id,model);expect(current?.inputModalities).toEqual([]);
  });
  it.each(['unknown','text-only','wrong-model'])('compatible %s does not invent image support',async kind=>{
    const {agent,conv,message}=await seedChain({content:'fictional',assets:[{kind:'image',filename:'fixture.png'}]});
    const connection=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'fictional',baseUrl:'https://fixture.example/v1',keyRef:'fixture-key',apiKeyCiphertext:Buffer.from('fixture'),enabled:1});
    const configs=new RuntimeConfigRepository(t.db),config=(await configs.findByAgent(agent.id))!;
    await configs.update(config.id,{runtimeType:'openai-compatible',providerConnectionId:connection.id,externalRuntimeConfigId:null,model:'fixture-model',capabilities:{}});
    await new ProviderModelRepository(t.db).upsertMany(connection.id,[{modelId:'fixture-model',inputModalities:kind==='text-only'?['text']:[],rawMetadata:{id:kind==='wrong-model'?'other-model':'fixture-model',...(kind==='unknown'?{}:{architecture:{input_modalities:['text','image']}})}}],new Date());
    const gen=await makeCreateService().create({conversationId:conv.id});const links=await new GenerationAttachmentLinkRepository(t.db).listByGeneration(gen.generationId);
    expect(buildPartsFromFrozenLinks(links).get(message.id)).toMatchObject([{type:'derived_text',source:'placeholder',text:'fixture.png'}]);
  });

  it.each(['deepseek-flash','deepseek-v4-pro'])('API %s: native images only where supported, text extraction and binary/PDF placeholders freeze correctly',async model=>{
    const {agent,conv,message}=await seedChain({content:'fictional attachment request',assets:[{kind:'image',filename:'fictional.png'},{kind:'other',filename:'fictional.txt'},{kind:'pdf',filename:'fictional.pdf',mimeType:'application/pdf'},{kind:'other',filename:'fictional.docx'}]});
    const connection=await new ProviderConnectionRepository(t.db).create({provider:'deepseek',name:'fictional',baseUrl:'https://api.deepseek.com',keyRef:'deepseek:sk_fictional',apiKeyCiphertext:Buffer.from('fictional-ciphertext'),enabled:1});
    const configs=new RuntimeConfigRepository(t.db),config=(await configs.findByAgent(agent.id))!;
    await configs.update(config.id,{runtimeType:'deepseek',providerConnectionId:connection.id,externalRuntimeConfigId:null,model,capabilities:{}});
    const created=await makeCreateService({loadPlainText:async asset=>asset.originalName.endsWith('.txt')?'fictional extracted file':null}).create({conversationId:conv.id});
    const links=await new GenerationAttachmentLinkRepository(t.db).listByGeneration(created.generationId);
    const parts=buildPartsFromFrozenLinks(links).get(message.id)!;
    expect(parts).toHaveLength(4);
    expect(parts[0]).toMatchObject(model==='deepseek-flash'?{type:'image'}:{type:'derived_text',source:'placeholder'});
    expect(parts[1]).toMatchObject({type:'derived_text',source:'text_file',text:'fictional extracted file'});
    expect(parts[2]).toMatchObject({type:'derived_text',source:'placeholder'});
    expect(parts[3]).toMatchObject({type:'derived_text',source:'placeholder'});
    expect(JSON.stringify(links)).not.toContain('data:image');
  });


  it('e2e：一条消息同时有文字 + 图片 + PDF（支持模型）→ 有序 parts + attachment 快照冻结', async () => {
    const { conv, message, assets } = await seedChain({
      content: '看这两份资料',
      assets: [
        { kind: 'image', mimeType: 'image/png', filename: 'photo.png', sha256: 's1'.repeat(32) },
        { kind: 'pdf', mimeType: 'application/pdf', filename: 'doc.pdf', sha256: 's2'.repeat(32) },
      ],
      caps: { image: true, file: true },
    });
    const [img, pdf] = assets;
    const expectedParts = [
      { type: 'image', attachmentId: img!.id, mimeType: 'image/png', filename: 'photo.png', sha256: 's1'.repeat(32), sizeBytes: 100, metadata: { width: 10, height: 10 } },
      { type: 'file', attachmentId: pdf!.id, mimeType: 'application/pdf', filename: 'doc.pdf', sha256: 's2'.repeat(32), sizeBytes: 100, metadata: { width: 10, height: 10 } },
    ];

    // Generation 创建事务：ContextAssembler 读 message_attachment → 有序 parts（图片在前，PDF file 在后，
    // 按 ordinal），并冻结进 generation_attachment_link.snapshot.content_part（原样含 sha256/mime/ordinal）。
    const created = await makeCreateService().create({ conversationId: conv.id });
    const links = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(created.generationId);
    expect(links).toHaveLength(2);
    // buildPartsFromFrozenLinks 即生命周期重建请求 parts 的同一 helper（e2e：模型侧按同一快照收到 image/file）。
    const partsByMsg = buildPartsFromFrozenLinks(links);
    expect(partsByMsg.get(message.id)).toEqual(expectedParts);
    expect(links.map((l) => l.direction).every((d) => d === 'input')).toBe(true);
  });

  it('e2e：纯附件无文字（content="" + 图片）→ content 为空、parts 含 image，runtime 仍收到', async () => {
    const { conv, message, assets } = await seedChain({
      content: '',
      assets: [{ kind: 'image', mimeType: 'image/png', filename: 'photo.png' }],
      caps: { image: true },
    });
    const [img] = assets;

    const created = await makeCreateService().create({ conversationId: conv.id });
    const links = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(created.generationId);
    expect(links).toHaveLength(1);
    expect(links[0]!.snapshot).toMatchObject({ message_id: message.id, ordinal: 0 });
    expect(links[0]!.attachmentId).toBe(img!.id);

    const captured: NormalizedGenerateRequest[] = [];
    const registry = new RuntimeRegistry().register('external', () => makeCapturingRuntime(captured));
    await makeLifecycleService(registry).run(created.generationId);
    const sentMsg = captured[0]!.messages.find((m) => m.messageId === message.id)!;
    expect(sentMsg.content).toBe('');
    expect(sentMsg.parts).toMatchObject([{ type: 'image', attachmentId: img!.id }]);
  });

  it('不支持模型 → 本地 422 unsupported_attachment，上游调用 0、无 Generation 落库', async () => {
    const { conv } = await seedChain({
      content: '看图',
      assets: [{ kind: 'image', mimeType: 'image/png', filename: 'photo.png' }],
      caps: {}, // 未声明任何附件能力 → 未知按不支持
    });
    let upstreamCalls = 0;
    const service = makeCreateService({
      executor: async () => {
        upstreamCalls += 1;
      },
    });

    let caught: unknown;
    try {
      await service.create({ conversationId: conv.id });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('unsupported_attachment');
    expect((caught as AppError).userMessage).toContain('photo.png');
    expect((caught as AppError).userMessage).toContain('图片');
    expect(upstreamCalls).toBe(0);
    expect(await countRows(t.pool, 'generation')).toBe(0);
    expect(await countRows(t.pool, 'generation_attachment_link')).toBe(0);
  });

  it('PDF：不支持原生 file + pdf_text ready → derived_text 降级（processing_mode 显式标记）', async () => {
    const { conv, message, assets } = await seedChain({
      content: '读 PDF',
      assets: [{ kind: 'pdf', mimeType: 'application/pdf', filename: 'doc.pdf' }],
      caps: { image: false, file: false }, // 无原生 file
    });
    const [pdf] = assets;
    // 造 pdf_text 派生（ready + 文本）→ 走 derived_text 降级
    await new AttachmentDerivativeRepository(t.db).create({
      attachmentId: pdf!.id,
      kind: 'pdf_text',
      status: 'ready',
      textContent: 'PDF 提取的文本内容',
      metadata: { pages: 1 },
    });

    const assembled = await makeAssembler().assemble({
      agentId: conv.agentId,
      conversationId: conv.id,
      attachmentCapabilities: { image: false, file: false, audio: false },
      model: 'text-model',
    });
    const triggerMsg = assembled.messages.find((m) => m.messageId === message.id)!;
    expect(triggerMsg.parts).toMatchObject([
      {
        type: 'derived_text',
        source: 'pdf',
        text: 'PDF 提取的文本内容',
        processing_mode: 'derived_text',
      },
    ]);
  });

  it('retry 复用原 Generation 附件快照；消息软删 + 附件软删后历史快照与最终内容一致', async () => {
    const { conv, message, assets } = await seedChain({
      content: '看图',
      assets: [{ kind: 'image', mimeType: 'image/png', filename: 'photo.png', sha256: 's1'.repeat(32) }],
      caps: { image: true },
    });
    const [img] = assets;

    const createService = makeCreateService();
    const parent = await createService.create({ conversationId: conv.id });
    await new GenerationRepository(t.db).updateStatus(parent.generationId, 'completed');
    const parentLinks = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(parent.generationId);
    expect(parentLinks).toHaveLength(1);

    // 消息软删 + 附件软删（历史保留；被 Generation 引用 → 只软删）。
    await new MessageRepository(t.db).softDelete(message.id);
    await new AttachmentAssetRepository(t.db).softDelete(img!.id);

    // retry → 子代复制同一附件快照（不重读当前消息 / 最新派生）。
    const child = await makeRetryService().retry({ generationId: parent.generationId });
    const childLinks = await new GenerationAttachmentLinkRepository(t.db).listByGeneration(child.generationId);
    expect(childLinks).toHaveLength(1);
    expect(childLinks[0]!.attachmentId).toBe(img!.id);
    expect(childLinks[0]!.snapshot).toEqual(parentLinks[0]!.snapshot);

    // 子代生命周期执行：即使消息/附件已软删，冻结快照仍把 image part 交给 runtime（附件软删不改写历史快照）。
    const captured: NormalizedGenerateRequest[] = [];
    const registry = new RuntimeRegistry().register('external', () => makeCapturingRuntime(captured));
    await makeLifecycleService(registry).run(child.generationId);
    const sentMsg = captured[0]!.messages.find((m) => m.messageId === message.id)!;
    expect(sentMsg.parts).toMatchObject([{ type: 'image', attachmentId: img!.id }]);
    expect((await new GenerationRepository(t.db).findById(child.generationId))!.status).toBe('completed');
  });

  it('附件资源物理缺失（快照引用悬空）→ attachment_integrity_error，不向上游发请求', async () => {
    const { conv, assets } = await seedChain({
      content: '看图',
      assets: [{ kind: 'image', mimeType: 'image/png', filename: 'photo.png' }],
      caps: { image: true },
    });
    const [img] = assets;

    const created = await makeCreateService().create({ conversationId: conv.id });
    // 注入"资源不存在"的 assetRepo（模拟磁盘/行物理缺失；FK restrict 正常路径不会发生）。
    const captured: NormalizedGenerateRequest[] = [];
    const registry = new RuntimeRegistry().register('external', () => makeCapturingRuntime(captured));
    const lifecycle = makeLifecycleService(registry, {
      assetRepo: {
        listByIds: async (ids: string[]) => ids.filter((id) => id !== img!.id).map((id) => ({ id })) as never,
      },
    });
    await lifecycle.run(created.generationId);

    expect(captured).toHaveLength(0); // runtime 未被调用 → 未向上游发请求
    const gen = await new GenerationRepository(t.db).findById(created.generationId);
    expect(gen!.status).toBe('failed');
    expect(gen!.errorCode).toBe('attachment_integrity_error');
  });

  it('事务回滚：attachment link 写入失败 → generation + message links 整体回滚（无脏数据）', async () => {
    const { conv } = await seedChain({
      content: '看图',
      assets: [{ kind: 'image', mimeType: 'image/png', filename: 'photo.png' }],
      caps: { image: true },
    });

    const service = new GenerationCreateService({
      tx: new TransactionManager(t.db),
      conversationRepo: new ConversationRepository(t.db),
      generationRepo: new GenerationRepository(t.db),
      runtimeConfigRepo: new RuntimeConfigRepository(t.db),
      providerConnectionRepo: new ProviderConnectionRepository(t.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(t.db),
      providerModelRepo: new ProviderModelRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      assembler: makeAssembler(),
      attachmentLinkRepoFactory: () => ({
        create: async () => {
          throw new Error('attachment link write failed (test injection)');
        },
      }),
      log: { info: () => {}, warn: () => {} },
    });

    await expect(service.create({ conversationId: conv.id })).rejects.toThrow('attachment link write failed');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    expect(await countRows(t.pool, 'generation_message_link')).toBe(0);
    expect(await countRows(t.pool, 'generation_attachment_link')).toBe(0);
  });
});
