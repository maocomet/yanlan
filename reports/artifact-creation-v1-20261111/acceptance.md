# 文件创造 V1：实现与验收

开发交付阶段仅代码、隔离验收和独立 PR。用户随后明确授权发布，2026-11-12 已正式上线；实际版本、迁移、恢复和发布过程见 [生产发布记录](production-release-20261112.md)。未构建或重签 APK，未主动调用收费模型验收。

## 基线与范围

- 以最新有效功能分支 `codex/yanlan-cc-image-transport-30mib-20261107` 的 `99e32b0f15fddd2d0a4ecd448083550e840cbe83` 为基线；它包含生产后端/自有 Worker `fe28e6d682874964936badb8be12955f5fdd7c4e` 及此前记忆 v2、性能、书房、Skill、唤醒、轮换和 Android 成果。
- PR #23 只有任务文档，单独拣取为 `b365bb4`；没有合并旧 `dev`。`dev` 仍为 `a383eb9`。PR #10–#22 是已有层叠审计/功能/发布链，本轮保留原 PR、分支和 tag，不处理合并整理。
- 开发阶段复核时正式后端与 Worker 均 active、SHA 仍为 `fe28e6d…`；纸页前端 active、SHA 仍为 `3ba46063d7dc36bba1c2a77b0329074acdd40eb1`。生产 journal 为 41 条至 0040；本轮 0041 只在新建测试库执行。
- 实现分支：`codex/yanlan-artifact-creation-v1`。主要实现提交：`893b3ca`（后端/迁移）和 `4b85b90`（共用 UI/原生缓存策略）；后续收尾提交及最终校验 SHA 以 PR 为准。

## 功能与边界

| 项目 | 实现 |
|---|---|
| 伙伴本地工具 | 独立「文件创造」开关；缺省 OFF；明确说明 PDF/Markdown/TXT；模型工具不可用、储存不可用及 PDF 降级有真实状态 |
| 模型工具 | `artifact_begin` / `artifact_append` / `artifact_finalize` / `artifact_abort`，统一 Tool Runtime；API 与 Claude P 私有 MCP Bridge 共用 handler |
| 三道授权 | 发现/工具箱隐藏、Generation 冻结授权版本、执行及发布事务重查当前授权；关闭再开启不使旧快照复活 |
| 执行范围 | DB 解析 tool_call → Generation → Conversation/agent/单用户 owner；必须有真实用户 trigger；禁止维护、唤醒、共读内部任务；不开放 Claude 原生写文件权限 |
| 真实文件 | 从创建第一字节即 0600 的私有暂存、随机存储 key、标准 MIME、SHA-256、fsync、现有附件配额和鉴权下载；仅发布 durable 成品；从未放宽用户上传 MIME 校验 |
| 分段与幂等 | 8192 UTF-8 字节/段、512 KiB 源文/文件、4 文件/Generation、16 个待处理草稿/owner；序号递增与内容哈希幂等；重复 finalize 返回同一文件 |
| 生命周期 | 取消/撤权/删除与发布加锁；45 秒失效渲染租约、24h 草稿过期、每分钟有限回收；失败删除也有可重试标记；会话删除产生的孤儿配额可回收 |
| 消息关联 | 成功后先 output Generation link，再在最终 assistant 消息完成事务关联；最终文字失败仍可鉴权分页补读成品，不插入假用户/假助手消息 |
| 聊天卡片 | 复用消息附件 DTO；文件名两行内、格式/大小/下载；刷新与重新登录从服务端读取；没有 PDF/MD/HTML 预览入口 |
| 隐私 | append 源文只在受控草稿/渲染内使用；持久化 tool_call、Generation 事件及工具箱子调用记录哈希/大小；工具结果不回传源码/base64/磁盘路径 |
| 原生兼容 | 复用 NativeFiles 鉴权下载，10 MiB 成品低于 20 MiB 原生限额；新客户端不缓存授权状态，文件元数据仍可离线缓存；旧 APK 的实际手机行为待验 |

超 64 KiB 的实际文件校验单独记录在 `long-file-check.json`，不把数千行重复测试正文塞进 PR。

普通 API 仍遵守现有最多 12 次模型响应/11 批工具执行。本轮长文件测试使用 9 个约 7.8 KiB 分段，能在 begin + 9 append + finalize 的原有预算内完成；512 KiB 是服务上限，不承诺每个模型都能在现有工具/上下文预算内完成此体积。不修改正常聊天、记忆、唤醒和 Claude Session 规则。

## PDF 隔离与依赖

- WeasyPrint 70.0，无 JavaScript；自由 HTML/CSS/内联 SVG、中文、字体样式、背景、边框、`@page` 和分页，非模板填空。
- Node/Python 独立校验；拒绝脚本、事件、路径/网络资源、CSS import/url/外部字体；引擎资源获取器兜底拒绝。渲染在非 root、NoNewPrivileges、无 capabilities、PID/网络/挂载隔离的真实 bwrap 内运行，无模型凭据和生产目录挂载。
- 单在途任务；CPU 8/10 秒、wall 20 秒、虚拟内存 512 MiB、tmpfs 64 MiB、输出 10 MiB、最多 30 页，私有常规临时输出避免父进程无限缓冲。详情见 [运行资料](../../ops/artifacts/README.md)。
- WeasyPrint/native 依赖加载、字体及隔离检查失败时不宣布 ready；PDF 明确不可用，MD/TXT 不受影响。
- 真实单页、双页样例已由标准 PDF 解析器检查中文文本、嵌入字体、页数与无 PDF OpenAction；[样例检查](sample-checks.json) 含实际 SHA-256。所有样例均为虚构数据。
- Python 运行依赖带哈希锁定；PyPI 元数据查询未列出这些版本的已知 advisory，不等于保证没有漏洞。测试解析器旧版发现告警后已改用 7.0.1，只用于虚构样例检查；不进入生产。
- Node 生产依赖扫描 high=0、critical=0、low=3：同一 `fast-xml-parser` advisory 经 GCS/Firebase 两层传播，不是三个独立漏洞。本轮未改 Node 依赖，不掩盖告警。见 [npm 扫描](npm-audit.json)、[Python 查询](python-advisories.json)、[native 校验](native-dependencies.json)。native 哈希证明测试包来源，不代表原生库没有漏洞；正式部署仍需使用受支持 OS 安全更新并重跑隔离验收。

## 验证证据

- TypeScript、完整 Lint、后端构建与部署脚本构建检查通过。
- 新功能：13 项真实数据库/模拟 API/Claude MCP/真实 PDF/手机浏览器测试，另 20 项输入与安全单元测试；完整专项 CI 在 `f5bc735` 通过：[运行记录](https://github.com/maocomet/yanlan/actions/runs/43069949349)。最终 metadata 兼容补充另经 >64 KiB / 重复 finalize 专项验证，并由当前 PR CI 重跑。
- 渲染 Socket 直接测试拒绝脚本、远程/本地资源、超量 SVG 与超过 30 页（不只是 Node 预过滤）；缺少沙箱/字体不是 skipped 绿灯。
- 0040 → 0041、重复迁移、注入 DDL 失败事务回滚、非管理员实际应用角色读写权限、旧记忆保留、pg_dump 后实际恢复至另一个测试库均通过：[迁移证据](migration-checks.json)。
- Android：510 个最新真实前端资源打包；9 项 JS/本地缓存与恢复测试及 6 项 APK 报告工具测试通过。原生缓存路径的纯 JVM 验证已在本轮 CI 通过；不生成 APK、不操作签名。
- 必要既有回归覆盖工具声明/循环/历史、MCP、附件 MIME/存储、CC 27 MiB 附件传输、CLI 及 Session。曾出现既有 150ms SSE 建连测试在批量运行中超时；未改阈值或生产代码，原基线和当前分支的独立复跑均通过。本轮完整 CI 已通过这些既有回归；仍保留先前波动记录，不以旧 PR 的绿灯代替。
- [本轮 CI 工作流](../../.github/workflows/artifact-creation.yml) 不使用生产凭据、不运行真实模型、不触发 Android 签名工作流。

截图： [本地工具 390px](tools-390.png)、[聊天 360px](chat-360.png)、[390px](chat-390.png)、[430px](chat-430.png)、[1024px](chat-1024.png)、[正常消息文件卡](chat-linked-390.png)。Chromium 手机尺寸模拟不是真机；使用真实共享页面、鉴权后端和虚构数据库。既有 Spark 浮层的测试位置固定以便操作，未修改 Spark 功能。

## 迁移、发布与回退

0041 仅新增 `artifact_grant_v1`、`artifact_draft_v1`、`artifact_chunk_v1`、索引/约束与继承既有附件 writer 的权限；不重写原聊天、记忆、Skill、Epoch、Session 或文件数据。实际应用角色授权已在新库演练，避免只给 migration admin 授权的问题。

开发交付时没有正式迁移或发布；其后的独立授权与实际执行见生产发布记录。以下为开发时列出的门禁：生产一致性备份及真实隔离恢复、应用角色验证、安装独立 non-root renderer 与中文字体、审核 systemd/socket 目录权限、实际隔离验收、空闲边界部署和真机验收。当前主机未全局安装 CJK 字体；测试字体与 native 依赖只在本轮独立目录，未改系统包。

回退采用授权关闭与兼容代码回退：保持新表、成品、输出链接及全部新增聊天；先用新版回收器处理未完成草稿/孤儿配额，再退回包含所有原有功能的基线。严禁 DROP 新表、恢复旧生产库覆盖新记录，或删除原生 Claude Session。PDF 服务的安装/启停也须另行审批。

## 人工验收及仍未验证

PWA 已正式发布，可按生产发布记录验收；已安装 APK 本地 UI 未随之重新打包。也可以查看截图及下载 [单页 PDF](samples/single-page-chinese.pdf)、[双页 PDF](samples/designed-chinese.pdf)、[Markdown](samples/chinese.md)、[TXT](samples/chinese.txt)。

在后续获准的测试/发布环境中：

1. 伙伴 → 本地工具，确认新/旧伙伴「文件创造」默认关闭，另一伙伴不受开关影响；不支持工具的模型有不可用状态。
2. 为支持工具的普通 API 伙伴开启，要求创建中文 PDF/MD/TXT；查看真实卡片、下载、刷新和重新进入聊天。Claude P 做同样操作，确认只通过 Yanlan MCP 工具。
3. 测试撤销开关后旧 Generation/旧 Session 不能继续写文件，已生成文件仍可下载；仅文字回复失败时也能看到成品。
4. Android/PWA 真机核对鉴权下载、系统保存/分享、长文件名、离线缓存、重连。未在手机实际完成，不将浏览器模拟当作通过。

正式 systemd 隔离单元和中文单双页已验证；真实 Provider 自主调用、真机下载/分享尚待用户验收。自动化不消费模型额度，也不保证模型每次都选择正确工具。V2 预览、HTML/PPTX/DOCX、在线编辑和文件中心均未实现。

补充兼容性：允许标准 UTF-8 meta 与无交互的语义排版标签；meta refresh 等导航仍拒绝。原生 Claude Session 可能保留模型自己产生的工具参数，本轮不读取或篡改其 JSONL；这里的源文脱敏指 Yanlan 的工具审计、SSE、工具结果与诊断日志，不承诺清除 CLI 自己的上下文。
