# CI、Tag 与 Release 核对

| 工作流 | 当前入口 | 本轮处理 |
| --- | --- | --- |
| `.github/workflows/agent-diagnostics.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/android-baseline.yml` | push, pull_request, workflow_dispatch | 新增；独立 Debug/JVM/Lint/APK；无 Secrets、无 Release |
| `.github/workflows/android-preview.yml` | workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/android.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/context-integrity.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/context-rotation.yml` | pull_request, push, workflow_dispatch | 增加 dev PR/push 入口，整合分支走 PR 完整回归 |
| `.github/workflows/diagnostics.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/diary-splash.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/memory-integrity.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/unified-skills.yml` | push, workflow_dispatch | 原样保留；未手动触发 |
| `.github/workflows/upload-mcp-chat.yml` | push, workflow_dispatch | 原样保留；未手动触发 |

综合 CI 已包含记忆、上下文、Skill、轮换、唤醒、通知和额度回归，不机械触发每个历史专用工作流。固定签名 Preview 没有触发。新增 Debug CI 只读仓库权限，产物上传若被配额拒绝则单独报告，不自动创建备用 Draft。

唯一已发布 Tag 为 `v0.1-backend`：annotated tag 对象 `e39282546b83900446aa5a539ec9089e0dc99099`，实际提交 `dce2192247928336ec0629bafe8c4f7315f58b60`。发布信息中的 target_commitish=dev 是旧创建记录，不代表该 Tag 现在移动到最新 dev。不得移动。

Release 快照包含已发布 v0.1 和历史 Android Draft；Preview 3 的 Draft 来源 `52fc6f7`，Preview 2 来源 `284de36`。同名 Debug Draft 和 untagged Draft 保留，没有擅自清理。固定 Preview 签名证据沿用原交付报告，不接触私钥。

本轮新增验证 CI 没有正式部署命令，也没有生产密钥或数据库；旧的 `android.yml` 含配额失败后写 Draft 的历史路径，因此没有将其当成本次基线 CI。此处没有删除或改写旧工作流。
