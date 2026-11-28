# Yanlan 记忆易用性、四链路适配、APK 按需召回与手动轮换联合发布报告（2026-11-28）

## 1. 发布摘要与仓库状态

- **集成分支**：`codex/yanlan-android-preview-phase2`
- **基线提交**：`f8e27d5`（任务书 `/docs/tasks/yanlan-memory-edit-rotation-joint-release-20261128.md`）
- **合并 PR**：[#62](https://github.com/maocomet/yanlan/pull/62) -> `a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`
- **功能与修复提交明细**：
  1. `ac4fedf` — `feat(memory): add migration 0049 and assistant memory tool usability refactor`
  2. `49c5957` — `feat(memory): adapt rotation, daily checkup, and recall chains for memory edit v1`
  3. `58b2773` — `fix(android,ui): add safe on-demand native recall bridge and cache isolation`
  4. `63261c7` — `feat(rotation): restore manual auto_v1 context rotation API and UI`
  5. `2abee29` — `fix(memory,rotation): preserve body whitespace and resolve read-verified rotation calls`
  6. `34c5a02` — `test: add memory edit usability, manual rotation, and recall benchmark tests`
  7. `a2e25e7` — `Merge pull request #62 from maocomet/feat/memory-edit-rotation-joint-20261128`

---

## 2. 生产部署与数据库状态（CC）

- **备份验证（迁移 0049 前单次冷备份）**：
  - 文件：`/var/backups/yanlan-joint-20261128/yanlan_v03_preview_test.pre-0049.dump`
  - 校验：`sha256sum -c SHA256SUMS` 通过（SHA-256：`70b69b50f9719e7b6a7218448b7b4db60bf3174f90a9ce1778d5f3fb3e4011c7`）与 `pg_restore --list` 通过
  - 迁移前活跃会话/任务计数：`0`
- **数据库迁移与权限**：
  - 已执行 `drizzle/0049_memory_edit_usability_v1.sql` 并写入 `drizzle.__drizzle_migrations`（hash `e998728ed79ebbeb864244857fa83ff5aa62d80b6043e8aaca7f65f9a6a1fdd1`，`when=1795608000000`）
  - 新增表：`public.memory_tool_read_basis_v1`、`public.memory_tool_idempotency_v1`（已授予 `"yanlan-v03"` `SELECT, INSERT, UPDATE, DELETE` 权限，`yanlan_memory_worker_v2` `SELECT, INSERT, UPDATE`，`yanlan_memory_reader_v2` `SELECT`）
  - 扩展表：`public.memory_append_v03` 新增 `deleted_at`、`superseded_by`、`original_append_id`
  - 7 个数据库触发器全部保持启用状态（`tgenabled = 'O'`）：`memory_recall_append_v3`、`memory_recall_event_v3`、`memory_recall_managed_v3`、`memory_recall_person_v3`、`memory_vector_append_v2`、`memory_vector_memory_v2`、`rotation_detach_conversation_v1`
- **服务版本与健康检查**：
  - 后端服务（`yanlan-v03-preview.service`）：`/opt/yanlan-v03/releases/a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`
  - `/healthz`：`{"status":"ok","version":"0.3.0","build":"a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768","uptime_s":5}`
  - PWA 前端（`yanlan-paper-ui-review.service`）：`/opt/yanlan-v03/frontend-releases/a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`
  - 外网验证：`https://miao.maomao.im/` 返回 `rev=a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`，`/pwa/sw.js` HTTP `200`，未认证 `/api/v1/conversations` 返回 HTTP `401`
  - CC Worker（`yanlan-v03-worker-preview.service`）：保持固定于 `fe28e6d682874964936badb8be12955f5fdd7c4e`（`worker_status=active`）

---

## 3. 固定签名 Preview 13 APK 构建与下载信息

- **GitHub Actions 构建**：[Run #46136931036](https://github.com/maocomet/yanlan/actions/runs/46136931036)（`success`，耗时 `6m 9s`）
  - 已通过 `npm run sync && npm test`、Gradle `:app:testDevelopmentDebugUnitTest`、`:app:lintPreviewRelease`、`:app:assemblePreviewRelease`
- **Release Tag**：`android-preview-13-a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`（按工作流保留为 Private Draft Release，含 `android-preview-report.json` 与 `android-preview-upgrade.json`）
- **直接下载链接**：[`app-preview-release.apk`](https://github.com/maocomet/yanlan/releases/download/untagged-629fca88488e41fa45e6/app-preview-release.apk)
- **签名与包元数据**：
  - `application_id`：`im.maomao.yanlan.preview`
  - `version_code`：`13`（`version_name`：`0.4.0-preview.13`，`previous_version_code`：`12`）
  - 签名证书 SHA-256：`0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`（`certificate_identity_verified: true`）
  - APK 文件 SHA-256：`bbeb238d019640f7eba7cab62edb1cea9012dfc3bf1e3296893ced62d8286c01`
  - 文件大小：`88,738,110` bytes

---

## 4. 四条记忆链路与核心改动

1. **工具易用性重构（Workstream 1）**：
   - 公开助手 Schema 隐藏 `expected_version`、`from_version`、`to_version`、`relation_version`、`operation_key`，避免大模型猜版本号或伪造幂等键。
   - 新增 `src/managed-memory/read-basis.ts`：按 `(agent_id, conversation_id, generation_id)` 追踪当轮已读基线；未读直接写或远端已被他路更新时返回结构化 `needs_read` / `conflict` 及最新卡片，配合 `no_change: true` 明确放弃改写，避免整轮被当成不可恢复错误。
   - 新增 `src/managed-memory/partial-edit.ts`：支持 `edits` 精确局部修改（`old_text`+`new_text`、`insert_before`+`text`、`insert_after`+`text`、`append_to_body`、以及基于 `append_id` 的编辑或软删除），修改 `content` 时保留前后空白，更新追加记录时不误递增 `append_epoch`。
   - `memory_append` 对四张固定重要资料卡（`AI_PROFILE`、`USER_PROFILE`、`ANNIVERSARIES`、`INTIMACY`）允许直接追加到正文末尾。
2. **四链路适配（Workstream 2）**：
   - **Chain A（对话 / MCP / 通话 / 唤醒）**：统一透传 `generation_id` 与工具调用作用域，支持隐式读基线校验与事务级工具幂等（`memory_tool_idempotency_v1`）。
   - **Chain B（上下文自动 / 手动轮换）**：适配 `src/rotation/{auto-run,native-review,review}.ts`，并修复 `validateAuto`：允许 `needs_read`/`conflict` 之后由同目标已完成的 `memory_get` / `social_person_get` 完成只读核对收尾；恢复 `POST /api/v1/agents/:agentId/rotation/run` 统一走 `auto_v1` 与安全边界。
   - **Chain C（每日记忆检查 / 待办）**：`apply_memory_todo` 支持 `edits` 局部编辑并复用核心事务引擎；`resolve_memory_todo` 在免填版本号下通过只读基线与变更审计核对 `handled`/`kept`/`expired`；`sources.ts` 正确过滤 `deleted_at IS NULL` 追加记录。
   - **Chain D（记忆召回与冻结投影）**：`candidates.ts` 与 `projection.ts` 统一过滤未删除的有效追加记录，保留既有的冻结快照、`a.deleted_at IS NULL` 与 7 触发器契约。
3. **APK 按需安全回忆（Workstream 3）**：
   - `NetworkPolicy.kt` / `NativeNetwork.kt` / `LocalVault.kt` / `YanlanNativePlugin.kt` 新增 `YanlanNative.recall = { compare, detail }`：仅在用户点击展开回忆或详情时按需请求，强制校验 `Cache-Control: no-store`、禁止写入通用 `http:*` 与 `memory_versions` 缓存、以所属账户作用域加密保存有界加密缓存，锁屏/登出清理内存并阻断读取，旧版 APK 保持 fail-closed 提示。
4. **手动轮换 API 与纸张 UI（Workstream 4）**：
   - `ui/diary/rotation.js` / `rotation.css` 恢复 `立即轮换` 与历史失败/已取消条目下的 `重新轮换`（按钮高度 ≥ 44px），前端自动禁用未配置/有未保存修改/已有活跃任务时的误触按钮，并在后台状态空闲时自动刷新。

---

## 5. 测试矩阵（合并前最终执行结果）

| 检查项 | 范围与结果 | 说明 / 限制 |
|---|---|---|
| TypeScript / ESLint / Build / Scripts | **通过** | `npm run typecheck && npm run lint && npm run build && npm run build:scripts` 退出码 `0` |
| Android 客户端资产与脚本测试 | **通过** | `npm run sync`（243 项本地资产）+ `node --test test/*.test.mjs`（10/10）+ `python3 test/apk_report_test.py`（6/6） |
| Android CI Gradle 单元测试与 Lint | **通过** | Run `#46136931036` 中 `:app:testDevelopmentDebugUnitTest` 与 `:app:lintPreviewRelease` 全部通过（含 `NetworkPolicyTest`） |
| 数据库迁移一致性验证 | **通过** | `node dist/scripts/verify-migrations.js`：0000~0049 连续，空库与 `0010` / `v0.1` / `0012` 升级路径 106 表 + 43 索引 + 32 CHECK + 幂等通过 |
| 核心 Vitest 回归套件（10 文件 + 定向 1 文件） | **通过（102/102 执行用例，另 35 跳过）** | 覆盖 `verify-migrations.unit`（21）、`memory-declarations`（2）、`memory-integrity`（18）、`memory-edit-usability-v1`（6）、`manual-rotation-v1`（3）、`context-auto-rotation`（35）、`context-auto-rotation-cc`（3）、`memory-snapshot`（4）、`memory-todo-day-sync`（3）、`mcp-bridge-stdio`（6）、`rotation.db -t "stale conversation ID"`（1 passed, 35 skipped） |
| 扩展 Vitest 回归套件（7 文件） | **94/96 通过** | `rotation-guard`、`memory-todo-privacy`、`memory-todo-runtime`、`mcp-bridge-private`、`mcp-bridge-service` 全部通过；`recall-reviewer.db.test.ts` 69/70 通过（第 70 条因本地 `yanlan_dev` PG 角色无 `CREATE ROLE` 权限报错，属环境角色限制）；`memory-prompts.test.ts` 1/2 通过（第 2 条为 `f8e27d5` 基线遗留的 `<recall_protocol>` 措辞断言） |
| 浏览器功能与 UI 回归 | **通过** | `chat-performance-preview12.browser.mjs`（14/14）、`recall-human-first.browser.mjs`（24/24）、`recall-chat-performance-20261128.browser.mjs`（全部通过，`pageErrors: []`，360/390/430 视口无溢出） |

---

## 6. 性能前后实测（Chromium + 真实本地 PostgreSQL + Mock SSE 流，N=5）

测试脚本对比基线提交 `ec68994`（独立只读 worktree 实测）与本次联合发布分支（合并前终验与独立运行各测一次）：

| 对话规模 | 指标 | 基线 `ec68994`（中位数 / P95） | 本次分支终验（中位数 / P95） |
|---|---|---|---|
| `short_10`（10 条历史） | 发送到上屏 `sendToBubbleMs` | `64.1 ms` / `66.7 ms` | `55.3 ms` / `66.2 ms` |
| `short_10` | 首字渲染 `firstTokenMs` | `71.5 ms` / `74.5 ms` | `63.0 ms` / `71.8 ms` |
| `short_10` | 整轮收尾 `totalFinishMs` | `386.7 ms` / `393.1 ms` | `367.5 ms` / `371.3 ms` |
| `medium_100`（100 条历史） | 发送到上屏 `sendToBubbleMs` | `60.3 ms` / `62.7 ms` | `62.8 ms` / `66.9 ms` |
| `medium_100` | 首字渲染 `firstTokenMs` | `71.2 ms` / `74.5 ms` | `67.3 ms` / `74.8 ms` |
| `medium_100` | 整轮收尾 `totalFinishMs` | `545.4 ms` / `598.5 ms` | `654.5 ms` / `664.5 ms` |
| `long_1200`（1200 条历史） | 发送到上屏 `sendToBubbleMs` | `66.3 ms` / `67.6 ms` | `121.5 ms` / `122.7 ms`（单次基准跑为 `73.7 ms` / `79.3 ms`） |
| `long_1200` | 首字渲染 `firstTokenMs` | `72.5 ms` / `145.4 ms` | `143.3 ms` / `177.0 ms`（单次基准跑为 `89.6 ms` / `92.3 ms`） |
| `long_1200` | 整轮收尾 `totalFinishMs` | `6316.9 ms` / `7306.0 ms` | `6254.9 ms` / `6627.3 ms`（单次基准跑为 `3148.7 ms` / `3158.6 ms`） |

关键不变量全部为 `0` 违例：
- 折叠态发送期间 `memory-compare` / `memory-snapshot` 网络请求数：`0`（基线 `0` -> 本次 `0`）
- 聊天过程非分页全量 `GET /messages` 请求数：`0`（基线 `0` -> 本次 `0`）
- 召回专项检查：`pwa_cold_click_1_request`（首次展开 1 次请求）、`pwa_warm_refresh_cache_hit_0_requests`（面板刷新零额外请求）、`mid_sse_expand_nonblocking`（流式中展开不阻塞主回答完成）、`old_apk_fail_closed`、`native_offline_cached_compare_and_detail`、`native_locked_fail_closed` 均实测通过。

---

## 7. 克咪（Opus 5.5）旧失败根因核对与上线后实测结果（脱敏）

- **绑定对象**：伙伴 `06GPXD50AVZXR4QRG48Y1BJSH8`（`claude-opus-5-5`、`external`）绑定对话 `06H0WKPR32AEP9GW2BJW89M12W`，Skill `06GPTV3QHNKJTWNS3PVY451C98`，`auto_enabled=true`，`binding_revision=5`。
- **历史 3 次失败根因（上线前真实记录）**：
  - 任务 `06H1GTY72YMX5JYXBXQSKQFWFR`、`06H216RMJQ67WQSZCRG1NS1F84`、`06H22MA9N388380D0XQW5XBYRG` 均停留在 `stage=reviewing_context`、`error_code=tool_error`。
  - 工具流水显示：模型先调用 `memory_append` 失败（`tool_error`，受固定卡/版本号基线影响），随后调用 `memory_get` 核对目标并在确认后正常结束文本响应；旧版 `validateAuto` 机械要求该目标必须再产生一次 `completed` 写调用才放行，从而误判整轮失败。
- **本次上线后单次正式手动轮换实测**：
  - 入口：通过 CC 正式部署代码的 `RotationService.enqueueManual('06GPXD50AVZXR4QRG48Y1BJSH8', { expected_conversation_id: '06H0WKPR32AEP9GW2BJW89M12W', expected_binding_revision: 5 })` 触发，由运行中的 `yanlan-v03-preview.service`（`a2e25e7ddfaa8ccf6060fedb4d9ede0b3584e768`）自动认领并执行。
  - 任务 ID：`06H23KBEPFCMBFN70QYGDYPH64`
  - 状态与阶段：`mode=manual`（`auto_v1=true`、`trigger_source=manual`）-> `status=completed`，`stage=rotated`，`error_code=null`，`execution_mode=claude-rebuild`
  - 耗时：`2026-11-28T10:57:20.795Z` 创建至 `2026-11-28T10:58:38.525Z` 完成（约 `77.7 秒`）
  - 工具流（脱敏）：`#1 memory_create -> completed (status: needs_read)` -> `#2 memory_create -> completed (status: staged)`
  - 湖泊提案：`memory_review_v1` 新增 `1` 条 `kind=modify`、`status=pending` 待审核提案（未自动覆盖正式记忆）
  - 周期推进：由 Epoch `#8`（`06H1T4NA2N5PWANSCX7G12E7M4`，`boundary_user_seq=847`）推进至 Epoch `#9`（`06H23KNZ60E4EMDRNJ675EPPY0`，`boundary_user_seq=1028`），`proposal_saved=true`、`rotation_saved=true`。

---

## 8. 回退方案

1. **应用层一键回退到 `ec68994`**：
   ```bash
   sudo /var/backups/yanlan-joint-20261128/switch-joint-20261128.sh rollback
   ```
   `0049` 迁移仅包含新增表（`memory_tool_read_basis_v1`、`memory_tool_idempotency_v1`）与可空新增列（`memory_append_v03.deleted_at` / `superseded_by` / `original_append_id`），对 `ec68994` 完全向后兼容。
2. **数据库全量冷恢复（仅在极端不可逆事故时启用）**：
   先停止后端、前端与 Worker 并确认活跃数为 `0`，再从 `/var/backups/yanlan-joint-20261128/yanlan_v03_preview_test.pre-0049.dump`（先核对 `sha256sum -c SHA256SUMS`）恢复。

---

## 9. 诚实标注的未验证项（真机与外部环境限制）

- **真机安装与系统特性未实测**：开发机无 Android 真机与本地 Android SDK，Preview 12 -> Preview 13 覆盖安装升级、系统指纹/锁屏生物识别解锁恢复 `LocalVault`、`OkHttp` 真实弱网/飞行模式离线缓存切换与内存/磁盘清理行为均未在实体手机上手工点测（已由 `NetworkPolicyTest`、`apps/android-client/test/` 与 Chromium Mock 桥接测试覆盖逻辑层）。
- **真实端到端付费对话链路未额外付费触发**：单元测试/集成测试均采用可控 Mock LLM；真实生产大模型调用仅执行了任务书授权的这一次克咪手动上下文轮换 `06H23KBEPFCMBFN70QYGDYPH64`。
- **PG 超级用户创建角色类 ACL 测试**：受限于本地测试库角色 `yanlan_dev` 无 `CREATE ROLE` 权限，`tests/memory-checkup.db.test.ts`、`tests/memory-relations.db.test.ts:125`、`tests/recall-reviewer.db.test.ts:100` 的独立建角色子用例无法在非 superuser 测试库运行。
