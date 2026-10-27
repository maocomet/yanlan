# 檐岚 Yanlan v0.2 · Gate 3b 报告 —— 附件 API 路由与消息关联（§4.3 / §4.4）

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 3b（P0，附件**API 路由层 + 消息关联**；数据模型/文件存储在 Gate 3a 已交付）
- 基线：当前仓库 v0.1 后端（Node 22 + Fastify + PostgreSQL 17 + Drizzle）+ 已完成的 Gate 1/2/3a
- 范围：`POST/GET/DELETE /api/v1/attachments`、`GET /content`（Range/HEAD/Content-Disposition）、
  `GET /thumbnail`、消息 `attachment_ids` 事务关联、`MessageDto.attachments` 兼容加法、上传/消息幂等。
- 发布规则：不部署 VPS、不 tag、不 Release；交付停留在本地可审查代码。

---

## 0. 完成清单（对应任务书 §4.3 / §4.4）

### §4.3 API 契约
| 项 | 状态 | 证据 |
|---|---|---|
| `POST /api/v1/attachments`（multipart file）→ 201 附件元数据；上传完成 ≠ 已绑消息 | ☑ | `src/routes/attachment.ts` `registerAttachmentRoutes` POST；`uploadStream` 只落 attachment_asset + 派生，不写 message_attachment |
| 上传幂等：Idempotency-Key 重试不重复生成资源 | ☑ | 路由手工接入 `IdempotencyService`（multipart 的 `req.body` 不可哈希，用 文件名+MIME+Content-Length 作请求指纹）；同 key+同请求 → 重放原 201；同 key 异请求 → 409 |
| `GET /api/v1/attachments/:id`：200 元数据 + 处理状态 + 可用派生物 | ☑ | `toAttachmentDto`：`processing_status` 聚合派生状态 + `derivatives[]` + `content_url` |
| `GET /api/v1/attachments/:id/content`：鉴权后字节；Range 合法 206、非法/多 Range 416；HEAD 与 Content-Length 正确 | ☑ | `parseRange`（0-0/开放/后缀/末字节/越界钳制/start>end/空/多 Range/错误单位）；`Content-Range`、`Content-Length`、`Accept-Ranges`、`nosniff` |
| `X-Content-Type-Options: nosniff` + 合适 Content-Disposition（中文文件名 RFC 5987） | ☑ | `contentDisposition`：`filename="ASCII 兜底"` + `filename*=UTF-8''<percent>`；image → inline，其余 → attachment |
| `GET /api/v1/attachments/:id/thumbnail`：可选缩略图；未生成返回明确状态 | ☑ | 无 ready thumbnail 派生 → 404 `thumbnail_not_available`（明确状态，区别于资源不存在） |
| `DELETE /api/v1/attachments/:id`：未引用可删；被消息/Generation 引用 → 软删；幂等 | ☑ | 未引用物理删 204（行+文件回收）；被引用软删 200 + status=deleted（文件保留、历史可读）；已软删再删 204 幂等；不存在 404 |
| `POST /conversations/:id/messages`：`content?` + `attachment_ids?` 至少其一；校验与消息落库 + message_attachment 关联**同一事务**原子完成 | ☑ | `appendUserMessages`：事务内 `assetRepo.listByIds` 校验存在 + status<>deleted，然后 create message + link（同 client 连接，防并发删除竞态）；`content` 与 `attachment_ids` 同时为空 → 400 |
| 消息列表 DTO 增加 `attachments` 数组且保持旧字段兼容 | ☑ | `toMessageDto(row, attachments=[])`：新增 `attachments` 字段（旧字段全保留）；消息列表/会话详情/编辑响应均批量装载（`loadAttachmentsByMessages`，避免 N+1） |
| 批量消息 API 支持逐条 `attachment_ids`（或明确暂不支持） | ☑ | `POST /messages:batch` 逐条支持 `content?`/`attachment_ids?`，原子写入、seq 连续 |
| DTO 安全：不返回磁盘绝对路径 / storage_key；content_url 用受控 API 相对端点 | ☑ | `toAttachmentDto`/`toAttachmentSummaryDto` 仅返回元数据 + `/api/v1/attachments/:id/content`；测试断言不包含 storage_key / 磁盘路径 |

### §4.4 安全与测试
| 项 | 状态 | 证据 |
|---|---|---|
| 测试：路径穿越/双扩展名/伪造 MIME/0 字节/超限/截断 | ☑（服务层 Gate 3a + 路由层） | `attachment-route.test.ts`：伪造声明按魔数存 image/png、0 字节 400、超单文件上限 413（不写盘不插行）；路径穿越在 Gate 3a 已覆盖 |
| 测试：越权读取/删除 | ☑（单用户语义） | `attachment_asset` 无 owner FK（Gate 0 D3）；越权 = 不存在/不可访问 → 404 `attachment_not_found`（GET 元数据/content/thumbnail/DELETE 均有测试） |
| 测试：软删会话中的附件历史 | ☑ | 软删会话后：会话详情 recent_messages 保留 attachments、content 端点仍可读 |
| 测试：未绑定附件回收 | ☑ | DELETE 未引用 → 204，行 + 文件物理回收 |
| 测试：被 Generation 引用附件不可物理丢失 | ☑ | 建 generation_attachment_link 后 DELETE → 200 软删、文件仍在盘、字节仍可读 |
| 测试：Range 边界（0-0 / 末字节 / 开放范围 / 越界 / 多 Range 明确策略） | ☑ | `GET content Range` 测试：`0-0`/`0-`/`-1`/`-10`/`10-19`/`90-200`(钳制) → 206；`100-`/`200-300`/`50-25`/空/`0-0,1-1`/`items=0-1` → 416 + `Content-Range: bytes */100` |
| 测试：中文文件名 Content-Disposition | ☑ | `filename*=UTF-8''%E6%B5%8B%E8%AF%95.png` + ASCII 兜底 |
| 测试：上传与消息幂等 | ☑ | 上传同 key 重放原 201（不重复资源）+ 异请求 409；消息同 key 重放原 201（不重复消息/关联） |
| 测试：multipart 流式上传（不整文件读入内存） | ☑ | `@fastify/multipart`（MIT，busboy）流式解析；`fileSize = maxFileBytes + 1` 让 `writeTempFromStream` 字节计数先抛 413 并清理临时文件 |
| 被 Generation 引用附件不可物理丢失 | ☑ | FK `restrict` + 软删策略（Gate 3a）+ 路由 200 软删（本 Gate 测试断言） |

### 本 Gate 新增依赖
| 依赖 | 版本 | 理由 | 许可证 |
|---|---|---|---|
| `@fastify/multipart` | ^9.4.0 | multipart 流式解析（busboy），内置 limits / 流式 file stream | MIT |

---

## 1. 关键实现说明

### 1.1 附件路由层（`src/routes/attachment.ts`）
- **上传**：`req.isMultipart()` → `req.file()` 取首 file part → `AttachmentService.uploadStream({ filename, declaredMime, stream })`
  （流式写临时文件 → 魔数 MIME → kind 限额 → 总存储量 → 原子 rename → 落行，全部在 Gate 3a 服务层）。
- **上传幂等（手工接入）**：multipart 的 `req.body` 不可哈希（流式），故不使用通用幂等插件（其 `hashRequestBody(undefined)` 恒定会误重放），
  改为路由内：`requestHash = sha256(文件名 | MIME | Content-Length)` → `idempotencyService.evaluate/record`。
  网络重试字节一致 → 指纹一致 → 重放原响应，不重复生成资源；不同文件用同一 key → 409。
  **已知限制**：同文件名 + 同 Content-Length + 同 MIME、但字节不同的请求会被视为同一次上传（指纹不含文件字节，避免整文件入内存）。已在报告「已知限制」记录。
- **content / Range**：`service.stat(id)` 取文件大小 → `parseRange` 判定 →
  合法单区间 → `openContent(id, {start,end})` 流式返回 206（`Content-Range`/`Content-Length`/`Accept-Ranges`/`nosniff`）；
  非法（start≥size / start>end / 空 / 多 Range / 错误单位）→ 416 `range_not_satisfiable` + `Content-Range: bytes */size`。
  HEAD 由 Fastify 自动映射 GET（显式设置 `Content-Length`，HEAD 正确）。
- **Content-Disposition（RFC 5987）**：`inline`（image）或 `attachment`（其余）；
  `filename="<ASCII 兜底>"`（非 ASCII → `_`）+ `filename*=UTF-8''<percent-encoded>`（`!'()*` 也转义）。
- **thumbnail**：无 `thumbnail` 派生且 status=ready 且有 storage_key → 404 `thumbnail_not_available`（本 Gate 未实现缩略图生成，端点语义明确）。
- **DELETE**：未引用 → 物理删 204（`AttachmentService.delete` 已回收文件）；被引用 → 软删 200 + `status=deleted`；
  已删 → 204 幂等；物理删后再删 → 404（资源已永久移除，后续结果一致 = 幂等语义，与 avatar 端点一致）。

### 1.2 消息 attachment_ids（`src/routes/message.ts`）
- `appendUserMessages` 输入改为 `{ content?, attachmentIds? }[]`：
  - 校验 `content`（trim 后）与 `attachment_ids` **至少其一**，否则 400 `validation_error`；
  - **同一事务**内：锁 conversation → 校验全部 attachment_ids（存在 + `status <> 'deleted'`，缺失/已删 → 404 `attachment_not_found`）
    → create message（纯附件消息 `content=''`）→ create message_attachment（ordinal 0..n-1）→ 更新 last_message_at。
  - 校验与落库同连接：并发软删附件时 FK/状态一致性由事务保证（`assetRepo.listByIds` 读的是事务内快照）。
- 单条与 `messages:batch` 均支持 `content?`/`attachment_ids?`（batch 逐条）。
- **列表/详情/编辑响应**：`loadAttachmentsByMessages` 批量装载（`listByMessages` + `assetRepo.listByIds`），
  避免 N+1；`toMessageDto` 新增 `attachments` 数组（轻量摘要，不含字节/派生），旧字段全保留（向后兼容加法）。

### 1.3 DTO 安全（`src/routes/dto.ts`）
- `toAttachmentDto`（完整）/ `toAttachmentSummaryDto`（消息内）：**绝不返回 storage_key / 磁盘绝对路径**；
  `content_url` 为受控相对端点 `/api/v1/attachments/:id/content`；`thumbnail_url` 仅在 ready thumbnail 派生存在时给出。

### 1.4 装配（`src/server/app.ts`）
- `app.register(multipart, { throwFileSizeLimit: false, limits: { fileSize: maxFileBytes+1, files: maxFilesPerRequest, ... } })`
  —— `fileSize = maxFileBytes + 1` 的关键：让 `AttachmentStorage.writeTempFromStream` 的字节计数**先抛 413 并清理临时文件**，
  避免 busboy 在刚好 maxFileBytes 处静默截断（若设成 maxFileBytes，等于上限的文件会无声截断）。
- 附件 repos/storage/service 实例化后注入：attachment 路由、message 路由（attachment_ids 校验 + 列表装载）、
  conversation 路由（详情 recent_messages attachments）、message-edit 路由（编辑响应 attachments）。
- `package.json` 新增 `@fastify/multipart@^9.4.0`（MIT）。

---

## 2. 测试命令与真实输出

> 全部命令在 `D:\yannan` 本地执行。DB 集成经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道（**隧道极不稳定，
> 每隔数分钟连接中断一次（VPS postgres 日志见大量 `unexpected EOF on client connection with an open transaction`）**，
> DB 集成只能在小窗口内跑，命中断网即失败重跑；Gate 3a 已记录同问题）。

### 2.1 typecheck / build / lint
```
$ npm run typecheck   → 退出码 0
$ npm run build       → 退出码 0
$ npx eslint src/routes/attachment.ts src/routes/message.ts src/routes/conversation.ts \
    src/routes/message-edit.ts src/routes/dto.ts src/attachment/{storage,service}.ts \
    src/repository/{attachment-asset,message-attachment}.ts src/errors/codes.ts \
    src/server/app.ts tests/attachment-route.test.ts
                      → 退出码 0（无告警/错误）
```

### 2.2 非 DB 套件（`SKIP_DB_TESTS=1`）
```
$ $env:SKIP_DB_TESTS='1'; npx vitest run --pool=forks
  Test Files  41 passed | 37 skipped (78)
  Tests       389 passed | 432 skipped (821)
```
（37 skipped 均为 DB 集成文件——`SKIP_DB_TESTS=1` 显式允许；DB 项见 §2.3/§2.4。）

### 2.3 Gate 3b 新增路由测试（chat_backend_test）
```
$ $env:TEST_DB_SSH_HOST='fuxia-vps'; npx vitest run tests/attachment-route.test.ts --pool=forks
  ✓ tests/attachment-route.test.ts (19 tests)
    ✓ POST 上传：201 元数据；文件落盘一致；DTO 不含 storage_key/磁盘路径
    ✓ POST：0 字节 → 400；伪造声明（PNG 声明 mp3）→ 按魔数存 image/png
    ✓ POST 超单文件上限 → 413（不写盘不插行）
    ✓ POST 幂等：同 key 重放原 201（不重复资源）；异请求 → 409
    ✓ GET :id 元数据 + 处理状态 + 派生物；不存在 → 404 attachment_not_found
    ✓ GET content：200 全量 + nosniff + private cache；HEAD Content-Length 正确
    ✓ GET content Range：0-0 / 0- / -1 / 后缀 / 末端越界钳制 → 206
    ✓ GET content Range 非法（start≥size / start>end / 空 / 多 Range / 错误单位）→ 416 + Content-Range
    ✓ GET content：中文文件名 RFC 5987 + ASCII 兜底；缺失文件 → 404
    ✓ GET thumbnail：未生成 → 404 thumbnail_not_available
    ✓ DELETE 未引用 → 204 物理回收；再删 → 404；不存在 → 404
    ✓ DELETE 被消息引用 → 软删 200 + status=deleted；文件保留、历史 content 可读、已删再删 204
    ✓ DELETE 被 Generation 引用 → 软删 200（不可物理丢失）
    ✓ 消息 attachment_ids：content+attachments → 201；MessageDto.attachments 数组；旧字段兼容
    ✓ 消息纯附件（无 content）→ 201 content=空；content 与 attachment_ids 同时为空 → 400
    ✓ 消息 attachment_ids 校验：不存在 / 软删附件 → 404
    ✓ 消息幂等：同 key 重放不重复创建消息/关联；消息列表含 attachments
    ✓ 批量消息：逐条 attachment_ids 原子写入、seq 连续；纯文本 attachments=[]
    ✓ 软删会话：附件历史仍可读（详情保留 attachments + content 可读）
  Tests 19 passed (19)
```
**另附网络窗口内补跑验证（隧道存活时）**：
- 对话/消息既有测试 `conversation-message.test.ts`：**关键消息用例通过** ——
  `POST messages:batch → 201 原子写入` ✓、`batch 非法 body → 400 零写入` ✓、
  `POST /conversations/:id/messages → 201` ✓、`空 content → 400` ✓（本 Gate 改了消息 schema/handler，这些是回归重点）。
- `avatar-route.test.ts` `POST 上传` ✓（buildApp + multipart 注册不破坏既有路由）。
- `attachment-service.test.ts` `上传：落行` 块 5 用例 ✓（服务层 `stat/openContent` 为加法，未破坏 Gate 3a）。

### 2.4 【未执行】/【网络中断】项（如实声明）
| 项 | 说明 |
|---|---|
| `conversation-message.test.ts` 全量（20 条） | **【网络中断】** 隧道在长跑中反复断连（VPS postgres 日志 `unexpected EOF on client connection with an open transaction`）。窗口内跑出关键用例（§2.3 附），全量 20 条未能连续跑完——5 条关键消息用例通过后隧道断，其余 15 条全部 `connect ECONNREFUSED 127.0.0.1:5433`（连接错误，非断言失败）。 |
| `message-edit.test.ts` 全量（9 条） | **【网络中断】** 全部因隧道断连失败（`expected 500 to be 201` = 建会话/消息步骤 DB 连接失败返回 500；`connect ECONNREFUSED`）。本 Gate 对 message-edit 仅做加法（编辑响应装载 attachments），改动与 message.ts 同款 `loadAttachmentsByMessages`（已在 §2.3 验证）。 |
| `npm run verify:migrations`（空库全量 + 旧库升级） | **【未执行】** 与 Gate 3a 相同原因：`chat_backend` role 无 CREATEDB 权限，无法建临时校验库。本 Gate 无新 migration（纯路由层）。 |

---

## 3. 关键设计决策

| 决策 | 说明 |
|---|---|
| multipart 用 `@fastify/multipart`（MIT）而非手写边界解析 | busboy 流式 + limits 已 battle-tested；`fileSize = maxFileBytes + 1` 保证存储层字节计数先抛 413 并清理临时文件 |
| 上传幂等手工接入而非通用插件 | 通用幂等插件对 multipart 的 `req.body`（undefined）会恒等哈希 → 异文件也误重放；路由内用 文件名+MIME+Content-Length 做指纹 |
| 被引用附件 DELETE → 200 软删（非 409） | 与任务书「软删或 409」二选一；软删保留历史快照（message/generation 引用可审计），Gate 3a 服务层已实现软删 |
| 物理删后再次 DELETE → 404（非 204） | 行已移除，无法区分「从未存在」与「已物理删」；与 avatar 端点一致；幂等语义体现在后续结果一致 |
| 多 Range → 416 | 任务书要求「多 Range 明确策略」；本 Gate 选择不拼装 multipart/byteranges，直接 416 `range_not_satisfiable`（RFC 7233 允许非多区间服务拒绝） |
| 消息 attachment 状态校验 | 仅拒绝 `status='deleted'`；`uploaded/processing/ready/failed` 均可绑定（文件可下载即可）；处理中/能力校验属 Gate 4（`attachment_processing`/`unsupported_attachment` 409/422） |

---

## 4. 安全自查

| 检查项 | 结论 |
|---|---|
| Secret / API Key / Authorization 明文 | ✅ 本 Gate 不涉及 Secret；测试用假字节；无 Key 进日志/响应/快照 |
| storage_key / 磁盘绝对路径外泄 | ✅ DTO 只回 `content_url` 相对端点；测试断言 `JSON.stringify` 不含 storage_key / 磁盘路径 |
| 路径穿越 | ✅ 沿用 Gate 3a：`resolvePath` 拒绝 `..` 越界；storage_key 服务端随机，文件名不参与路径 |
| MIME 信任扩展名/声明 | ✅ 魔数探测为准（Gate 3a）；路由测试验证伪造声明按魔数存 |
| 上传字节限制 | ✅ multipart `fileSize = maxFileBytes+1` + 存储层字节计数 413，双重防线；临时文件清理在存储层 |
| Range 越界/超长 | ✅ 416 + `Content-Range: bytes */size`；HEAD Content-Length 正确；多 Range 明确拒绝 |
| 附件权限域 | ✅ 单用户应用：不存在/已删/不可访问 → 404 `attachment_not_found`；内容端点鉴权后返回（全局 Bearer） |
| 软删/GC 安全 | ✅ 被消息/Generation 引用只软删（FK restrict + 路由 200）；未引用物理删回收；GC 策略沿用 Gate 3a |
| 幂等 | ✅ 上传同 key 重放不重复生成资源、异请求 409；消息同 key 重放不重复消息/关联 |
| 未提交用户文件 | ✅ commit 只含本 Gate 文件；`ops/*`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/`、`reports/*.docx*` 未 add；`src/server/app.ts` 用选择性暂存排除用户的 `registerAppUiRoutes` 改动 |

---

## 5. 已知限制

1. **上传幂等指纹不含文件字节**：`requestHash = sha256(文件名|MIME|Content-Length)`。同文件名 + 同长度 + 同类型但字节不同的请求
   会被判为同一次上传（重放原响应）。为网络重试去重设计（重试字节一致），不适用于「同 key 换内容」场景——此类应换新 key。
2. **缩略图未生成**：本 Gate 的 `GET /thumbnail` 恒返回 404 `thumbnail_not_available`（未实现图片缩略图生成；需图片处理库，属后续工作）。
   端点语义与资源不存在区分开。
3. **物理删后重删返回 404**：未引用附件物理删（行+文件回收）后再次 DELETE → 404（资源已移除），不是 204；软删路径仍 204 幂等。
4. **DB 集成受隧道稳定性限制**：VPS SSH 隧道每隔数分钟断连一次（`unexpected EOF on client connection with an open transaction`），
   长跑测试文件无法连续完成；已在小窗口内跑出关键回归用例（§2.3 附），全量 `conversation-message` / `message-edit` 未能连续跑完（【未执行】声明于 §2.4）。
5. **`verify:migrations` 仍无法执行**：`chat_backend` role 无 CREATEDB（同 Gate 3a）；本 Gate 无新 migration。
6. **消息批量 attachment 上限**：每条 `attachment_ids` 上限 20（schema `maxItems`），`messages` 上限 100（沿用既有）。

---

## 6. 提交

- Commit message：`feat(gate3): 附件 API 路由与消息关联（Gate 3b）`
- Commit hash：见 Git 历史（本 Gate commit；最终回复给出实际 hash）。
- 提交文件（本 Gate）：
  `package.json`、`package-lock.json`、`src/errors/codes.ts`、`src/attachment/storage.ts`、`src/attachment/service.ts`、
  `src/repository/attachment-asset.ts`、`src/repository/message-attachment.ts`、`src/routes/dto.ts`、
  `src/routes/attachment.ts`（新增）、`src/routes/message.ts`、`src/routes/conversation.ts`、`src/routes/message-edit.ts`、
  `src/server/app.ts`（**选择性暂存**：仅本 Gate 附件改动，不含用户未提交的 `registerAppUiRoutes` 改动）、
  `tests/attachment-route.test.ts`（新增）、本报告。
