# 联合验收矩阵

本轮业务源码在 `7f56019` 后保持一致，`55ad820` 补充测试与 CI。最终文档提交的同一 PR HEAD 必须重新通过独立工作流；检查提交 SHA，而不是引用 #16 或 Gemini 原绿灯。树签名见 [source-lineage.json](evidence/source-lineage.json)。早期跑次发现 last-turn 回归后修复，重跑完整174项通过；夹具的非空字段和滚动测量也经过校正，没有放宽业务安全断言。

新增共读CI在`55ad820`暴露夹具竞态：桌面→手机视口确认并不代表下一帧ResizeObserver分页已完成，立即点击可能仍按旧stride识别为翻页。`e7f4105`等待实际columnWidth与stage宽度一致，不再依赖固定100ms；原有点击/双击、批注和隐私断言保留。本机重跑12项通过，最终HEAD CI必须再执行该项；没有删除失败检查或使用测试重试掩盖。

所有资料虚构，Embedding/Inspector/Provider/Claude/FCM 上游模拟。本机 Node24、PG16/UTF8、pgvector 可用、Chromium手机触控模拟，共享4逻辑核；CI独立PG16/pgvector0.8.2、Java21/SDK36、Chromium，测试 retry=0。不读取正式配置或私人数据。

| 范围 | 实际验证 | 结果/边界 |
| --- | --- | --- |
| TypeScript/Lint/build/build:scripts | 全源码、脚本入口、fixture溯源和发布布局 | PASS，CI memory/chat均执行 |
| 记忆累计 | 14文件125项：向量索引、混合召回≤4/~4000、片段续读去重、ALWAYS、CAS、clear/append_epoch、关联/历史只读、体检、待办隐私及三项工具 | PASS；三个独立同意关闭、索引stale、无vector、401/429/超时fallback、跨伙伴权限均覆盖 |
| 聊天累计 | 29文件310项：API/Claude五轮、历史工具及附件、配置变化、new/resume/fork/compact边界、取消/重试/停止/超时/SSE、轮换/唤醒/Bridge/通知mock | PASS；非真实Claude CLI/订阅质量证明 |
| 性能与集成单元 | Gemini两套8项 + 本轮4项：实际缓存函数、当前伙伴目录、退出队列、最后消息监听 | PASS，共12项，无删除旧测试 |
| 原网页 | 聊天174项、资源导航、cache/diagnostics/preferences3项 | PASS；最后一条生成中编辑/停止、恢复、私有清理等实际交互 |
| 记忆实际UI/API/PG | 模型设置25、关系38、体检/待办37；360/390/430/1024宽 | PASS，共100项；稳定星点/线、列表、搜索、四卡、海洋、湖泊、CAS、显式历史、失效证据隐藏、焦点/键盘 |
| 共读与语音 | 共读批注12项、TTS29项，真实HTTP/认证/DB与浏览器音频请求 | PASS；合成服务mock，无收费TTS；保持共享聊天 hydrate、双击/批注及工具结果 |
| 三树真实性能 | PR16、Gemini、新候选；相同4伙伴320消息；每组5样本，另CI每组3样本 | PASS；见[performance.md](performance.md)，所有消息可读，模型仍看到旧历史；不代表4G/5G或物理手机 |
| 长聊天预检 | 500/2000/5000轮各12次，真实关联消息及索引查询、edit/version/Epoch失效 | PASS；CI预检p95约31/65/125ms，详见[JSON](evidence/long-history-performance.json)，非模型首字 |
| 迁移/权限/恢复 | 0000–0040共41项，0036累计升级、重复、旧角色、触发器原子授权、reader/worker拒写、CAS/epoch和恢复 | PASS；另一隔离库87张public表逐表行数/完整行hash相等、FK有效；不是生产角色验证 |
| Android | 当前源码bundle510资源；Node8、Python6、JVM unit/assemble/lintDevelopmentDebug；官方签名/包名/SHA；离线与通知路由mock | PASS；Debug不是Preview升级或固定签名产物，未发布APK、未调用真实FCM |
| 生产预检 | systemd加载入口SHA/资源、公开入口、只读远程Tunnel/DNS | 部分PASS；无改动。正式DB/权限/备份恢复未知，保留NO-GO |
| 手机/真实模型/真实推送 | 未执行 | 未验证；另行授权后人工验收 |

## 证据

- [dependencies.json](evidence/dependencies.json)：远程 PR/分支、祖先和提交关系。
- `ci-code-7f56019.json`、`android-debug-7f56019.json`：首次完整联合源码的实际CI记录，**后续HEAD另看PR Checks**；不冒充最终文档提交已经执行。
- [local-browser-results.json](evidence/local-browser-results.json)：本轮真实浏览器检查名称。
- [restore.json](evidence/restore.json)：本轮隔离恢复及87表对账。
- [performance.md](performance.md)及相邻JSON：本机5样本/CI3样本分别记录，不能混为同一批数据。
- `screenshots/`：全部本轮虚构资料生成；390聊天/天空/湖泊/失效详情已目视检查，其余尺寸配合溢出及交互断言。未复制旧报告截图。

## 复现

仅使用新建、UTF8、loopback、名称以`_test`结尾的隔离库，显式设置匹配的`TEST_DATABASE_NAME`/`TEST_DATABASE_URL`；不得从生产env获取连接串。PG16客户端需匹配服务端大版本，Chrome需现成运行依赖。

```sh
npm ci
npm run typecheck && npm run lint && npm run build && npm run build:scripts
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/migrate.js
node scripts/test-memory-v2-integration.mjs memory
node scripts/test-memory-v2-integration.mjs chat
DATABASE_URL="$TEST_DATABASE_URL" node dist/scripts/verify-migrations.js
node tests/memory-vector-migration.mjs
node tests/memory-relations-migration.mjs
node tests/memory-checkup-migration.mjs
INTEGRATION_RESTORE_REPORT=/tmp/restore.json node tests/memory-v2-integration-restore.mjs
node --test ui/diary/phase1-perf.test.mjs ui/diary/phase1-audit-deep.test.mjs ui/diary/memory-perf-unified.test.mjs
node tests/browser/memory-vector.browser.mjs
node tests/browser/memory-relations.browser.mjs
node tests/browser/memory-checkup.browser.mjs
node ui/diary/browser.test.mjs
node ui/diary/resource-navigation.test.mjs
node --test ui/diary/cache.test.mjs ui/diary/diagnostics-hooks.test.mjs ui/diary/preferences.test.mjs
node tests/browser/reading-notes.browser.mjs
node tests/browser/tts.browser.mjs
# 独立旧树只读；参见workflow中的git worktree add与精确SHA。
UNIFIED_BROWSER_SAMPLES=5 node tests/browser/memory-perf-unified.browser.mjs
```

Debug流程见 `.github/workflows/memory-perf-unified.yml`：npm sync/test、Java21/SDK36、`:app:testDevelopmentDebugUnitTest :app:assembleDevelopmentDebug :app:lintDevelopmentDebug`、apksigner/aapt、离线与通知mock。未配置任何签名Environment或部署凭据；不发布或替换手机Preview。
