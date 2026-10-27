# 新记忆与多轮上下文正式发布记录

2026-10-21，最终复核约 11:01 UTC。**已完成受控发布，等待手机人工验收。** 本文更新此前 `preflight.md` 中的发布阻断结论；历史审计保留，不作为当前部署状态。

## 版本与合并

| 项目 | 版本/结果 |
|---|---|
| 原正式前后端 | `ef97d9f8808eb7555ee69e576bc17ddc1785cbcb`，原产物保留 |
| 记忆完整性成果 | `codex/yanlan-memory-integrity-recall` / `bb40ee5`，已包含 |
| 多轮上下文成果 | `codex/yanlan-conversation-context-integrity` / `a97e7ad`，已包含 |
| 本次修补分支 | `codex/yanlan-controlled-memory-release` |
| 完整 CI 源码快照 | `7abae0035eea140d3c38ba49b28f7c5134326184` |
| 实际发布分支 | `release/yanlan-v0.3`，从原正式提交建立，保留非快进合并记录 |
| **正式前端、后端、Yanlan 自身 Worker** | **`445feba1b90c33d2263bf4e829c67389a3152e52`** |
| 手机入口 | **https://miao.maomao.im/** |

合并前再次核对 30 个远端分支，全部是本次候选的祖先，没有遗漏新的分叉成果。没有覆盖落后的默认 `dev`，没有改默认分支、Tag、DNS 或 Cloudflare 路由。发布提交与 CI 源码在 `src/ui/prototypes/drizzle/package.json/package-lock.json` 范围完全一致，使用干净源码归档构建；2,799 个构建文件建立哈希清单，再复制为独立不可变后端、前端及只读回退产物。原共用 `current` 链接没有移动。

正式服务名称沿用历史命名：后端 `yanlan-v03-preview.service`、前端 `yanlan-paper-ui-review.service`、自身 Worker `yanlan-v03-worker-preview.service`。它们实际承担正式业务，名称中的 preview/review 不代表可以随意停止。完整目录与运维收据放在 Git 外 root 私有目录。

## 两个发布阻断的解决

### Claude P 配置变化后的新 Session

- 接受用户已确认的语义：系统提示词、模型或有效工具配置发生变化时，继续在原聊天窗口工作，但创建新的原生 Session，不忽略配置哈希安全边界。
- `generation-create.ts` 在创建 Generation 的同一事务中，将旧 Session ID、配置哈希、状态、分叉关系及相关绑定时间保存到私有 `runtime_snapshot.cc.previousBinding`，然后才更新绑定。创建失败时两者一并回滚。
- 公开 Generation DTO 删除此私有归档，Session 文件不删除。
- Worker 的 `new` 模式接收后端按预算重建的全部有效历史；正常 `resume/fork` 仅追加本轮 Trigger 与新 RECALL，避免重复回放原生上下文。
- 修正 UTF-8 文本附件只在普通 API 占位路径加载的问题，Claude P 的重建同样可获取有界 HTML/TXT/JSON 派生文本。没有新增 Claude P 原生图片输入。

主要文件：`src/chat/generation-create.ts`、`src/cc-worker/session-coordinator.ts`、`src/routes/generation.ts`、`src/context/assembler.ts`、`src/context/attachment-parts.ts`。

升级专项测试 `tests/cc-upgrade-context.db.test.ts` 使用真实 PostgreSQL、真实 Generation/Worker 协议处理代码和模拟执行端，验证原窗口 `new → resume → 配置变化后的 new`，实际序列化请求包含旧消息、冻结 ALWAYS、历史 RECALL、HTML、工具调用及结果，且旧绑定归档不出现在公开 DTO。

### 兼容新版数据库的回退

- 不使用会忽略 `append_epoch` 和 `version` 的原始旧后端。
- 独立只读后端保留新版 epoch、版本、历史及四卡读取语义；使用相同数据库，连接强制 `default_transaction_read_only=on`。
- 采用专用启动入口，跳过普通启动恢复写入、模型执行、私有工具监听及 MCP 初始化。请求仅允许经审核的 GET/HEAD 读取，写入及 OAuth 回调返回明确 503。
- 降级时停止 Yanlan 自身 Worker，前端显示只读提示；**不恢复旧数据库、不删除新列、不覆盖升级后的聊天或记忆**。
- 现有有效登录设备可读取受支持的历史与记忆；新登录、刷新登录、发送、修改、上传、工具执行及部分管理页面暂不可用。这是明确的只读降级，不是旧功能完整运行承诺。

主要文件：`src/server/read-only.ts`、`src/server/read-only-entry.ts`、`src/server/plugins/read-only.ts`、`src/server/app.ts`、`src/managed-memory/service.ts`、`src/health/routes.ts`、`ui/diary/serve.mjs`。

`tests/release-upgrade-rollback.db.test.ts` 在全新虚构库执行：旧 20 条迁移 → 新 26 条 → 清空/追加/新增聊天 → 真实只读入口 → 再次升级/修改。验证旧追加不复活、历史保留、升级后聊天保留、只读阶段所有表指纹不变、重升级仍能继续版本保护。没有用旧备份覆盖新数据。

修补提交：`d0e25a4`、`22f6a1e`、`5a91124`、`7abae00`。

## 备份、恢复与实际发布

1. 首次短维护窗口：确认没有活动 Generation/Claude run，停止仅属于 Yanlan 的后端和 Worker，且确认没有其他应用连接正式数据库。
2. 对正式数据库、附件、头像、原生 Session/Worker 持久目录、配置和旧构建做 root 私有备份。
3. **实际恢复**到独立 PostgreSQL 数据库，撤销 PUBLIC 连接权限，不启动应用或模型执行。逐表、逐序列指纹一致，约束有效；附件、头像和持久文件从归档恢复后逐文件校验通过，共 112 个文件。
4. 恢复原正式服务后才建立、合并并推送发布分支。
5. 切换前再次执行独立的一致性备份和实际恢复验证，均通过，然后迁移和切换。

迁移前已应用 0000—0019 的哈希/时间戳与源码前缀一致；本次仅执行 0020—0025，正式迁移表从 20 行变为 26 行：

| 迁移 | 内容 |
|---|---|
| 0020 | 追加 epoch |
| 0021 | 记忆版本与历史索引 |
| 0022 | 旧清空审计屏障索引 |
| 0023 | 人物/事件版本 |
| 0024 | 会话初始化记忆快照 |
| 0025 | 工具上下文与实际模型结果 |

没有逆向删列、清空数据或重置现有 Session。原数据库、所有旧 release 和原配置均保留。备份及恢复库留在受限位置；本次完成的是隔离库恢复验证，**没有建立异地灾备副本**。

### 发布中的异常及处置

第一次切换时，本轮新建的前端/回退目录父目录受 root `umask` 影响成为 700，systemd 因 CHDIR 权限失败。停止推进并切只读；定位后仅修正这两个新目录的遍历权限。兼容只读后端及前端实际启动，health/readiness 均 200，再恢复相同新版读写服务，未重新迁移或恢复数据库。运维脚本已补显式目录权限处理，原始操作日志私有保留。

这造成一次实际短时不可用，不能描述为零停机发布；没有因此退回不兼容旧代码。最终正常服务和独立只读恢复路径均已实际启动验证。

## 验证结果

[完整 CI 39586765836](https://github.com/maocomet/yanlan/actions/runs/39586765836) 成功：类型检查、Lint、构建、46 个 Vitest 文件/427 项测试、11 项前端基础测试、157 项主浏览器检查，以及诊断/资源导航浏览器检查通过。没有触发 Android 构建。

正式环境使用两个全新且标记为 `【虚构发布验收】` 的伙伴，未绑定外部 MCP 服务器。只允许 `memory_get`、`read_history_result`、`read_attachment`，没有执行破坏性工具。临时验收设备已撤销；虚构伙伴和对话保留，便于人工查看，没有删除真实数据。

| 真实环境项目 | 结果 |
|---|---|
| 普通 API | 现有 DeepSeek `deepseek-flash`，三轮 Generation 完成 |
| Claude P | 原样使用已配置 `claude-sonnet-4-5-20250929`，真实 `new → resume → 配置变化后的 new → fork` 四次完成；没有偷偷映射模型 |
| 会话 ALWAYS | 首轮初始化；修改测试伙伴当前档案后，旧会话继续使用旧初始化，后续不重新初始化 |
| 历史 RECALL | 第二轮召回旧值；修改当前记忆后，第三轮仍携带第二轮旧快照，不混入新值 |
| 历史工具 | 首轮真实 `memory_get` 完成；第三轮包含原结果，不重新执行原工具 |
| 附件 | 两个虚构 HTML 版本均上传成功，第三轮仍包含两个版本 |
| 实际模型可见性 | API 和配置重建后的 Claude P 实际回答均提及旧 ALWAYS、旧 RECALL 及两版 HTML 标记，不只是数据库里存在记录 |
| 回忆接口 | 首轮初始化标题、第二轮新 RECALL 标题、第三轮无新增；不返回完整正文，匿名请求 401 |
| 正式版本 | 本机健康/数据库 readiness、Worker socket health/readiness 通过；正式域名 HTML 版本匹配发布提交，公开健康 200 |
| 原数据保留 | 将发布前恢复库与生产原行的旧列做数据库内哈希比较：原消息、记忆、追加、修订/审计均未变；原 Session 绑定未变，91 个既有原生 JSONL 文件哈希未变 |
| 其他服务 | RikkaHub Claude P Gateway/Worker、GOST、备用 Xray、共享 Tunnel PID 与状态未变 |

总共 7 次 Generation，首轮包含只读工具调用，可能涉及多个底层模型请求；不能把 7 次 Generation 说成只有 7 次上游 HTTP 请求。API 测试配置每次输出上限 512，Claude P 要求短回复；服务端有官方 Token 用量，但没有返回可核验金额，不估造费用。

没有使用真实用户记忆或私人对话作为烟雾数据，没有改变提供商、API 凭据、原伙伴提示词或原 Session 配置。登录验证使用短期验收设备；未替用户重置密码或撤销其他设备。

## 历史恢复与窗口限制

- 重建来源是数据库可重建的有效历史，不承诺复制旧 Claude 原生 Session 的全部内部状态。
- 旧 CLI 工具结果、旧中间文本/事件如果从未持久化，无法凭空恢复。缺少精确事件序列时使用带来源/顺序不确定标记的旧记录；不伪造成功结果。缺失的旧 ALWAYS 快照不以今天的记忆补造。
- 已有对话继承能找到的最早冻结初始化；新对话才读取当前 ALWAYS。中途改固定资料不会自动刷新旧会话。
- 实际输入按模型窗口、输出/工具/安全预留确定；未知窗口保守降级。超预算按因果整轮裁剪，文件可转为受控原文引用，数据库完整历史和原文件不删除。`context_policy` 保存预算来源、保留/裁剪轮数、附件压缩与截断计数；记忆快照保留截断标记。
- UTF-8 文本直读仍有大小/解析边界；不新增 PDF/OCR 转换或 Claude P 原生二进制视觉能力。
- 原生 CLI 自动压缩只能记录 `compacted-unverified`，不能保证压缩后模型仍可见每段原文。本次真实烟雾未主动触发压缩、极长窗口裁剪、网络断开或破坏生产网络；这些边界由隔离测试覆盖，手机长期使用仍需验收。
- 本机 curl 成功不等于所有手机运营商链路稳定；本轮没有修改网络入口，也没有宣称历史 Cloudflare 网络问题已解决。

## 兼容回退操作

根权限私有运维目录：`/var/lib/yanlan-controlled-release-20261021`，包含产物映射、两次备份/恢复收据、发布收据、脱敏验收结果及完整私有操作日志。详细服务器路径/拓扑和备份不进 Git。

出现登录/聊天严重异常、重复执行工具、历史串台、记忆覆盖、附件失效、Session/数据库错误时，先保护现场并停止新增写入，再执行：

```sh
sudo -n python3 /var/lib/yanlan-controlled-release-20261021/release.py rollback
```

该入口仅停止 Yanlan 自身 Worker/后端，将其切到独立只读构建并显示只读前端；不改数据库、不操作其他 Claude/代理/网络单元。随后核对只读 health/readiness、原数据仍可读及受保护服务状态。不能使用旧版无 Schema 回退脚本。

修复并重新验证后，恢复**本次同一构建**：

```sh
sudo -n python3 /var/lib/yanlan-controlled-release-20261021/release.py resume
```

此命令要求新版 26 条迁移和只读服务就绪，保存只读 override 后启用正常产物，失败返回只读。不是批准未来任意未经测试构建上线的通用命令。

不得 DROP 新字段、移动共用 current、删除 Session 文件或直接用发布前备份覆盖升级后数据库；需要更复杂的数据修复时再次评估并确认。

## 手机验收步骤

1. 关闭后重新打开正式网页/PWA：https://miao.maomao.im/。保留原账号和数据，不清浏览器存储、不卸载 APK。
2. 在聊天中查看 `【虚构发布验收】API 三轮上下文`、`【虚构发布验收】CC 三轮上下文` 及 CC fork 对话。不要对你的重要记忆做清空/删除/恢复测试。
3. 首轮点「回忆」应显示初始化名称；第二轮有「虚构蒲公英测试」；第三轮提示无新增召回。面板不应出现完整正文、JSON 或内部 ID。
4. 有真实公开思考的回复，交替点「它在想…」和「回忆」，应互斥、平滑切换；再次点击收起。刷新后仍能读取对应轮次，不能串到另一回复。
5. 检查三轮回答中的旧标记、两版 HTML 与工具观察。测试伙伴当前记忆是 NEW，旧会话回答使用冻结的 OLD，这是预期行为。
6. 用全新的虚构对话继续少量真实聊天，检查流式、停止、刷新恢复、附件及普通 MCP 使用。真实模型有额度消耗；暂不对真实记忆做破坏性验证。
7. 需要测试配置变化时只改虚构伙伴：同窗口下一次应建立新原生 Session，但保留可重建历史。不要以必须保留原 Session ID 作为通过标准。

自动化与受控真实烟雾已通过；手机触摸、动画、PWA 更新、运营商网络、长期大上下文/CLI 压缩仍待用户验收。现阶段停止扩大范围，保留兼容回退与全部旧产物。
