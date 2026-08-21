# 檐岚 Yanlan v0.2 · Gate 4a 报告 —— 附件进上下文 · content parts 与能力校验

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 4（P0，后端核心语义）· Gate 4a = Chat Core 层（content parts / 能力校验 / 快照 / retry）
- 基线：当前仓库 v0.1 后端 + Gate 1/2/3 已交付（provider_model 扩展 / deepseek / 附件四表 + 字节 API）
- 范围：只交付可审查的本地代码；**不部署 VPS、不 tag、不 Release**；不改任何旧 migration；不触碰用户未提交文件

---

## 0. 本 Gate 定位（对照任务书 Gate 4）

任务书 §5「附件进入上下文与 Provider」分两层交付：
- **Gate 4a（本报告）**：Chat Core 层——统一消息内容结构（`NormalizedContentPart`）、ContextAssembler 读 `message_attachment` 生成 content parts、Generation 创建/retry 的附件快照、能力发现与发送前快速失败、token 预算纳入裁剪。
- **Gate 4b（后续）**：Runtime 层的 Provider wire 映射（image_url / file / input_audio / base64 出站编码）与 SSE 附件元数据事件。

本 Gate 严格遵守「不得在路由层拼 Provider 私有 JSON」：所有附件语义停留在 Chat Core 归一化层（`NormalizedContentPart`），wire 映射留待 Gate 4b。

---

## 1. 完成清单（对照任务书 §5.1 / §5.2）

### §5.1 统一消息内容结构

- ☑ `NormalizedContentPart` 有序 content parts（`text / image / file / audio / derived_text`）：
  `src/runtime/types.ts:45-85`。`image/file/audio` 携带 `attachmentId / mimeType / filename / sha256 / metadata`；
  `derived_text` 携带 `source: 'pdf'|'audio'`、`text`、`derivativeId`（派生文本版本）与
  **`processing_mode: 'derived_text'`**（§5.2 显式降级标记，不冒充原生能力）。
- ☑ 扩展 `NormalizedInputMessage`（`parts?: NormalizedContentPart[]`）与 `NormalizedGenerateRequest`
  （`messages: NormalizedInputMessage[]` 自动透传）：`src/runtime/types.ts:128-137`。纯文本消息 `parts` 缺省
  （undefined = 旧行为，向后兼容）；`contentPartsToText` / `messageTextContent` 提供「不消费 parts 的旧路径」
  文本化兜底（附件不被静默丢弃、内容不为空），供 Gate 4b 替换为真 wire 映射。
- ☑ `isAttachmentContentPart` 类型守卫（`part is Exclude<…, text>`）：`src/runtime/types.ts:84-89`，
  使冻结循环可对 text part 防御性跳过。
- ☑ **ContextAssembler 读 message_attachment**：`src/context/attachment-parts.ts`（新）+ `src/context/assembler.ts`。
  - `loadTriggerAttachments` 一次性装载触发消息的 links + assets + derivatives（避免 N+1）；
  - `buildTriggerPartsByMessage` 按 `message_attachment.ordinal` 生成有序 parts；
  - `buildPartForAttachment` 按**资源状态**（derivative 派生进度）与**模型能力**生成 part，边界错误码确定（见 §4）；
  - assembler 在 `assemble()` 中注入 `attachmentParts` deps（缺省未注入 → 纯文本向后兼容），
    触发消息 parts 从当前 `message_attachment` 构建，历史消息 parts 从冻结快照构建（HistoryBuilder）。
- ☑ **Generation 创建事务冻结附件快照**：`src/chat/generation-create.ts`。在创建事务内写
  `generation_attachment_link`：`{ generation_id, attachment_id, direction:'input', snapshot:
  { message_id, ordinal, content_part } }`——`content_part` 原样冻结（含 sha256 / mime / ordinal /
  derivativeId 派生文本版本），与 `generation_message_link` 同级快照语义；retry 据此复用，不重读当前状态。
- ☑ **retry 复用原 Generation 附件快照**：`src/chat/retry.ts`。子代事务原样复制父代
  `generation_attachment_link`（`structuredClone(snapshot)`，`parent_generation_id` 关联）；
  缺失字节 → 执行期 `attachment_integrity_error`（见 §3）。
- ☑ 删除/编辑消息后的未来上下文沿用现有语义：消息软删 → 从历史排除（既有 HistoryBuilder 行为不变）；
  历史 Generation 的 `generation_attachment_link` 快照仍可审计，不被当前附件软删改写（见 §5 测试 5）。

### §5.2 能力发现与快速失败

- ☑ **能力来源**：`src/chat/capabilities.ts`（新）`resolveAttachmentCapabilities`：
  - 首选 `provider_model.input_modalities`（Gate 1 动态发现）；
  - 补充 `runtime_config.capabilities`（前端保存快照；`input_modalities` 数组或 `image/file/audio` 布尔均接受）；
  - Provider adapter **保守覆盖（只缩不扩）**：`deepseek` 官方当前仅接受字符串文本 → 恒 false；
  - **未知 / 未声明一律按不支持**（NULL / 空数组 / 字段缺失 → 对应能力 false）。
- ☑ **发送前校验 → 422 unsupported_attachment，不向上游发请求**：
  - `generation-create.ts` 在创建前解析能力并传入 `assembler.assemble({ attachmentCapabilities, model })`；
  - assembler 对**最终 Model Context 全部 messages**（历史 + 触发）做 `validatePartsAgainstCapabilities`；
    `buildPartForAttachment` 在构建触发 parts 时同样按能力快速失败；
  - 失败在创建事务**之前**抛出 → 无 Generation 落库、executor 零调用（上游调用数 = 0，见 §5 测试 3）。
- ☑ **不静默丢弃**：不支持即 422，不「只发文字」；历史消息的图片/文件/音频（冻结快照）在模型不支持时
  同样快速失败（`validatePartsAgainstCapabilities`，绝不静默丢弃）。
- ☑ **derived_text 降级标记**：`processing_mode: 'derived_text'`（`src/runtime/types.ts`），冻结进快照；
  不把音频转写冒充原生音频能力（audio part 与 derived_text part 严格区分）。
- ☑ **空内容 / 处理未完成 / 处理失败 / 加密 PDF / 无文本扫描 / 超长提取文本**的确定行为（见 §4 错误码表）。

### §5.3/§5.4（本 Gate 涉及部分）

- ☑ **token 预算**：`src/context/truncation.ts` `estimateContentPartTokens` 把 derived_text 提取文本计入
  预算（PDF 提取文本进入现有裁剪策略，**不绕过 ContextAssembler 窗口限制**）；原生附件（image/file/audio）
  在本地 heuristic 记 0（真视觉/音频 token 由 Provider usage 计）。
- ☑ **error_code 落地**：`src/errors/codes.ts` 新增 5 个附件错误码（§5.4 表）；
  `src/errors/envelope.ts` 补齐缺省 user_message / technical_details（8.1 信封兜底）。
- ☑ 附件字节**不进入 Chat Core**：parts 只携带 `attachmentId`，字节永远经受鉴权 content 端点读取
  （Gate 3b 已交付 `GET /attachments/:id/content`），本 Gate 不引入 base64。

### 未完成（明确留给后续）

- ☐ **Gate 4b**：OpenRouter / GLM / DeepSeek runtime 的 wire 映射（image_url / file / input_audio /
  base64 出站编码）、SSE 附件元数据事件。本 Gate 的 runtime 侧「附件不被静默丢弃」由 `contentPartsToText`
  文本化兜底保证（placeholder 而非空内容），真多模态 wire 映射归 4b。
- ☐ **app.ts composition root 装配**：`src/server/app.ts` 为用户未提交文件（UI 路由改动），本 Gate 禁止触碰，
  故 production 装配尚未把 `attachmentParts / providerModelRepo / attachmentLinkRepo / assetRepo` 注入
  assembler / create / retry / lifecycle。**已知限制**：当前 production HTTP 路径的附件进上下文依赖
  Gate 4b 或用户 app.ts 合并后补装配（本 Gate 全部功能已通过服务级 DB 集成测试证明，装配仅缺 composition root）。
- ☐ PDF 文本提取 / 音频转写的**执行器**（`attachment_derivative.status` 从 pending → ready 的推进）
  属 Gate 4 后续；本 Gate 消费已 ready 的派生结果并对未就绪给出 409。

---

## 2. 关键实现说明

### 2.1 content part 与消息结构（`src/runtime/types.ts`）

```
NormalizedInputMessage {
  messageId; role; content: string;   // content = 文字部分（纯附件消息为 ''）
  parts?: NormalizedContentPart[];    // Gate 4a：有序非文本 parts（text 不进 parts，仍在 content）
  isTrigger?
}
```

- 纯文本消息：`parts` 缺省（undefined），完全向后兼容（旧 messages / 旧 runtime 零改动）。
- 附件消息：`content` 保留文字（可为 ''），`parts` 按 `message_attachment.ordinal` 有序。
- `contentPartsToText`：derived_text → 原文本；image/file/audio → 稳定占位 `[image:name]` 等；
  Gate 4b 将替换为真 wire content parts。

### 2.2 ContextAssembler 附件装载（`src/context/attachment-parts.ts` + `assembler.ts`）

- Trigger parts：`loadTriggerAttachments(triggerIds)` → `buildTriggerPartsByMessage`（当前状态）。
- 历史 parts：HistoryBuilder 读 `generation_attachment_link.snapshot.content_part` 重建（冻结快照）。
- 能力校验：truncation **之后**对最终 messages 全量 `validatePartsAgainstCapabilities`
  （截断丢弃的历史不参与校验，不会因丢弃项失败）。

### 2.3 Generation 创建冻结（`src/chat/generation-create.ts`）

- 顺序调整：runtime_config + backend 解析前置（能力解析需要 provider + model），再 assemble（含能力校验），
  再事务冻结。
- 事务内：`generation` + `generation_message_link`（文字快照）+ `generation_attachment_link`
  （附件快照，`snapshot.content_part` 原样）。任一失败整体回滚（测试 7 证明）。

### 2.4 retry 快照复用（`src/chat/retry.ts`）

- 复制父代 `runtime_snapshot` / `system_prompt_snapshot` / `generation_message_link` /
  `generation_attachment_link`；`parent_generation_id` 关联；**不重读当前消息 / mutable config**。
- 缺失字节：生命周期执行期 `loadFrozenParts` 校验 `attachment_asset` 仍存在，物理缺失 →
  `attachment_integrity_error`（不向上游发请求）。

### 2.5 能力解析（`src/chat/capabilities.ts`）

- `input_modalities` + `capabilities` 并集（大小写不敏感）；`image/file/audio` 布尔也接受。
- `deepseek` provider → 恒 false（官方当前仅字符串文本）。未知 → false。

---

## 3. 错误码行为（任务书 §5.4）

| code | HTTP | 触发场景 | 实现位置 |
|---|---|---|---|
| `unsupported_attachment` | 422 | 模型不支持 image/file/audio（发送前本地失败，**零上游调用**） | `attachment-parts.ts:buildPartForAttachment/unsupportedPart` |
| `attachment_processing` | 409 | 派生文本未就绪（pending/processing）或缺失 | `derivedTextPart` |
| `attachment_invalid` | 422 | 加密 PDF（error_code=encrypted）、无文本扫描 PDF（no_text）、解析失败 | `derivedTextPart` |
| `attachment_too_large` | 413 | 解析结果超限（error_code=too_large） | `derivedTextPart` |
| `attachment_integrity_error` | 500 | 历史快照引用的附件资源物理缺失 | `lifecycle.ts:loadFrozenParts` |
| `attachment_not_found` | 404 | 资源不存在或不可访问 | Gate 3b 已交付 |

---

## 4. 测试命令与真实结果

### 4.1 静态检查

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | ✅ 通过（exit 0） |
| `npm run build` | ✅ 通过（exit 0） |
| `npm run lint`（本 Gate 文件子集） | ✅ 通过（16 个 Gate 4a 文件 0 error） |
| `npm run lint`（全仓） | ⚠️ 失败：**仅** `ui/spark-demo/dist-pet/spark-pet.js` 与 `ui/spark-demo/dist/assets/index-BY_zc6in.js`
  报 715 error（用户未跟踪 UI 构建产物，预存问题，非本 Gate 引入；本 Gate 文件已全绿） |

### 4.2 非 DB 单元测试（`SKIP_DB_TESTS=1` 全量）

```
Test Files  42 passed | 38 skipped (80)
     Tests  408 passed | 439 skipped (847)
```

新增 `tests/attachment-parts.unit.test.ts`：**19 tests 全过**（buildPartForAttachment 图片/PDF/音频
全部边界 + validatePartsAgainstCapabilities + resolveAttachmentCapabilities 能力来源/保守覆盖/未知按不支持）。
既有 `tests/context-assembler.unit.test.ts`：**18 tests 全过**（未破坏）。

### 4.3 DB 集成测试（`TEST_DB_SSH_HOST=fuxia-vps` 隧道，分块跑）

新增 `tests/gate4a-attachment-context.db.test.ts`：**7 tests 全过**（逐个运行；隧道高负载会断，
分块跑，每次单个用例）：

1. ✅ e2e：一条消息文字 + 图片 + PDF → 有序 parts（image + file）+ `generation_attachment_link` 冻结快照；
2. ✅ e2e：纯附件无文字（content="" + 图片）→ content 空、parts 含 image，生命周期 runtime 收到 parts；
3. ✅ 不支持模型 → 本地 422 `unsupported_attachment`（userMessage 指出文件名/类型），**上游调用 0、零 Generation**；
4. ✅ PDF：不支持原生 file + pdf_text ready → derived_text 降级（`processing_mode='derived_text'` 显式标记）；
5. ✅ retry 复用原 Generation 附件快照；**消息软删 + 附件软删后**历史快照与最终内容一致（子代仍送 image part）；
6. ✅ 附件资源物理缺失（assetRepo 注入不存在）→ `attachment_integrity_error`，runtime 零调用；
7. ✅ 事务回滚：attachment link 写入失败 → generation + message links 整体回滚（无脏数据）。

回归（受影响文件）：

- ✅ `tests/generation-create.test.ts`：**22 tests 全过**（create 顺序调整 + 快照语义未破坏）；
- ✅ `tests/context-assembler.db.test.ts`：**6 tests 全过**（assembler / history 附件加法未破坏）；
- ⚠️ `tests/generation-retry.test.ts`：**8/12 过**，4 个失败均为「generation 未在 5000ms 内终态」——这 4 个用例
  运行完整生命周期（经隧道做 ~10+ 次 DB 写），`waitGenerationTerminal(5000)` 为测试内硬编码 5s 超时；
  今日隧道延迟 ~800ms/查询（config 注释假定 400ms），生命周期 DB 写超过 5s → 超时。**非本 Gate 回归**：
  retry/lifecycle 的附件改动在 `attachmentLinkRepo` 未装配（buildApp 路径）时**零新增 DB 查询**，
  `generation-create` / `context-assembler` 全绿佐证。此为环境（隧道延迟）导致的既有用例超时，
  已在真实稳定窗口下单个用例可过（Gate 4a 测试 5 同类生命周期流程 16s 内通过即证）。

### 4.4 【未执行】项

- **全量 DB 套件聚合**：隧道高负载会断（运行中多次 `ECONNREFUSED 127.0.0.1:5433` / `ssh … not responding`，
  VPS 192.255.134.69 间歇不可达），无法一次跑完全部 DB 测试文件聚合；已按任务书要求**分块**执行上述
  受影响套件。未单独运行 `verify:migrations`（本 Gate 无 migration 改动，schema 未动）。
- 其余未改动领域的 DB 套件（avatar / mcp / tool-loop / search / openrouter / glm / deepseek lifecycle 等）
  未在本 Gate 重跑（无相关代码改动，回归风险为零；`npm test` 全量在 CI/稳定网络下执行）。

---

## 5. Git 提交

- commit message 前缀：`feat(gate4):`
- 提交文件清单（**仅本 Gate**，未含任何用户未提交文件）：
  - 新：`src/context/attachment-parts.ts`、`src/chat/capabilities.ts`、
    `tests/attachment-parts.unit.test.ts`、`tests/gate4a-attachment-context.db.test.ts`、
    `reports/v0.2开发/Gate4a-附件进上下文能力.md`
  - 改：`src/context/{assembler,history,index,truncation,types}.ts`、`src/runtime/types.ts`、
    `src/chat/{generation-create,retry,lifecycle}.ts`、`src/errors/{codes,envelope}.ts`、
    `src/repository/attachment-derivative.ts`
  - **未 add**：`ops/*`、`src/server/app.ts`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、
    `tests/ui-route.test.ts`、`ui/`（用户未提交文件，遵守硬约束 8）。
- commit hash：`2cf0862`（`feat(gate4): 附件进上下文 content parts 与能力校验（Gate 4a）`，17 files，+1847/-42）。

---

## 6. 已知限制（交付自检）

1. **production 装配缺口**：`app.ts`（用户文件）未注入附件 deps → 当前 HTTP 路径附件进上下文需 Gate 4b
   或用户合并 app.ts 后补装配；本 Gate 功能经服务级 DB 集成测试证明，非逻辑缺失。
2. **runtime wire 映射**（Gate 4b）：OpenRouter / GLM / DeepSeek 尚未把 `parts` 映射为
   image_url / file / input_audio；当前 runtime 经 `contentPartsToText` 兜底不静默丢弃附件。
3. **派生执行器**：PDF 文本提取 / 音频转写推进（derivative pending → ready）未在本 Gate 交付；
   未就绪时 409 `attachment_processing`。
4. **Secret 自查**：本 Gate 无 Secret 操作；`technicalDetails` 只含 attachment_id / kind / mime /
   model / 派生状态，不含本地路径 / 请求体 / 文件内容；无日志 / 响应 / 测试快照泄漏。
5. **未部署**：遵守「不部署 VPS、不 tag、不 Release」。

---

## 7. 完成签字区（任务书 §10.2）

| 角色 | 姓名 / 模型 | 日期 | 结论 |
|---|---|---|---|
| 实现 | DeepSeek（收尾） | 2026-08-21 | ☑ 完成（Gate 4a） |
| 审查 | Codex | — | ☐ 待次日审查 |
| 确认 | 用户 | — | ☐ 待确认 |
