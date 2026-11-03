# 日记本新 UI 接入 CC 后端：交付与验收记录

后续新旧 UI 混用修复见 [日记本 UI 统一记录](diary-ui-unification.md)，本页保留初次接线历史。

日期：2026-10-17。状态：**新 UI 已连接 CC 既有真实验收后端，独立 HTTPS 入口已部署；正式域名未切换。真实账号登录后的模型/工具联调等待用户手动验收。**

新入口：**https://mods-buffalo-hometown-field.trycloudflare.com/**。使用原 CC Yanlan 验收账号与云端密码。新域名不会自动继承旧域名的 Cookie，需要首次登录；不是新建账号，也没有重置密码。

这不是原型模拟版。已登录后的消息、配置、记忆管理、头像等请求使用 CC 后端；不会将原型的虚构记录或浏览器 localStorage 导入数据库。实际聊天会使用所选模型的账号或供应商额度，本轮没有由开发者发起真实模型请求。

## 部署关系与保留项

| 组件 | 实际位置/状态 |
|---|---|
| 新 HTTPS 入口 | `yanlan-diary-connected-tunnel.service`，仅本任务专用 Quick Tunnel；metrics 仅 `127.0.0.1:4519` |
| 新前端 + API 反向代理 | `yanlan-diary-connected.service`，仅 `127.0.0.1:4518`，用户 `codexdev` |
| 新前端不可变 release | `/home/codexdev/workspaces/yanlan-diary-live-releases/4f0d455eefb55648dfe92ab17f891cce41ae7f75` |
| 真实验收后端 | 原 `yanlan-v03-preview.service`，`127.0.0.1:4503`；build `88419723d6ce1c98aece5f35e58679466c1037a6` |
| 后端启动时间 | `2026-10-16T16:19:55.197Z`，本轮未重启；`readyz` 200 |
| 数据库、附件、Worker | 沿用这个后端已有的隔离验收环境，没有读数据库连接串、复制私人记录、执行迁移或改变 Worker 配置 |
| 旧 CC 前端 | **https://delete-kodak-pubs-shine.trycloudflare.com/app/**，匿名打开 HTTP 200；保留作为回退入口 |
| 独立设计原型 | **https://rings-pink-lie-suited.trycloudflare.com/**，继续只展示示例，不是本次真实测试地址 |

两个新 unit 均为 enabled/active，配置为开机启动和失败重启；尚未重启整台 VPS，因此不声称做过整机冷启动演练。每个单元内存上限 192MiB，部署后采样实际约 19MiB/17MiB。它们不加载后端环境文件或模型凭据；隧道显式使用空配置/空 origin cert，不复用原隧道认证配置。临时域名在隧道重启后可能变化，不视为正式域名。

对部署前后的 `yanlan-v03-preview`、`yanlan-v03-worker-preview`、`claude-p-gateway`、`claude-p-worker` 的 ActiveState/MainPID/ActiveEnterTimestamp 做了逐字比较，保持一致。没有启停 RikkaHub Claude P 或其他项目，没有操作 US2 服务，没有修改正式 DNS、域名、反向代理或原有隧道。`git diff 8841972..HEAD -- src drizzle package.json package-lock.json` 为空，当前接线参考的后端契约与运行版本对应。

## 主要实现与边界

- `ui/diary/live.js`：独立真实数据适配器；安全 Cookie 登录/续期、失效清屏、退出；分页读取、版本化偏好、串行配置写入；伙伴/模型/工具/头像/聊天/SSE 接线。密钥不存本地、不放 URL、不记录请求正文。
- `ui/diary/serve.mjs`：固定 `127.0.0.1:4503` 代理，不能指定任意目标；保留 Host/Origin/Cookie/幂等和 SSE 续读头，后端继续负责 CSRF/权限校验。静态文件显式白名单，所有响应 no-store，CSP 不允许外站脚本和 API。
- `prototypes/diary-v1/app.js`：为既有日记本渲染增加显式 live host 挂点。未加载适配器时保持原型行为；真实模式不读取示例保存、不调用模拟生成/模拟配置保存。新增异步导航序号和当前会话状态绑定，防止旧请求把页面带回去。
- `prototypes/diary-v1/style.css`：只将手绘开关的原生 input 选择器从表单祖先解耦，以便共享管理组件正确使用同一个开关；原型视觉设计不重做。
- `ui/manage.js`：仅增加可选的单 Provider 过滤参数并贯穿保存后刷新，旧两参数调用保留；完整复用原 MCP 加密 Header、模型发现/手动模型管理。
- `ui/memory-scene.js`：仅增加可选的分区直达参数；原记忆数据库、召回、工具、分类、观点修订、社交资料/事件、隔离规则均不重写。
- `ui/diary/live.css`：联网入口专用的旧组件纸页样式适配、登录/附件样式；恢复手写字体，避免旧星空全局样式影响已确认的日记本。
- `ops/diary/install-preview.py` / `update-preview.py`：只安装/更新本任务专属单元，拒绝覆盖所有权不符的 unit；保留旧 release。更新前端时不重启隧道或后端。

消息使用「POST message → POST generation」两阶段协议，分别保留幂等键；停止通过 abort API，发送期间取消则避免启动尚未创建的 Generation。SSE 按序号去重、读取公开 reasoning，终态重新读取服务器消息；刷新恢复不重复拼接数据库里已有的回复前缀。工具提示与当前会话绑定，头像审批仍须用户显式允许或拒绝。

伙伴服务器开关只改该伙伴 MCP link，工具方框改真实 settings；全局开关与伙伴授权分开。记忆启用时恢复记忆工具权限，不新增逐项记忆工具开关。原模型 params/capabilities 未编辑字段保留；改变开关不保存旁边未完成的文字草稿。

后端没有会话重命名/归档/最后打开的独立写接口，所以这些**显示元数据**通过原有 CAS preferences 的 `diary_v1` 命名空间合并保存，不伪造端点、不更改消息记录或数据库结构。原偏好的其他命名空间保持。真实草稿只保存在 sessionStorage，退出清除。

## 测试结果与证据层级

| 验证 | 结果 | 实际范围 |
|---|---|---|
| 新联网浏览器测试 | **40/40** | 真实回环 HTTP 代理 + 虚构状态后端 + Chromium；无真实数据库/模型 |
| 原日记本回归 | **143/143** | 保留示例模式、聊天/摘要/开关/Spark/导航与屏宽表现 |
| 既有接口契约测试 | **14/14** | auth/static 安全边界、MCP Header/公开网络/模型 ID |
| lint / typecheck | 通过 | 本轮未改 TypeScript 后端或 schema |
| CC 实际服务 | readyz 200 | 4503 就绪；原服务状态与进程未变 |
| 新公网入口 | 通过 | 登录页、手机/桌面 320/390/768/1280、资源 hash 与 release 相同、无 JS 错误 |
| 实际访问边界 | 通过 | 未登录 session/agents 返回 401，外源写请求返回 403，未暴露测试脚本/任意文件 |
| 真实账号登录后联调 | **待人工验收** | 没有读取密码或私人聊天，也没有自动登录 |
| 真实模型/记忆工具/MCP 执行 | **待人工验收** | 不把协议与 UI 测试说成真实模型已通过 |

命令与日志：

```sh
# 复用既有 Chromium 运行环境（详细变量见 ui/diary/README.md）
node ui/diary/browser.test.mjs
node prototypes/diary-v1/browser.test.mjs
node node_modules/vitest/vitest.mjs run tests/gate6-frontend-prerequisites.test.ts tests/v03-network-headers.test.ts
npm run lint
npm run typecheck
```

日志：`/tmp/yanlan-diary-live-browser-final-race.log`、`/tmp/yanlan-diary-live-final-demo.log`、`/tmp/yanlan-diary-live-contracts.log`、`/tmp/yanlan-diary-live-final-lint.log`、`/tmp/yanlan-diary-live-typecheck.log`、`/tmp/yanlan-diary-live-public-final.log`。所有自动化输入均为虚构资料，测试服务结束后关闭；未创建遗留模型进程。

## 建议按这个顺序人工测试

1. 打开新入口，用原 CC 账号和云端密码登录；确认显示真实伙伴和原会话，不是「知秋/虚构朋友」等原型记录。
2. 伙伴 → 编辑 → 基础信息，修改名字并返回重进；切换 Provider，确认模型列表只属于该连接，Sonnet 4.5/4.6 实际 ID 和未验证状态正确。
3. 修改提示词、记忆开关、工具权限和模型参数；换另一个伙伴检查隔离。关闭伙伴 MCP 后重开，检查工具选择保留；注意模型工具总开关也须开启。
4. 新建会话，发一条普通消息，检查流式正文和 X 停止；刷新查看历史和公开摘要。模型没有提供公开摘要时不显示入口。这个步骤会真正使用模型额度。
5. 在 API 模式尝试小附件，检查上传、消息绑定及历史读取；Claude P 原生附件仍不在本轮范围。
6. 记忆界面用虚构内容验证管理、ALWAYS/RECALL/MANUAL、观点修订和社交事件；让模型实际调用记忆工具/MCP 需要另做真实调用验收。
7. 设置 → MCP，保存两组 Header、重进检查名称/遮蔽；由用户主动做连接测试和工具发现，再在伙伴页面授权。
8. 小屋修改称呼/自己的头像，检查服务器保存、图库共享及刷新恢复；最后验证退出后无法查看私人界面。

## 尚未接齐的能力

- 用户直接指定**助手图片**：现有后端没有该接口，新 UI 明确提示限制，只可修改备用表情；没有用模型调用绕过，也不假装保存成功。自己的头像上传/选择已接线。
- 此测试入口尚未接入本地手势锁、PWA 安装/更新；设备相关交互与真机软键盘仍需人工验收。它们是正式切换前的检查项。
- 非 Claude Code 的通用 external runtime 若没有模型枚举接口，不捏造模型列表；具体模型真实可用性和供应商能力仍待实际调用。
- 旧管理组件虽已适配纸页主题，其细节交互不等同于所有 UI 已重新设计。后台没有提供跨设备 runtime/settings 的字段 CAS，仍存在原有并发窗口；本轮没有擅改核心权限或数据库来掩盖它。

## 提交、回退与正式切换

独立分支：`codex/yanlan-diary-live-v1`。

- `b894e58`：真实后端适配器、独立入口、原管理组件复用、部署脚本与自动化。
- `4f0d455`：异步导航/旧会话读取保护、补充并发回归；**当前部署的前端版本**。

当前前端保留首个 `b894e58` release，新 unit 的工作目录指向 `4f0d455`。仅需退回 UI 时可以打开旧 CC 前端；如需回退这个新入口，只更新本任务前端 unit 到保留 release 并重启该 unit。不得因此回滚/清空 API 已保存的数据，不需要数据库迁移回退。

**正式域名、DNS、旧 US2 服务退役均未执行。**先由用户在新入口验证真实功能，再提交一次正式切换与回滚确认；届时核对现有 Cloudflare Tunnel/DNS 路径，不预先假定只改一个 IP。旧前端、旧部署、数据库和备份继续保留。
