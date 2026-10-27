# 上线前依赖安全评估与修复

本轮基线：`codex/yanlan-quota-fcm-integration` / `effcf85`。仅修改根工程依赖、锁文件、安全回归、扫描脚本与文档；没有修改 PWA UI、Android Preview 3、生产数据库、服务、OAuth 或 Firebase 凭据。

**结论：本开发分支中原 7 项生产 high 包告警及 2 项 critical 包告警的根因已修复，最终完整CI 168文件／1665测试通过。当前扫描生产依赖 0 告警；全量仍有 6 项 moderate 开发工具告警，已逐项保留与评估，不等同于零风险。** 正式发布仍需单独批准；正式备份恢复尚未进行，当前生产旧构建不因本分支修复而自动获得补丁。

## 证据和可复查方式

- [原始摘要](../npm-audit-summary.json)保留为历史记录；本次按 npm 的实际 `nodes` 路径重建版本，不再仅按包名取根 node_modules 版本。
- **纠正上轮摘要一处错误**：`ajv=6.15.0` 是根目录 ESLint 的开发依赖；实际受影响生产链是三份嵌套的 **Ajv 8.20.0**。原 7 个生产告警包名仍有效，但该版本说明有误。本轮没有把开发 Ajv 6 当成生产实例升级。
- [逐路径清单与版本变更](dependency-inventory.json)、[实际依赖树](dependency-tree.txt)、[修复前全量扫描](audit-before-all.json)、[修复前生产扫描](audit-before-production.json)。
- [GitHub Reviewed advisory 元数据](advisories.json)：保存 GHSA/CVE、受影响区间、首个修复版本、更新时间和上游引用。以独立 GHSA 去重，不按 npm 包告警计数推断漏洞数量；同一 GHSA 的 3.x／4.x 区间也不算两个漏洞。
- [修复后生产扫描](audit-production.json)、[修复后完整扫描](audit-all.json)、[带锁文件哈希的扫描摘要](audit-summary.json)。扫描结果可能随数据库更新而变化，必须在实际发布前再扫描。

## 7 个生产告警包逐项归属

| 包／实际旧版本 | 依赖路径与用途 | 告警本质／运行可达性 | 处理 |
|---|---|---|---|
| fastify 5.12.0 | 根生产依赖，`src/server/app.ts:buildApp()` 创建 API 服务，Worker 管理接口另用 Node HTTP | 自身 7 个 GHSA，另继承 URI 链告警。真实请求进入 Fastify；具体暴露条件见下表 | 直接依赖下限提高至 `^5.12.7`，锁定 5.12.7，未升 6.x |
| @fastify/ajv-compiler 4.0.6 | Fastify→compiler→Ajv 8.20.0／fast-uri；请求 JSON Schema 校验 | 没有额外独立 GHSA，继承 fast-uri；校验调用可达，但不是应用 HTTP 客户端 | 保留编译器版本，修复其 URI 依赖 |
| @fastify/fast-json-stringify-compiler 5.1.0 | Fastify→compiler→fast-json-stringify；响应 schema 序列化 | 没有额外独立 GHSA，经序列化链传播 | 保留编译器版本，修复下游 URI |
| ajv **8.20.0（三份）** | compiler/node_modules/ajv、ajv-formats/node_modules/ajv、fast-json-stringify/node_modules/ajv | 没有本批独立 Ajv GHSA，均经其 fast-uri 3.x 传播；校验调用可达 | 保留 Ajv 8，三份 URI 均 3.1.5→3.1.9 |
| ajv-formats 3.0.1 | compiler→ajv-formats→Ajv→URI | 没有本批独立 GHSA，经 Ajv/URI 传播 | 不单独换主版本；覆盖实际嵌套 URI |
| fast-json-stringify 7.0.1 | Fastify 及其序列化 compiler→该库→Ajv／URI | 没有本批独立 GHSA，URI 引用解析链传播；schema 序列化可达 | 不更换序列化主版本，URI 4.x 与嵌套 3.x 均修复 |
| fast-uri 4.1.2、3.1.5（三份） | 上述校验和序列化链的 URI resolver | 自身 10 个 GHSA；本工程 `src` 无直接 fast-uri import，未发现用它执行外连或作为 SSRF 出口判定。不能把“URI 库可达”直接写成“已证实可 SSRF” | 精确 major-scoped overrides：`fast-uri@^3.0.0=3.1.9`、`fast-uri@^4.0.0=4.2.3` |

上轮 `fixAvailable:false` 只表示 npm 未给当前依赖树生成自动修复方案，不能推出上游没有补丁；本轮按官方 advisory 的首个修复版本和 registry 可用版本逐项核实。

因此本批不是“7 个独立漏洞”，而是 **7 个被标记的包名，归因于 Fastify 7 个、fast-uri 10 个独立 advisory**，再经依赖传播。部分独立 advisory 为 moderate／low，包的 high 是最高严重级别聚合，不代表每条 advisory 都是 high。保留所有原始范围，不隐去较低等级项。

## Fastify 自身 7 个 advisory

| GHSA（可点击查看上游原文） | 受影响／首个修复 | 项目条件与评估 |
|---|---|---|
| [w2qp-rph6-63g4](https://github.com/advisories/GHSA-w2qp-rph6-63g4) | <5.12.1 →5.12.1 | 根 primitive body 类型转换后校验值与 handler 值不一致。当前主要写接口使用 object schema，未发现靠根 primitive 判定敏感权限；框架路径真实存在。已补 coercion 探针，handler 实际获得 number |
| [3m5p-2c4r-xxw2](https://github.com/advisories/GHSA-3m5p-2c4r-xxw2) | >=5.8.3 <5.12.1 →5.12.1 | 需要数字 hop-count trustProxy 及可绕过可信前置的访问。`buildApp` 没有配置 trustProxy，默认关闭；未为此次修改代理。仍升级，不用“前面有代理”代替修复 |
| [4mh8-r7rc-xpvc](https://github.com/advisories/GHSA-4mh8-r7rc-xpvc) | <5.12.5 →5.12.5 | 需要 Fastify 本身启用 HTTP/2 且路由注册 reply.trailer。当前未启用二者；公网边缘 h2 不等于 Node 源站 h2。未发现该崩溃路径暴露 |
| [667r-xxjv-c9mm](https://github.com/advisories/GHSA-667r-xxjv-c9mm) | <5.12.2 →5.12.2 | 需要 `$async` request schema，其返回数据被误解为同步 compiler 包装。当前未发现 `$async` schema 或自定义 validatorCompiler；静态 object 校验并非该攻击前提 |
| [p68q-wchp-6fh7](https://github.com/advisories/GHSA-p68q-wchp-6fh7) | >=4.0.0 <5.12.2 →5.12.2 | 畸形 URL 命中兄弟插件私有 not-found，并跳过其 preHandler。当前根 auth 用 onRequest，根 not-found 只返回通用 404，不返回私有资料，未发现含私有正文的封装 fallback。新增 public/private sibling 探针确认畸形 GET/POST/TRACE 400 且私有 handler 不执行 |
| [hwr6-493r-vm6h](https://github.com/advisories/GHSA-hwr6-493r-vm6h) | <5.12.2 →5.12.2 | 需要用 boolean false schema 作拒绝策略。当前未发现此模式；新增真实框架探针确认 false body schema 返回 400 |
| [9q9j-q6p8-xq58](https://github.com/advisories/GHSA-9q9j-q6p8-xq58) | <5.12.2 →5.12.2 | 需要 header schema 混合大小写及 dependencies／嵌套约束。当前权限不靠该条件，未发现此类安全 schema；探针验证缺少依赖 header 400、提供完整 header 200 |

共同修复版本使用 5.12.7，而非分别打临时业务补丁。`@fastify/multipart` 继续原 9.x；全部 API、上传、SSE、聊天、Claude P 回归验证插件与类型兼容。没有放开认证、Origin／CSRF 或 schema。

## fast-uri 自身 10 个 advisory

实际旧版本只有 3.x／4.x，下表略去未安装的 2.x 范围；完整上游范围见 advisories.json。

| GHSA | 3.x／4.x 受影响范围 → 修复 | 暴露前提 |
|---|---|---|
| [5jgf-p345-68v8](https://github.com/advisories/GHSA-5jgf-p345-68v8) | >=3.1.3 <3.1.6；>=4.0.1 <4.1.3 →3.1.6／4.1.3 | scheme-relative IDN resolve 之后按不一致 host 决策 |
| [f65p-4m7j-42xc](https://github.com/advisories/GHSA-f65p-4m7j-42xc) | >=3.0.0 <3.1.6；>=4.0.0 <4.1.3 →3.1.6／4.1.3 | 畸形 IPv6 先 normalize 再外连或 host 策略 |
| [fph4-wmhf-6fwf](https://github.com/advisories/GHSA-fph4-wmhf-6fwf) | >=3.1.2 <3.1.6；>=4.0.0 <4.1.3 →3.1.6／4.1.3 | host 重复百分号解码造成检查／访问目标不同 |
| [jqff-g426-hqxp](https://github.com/advisories/GHSA-jqff-g426-hqxp) | >=3.0.0 <3.1.6；>=4.0.0 <4.1.3 →3.1.6／4.1.3 | 编码 scheme 在策略和真正使用阶段被不同解释 |
| [qw65-cvwx-89v3](https://github.com/advisories/GHSA-qw65-cvwx-89v3) | >=3.0.0 <3.1.7；>=4.0.0 <4.1.4 →3.1.7／4.1.4 | 调用 object-form serialize 并接受不可信 port |
| [hrr3-gc8f-f4qj](https://github.com/advisories/GHSA-hrr3-gc8f-f4qj) | >=3.0.0 <3.1.8；>=4.0.0 <4.1.5 →3.1.8／4.1.5 | scheme-relative host 的编码大小写导致策略不一致 |
| [w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg) | >=3.0.0 <3.1.9；>=4.0.0 <4.2.3 →3.1.9／4.2.3 | normalize 编码 scheme 后将返回值当可执行 URL 渲染 |
| [xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h) | >=3.0.0 <3.1.9；>=4.0.0 <4.2.3 →3.1.9／4.2.3 | 先 normalize 相对路径，再 resolve／用作权限键 |
| [wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr) | >=3.1.3 <3.1.9；>=4.0.1 <4.2.3 →3.1.9／4.2.3 | raw host 与内部 WHATWG URL host 解释不同 |
| [333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp) | >=3.0.0 <3.1.9；>=4.0.0 <4.2.3 →3.1.9／4.2.3 | 显式使用非默认 reference:suffix，输出再用于 URL |

项目证据：`node_modules/@fastify/ajv-compiler/lib/default-ajv-options.js` 与 `fast-json-stringify/lib/validator.js` 将该库用作 uriResolver。应用 schema 是代码定义，未发现加载任意用户 schema 的 Ajv 远程 loader；模型工具声明并非直接注册成 Fastify 路由 schema。`src/network/public-fetch.ts`、`src/mcp/oauth-discovery.ts`、`src/skills/github.ts` 使用原生 URL 和现有公有地址／GitHub allowlist，不调用 fast-uri。由此未发现上述“URI resolver→对外访问或渲染”的完整攻击链，但仍将实际安装的两个 major 全部修复，不以不可达推断豁免更新。

`tests/dependency-security.test.ts` 对实际 compiler 的 4.x 和嵌套 Ajv 的 3.x 分别验证非法 IPv6、相对路径、编码 scheme。测试不发网络请求，不访问生产。

## CI 两项 critical：工具链真实风险与修复

原路径 **vitest 3.2.7（dev）→tinypool 1.1.1（dev）**；生产 omit-dev 树无二者，src 无导入。这不证明旧发布目录的磁盘里没有安装开发包；若目录含全量 node_modules，仍须禁止其测试／开发服务入口对外。建议构建和运行依赖分离并验证 omit-dev 运行包，不能擅自清理当前正式发布目录。npm 的“2 critical”是两个包条目：tinypool 根因及其向 vitest 传播，不能解释成两个生产组件可远程执行。Tinypool 本身有两个独立 GHSA：

- [GHSA-5gmw-xhrv-c9v3](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3)：<=2.1.0，2.1.1 修复。已有原型污染可将 env／execArgv 继承值重新物化成 Worker 自有参数。
- [GHSA-85c8-ppgw-ccpr](https://github.com/advisories/GHSA-85c8-ppgw-ccpr)：<2.1.2，2.1.2 修复。已有原型污染与自定义 run options 可替换 worker filename。

这些前提在开发／CI 仍危险：测试执行权限可读写工作区，若在带密钥环境运行不可信代码会扩大影响，不能因 dev-only 忽略。当前完整业务 workflow 仅 contents:read、虚构 PostgreSQL，不使用 Android 签名 Environment；本轮没有运行 Android 签名构建或接触其 Secrets。

采用精确 override **tinypool=2.1.2**。Vitest 3.x 无可用的修复版 1.x Tinypool（可用 1.x 最高 1.1.1），故这是经过验证的跨 transitive major override，不声称符合 Vitest 的原声明范围 ^1.1.1。2.1.2 的 Node 要求覆盖项目 >=22；核对 default/named Tinypool、constructor、run、destroy 及 Vitest 使用的线程／进程接口。全业务测试和 CI 实测验证默认执行路径；不宣称验证了所有第三方 Vitest 扩展。锁定 2.1.2，暂不引入 2.2.0 或 Vitest 4 大版本。

安全探针在独立 Node 子进程中污染无害 env／execArgv／filename，验证只执行临时的预期 fixture，既不继承污染参数，也不改用另一临时模块。首次探针因 -e 模式 --input-type 被 Worker 继承而失败，改为独立 .mjs 入口后重新通过，未删减安全断言。

另外以原兼容范围内 `npm update` 更新开发链：brace-expansion 1.1.18→1.1.21、5.0.9→5.0.12，js-yaml 4.3.1→4.3.2、source-map-js 1.2.1→1.2.2、Vite 同 major 补丁版。精确版本见 dependency-inventory.json；不扩大根业务 API，不运行 audit fix --force。

## 剩余 6 moderate（不隐藏）

| 告警包／根因 | 实际暴露条件／本项目现状 | 临时缓解与后续方案 |
|---|---|---|
| esbuild 0.18.20、@esbuild-kit/core-utils 3.3.2、@esbuild-kit/esm-loader 2.6.5、drizzle-kit 0.31.10 共4个包条目 | [GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99)，esbuild <=0.24.2，0.25.0 修复；开启开发 server 时恶意网页可利用其 CORS 读响应。当前链由旧 esm-loader 带入，不是生产 Runtime；迁移使用已编译 Node 脚本，未运行 esbuild serve／Drizzle Studio | 不开放／启用这些开发服务器，不在含生产凭据环境浏览不可信页面。不能跨 esbuild 0.x 声称兼容，暂不强行覆盖；后续升级或替换 drizzle-kit 的 loader 链并单独验证迁移生成，现有生产迁移入口不依赖该开发服务器 |
| @vitest/mocker 3.2.7、vitest 3.2.7 共2个包条目 | [GHSA-82fw-gwwq-j7x9](https://github.com/advisories/GHSA-82fw-gwwq-j7x9)（>=2.1.0 <4.1.11）及 [GHSA-qxg6-89mg-rqv8](https://github.com/advisories/GHSA-qxg6-89mg-rqv8)（>=2.1.0-beta.7 <4.1.12）。需要相关 mock/WebSocket dev-server 接口可达；本项目 Vitest 为 node 环境 run，无公开 standalone mocker/interceptor 插件、无 Vitest browser server；Playwright 是独立 fixture 浏览器测试 | 不暴露 Vite/Vitest UI／HMR／mocker 开发端点，不把测试服务放公网、不在不可信 PR 使用签名／生产密钥。后续独立验证 Vitest >=4.1.12 与 mocker 同步升级；不单独强换不兼容 mocker 来制造“扫描清零” |

6 是包条目数，上述为 3 个根 advisory（esbuild1＋mocker2）经开发依赖传播。没有声称可从生产聊天接口直接触发，也没有证明任意将来工具配置安全；若新增上述 dev server／插件用法，应重新阻止发布并评估。

## 可独立执行的验证

```sh
npm ci --ignore-scripts
npm run audit:release -- reports/quota-fcm-integration-20261026/security
npm run typecheck && npm run lint && npm run build && npm run build:scripts
npx vitest run tests/dependency-security.test.ts
```

完整集成必须配置全新 `_test` 隔离数据库，运行现有 context-rotation workflow 的全测试、聊天／Claude P／FCM／唤醒／记忆／Skill 回归，及：

```sh
node reports/android/preview3-20261026/application-role-check.mjs
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/verify-migrations.js
node reports/quota-fcm-integration-20261026/restore-rehearsal.mjs
```

恢复演练仅使用虚构资料：0030→0031／0032、重复迁移、真实 pg_dump/pg_restore、关闭功能的兼容降级、再次升级。不能替代正式数据一致性备份和恢复验证。

新增 `npm run audit:release` 两份完整扫描均保留，网络错误／无有效扫描结果直接失败；门禁是“生产 total=0，全部 high=0 且 critical=0”，moderate 开发项仍打印、保存并纳入此报告，不设置 ignore 列表。不代表未被扫描发现的漏洞不存在。

最终 CI、提交号及本地结果见 [验证记录](verification.md)。

## 更新后的正式上线准备清单

本轮可解除“原7 high／2 critical未处理”的依赖门槛；保留上述 moderate 开发风险及发布时重新扫描要求。其余原审批与数据保护条件均不变：

1. 核对最终批准 SHA、源站实际版本与所有待迁移哈希；不要从 dev 发布。Preview 3 不重建、不换签名，UI 不变。
2. 核实独立额度授权确属正式聊天账号，必要时经用户批准只续独立 profile；配置账号 pin，不覆盖聊天凭据／Session。该身份与续期问题没有被依赖升级解决。
3. 用户安全准备 Firebase 专用发送身份；账号最小权限、项目匹配、服务端私钥不入 Git/APK/Android Secrets；未获批准不配置、不启用真实 FCM。
4. 取得正式迁移／前后端部署／自有 Worker 重启／OAuth 与 Firebase 配置的独立批准；安全空闲时暂停新任务领取，等现有生成自然结束。
5. 完整备份正式数据库、附件、记忆、Skill、配置及必要 Session 状态，并在受保护隔离环境实际恢复验证；本轮没有执行正式备份，恢复失败不能发布。
6. 执行0031／0032并核验真实应用角色读写权限；保持推送先关闭，再发布，核对实际运行 SHA。依赖须在新的版本目录按新 lock 安装，不能仅切源码却复用旧 node_modules；上线后从实际运行目录核验 Fastify、两条 URI resolver 与锁文件哈希，构建和运行依赖分离的 smoke 已可复跑。额度和推送独立启停，不动 Gateway／其他 Worker／Xray／GOST／Cloudflare。
7. 手机先测试无模型调用的通知，再验收真实额度、后台通知、应用内已读、点击跳转和原有唤醒。FCM接受、设备接收、系统展示和打开分别验收；本轮不声称真实推送通过。
8. 回退保留所有新数据与新增 schema；先关闭推送／额度再在空闲边界切回保留构建，不恢复旧数据库覆盖新聊天。此次依赖修复不新增迁移；回退旧依赖会重新引入已知告警，不能作为长期安全版本。正式发布前还应准备并隔离验证“旧兼容业务代码＋本次修复依赖”的回退产物；未完成验证前，不把原旧构建称为安全回退产物。
