# Yanlan UI 第二轮开发与验收

日期：2026-10-16。范围以本轮最后确认的完整 UI 设计为准，包含联系人、记忆世界、设置中的 Provider 入口及金色星光；保留第一轮聊天按钮、公开摘要和 Spark 实现。没有开发语音、日夜轮转或其他后续功能。

## 打开和验收

入口：https://delete-kodak-pubs-shine.trycloudflare.com/app/ 。使用现有验收账号登录。若 PWA 提示新版，请先保存编辑内容、退出编辑页，再更新；也可用浏览器直接打开。此地址是 CC 隔离验收实例，正式域名尚未切换。

1. 首页不再显示原搜索栏、管理/头像/同步栏。点击联系人标签查看圆形头像、名称、较浅模型名和独立「编辑」。底部设置入口保留全局设置、头像图库等能力。
2. 编辑联系人：居中头像和名称，下方依次为提示词、记忆、本地工具、MCP 工具、其他设置。各子页按保存按钮保存后返回、重新进入检查；创建第二个联系人，确认配置没有串用。
3. MCP 工具页：按服务器展开，分别选择服务器和工具，再保存。关闭服务器会禁用该联系人对其工具的使用，并保留工具选择；全局连接及其他联系人不会因此关闭。全局 MCP 连接设置仍负责 URL、认证、自定义请求头与工具发现。
4. 记忆页启用记忆后打开记忆世界：小河分隔星空、天空、海洋。星空月亮是 AI 档案，三颗大星分别是猫猫档案、纪念日、独立亲密偏好。右上角＋新建约定或具体亲密记录，小星星与大星星是不同 ID 的条目。
5. 记忆卡片直接显示文字，无外围文字边框；双击文字或点编辑可修改。小记忆光点切换 MANUAL→RECALL→ALWAYS；RECALL 无关键词时需填写后保存。新增和删除均需用户明确操作，固定资料采用清空而不是删除。
6. 天空：日常金色、AI 观点薄荷色、猫猫观点玫瑰色；观点修改需原因，并保留历史。海洋：切换 AI/猫猫社交，默认关系图，可切列表；点击人物显示资料，事件标签或右滑进入事件，可增改事件。
7. 设置→Provider 与模型：标题右侧＋添加兼容提供商，新增项排在已有提供商之后。原手动模型、模型发现、连接编辑和服务器端加密继续复用。
8. 手机上检查卡片双击/右滑、键盘弹出、返回和按钮触达。聊天发送→X→停止、公开摘要折叠、Spark 互动沿用第一轮，并已做自动化回归。

新界面的操作按钮采用无边框样式；键盘焦点提示保留。金色星光缓慢漂移、呼吸，支持减少动态效果，装饰层不拦截点击。

## 实现和边界

| 文件 | 主要修改 |
|---|---|
| `ui/contacts.js` | 联系人独立编辑与五个子页；绑定既有配置/API；保存期间防重复操作；异步响应避免覆盖另一个联系人的页面 |
| `ui/memory-scene.js` | 三个记忆世界、文字卡片、分类/读取规则、人物关系图与事件、搜索、真实 CRUD 与观点修订 |
| `ui/providers.js`、`ui/manage.js` | Provider 在设置中追加；复用原提供商编辑器；区分全局 MCP 连接与联系人授权 |
| `ui/v6.html` | 紧凑联系人行、模型名、编辑入口、首页栏移除、底部设置入口 |
| `ui/constellation.css`、`ui/constellation.js` | 手机/桌面布局、河流动画、无边框按钮、轻量金色星光 |
| `ui/app.js`、`ui/sw.js` | 登出清理私密页面状态；编辑期间延后 PWA 更新；shell 0.3.4 缓存新增静态模块，不缓存 API |
| `ui/gate75.js` | 移除旧 OB 模式入口，保留原助手创建、模型与头像审批流程 |
| `src/server/app-ui.ts` | 新模块静态文件白名单 |
| `src/server/app.ts` | 工具目录包含已发现但当前未授权的工具，便于真实权限编辑；停用 Yanlan OB 自动召回及 breath_search 暴露 |
| `src/managed-memory/service.ts`、`routes.ts` | 旧 OB 配置读取为关闭；新设置不接受 OB；亲密偏好单独空白 ALWAYS 条目；经过认证的助手专属档案查询 |
| `tests/v03-memory.test.ts`、`tests/v03-integration.test.ts` | 空白初始化并发幂等、OB 兼容、助手隔离、权限真实执行链测试 |
| `tests/browser/ui2-flow.mjs`、`v03.browser.mjs`、`ui/tests/gate6.browser.test.mjs` | 新 UI 保存/导航/多服务器授权/记忆卡片/窄屏与第一轮聊天回归 |

没有数据库 Schema 或 migration 修改，仍为 18 个 migration、41 张 public 表。数据库原有三种 fixed_slot 约束保持不变；大星星「亲密偏好」使用现有 NORMAL/INTIMACY/ALWAYS 独立条目，关键词 `__yanlan_intimacy_preferences` 标识，绝不汇总或搬移具体亲密事件。仅启用新记忆/初始化时补建空白条目；没有预置用户记忆文本，也没有写记忆 Skill。

按本轮明确授权，Yanlan 新生成不再调用旧 OB 召回，工具目录标记旧 breath_search 不可用。未删除 OB 数据、共享 MCP 服务、其他项目配置或历史消息/已冻结上下文。

本地/MCP 开关复用现有 `agent_settings_v03.tools` 和 `agent_mcp_link`，工具声明与执行时继续使用服务端权限校验，没有重写协议或执行器。工具名称冲突、全局停用、模型不支持工具等情况显示真实限制。

## 验证记录

测试均为独立测试库和虚构数据、模拟 Provider/MCP，没有真实模型调用。UI 自动化通过不代表真实模型召回或真实外部 MCP 已获人工验收。

| 检查 | 结果与证据 |
|---|---|
| `npm run build` / `npm run build:scripts` / `npm run lint` | 通过；`/tmp/yanlan-ui2-build-anchors.log`、`scripts-delivery.log`、`lint-final-ui.log` |
| `vitest run tests/v03-memory.test.ts tests/v03-integration.test.ts --retry=0` | 18/18；`/tmp/yanlan-ui2-anchors-tests.log` |
| Bridge / tool-set 回归 | 5/5 + 18/18；`/tmp/yanlan-ui2-backend-r3.log`（当次另一个新增测试断言失败，之后已修正并单独通过，不将当次整体称作全绿） |
| HTTP→Generation→Runtime→MCP 权限链 | 5/5；`/tmp/yanlan-ui2-permissions-real-path.log`。模拟模型强行请求禁用工具不会发往 MCP，启用后成功，关闭服务器后再次阻止，另一联系人不受影响 |
| `node ui/tests/gate6.browser.test.mjs` | 38/38；`/tmp/yanlan-ui2-chat-regression-r3.log`。发送/X、停止成功/失败重试、流式摘要、Spark、附件与 PWA 回归 |
| Gate5 富文本浏览器回归 | 9/9；`/tmp/yanlan-ui2-richtext.log` |
| `node tests/browser/v03.browser.mjs` | 最终通过，页面无 JS 错误；`/tmp/yanlan-ui2-browser-ready.log`。覆盖真实 API/测试 PostgreSQL 与手机/桌面浏览器，尚不等于真实手机设备验收 |

浏览器环境使用项目既有临时 Chromium 及依赖；数据库只连接 `/tmp/yanlan-v03-pg`。截图位于本目录 `screenshots/`，全部为虚构测试资料。

## 已知限制

- 现有后端没有用户直接上传联系人专属头像的接口。本轮保留已有头像展示、备用表情编辑，以及助手选择头像→用户批准和全局图库流程，没有制作假上传按钮。
- 联系人涉及多条既有 API 的保存不是数据库原子事务；部分失败会明确提示「未全部完成」并允许重试，不会假报已全部保存。
- 管理列表沿用最多 500 条记忆/200 位人物；提供搜索；固定资料有单独查询，不受普通记忆前 500 条限制。关系图手机每页 6 人、桌面每页 12 人。
- 新的亲密偏好是普通 ALWAYS 条目，未新增数据库级 fixed_slot 保护；页面按实际规则显示状态，不声称它有不存在的固定槽约束。
- 触屏双击、右滑、系统表情字体、软键盘和低性能手机动画体验仍需人工验收。所有真实模型与外部 MCP 调用仍待用户自行验收或另行授权。
- 没有正式域名切换，没有停用 US2 Yanlan，没有修改 RikkaHub Claude P、旧 Worker、Gateway、OB 或馥夏服务。

## 部署与回滚

本轮只更新 CC 已有隔离验收实例，沿用后端/独立 Worker/数据库/附件的部署关系。发布前进行私有备份并验证数据库恢复与附件校验，保留旧 release。部署代码提交为 `88419723d6ce1c98aece5f35e58679466c1037a6`，后端提交为 `7d8f357`；均在 `codex/yanlan-v0.3`。私有备份为 `/var/backups/yanlan-v03/20261016T161922Z`，独立恢复验证通过。旧 release 保留，数据库及用户现有验收记录没有清空。

实际 HTTPS `/meta` 返回上述部署 SHA，`/readyz` 数据库检查通过；公开 contacts.js、memory-scene.js、providers.js、sw.js、constellation.css 与源文件 SHA-256 一致。专属 Worker 重启后已本地 ready；18 项实际环境探针通过，覆盖专属数据库/18 migration、保留登录、虚构联系人/记忆 CRUD 与隔离、附件上传/认证读取、Worker ready、模型仍如实标记未验证、后端无法读取私密凭证路径。所有探针虚构数据按脚本清理，真实模型请求为 0。首次紧接重启的探针返回通用失败，重试通过，未将首次结果隐藏或算作成功。

CC 原 staging 进程 `387114/387153`、RikkaHub Claude P 原进程 `881334/836404` 在发布后仍存在，未重启；独立验收隧道 PID `1124942` 未变化。没有操作 US2 服务或正式路由。最终停止本轮 `yanlan-ui2-postgres-test.service` 临时集群，系统 PostgreSQL 与三个验收服务继续运行。

没有进行整机重启测试、真实收费模型请求或真实外部 MCP 端到端调用；正式生产切换和手机人工体验验收仍未执行。

代码回滚目标为更新前 `26f491d3c1d6ece8641e38e71b4285a9107d7219` 的不可变 release；将 `/opt/yanlan-v03/current` 原子切回它、同步后端 BUILD_ID，仅重启验收后端与其独立 Worker。无需反向 migration；不恢复旧数据库覆盖新数据。正式域名/US2 迁移不属于本轮 UI 验收发布操作。
