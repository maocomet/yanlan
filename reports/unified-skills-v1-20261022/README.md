# 檐岚统一 Skill 管理 v1

## 范围与基线

从实际发布历史 241f611 开始，保留已部署 7ae4720 的聊天、记忆、附件、诊断与删除功能。开发分支 `codex/yanlan-unified-skills-v1`，未使用旧 dev 覆盖代码。独立 Claude Gateway、代理、网络入口不在本轮变更范围。

本版本是文档型 Agent Skills：读取 SKILL.md 和受限文本资料，**不运行脚本**，不安装 Claude Code 原生 Skill、插件或斜杠命令。设计依据 [Agent Skills 规范](https://agentskills.io/specification)，未复制第三方技能正文进项目。

## 已实现

- 设置 → Skill：公开 GitHub 仓库、目录、SKILL.md 链接导入；本地 SKILL.md / ZIP 上传；查看原文和文本资源；沿用滑动操作列启用、禁用、删除。
- 伙伴 → Skill：单独授权，可同时开启多份。导入默认不授权任何伙伴；全局停用保留伙伴选择。
- GitHub 仅通过官方 API 和 raw 内容入口读取公开仓库，冻结解析后的 commit，支持包含斜杠的分支。禁止重定向和任意下载源，不读取 GitHub Token。
- 三个统一只读工具：`skill_list`、`skill_read`、`skill_read_resource`。普通 API 与 Claude P 通过原有 Tool Runtime / MCP Bridge 使用相同实现。没有改变 CLI 文件和项目权限。
- Generation 现有 tools 快照保存授权目录与版本哈希；模型按需调用工具获取内容，初始请求不注入全部正文。目录只在 skill_list 结果按需提供。桥接和 Provider 请求不携带内部授权字段。
- 读取记录沿用 tool_call 的顺序、参数、完整结果与 Generation 因果历史。五轮普通 API 重放验证不重复执行旧工具。Claude P 原有 new/resume/fork/rebuild 路径继续使用原有会话管理。
- 授权改变在下一次新生成生效，当前生成保持冻结权限。旧 Generation 的 retry 若授权/版本发生变化会拒绝复活旧权限，保留旧快照并提示发送新消息；权限未变时正常 retry。

## 数据与安全

新增 `0026_unified_skills.sql`：`skill_package_v1`、`skill_file_v1`、`agent_skill_v1` 三张增量表，迁移总数由 26 到 27；原表和历史不重写。包文件以受鉴权的数据库 bytea 保存，不暴露磁盘目录或静态 URL。主账号设备认证与伙伴存在性/删除标记校验沿用现有单主账号架构；不宣称实现多租户账号系统。

ULID 稳定标识 + 全包排序文件 SHA-256 组成版本。相同内容重复导入返回原记录，不改授权；同名不同内容返回冲突，不覆盖。删除只从有效库移除并关闭授权，历史版本和文件保留以支持冻结生成与历史回放；删除不会立即释放历史存储。

限制：上传 10 MiB、展开总计 16 MiB、单文件 1 MiB、SKILL.md 128 KiB、256 文件、512 ZIP 条目、压缩比 100、128 个有效 Skill、含历史总存储 256 MiB。工具读取按 Unicode 字符分页，默认 1400、最多 1600；列表默认 10、最多 20。文档超过一页需要继续读取，不冒充完整。

严格 UTF-8/YAML frontmatter 校验；拒绝 YAML 别名、重复键和非法元数据；ZIP 仅内存解析、校验 CRC 与声明/实际大小，拒绝符号链接、特殊文件、路径穿越、重名/大小写冲突、目录文件碰撞及压缩炸弹。脚本和二进制允许作为惰性文件保存，但没有读取/执行入口；文本也只能在本 Skill 范围读取。读取时复核版本、文件哈希和文本资格。

外部内容是低信任参考，不成为系统提示或权限来源。前端使用 textContent 显示原文，不运行 HTML。Skill 资源 no-store，页面离开后不保留文档，不写 localStorage、诊断正文或 Android 响应缓存。诊断只记录脱敏路由与错误。

## 代码位置

- 后端：`src/skills/{package,github,service,routes}.ts`。
- 集成：`src/server/app.ts`、`src/tools/tool-set.ts`、`src/runtime/types.ts`、`src/external/adapter.ts`、`src/chat/retry.ts`、`src/routes/generation.ts`、只读降级允许的鉴权 GET。
- 数据：`drizzle/0026_unified_skills.sql`、journal、`src/db/schema/index.ts`。
- 前端：`ui/diary/skills.{js,css}`、live/serve、`prototypes/diary-v1/app.js` 真实连接版共用视图。
- Android：共用资源打包、原生上传路径白名单、Skill 私密响应缓存排除；没有生成 APK 或改签名。
- 测试：Skill 包/网络/数据库/Claude 桥接/浏览器专项；升级→只读降级→再升级回归；专用 CI `unified-skills.yml`。

## 验证与真实能力边界

隔离 PostgreSQL、虚构账号/文档和模拟 Provider；不读取正式用户记忆或聊天，不调用收费模型。公开 GitHub algorithmic-art 导入实测解析成功，4 文件、59784 字节，未安装或执行。此结果不表示该依赖脚本的技能全部能力能在本版本运行。

模拟普通 API 验证名称/简介选取 → list → read → resource → 五轮历史；模拟 Claude 外部协议与真实 Yanlan Bridge 验证相同工具的持久化、幂等、授权、new/resume/fork/配置重建。**没有把模拟结果视为真实模型自主选技、CLI 压缩行为或手机验收通过。**

具体测试计数、CI、生产发布和备份回执在本报告后续记录。Android 仅资源与桥接策略测试；已有安装包不会凭网页版发布自动获得新的本地页面，需要未来独立构建与手机升级验收。

## 发布与回退

仅发布已通过 CI 的不可变代码和独立 production dependencies，不共用旧依赖目录。上线前重新确认本项目 Generation、绑定和 CLI run 全部空闲；有活动任务则不切换。仅因现有 systemd 依赖短暂停止/启动 Yanlan 自己的后端与 Worker，Worker 保持原代码；独立 Gateway/Worker、Tunnel/GOST/Xray 不重启。

正式迁移前在停止本项目写入后建立数据库和附件/头像/原生 Session/配置/旧构建一致性备份，根私有目录保存。将数据库实际恢复至独立数据库，比较全部表与 sequence 指纹、约束和持久文件哈希；先在恢复库执行 0026，确认原表内容未改，再执行正式增量迁移。

回退不删新表、不恢复旧库覆盖新聊天、不返回不认识记忆版本的古老代码。保留当前构建的独立只读入口，HTTP 写入与数据库写入双层拒绝；停止自己的 Worker，保留新数据/Skill 文件/记忆保护，待修复后恢复正常入口。旧正式构建与配置另行保留。已在虚构隔离库验证旧 schema 升级、生成新记忆/聊天/Skill、只读访问与写入拒绝、再次升级数据仍在。真实备份、生产状态、运行版本另见发布记录。

## 手机验收

1. 登录正式檐岚，设置 → Skill；上传自己的简单 SKILL.md 或安全 ZIP，检查导入与文件原文；重复导入应无副本，同名异文应报冲突。
2. 伙伴 → Skill，只给一个伙伴授权。另一个伙伴仍关闭；全局禁用后不可使用，再开启恢复原选择。
3. 新建普通 API 对话，用自然语言要求使用已授权技能；查看工具调用，再继续几轮。无须斜杠命令，不应自动执行附带脚本。实际调用仍使用所选模型正常额度，由用户决定。
4. 用 Claude P 新对话做相同操作，之后继续会话；改变授权再发一轮。实际 CLI 与模型选择能力须此时确认。
5. Skill 详情浏览、滑动启禁删除、手机窄屏、页面返回、断网错误后重试；未登录新窗口不得读取 Skill 接口。
6. 正常聊天、附件、MCP、思考/回忆、停止和断线恢复做日常回归。不要对真实记忆做清空测试。

## 已知限制

无私有 GitHub、在线搜索、自动更新、脚本执行、Skill 商店或聊天快捷命令；GitHub 公共 API 限流会受控报错。嵌套多个 Skill 的整仓库需选具体 Skill 子目录，不自动批量安装。只读文本白名单以外文件不向模型开放。历史保留占用总配额，v1 没有自动历史垃圾回收。

依赖审计仍提示项目既有 Fastify/ajv/fast-uri 等依赖链漏洞；本轮新增 yaml/yauzl 未出现审计告警。未为此跨范围升级整个框架。

## 最终验证与发布记录

正式前端和后端均已更新为 **`012bdfea04a239ca700646232765d21d3039ac33`**（`012bdfe`）。Yanlan 自己的 Worker 保持 **`8ed37daa27bb873e78abacf2e45cec731f7f750c`**，健康与就绪检查均 200；因后端 systemd 依赖完成了空闲状态下的配套重启，没有重置原生 Session。独立 Claude Gateway/Worker、Tunnel、GOST、备用 Xray 的 PID 与发布前一致。

[最终 CI：39840877586，success](https://github.com/maocomet/yanlan/actions/runs/39840877586)。代码分支已推送，未覆盖默认 dev，未改 Tag 或构建 APK。

| 验证 | 结果 |
| --- | --- |
| ESLint、TypeScript、后端构建、脚本构建与 release fixture 验证 | CI 全部通过 |
| Vitest | 21 文件，200 测试通过 |
| 诊断与缓存 Node 测试 | 12 通过 |
| Skill 真后端浏览器验收（独立虚构数据库） | 15 检查通过 |
| 原聊天真实连接版 UI 浏览器回归（模拟上游） | 165 检查通过 |
| 原诊断浏览器场景 | 通过 |
| 开屏浏览器回归 | 23 检查通过 |
| Android 共用本地资源 | 494 资源打包；8 JS + 2 Python 检查通过；没有 APK 构建或真机验证 |
| 标准迁移验证器 | 空库、0010、v0.1、0012 → 0026；46 表、关键索引与约束；重复执行通过 |
| 记忆与 Skill 升级 / 只读回退 / 再升级 | 隔离库通过，新聊天、记忆和 Skill 内容保留 |
| 正式备份实际恢复 | 全部表与 sequence 指纹相符；约束有效；230 个持久文件 SHA-256 相符 |
| 恢复库先执行 0026 | 27 次迁移，原表数据指纹不变 |
| 正式数据库 | 27 次迁移；新增三表初始均空；未导入测试 Skill 或真实资料副本 |
| 正式访问 | `https://miao.maomao.im/`；两轮健康/Skill JS 均 200，匿名 Skill 接口均 401 |

正式发布前再次确认活动 Generation、原生绑定、CLI 运行均为零。已保留旧构建和根私有一致性备份，未将数据库或配置上传到 Git。备份是本机安全目录备份，**本轮未建立异地副本**。生产没有恢复旧库覆盖新数据，也没有删除迁移列。兼容只读回退工具与回执保留在服务器私有运维目录；回退拒绝写入，不清空任何新数据。

发布后结构化错误日志中的已检查条目均为此次匿名鉴权探测产生的 `authentication_error`，未见对应 5xx。这个结论只覆盖检查时间段，并非声明所有真实模型和 MCP 服务都已验收。

主要提交：`35f569c` 后端/迁移/统一工具，`53acac8` 真实前端/Android 兼容，`b02dcb1` 专项 CI/报告；`a94f340`、`0e96350`、`012bdfe` 补齐旧 schema 与完整迁移验证清单。旧验证器原先仍假定 18 次迁移，现已校正为真实 27 次，并实际完成全链升级。工作区旧的 dist/src 有既有权限限制；没有修改其权限，而是在全新可写发布目录重新编译并验证产物，CI 的标准脚本构建也通过。

手机可以从 [正式檐岚](https://miao.maomao.im/) 开始，先刷新一次获取带新 SHA 的静态资源。测试用的 [单文件 SKILL.md](examples/fictional-story/SKILL.md) 可另存为 `SKILL.md` 后上传；这份示例尚未装入正式库。界面截图来自虚构账号、隔离数据库：[Skill 库截图](screenshots/library.png)。

待人工确认：真实普通 API 与 Claude P 的自然语言选技、真实 CLI 的 resume/fork/重建交互、手机触摸滑动和旧 PWA 升级表现。自动化模拟通过不代表这些真实体验已经验收。用户未授权伙伴的 Skill 不应被该伙伴列出或读取；历史读取要对应原版本。现有已安装 Android APK 尚需下一次独立构建/签名流程，不能把本次网页版更新等同于 APK 已更新。

正式入口另完成了 Chromium 移动尺寸匿名浏览器检查：登录页正常显示，Skill 模块使用 `012bdfe` 的 rev 参数，JavaScript 页面异常为 0，匿名 Skill 请求为 401；没有读取正式私人数据。此检查不替代本人手机登录后的完整功能验收。

### 42501 权限修复

用户首次打开 Skill 页面报告 `database_error / SQLSTATE 42501`。原因是 0026 由迁移管理员执行，新表 owner 为迁移角色，而正式应用的有效角色为 `yanlan-v03`，缺少新表权限。此前基于迁移账号和匿名入口的发布检查没有覆盖这个差异；`pg_stat_activity.usename` 只反映登录角色，不能证明连接的有效 `current_user`。

已在线仅补充三表最小权限：package/grant 表 SELECT、INSERT、UPDATE，immutable file 表 SELECT、INSERT。未修改数据、表 owner、角色属性或 PUBLIC 权限，未重启服务，未改前后端构建 SHA。原授权和修复回执存放在根私有运维目录，修复后抽查未新增 42501 日志。这个权限补充不改变 27 次迁移的版本号。

新增 `ops/v03/skill-table-permissions.sql`（可重复执行的专用授权步骤），并补入私有发布工具的迁移后授权与校验。新增隔离数据库回归明确切换为非管理员有效角色：先重现 42501，再执行同一 SQL，验证导入、列表、文本读取、伙伴授权、禁用、删除，并确认未授予硬删除/文件 UPDATE/TRUNCATE 权限。该专项通过；原 9 项 Skill 数据库场景也通过。Lint 与 TypeScript 通过。未用正式数据做写入测试。
