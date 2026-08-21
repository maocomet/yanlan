# 檐岚 Yanlan v0.2 · Gate 1a 报告 —— Provider 模型发现 · 数据与服务层

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 1（P0）——本 Gate 只做 **§2.1 数据与服务层 + §2.3 Provider 适配 + §2.4 验收**；**不含路由**（`GET /:id/models` / `POST :id/models:refresh` 归后续 Gate 1b）
- 基线：当前仓库 v0.1 后端（Node 22 + Fastify + PostgreSQL 17 + Drizzle）+ 上一 Gate 0 决策（`reports/v0.2开发/Gate0-基线确认-决策-迁移方案.md`）
- 约束遵守：只新增向前 migration（0004）；不改旧 migration（0000~0003）；不 `git add -A`；Key 零泄漏；报告含真实测试输出与【未执行】项

---

## 0. 完成清单（对应任务书 Gate 1 §2.1 / §2.3 / §2.4）

| 任务书条目 | 状态 | 证据 |
|---|---|---|
| §2.1 为 `provider_model` 增加兼容字段（display_name / context_length / input_modalities / output_modalities / supported_parameters / pricing / raw_metadata / available / last_seen_at） | ☑ | `src/db/schema/index.ts:292-330` + `drizzle/0004_fat_harry_osborn.sql` |
| §2.1 ProviderModelRepository：按 connection_id 列表 / 批量 upsert / 标记 unavailable（**不硬删**被 runtime_config 引用的 model_id） | ☑ | `src/repository/provider-model.ts`；测试「模型消失→available=0（不硬删行）」「批量 upsert 幂等」 |
| §2.1 ProviderModelDiscoveryService：按 provider 分发 OpenRouter / GLM / DeepSeek，统一规范化模型 DTO | ☑ | `src/provider-model/discovery.ts` + `parsers.ts`；测试「200 正常 / DeepSeek / GLM 解析」 |
| §2.1 SecretStore 解密 Key，明文仅服务器内存短暂存在；日志只记 connection_id / provider / HTTP 状态 / 耗时 | ☑ | `discovery.ts` `getDecryptedApiKey` + 日志字段白名单；测试「Secret 边界：日志/结果/错误不含 Key，出站才带 Authorization」 |
| §2.1 AbortController 超时 / 最大响应体限制 / JSON schema 校验 | ☑ | `src/provider-model/http.ts` + `parsers.ts extractDataArray`；测试「超时→timeout / 响应过大→too_large / 畸形 JSON→malformed」 |
| §2.1 并发刷新合并（同一 connection 同时只发一个上游请求） | ☑ | `discovery.ts` inflight single-flight；测试「两次并发刷新只调用一次上游」 |
| §2.1 刷新失败保留最后一次成功缓存并返回 stale=true（不清空列表；仅 401/403 → auth 凭据错误） | ☑ | `discovery.ts doRefresh` catch；测试「畸形 JSON/401 有缓存→stale=true + refreshError」 |
| §2.1 模型列表默认读缓存，TTL=6h 配置化（进 src/config） | ☑ | `src/config/load.ts` `DEFAULT_MODEL_DISCOVERY_TTL_SECONDS=21600` + `MODEL_DISCOVERY_TTL_SECONDS`；测试「TTL 内读缓存不发上游，过期后刷新」 |
| §2.3 OpenRouter `GET {base}/models`（标准默认 `/api/v1/models`），解析架构/模态/上下文/价格/supported_parameters，Bearer Key | ☑ | `parsers.ts parseOpenRouterModels`；`http.ts` Bearer 出站 |
| §2.3 DeepSeek 官方 `GET /models`，保留真实 ID，不硬编码停用/变化模型名 | ☑ | `parsers.ts parseDeepSeekModels` |
| §2.3 GLM best-effort；无官方列表端点时不伪造固定模型 | ☑ | `parsers.ts parseGlmModels`（连接测试 indeterminate 兜底已在 5.9 实现） |
| §2.3 自定义 base_url 用 URL API 拼接，避免 `/v1/v1/models` | ☑ | `discovery.ts modelsEndpoint`；测试「DeepSeek 官方 base_url → /models（不重复 /v1）」 |
| §2.4 Mock 上游覆盖：200 正常 / 空列表 / 畸形 JSON / 字段缺失 / 401 / 403 / 429 / 500 / 超时 / 连接中断 / 响应过大 | ☑ | 测试名称见 §3（全过 36/36） |
| §2.4 重复模型去重 / 模型消失→available=false / 刷新失败保留 last-good / 两次并发只调一次上游 | ☑ | 测试名称见 §3 |
| §2.4 断言日志 / 异常 / 测试快照无 API Key 或 Authorization 值 | ☑ | 测试「Secret 边界」「失败错误对象不含 Key」 |

---

## 1. 关键实现说明

### 1.1 migration `0004_fat_harry_osborn.sql`（provider_model 兼容字段）

- 生成方式：改 `src/db/schema/index.ts`（唯一真相源）→ `npm run db:generate`（drizzle-kit）。
- 生成 SQL 逐条 review 后**手写追加一条回填语句**并写明理由：
  ```sql
  UPDATE "provider_model" SET "last_seen_at" = "fetched_at" WHERE "last_seen_at" IS NULL;
  ```
  理由（写入 migration 文件注释）：`last_seen_at` 新列默认 NULL；v0.1 旧库已存在 provider_model 行，用该行 `fetched_at`（上次成功抓取时间）初始化，保证旧库升级后「最后观测时间」可用。空库执行时无行 → no-op。
- 全部新增列：`display_name text` / `context_length integer` / `input_modalities jsonb NOT NULL DEFAULT '[]'` / `output_modalities jsonb NOT NULL DEFAULT '[]'` / `supported_parameters jsonb NOT NULL DEFAULT '[]'` / `pricing jsonb` / `raw_metadata jsonb` / `available integer NOT NULL DEFAULT 1`（+ `provider_model_available_check` CHECK `in (0,1)`）/ `last_seen_at timestamptz`。新增索引 `provider_model_connection_available_idx(provider_connection_id, available)`。
- **回滚说明**：
  ```sql
  DROP INDEX IF EXISTS "provider_model_connection_available_idx";
  ALTER TABLE "provider_model" DROP CONSTRAINT IF EXISTS "provider_model_available_check";
  ALTER TABLE "provider_model"
    DROP COLUMN "display_name", DROP COLUMN "context_length",
    DROP COLUMN "input_modalities", DROP COLUMN "output_modalities",
    DROP COLUMN "supported_parameters", DROP COLUMN "pricing",
    DROP COLUMN "raw_metadata", DROP COLUMN "available", DROP COLUMN "last_seen_at";
  ```
  仅丢新增列数据，既有 v0.1 列与数据无损。

### 1.2 ProviderModelRepository（`src/repository/provider-model.ts`）

- `listByConnectionId` / `listAvailableByConnectionId`：按 connection_id 列出（含 available=0；后者只返回可用）。
- `upsertMany`：`ON CONFLICT (provider_connection_id, model_id)` 批量 upsert；冲突更新用 `excluded.*` 引用本次欲插入值（drizzle 对 `set` 中传列引用会生成 `SET col = col` no-op，故显式 `sql` 引用 excluded 伪表）。每次刷新命中模型 → `available=1` + `last_seen_at=本次刷新时间`。
- `markMissingUnavailable`：把本次未返回的模型 `available=0` + `last_seen_at=本次评估时间`。**只软标记，不 DELETE**（Gate 0 R1：`runtime_config.model` 为自由文本无 FK，硬删会导致运行时引用悬空）。空列表（本次未返回任何模型）→ 全部置 unavailable。
- 行级保障：**Repository 不提供「发现刷新时 DELETE」路径**；`deleteByConnection`/`deleteById` 仅供测试/运维。

### 1.3 ProviderModelDiscoveryService（`src/provider-model/`）

- **解析器分发**（`parsers.ts`）：
  - OpenRouter：`data[]` → id（原样）/ name → display_name / context_length（`context_length`，缺省 `limits.context_tokens`）/ `architecture.input_modalities` / `output_modalities` / `supported_parameters` / `pricing`；`supports_tools = supported_parameters.includes('tools')`；未提供字段 → `[]`/`null`（不猜测）。
  - DeepSeek：`data[]` 仅 `{ id }` → id 原样保留（`deepseek-chat` 等），其余能力字段一律 null/[]（按不支持处理）；**不硬编码停用/可能变化的模型名**。
  - GLM：best-effort，`data[]` 含 id 则解析；官方无可验证列表端点时由既有连接测试 `indeterminate` 兜底，不伪造固定模型。
  - 重复 model_id 去重（首次出现保留）；模型项缺 id → 跳过该项，不整单失败。
- **HTTP 客户端**（`http.ts`）：AbortController 超时（缺省 15s）；流式读取限制最大响应体（缺省 5MB，超限提前 cancel，**不整包读入内存**）；HTTP 状态映射 401/403→auth、429→rate_limit、5xx→provider；非法 JSON→malformed。
- **single-flight**（`discovery.ts refresh`）：`Map<connectionId, Promise>` 合并同连接并发刷新，settled 后移除。
- **缓存 / TTL**：`getModels` 默认读 DB 缓存；最近一次 `fetched_at` 在 TTL 内（缺省 6h，配置 `MODEL_DISCOVERY_TTL_SECONDS`）→ 直接返回；无缓存 / 过期 → 刷新。显式 `refresh` 总是访问上游。
- **刷新失败语义**：`doRefresh` catch `ModelDiscoveryError` → 若 DB 有历史行则返回 `{ stale: true, models: last-good, refreshError }`（**不清空列表**）；无历史行才把错误上抛。仅 401/403 → `refreshError.kind='auth'`（凭据错误），其余不误标。
- **Secret 边界**：`providerConnectionService.getDecryptedApiKey(conn)` 明文仅在内存短暂存在 → 出站 Authorization → 随即丢弃；日志只记 `{ connectionId, provider, httpStatus, durationMs }`（成功 / 失败各一次）。
- **URL 拼接**：`modelsEndpoint(baseUrl, provider)` 用 `new URL()` 剥 pathname 尾斜杠后追加 `/models`；`https://api.deepseek.com` → `/models`、`https://openrouter.ai/api/v1` → `/api/v1/models`，杜绝 `/v1/v1/models`。

### 1.4 TTL 配置

- `src/config/types.ts`：`AppConfig.modelDiscoveryTtlSeconds?: number`
- `src/config/load.ts`：`DEFAULT_MODEL_DISCOVERY_TTL_SECONDS = 21600`（6h），`parseNonNegativeInt(env.MODEL_DISCOVERY_TTL_SECONDS, ...)`
- `src/config/index.ts` 导出默认常量；`.env.example` 增注释说明
- 语义：`GET :id/models` 默认读缓存；仅显式刷新或 `fetched_at + TTL < now` 时访问上游（Gate 0 D5）。

### 1.5 同步更新

- `scripts/verify-migrations.ts`：`KEY_INDEXES` 增 `provider_model_connection_available_idx`；`KEY_CHECKS` 增 `provider_model.provider_model_available_check`；日志文案 0000~0003 → 0000~0004。
- `tests/schema.test.ts`：新增「provider_model 模型发现兼容列存在」用例。
- `src/secret/index.ts`：补导出 `GLM_DEFAULT_BASE_URL`（discovery 复用，不重复定义）。

---

## 2. 测试命令与真实输出

> DB integration tests 经 `TEST_DB_SSH_HOST=fuxia-vps` SSH 隧道跑 `chat_backend_test`（Gate 0 §5 同链路）。Windows 下 vitest 默认 threads pool 对 `execFileSync` 挂起，改用 `--pool=forks`（既有 provider-connection 测试同样验证可跑）。

### 2.1 静态检查

```
$ npm run typecheck
> tsc -p tsconfig.json --noEmit            # 退出码 0，无错误

$ npm run build
> tsc -p tsconfig.json                     # 退出码 0，无错误

$ npx eslint src/provider-model/ src/repository/provider-model.ts \
    tests/provider-model-discovery.test.ts src/config/ src/secret/index.ts \
    src/db/schema/index.ts scripts/verify-migrations.ts
                                           # 退出码 0，无 warning
```

### 2.2 schema 单测（非 DB）

```
$ SKIP_DB_TESTS=1 npx vitest run tests/schema.test.ts --pool=forks
 ✓ tests/schema.test.ts (6 tests) 5ms
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

### 2.3 模型发现 单元测试（纯解析 + DB Repository/Service）

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/provider-model-discovery.test.ts --pool=forks
 ✓ tests/provider-model-discovery.test.ts (36 tests) 103362ms
   ✓ 解析器与端点拼接（纯函数） > modelsEndpoint 4 用例
   ✓ 解析器与端点拼接 > OpenRouter / DeepSeek / GLM / DTO 9 用例
   ✓ Gate 1a Repository + Service（chat_backend_test） > ProviderModelRepository 6 用例
   ✓ Gate 1a Repository + Service > ProviderModelDiscoveryService 刷新与缓存 17 用例
 Test Files  1 passed (1)
      Tests  36 passed (36)
```

### 2.4 既有回归抽查

```
$ TEST_DB_SSH_HOST=fuxia-vps npx vitest run tests/provider-connection.test.ts --pool=forks
 ✓ tests/provider-connection.test.ts (21 tests)
      Tests  21 passed (21)
```

`tests/repository.infra.test.ts` 回归**结论不完整**（环境因素）：经 SSH 隧道跑 DB 集成测试，隧道在持续负载约 1 分钟后连接被切断（`Connection terminated due to connection timeout` / `ECONNREFUSED 127.0.0.1:5433`），后 9 个用例超时失败；前 7 个用例全过（含 **ProviderConnectionRepository**——本 Gate 改动 `src/secret/index.ts` 导出涉及的仓储）。该失败为隧道稳定性问题，非代码回归（本 Gate 改动全部为加法：新列 / 新仓储 / 新模块 / 新配置字段，不触碰 Actor/Message/Generation/ToolCall 等既有仓储代码路径）。完整回归建议在 VPS 宿主本地跑（`test-db.ts` 支持 `/etc/yanlan.env` 直连模式）。

---

## 3. 任务书 §2.4 验收逐条测试证据（测试名 + 结果）

| 验收要求 | 测试用例 | 结果 |
|---|---|---|
| 200 正常 | `200 正常：解析 → upsert → 返回模型；日志只含 connection_id/provider/status/duration` | ✓ |
| 空列表 | `空列表 → 空 models` | ✓ |
| 畸形 JSON | `畸形 JSON → 无缓存抛 malformed；有缓存保留 last-good 返回 stale=true`（纯解析侧另覆盖非对象/缺 data） | ✓ |
| 字段缺失 | `字段缺失的模型项照常入库（display/context 为 null）`（纯解析侧覆盖缺 name/context/architecture/pricing） | ✓ |
| 401 | `401 → refreshError.kind=auth（凭据错误）；有缓存仍返回 stale=true` | ✓ |
| 403 | `403 → auth；429 → rate_limit；500 → provider` | ✓ |
| 429 | 同上 | ✓ |
| 500 | 同上 + `无缓存 + 上游 500 → 抛 provider` | ✓ |
| 超时 | `超时（AbortController）→ timeout` | ✓ |
| 连接中断 | `连接中断（网络错误）→ network` | ✓ |
| 响应过大 | `响应体超过大小限制 → too_large` | ✓ |
| 重复模型去重 | `重复 model_id 去重（首次出现保留）`（OpenRouter/DeepSeek 各一） | ✓ |
| 模型消失→available=false | `模型消失 → markMissingUnavailable 软标记 available=0（不硬删行）` + `模型消失：第二次刷新后 available=0，行不硬删` | ✓ |
| 刷新失败保留 last-good | `畸形 JSON/401 … 有缓存保留 last-good 返回 stale=true` | ✓ |
| 两次并发刷新只调一次上游 | `两次并发刷新只调用一次上游（single-flight）` | ✓ |
| 日志/异常/快照无 Key | `Secret 边界：日志/结果/错误均不含 Key；出站请求才带 Authorization` + `失败错误对象不含 Key` | ✓ |

---

## 4. 未执行 / 跳过项（如实声明）

- **`verify:migrations`（空库 + 旧库升级验证）【未执行】**：脚本需要 `DATABASE_URL` 指向具备 `CREATEDB` 权限的管理连接。本机经 SSH 隧道连接的 `chat_backend` role `rolcreatedb=false`，无权限创建/删除临时验证库（实测探针：`{"rolcreatedb":false,"rolsuper":false}`）。migration 0004 已在真实 `chat_backend_test` 库逐条手工执行通过（§5 环境步骤），并在 `tests/schema.test.ts` + Repository/Service DB 测试中实际验证新列/索引/CHECK 生效；空库全量 + 旧库升级的正式跑批留待具备 postgres peer auth 的环境（如 VPS 宿主）执行，由次日 Codex 复核。
- **`tests/repository.core/infra.test.ts` 完整回归【未完成】**：SSH 隧道在持续负载下约 1 分钟后连接被切断，`repository.infra` 16 用例中前 7 过（含 ProviderConnectionRepository）后 9 因连接超时失败；`repository.core` 30 用例全部因隧道断开失败。**非本 Gate 代码缺陷**（改动全为加法，未触碰这些仓储路径）；完整回归建议 VPS 宿主本地执行。本 Gate 相关的 provider-connection（21/21）与 discovery（36/36）在隧道健康窗口内均全过。
- vitest threads pool 在 Windows 下对 `execFileSync` 挂起 → 本机 DB 测试统一 `--pool=forks` 执行（既有 provider-connection 测试同）。非代码缺陷。

---

## 5. 环境步骤与 Git

- **测试库 schema 升级（环境步骤，不入 commit）**：`chat_backend_test` 由 schema 快照方式维护（无 `__drizzle_migrations`），手工逐条执行 `0004_fat_harry_osborn.sql` 的 DDL（含回填 UPDATE）后，Repository/Service DB 测试通过。
- **Git commit**：`ed4fe6e`，message `feat(gate1): provider model discovery data+service layer`（含测试结果摘要）。
- 只 add 本 Gate 新增/修改文件（见下），未触碰用户未提交文件（`ops/*`、`src/server/app.ts`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/` 等）。

新增/修改文件清单：
| 文件 | 类型 |
|---|---|
| `src/db/schema/index.ts` | 改（providerModel 扩展字段） |
| `drizzle/0004_fat_harry_osborn.sql` | 新（migration，含手写回填） |
| `drizzle/meta/_journal.json`、`drizzle/meta/0004_snapshot.json` | 新（drizzle-kit） |
| `src/repository/provider-model.ts`、`src/repository/index.ts` | 新 / 改 |
| `src/provider-model/{types,parsers,http,discovery,index}.ts` | 新 |
| `src/config/{types,load,index}.ts`、`.env.example` | 改（TTL 配置） |
| `src/secret/index.ts` | 改（补导出 GLM_DEFAULT_BASE_URL） |
| `scripts/verify-migrations.ts`、`tests/schema.test.ts` | 改（清单同步） |
| `tests/provider-model-discovery.test.ts` | 新（36 用例） |
| `reports/v0.2开发/Gate1a-模型发现数据服务层.md` | 新（本报告） |

---

## 6. 已知限制

1. **空模型列表无「上次抓取」标记**：上游返回 `data:[]` 时 `provider_model` 无行，`getModels` 视为「无缓存」每次访问上游。属轻微低效，非正确性问题；后续可在独立 `provider_connection` 列 / settings 记录 `last_model_fetch_at` 优化（本 Gate 未引入新表）。
2. **deepseek 解析器已就绪但连接尚不可建**：`provider_connection.provider` 的 DB CHECK / TS union / AJV enum 仍只允许 `openrouter/glm`（`provider=deepseek` 属 Gate 2 migration + 四处枚举同步）。本 Gate 的 DeepSeek 解析器与 `DEEPSEEK_DEFAULT_BASE_URL` 已在发现层落地，Gate 2 开通连接即可用。
3. **GLM 列表端点 best-effort**：智谱官方未把 `/models` 列为凭据门禁（5.9 已定 indeterminate），若官方没有可验证列表端点，刷新会走 `provider`/`malformed` 失败 → 有缓存则 stale=true，无缓存则抛错；不伪造固定模型。
4. **响应体上限 / 超时走缺省值**：`DEFAULT_DISCOVERY_TIMEOUT_MS=15s`、`DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES=5MB` 目前仅代码常量，未入 env 配置（任务书只要求 TTL 配置化）；如需可后续参数化。
5. **日志脱敏依赖 pino redact + 字段白名单双保险**：发现服务本身只记录白名单字段；若未来把 `fetchModelsJson` 的 `url` 记入日志，需确保不拼入 Key（当前 URL 不含 Key）。
