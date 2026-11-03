# 最新开发主线整合 · 2026-10-29

## 范围与基线

- 独立整合分支：`codex/yanlan-dev-integration-20261029`，目标 `dev`。
- 来源 `codex/yanlan-toolbox-ui-polish@6f27d47`，最新实际业务提交 `8c9021c`。
- 默认 `dev@848b2b2` 是来源祖先，完整保留其独有开屏说明及 Android dispatch 历史，不 reset / force push。来源比 dev 多 498 个可达提交（包含继承历史，不等于 498 项功能）。
- 只读获取的 63 个远程分支均为来源祖先，无来源之外独有提交；详见 [完整 SHA 与计数](branches.json)。提交可达不等于每个历史设计仍启用，也不等于完成用户验收。
- 前次整合 `686bb4c` 已在来源历史中；本次补齐其后 22 个提交。无需逐个重合旧分支，不重新启用被替代的旧午夜整理或旧 UI。

## 已保留成果

普通 API 对话结构与输出诊断、Claude P、最新图片/文本附件、取消发送的后台边界、有效历史 RECALL 去重、固定记忆正文与修订策略、授权用户观点写入、统一 Skill、自动上下文轮换与 Epoch、湖泊审核、定时/空闲唤醒、额度/FCM、诊断、最新工具箱及紧凑工具卡片全部从来源直接继承。锁文件和数据库迁移原样保留；整合验证发现的 Session 哈希兼容问题以最小代码修改修复，见下文。

Android 原生工程、Keystore/SQLite、通知客户端、Preview 3 既有身份和固定签名工作流原样保留；只验证无签名 Secrets 的 `.debug` 构建，不能将 Debug 当作长期 Preview 更新包。已安装 Preview 3 不会因代码整合自行更新。

## 本轮新增变化

- README 与维护说明更新到本次只读版本快照，修正用户观点及生产组件版本的过时说明。
- 综合 CI 将 Chromium 安装移至 Vitest 之前：新增工具箱数据库用例内包含真实移动 Chromium 操作，须先安装浏览器。没有删除测试或降低审计门槛。
- 新综合检查实际暴露 17 项失败：10 项旧普通聊天测试仍期待 wakeup_decide 声明、4 项仍期待旧图片占位文案、1 项回退演练仍向固定资料 append；另外 2 项发现普通聊天/唤醒/整理计算 Session 哈希时使用不同控制工具集合。
- 保留普通聊天不向模型暴露 wakeup_decide 的权限语义，将每次执行专属的唤醒控制声明从 Session 身份哈希中统一排除，并使整理 Fork 的预检采用同样规则。其他人格、工具权限、模型、参数、Epoch 仍参与原有兼容性检查；控制工具本身仍只允许受信任唤醒上下文执行。没有降低 Session 归属或工具执行授权。
- 对有意变更更新旧测试：普通聊天不含 wakeup_decide、不支持图片只显示文件名、固定资料清空后完整编辑原文并拒绝 append；保留版本/历史/回退数据验证，没有删除失败测试。
- 本次整合快照重新运行 CI：综合类型/Lint/构建、完整业务测试、隔离数据库迁移与恢复、权限、浏览器、Android 桥接；另行 Android Debug JVM/Lint/构建。最终结果以本分支 SHA 的实际运行记录为准，旧 PR 的绿灯仅为历史证据。

## 生产边界

本轮只读核实 API / 前端运行目录对应 `8c9021c`，自有 Worker `7a9088b`，三者 active。未重启、未部署、未迁移生产数据库，未访问私人正文。没有触碰独立 Claude Gateway、代理、Cloudflare、Xray、密钥或原生 Session。分支整合不是线上切换，应用 Git SHA 与 Claude CLI 版本也不是同一概念。

## PR 与分支处理

- PR #1、#2、#3 全部保留且不修改目标，不把旧 PR 的测试冒充本次验证。
- 当前所有旧分支、Tag、Release 和 Draft 均保留。待本整合进入 dev 且确认后，再单独审批/执行旧 PR 关闭与分支清理。
- `codex/yanlan-android-local-first` 与 `codex/yanlan-android-preview-phase2` 不列入删除清单；后者仍关联 android-preview Environment 签名授权。Preview 3 来源分支亦建议保留以追踪 APK。
- release/backup 继续保留，不移动 Tag、不改签名环境授权、不触发固定签名 Preview。

## 合入与回退

先等待本 PR 的综合与 Android Debug 检查通过，再由用户确认合入 dev；当前不启用自动合并。建议采用保留祖先关系的 merge，避免 squash 后丢失整合来源可达性。合入后确认 dev 包含来源 SHA，检查 CI 与 README 后再处理旧 PR。

未合并时可关闭本 PR，所有线上服务不受影响。已合并时只能用新增提交或明确的 revert 处理具体问题，不强推历史；代码回退不是生产数据库恢复，本轮没有数据迁移或生产变更。后续生产发布仍须独立核对运行版本与数据安全。

## 验证结果

首轮整合提交 `a94ff41`：综合 [40852618204](https://github.com/maocomet/yanlan/actions/runs/40852618204) 实际失败，176 文件中 167 通过 / 9 失败，1727 用例中 1710 通过 / 17 失败，后续独立浏览器步骤未执行，不将其标记通过。类型/Lint/构建、审计、迁移/恢复/角色权限此前步骤通过。

同提交 [Android Debug 40852618314](https://github.com/maocomet/yanlan/actions/runs/40852618314) 编译/JVM/Lint/身份验证通过；Artifact 上传因 GitHub 配额失败，无可下载 Debug 产物。任务结论 success 不等于上传成功；未创建 Release 替代物。

修正后先在全新临时 PostgreSQL 集群执行相关 9 文件回归，再提交新的整合快照，重新运行综合与 Android Debug 检查。最终合入条件以 PR #4 当前提交的实际结果为准；仍不启用自动合并。


## 第二轮整合验证与测试夹具兼容

提交 `29a0c09` 的 [综合 CI 40854699067](https://github.com/maocomet/yanlan/actions/runs/40854699067) 已通过全部 **176 文件 / 1727 用例**，无 skipped；先前 17 项失败已解决。轮换/审核、Skill、唤醒、额度与连接状态浏览器检查通过。随后旧聊天浏览器夹具因缺少 `/function-models` 路由，使伙伴加载收到模拟 404，等待聊天页面超时；因此整体仍记为失败，后续诊断/开屏及 Android 桥接步骤未执行，不宣称完整成功。

对应修正仅更新 `ui/diary/browser.test.mjs` 的隔离模拟接口与已确认 UI 交互：新增已鉴权功能模型 GET；紧凑工具卡片保存检查真实 PUT 回执，不依赖已移除的常驻成功文案；检查无可见关闭按钮并点击空白处关闭。保留原有聊天、权限隔离、记忆、OAuth、附件和布局断言，没有通过移除脚本来绕过检查。

同提交 [Android Debug 40854699023](https://github.com/maocomet/yanlan/actions/runs/40854699023) 编译/JVM/Lint/身份验证通过，Artifact 仍因存储配额失败；不提供下载承诺，不改变现有 Preview 3。

修正后的相关隔离 PostgreSQL 回归为 **9 文件 / 65 用例通过，retry=0**，包含安全 Fork、不安全配置重建、旧范围恢复、唤醒正常 resume 与 Epoch 后 new、固定资料拒绝追加、版本与只读回退。均为虚构数据与模拟 Runtime，不等于真实 Claude 账号或手机验收。临时测试实例已停止，未操作现有生产进程。

最终验证状态以 [本次 PR #4 的 Checks](https://github.com/maocomet/yanlan/pull/4/checks) 和 PR 描述补录的当前提交运行证据为准。本文件保留中途失败证据，不使用前一快照的成功掩盖当前失败。


本地补齐检查已完成：聊天浏览器 **174 项断言通过**、诊断浏览器通过、开屏浏览器通过；使用最新打包的 504 项本地资源，Android 离线启动/缓存/草稿/断网与 SSE 恢复浏览器检查及通知权限/前台抑制/鉴权跳转 mock 检查通过。无浏览器 JavaScript 错误，没有真实模型调用或真实 FCM 投递。仅打包本地测试资源，未生成或签名 Preview APK。

Android npm 安装报告保留 3 项 moderate 告警；未在本轮擅自大版本升级。根项目本轮审计为生产 0 项已知告警、全依赖 6 项 moderate / high=0 / critical=0；不能将其扩大为所有依赖零风险。
