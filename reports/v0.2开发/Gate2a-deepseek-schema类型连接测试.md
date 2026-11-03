# 檐岚 Yanlan v0.2 · Gate 2a 报告 —— DeepSeek 官方 API 直连（schema / 类型 / 连接测试）

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 2（P0，DeepSeek 官方 API 直连）的 **Gate 2a**——只交付 schema / 类型 / 连接测试；**DeepSeekRuntime 本体归 Gate 2b，本 Gate 不实现**
- 基线：Gate 1 已提交（`03898e9` / `e7b974b`，provider_model 发现 + 0004）；本 Gate 在其上新增 `provider=deepseek`
- 约束遵守：只新增向前迁移；不改旧 migration（0000~0004）；Key 零泄漏；不 `git add` 用户未提交文件；报告含真实测试输出与【未执行】项

---

## 1. 任务书 §3.1 完成清单

| 任务书条目 | 完成 | 证据 |
|---|---|---|
| [后端] 新增 migration：`provider_connection_provider_check` 与 `runtime_config_runtime_type_check` 各 DROP+ADD 加入 `'deepseek'`；不改旧 migration | ☑ | `drizzle/0005_sharp_terrax.sql`（drizzle-kit 生成，人工 review 见 §3） |
| [后端] 更新所有 TS union / AJV enum / RuntimeSnapshot / RuntimeRegistry / 路由说明 / DTO / 测试夹具 | ☑ | 见 §2（DB CHECK、TS union、AJV enum、RuntimeSnapshot 四处同步，含测试夹具与文档样例） |
| [后端] DeepSeek 默认 base_url=`https://api.deepseek.com`；URL 校验与现有 Provider 一致（http/https） | ☑ | `DEEPSEEK_DEFAULT_BASE_URL`（`src/secret/connection-tester.ts:7`，与 Gate 1a `src/provider-model/discovery.ts:21` 同值）；URL 校验复用 `ProviderConnectionSecretService.create` 既有 `new URL` + http(s) 白名单（`provider-connection-secret.ts:102-112`） |
| [后端] DeepSeek Key 复用现有 ProviderConnectionSecretService / SecretStore 加密、轮换、脱敏、审计链路；不创建第二套明文配置 | ☑ | deepseek 只是 `PROVIDER_CONNECTION_PROVIDERS` 新增成员，走同一 `key_ref=deepseek:sk_<id>` / BYTEA 密文 / enabled 撤销门禁 / 审计链路；测试覆盖 create→decrypt 往返、旋转、revoke fail-closed |
| [后端] 连接测试优先访问 `/models`；上游 401/403 → 可理解凭据错误；429/5xx/timeout → 保留可重试语义 | ☑ | `src/secret/connection-tester.ts:49-53` deepseek 分支 → `testModelsEndpoint`；401/403→凭据错误、429/5xx/超时/网络→error +「可稍后重试」 |
| 测试：deepseek 连接创建 / 校验 / 连接测试（mock 401/429/5xx/超时）/ 类型枚举同步；新增后现有测试仍绿 | ☑ | `tests/provider-connection.test.ts` Gate 2a 组 7 条 + 全量回归，见 §5 |

---

## 2. 代码枚举同步清单（"不只改数据库不改类型"）

| 位置 | 变更 |
|---|---|
| `src/db/schema/index.ts:286` | CHECK `provider_connection_provider_check`：`in ('openrouter','glm')` → `in ('openrouter','glm','deepseek')` |
| `src/db/schema/index.ts:345` | CHECK `runtime_config_runtime_type_check`：`in ('openrouter','glm','external')` → `in ('openrouter','glm','external','deepseek')` |
| `src/secret/provider-connection-secret.ts:15` | `PROVIDER_CONNECTION_PROVIDERS = ['openrouter','glm','deepseek']` |
| `src/runtime/registry.ts:14` | `RUNTIME_TYPES = ['openrouter','glm','external','deepseek']` |
| `src/routes/runtime-config.ts:30` | 同名 AJV enum `RUNTIME_TYPES` + 路由 doc 注释（openrouter/glm/deepseek） |
| `src/chat/types.ts:23` | `RuntimeSnapshot.runtime_type: 'openrouter' | 'glm' | 'external' | 'deepseek'` |
| `src/secret/connection-tester.ts` | 新增 `DEEPSEEK_DEFAULT_BASE_URL` + deepseek 分支 + `testModelsEndpoint` 429/5xx/超时 detail 增加「可稍后重试」 |
| `src/secret/index.ts` | 导出 `DEEPSEEK_DEFAULT_BASE_URL` |
| 测试夹具 | `tests/agent-runtime-config.test.ts:88`、`tests/provider-model-route.test.ts:144` 的 provider union 加 `'deepseek'`；`tests/runtime.test.ts:267` 未注册断言循环加 `'deepseek'` |
| 文档样例 | `docs/api.md`（runtime_type / provider 枚举样例）、`docs/frontend-handoff.md:199-200`、`README.md:45,91` |
| `src/server/app.ts` `createSnapshotRuntimeRegistry` | **不改**：DeepSeekRuntime 工厂注册归 Gate 2b；本 Gate 加入 deepseek 后 `registry.get('deepseek')` fail-closed 抛 `provider_unconfigured`（`tests/runtime.test.ts` 已断言）。且该文件含用户未提交改动（`registerAppUiRoutes` 两行），本 Gate 不触碰 |

> 全仓搜索 `openrouter' | 'glm` / `'openrouter','glm'` / `openrouter/glm` 等 hardcode 逐一核对（见 Gate 0 §5 枚举清单）：src/ 与 tests/ 内所有 TS union 均已同步；余下命中均为已更新的新值或普通叙述注释，不属枚举。

---

## 3. migration `0005_sharp_terrax.sql`

生成方式：改 schema（唯一真相源）→ `npx drizzle-kit generate`。生成后人工 review：**只有两条 CHECK 的 DROP+ADD，无连坐 DDL**（Gate 0 D7 风险未发生）。

```sql
ALTER TABLE "provider_connection" DROP CONSTRAINT "provider_connection_provider_check";--> statement-breakpoint
ALTER TABLE "runtime_config" DROP CONSTRAINT "runtime_config_runtime_type_check";--> statement-breakpoint
ALTER TABLE "provider_connection" ADD CONSTRAINT "provider_connection_provider_check" CHECK ("provider_connection"."provider" in ('openrouter','glm','deepseek'));--> statement-breakpoint
ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_runtime_type_check" CHECK ("runtime_config"."runtime_type" in ('openrouter','glm','external','deepseek'));
```

- 空库：0000~0004 → 0005 顺序执行；两条约束在 0000 建表时已存在，DROP+ADD 合法。
- 旧库：直接执行；既有 openrouter/glm/external 数据不受影响（CHECK 只加值不减值）。
- 回滚：恢复原 CHECK——
  ```sql
  ALTER TABLE "provider_connection" DROP CONSTRAINT "provider_connection_provider_check";
  ALTER TABLE "provider_connection" ADD CONSTRAINT "provider_connection_provider_check" CHECK ("provider_connection"."provider" in ('openrouter','glm'));
  ALTER TABLE "runtime_config" DROP CONSTRAINT "runtime_config_runtime_type_check";
  ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_runtime_type_check" CHECK ("runtime_config"."runtime_type" in ('openrouter','glm','external'));
  ```
  回滚后新建的 deepseek 连接/配置会违反 CHECK 变非法——属预期；需先迁出/清理 deepseek 数据再回滚。
- 同步变更的 drizzle meta：`drizzle/meta/_journal.json`（idx 5）+ `drizzle/meta/0005_snapshot.json`（drizzle-kit 自动生成）。

---

## 4. 关键实现说明

### 4.1 连接测试 deepseek 分支（`src/secret/connection-tester.ts`）

```ts
if (connection.provider === 'deepseek') {
  // 官方 `GET /models` 即连接门禁（任务书 §3.1）：401/403 → 明确凭据错误；
  // 429/5xx/超时/网络 → error + "可稍后重试"（保留可重试语义，不误判为凭据失效）。
  return testModelsEndpoint(connection.baseUrl, DEEPSEEK_DEFAULT_BASE_URL, apiKey, deps);
}
```

- 复用 `testModelsEndpoint`（与 openrouter 同构：官方 `/models` 为连接门禁），并把 429/5xx/超时/网络的 `detail` 统一追加「，可稍后重试」——**可重试语义保留在用户可读信息层**：429/5xx/超时 ≠ 凭据失效，用户可稍后重试连接测试（不改变 DB status 语义，仍为 `error`，与 openrouter 既有行为一致）。
- `testModelsEndpoint` 401/403 保持既有 detail（「认证失败（API Key 无效或已过期）」/「无权限（403…）」），与 openrouter 完全一致；上游 401/403 走 `ProviderConnectionSecretService.testConnection` 落库 `status='error'`。
- 默认 base_url `https://api.deepseek.com`；允许受控自定义兼容端点（`provider_connection.base_url` 覆盖），URL 校验沿用 create 时 http/https 白名单（Gate 0 R9 SSRF 防线与 openrouter/glm 同等对待，归部署/文档层面注明）。

### 4.2 DeepSeek Key 复用既有 Secret 链路

`PROVIDER_CONNECTION_PROVIDERS` 加入 `'deepseek'` 后，`ProviderConnectionSecretService` 全部能力自动对 deepseek 生效：
- 创建：`SecretStore.encrypt` → `api_key_ciphertext`(BYTEA)；`key_ref = deepseek:sk_<connection_id>`（唯一 + 不可变）。
- 轮换：换 Key = 新建连接（新 ref），旧连接密文不动，历史 Generation snapshot 的旧 ref 仍解析旧 Key。
- 撤销：`enabled=0` fail-closed（`resolveApiKeyByRef` 返回 undefined / `resolveApiKeyByRefOrThrow` 抛 `provider_unconfigured`），零 outbound。
- 脱敏：DTO / 审计 / 日志 / 测试断言只含 `*_ref`，绝无明文。

### 4.3 RuntimeRegistry 与 DeepSeekRuntime 的边界

- `RUNTIME_TYPES` / `RuntimeSnapshot.runtime_type` 已允许 `'deepseek'`（类型层同步完成）。
- `createSnapshotRuntimeRegistry` **未注册 deepseek 工厂**（在用户未提交改动的 `src/server/app.ts` 内；且 DeepSeekRuntime 本体属 Gate 2b）→ 本 Gate 中 `registry.get('deepseek')` fail-closed 抛 `ChatRuntimeError('runtime_unavailable')`（信封 `provider_unconfigured`），`tests/runtime.test.ts` 已把 deepseek 加入未注册断言循环验证。
- 含义：Gate 2a 可创建 `provider=deepseek` 连接、绑定 `runtime_type=deepseek` runtime_config、跑连接测试 / 模型发现；但**发消息 → Generation 执行在 Gate 2b 实现 DeepSeekRuntime 前会得到明确「未配置/未注册」错误**，不会静默丢请求。这是保守且符合任务书分 Gate 交付的边界。

---

## 5. 测试命令与真实结果

> DB 集成测试经 `TEST_DB_SSH_HOST=fuxia-vps` 隧道（本地 5433→VPS 5432）连接 `chat_backend_test`。**测试库 schema 升级（环境步骤，不入 commit）**：`chat_backend_test` 由 schema 快照方式维护（无 `__drizzle_migrations`），按 Gate 1a 同款方式手工逐条执行 `0005` 的 DDL 后运行（迁移本身因此已在「旧 CHECK + 既有数据」的真实库上验证通过）。

### 5.1 静态检查

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0（无类型错误） |
| `npm run build` | exit 0 |
| `npx eslint <本 Gate 改动文件>` | exit 0（无告警） |

### 5.2 本 Gate 新增 deepseek 测试（`tests/provider-connection.test.ts` Gate 2a 组）

DB 集成（chat_backend_test，经隧道）：**28/28 通过**，其中 deepseek 7 条：

| 用例 | 结果 |
|---|---|
| create deepseek → encrypt→decrypt 往返；key_ref = `deepseek:sk_<id>`；密文不透明文 | ✓ |
| create deepseek 校验：空 api_key / 非法 base_url → validation_error | ✓ |
| HTTP POST /provider-connections provider=deepseek → 201；DTO 无 Key；key_ref 前缀 deepseek | ✓ |
| 连接测试 fake 200（DeepSeek `/models` 真实结构 mock：`{object:'list',data:[{id:'deepseek-chat'...}]}`，作 Gate 2b Discovery 解析参考）→ ok；DB status=ok | ✓ |
| 连接测试 401/403 → 明确凭据错误；429/5xx → error 可稍后重试；不泄漏 Key | ✓ |
| testProviderConnection 独立：deepseek 超时 → 连接超时可稍后重试；网络 → 连接失败可稍后重试 | ✓ |
| 枚举同步：`PROVIDER_CONNECTION_PROVIDERS` / `RUNTIME_TYPES` 含 deepseek；RuntimeSnapshot 接受 deepseek | ✓ |

（`tests/provider-connection.test.ts` 既有 21 条 openrouter/glm/Secret 快照用例同样全绿——**新增枚举未破坏既有路径**。）

### 5.3 回归（新增后现有测试是否仍绿）

| 测试 | 结果 |
|---|---|
| `tests/provider-model-route.test.ts`（DB，Gate 1b 模型发现 API） | 15/15 ✓ |
| `tests/schema.test.ts`（schema 结构） | 6/6 ✓ |
| `tests/runtime.test.ts`（Registry，含 deepseek 未注册 fail-closed 断言） | 13/13 ✓ |
| `tests/agent-runtime-config.test.ts` · RuntimeConfig API 组（DB，-t 过滤） | 10/10 ✓ |
| **全量非 DB 测试**（`SKIP_DB_TESTS=1 npx vitest run`） | **37 files / 336 tests 全过，0 失败**（34 DB 文件按 SKIP 跳过） |

### 5.4 迁移验证

| 验证 | 结果 |
|---|---|
| drizzle-kit 生成 `0005_sharp_terrax.sql` | ✓（人工 review：仅两条 CHECK DROP+ADD，无连坐 DDL） |
| 旧库实测：对已含旧 CHECK 的 `chat_backend_test` 执行 0005 DDL | ✓（约束定义已更新为含 deepseek，见 §3/§5.2 前置） |
| 空库全量 + 旧库升级自动化（`verify:migrations`） | 【未执行】：DB role `chat_backend` 无 CREATEDB 权限（VPS 侧 `permission denied to create database`），且 SSH 隧道不稳定；0005 为纯 DROP+ADD CHECK，已在旧库实测通过，空库路径的约束存在性由 0000 建表保证 |

---

## 6. 未执行 / 跳过项【未执行】

1. **`verify:migrations`（空库全量 + 旧库升级自动化）**：【未执行】。`chat_backend` role 缺 CREATEDB 权限（`permission denied to create database`）。替代证据：0005 DDL 已在真实旧 schema 的 `chat_backend_test` 上执行通过；SQL 为两条 DROP+ADD（约束由 0000 建表保证存在），风险极低。
2. **`tests/agent-runtime-config.test.ts` 全量**：仅 **RuntimeConfig API 组 10/10** 完成验证；"Agent API 最小集" 组（11 条）受 VPS SSH 隧道不稳定（多次 `Connection terminated` / `ECONNREFUSED`，均为网络层非断言失败）未能完整跑通。该文件本 Gate 仅做编译期类型 union 改动（`seedProviderConnection` 形参类型），不改变运行时行为；此前失败均为连接错误，无任何断言失败。
3. **DeepSeek 真实网络 smoke test**：本 Gate 按任务书不依赖公网/真实 Secret；`seed-provider-connection.ts` 人工门禁脚本留待部署后人工执行（Gate 7）。

---

## 7. 提交

- **Git commit**：`d4d62d3`，message `feat(gate2): deepseek schema/类型/连接测试（migration 0005）`（含测试结果摘要）。
- 只 `git add` 本 Gate 新增/修改文件（见下），**未触碰用户未提交文件**（`ops/*`、`src/server/app.ts`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/`、`reports/檐岚-*.docx*` 等）。
- 本 Gate 新增/修改文件：
  - migration：`drizzle/0005_sharp_terrax.sql`、`drizzle/meta/_journal.json`、`drizzle/meta/0005_snapshot.json`
  - src：`src/db/schema/index.ts`、`src/secret/provider-connection-secret.ts`、`src/secret/connection-tester.ts`、`src/secret/index.ts`、`src/runtime/registry.ts`、`src/routes/runtime-config.ts`、`src/chat/types.ts`
  - tests：`tests/provider-connection.test.ts`、`tests/agent-runtime-config.test.ts`、`tests/provider-model-route.test.ts`、`tests/runtime.test.ts`
  - docs：`docs/api.md`、`docs/frontend-handoff.md`、`README.md`
  - 本报告

---

## 8. 已知限制

- **DeepSeekRuntime 未实现**（归 Gate 2b）：本 Gate 可建连接 / 绑定 runtime / 跑连接测试与模型发现；`runtime_type=deepseek` 的 Generation 执行在 Gate 2b 前会 fail-closed（`provider_unconfigured`），不会静默丢请求。
- **`createSnapshotRuntimeRegistry` 未注册 deepseek 工厂**：文件含用户未提交改动，且工厂实现依赖 DeepSeekRuntime（Gate 2b）；本 Gate 不触碰。
- **`verify:migrations` 空库/旧库自动化未执行**：DB role 缺 CREATEDB（见 §6）；0005 的 DDL 已在旧库实测，回滚 SQL 见 §3。
- **VPS SSH 隧道不稳定**：DB 集成测试经隧道分批跑通关键文件（provider-connection / provider-model-route / schema / runtime-config 组 / runtime）；个别长跑文件受网络抖动影响（见 §6），均为网络层失败。
- **`chat_backend_test` 为 schema 快照维护**（无 `__drizzle_migrations`）：0005 DDL 为环境步骤手工应用，未写入迁移跟踪表（与 Gate 1a `0004` 同款流程）；新建测试库时应直接应用全量 migration。

---

## 9. 安全自查

- **Key 零泄漏**：deepseek Key 走既有 SecretStore 密文落库；测试断言、报告、commit message 均无真实 Key（全部占位假 Key）。日志/审计只含 `connection_id / provider / HTTP 状态 / detail`，不含 Authorization 值。
- **SSRF / base_url**：deepseek 自定义 base_url 与 openrouter/glm 同一 http/https 校验路径；SSRF 防线（loopback/私网拦截）建议部署时统一实施（Gate 0 R9）。
- **凭据错误语义**：仅上游 401/403 判定凭据错误（落库 `status='error'`）；429/5xx/超时保留「可稍后重试」提示，不误标为凭据失效。
- **fail-closed**：`registry.get('deepseek')` 未注册 → `provider_unconfigured`；revoke（enabled=0）→ 零 outbound。
