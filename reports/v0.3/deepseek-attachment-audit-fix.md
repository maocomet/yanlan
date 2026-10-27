# 图片及文件输入检查与 DeepSeek 修复

2026-10-18。分支 `codex/yanlan-deepseek-vision-attachments`，基于上一轮已验收部署代码，独立开发。没有真实模型调用、私人文件内容读取或真实记忆变更。

## 查明的问题

1. DeepSeek 图片被旧代码恒定禁用：`src/chat/capabilities.ts` 将 deepseek 图片/file/audio 全设 false；Runtime 也只拼接字符串，遇图片就拒绝。因此即使当前模型实际支持图片，也只能得到占位文本。
2. 只读核对当前配置确实是 `deepseek-flash`，另一种是 Claude P Sonnet 4.5。仅查询了模型 ID、附件种类/状态数量，没有读取任何用户文件、文件名、聊天或密钥。
3. 官方现在明确 Flash 支持视觉输入、V4 Pro 不支持。见[Vision](https://api-docs.deepseek.com/guides/vision/)、[当前模型能力表](https://api-docs.deepseek.com/quick_start/pricing/)。此前“DeepSeek 都是纯文字”的实现已过时。
4. 普通文本附件被存为 `other` 下载文件，原流程没有提取内容，只生成附件占位。PDF 上传只创建 `pdf_text=pending`；未发现已接入的实际 PDF 提取/音频转写执行链路。上传成功不能证明模型获得内容。

## 当前能力边界

| 提供商 / 模式 | 图片 | 文本文件 | PDF / Office / 其他 |
|---|---|---|---|
| DeepSeek `deepseek-flash` | 本次接通 PNG/JPEG/WebP 的真实 image_url 数据；保留原模型 ID | 本次增加受限 UTF-8 提取 | 已有可用提取结果可作为文字；否则占位继续聊天；当前无运行中的 PDF 提取服务 |
| DeepSeek V4 Pro、未知/旧 ID | 不擅自放开；占位 | 受限 UTF-8 提取 | 同上，不伪造原生能力 |
| OpenRouter | 按具体模型已声明的图片能力；未声明则占位 | 受限 UTF-8 提取，避免乱用文件协议 | 已声明 file 能力的模型沿用原生 PDF 请求；有提取结果则可降级文字，否则占位。没有添加付费 OCR |
| GLM | 按具体视觉模型能力声明 | 受限 UTF-8 提取 | 原生文件/音频在当前适配层仍关闭；未提取则占位 |
| 通用 OpenAI 兼容提供商 | 按模型配置/发现能力，不能保证任意服务兼容全部字段 | 受限 UTF-8 提取 | 不声称任意文件都能原生阅读；未知二进制一律占位 |
| Claude P | 保持未开放本轮原生附件输入 | 保持原边界 | 保持原边界，未修改 session/resume/fork |

注意：这是代码/文档支持矩阵，不是所有提供商及模型的真实服务验收结果。没有发起收费测试。DeepSeek 官方还列出 GIF，但 Yanlan 本地图片识别/尺寸校验目前是 PNG/JPEG/WebP；GIF、HEIC 等不会因此自动变成可原生识别图片。DeepSeek 的 Files API 指的是图片上传接口，不表示任意 Word/PDF/压缩包均可读取。

## 修改

- `src/runtime/deepseek/capabilities.ts`：只精确匹配已核实的 `deepseek-flash`，不改 ID、不把 Pro 或未知模型偷偷映射为 Flash。
- `src/chat/capabilities.ts`、`src/chat/generation-create.ts`、`src/provider-model/parsers.ts`：按真实模型决定图片能力；已知 Flash 不受旧的空模态缓存误伤，发现结果也可正确展示图片能力。
- `src/runtime/deepseek/runtime.ts`：图片用标准 user `content[] / image_url`，文本保持字符串兼容；stream 与非 stream 共用正确映射。非用户角色、缺字节、非支持型号仍拒绝非法原生图片请求。
- `src/attachment/plain-text.ts`、`storage.ts`：本地受限 UTF-8 读取，单文件 256 KiB；只处理常见文本扩展名（TXT、Markdown、CSV/TSV、JSON/JSONL、日志、YAML、XML、HTML、CSS、JS、TS、Python、Shell、SQL、TOML、INI）。验证实际长度和 SHA-256，拒绝伪装二进制/非法 UTF-8。磁盘读取本身有上限，不只检查数据库大小。不执行文件、脚本、压缩包，也不请求远程 OCR。
- `src/context/attachment-parts.ts`、`assembler.ts`、`src/runtime/types.ts`、`src/server/app.ts`：提取后的文字作为 `derived_text / source=text_file` 进入上下文并冻结到现有 generation_attachment_link JSON；事务绑定保留读取器。单轮提取合计最多 1 MiB，仍遵守已有上下文预算；超过限制/不支持的普通文件走占位。无新增表或迁移。
- 原生 file 能力不再被误当成任意二进制格式的许可：未知 DOCX/zip 等即使 file=true，也保守占位；只有 PDF 保留现有已声明能力下的原生路径。
- `ui/diary/live.js`：上传成功提示不冒充读取成功；generation.started 明确报告占位时提醒用户。Claude P 上传拦截保留。

本次仅读取实际发送消息关联的附件，未扫描或重处理其他文件。提取内容冻结后，历史、retry、最后一轮编辑继续沿用既有快照语义；不会悄悄将旧消息的占位升级为新图片/文件内容。验证新功能应重新附上文件发送新消息。

## 验证

| 范围 | 结果 |
|---|---|
| `vitest run tests/plain-text-attachments.test.ts tests/deepseek-runtime.test.ts tests/attachment-parts.unit.test.ts tests/attachment-storage.test.ts` | 69/69：图片真实 wire、流/非流、不改 ID、Pro/未知拒绝原生图片、文本/二进制/大小/完整性、冻结恢复 |
| `tests/gate4a-attachment-context.db.test.ts` | 9/9：新增 Flash/Pro 混合图片、TXT、PDF、DOCX 的实际数据库快照验证；原历史、retry、回滚保留 |
| `tests/deepseek-lifecycle.test.ts` | 4/4 |
| `tests/provider-model-discovery.test.ts` | 36/36 |
| `node ui/diary/browser.test.mjs` | 109/109：新增 DeepSeek 模式纯附件 TXT/PNG 上传发送；保留停止、断网恢复、版本、权限及多尺寸回归 |
| 类型 / 构建 / lint | 通过 |
| 公网真实附件服务探针 | 虚构 UTF-8 TXT 上传、部署代码提取、带认证下载均通过；未认证下载被拒绝；自己的测试文件已删除；模型请求 0 |

隔离数据库测试使用 `/tmp/yanlan-features-pg` 中的 `yanlan_features_20261017_test`，不在验收库跑截断/迁移。公网探针 `ops/v03/verify-attachment-input.mjs` 仅创建临时设备会话并上传/删除其自己的明确虚构 TXT，既没有创建 Generation，也没有读取用户已有文件。

日志：`/tmp/yanlan-ds-attachment-unit-final.log`、`/tmp/yanlan-ds-attachment-db-final.log`、`/tmp/yanlan-ds-attachment-db.log`（后两文件中的 provider discovery/lifecycle 已通过，初次附件用例漏填测试密文固定项后已修正并单独重跑 9/9）、`/tmp/yanlan-ds-attachment-browser.log`、`/tmp/yanlan-ds-attachment-typecheck-final.log`、`/tmp/yanlan-ds-attachment-build-final.log`、`/tmp/yanlan-ds-attachment-lint-final.log`。

## 提交、部署与回滚

- `bb2705a`：DeepSeek Flash 图片适配及能力发现。
- `565873e42ca6a716fe168bf2aeec5f2257c85d25`：纯文本提取、冻结、占位兼容、验证；已部署后端及新 UI。
- 交付报告/探针单独提交，不再改变业务代码。

独立验收入口：https://dish-fall-mixed-proc.trycloudflare.com/ ，刷新后使用。没有切换正式域名/DNS/入口。

备份 `/var/backups/yanlan-v03/20261018T052107Z`；恢复验证库 `yanlan_v03_stream_restore_20261018t052109z_test`；数据库恢复与 5 个附件/头像校验和通过。迁移数仍为 20，无 Schema 改动；活动 Worker 会话归档不承诺原子快照。

仅更新自己的 `yanlan-v03-preview.service`、`yanlan-v03-worker-preview.service`、`yanlan-paper-ui-review.service`。原前端 PID 1228194、隧道 PID 1234797、RikkaHub Gateway PID 881334、Worker PID 836404 均未变且 active。

回滚前端至 `4357bc11d552d51d9ec810b6e36b8e1033ef4013`，后端至 `3237d60cdbfa7588fc8d68d6238f1fbe0be151fb`：确认无活动生成，再恢复自己的 unit/current 指针并只重启 Yanlan 验收实例。无数据库逆向迁移，不覆盖聊天、附件、记忆或备份。

## 用户验收

1. 刷新新入口，确认选择 DeepSeek `deepseek-flash`；重新附一张 PNG/JPEG/WebP，询问图片内容。图片转码/HEIC 不在本轮新增范围。
2. 附 UTF-8 TXT/Markdown/CSV/JSON（小于 256 KiB），可不填正文直接发送，也可询问文件内容中的虚构细节。
3. 用不能解析的 PDF/Word/zip 测试：应保留附件、提示占位并正常生成；不能把模型未看到的内容当作已读取。
4. 若选择不支持视觉的模型，图片降级占位，不能伪造“看懂了图片”。

真实模型识图和阅读结果仍待用户手工验证；没有把模拟服务端测试等同于真实 DeepSeek 完成验收。旧快照不自动改写；UTF-16/GBK、大文本、Office、扫描 PDF 的解析/OCR 仍属已知限制。
