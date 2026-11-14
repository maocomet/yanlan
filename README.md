# 檐岚 Yanlan

个人 AI 小屋与陪伴式聊天应用。手机优先，纸张、细线与轻量手绘交互；网页版、PWA 和 Android 共用主要界面与聊天逻辑。

本仓库同时保存前端、服务端、自有 Claude P Worker、MCP Bridge 和 Android 客户端。**默认分支名为 `dev`，版本是否已上线必须查发布记录，不能只看分支名。** 本次基线整合尚待 PR 审核，不代表生产已更新。

## 当前状态

截至 2026-11-02 的只读核对；本轮只整合代码、测试和文档，不发布生产服务。

| 项目 | 当前状态 | 发布与验收边界 |
| --- | --- | --- |
| 默认开发线 | `dev@b8da086` 仍落后；本次整合分支 `codex/yanlan-dev-integration-20261102` 已追加完整最新 TTS 功能线 `1738f96` 及独立依赖修复，merge 保留 dev 的两条独立任务书提交 | 整合 PR 待审核，未自动合入 dev；不使用 reset 或强推覆盖 |
| 正式前端 / 后端 | 实际运行 `61b5bcf`，包含书房、TTS v1、Eleven v4/Turbo 和最新附件/设置 UI | 本轮不再次部署；该版本发布证据见 Eleven v4 报告，健康检查不等于真实模型全功能验收 |
| 自有 ClaudeP Worker | 实际运行 `7a9088b` | 与前后端独立版本，未重启或改变 Claude CLI / 代理 |
| Web / PWA TTS | ElevenLabs、Fish，伙伴音色、连接模型选择、混合语音胶囊、私有媒体与幂等队列已实现并发布 | 真实供应商音质、账号模型权限及手机播放需实测；历史测试使用模拟供应商 |
| Android Preview 3 | `im.maomao.yanlan.preview`、versionCode 3、固定签名，来源 `52fc6f7` | 用户此前确认覆盖安装和资料保留；不包含后来网页全部新资源，本轮不重签 Preview |
| ClaudeP 额度 / FCM | 独立同账号额度授权、设备注册、通知 outbox、已读/回执及重试 | 已有上线与手机测试记录；认证、网络、省电与权限仍可能影响可用性，不保证实时投递 |

**整合验收**：整合 PR #8 已纳入已发布的 Eleven v4/Turbo 与依赖安全修复；本地扫描生产告警为0，开发侧17项moderate仍公开记录。历史1801项测试不作为本次最终快照的绿灯；须以新提交的安全门禁、业务和 Android Debug CI 结果为准，验证结束前保持 Draft。默认 dev 尚未合并，旧分支仍全部保留。

本轮验证、分支完整 SHA、候选归档和 PR 边界见 [11 月 2 日原整合报告](reports/integration-20261102/README.md) 和 [最新依赖/整合验证](reports/dependency-integration-20261102/README.md)。[10 月 29 日](reports/integration-20261029/README.md)及更早报告是当时证据，不作为本次新快照的绿灯。

## 架构与目录

```text
Web / PWA ── 同源前端代理 ── Yanlan API ── PostgreSQL / 私有附件与 Skill 存储
Android 本地静态资源 ── Kotlin 网络桥 ──┘        │
                                              ├─ 普通 API Provider
                                              ├─ 自有 Claude P Worker ── Claude Code
                                              │                  └─ Yanlan MCP Bridge / Tool Runtime
                                              └─ 后台唤醒、上下文轮换、通知 outbox
```

| 目录 | 职责 |
| --- | --- |
| `src/` | Node.js ≥22、TypeScript、Fastify 5、Drizzle/PostgreSQL 后端 |
| `ui/diary/` | 真实连接版纸页前端、PWA、诊断、记忆与设置页面 |
| `prototypes/diary-v1/` | 仍被真实前端复用的样式、图标、渲染与动画资源；不能整目录误删 |
| `apps/android-client/` | Capacitor 8、Kotlin、SQLite、Android Keystore；打包本地 UI，非加载远程首页的套壳 |
| `src/cc-worker/`、`src/mcp-bridge/` | 自有 Claude P 执行与工具桥；与独立 Claude Gateway 等其他服务区分 |
| `drizzle/` | 版本化增量迁移；当前 SQL 序列 `0000`—`0036`（37 条，含 TTS 四张表） |
| `tests/`、`scripts/` | 单元、隔离数据库、模拟 Provider、浏览器、迁移及维护验证 |
| `reports/`、`docs/`、`ops/` | 阶段证据、接口与架构说明、部署模板；旧模板不等于当前生产配置 |

## 功能边界

- **聊天**：普通 OpenAI 兼容 API、OpenRouter、GLM、DeepSeek 和 Claude P；真实 SSE、公开 reasoning、停止、幂等、断线恢复、最后一轮编辑与回复版本。历史工具调用和结果、附件快照按因果顺序重建，按模型窗口预算裁剪有效输入，数据库原始历史不随之删除。
- **伙伴**：头像、名称、提示词、模型、记忆、工具、MCP 与 Skill 授权隔离；会话归档、恢复和删除，伙伴删除有后端关联处理。
- **记忆**：17 个记忆与社交工具、版本/CAS、追加 epoch、正文修订与固定资料保护、普通聊天用户观点授权写入；后台轮换仍经湖泊审核。ALWAYS 与 RECALL 依照有效周期和实际版本处理；聊天“回忆”按需读取冻结元数据，只显示本轮新增名称，不把私人正文放进公开快照。
- **Skill**：公开 GitHub / `SKILL.md` / ZIP 导入、伙伴授权、只读文本资源工具、内容哈希与历史保存；默认 6000、最大 12000 Unicode 字符分页。**不执行随附脚本**，不使用 Claude Code 原生 Skill 绕过工具桥。
- **工具与 MCP**：自定义请求头、OAuth、全局连接与伙伴工具权限分离；普通聊天与后台任务沿用真实授权、取消及工具历史。
- **工具箱**：伙伴独立选择常驻或按需发现；独立普通 API 搜索模型返回至多 5 个候选，主模型选中后读取真实参数 Schema，再由现有 Runtime 校验并执行。API / Claude P 共用工具语义，原生 Session 已接收内容不能选择性删除。见 [工具箱 v1 发布与验收](reports/toolbox-v1-20261029/delivery.md)。
- **上下文自动轮换**：默认每新增 100 条有效消息触发，固定保留最近 30 条消息作为新 Epoch 基础；界面可配置新增条数，实际窗口不足时提前保护。这里是消息条数，不是100轮问答，也不是累计账单Token；同一聊天框保留原历史，通过 Context Epoch 改变有效输入。后台原生记忆写操作转成湖泊待审核提案，审核后才进入正式记忆。旧午夜/手动任务记录保留可读，当前不是午夜调度系统。
- **定时唤醒**：服务端固定时间及随机空闲模式，绑定稳定 conversation_id，支持沉默、免打扰、并发保护与记录；默认空闲随机范围实际为 40—60 分钟。推送不触发模型、不重复生成。
- **诊断与通知**：诊断只记录错误、脱敏导出；浏览器无法确定的 DNS/TLS 阶段标记未知。FCM 在真实回复持久化后经 outbox 提交，区分服务端接受、设备接收、展示和打开；PWA 本轮没有浏览器后台 Web Push。
- **书房 / 共读**：EPUB、TXT、分页阅读、书架、稳定阅读位置、划线与批注；伙伴绑定原聊天，支持自主读书和共读邀请。当前共读复用绑定主会话，不沿用最初任务书“每次都 Fork”的旧设想；共读事件、授权记忆/工具及结束记录按当前历史规则保存。公开笔记共享，私密笔记受作者权限保护。
- **TTS 自主语音**：AI 可用可选 `[voice]文字[/voice]` 产生有序文字/语音混排，不增加 speak 工具或复制头像；仅点击播放。Eleven v4 使用 Dialogue HTTP，v4 Turbo 使用真实 Dialogue WebSocket，上游按音频块接收，前端仍是每段合成完成后点击播放。伙伴基础信息保存音色，连接页选 ElevenLabs / Fish 模型；关闭段持久化后后台合成、重复播放复用、失败回文字。音频需鉴权和 Range，成本与容量有界。STT 仅预留配置，尚未接入识别；Android 二进制语音适配与下一固定签名包另行验收。
- **Android**：本地资源冷启动、加密缓存与草稿、原生网络/SSE/文件、系统解锁、通知权限及跳转。缓存不是第二个权威记忆库，网络不确定时不会擅自重复付费发送。

## 本地开发

需要 Node.js ≥22、npm、PostgreSQL 16。先阅读 `.env.example`，复制为本机 `.env` 并填入**仅用于开发**的数据库、认证与加密配置；不要提交 `.env`、私钥、Cookie 或 API Key。

```bash
npm ci
npm run typecheck
npm run lint
npm run build
npm run build:scripts
# DATABASE_URL 必须是自己的开发数据库；不是生产数据库
npm run db:migrate
npm start
```

前端单独启动，代理到本地后端；例如后端开发端口为 4000 时：

```bash
node --input-type=module -e "import {makeConnectedServer} from './ui/diary/serve.mjs'; makeConnectedServer({backendPort:4000}).listen(5173,'127.0.0.1')"
```

访问本机 `http://127.0.0.1:5173`。账号初始化、设备会话和 CSRF 仍受原认证流程保护，运行前端并不意味着允许匿名读取数据。`/healthz`、`/readyz` 只反映各自检查范围，不证明真实模型可用。

Provider 密钥经受保护的配置接口管理；自定义 API URL、附件类型及模型能力仍需校验。不要为了本地联调关闭 TLS、认证或全局放开 CORS。生产环境采用独立的前端、后端及 Worker 发布目录，不能把这里的开发命令当成上线脚本。

## 测试与 CI

`npm test` 包含真实 PostgreSQL 集成测试，必须准备**隔离测试库**，例如 `yanlan_integration_test`，显式设置 `TEST_DATABASE_NAME` 与 `TEST_DATABASE_URL`。测试角色需要在独立集群中创建临时验证数据库的权限。禁止指向正式库；缺少环境或 skipped 不能报告为全部通过。

```bash
npm run typecheck
npm run lint
npm run build
npm run build:scripts
npm run audit:release
npm test
DATABASE_URL="$TEST_DATABASE_URL" npm run verify:migrations
node reports/quota-fcm-integration-20261026/restore-rehearsal.mjs
node reports/android/preview3-20261026/application-role-check.mjs
python3 scripts/ops/quota-renew.test.py
node --test ui/diary/diagnostics.test.mjs ui/diary/diagnostics-hooks.test.mjs ui/diary/cache.test.mjs
npx playwright install chromium
node tests/browser/rotation.browser.mjs
node tests/browser/skills.browser.mjs
node tests/browser/reading.browser.mjs
node tests/browser/tts.browser.mjs
node tests/browser/wakeup.browser.mjs
node tests/browser/preview3-status.browser.mjs
```

完整回归命令以 [综合工作流](.github/workflows/context-rotation.yml) 为准，含迁移重入、旧库升级、虚构资料备份恢复、应用数据库角色权限、聊天/诊断/开屏及 Android 桥接浏览器测试。安全扫描保留可审计的开发工具链告警，不以隐藏告警冒充零风险。

### Android 构建与升级

详见 [Android README](apps/android-client/README.md) 与 [Preview 3 交付记录](reports/android/preview3-20261026/delivery.md)。需要 Java 21、Android SDK 36 / build-tools 35。

```bash
cd apps/android-client
npm ci --ignore-scripts
npm run sync
npm test
cd android
./gradlew :app:testDevelopmentDebugUnitTest :app:lintDevelopmentDebug :app:assembleDevelopmentDebug --no-daemon --max-workers=2
```

- Debug：`im.maomao.yanlan.debug`，用于隔离验证；临时 Debug 证书不保证跨 CI 覆盖升级。
- 长期 Preview：`im.maomao.yanlan.preview`，现有固定证书，版本号必须递增；从私有 Draft 取得可信 APK，**直接覆盖安装，不卸载清库**。
- 正式身份：`im.maomao.yanlan` 独立保留，不代表已发布正式 Android 版。
- [固定签名工作流](.github/workflows/android-preview.yml) 仅手动触发，受 `android-preview` Environment 的既有分支限制。本次不扩大权限、不创建或替换签名、不触发 Preview 发布。
- [基线 Android CI](.github/workflows/android-baseline.yml) 只构建独立 Debug，不读取签名 Secrets、不创建 Release。产物配额失败应与编译失败分开报告。

## 维护与部署

开发与发布前先读 **[开发与发布必读](docs/development-and-release.md)**；[旧基线整合记录](docs/maintenance.md)仅作历史线索。按实际风险选择必要测试、备份与回退：小更新不默认新做全量备份、完整恢复演练或 APK 构建；迁移与高风险数据操作才增加相应保护。发布按当前任务授权执行，核对实际运行 SHA 和受影响服务安全状态。回退不能用旧数据库覆盖上线后新增聊天、记忆、附件或 Skill。

Claude P 额度使用同账号的独立授权与账号绑定，不替换聊天凭据；续期由受限的官方 CLI 授权流程处理。撤销、scope 变化或上游接口变化仍可能需要重新授权，不保证永不过期。FCM 服务端凭据只保存在服务端受控位置，不进入 APK 或 Android 构建 Secrets。

## 文档入口

- [本轮分支继承、测试与 PR 报告](reports/integration-20261102/README.md)
- [架构、基线和维护规则](docs/maintenance.md)
- [额度/FCM 联调、安全评估与发布证据](reports/quota-fcm-integration-20261026/)
- [书房实现与历次验收](reports/reading-room-v1-20261029/)、[TTS 架构与交付](reports/tts-voice-v1-20261101/delivery.md)、[语音/附件 UI 修正](reports/voice-ui-refinement-20261101/acceptance.md)
- [Android 架构](reports/android/architecture.md)、[Android 开发说明](apps/android-client/README.md)
- [纸页前端说明](ui/diary/README.md)
- [基础 API](docs/api.md)、[事件协议](docs/events.md)、[故障排查](docs/troubleshooting.md)：包含早期设计，新增接口以当前 `src/routes/`、测试和各阶段报告为准。
- [运维模板](ops/README.md)：包含历史环境模板，执行前必须核对当前服务关系。

## 已知限制

- Android 尚不是完整的多设备离线编辑/冲突合并系统，不能用旧本地缓存覆盖正式记忆；APK 在线更新服务仍待后续实现。
- 文件上传成功不等于所有模型能理解图片、PDF 或其他附件；不支持的输入可降级文本/占位符，不能冒充已读取。普通上传不是完整断点续传。
- Claude P 原生 Session 与 Provider Prompt Cache 是两回事；配置/Epoch/ALWAYS 变化可能需要新 Session。数据库保存完整历史不证明原生压缩后模型仍看到全部内容。
- FCM 依赖 Google Play 服务、系统权限和网络，系统省电或断网可延迟通知；消息以数据库为准。PWA 不依靠常驻页面获得 Android 系统通知。
- 真实模型、手机权限与覆盖升级无法仅靠模拟测试保证。所有“实现/自动化/生产/人工验收”状态应分别记录。
