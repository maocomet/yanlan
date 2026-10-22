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
