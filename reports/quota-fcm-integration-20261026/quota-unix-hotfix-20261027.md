# 额度设置页 Unix Socket 热修复

用户反馈 request_id `06GQQ27CXFZ6AHRCH527XD4JEW`，后端构建 101ca5d，额度页面 external_runtime_error。

## 已证实原因

- 该请求在约 19ms 返回 HTTP502，不是等待上游额度服务超时；正式后端/Worker均 active。
- 只读核实该外部 Runtime 的 base_url 使用 `http+unix://`。实际聊天 Runtime 工厂已注入 `unixSocketFetch`，但设置页 quota/status 路由直接创建 ExternalRuntimeAdapter，遗漏同一传输适配。
- 原生 fetch 不支持该自定义协议，错误发生在 adapter.ts fetchWithTimeout 的连接分支，尚未到 Worker 或订阅额度服务；不属于本次 access token 再次过期。
- 使用正式后端已有鉴权的只读设置页探针复现 HTTP502；新增真实 Unix Socket 路由测试在旧代码同样稳定失败。此前发布仅验证 Worker 直接额度成功及 API 未授权拒绝，遗漏了网页使用的已认证额度接口，不能将那部分验证描述为完整端到端通过。

## 最小修改

代码提交 **60a4b0bfff0b8ba8ada1d51d2a2444545f4df1a2**。

- `src/routes/external-runtime-config.ts`：为 quota/status 两处 adapter 按已有协议注入现成 Unix Socket fetch；保持 HTTP(S) 行为、超时、鉴权和返回结构。
- `tests/external-runtime-config-route.test.ts`：临时真实 Unix Socket HTTP Server + 隔离 PostgreSQL + app.inject 全路由验证，检查真实 Authorization 到达、缺少身份返回401、状态/额度200、真实百分比及no-store、响应不泄漏 Token；Socket 关闭后仍明确502。使用虚构数据，不调用真实模型。
- 相关六文件 **42 测试通过**，typecheck、Lint、build、build:scripts通过。CI [40449219566](https://github.com/maocomet/yanlan/actions/runs/40449219566) 状态以下方最终记录为准。
- 编译产物严格比较：只有该 route 的 JS/source map，以及 build:scripts 生成的 dist/src 对应镜像改变。没有调整 UI、额度授权、续期逻辑、代理、FCM、聊天、MCP 或模型。

## 受控发布与回退

依照已批准的额度上线范围，仅更新后端。发布前再次确认安全空闲并备份当前33迁移版本：临时暂停自有额度续期timer、等待正在运行的续期自然结束，再短暂停止自有后端/Worker完成一致性备份；恢复原服务及timer。正式备份实际恢复到受限隔离库/目录、完整指纹和约束验证，并用新构建执行只读回退/再次升级演练通过。

没有新增数据库迁移。前端、自有 Worker 保持101ca5d；后端使用60a4b0b。切换需要CI成功收据，继续保持既有凭据、systemd挂载、账号pin、功能开关和固定CLI。

回退只需在相同安全空闲门槛移除本次**独立后端覆盖文件**，回到仍兼容33迁移及全部记忆保护的101ca5d；保持最新数据库、附件、Session及通知记录，不恢复旧数据库。失败路径已在发布脚本保留该动作；兼容性在真实恢复副本验证，不在线制造故障演示。

## 最终结果

**已正式切换后端至60a4b0b**，前端和Worker版本保持101ca5d。完整CI **40449219566成功**。真实后端设置页quota/status均HTTP200，quota.available=true、no-store，返回真实five_hour和seven_day等窗口；已记录quota-unix-live-probes.json。

一次发布探针错误地把内部Bearer用于前端代理，而代理按原安全设计只转发Cookie，因此返回401并触发自动回退。探针已纠正：不修改代理、不复制/伪造用户Cookie，要求后端已认证请求200且代理继续拒绝内部Bearer；再次通过安全空闲门槛切换成功。**浏览器/手机真实Cookie登录后的最终显示仍由用户确认**，不将后端探针冒充已完成手机验收。

FCM开关与systemd凭据路径均保留；无新迁移、无真实模型调用、无Session重置。旧诊断错误作为真实历史保留，不删除以制造“已修复”。

手机重新进入设置→提供商→Claude P，必要时关闭App再打开；无需重新登录或下载APK。
