# 纸页 UI：外观、头像图库、实时墨迹与关系星图

2026-10-17。基于已部署业务版本所在分支的 `f262b15`，建立独立分支 `codex/yanlan-paper-stream-memory-ui`。本轮只改前端、交互、前端验证及独立预览运维，不改数据库 Schema、模型协议、Generation/Retry 语义、记忆召回、工具执行或原有权限。

## 实现内容

### 外观与图库

- 外观 Header 只显示“外观”，下方只有 Spark 开关与1～100整数字号；去掉重复标题、说明和原有装饰介绍，下面留白。
- Spark 开关立即生效，保存失败恢复原值；关闭时隐藏并停止当前播放，原拖动位置与互动不变。
- 字号通过既有版本化 `/me/preferences` 的 `diary_v1.fontSize` 保存；`sparkEnabled` 同理。没有新表或独立存储服务。
- AI 正文、用户正文及气泡内边距/圆角一起缩放，思考字体为正文的78%，代码字号按正文相对缩放。设置控件本身维持可操作大小，选到1px也能改回。
- 头像图库与选择弹层均采用四列，不显示文件名；末尾是头像框内的加号上传入口。图库上传只增加资源，不擅自修改个人或伙伴当前头像；在头像选择弹层上传继续沿用原来的目标归属和保存逻辑。

### 等待、真实思考与正文

保留后端现有事件和 `message.content` / `message.reasoning`。`ui/diary/live.js` 继续独立累计 `text.delta` 与 `reasoning.delta`，序号去重、断线 Last-Event-ID、完成后读取服务器消息等逻辑不变。

- 从消息开始提交起，在新 AI 区域显示默认折叠的“它在想…”与三颗轻微起伏的墨点。等待占位只存在于 DOM，不写成假消息或假思考。
- 墨点位于正在生成的正文下方，随实际内容自然下移；正常完成、主动停止或明确失败后移除。断线重试用尽时停止动画并保留“服务器可能仍在生成”的状态及停止入口，不伪造完成。
- 点击入口以300ms高度/透明度过渡展开、收起；没有醒目边框或绿色描边。展开但尚无公开内容时显示界面状态说明，不制造推理。
- `ui/paper-stream.js` 先用既有 Markdown/DOMPurify/数学渲染生成安全 DOM，再协调更新。保留未改变节点，只给新增文字约200ms淡入，不模拟打字、不重播已显示整段，也不改变流式请求。
- 思考正文同样使用既有 Markdown 渲染，支持中文、换行和代码；半截 Markdown 随真实 chunk 补全。数学节点按原渲染结果保留为原子单位。
- 思考内部只在读者未上滑时跟随；主消息列表沿用底部跟随，上滑后不强拉。卡片、长文本及 reduced-motion 都有对应处理。
- 最新一轮编辑草稿仍受原 DOM 保护；没有重写聊天系统或改变停止/重试语义。

**API 支持边界：**现有 OpenRouter、DeepSeek、GLM、通用 API 公开字段可以经 `reasoning.delta` 显示并保存；实际是否返回取决于模型及配置。非流式请求只能按接口实际到达粒度更新，不伪装成流式。

**Claude P 支持边界：**现有 Worker 使用官方 `--include-partial-messages`，只将公开 `stream_event/content_block_delta/thinking_delta.thinking` 转为思考事件；签名、未知字段和工具日志不作为思考。事件链路的假 CLI/协议测试通过，但本轮没有向真实 Claude 或供应商发请求，所以不能保证每个实际会话都会提供可见思考。没有公开内容时只显示等待，结束后不保留虚假入口。

### 海洋星图与人物卡片

`ui/relationship-stars.js` 是独立、无网络写入的数据驱动组件；数据形状保留 `{id,owner,data:{name,…}}`。

- 海洋不再显示列表切换与两个归属标签，初始 AI 视角；右滑到猫猫，左滑回 AI，另提供方向键等效操作。
- 中心不规则手绘星星：AI 淡金，猫猫抹茶绿；深蓝留白底色，少量星屑和克制呼吸动效。
- 外围是细小散点，隐藏人物姓名，不绘树、规则轨道或机械均分圆。按 ID 的确定性随机候选选点和最小距离约束避免重叠，扩大至44px点击区域。这里的距离只服务构图，不伪造关系亲密度。
- 每页最多12个真实人物，更多可翻页；不足6个不虚构填充。空列表保持空态，保留原搜索/新增功能。
- 选中点高亮，弹出名字居中的人物卡片；去掉 X 和“资料/事件”标签，点击外部关闭，右滑进入事件，左滑返回。原字段与编辑/删除能力保留。

### 固定资料与完整拖动保存

AI档案、猫猫档案、纪念日、亲密偏好卡片去掉标题、X、编辑/追加/菜单，直接显示文字。卡片尺寸固定，文字随全局字号变化，长内容在卡内滚动。双击或触屏双点进入编辑，键盘 Enter 同样可进入。

`ui/star-save.js` 提供独立可复用保存轨道：从右侧手柄向左完整拖过三颗星，灰色虚线逐渐成为金色实线，经过的星点亮；完全到达左端并释放才调用原记忆更新接口。部分拖动、取消触摸或只点击都不保存。键盘左箭头移动，完全到端点后 Enter/Space 保存。

卡片外点击/ Escape 退出，不提交草稿；保存中阻止重复提交。接口失败保留编辑文本并重置轨道供重试。字段、关键词、ALWAYS归属、修订和原有权限保持原逻辑。未复制、导入或读取任何私人记忆。

## 文件与职责

| 文件 | 变化 |
| --- | --- |
| `prototypes/diary-v1/app.js`、`style.css`、`index.html` | 实际联网前端也复用的纸页渲染器：外观、图库、等待态、折叠、稳定渲染接线 |
| `ui/diary/live.js`、`serve.mjs` | 偏好与头像上传绑定、流中断状态、明确静态资源白名单 |
| `ui/paper-stream.js` | 安全 Markdown 结果的增量 DOM 协调与新墨迹动画 |
| `ui/memory-scene.js`、`ui/diary/memory.css` | 原有记忆读写界面的星图、卡片、滑动与固定资料编辑 |
| `ui/relationship-stars.js` | 可复用稳定散点星图，不持有真实数据或发请求 |
| `ui/star-save.js` | 完整拖动才提交的可访问保存手势 |
| `prototypes/paper-ui-review/` | 独立前端预览服务器、明确虚构的内存 Demo 数据、浏览器交互测试 |
| `ui/diary/browser.test.mjs`、`prototypes/diary-v1/browser.test.mjs` | 实际渲染器与原型回归；假后端、无模型调用 |
| `ops/diary/install-paper-ui-review.py` | 只创建两个新的预览单元，拒绝覆盖已有单元，不改后端或原入口 |

## 参考资料与 Skill

阅读并仅借鉴交互、状态与布局思路，没有安装整套 React/Tailwind 框架或新增项目依赖，没有直接拷贝第三方组件实现：

- [assistant-ui Reasoning](https://www.assistant-ui.com/elements/reasoning)、[Thinking Indicator](https://www.assistant-ui.com/elements/thinking-indicator)、[Streaming Text](https://www.assistant-ui.com/elements/streaming-text)：公开内容披露、独立流状态、滚动跟随。
- [Streamdown Animation](https://streamdown.ai/docs/animation)：只对新文字做轻柔淡入，本项目不使用 blur 动画。
- [elements Skill](https://github.com/assistant-ui/skills/blob/main/assistant-ui/skills/elements/SKILL.md)、[streaming Skill](https://github.com/assistant-ui/skills/blob/main/assistant-ui/skills/streaming/SKILL.md)、[streamdown Skill](https://github.com/vercel/streamdown/blob/main/skills/streamdown/SKILL.md)。
- [frontend-design Skill](https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md)：按既定纸张风格控制留白、层级与动效。
- [handdrawn-diagrams Skill](https://github.com/ongjin/handdrawn-diagrams/blob/main/skills/handdrawn-diagrams/SKILL.md)：只参考轻微不规则轮廓；其静态图模板不适合本次互动组件，没有强行套用。
- [node-link-and-diagram-layout Skill](https://github.com/openai/plugins/blob/main/plugins/build-web-data-visualization/skills/node-link-and-diagram-layout/SKILL.md)：仅取稳定性、避重叠、手机点击区域的原则；本次按用户要求不使用树布局。

## 验证与人工验收

自动化结果和预览地址见本报告后续交付记录。所有模型测试使用假端点、CLI fixture，全部记忆交互测试使用内存 mock。没有进行真实模型调用、生产迁移或私人记忆测试。

待人工验收：真机双点编辑与拖动手感，1～100字号的个人舒适范围，不同真实供应商公开字段与 Claude P 的实际可见输出，长回复滚动手感。测试通过不等于这些已获得人工验收。

建议从外观设置 Spark/字号开始，再试头像图库加号；聊天发送后观察墨点、展开/收起、上滑与停止；海洋右滑切换归属、点星点看人物并右滑看事件；固定资料双击后先拖一半确认不保存，再完整拖动确认保存。

## 本轮交付记录

独立预览：**https://dish-fall-mixed-proc.trycloudflare.com/**，沿用现有验收账号登录，连接的是已有 CC 验收后端，不是新数据库。用户手动保存头像、偏好和记忆会写入该验收后端；本轮自动化没有对真实记忆执行这些操作。

独立无登录 Demo：**https://dish-fall-mixed-proc.trycloudflare.com/review/**。这里的12位 AI 人物、8位猫猫人物及固定资料全部是明确的内存 mock，不读写后端，可先放心试星图、人物卡片、保存手势和墨迹示例。刷新即还原。

业务前端快照：`b73910ec9146ea51fb174088d805af7726d985e5`，路径 `/home/codexdev/workspaces/yanlan-paper-ui-releases/b73910ec9146ea51fb174088d805af7726d985e5`。后续提交只补测试、运维与记录。

只新建 `yanlan-paper-ui-review.service`（127.0.0.1:4526）、`yanlan-paper-ui-review-tunnel.service`（指标4527）。原验收前端、后端、专属 Worker 及 RikkaHub 两个单元在预览创建前后 PID 均未变化。没有更新正式环境或原临时网址。临时 Quick Tunnel 地址在隧道重新启动后可能变化。

自动化实测结果：

| 层次 | 结果 | 证据 |
| --- | --- | --- |
| 联网渲染器 + 虚构 HTTP 后端 | 92/92 | `/tmp/yanlan-paper-live-delivery.log` |
| 星图、固定卡片、手势、Markdown 协调 | 24/24 | `/tmp/yanlan-paper-interactions-acceptance.log` |
| 原型回归 | 143/143 | `/tmp/yanlan-paper-prototype-final.log` |
| API Runtime / CC Worker 协议测试，假端点/CLI | 115/115，6个文件 | `/tmp/yanlan-paper-stream-backend.log` |
| typecheck、lint、build | 通过 | `/tmp/yanlan-paper-{typecheck,lint-delivery,build}.log` |

92项包括原71项回归，以及即时等待、默认折叠、真实 reasoning 先于正文、收起后累积、交替追加、断线重放、用户滚动保护、完成/错误停止、无思考模型、刷新恢复、Spark/字号持久化、1与100边界、四列头像和只上传不改当前头像。24项包括固定卡片尺寸、字号绑定、完整/部分拖动、只提交一次、人物事件导航、外部关闭、320/390/768/1280宽度、键盘等效操作、reduced-motion和不完整代码块/XSS防护。触屏不同浏览器的真实手感仍需人工验收。

复跑命令：

```sh
npm run typecheck
npm run lint
npm run build
node ui/diary/browser.test.mjs
node prototypes/diary-v1/browser.test.mjs
node prototypes/paper-ui-review/browser.test.mjs
npx vitest run tests/deepseek-runtime.test.ts tests/glm-runtime.test.ts tests/openrouter-runtime.test.ts \
  tests/cc-worker-protocol.test.ts tests/cc-worker-runtime.test.ts tests/cc-worker-server.test.ts
```

浏览器需要 Playwright Chromium 及系统依赖，本机使用既有 `/tmp/yanlan-v03-browsers`、fontconfig和动态库目录，未新增 npm 依赖。全部测试未读取运行凭证、手机数据库或真实记忆，没有真实模型请求。公网只验证未登录页面和 mock Demo，不声称已代用户完成真实模型验收。

提交：`b73910e` 实现；`fb21094` 浏览器测试；运维及报告提交见本分支 Git 历史。

回退：关闭新预览页面，继续用原验收入口即可。需要撤下时只停用本次两个 `yanlan-paper-ui-review*` 单元，不操作后端/Worker/原入口。切回入口不会撤销用户已经通过正常接口保存的偏好、头像或记忆；不自动执行数据回滚。本轮到此停止，不扩展后续功能。
