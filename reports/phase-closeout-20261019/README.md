# 檐岚阶段开发与收尾报告 · 2026-10-19

本轮功能已开发、测试并推送，**尚未部署生产**。当前正式网页不会因为代码提交自动出现诊断入口。没有停用服务、改正式域名/路由、迁移数据库、创建/替换固定签名、删除分支或变更Tag/Release。可以在这一状态安全暂停，原生产服务继续运行。

## 已完成

1. 核对默认分支、全部既有远端分支、提交、工作区、部署及测试设施，从完整 `68ad30d` 建立 `codex/yanlan-diagnostics-center`，没有回退到旧 `dev`。原有两份未跟踪报告保留。
2. 新增同级小屋“诊断”入口、自绘图标、纸张风页面：真实连接观测、最近异常、分组时间线、分类、七天有界持久化、主动导出及本机清理。增加 PWA 仅公开诊断资源的离线页；Android 复用加密vault和系统文档导出，不新建聊天链路。
3. CC和US2只读清点完成，确认名字含preview/review的前后端实际上正在承担生产；历史测试、在线回滚与共享服务分开列明，没有按名字停用。没有确认可立即停用且无依赖的服务，所以本轮停用清单为空。
4. GitHub版本索引、CI、Android实际架构、APK来源/签名、下一轮验收与安全发布方案已整理；没有为了“整洁”重写或删除历史。

详见 [诊断中心实现与验收](diagnostics.md)、[分支和版本清单](versions.md)、[Android核查与持续发布方案](android.md)。服务器详细端口/路径、配置依赖、流量样本和回滚命令在 Git 外私有运维附件，未提交本仓库。

## 已验证

| 检查 | 结果 | 能证明的范围 |
|---|---|---|
| typecheck / ESLint / TypeScript build | 通过 | 源码静态检查与构建，不等于生产业务验收 |
| 本地诊断Node测试 | 10项通过 | 白名单隐私、HTTP/超时、关联/去重、存储失败、导出/清理、容量/期限、真实SSE观测函数 |
| 诊断专项Playwright | 通过 | 实际界面和请求封装，故障Mock、筛选/时间线、320～1280布局、导出脱敏、断网重开、本地记录恢复 |
| 原网页完整Mock回归 | 125项通过 | 聊天、停止、编辑重生、思考/SSE恢复、附件、伙伴隔离、Provider/MCP、认证/PWA等旧功能 |
| 原导航与网络/缓存/公开探测测试 | 通过 | 独立慢读、返回、错误重试、原生API不被SW缓存、诊断CORS隔离 |
| 后端无数据库单元 | 50项通过 | 附件/MIME、外部SSE解析、上下文组装、网络Header |
| Android资源/策略及报告解析 | Node8+Python2通过 | 资源引用、局部数据/游标与安全策略契约；不等于完整多设备同步 |
| Kotlin/JVM/Android Lint/Debug APK | 构建成功；10项实际JVM+1模板测试通过；Lint 0Error/19Warning | 编译、独立密码封装/网络策略/取消测试；不是手机实测 |
| 原生离线浏览器Mock | 通过 | 本地启动和虚构缓存聊天/伙伴/草稿，不发送真实模型请求 |
| GitHub CI | **成功**，源码 `a08441910e619690206086502cc66992b6232145` | 独立Runner重跑类型/Lint/build、诊断、原导航/完整聊天与50项后端单元 |

[本轮CI运行](https://github.com/maocomet/yanlan/actions/runs/39247746912)。后续提交若仅为本报告等文档，采用skip-ci，不冒充新源码已重新发布。测试全部使用本机/Runner隔离服务、虚构资料或Mock；没有破坏生产网络、使用生产数据库测试、读取用户真实记忆或调用付费模型。

可重复的主要命令：

```sh
npm run typecheck
npm run lint
npm run build
node --test ui/diary/diagnostics.test.mjs ui/diary/diagnostics-hooks.test.mjs
node ui/diary/diagnostics-browser.test.mjs
node ui/diary/resource-navigation.test.mjs
node ui/diary/browser.test.mjs
node --test ui/diary/cache.test.mjs ui/diary/network-errors.test.mjs ui/diary/connection-check.test.mjs ui/diary/paired-connection.test.mjs
npx vitest run tests/attachment-probe.test.ts tests/attachment-mime.test.ts tests/external-sse-parser.test.ts tests/context-assembler.unit.test.ts tests/v03-network-headers.test.ts --maxWorkers=2
npm run sync --prefix apps/android-client
npm test --prefix apps/android-client
```

Playwright需要已安装Chromium及相应运行依赖；本机使用隔离临时工具目录，不修改系统服务。Android Gradle/JDK步骤见Android报告。没有运行依赖真实数据库的旧测试，也没有为测试清理数据库。

## 版本与提交

| 角色 | 版本 |
|---|---|
| 正式前端，仍运行 | `5450444db93a6136e9308acd5dae31f1a9f524b7` |
| 正式后端与Yanlan Worker，仍运行 | `565873e42ca6a716fe168bf2aeec5f2257c85d25` |
| 原Android完整开发基线 | `68ad30d2e9f34b02f3a42f3d635a3161cf19fb28` |
| 原GitHub草稿Debug APK | `37265eadd966089d73812e64aedf93100afff17d` |
| 本轮代码/CI/本地诊断APK快照 | `a08441910e619690206086502cc66992b6232145`；之后仅收尾文档 |
| 默认dev/后端v0.1目标 | `dce2192247928336ec0629bafe8c4f7315f58b60`，未覆盖 |
| US2历史安装 | 自报0.1.0，无精确部署SHA证据，不猜测 |

功能提交：`34a8f65` 基线与边界；`4ce84f9` 本地诊断与离线纸页；`b486f77` Android安全存储/导出桥接；`117ceae` 专项/回归测试和请求关联；`c1d78e2` 真实原生入口与结构化导出；`67b8375` 隔离CI；`3c72157` MCP实际归属与流事件隐私验证；`a084419` 功能/版本说明。最终收尾文档提交可从分支HEAD追踪。

调查开始时20条远端分支，加入本轮独立分支后为21条。旧分支提交均已由完整基线继承，但不等于完成PR合并或无保留价值；本轮没有进行PR合并、默认分支切换、远端删除、强推或Tag调整。原GitHub Debug草稿APK未替换，新本地Debug不作为正式发布产物。

主要代码文件：

- `ui/diary/diagnostics.js`、`diagnostics.css`、`diagnostics-offline.html/js`：收集器/设置/时间线/离线页。
- `ui/diary/live.js`：只增加请求、发送、Generation、SSE恢复和文件错误观测点。
- `ui/diary/serve.mjs`、`pwa/sw.js`：公开资源路由与严格限定的诊断fallback缓存。
- `prototypes/diary-v1/app.js`：当前实际共享渲染器的小屋入口和诊断路由，不把独立静态原型当成生产应用。
- `apps/android-client/src/native.js`、`scripts/bundle-assets.mjs`、`YanlanNativePlugin.kt`：本地资源、加密记录、实际服务入口元数据、用户主动SAF导出。
- 诊断测试、原网页回归测试及 `.github/workflows/diagnostics.yml`：真实观测/隐私与兼容性验收。

## 待完成与验收限制

诊断中心尚待批准发布及手机验收；真实模型、MCP和记忆功能不能凭UI Mock宣称全部验收。浏览器交给新窗口/系统的下载只能观察交接，最终失败阶段未知。首次未安装公开离线资源就断网时不能凭空提供页面。原生解锁、SAF导出与持久化需真机验证。

Android仍未完成固定签名、覆盖升级、完整增量冲突处理、可靠后台文件任务、FCM及主动消息；UsageStats仅接口，屏幕共享尚未开发。原始CI Debug和本机Debug证书不同，不能承诺覆盖更新；真实手机已安装包的证书/私有数据状态未经ADB核对，不能以本地APK分析代替手机检查。

基线还包含历史已开发但未上线的其他后端改动，例如JPEG尺寸探测修复；本轮不把它们混入前端发布，不声称生产附件问题已因此修复。

## 待审批：统一清单

1. **建议下一步：只部署诊断中心前端。** 在CC建立新冻结前端release、保留旧路径和配置；只更新/重启现有前端单元。后端、数据库、Worker、Cloudflare、Claude相关服务不变。验证首页/认证/API代理/SSE/附件/PWA及手机诊断导出；失败回到原前端冻结路径。需要用户明确批准后才施工。
2. **服务停用：本轮无可立即停用项。** 旧验收前端/临时入口和US2在线回滚需要先确认实际不再使用，完整待确认分组与恢复命令见私有服务清单。不能把本报告当作stop/disable授权；数据库、备份、历史release和共享基础设施不进入删除计划。
3. **GitHub维护主线/历史：可另行批准统一长期主线。** 当前默认分支落后，验收后再决定默认分支；本轮不自行更改。远端删除、Tag/Release调整清单为空，没有清理必要性证据。
4. **Android固定签名：单独明确授权创建/配置。** 由用户可信设备保管私钥与离线备份，批准后配置受保护Secrets，先做两个连续preview版本的覆盖升级验证；不在普通VPS生成正式私钥，不以卸载重装代替升级。

## 暂时搁置的历史事项

- 联通访问Cloudflare不稳定：历史多轮手机慢、源站较快；更换hostname不提供独立线路。根因尚未完全确定，本轮不改全域DNS/IPv6/路由/防火墙，不把服务数量当成已证实原因。
- 日本HTTPS中继：尚未验证，不访问或修改VMISS，不擅自扩展中继开发。
- Fastify重复响应：只读日志仍能观察到；异常对象500与实际HTTP状态分开统计。未在本轮修复。
- MCP tools refresh独立500：保留为用户报告的独立问题，本轮不主动调用真实MCP重现；不与重复响应混为一谈。Mock500验证只证明诊断能记录，并非修好了真实工具。
- Claude P出口隔离：相关服务保持原状；服务active不代表已经完成防绕过安全验证，本轮未做出口/防火墙改造或真实模型外呼。
- IPFoxy凭据轮换：保留待办，不读取/输出凭据正文、不擅自轮换，未来需独立授权和回滚安排。

本轮没有改变消息数据结构、数据库schema、真实记忆、模型请求协议或实际工具权限。源码与报告可继续追踪，生产和旧回滚点均保留；待审批事项未执行，项目可以稳定暂停，下一步优先前端发布验收，再推进Android固定测试身份及真机基础验收。
