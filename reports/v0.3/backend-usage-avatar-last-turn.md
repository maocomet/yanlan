# Yanlan：使用时长、伙伴头像、附件降级、免审批与最后一轮编辑

**后续状态更新：用户随后授权部署，已上线 CC 隔离验收环境；见 [部署记录](backend-features-preview-deployment.md)。下文“未部署”描述的是分支开发交付时的状态。**

日期：2026-10-17。开发基线 `b2048f9`；独立分支 `codex/yanlan-usage-avatar-last-turn-v1`。

## 交付状态与边界

五项功能已完成代码及隔离测试，**尚未部署，尚未修改生产数据库**。当前日记本验收入口仍运行原有 release，新功能不会因为本次提交立即出现在现有网址上。没有修改域名、现有 Yanlan 服务、Claude Worker、RikkaHub 服务或真实记忆；没有真实模型请求。

开发从当前已接通后端的日记本代码开始，未使用过时 dev。实际入口是 `ui/diary/live.js`，不是静态原型的虚构聊天。共享日记本渲染器只增加编辑时保留 DOM 的保护，避免流式重绘清除输入草稿。

## 1. 今日使用时间

新增 `src/usage/service.ts`、`src/routes/usage.ts`、`ui/diary/usage.js`，并接入服务端登录鉴权及小屋统计。

- `POST /api/v1/me/usage/heartbeat`：`started_at`、`ended_at` 为整数 Unix 秒；只记录当前登录用户。
- `GET /api/v1/me/usage/today?timezone=Europe/Berlin`：按用户浏览器时区返回当天累计秒数。
- 页面可见且最近五分钟有操作才计时，每十五秒上报；隐藏、空闲、退出暂停。不采集聊天文本。
- 单区间最长45秒，限制可回报时间范围；按 UTC 日期存储区间集合，重叠区间取并集，防止重发、多标签或多设备重复累计。查询按当地午夜划分，测试覆盖夏令时。
- 小屋显示真实统计；失败显示不可用，不伪造零值。

这是近似使用时长，不是精确计费：突然关闭可能损失最后不足十五秒，离线时间不补记。

## 2. 手动更换伙伴头像

新增 `PUT /api/v1/agents/:id/avatar`，请求 `{ "avatar_asset_id": "…" }`，要求有效登录会话。复用既有头像资产、有效性检查和历史记录，不改变存储结构。

基本资料页点击头像进入同一图库，支持选择与上传 PNG/JPEG/WebP，上传不超过2MiB。保存目标固定为打开图库时的伙伴，避免切页串用；个人头像仍走个人接口。手动变更记录为 `user_selected`，保留旧头像历史，不调用模型。

## 3. API 附件降级

修改 `src/context/attachment-parts.ts`、ContextAssembler、GenerationCreate、附件事件与类型，覆盖 OpenRouter、DeepSeek、GLM 和通用 OpenAI 兼容 API。

- 根据当前模型能力保留支持的原生图片/文件/音频；已有可用文本提取结果继续使用。
- 不支持的附件转为带文件名的明确占位文本，说明模型未读取附件、不得假装看过；原消息文字照常进入生成。
- 新消息及历史上下文都会处理，并冻结本次实际使用的附件内容类型；不改变原附件或旧冻结快照。
- 文件未就绪、权限问题等真实错误仍会报错；占位符不会绕过资产检查。
- Claude Code / external runtime 不在本次改动范围。

模型目录的能力声明仍需真实准确。测试证明本地创建、上下文与适配行为，未证明各供应商当前账号的实际多模态支持。

## 4. 本地工具与 MCP 免逐次审批

`PrivateToolRuntimeService` 默认不再要求写工具逐次审批。模型工具总开关、伙伴授权、服务器/工具选择、绑定 Generation、实际调用时权限复查、幂等与审计继续生效。关闭或未授权的工具仍不能执行。

旧审批路由和兼容事件保留；历史审批测试明确启用兼容开关。没有修改其他 Claude Worker 的权限或启动参数。取消审批意味着已授权写工具可以直接产生效果，请按实际需要保留伙伴工具授权。

## 5. 最后一轮编辑与重新生成

主要文件：`src/chat/turn-selection.ts`、`src/routes/last-turn.ts`、`src/chat/generation-create.ts`、`src/chat/retry.ts`、`src/chat/lifecycle.ts`、ContextAssembler、消息/Generation repositories、`ui/diary/last-turn.js`、`ui/diary/live.js`。

### 操作与接口

仅支持由后端管理上下文的普通 API 会话：

1. 长按最后一条用户消息，选择编辑，在原气泡内修改，点击“保存并重新生成”。桌面支持右键；键盘支持 F2/Shift+F10。
2. 最后一轮提供重新生成与 `‹ n/N ›` 回复版本切换。选择旧版本也恢复其对应用户文本，避免旧回答配新问题。
3. `GET /api/v1/conversations/:id/last-turn` 返回支持情况、当前用户文本、版本号、选中 Generation、回复版本及应隐藏的旧输出消息 ID。
4. `POST …/last-turn/generate` 接受 `message_id`、`expected_content`、`expected_version`、可选新 `content`。UI 始终重新组装上下文；同内容重新生成不额外制造文本修订。
5. `POST …/last-turn/select` 接受 `message_id`、`generation_id`、`expected_version`。只允许切换最后一轮的终态版本，生成中须先停止。

### 正确性与保留数据

- 编辑前先检查会话及版本，再通过后端 abort 并确认原 Generation 终止，随后在事务中重新校验、保存修订、创建新 Generation 并更新选中版本。执行器在提交后启动。
- 保留旧消息、修订、Generation、输出及版本关联；不硬删除历史。原普通 PATCH 的300秒限制不变，新接口使用“最后一条用户消息 + 内容/版本比对 + 会话锁”的独立规则。
- API HistoryBuilder 只继承选中且用户文本匹配的完成版本；遗留无选择指针的会话取最新匹配完成版本。重建同一轮时排除整轮旧上下文，不只排除旧用户文本。
- Retry 拒绝过期用户版本、未选中回复和非最后一轮的旧快照；重建标记隔断旧工具结果继承，避免旧回答或旧工具输出混入新版本。external/Claude Code 继续原逻辑。
- 幂等键、会话锁、版本号及单 active Generation 约束共同防止重复提交；浏览器刷新使用服务器选择状态恢复。流式旧回调不能覆盖新生成状态；失败保留编辑草稿。
- 事务失败会回滚消息修订与选择。已经 abort 的旧任务不能恢复运行；新模型执行失败保留失败版本，不自动额外消费重试。

### 明确限制

- 不提供历史树、较早用户消息编辑、Claude Code session/resume/fork 编辑。
- 旧式“多个用户消息同时作为一个 Generation trigger”的轮次明确拒绝编辑，避免丢掉同批其他消息；普通日记本单消息轮次支持。
- 切换旧回复只改变后续上下文，不撤销工具已经造成的外部副作用。
- 不包含真实模型、供应商配额或手机手感验收。

## 数据库、发布与回退

只新增两张表：

- `drizzle/0018_usage_daily.sql`：`user_usage_daily`，用户/UTC日期联合主键、`int8multirange` 区间；需要 PostgreSQL 14 或更新版本。
- `drizzle/0019_turn_selection.sql`：`chat_turn_selection`，用户消息主键、Generation 外键、递增版本号及约束。

在本次新建的 PostgreSQL16隔离库 `yanlan_features_20261017_test` 应用全部迁移，并验证重复运行不重复应用（20个迁移记录、区间类型及四项选择表约束）。没有连接生产数据库运行迁移或测试。测试结束后已准确停止本次创建的隔离 PostgreSQL，确认其 Unix socket 不再接受连接；保留临时数据文件供追查，没有清理其他资源。

后续部署需独立安排：先备份并验证恢复路径，在新隔离验收实例应用迁移并部署本分支，再人工验收，最后才考虑正式服务更新。现有部署脚本会拒绝包含新 schema 的简单热更新，不能直接复用来绕过迁移流程。

回退时保留全部数据与新增表，切回原代码/入口；不要自动反向删除表或旧版本记录。正式更新前需单独核对跨版本写入语义，尤其避免旧后端继续对已经编辑的会话写入未经选择过滤的上下文。

## 自动化验证与证据

所有 DB 测试显式设置 `TEST_DATABASE_NAME` 和 `TEST_DATABASE_URL` 指向本次 Unix socket 隔离库。执行器与供应商均为虚构 fixture，无付费请求、真实凭据或真实记忆。

- 21个测试文件，225/225通过：最后一轮、使用时长、头像、附件、ContextAssembler、创建/重试/停止及竞态、生命周期、工具结果继承、MCP、CC桥接、权限及幂等。日志 `/tmp/yanlan-features-suite-final.log`。
- 补充四类 API 提供商带不支持图片/文档创建 Generation 的真实本地接口测试，检查冻结占位符；补充运行 `tests/last-turn.test.ts` 共19/19通过（原15项加新增4项），日志 `/tmp/yanlan-features-last-turn-supplement.log`。合计229项不同后端检查已通过，未声称重新跑了一次完整229项套件。
- 真实日记本代理 + 虚构 HTTP 后端 + Chromium：71/71；含长按、行内编辑、失败草稿、重复点击、生成中编辑、版本切换、刷新、头像隔离、使用时长及320/390/768/1280宽度。日志 `/tmp/yanlan-features-browser-final.log`。
- 独立原型回归143/143，无页面错误；日志 `/tmp/yanlan-features-prototype.log`。这不是实际后端功能验收。
- `npm run typecheck`、`npm run lint`、`npm run build` 通过；新增四项测试后再次运行 typecheck/lint 也通过；日志 `/tmp/yanlan-features-{typecheck,lint,build}.log`。
- 迁移重复执行检查：`/tmp/yanlan-features-migrations.log`。日志是本次机器上的临时证据，不作为仓库永久文件。

可重跑的相关命令（先提供明确的隔离测试库变量）：

```sh
npm run typecheck
npm run lint
npm run build
npx vitest run tests/last-turn.test.ts tests/usage.test.ts tests/diary-usage-client.test.ts \
  tests/avatar-route.test.ts tests/avatar-tools.test.ts tests/attachment-parts.unit.test.ts \
  tests/gate4a-attachment-context.db.test.ts tests/context-assembler.unit.test.ts \
  tests/context-assembler.db.test.ts tests/generation-create.test.ts tests/generation-retry.test.ts \
  tests/generation-abort.test.ts tests/generation-abort-race.test.ts tests/generation-lifecycle.test.ts \
  tests/tool-call-retry.test.ts tests/mcp-bridge-service.test.ts tests/mcp-bridge-private.test.ts \
  tests/cc-bridge-fullchain.test.ts tests/tool-approval.test.ts tests/tool-approval-route.test.ts tests/idempotency.test.ts
node ui/diary/browser.test.mjs
node prototypes/diary-v1/browser.test.mjs
```

浏览器测试需要 Playwright Chromium 和其系统依赖；本机使用已有 `/tmp/yanlan-v03-browsers` 及对应 fontconfig/动态库目录，未安装或升级项目依赖。

## 提交记录

- `e97f817` 使用时长后端、迁移及客户端统计基础。
- `6d717a4` 手动伙伴头像接口和历史记录。
- `38b4100` API 不支持附件的占位符路径。
- `db20c34` 已授权工具默认免逐次审批。
- `0684890` 使用时长去重、暂停与日期边界测试。
- `6504037` 头像、附件、免审批权限回归。
- `099731f` 最后一轮事务化编辑、版本选择、历史及工具上下文隔离。
- `096dfe0` 实际日记本前端接线与浏览器验收。
- `74c6e5d` 四类 API 生成入口的附件占位符补充测试。
- 报告提交可通过本分支 `git log` 查看。

## 隔离部署后人工验收步骤

以下是待部署后的步骤，当前旧网址不能用来验收本分支：

1. 登录后在小屋活动两分钟，查看时长；隐藏页面/空闲后确认停止增长，多标签不成倍计数。
2. 在伙伴A基础资料上传并选择头像，重新进入确认保存；伙伴B和个人头像不变。
3. 选择不支持图片/文件的 API 模型，附图和文档发送文字；确认能回复且明确未读取附件。用支持的模型检查原生附件回归。真实请求需另行授权。
4. 仅给A授权某个无副作用的本地/MCP测试工具，确认无需审批；关闭授权后不可调用，B不受影响。
5. API聊一轮，长按最后用户消息修改并重新生成；分别覆盖完成、失败、主动停止、生成中状态。检查旧回复可切换、刷新恢复，下一条只继承当前选中问答。
6. 连点保存、断线重试、切页后回来，确认不重复生成。检查 Claude Code 没有出现不支持的编辑入口，原会话恢复不变。

自动化通过、隔离数据库验证与真实模型/手机/生产验证分别记录；本次只完成前两类及虚构协议浏览器验证。
