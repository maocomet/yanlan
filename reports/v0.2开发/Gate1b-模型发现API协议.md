# 檐岚 Yanlan v0.2 · Gate 1b 报告 —— Provider 模型发现 · API 路由与协议

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 1（P0）——本 Gate 只做 **§2.2 API 契约**（在 Gate 1a 数据与服务层之上接路由）；**不含** Gate 2 DeepSeek 直连 / 附件 / 前端
- 基线：Gate 1a 已交付 `ProviderModelRepository` / `ProviderModelDiscoveryService` / 解析器（`toProviderModelDto` / `discoveryErrorToAppError` 已备好），本 Gate 在其上接路由
- 约束遵守：只新增向前代码（无新 migration，Gate 1b 不改 schema）；Key 零泄漏；不 `git add` 用户未提交文件；报告含真实测试输出与【未执行】项

---

## 0. 完成清单（对应任务书 Gate 1 §2.2 + 本 Gate 范围）

| 任务书条目 | 状态 | 证据 |
|---|---|---|
| `GET /api/v1/provider-connections/:id/models`：读缓存模型列表 → 200 `{ models, fetched_at, stale }`；**不触发上游副作用**；不返 Key | ☑ | `src/routes/provider-model.ts:28-45`；测试「fresh 缓存 → 200，不触发上游（0 次 fetch）」「无缓存 → 触发一次上游刷新」 |
| `POST /api/v1/provider-connections/:id/models:refresh`：显式刷新 → 200 `{ models, refreshed_at }`；记审计日志；同 connection 并发刷新合并（单上游请求） | ☑ | `:47-75`（single-flight 由服务层 `discovery.refresh` inflight 保证）；测试「成功 + 审计落库无 Key」「两次并发刷新只调用一次上游」 |
| `POST /api/v1/provider-connections/:id/test`：保持现有契约 | ☑ | **未改动** provider-connection 既有 test 路由（可复用发现能力，响应兼容性不变）；回归 `tests/provider-connection.test.ts` 21/21 |
| 模型 DTO：`{ id, display_name, context_length, input_modalities, output_modalities, supports_streaming, supports_tools, available, fetched_at }`；模型 ID 原样保存/提交，display_name 仅展示 | ☑ | 复用 Gate 1a `toProviderModelDto`（`discovery.ts:117`）；测试「字段缺失 → display_name/context_length 为 null（不猜测）」「模型 ID 原样回显」 |
| 分页或安全上限必须存在（默认全量但 5000 条硬上限 + cursor/limit） | ☑ | `provider-model.ts:84-124`（`PROVIDER_MODELS_MAX_LIMIT=5000`，keyset 分页 `limit/cursor`）；测试「分页：limit=2 → 2 + next_cursor；cursor 翻页」 |
| 保存 runtime_config 时校验 model_id 存在且 available；管理员显式使用未知自定义模型的兼容策略单独开关并写测试 | ☑ | `src/routes/runtime-config.ts:126-138` + `ALLOW_CUSTOM_MODELS`（`src/config/{types,load}.ts`、`.env.example`）；测试「model 不存在 → 400」「available=0 → 400」「存在且可用 → 200」「ALLOW_CUSTOM_MODELS=true 放行 → 200」 |
| 错误与日志：401/403→凭据错误、429/5xx/timeout→可重试语义；刷新失败保留 last-good 缓存返回 stale=true；日志只记 connection_id/provider/HTTP 状态/耗时；任何日志/响应/异常/快照无 Key | ☑ | 复用 `discoveryErrorToAppError`；测试「401→502 凭据提示」「429→429」「超时→504」「网络→502」「过大→502」「刷新失败 stale=true + 缓存」；spy logger + 响应/审计 JSON 全量断言无 Key |
| Mock 上游覆盖：200 正常 / 空列表 / 畸形 JSON / 字段缺失 / 401 / 403 / 429 / 500 / 超时 / 连接中断 / 响应过大；重复模型去重 / 模型消失→available=false / 两次并发只调一次上游 / 无 Key 断言 | ☑ | 路由层测试名称与结果见 §3（Gate 1a 已覆盖服务层同清单，本 Gate 在 HTTP 层复验） |

---

## 1. 关键实现说明

### 1.1 新路由模块 `src/routes/provider-model.ts`

- **`GET /:id/models`**：先 `requireAccessibleConnection`（不存在 → 404；`enabled=0` → `provider_unconfigured`，与 `resolveApiKeyByRefOrThrow` / 发现服务一致的 fail-closed 信封），再 `service.getModels(id)`（fresh 缓存直接返回，零上游；无缓存 / TTL 过期才隐式刷新）。返回 `{ models, fetched_at, stale, next_cursor, refresh_error? }`。
- **`POST /:id/models:refresh`**：`service.refresh(id)`（single-flight 合并并发）→ 写审计 `provider_connection.models_refresh`（after 只记 `models_count / fetched_at / stale / refresh_error_kind`，不落模型明细）→ 返回 `{ models, refreshed_at, stale, refresh_error? }`。
- **分页**：keyset 按 `model_id` 升序（仓库 orderBy asc），`cursor` = 上一页最后一条 `model_id`；`limit` 缺省 5000、上限 5000、非法（非正整数 / 0 / 非数字）→ 400；`cursor` 不在当前列表（上游变动）→ 从头重新分页（幂等，不报错）。POST refresh 按 5000 硬截断（安全上限；无需翻页，客户端拿全量刷新）。
- **错误映射**：`runDiscovery` 把 `ModelDiscoveryError` → `discoveryErrorToAppError`（401/403 → `provider_error` 502 + 凭据 user_message；429 → 429；timeout → 504；network/malformed/too_large/5xx → 502）。`service.getModels/refresh` 抛的 `AppError`（404 / provider_unconfigured）原样透传。
- **Secret 边界**：DTO 只经 `toProviderModelDto`（无 Key / ciphertext / raw_metadata）；`refresh_error` 只含 `kind + message`（脱敏）；审计 before/after 由 `AuditLogRepository.redactSensitive` 二次脱敏。

### 1.2 runtime_config 模型校验（任务书 §2.2）

- `PUT /api/v1/agents/:id/runtime` 的 provider 分支在「connection 存在 + provider 匹配」之后、落库之前校验：`providerModelRepo.findByConnectionAndModel(conn.id, model)` 不存在或 `available=0` → 400 `validation_error`（fail-closed，阻止前端用显示名 / 已停用模型）。
- **兼容开关 `ALLOW_CUSTOM_MODELS`**（缺省 `false`）：为 true 时跳过该校验（管理员显式使用未知自定义模型 / 自定义 base_url 场景）。入 `AppConfig.allowCustomModels`，`load.ts` 用 `parseBoolean` 解析，`.env.example` 增注释。
- external runtime（无 provider_connection）不受影响。

### 1.3 装配（`src/server/app.ts`）

- 新增 `ProviderModelRepository` + `ProviderModelDiscoveryService` 构造（`log: app.log`；`fetchImpl/timeoutMs/maxResponseBytes` 走新增 `BuildAppOptions.modelDiscovery*` 可注入，测试可换 fake fetch / spy logger）。
- `providerConnectionService !== undefined` 时注册 `registerProviderModelRoutes`（需 Secret 能力才能访问上游；未装配不注册，与 provider-connection 路由同条件）。
- `registerRuntimeConfigRoutes` 增传 `providerModelRepo` + `allowCustomModels`。
- **本 Gate 对 app.ts 的改动经「先移除用户未提交的 UI 两行 → git add → 还原」手术式暂存**：commit 只含本 Gate 的 40 行新增，用户的 `registerAppUiRoutes` 两行保留在未提交工作树（见 §5）。

---

## 2. 静态检查

```
$ npm run typecheck            # tsc -p tsconfig.json --noEmit   退出码 0
$ npm run build                # tsc -p tsconfig.json            退出码 0
$ npx eslint src/routes/provider-model.ts src/routes/runtime-config.ts \
    src/config/types.ts src/config/load.ts src/server/app.ts \
    tests/provider-model-route.test.ts tests/agent-runtime-config.test.ts
                               # 退出码 0，无 warning
```

## 3. 测试命令与真实输出

> DB integration tests 经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道跑 `chat_backend_test`（Gate 0/1a 同链路）。本 Gate 无新 migration。**SSH 隧道在高负载下会断连**（Gate 1a 已记录的已知环境问题）——单文件整跑多次在约 1~2 分钟负载后连接被切断；因此按 describe 分块跑，避开隧道健康窗口，并如实记录未完整执行项。

### 3.1 模型发现 路由测试（本 Gate 新增，15/15）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/provider-model-route.test.ts --pool=forks
 ✓ tests/provider-model-route.test.ts (15 tests) 184140ms
   ✓ GET … fresh 缓存 → 200 models + fetched_at + stale=false；不触发上游；无 Key  3350ms
   ✓ GET … 无缓存 → 触发一次上游刷新 → 200 models  4676ms
   ✓ GET … connection 不存在 → 404；禁用 → 500 provider_unconfigured（fail-closed）  1816ms
   ✓ GET … 401 无认证；limit 非法 → 400  1307ms
   ✓ GET … 空列表 → 200 models:[]（上游返回空 data）  19508ms
   ✓ GET … 字段缺失 → display_name / context_length 为 null（不猜测）；响应无 Key  4316ms
   ✓ GET … 分页：limit=2 → 2 + next_cursor；cursor 翻页 → 剩余 + null；默认 limit 全量  12249ms
   ✓ GET … 畸形 JSON（无缓存）→ 502 provider_error  9564ms
   ✓ GET … 401（无缓存）→ 502 provider_error + user_message 凭据提示；响应无 Key  6090ms
   ✓ POST … 成功 → 200 models + refreshed_at + stale=false；审计落库；无 Key  5475ms
   ✓ POST … 两次并发刷新 → 只调用一次上游（single-flight）  12105ms
   ✓ POST … 刷新失败（有 last-good 缓存）→ 200 stale=true + 缓存 models + refresh_error.kind  3688ms
   ✓ POST … 刷新失败（无缓存）错误映射：401→502、403→502、429→429、5xx→502、超时→504、网络→502、过大→502  90141ms
   ✓ POST … 畸形 JSON（无缓存）→ 502 provider_error（JSON 解析失败，不误标凭据）  5750ms
   ✓ POST … connection 不存在 → 404；禁用 → 500（无审计写入）  1496ms
 Test Files  1 passed (1)
      Tests  15 passed (15)
```

（单用例已覆盖任务书 §2.4 的 Mock 上游清单：200 正常 / 空列表 / 畸形 JSON / 字段缺失 / 401 / 403 / 429 / 500 / 超时 / 连接中断 / 响应过大，以及重复模型去重（服务层 Gate 1a 已测，路由层沿用解析器）、模型消失→available=false（`markMissingUnavailable`，Gate 1a 已测）、两次并发 single-flight、日志/响应/审计无 Key 断言。）

### 3.2 RuntimeConfig API（含本 Gate 新增 4 条模型校验用例，10/10）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/agent-runtime-config.test.ts --pool=forks -t "RuntimeConfig API"
 ✓ … PUT /agents/:id/runtime（openrouter）→ 200；绑定 provider_connection_id  5798ms
 ✓ … PUT runtime：provider 与 runtime_type 不匹配 → 409；provider_connection 不存在 → 404  3520ms
 ✓ … PUT runtime：external → 200；provider→external 切换清空 provider_connection_id  5942ms
 ✓ … PUT runtime：非法 runtime_type → 400；external 缺 external_runtime_config_id → 400  2227ms
 ✓ … AuditLog：agent.create / profile_update / runtime_update 均落库，无 Secret  6535ms
 ✓ … Gate1 PUT runtime：model 在该 connection 下不存在 → 400 validation_error（不落库）  5173ms
 ✓ … Gate1 PUT runtime：model 存在但 available=0（已停用）→ 400 validation_error  3645ms
 ✓ … Gate1 PUT runtime：model 存在且 available → 200（正常绑定）  4781ms
 ✓ … Gate1 PUT runtime：ALLOW_CUSTOM_MODELS=true → 未知自定义模型放行 200（管理员兼容开关）  3566ms
 ✓ … Gate1 PUT runtime：external 不受模型校验影响（无 provider_connection）  3154ms
 Test Files  1 passed (1)
      Tests  10 passed | 11 skipped (21)
```

### 3.3 既有回归

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/provider-connection.test.ts --pool=forks
 Test Files  1 passed (1)          Tests  21 passed (21)          Duration 36.45s

$ SKIP_DB_TESTS=1 npx vitest run tests/config.test.ts tests/schema.test.ts --pool=forks
 ✓ tests/schema.test.ts (6 tests) 5ms
 ✓ tests/config.test.ts (5 tests) 5ms
 Test Files  2 passed (2)          Tests  11 passed (11)
```

### 3.4 Agent API 块（既有用例；【未完整】）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/agent-runtime-config.test.ts --pool=forks -t "Agent API"
 Test Files  1 failed (1)          Tests  7 failed | 4 passed | 10 skipped (21)
```

**失败原因**：7 条全部在 `beforeEach → t.truncateAll()` 抛 `Connection terminated unexpectedly` / `Connection terminated due to connection timeout`（SSH 隧道在高负载下连接被切断，`tests/helpers/test-db.ts:201` 的 pool.query 断连）——**非断言失败**，用例未执行到任何逻辑。先跑的 4 条（POST /agents 201 / slug 重复 409 / slug 非法 400 / GET 列表）**通过**。这 7 条为既有 Agent/Profile 用例，Gate 1b 只在其同文件内新增了 `makeApp(partial)` 默认参数、`seedProviderConnection(models)` 可选参数与 RuntimeConfig 块新用例，**不触碰 Agent API 代码路径**；完整回归建议在 VPS 宿主本地 / 隧道稳定环境重跑。

### 3.5 整文件（agent-runtime-config.test.ts 21 条）【未完整】

完整文件两次在约第 3 条处因 SSH 隧道断连失败（`Connection terminated unexpectedly`）。与 Gate 1a 记录的「隧道在持续负载约 1 分钟后被切断」一致；本 Gate 已分块验证其全部 RuntimeConfig 逻辑（3.2）与 Agent API 先跑 4 条。

---

## 4. 未执行 / 跳过项（如实声明）

- **`tests/agent-runtime-config.test.ts` Agent API 块 7 条【未完整】**：SSH 隧道断连（环境因素，见 §3.4）；4 条先跑通过。非本 Gate 代码缺陷（本 Gate 改动全部为加法 / 新增 describe）。
- **`verify:migrations` 空库 + 旧库升级【未执行】**：与 Gate 1a 相同环境约束（SSH 隧道连接的 `chat_backend` role 无 `CREATEDB`）；本 Gate 无新 migration，0004 已由 Gate 1a 应用并在真实 `chat_backend_test` 验证。
- 未跑其它 Gate 2~7 相关测试（不在本 Gate 范围）。

---

## 5. 环境步骤与 Git

- **SSH 隧道**：本机 `127.0.0.1:5433 → fuxia-vps:127.0.0.1:5432` 由本会话临时起停（会话开始时端口未监听）；每次起新隧道后可连，高负载 ~1~2 分钟后被切断（已记录为环境限制）。报告不含任何真实 Secret。
- **app.ts 手术式暂存**：用户未提交的 `registerAppUiRoutes` 两行（UI 功能）与 Gate 1b 改动在同一文件。先临时移除这两行 → `git add src/server/app.ts`（暂存仅本 Gate 40 行新增）→ 还原两行到工作树。commit 内 app.ts = HEAD + Gate 1b 新增；用户 UI 两行仍在未提交工作树，未卷进本 commit。
- **Git commit**：`<填于提交后>`，message `feat(gate1): provider model discovery api routes + protocol`（含测试结果摘要）。
- 只 add 本 Gate 新增/修改文件（见下），未触碰用户未提交文件（`ops/*`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/` 等）。

本 Gate 新增/修改文件清单：
| 文件 | 类型 |
|---|---|
| `src/routes/provider-model.ts` | 新（`GET :id/models` / `POST :id/models:refresh` + 分页/访问边界） |
| `src/routes/runtime-config.ts` | 改（provider 分支 model 存在+available 校验） |
| `src/config/types.ts`、`src/config/load.ts`、`.env.example` | 改（`ALLOW_CUSTOM_MODELS` 开关） |
| `src/server/app.ts` | 改（装配 Discovery + 路由 + runtime-config 依赖；**仅本 Gate 40 行**） |
| `tests/provider-model-route.test.ts` | 新（15 用例） |
| `tests/agent-runtime-config.test.ts` | 改（seed 预置模型 + 4 条 Gate1 新用例） |
| `reports/v0.2开发/Gate1b-模型发现API协议.md` | 新（本报告） |

---

## 6. 已知限制

1. **禁用 connection 的模型列表 / 刷新返回 `provider_unconfigured`（HTTP 500）**：沿用项目既有 fail-closed 语义（与 `resolveApiKeyByRefOrThrow` / 发现服务一致）。语义上「禁用 = 不可访问」；如未来希望「禁用但仍可读缓存」可再评估，但会削弱撤销门禁，不推荐。
2. **POST refresh 响应按 5000 硬截断（无 cursor）**：满足「安全上限必须存在」；GET 提供完整 cursor/limit 分页。若上游单列表 >5000 模型，refresh 客户端只拿到前 5000（DB 仍存全量）。
3. **`refresh_error` 为附加字段**：GET/POST 在 `stale=true` 时携带 `{ kind, message }`（脱敏），正常成功响应无此字段；向前兼容（前端可忽略）。
4. **Gateway 依赖 Gate 2**：`provider=deepseek` 的模型发现解析器 Gate 1a 已就绪，但 connection 尚不可建（DB CHECK / TS union / AJV enum 仍只允许 openrouter/glm），路由对 openrouter/glm 直接可用，deepseek 连接待 Gate 2 开通。
5. **测试环境**：SSH 隧道高负载断连是唯一阻碍完整回归的因素（非代码）；建议 VPS 宿主本地跑 `tests/agent-runtime-config.test.ts` 全量。
