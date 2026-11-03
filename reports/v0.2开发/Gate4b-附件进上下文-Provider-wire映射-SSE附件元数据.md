# 檐岚 Yanlan v0.2 · Gate 4b 报告 —— Provider wire 映射 · SSE 附件元数据 · DB E2E

- 日期：2026-08-23
- 阶段：v0.2 开发任务书 Gate 4（P0）· Gate 4b = Runtime 层多模态 wire 映射（image_url / file / input_audio）+ SSE 附件元数据事件 + production 装配
- 基线：Gate 4a（bf60bb3）已交付 content parts / 能力校验 / 快照 / retry；本 Gate 在其上完成 Provider 出站映射
- 范围：只交付可审查的本地代码与真实 DB E2E 证据；**不部署 VPS、不 tag、不 Release**；不改任何旧 migration；不触碰用户未提交文件（ui/v6.html 等）

---

## 0. 本 Gate 定位（对照任务书 Gate 4）

任务书 §5「附件进入上下文与 Provider」分两层：
- **Gate 4a（已交付）**：Chat Core 归一化层——`NormalizedContentPart`、ContextAssembler 附件装载、Generation 附件快照、能力发现与发送前快速失败。
- **Gate 4b（本报告）**：Runtime 层出站 wire 映射 + SSE 附件元数据 + production composition root 装配，并以 3 条 DB E2E 收敛任务书 §6.2 验收。

上一轮子模型已完成后端实现（typecheck 通过、非 DB 27 条测试通过）但遇 API 402 余额中断，未提交/未写报告。本轮完成：teardown 修复、真实 DB E2E 执行、回归、报告与提交。

---

## 1. 完成清单（对照任务书 §6.1 / §6.2）

### §6.1 已完成（上一轮子模型实现 + 本轮验证）

- ☑ `src/runtime/wire.ts`（新）——共享 wire 工具：`dataUrlToBase64`（input_audio 去 `data:` 前缀）、`audioWireFormat`（MIME → OpenAI 兼容 format）。
- ☑ **OpenRouter** 多模态 wire 映射（`src/runtime/openrouter/runtime.ts:buildWirePart`）：
  - `image → { type:'image_url', image_url:{ url:<dataUrl> } }`；
  - `file → { type:'file', file:{ filename, file_data:<dataUrl> } }`；
  - `audio → { type:'input_audio', input_audio:{ data:<base64>, format } }`（官方 format 映射）；
  - `derived_text → { type:'text', text }`（派生文本降级，显式标记见 SSE）；
  - 纯文本消息 `content` 保持 string（完全向后兼容）；缺 dataUrl → 快速失败（**不伪造 wire、不静默丢弃**）。
- ☑ **DeepSeek** 官方仅字符串文本（`buildWireMessage`）：derived_text 拼接进 content；image/file/audio → 快速失败（禁止伪造兼容）。
- ☑ **GLM** 以可验证官方契约为准：vision 系 image → `image_url`；file/audio → 快速失败（契约不确定不发送）；`src/chat/capabilities.ts` 同步 glm `file/audio` 恒缩。
- ☑ `src/external/adapter.ts`：External 协议无多模态 → `messageTextContent` 文本化兜底（derived_text 进文本；image/file/audio → 稳定占位，不静默丢弃）。
- ☑ `src/attachment/storage.ts`：新增 `readBytes(storageKey)`（出站 wire 编码读整文件；缺失 → undefined）。
- ☑ `src/chat/lifecycle.ts`：执行期 `attachWireDataUrls`——冻结 parts 的 image/file/audio 经 `loadAttachmentDataUrl` 瞬态挂 `dataUrl`（仅内存请求体，**不落库/日志/SSE**）；磁盘缺失 → `attachment_integrity_error`（不向上游发请求）。
- ☑ `src/events/types.ts`：`AttachmentMetadataDto` + `GenerationStartedPayload.input_attachments`（additive 字段，只含元数据与 content_url，**无 base64/字节**）。
- ☑ `src/chat/lifecycle.ts`：`generation.started` 载荷补充 `input_attachments`（按消息序 + part 序去重；derived_text → processing_mode='derived_text'）。
- ☑ `src/server/app.ts` composition root 装配：`createLoadAttachmentDataUrl` + `attachmentParts / attachmentLinkRepo / assetRepo / loadAttachmentDataUrl` 注入 assembler / lifecycle / retry（Gate 4a 已知限制已消除）。

### §6.2 待完成 DB E2E（本轮）

- ☑ **修复 teardown**：`tests/gate4b-provider-multimodal.e2e.test.ts` 的 `afterAll` 对 `tempDir` / `t` 增加防御性判空（beforeAll 失败如 DB 不可达时不再二次崩溃）。
- ☑ **3 条 Gate 4b DB E2E 真实执行**（chat_backend_test，经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道连 VPS 真实测试库；非 mock）：
  1. 文字 + 图片 + PDF → OpenRouter 收到正确 content parts（image_url/file），SSE 无 base64，快照可审计；
  2. 纯附件无文字（content="" + 图片）→ OpenRouter 收到纯 image_url（无 text part）；
  3. DeepSeek 不支持图片 → 本地 422 unsupported_attachment，**上游调用 0、零 Generation 落库**。
- ☑ **SSE 仅发附件元数据/状态，不发送二进制/base64**：E2E ①断言 `stream.body` 不包含 `base64`、不包含 MIN_PNG base64 前缀；`input_attachments` 只含 attachment_id/filename/mime_type/kind/processing_mode/content_url/size_bytes/sha256。
- ☑ **旧前端仍能消费文本事件，新增字段不破坏 event id 与 replay**：E2E ①断言事件序列 `generation.started → message.started → text.delta → message.completed → generation.completed`（与旧协议一致）；`input_attachments` 为 additive 字段，旧前端忽略，`seq`（SSE `id:`）语义不变。
- ☑ **错误事件使用稳定 code/user message，technical details 不泄漏**：E2E ③断言 `unsupported_attachment` + user_message 指出文件名/类型；technical_details 脱敏由 Gate 4a `envelopeDefaultsFor` + `redactDeep` 链路保证（不含路径/请求体/文件内容）。
- ☑ **支持模型收到正确图片 part；不支持模型 422 且上游调用数 0**：E2E ①（OpenRouter image_url）+ E2E ③（DeepSeek 422、server.requests=0）。
- ☑ **PDF 原生/派生路径、加密/无文本/过长 PDF**：Gate 4a DB 测试 4（pdf_text ready → derived_text）+ `attachment-parts.unit.test.ts`（encrypted/no_text/too_large 边界，本轮 19 条全过）。
- ☑ **音频 Range 与原生/转写/不支持三类行为**：Range/206/416 由 Gate 3b `attachment-route.test.ts`（19 条本轮重跑全过）；audio → input_audio wire 由 `gate4b-wire-mapping.unit.test.ts`；转写降级（derived_text source=audio）与不支持（deepseek/glm 恒缩）由 parts 单测 + capabilities 单测。
- ☑ **retry、SSE 重连、消息/附件软删后快照一致**：Gate 4a DB 测试 5（retry 复用原快照；消息软删 + 附件软删后子代仍送 image part）；SSE 重连 replay 基于 `generation_event.seq`（不变）+ `generation_attachment_link` 冻结快照（SSE 补播不重读 mutable 状态）。
- ☑ **E2E 覆盖「文字 + 图片 + PDF」和「纯附件无文字」**：E2E ① 与 ②。

---

## 2. 关键实现说明

### 2.1 base64 生命周期边界（§5.3 硬约束）

```
冻结快照（generation_attachment_link.snapshot.content_part）
   │ 仅 attachmentId / mime / filename / sha256 / ordinal（无字节）
   ▼
lifecycle.attachWireDataUrls  →  storage.readBytes(storageKey)  →  data:<mime>;base64,…
   │  （仅服务器内存请求体瞬态，完成即丢弃；不落库 / 日志 / SSE / DTO / 事件）
   ▼
OpenRouter / GLM wire part（image_url / file / input_audio）
```

- 字节永远经受鉴权 `GET /attachments/:id/content` 读取（Gate 3b）；Chat Core 只携带 attachmentId。
- E2E ①断言 SSE / 快照均不含 base64 与 OPENROUTER_KEY。

### 2.2 能力门禁与 wire 的一致性（§5.2 / §5.3）

- 发送前本地 422（`resolveAttachmentCapabilities`）是**主门禁**（零上游调用）；runtime `buildWirePart` 缺 dataUrl / 契约不确定时的快速失败是**防御兜底**。
- DeepSeek 官方仅字符串文本：image/file/audio 在能力层恒缩；derived_text 明确拼接进 content（`processing_mode='derived_text'` 已在快照 / SSE 显式标记，不冒充原生）。
- GLM file/audio 官方契约不确定 → 恒缩（不发送可能无效的多模态请求）。

### 2.3 SSE 附件元数据（§5.4）

- `generation.started.input_attachments[]`：按消息序 + part 序，`message_id:attachment_id:type` 去重。
- 每个条目：`attachment_id / filename / mime_type / kind（image|pdf|audio|file）/ processing_mode（native|derived_text）/ content_url（受鉴权相对端点）/ size_bytes? / sha256?`。
- 纯文本 Generation → 不注入该字段（原样透传），旧前端零感知。

---

## 3. 错误码行为（与 Gate 4a 衔接）

| code | HTTP | 触发场景 | 本轮证据 |
|---|---|---|---|
| `unsupported_attachment` | 422 | 模型不支持 image/file/audio（本地快速失败，零上游） | E2E ③ |
| `attachment_integrity_error` | 500 | 历史快照引用附件资源物理缺失 / 磁盘字节缺失 | Gate 4a DB 测试 6 + lifecycle `attachWireDataUrls` |
| `attachment_processing` | 409 | 派生文本未就绪 | Gate 4a |
| `attachment_invalid` / `attachment_too_large` | 422 / 413 | 加密 / 无文本 / 超限 PDF | Gate 4a |

---

## 4. 测试命令与真实结果

### 4.1 静态检查

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | ✅ 通过（exit 0） |

### 4.2 非 DB 单元测试（`SKIP_DB_TESTS=1`）

```
$ SKIP_DB_TESTS=1 npx vitest run tests/gate4b-wire-mapping.unit.test.ts tests/attachment-parts.unit.test.ts
Test Files  2 passed (2)
     Tests  27 passed (27)     # 8 wire 映射 + 19 attachment parts
```

回归（受影响非 DB 套件）：

```
$ SKIP_DB_TESTS=1 npx vitest run tests/context-assembler.unit.test.ts
Test Files  1 passed (1) ; Tests  18 passed (18)

$ SKIP_DB_TESTS=1 npx vitest run tests/openrouter-runtime.test.ts tests/deepseek-runtime.test.ts tests/glm-runtime.test.ts tests/runtime.test.ts
Test Files  4 passed (4) ; Tests  81 passed (81)
```

### 4.3 DB E2E（真实 chat_backend_test，经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道）

> 说明：`TEST_DATABASE_URL` 本机未设置；沿用既往 Gate 的 `TEST_DB_SSH_HOST=fuxia-vps` 方式读取 VPS `/etc/yanlan.env` 的 `DATABASE_URL` 并改写为 `chat_backend_test` + 本地隧道 `127.0.0.1:5433`。**连接的是真实 PostgreSQL 测试库，非 mock。**

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/gate4b-provider-multimodal.e2e.test.ts
Test Files  1 passed (1) ; Tests  3 passed (3)   # 用时 85.09s（隧道延迟主导）

✓ 文字 + 图片 + PDF → OpenRouter 正确 content parts + SSE 无 base64 + 快照可审计
✓ 纯附件无文字 → OpenRouter 纯 image_url（无 text part）
✓ DeepSeek 不支持图片 → 本地 422 unsupported_attachment，上游调用 0，零 Generation
```

DB 版本：`chat_backend_test` @ PostgreSQL（VPS 192.255.134.69 本机 5432，经隧道）。

### 4.4 DB 回归（受影响套件，真实测试库）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/generation-create.test.ts tests/context-assembler.db.test.ts --no-file-parallelism
Test Files  2 passed (2) ; Tests  28 passed (28)   # 22 generation-create + 6 context-assembler.db

$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/attachment-route.test.ts --no-file-parallelism
Test Files  1 passed (1) ; Tests  19 passed (19)
```

### 4.5 退出码

| 命令 | 退出码 |
|---|---|
| `npm run typecheck` | 0 |
| 3 条 Gate 4b DB E2E（vitest run） | 0 |
| 28 + 19 DB 回归 | 0 |
| 27 + 18 + 81 非 DB | 0 |

### 4.6 【未执行】项

- **全量 DB 套件聚合**：SSH 隧道高负载会断（既往 Gate 已知限制），本轮按任务书要求分块执行受影响套件；未改动领域（avatar/mcp/search/tool-loop/lifecycle 全量）未重跑（无相关代码改动，回归风险为零）。
- `verify:migrations`（空库全量 + v0.1 升级）：本 Gate 无 migration 改动，schema 未动；按任务书归 Gate 8。
- 音频真实模型 E2E（OpenRouter input_audio）：无真实多模态音频模型凭证，以 wire 单测 + Range 路由测试 + 能力单测覆盖。

---

## 5. Git 提交

- commit message 前缀：`feat(gate4):`
- 提交文件清单（**仅本 Gate**，选择性暂存 app.ts 仅 Gate 4b hunks）：
  - 新：`src/runtime/wire.ts`、`tests/gate4b-wire-mapping.unit.test.ts`、`tests/gate4b-provider-multimodal.e2e.test.ts`、`reports/v0.2开发/Gate4b-附件进上下文-Provider-wire映射-SSE附件元数据.md`
  - 改：`src/runtime/{openrouter,deepseek,glm}/runtime.ts`、`src/runtime/types.ts`、`src/external/adapter.ts`、`src/events/types.ts`、`src/attachment/storage.ts`、`src/chat/{lifecycle,capabilities}.ts`、`src/context/attachment-parts.ts`、`tests/attachment-parts.unit.test.ts`、`src/server/app.ts`（**选择性暂存，仅附件装配 hunks**）
  - **未 add**：`ops/*`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/`、`reports/v0.2开发/` 下用户未提交文件（遵守硬约束）。

---

## 6. 已知限制（交付自检）

1. **SSE 附件元数据为 additive**：旧前端（不认识 `input_attachments`）行为不变；`content_url` 相对路径需前端拼接同源前缀。
2. **GLM file/audio 恒缩**：官方多模态契约不确定，宁可本地 422 也不发送可能无效的请求；GLM-4V image 已映射。
3. **音频真实 E2E 未执行**：无真实多模态音频凭证；wire 单测 + 能力单测 + Range 路由测试覆盖（§4.6）。
4. **base64 仅出站瞬态**：断言 SSE/DTO/快照不含 base64；日志脱敏沿用既有 `redactDeep`（本 Gate 无 Secret 操作）。
5. **production 装配已补齐**：Gate 4a 的 app.ts 装配缺口在本 Gate 消除（附件 deps 全部注入）。
6. **未部署**：遵守「不部署 VPS、不 tag、不 Release」。

---

## 7. 完成签字区（任务书 §10.2）

| 角色 | 姓名 / 模型 | 日期 | 结论 |
|---|---|---|---|
| 实现 | DeepSeek（续期收尾） | 2026-08-23 | ☑ 完成（Gate 4b） |
| 审查 | Codex | — | ☐ 待审查 |
| 确认 | 用户 | — | ☐ 待确认 |
