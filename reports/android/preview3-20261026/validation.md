# Preview 3 验证记录

仅虚构用户、隔离 PostgreSQL、模拟 Provider/FCM；不发送真实模型请求，不读取私人聊天或记忆。

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run build:scripts` 通过。
- 额度/配置/迁移契约专项 4 文件 39 测试通过。
- `bash /tmp/yanlan-wakeup-run-tests.sh npx vitest run tests/wakeup.db.test.ts`：37 测试通过，含新增普通回复、已读、幂等与隐私验证。
- 完整隔离迁移：0000—0032 共 33 项，空库、0010、v0.1、0012 升级及重复执行通过，60 表、31 关键索引、28 CHECK；应用 `yanlan-v03` 角色权限通过。
- 升级/安全降级/再次升级、Lifecycle、Worker 及推送 7 文件 70 测试通过。没有恢复旧库覆盖新记录。
- 共用真实聊天渲染器首次浏览器回归 165 检查通过；新增设置顺序、窄屏检查后将再次验证。
- 共用状态层及可见消息已读：320/390/768px 共 21 检查通过；额度真实组件使用虚构响应，33 检查通过。
- Android 本地资源/离线及原生通知浏览器桥接 Mock 通过；无远程前端资源、无重复发送、SSE HTTP 握手与真实 bytes/终态、断线后恢复后台完成回复。
- diagnostics/cache：15 测试通过。
- Android Development Debug：本地 assemble、Lint、16 项 JVM 测试通过（其中 ScreenshotPolicy 2、PushPolicy 3）；不是交付用固定签名 Preview。
- 真实额度只读探测：2026-10-26T16:32:48Z，使用用户既有独立 profile 授权和自有 Worker 同一代理，HTTP 200；实际返回 five_hour、seven_day 的 utilization/resets_at，未返回模型独立窗口。未替换聊天授权、未刷新/保存凭据、未修改正式 Worker。

第一轮全量 GitHub 回归：[40359869329](https://github.com/maocomet/yanlan/actions/runs/40359869329)，`56e686c`，成功。签名与 Firebase 客户端验证加固后还需对最终快照重新跑 CI，并独立核对 Preview 3 APK。

## 限制

没有真机/模拟器安装与系统截图、覆盖升级保留数据、真实 FCM 投递验收。Firebase 服务端最小权限凭据未配置；不能将 mock/Admin SDK 接口测试或客户端 JSON 已注入说成真实通知送达。当前正式后端没有部署本轮能力，额度、read-state、推送等待单独发布批准后才能在正式入口联合验收。APK 在线更新仍明确未实现。
