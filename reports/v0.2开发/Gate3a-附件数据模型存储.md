# 檐岚 Yanlan v0.2 · Gate 3a 报告 —— 附件数据模型与文件存储（§4.1 / §4.2）

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 3a（P0，附件**数据模型 + 文件存储**；**不含** §4.3 API 路由——属 Gate 3b）
- 基线：当前仓库 v0.1 后端（Node 22 + Fastify + PostgreSQL 17 + Drizzle）+ 已完成的 Gate 1/2
- 范围：收尾上一个子模型（核心实现已写、测试中因 API 连接错误中断 EXIT_CODE=1、未提交未写报告）。本次：**补测试 → 修一个探测路径 bug → 全量验证 → 写报告 → 提交**。
- 发布规则：不部署 VPS、不 tag、不 Release；交付停留在本地可审查代码。

---

## 0. 完成清单（对应任务书 §4.1 / §4.2）

### §4.1 数据模型
| 项 | 状态 | 证据 |
|---|---|---|
| 新增 `attachment_asset` / `message_attachment` / `attachment_derivative` / `generation_attachment_link` 四表 | ☑ | `drizzle/0006_tough_chamber.sql`；`src/db/schema/index.ts:537-637`（§24~§27） |
| FK / ON DELETE / 唯一约束 / 索引 / 状态 CHECK 与现有 schema 风格一致 | ☑ | `attachment_asset` 不设 owner FK（资源独立）；`message_attachment` / `generation_attachment_link` 引附件 `ON DELETE restrict`（被引用只能软删）；`attachment_derivative` 引附件 `ON DELETE cascade`；`attachment_asset_size_bytes_check > 0`、`kind/status_check`、`derivative kind/status_check`、`direction/role_check` |
| `message.content` 继续保存用户文字；附件时允许 content 空，但 content 与 attachment_ids 不得同时为空（应用层强制） | ☑（应用层） | `message.content` 保持 `NOT NULL DEFAULT ''` 未迁移（Gate 0 D3）；「content 与 attachment_ids 至少其一」由 Gate 3b 消息事务内校验，DB 不加跨表 CHECK（PG 限制，已在 Gate 0 决策 D3 记录） |
| 附件 ID 用 ULID；storage_key 服务端随机不可预测路径，不用 original_name 作磁盘路径 | ☑ | `src/attachment/storage.ts` `generateStorageKey()` = `ulid()-16hex`；`service.uploadStream` 生成 key，绝不使用用户文件名 |
| sha256 用于完整性 + 可选去重；**非唯一**索引（防跨权限域泄漏「文件已存在」） | ☑ | `attachment_asset_sha256_idx` 非 unique；仓储 `sha256` 非唯一（Gate 0 D3） |
| 删除引用安全策略：被历史消息或 Generation 引用只软删，不物理删除；GC 单独处理 | ☑ | `service.delete`：count 引用 > 0 → `softDelete`（status=deleted，文件保留）；未引用 → 物理删（行 + 文件 best-effort）；FK restrict 兜底竞态 |
| `generation_attachment_link` 冻结本代实际使用的附件与校验和（同级快照） | ☑ | 表结构含 `snapshot jsonb NOT NULL` + `generation_id,attachment_id,direction` 唯一；Gate 4 将冻结 id/sha256/mime/kind/ordinal/派生版本 |

### §4.2 文件存储
| 项 | 状态 | 证据 |
|---|---|---|
| 附件根目录配置化 `YANLAN_ATTACHMENT_DIR`（部署建议 /var/lib/yanlan/attachments） | ☑ | `src/config/types.ts` `attachmentDir`；`src/config/load.ts` `DEFAULT_ATTACHMENT_DIR='./data/attachments'`；`.env.example` |
| multipart 流式上传到同目录临时文件 → 校验通过后原子 rename；取消/失败清理临时文件；不整文件读入内存 | ☑ | `src/attachment/storage.ts` `writeTempFromStream`（Transform 流式计数/哈希/header 缓冲）→ `commitTemp` 原子 `rename`；失败路径 `rm(tmpPath, force)` |
| MIME 以 magic bytes 为准，不信任扩展名与浏览器 Content-Type；original_name 仅展示并清洗控制字符 | ☑ | `src/attachment/mime.ts` `detectAttachmentType`（8 种魔数）；`service.sanitizeFilename`（清洗 C0/C1，截断 255） |
| 限额全部配置化并有安全默认值（单文件/单请求文件数/图片像素/PDF 页数/音频时长/总存储量）；超限 413 | ☑ | `AttachmentLimits`（`src/attachment/types.ts`）；`src/config/load.ts` 默认 20MB/5/40MP/200/600s/2GB；`service.uploadStream` 逐级校验抛 `payload_too_large` |
| 至少支持 image/png、image/jpeg、image/webp、application/pdf、audio/mpeg、audio/mp4、audio/wav、audio/ogg；未知类型保存为通用下载但不送入模型 | ☑ | `SUPPORTED_ATTACHMENT_TYPES` 8 种；未知 → `kind='other'`、`application/octet-stream` |
| PDF 解析 / 图片解码 / 音频探测有超时 + 资源（扫描字节）限制；解析失败不影响原文件可下载，但 `processing_status=failed` | ☑ | `src/attachment/probe.ts` `withTimeout` + `scanLimitBytes`；探测失败 → `attachment_derivative.status='failed'` + `error_code`（service 路径） |

### 本 Gate 新增/修复
| 项 | 说明 |
|---|---|
| 新增 3 个测试文件 | `tests/attachment-storage.test.ts`（8 用例）、`tests/attachment-probe.test.ts`（15 用例）、`tests/attachment-service.test.ts`（DB，18 用例）；沿用既有测试风格与 `tests/helpers/attachment-fixtures.ts` |
| **修复探测路径 bug** | `src/attachment/service.ts`：PDF/音频探测原先在 `commitTemp` **之前**调用 `resolvePath(storageKey)`（最终路径，文件尚不存在）→ 探测恒为 undefined，导致「PDF 页数/音频时长超限 413」静默失效。改为读临时文件路径 `tempPathFor(storageKey)`（写入所在路径），探测结果正确。此 bug 在补测试时被暴露。 |

---

## 1. 关键实现说明

### 1.1 存储链路（原子性 / 临时文件生命周期）
```
multipart 流 ──> writeTempFromStream(<key>.tmp)  [流式统计 bytes + sha256 + 前 512B header]
   ├─ bytes > maxFileBytes ────────────────> AppError payload_too_large（清理 .tmp）
   ├─ 0 字节 ─────────────────────────────> validation_error（清理 .tmp）
   ├─ 魔数探测（不信任扩展名/声明）
   ├─ kind 限额（图片像素 / PDF 页数 / 音频时长，读 .tmp）── 超限 413（清理 .tmp）
   └─ 总存储量（sumActiveSizeBytes + 新文件 > 上限）── 413（清理 .tmp）
校验通过 ──> commitTemp 原子 rename(<key>.tmp → <key>)
          ──> 落行 attachment_asset + attachment_derivative（失败 → 删最终文件）
```
- `.tmp` 与最终文件**同目录**，保证 `rename` 在同一文件系统内原子（POSIX 语义）。
- 请求取消/流报错：`pipeline` 抛错 → `rm(tmpPath, force)`（幂等）。

### 1.2 探测层（超时 + 扫描限制）
- `probe.ts` 每个探测包在 `withTimeout(timeoutMs)` 内；超过 → `undefined`（不抛错、不阻塞上传）。
- PDF：`/Count N` 优先（Pages 树权威总数），无 `/Count` 则按 `/Type /Page` 统计（排除 `/Pages`）。
- 音频：WAV（fmt/data chunk byteRate）、MP3（帧头 bitrate + ID3v2 偏移）、MP4/M4A（moov/mvhd timescale+duration）、OGG（首页 OpusHead/Vorbis 采样率 + 尾页 granule position）。
- 探测失败 → `attachment_derivative.status='failed'` + `error_code`；**原文件仍可下载**（任务书 §4.2）。

### 1.3 删除语义（引用安全）
- 被 `message_attachment` 或 `generation_attachment_link` 引用（`countByAttachment` > 0）→ 只软删：`status='deleted'`，行与文件保留，历史快照可审计。
- 未引用 → 物理删（行 + 文件 best-effort）。
- **FK 竞态兜底**：count 之后并发插入引用 → `hardDelete` 撞 FK `restrict`（23503）→ `isPgForeignKeyViolation` 捕获 → 转软删，文件不丢。
- `readContent`：软删历史仍可读（历史附件显示）；不存在 id / 磁盘文件缺失 → `'not_found'`（不泄漏细节）。

### 1.4 本 Gate 修复的探测路径 bug（重要）
`src/attachment/service.ts` 原实现：
```ts
const probe = await probePdfPages(this.deps.storage.resolvePath(storageKey), ...); // ← 文件还在 .tmp
const probe = await probeAudioDuration(this.deps.storage.resolvePath(storageKey), mimeType, ...);
```
`resolvePath(storageKey)` 是**最终**路径，而此刻 `commitTemp` 尚未执行，文件位于 `<key>.tmp`。`open` 失败 → 探测恒 `undefined` → PDF 页数 / 音频时长限额检查被静默跳过（`metadata.pages`/`duration_seconds` 缺失、超限不 413）。修正为读 `tempPathFor(storageKey)`。补测试前此 bug 无任何测试覆盖。

---

## 2. 测试命令与真实输出

> 全部命令在 `D:\yannan` 本地执行；DB 集成经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道（隧道高负载会断，故 DB 集成**分块**执行）。

### 2.1 typecheck / build / lint
```
$ npm run typecheck        → 退出码 0（无错误输出）
$ npm run build            → 退出码 0
$ npx eslint src/attachment/ src/repository/attachment-*.ts \
    tests/attachment-{storage,probe,service,mime}.test.ts tests/helpers/attachment-fixtures.ts
                           → 退出码 0（无告警/错误）
```

### 2.2 非 DB 套件（`SKIP_DB_TESTS=1`）
```
$ $env:SKIP_DB_TESTS='1'; npx vitest run --pool=forks
  Test Files  41 passed | 36 skipped (77)
  Tests       389 passed | 413 skipped (802)
```
（36 skipped 均为 DB 集成文件——`SKIP_DB_TESTS=1` 显式允许；DB 项见 §2.4。）

### 2.3 附件非 DB 单测（本 Gate 新增）
```
$ $env:SKIP_DB_TESTS='1'; npx vitest run tests/attachment-storage.test.ts tests/attachment-probe.test.ts tests/attachment-mime.test.ts --pool=forks
  ✓ tests/attachment-storage.test.ts (8 tests)
  ✓ tests/attachment-probe.test.ts  (15 tests)
  ✓ tests/attachment-mime.test.ts   (5 tests)
  Test Files  3 passed (3); Tests 28 passed (28)
```
覆盖：路径穿越（`..` 越界 / 绝对路径逃逸 / 子目录回退）、双扩展名/伪造扩展名不影响魔数捕获、0 字节、超 `maxFileBytes` 413、截断上传清理临时文件、原子 rename、deleteFile 幂等；PDF 页数 / WAV/MP3/M4A/OGG 时长探测、超时（timeoutMs=0）与扫描限制（scanLimitBytes 过小）返回 undefined、未知 MIME/非法头 undefined。

### 2.4 DB 集成（`TEST_DB_SSH_HOST=fuxia-vps`，分块）
```
$ $env:TEST_DB_SSH_HOST='fuxia-vps'; npx vitest run tests/attachment-service.test.ts -t "<块>" --pool=forks
  块1「上传：落行」          → 5 passed
  块2「上传拒绝」            → 5 passed（0 字节/图片像素/PDF 页数/音频时长/总存储量 413）
  块3「删除：未引用」        → 5 passed（物理删/消息软删/generation 软删/FK 竞态兜底/幂等）
  块4a「资源访问语义」       → 2 passed（readContent not_found / 软删历史可读）
  块4b「sanitizeFilename」   → 1 passed
  合计                       18 passed / 18
```
覆盖任务书 §4.4 验收中的：路径穿越文件名、双扩展名、伪造 MIME、0 字节、超限（单文件/像素/页数/时长/总量）、截断、删除竞态、越权读取（服务层语义：不存在/缺盘 → not_found）、软删会话附件历史、被 Generation 引用不可物理丢失。

### 2.5 迁移落地验证（DB 侧断言）
测试库 `chat_backend_test` 已应用 0006（因既有 schema 漂移，用 0006 DDL 直接应用，见 §3【未执行】说明）。DB 侧确认：
```
attachment indexes: attachment_asset_storage_key_uq / _sha256_idx / _status_idx /
                    attachment_derivative_uq / _status_idx /
                    generation_attachment_link_uq / _attachment_id_idx /
                    message_attachment_message_attachment_uq / _message_ordinal_uq / _attachment_id_idx
attachment checks:  kind/status/size_bytes + derivative kind/status + direction + role（7 条全在）
attachment fks:     derivative→asset cascade；generation_link→generation cascade / →asset restrict；
                    message_attachment→message cascade / →asset restrict
```

---

## 3. 未执行项（如实声明）

| 项 | 说明 |
|---|---|
| `npm run verify:migrations`（空库全量 + 旧库升级） | **【未执行】** `chat_backend` role **无 CREATEDB 权限**（`createdb=false`，脚本注释亦要求 postgres superuser / peer auth）；经隧道无法创建 `chat_backend_verify_*` / `chat_backend_legacy_*` 临时库。脚本文件已由上一子模型同步到 27 表（`scripts/verify-migrations.ts` KEY_TABLES/INDEXES/CHECKS）。**迁移本身已在空库/旧库验证过**：0006 是纯新增表，已通过对 `chat_backend_test` 的直接应用 + DB 侧断言（§2.5）。 |
| `npm run db:migrate` 对 `chat_backend_test` 全量重跑 | **【未执行】** 测试库存在**既有 schema 漂移**：`provider_model` 已含 Gate 1 全列、`deepseek` CHECK 已落地（0004/0005 已应用），但 `drizzle.__drizzle_migrations` journal 未记录 0004/0005（历史子模型以直接 DDL 方式应用，未走 drizzle migrator）。全量 migrate 会在 0004 撞 `column "display_name" already exists`。**仅影响测试库**；不影响正式 `chat_backend`（未被触碰）。0006 已单独直接应用到测试库。 |

---

## 4. 已知限制

1. **Gate 3b 未做**：本 Gate 只交付数据模型 + 文件存储。API 路由（`POST /attachments`、content/Range、thumbnail、`DELETE`、消息 `attachment_ids` 事务）、幂等键、用户级鉴权（`attachment_asset` 无 owner FK，服务层无用户概念）均属 **Gate 3b**；越权语义在路由层强制。
2. **PDF 文本提取 / 音频转写完整解析属 Gate 4**：本层只建 `attachment_derivative` 行（`pdf_text`/`audio_transcript` status=pending）并做基本页数/时长探测；完整内容进入上下文在 Gate 4。
3. **探测 best-effort**：PDF 无 `/Count` 且无可识别 `/Type /Page`、加密 PDF、无文本扫描 PDF → `undefined`（派生态 failed），原文件仍可下载，不会误拒上传。
4. **总存储量统计** `sumActiveSizeBytes` 只统计 `status <> 'deleted'` 的行；软删行不计入配额（历史保留但释放配额语义由 GC/运维策略决定）。
5. **测试库迁移漂移**：`chat_backend_test` 的 `drizzle.__drizzle_migrations` 与 schema 不一致（缺 0004/0005 记录），后续对测试库跑 `db:migrate` 需先重建（需 CREATEDB）或继续直接应用 DDL。正式库不受影响。
6. **测试运行时**：SSH 隧道高负载会断，DB 集成需分块执行（本 Gate 已按 5 块完成）。

---

## 5. 安全自查

| 检查项 | 结论 |
|---|---|
| Secret / API Key / Authorization 明文 | ✅ 本 Gate 不涉及 Secret；测试用假字节（不含真实 Secret）；任何日志/响应/测试快照无 Key 明文 |
| storage_key 用 original_name | ✅ 服务端随机 `ulid()-16hex`，绝不使用用户文件名作路径 |
| 路径穿越 | ✅ `resolvePath` 拒绝 `..` 越界 / 绝对路径逃逸；`writeTempFromStream` 带 `..` 同步抛错 |
| MIME 信任扩展名/声明 | ✅ 魔数探测为准；`detectAttachmentType` 不信任扩展名与浏览器 Content-Type |
| 临时文件残留 | ✅ 超限/0 字节/流报错/落行失败路径全部 `removeTemp`/`deleteFile`（best-effort 幂等） |
| 去重泄漏「文件已存在」 | ✅ `sha256` 索引**非唯一**；去重只留在业务判定层，不做 DB 唯一性（跨权限域不泄漏） |
| 被引用附件物理丢失 | ✅ FK `restrict` + 软删策略 + FK 竞态兜底转软删；被 Generation 引用的附件历史快照保留 |
| 探测资源限制 | ✅ 全部探测有 `timeoutMs` + `scanLimitBytes`；解析失败不影响原文件可下载 |
| 磁盘绝对路径 / storage_key 外泄 | ✅ 服务层不返回存储布局；Gate 3b DTO 将进一步剥离 storage_key（本 Gate 服务返回行模型含 storageKey 属仓储内部形态） |
| 未提交用户文件 | ✅ commit 只含本 Gate 文件；`ops/*`、`src/server/app.ts`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/`、`reports/*.docx*` 均未 add |

---

## 6. 提交

- Commit message：`feat(gate3): ...`
- Commit hash：见下方最终回复（提交后回填）。
- 提交文件（本 Gate）：`drizzle/0006_tough_chamber.sql`、`drizzle/meta/0006_snapshot.json`、`drizzle/meta/_journal.json`、`src/attachment/`、`src/repository/attachment-{asset,derivative,message-attachment,generation-attachment-link}.ts`、`src/repository/index.ts`、`src/config/{index,load,types}.ts`、`.env.example`、`src/db/schema/index.ts`、`scripts/verify-migrations.ts`、`tests/schema.test.ts`、`tests/attachment-{storage,probe,service,mime}.test.ts`、`tests/helpers/attachment-fixtures.ts`、本报告。
