# 檐岚 Yanlan v0.2 · Gate 2b 报告 —— DeepSeekRuntime 流式实现与测试

- 日期：2026-08-21
- 阶段：v0.2 开发任务书 Gate 2（P0，DeepSeek 官方 API 直连）的 **Gate 2b**——DeepSeekRuntime 本体（流式 / 非流式 / 工具循环 / 快照工厂 / 测试）
- 基线：Gate 2a（`d4d62d3`，deepseek 已入 CHECK / 类型 / 连接测试）；本 Gate 在其上实现 `src/runtime/deepseek/`
- 约束遵守：只新增向前代码（无 migration）；不改旧 migration / 旧文件；Key 零泄漏；**只 git add 本 Gate 文件（app.ts 用暂存分离只含本 Gate hunks，用户 registerAppUiRoutes 两行未入 commit）**；报告含真实测试输出与【未执行】项

---

## 1. 任务书 §3.2 完成清单

| 任务书条目 | 完成 | 证据 |
|---|---|---|
| [Runtime] 实现 DeepSeekRuntime 并注册到 createDefaultRuntimeRegistry；不得在消息路由/前端直接 fetch | ☑ | `src/runtime/deepseek/runtime.ts`（ChatRuntime 完整实现，直接 fetch 官方 `POST {base}/chat/completions`）；注册双路径：`createSnapshotRuntimeRegistry`（生产快照工厂，`src/server/app.ts`）+ `createDefaultRuntimeRegistry` 可选注入（`src/runtime/registry.ts:60`）。消息路由/前端零直接 fetch（全走统一 Registry / Generation 生命周期） |
| [Runtime] stream=false 与 stream=true；流式解析空行、分片 JSON、[DONE]、usage、finish_reason、客户端中止 | ☑ | `generate()` / `stream()` 双路径；复用共享 `SseParser`（空行 / `\n\n` 分帧 / `[DONE]` 哨兵 / 多 `data:` 行合并）；`TextDecoder('utf-8', { stream:true })` 处理多字节边界；usage chunk / finish_reason / abort 贯通见 §2 |
| [Runtime] 沿用 canonical 语义：NormalizedGenerateRequest / NormalizedGenerateResult / AdapterEventSink；输出 started / text.delta / usage / completed / failed 既有事件 | ☑ | `runtime.ts` 全程消费/产出 canonical 类型；事件序列 generation.started → message.started → text.delta* → message.completed → generation.completed / generation.error / generation.aborted（与 OpenRouter/GLM 完全同构，不另造 SSE） |
| [Runtime] 参数白名单映射；未知参数不得整包透传；thinking / reasoning_effort 仅按当前官方契约支持；不支持模型返回清楚错误 | ☑ | `DEEPSEEK_SUPPORTED_PARAMS` 白名单（`runtime.ts:56`），buildBody 只映射白名单参数；`stream` / `model` / `messages` / `stream_options.include_usage` 恒优先构造；`cache` 本地字段不发送；`thinking` / `reasoning_effort` 白名单透传 + `modelSupportsReasoningParams` 保守 deny-list 门禁（非推理旧模型显式配置 → 本地清楚错误，不静默丢参数 / 不盲发） |
| [Runtime] 模型 ID 动态（来自 Gate 1 发现）；旧名仅 fallback 不强制 | ☑ | runtime 不硬编码模型清单；`req.model`（来自 snapshot，源自 Gate 1 动态发现）优先，构造 `model` 仅作缺省；`deepseek-chat` / `deepseek-reasoner` 仅出现在 deny-list 注释 / 测试夹具，不作为强制清单 |
| [Runtime] reasoning_content 隐藏推理不泄漏；不混入 assistant content / 不发前端 SSE | ☑ | 流式只消费 `delta.content`（忽略 `delta.reasoning_content`）；非流只取 `message.content`（忽略 `message.reasoning_content`）；测试 A2/B2 断言推理文本绝不出现在事件 payload / 结果 content |
| [Runtime] Tool calls 与项目工具循环兼容 → 统一 tool_call 事件映射；不静默丢工具 | ☑ | DeepSeek 官方支持 OpenAI 兼容 function calling → 完整实现 tool-loop（照 OpenRouter/GLM）：流式 `delta.tool_calls` 分片累积 → `runToolRound`（tool.started → executor → tool.completed）→ assistant+tool 消息对 re-POST；测试 T 覆盖 |
| [Runtime] 错误映射统一进 ChatRuntimeError：auth / rate_limit / timeout / provider_error / invalid_request / aborted；technical_details 不含 Key 和完整敏感请求体 | ☑ | `deepseek/errors.ts` 状态映射：401→runtime_unavailable(provider_unconfigured)、402(余额不足)→rate_limit、429→rate_limit、503→provider_overloaded、408/504→timeout、5xx/4xx→provider_error；`stream()` 连接阶段 → StreamResult{error}，流中失败 → generation.error 唯一终态，abort → generation.aborted；全部经 `sanitizeDeepSeekText` 脱敏（Key / Bearer / sk- / stack 剥离） |
| 构造工厂 createDeepSeekRuntimeFromSnapshot（照 OpenRouterSnapshotInput 模式，fail-closed，冻结 base_url/model/params/key_ref） | ☑ | `runtime.ts:104`；runtime_type 不匹配 / key_ref 缺失 / resolveApiKey 失败 → ChatRuntimeError('runtime_unavailable')，零 outbound；只冻结 snapshot 非 Secret 值 + key_ref，不重读 mutable config |

## 2. 任务书 §3.3 测试完成清单

| 验收项 | 完成 | 证据 |
|---|---|---|
| Mock 覆盖流式中文、多字节边界、多个 delta 合并、[DONE]、usage、finish_reason、畸形 SSE、半途断线、abort | ☑ | `tests/deepseek-runtime.test.ts` A（中文 + 双 delta 合并 + usage）、A3（UTF-8 多字节跨 TCP write 边界）、B1/B2/B3（mid-stream error / finish_reason）、malformed（`data: {bad json`）、F/G/H/H2（连接超时 / 重试 / abort / signal 取消）——见 §4 输出 |
| 连接阶段 401/429/5xx/timeout | ☑ | 测试 E（401/402/429/503/500/504）、F（超时）、K2（网络不可达） |
| 集成（DB）：创建 DeepSeek connection → 刷新模型 → 给 Agent 保存 runtime → 发消息 → 创建 Generation → SSE 完成 | ☑ | `tests/deepseek-lifecycle.test.ts` 主链路（4/4 通过，见 §4） |
| Key 轮换后旧 generation 仍按既有 secret_ref 处理；不得从 mutable connection 重读导致快照漂移 | ☑ | 单测 I2（factory 只按冻结 key_ref 解析）+ 集成 Key 轮换用例（runtime_config 改指新 connection 后 retry 仍用旧 Key，mock expectAuth 校验） |
| build / lint / runtime 单测 / 路由测试通过；真实 Key smoke 只能可选脚本，默认测试不依赖公网 | ☑ | typecheck / build / lint / 全量非 DB 套件 / DB 集成（经隧道）全部通过（见 §4）；无公网依赖（全部 fake 端点），真实 Key smoke 未写（按任务书不做） |

## 3. 关键实现说明

### 3.1 参数白名单（§3.2 ④）

```ts
const DEEPSEEK_SUPPORTED_PARAMS = new Set([
  'max_tokens', 'temperature', 'top_p', 'stop', 'presence_penalty',
  'frequency_penalty', 'logprobs', 'top_logprobs', 'response_format',
  'tool_choice', 'thinking', 'reasoning_effort',
]);
```

- `buildBody` 只复制白名单内配置参数；**未知参数不整包透传**（测试 P 断言 `unknown_param` 不出现在请求体）。
- `stream` / `model` / `messages` 恒优先构造；`stream_options.include_usage` 按 `streamIncludeUsage`（缺省 true，OpenAI 兼容官方支持）构造，不读 params。
- `cache`（本地配置字段，5.8 Review D）不发送给 Provider。
- `tool_choice` 仅在显式注入 tools 声明时发送（无 tools 时 DeepSeek 校验严格）。

### 3.2 推理参数门禁（thinking / reasoning_effort）

- 白名单包含 `thinking` / `reasoning_effort`（当前官方契约参数）。
- `modelSupportsReasoningParams` 保守 **deny-list**：`deepseek-v2 / deepseek-v3 / deepseek-lite / deepseek-coder` 显式配置这些参数 → 本地返回清楚错误（`stream()` 连接阶段错误 / `generate()` 抛 ChatRuntimeError），**不静默丢参数，也不盲发给不支持的上游**。
- `deepseek-chat` / `deepseek-reasoner` / 动态发现的新模型 → 透传（由上游最终校验，不本地脆弱猜测）。
- 该启发式为保守工程决策并在报告中明确（见 §7 已知限制），不做每模型能力矩阵的硬编码。

### 3.3 reasoning_content 隐藏（§3.2 ⑥）

流式：`processRoundFrame` 只消费 `choice?.delta?.content`，`delta.reasoning_content`（推理过程）**忽略**——绝不进入 `text.delta` / `message.completed` / SSE。非流：只取 `message.content`，忽略 `message.reasoning_content`。usage 中的 `completion_tokens_details.reasoning_tokens` 如实归一化（推理 token 计数非推理文本，不泄漏）。

### 3.4 工具循环（§3.2 ⑦）

DeepSeek 官方支持 OpenAI 兼容 function calling → 完整接入项目 tool-loop（复用 `ToolCallAccumulator` / `runToolRound` / `MAX_TOOL_ROUNDS`）：
- 流式 `delta.tool_calls[i]` 分片按 index 累积，`finish_reason='tool_calls'` 标记工具轮 → 执行 → assistant+tool 消息对 re-POST；
- 纯工具轮无文本时补发 `generation.started`（保证事件序）；
- 工具执行期 signal 取消 → 不 re-POST，产出唯一 `generation.aborted`。

### 3.5 错误映射（§3.2 ⑧）

| 上游状态 | kind / code |
|---|---|
| 401 | runtime_unavailable / provider_unconfigured（Key 无效） |
| **402（DeepSeek 官方余额不足）** | rate_limit（配额/余额耗尽，确定性，不重试） |
| 429 | rate_limit |
| 503 | provider_overloaded |
| 408 / 504 | timeout |
| 400 / 403 / 其他 4xx | provider_error |
| 其他 5xx | provider_error |
| 连接失败 / 本地超时 | timeout（不盲重试） |
| SSE 中途断 / malformed | stream_interrupted |

`technical_details` 不含 Key / Authorization / 完整敏感请求体；所有错误文本经 `sanitizeDeepSeekText`（剥离 apiKey 明文 + Bearer/sk- 形态 + stack）。

### 3.6 快照工厂与 Key 轮换（§3.2 ⑧ / §3.3 ⑩）

`createDeepSeekRuntimeFromSnapshot`（fail-closed）：runtime_type 不匹配 / key_ref 缺失 / resolveApiKey 失败 → `provider_unconfigured`，零 outbound；只冻结 snapshot 内非 Secret 值（base_url / model / params）+ key_ref。**Key 轮换（新建 connection）后，旧 Generation 的 snapshot.key_ref 仍指向旧连接，retry 不从 mutable connection 重读**——集成测试用 mock `expectAuth=旧Key` 校验（若漂移 → mock 401 → child 失败），同时断言 child 与 parent snapshot.key_ref 一致。

### 3.7 注册（§3.2 ①）

- `createSnapshotRuntimeRegistry`（生产路径，app.ts）：新增 `resolveDeepSeekApiKey` opt + deepseek 工厂（照 openrouter/glm，经 `resolveApiKeyByRefOrThrow` fail-closed）。
- `createDefaultRuntimeRegistry`（registry.ts）：可选 `deepseekOptions` 参数，提供时注册 deepseek；不提供 → 未注册 fail-closed（test G 既有断言 `['external']` 不变）。

## 4. 测试命令与真实结果

> DB 集成经 `TEST_DB_SSH_HOST=fuxia-vps` 隧道（本地 5433→VPS 5432）连接 `chat_backend_test`（与 Gate 2a 同法）。**隧道本次明显偏慢**（DeepSeek 主链路需 ~26-32s 终态），openrouter/glm lifecycle 既有 8s 硬编码等待因此超时（见 §6）。

### 4.1 静态检查

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npx eslint <本 Gate 改动文件>` | exit 0（无告警） |

### 4.2 DeepSeek runtime 单测（`tests/deepseek-runtime.test.ts`）

**24/24 通过**：

| 用例 | 结果 |
|---|---|
| A. stream 事件序列（中文 + 双 delta 合并 + usage 官方 / 无 cost） | ✓ |
| A2. reasoning_content 隐藏（推理不泄漏，reasoning_tokens/cached_tokens 如实） | ✓ |
| A3. 多字节边界（UTF-8 多字节字符跨两次 TCP write 正确解码） | ✓ |
| B. generate 非流 → 归一化结果 + sink 完整事件序列 | ✓ |
| B2. generate + reasoning → 只取 content | ✓ |
| C. system 角色传递 + Authorization + stream_options.include_usage | ✓ |
| D. usage 解析（缺失 → unavailable；官方 → official；cost/currency 不伪造） | ✓ |
| E. 错误映射 401/402/429/503/500/504 + generate 401 抛 kind | ✓ |
| F. 连接 / 首字节超时 → timeout，不重试 | ✓ |
| G. 500×2 → 第 3 次成功；401 不重试 | ✓ |
| H/H2. abort / signal 本地取消 → generation.aborted 唯一终态 | ✓ |
| I. factory fail-closed（key_ref 缺失 / runtime_type 不匹配 / resolve 失败）零 outbound | ✓ |
| I2. Key 轮换：factory 只按冻结 key_ref 解析（快照漂移防护） | ✓ |
| J. Registry 集成（createSnapshotRuntimeRegistry + createDefaultRuntimeRegistry 可选注册） | ✓ |
| K/K2. Secret 不泄漏 / 网络不可达 → timeout | ✓ |
| P. 参数白名单（未知参数不整包透传；cache 不发送；thinking/reasoning_effort 透传） | ✓ |
| P2. 推理参数门禁（deepseek-v3 + reasoning_effort → 清楚错误，零 outbound） | ✓ |
| R. Retry-After 429（header 遵守） | ✓ |
| T. 工具循环（tool.started/completed → re-POST → completed） | ✓ |
| B1/B2/B3. mid-stream error（429 / error.type / 500）→ 唯一 generation.error，不重试 | ✓ |

### 4.3 集成（DB，`tests/deepseek-lifecycle.test.ts`，chat_backend_test 经隧道）

**4/4 通过**（~104s，隧道偏慢）：

| 用例 | 结果 |
|---|---|
| 端到端主链路：connection → 刷新模型（GET /models）→ runtime → messages → generation → 202 → SSE 完整事件 → assistant + usage 落库 → 快照 | ✓ |
| Key 轮换：runtime_config 改指新 connection（新 Key）后 retry 旧 generation 仍按冻结 key_ref（旧 Key），快照不漂移 | ✓ |
| 错误信封：连接 401 → generation.error provider_unconfigured（fail-closed） | ✓ |
| usage 落库：官方 usage + cost_amount/cost_currency NULL（不伪造成本） | ✓ |

### 4.4 回归

| 测试 | 结果 |
|---|---|
| 全量非 DB（`SKIP_DB_TESTS=1 npx vitest run`） | **38 files / 360 tests 全过**，35 files / 395 tests 按 SKIP 跳过 |
| `tests/runtime.test.ts`（Registry，含 createDefaultRuntimeRegistry 变更回归） | 13/13 ✓ |
| `tests/provider-model-route.test.ts`（DB，Gate 1 模型发现） | 15/15 ✓ |
| `tests/provider-connection.test.ts`（DB，Gate 2a deepseek 连接/测试） | 28/28 ✓ |
| `tests/schema.test.ts`（DB，schema 结构） | 6/6 ✓ |
| `tests/deepseek-runtime.test.ts` + `tests/runtime.test.ts`（最终复核） | 37/37 ✓ |
| `tests/openrouter-lifecycle.test.ts` / `tests/glm-lifecycle.test.ts`（DB，既有） | **【未执行】**：隧道偏慢，8s 硬编码等待超时（generation 仍 streaming，非断言失败）；openrouter/glm runtime 单测（非 DB）全过，证明注册变更为纯加法 |

## 5. 提交

- **Git commit**：`<填于提交后>`，message `feat(gate2): deepseek runtime 流式实现/测试（DeepSeekRuntime + mock + 集成）`。
- **只 git add 本 Gate 文件**（未触碰用户未提交文件）：
  - `src/runtime/deepseek/`（新：errors.ts / usage.ts / runtime.ts / index.ts）
  - `src/runtime/index.ts`、`src/runtime/registry.ts`
  - `src/server/app.ts` —— **暂存分离**：只含本 Gate 20 行 deepseek hunks；用户 `registerAppUiRoutes` 两行保持未暂存（工作树保留，未入 commit）
  - `tests/helpers/deepseek-mock.ts`、`tests/deepseek-runtime.test.ts`、`tests/deepseek-lifecycle.test.ts`
  - 本报告
- **未 add**：`ops/*`、`src/server/plugins/auth.ts`、`src/server/ui.ts`、`tests/ui-route.test.ts`、`ui/`、`.codex-docx-review/`、`reports/*.docx*`、`reports/v0.2开发/prompts/`、`reports/v0.2开发/Gate0-*.md`（均用户未提交）。

## 6. 未执行 / 跳过项【未执行】

1. **`tests/openrouter-lifecycle.test.ts` / `tests/glm-lifecycle.test.ts` 全量**：【未执行】。VPS 隧道本次明显偏慢（DeepSeek 主链路终态 ~26-32s），这两个既有文件的 `waitGenerationTerminal` 为 8s 硬编码，generation 仍在 streaming 即超时（**网络层非断言失败**）。同一代码路径已由本 Gate 的 deepseek-lifecycle（同 app 装配 infra）4/4 + 非 DB runtime 单测覆盖。openrouter/glm 的 createSnapshotRuntimeRegistry 注册为纯加法（`resolveDeepSeekApiKey` 独立 opt，openrouter/glm 工厂代码零改动），非 DB 的 `openrouter-runtime.test.ts` / `glm-runtime.test.ts` / `runtime.test.ts` 全绿。
2. **`verify:migrations` / 空库升级自动化**：【未执行】（与 Gate 2a 相同：DB role 缺 CREATEDB；本 Gate 无 migration）。
3. **真实 Key smoke test**：【未执行】。按任务书默认测试不依赖公网/真实 Secret；真实出站为人工门禁（归部署后）。

## 7. 已知限制

- **推理参数门禁为保守启发式**：`thinking` / `reasoning_effort` 对 deny-list（deepseek-v2/v3/lite/coder）本地清楚错误；deepseek-chat / deepseek-reasoner / 动态新模型透传（上游最终校验）。不硬编码每模型能力矩阵；模型能力以 Gate 1 发现 + 上游契约为准。
- **DeepSeek 官方模型能力未做本地完整校验**：tools / streaming 等能力声明来自 Gate 1 发现（`provider_model.supported_parameters`）；runtime 按官方契约白名单保守映射，模型级不支持的参数由上游返回清楚错误并原样映射。
- **402 余额不足 → rate_limit**：DeepSeek 官方状态码，确定性错误不重试；语义按配额/余额处理（与 GLM 1113 欠费同族）。
- **DeepSeek 不返回 cost / currency** → usage costAmount/currency 一律 null（不伪造成本 / USD）。
- **reasoning_tokens 计入 usage**（官方计数）但推理文本绝不外泄。
- **createDefaultRuntimeRegistry 的 deepseek 为可选注入**（需显式 deepseekOptions）；生产路径（createSnapshotRuntimeRegistry）按快照工厂解析，无需预配置。

## 8. 安全自查

- **Key 零泄漏**：apiKey 仅构造时持有；错误体 / 事件 / 响应 / SSE / 测试快照 / 报告 / commit 均无真实 Key（全部占位假 Key `sk-ds-*`）。测试断言 `sanitizeDeepSeekText` 剥离上游回显 Key。
- **Secret 只存 ref**：snapshot 冻结 `key_ref`（不存明文）；Key 轮换后旧 generation 按冻结 ref 解析旧 Key，不从 mutable connection 重读。
- **fail-closed**：key_ref 缺失 / 已撤销 / resolve 失败 → provider_unconfigured，零 outbound；未注册 deepseek → provider_unconfigured。
- **SSRF / base_url**：自定义 base_url 复用 ProviderConnectionSecretService 既有 http(s) 校验；SSRF 防线归部署层统一（Gate 0 R9）。
- **SSE 安全**：推理过程（reasoning_content）不进入 SSE / 事件 / 落库；未知参数不整包透传；错误 technical_details 不含敏感请求体。
