# Claude P 公开思考摘要修复

## 问题与证据

正式版本 `c56872f` 中最近 Claude P 正文正常，而公开 reasoning.delta 与消息持久化思考长度为零；诊断更新未修改思考映射或前端面板。官方说明新模型默认可不返回可读思考，公开摘要需要显式请求。原始模型内部思维链不属于本功能。

曾尝试 `showThinkingSummaries:true`，但将实际 CLI 2.1.280 对接全新临时目录、本地虚构 API 后，确认该交互界面设置在 print 模式未传递到请求；该尝试提交保留用于追溯，已在后续提交撤销，不发布无效设置。

采用官方文档的 `CLAUDE_CODE_EXTRA_BODY`，只在檐岚子进程中对已验证的精确模型请求公开摘要。该变量浅覆盖整个 thinking 对象，因此不能只放 display：

- `claude-opus-5-5`：保留本 CLI 实测的 adaptive，只补 summarized。
- `claude-sonnet-4-5-20250929`：保留本 CLI 实测的 enabled 和31999思考预算，只补 summarized；未改变实际32000输出上限。
- 未验证的模型、旧型号和别名不猜测、不套用这些对象，不做静默模型映射。

此兼容配置绑定已验证的 CLI 2.1.280。未来升级 CLI，必须重新运行下面的实际请求对照，不能假定旧默认预算持续不变。未使用隐藏 CLI 标志、任意请求代理、私有 transcript 读取或原始思维链恢复。

## 文件与隔离

- `src/cc-worker/session.ts`：模型范围明确的公开摘要配置。
- `src/cc-worker/cli-adapter.ts`：仅供本次 Claude 子进程的受控环境覆盖。
- Worker runtime / protocol / server / CLI adapter 测试：new/resume/fork、权限不扩大、公开摘要先于正文、签名不展示。
- `tests/manual/cc-public-thinking-probe.mjs`：真实本地 CLI 对虚构接口的请求对照；不读取账号配置、不访问真实模型。

保留 setting-sources 为空、CLI 内置工具关闭、仅允许 Yanlan MCP Bridge、原有 Session 与权限、停止/恢复逻辑。没有改动聊天 UI、模型强度、代理、网络或数据库 Schema。

## 验证方式

```sh
npm run typecheck
npm run lint
npm run build
npx vitest run tests/cc-cli-adapter.test.ts tests/cc-worker-server.test.ts tests/cc-worker-runtime.test.ts tests/cc-worker-protocol.test.ts
CC_THINKING_TEST_BINARY=/absolute/path/to/pinned/claude node tests/manual/cc-public-thinking-probe.mjs
```

专项70项通过。本地实际 CLI 请求对照对两种精确模型均通过：display 设置生效，模式、思考预算和输出上限与修改前一致。该测试使用虚构 API Key，不能将其称为真实订阅授权或上游摘要返回已验收。

## 官方依据

- [思考显示与公开摘要](https://platform.claude.com/docs/en/build-with-claude/thinking)
- [交互界面摘要设置](https://code.claude.com/docs/en/settings-reference#showthinkingsummaries)
- [官方请求扩展环境变量](https://code.claude.com/docs/en/env-vars)

## 发布与回退

已正式发布：前端、后端与檐岚专用 Worker 的实际运行 SHA 均为 `4b25cf2e92653952b3a64933dc703bcc0e3673bd`，入口 https://miao.maomao.im 。后续报告提交仅为文档，不表示又部署新代码。

[CI 40147239050](https://github.com/maocomet/yanlan/actions/runs/40147239050) 全部通过：45个后端测试文件、554项测试；15项前端 Node 测试；8项 Android 资源/桥接测试；轮换与审核、Skill、聊天、诊断、开屏的真实 Chromium 回归。没有构建 APK。另有本地专项70项、TypeScript、Lint和构建通过。

发布前确认正式任务空闲并使用有界创建门禁。完整数据库一致性备份已在隔离数据库实际恢复，表/序列指纹一致、约束有效；574个持久文件逐个核验一致。保留旧构建和配置，备份位于受限本机目录，未声称异地备份。

本轮无新迁移，保留0029/30条迁移及所有最新数据。恢复库重复迁移、兼容只读写入拒绝/私有接口鉴权/再次升级演练通过，正式有效应用角色权限经零行操作校验。没有将备份恢复覆盖正式数据库。

实际前后端及专用 Worker active；后端真实 health build 与上述SHA相同，Worker health/ready均200且版本一致；原有CLI 2.1.280及授权保留。公网首页200且携带准确SHA、入口health200，私有诊断接口匿名401。独立Claude Gateway/Worker、GOST、Xray、Tunnel状态与PID不变，共享current链接未变，未改DNS或网络。

安全回退采用本次构建的兼容只读降级，在安全空闲边界暂停写入并继续使用当前最新数据库；不得还原旧数据库覆盖新增聊天、删除新表或清除Session。该降级及再次升级路径已在恢复库演练。

## 手机验收

1. 重新打开檐岚，在原有 Opus 5.5 或 Sonnet 4.5 聊天窗口继续提问，无需重建聊天或重新认证。
2. 当模型确实返回公开摘要时，“它在想…”应可展开并实时增长；正文与摘要分别显示，完成后重新进入仍可查看。
3. 模型未返回可读摘要时不伪造内容；普通聊天停止、网络恢复、MCP与回忆面板应保持原有行为。
4. 本轮没有自动调用真实模型。真实订阅是否返回摘要、手机交互手感仍待用户实际验收。

出口检查仅在私有操作中沿 Worker 当前代理链查询公网地址，未改变任何网络配置；不把出口地址、上游凭据或敏感拓扑写入本报告。
