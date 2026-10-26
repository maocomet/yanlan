# 唤醒隔离、共享次数上限与 Claude 订阅额度

本轮分支 `codex/yanlan-wakeup-isolation-subscription-quota`，完整继承纸页设置与开屏更新，未使用落后 dev。基线后端/自有 Worker 为 `246684b384695675340df00307687d74853ba6a3`，前端为 `9b75cc2f3d8c29e2e558568ec6f1d129d970534b`。

## 已实现

- `9edde70`：`WakeupRunner.beforeNormal()` 原 SQL 在目标是 external Runtime 时，会把所有正在运行的 external 唤醒标记取消。现在仅抢占同一个 `conversation_id`。同一对话仍等待实际 Worker 终止确认，不凭数据库终态提前释放 Session。
- 自有 Worker 原本支持两个独立运行，继续保留容量上限、每对话并发保护；第三个实际请求若遇到容量不足仍明确返回过载，不挪用其他对话的运行槽位。
- 删除伙伴共享的滚动 24 小时 20 次限制。保留每个计划自己的每日次数（默认 3，现有可配置范围 1–24）、伙伴/对话冷却、免打扰、幂等、取消与任务租约。旧记录中的 `agent_daily_limit` 原因仍可读。没有改写任何既有计划或失败记录。
- `b196593`：Claude P 提供商模型下方增加周、5 小时额度轨道，标明已用比例、重置与观测时间，移除指定两段说明。失败、未知、陈旧记录分别处理，不将未知显示成 0%。不存入 localStorage 或诊断报告。
- 复用现有鉴权 quota 路由并设 `Cache-Control: no-store`。Worker 额度读取带必需 beta Header、禁止重定向、沿用其现有隔离 HTTP(S) 出口；10 分钟缓存、并发合并、失败退避，查询不进入聊天或发起模型生成。
- 修复 `resets_at` 归一化，浏览器只拿额度元数据，OAuth 凭据保留在服务端。

## 真实额度读取的已确认限制

只读核对了参考仓库 `maocomet/rikkahub-claudep` 的 `main`（核对时 `e8b69c1`），尤其 `claude-p-server/src/quota/anthropic-usage.ts` 和 `ClaudePProviderConfigure.kt`：参考后端从自己的 Claude 登录文件读取授权，再请求 `https://api.anthropic.com/api/oauth/usage`，手机不接收 OAuth 正文。独立实现相同数据读取与展示思想，没有复制 Kotlin UI 或修改参考仓库。

实际只读检查确认：RikkaHub 登录文件存在 `user:profile` scope；Yanlan Worker 使用另一份环境变量运行授权。使用 Yanlan 自身授权与原出口查询，收到 **HTTP 403 / permission_error**，响应包含 OAuth scope 不足信息，并非 Cloudflare HTML 挑战。两份 Token 不同。没有复制凭据、替换登录、自动刷新授权或修改 RikkaHub 服务；不能据此认定是否同一订阅账号。

因此额度 UI 与读取链路已实现，但 **当前 Yanlan 授权尚不能主动查询两项真实额度**，页面应准确显示不可用；如果 CLI 真实事件确实带有百分比，仍可展示其实际观测值，不能根据只有 allowed 状态的事件推算比例。需要将来为 Yanlan 补充同一目标账号的额度读取授权并验证身份，不能擅自借用 RikkaHub 账号额度。

Claude Code 的 `/usage` 是客户端内置命令，不是应发给模型的聊天提示。本次没有向真实 Session 发送该命令。参见[官方命令文档](https://code.claude.com/docs/en/commands)和[认证文档](https://code.claude.com/docs/en/authentication)。

## 验证

- 本地 lint、TypeScript、后端与脚本构建通过。
- 隔离 PostgreSQL + 模拟 Provider/Claude Worker：6 文件 68 测试通过，包括持有 A 的真实 Runtime/MCP Bridge 唤醒链路时在 B 聊天、Session 不同且 A 无取消请求；同对话抢占、Worker 退出确认及 20 次以上共享计数回归。
- Worker 配置与额度专项：2 文件 15 测试通过（额度 11 条与前述存在重叠，非累计）。
- 真实 Chromium 组件检查：320/390/768 三种宽度共 33 断言，覆盖百分比、重置、陈旧、拒绝、错误与无横向溢出；使用项目实际 CSS、字体和组件，额度为明确虚构数据。[手机截图（虚构额度）](quota-phone-fixture.png)。
- [完整 CI 40267718346](https://github.com/maocomet/yanlan/actions/runs/40267718346) 已成功：52 个 Vitest 文件、617 项测试；迁移重新应用、有效应用角色、记忆/轮换/Skill/聊天/诊断/开屏浏览器及 Android 静态资源回归全部通过，未构建 APK。发布代码快照 `b1965937b2e9018d2ec13d5ff344f4a6ef4f2400`。此快照已正式发布，三项 Yanlan 自有服务均 active；正式入口 HTML 带该构建号，`resources.js`、`settings.css` 内容哈希与源码一致，匿名额度请求返回 401。

未调用任何真实模型。模拟并发与手机尺寸浏览器通过不等于真实订阅/安卓手机验收完成。

## 发布后额度事件兼容补丁

发布后只读检查发现，原有 CLI 解析只接受 `rate_limit_type`，没有兼容官方事件中的 `rateLimitType`；同时只有 allowed/reset、缺少百分比的状态事件会被当成完整测量更新缓存，并阻止 10 分钟内的额度接口查询。

`fad92c6` 仅修改自有 Worker 的字段兼容与缓存判断：支持 camelCase bucket；无真实数值时不覆盖上次有效测量、不阻断后续接口读取。缺失利用率不能从 allowed 状态推断为 0。新增回归覆盖这两种情况，专项 3 文件 49 测试通过。依据[官方仓库中的事件报告](https://github.com/anthropics/claude-code/issues/50518)，实际利用率并非每个正常事件都会携带，因此不承诺靠被动 CLI 事件取得完整两项额度。

## 数据与回退

无需新迁移，既有 31 个迁移保持不变，不修改聊天/记忆/计划/Session 数据结构。发布应先核对服务与空闲状态，进行一致性备份、隔离库实际恢复、全表/序列/文件比对及新版只读降级—重新升级演练；仅重启 Yanlan 自有前后端和 Worker，不修改独立 Gateway/Worker、GOST、Xray、Tunnel、DNS 或网络。

回退优先采用已验证的兼容只读入口，继续连接最新数据库并拒绝写入；保留最新聊天、审核、Skill、唤醒记录与 Session，不用旧备份覆盖新数据。旧构建及配置备份保留于服务端安全位置。

## 已核实的发布安全结果

- 发布前没有 active Generation、自有 Worker 运行任务或轮换/唤醒任务。使用数据库创建闸门避免检查与停机之间的新任务竞态，没有终止用户正在生成的回复。
- 数据库备份在权限受限隔离库中实际恢复；所有表、序列指纹与约束验证通过；737 个持久化文件逐一比对通过。备份含必要配置、旧构建、附件、头像和原生 Session，全部保留在服务端安全位置，没有进入 Git。
- 隔离库兼容只读入口拒绝写入、私人接口仍需登录、指纹不变；再次升级幂等通过。
- 正式库仍为原有 31 个迁移，没有新增迁移或结构修改；没有用备份覆盖生产。实际应用角色验证通过。
- 独立 Claude Gateway/Worker、GOST、Xray、Tunnel 的状态和 PID 保持不变；未修改 DNS、网络、安全配置、其他服务或登录凭据。
- 后续 `fad92c6` 属于自有 Worker 的只读额度解析补丁，不包含前后端或数据库行为变更；已在安全空闲闸门内正式更新，仅重启自有 Worker；后端、前端和其他保护服务的 PID 均保持不变。

兼容只读降级入口的受控脚本为服务器端 `/var/lib/yanlan-wakeup-isolation-quota-release-20261026.py rollback`，恢复正常模式为同脚本 `resume`，均须先确认安全空闲边界。降级不恢复旧数据库、不删除新数据。

## 最终实际版本与限制

- 前端、后端：`b1965937b2e9018d2ec13d5ff344f4a6ef4f2400`。
- Yanlan 自有 Claude P Worker：`fad92c6b5cdd8cb12b9475e5c8864cb7a50d8c24`，健康 HTTP 200；实际 CLI 仍为既有固定版本，没有更换模型或凭据。
- 补丁 [CI 40268987444](https://github.com/maocomet/yanlan/actions/runs/40268987444) 完整通过：52 文件 618 项测试及全套浏览器/迁移/静态资源检查。
- 正式入口 `https://miao.maomao.im/` 最终复查 HTTP 200；后端 health 返回上述实际构建 SHA；匿名额度接口 401。
- 最新已鉴权 Worker 额度接口 HTTP 200（协议正常），但 `supported:false, reason:request_failed`，没有可展示数值。先前直接只读上游探针明确收到 `403 / permission_error` 与 scope 不足信息。**最新归一化 request_failed 没有保存具体上游状态，不能把它一概认定为同一个 403，也不能声称已打通真实额度。** 未通过复制其他项目授权、变更出口或真实模型调用进行绕过。
- 后续需要为 Yanlan 单独补充可读取额度、且账号身份已核实的官方授权，继续核对最新请求失败原因。没有自动替换现有聊天授权，没有新增登录流程或迁移其他项目凭据。

Worker 补丁单独回退时，应先通过同一空闲与创建闸门，禁用服务器端 `98-zzzzzzzzzzzzzzzzzz-quota-worker-patch.conf` 覆盖文件并重载、启动自有 Worker，核对回到 `b196593`；不改后端、数据库或原生 Session。此单独回退尚未在生产实际执行；整套兼容只读降级及重新升级已在隔离恢复库验证。不要在活跃聊天期间直接操作 unit。

## 手机验收

1. 刷新正式入口，B 对话唤醒运行期间在 A 的 Claude P 对话聊天，B 不应再因 A 而标记“用户聊天优先”；同一对话用户发言仍优先。无需为验收主动堆满 Worker 槽位。
2. 查看原有计划每日次数；伙伴共享 20 次说明消失，每计划限制继续由自己的设置生效。无须为了测试实际付费调用 21 次。
3. 设置 → 提供商与模型 → Claude P：模型下方显示两个额度轨道。当前授权拒绝时应显示真实不可用状态，不能显示截图中的虚构比例。
