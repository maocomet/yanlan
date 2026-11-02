# 2026-11-02 开发基线整合

## 已完成调查

- 默认dev：`b8da086774a328d644e59bfe3a03ba55c3bad341`。
- 最新完整功能来源：`codex/yanlan-voice-ui-refinement@4aec278`，最近生产业务提交 `2e8a117`。
- 78个既有远程分支中，77个头提交已被来源继承；仅dev有两条独立任务书提交，来源还比dev多548个可达提交（不是548个功能）。详见[分支SHA清单](branches.json)。所有旧codex功能线均已继承，不机械重复merge。
- 新整合分支 `codex/yanlan-dev-integration-20261102` 从来源建立，通过merge `0d74770` 保留dev祖先和两条文档提交。唯一冲突是绑定页面规范的等价说明文字，采用dev较完整表述；与来源相比仅任务书一处措辞，没有用旧dev覆盖业务代码。

## 功能与文档

完整保留普通API、ClaudeP、工具箱、记忆/观点/修订、Skill、附件、诊断、自动轮换/湖泊、定时与空闲唤醒、额度/FCM、Android固定签名流程，以及最近书房、批注/共读、TTS与附件UI。数据库0000—0036，共37条迁移，未删或重排。

README和维护规则改为当前架构及真实发布状态：轮换默认新增100条消息而非旧100k阈值；书房当前复用绑定主聊天而非每次Fork；TTS已部署不代表真实音质或APK已验收。旧报告保留作为当时证据。

整合检查发现Android资源打包清单漏了新增voice.js/voice.css，补齐两项，防止未来打包最新首页却缺资源；原生仍按已有设计将语音退回文字，不声称完成二进制媒体适配。没有修改包名、证书、签名环境、FCM凭据或正式APK版本。

## 验证状态

待本整合提交的综合CI和独立Android Debug验证完成后补记；旧PR绿灯不作为本次证据。综合CI继续既有类型/Lint/构建、隔离数据库全业务测试、迁移及恢复、权限、聊天/诊断/开屏、Android桥接，增加当前书房与TTS浏览器脚本。测试使用虚构资料与模拟Provider，不调用真实付费模型。固定签名Preview不会被触发。

## 生产与回退

只读核实正式前后端 `2e8a11779e4c2b48368f25004a5adf4c5b6ce2f9`，自有Worker `7a9088b4137334951a1e52a411d32d0115d2009c`，均active；后端health构建一致。本轮不部署、不重启、不迁移正式数据库、不改变Claude版本、代理、网络或密钥。

未合并时关闭整合PR即可撤销整理，不影响生产。合入后通过新增修复或明确revert处理，不强推历史；此处代码整合不是生产数据库恢复。

## 等待确认

目标dev的整合PR通过当前提交验证后，等待用户明确确认merge。原PR #1/#2/#3/#4/#7、全部分支、Tag、Release与Draft暂时保留。branches.json中candidate只表示全部提交继承，仍须合入dev并核实外部引用后另行批准归档；Android两开发分支和Preview3来源不在删除候选中，release/backup及当前生产来源继续保留。

## 首轮 CI 与独立安全阻断

`19b2929` 的综合 [41418411664](https://github.com/maocomet/yanlan/actions/runs/41418411664) 在既有安全门禁失败：当次扫描生产6 moderate、全部22 moderate，high/critical均0，后续业务步骤未执行。不能把这些步骤记为通过。Android Debug独立运行 [41418411678](https://github.com/maocomet/yanlan/actions/runs/41418411678)。

只读复核发现 npm advisory 当前还在传播更新，本机显式npmjs扫描列出两个底层问题，沿Firebase可选Firestore依赖传播，不是每个受影响包都对应一项独立漏洞：`glob` GHSA-3g3m-2fjr-6pw4（修复14.0.2）及 `minimatch` GHSA-g3hv-75wg-m249（修复11.0.1）。路径为firebase-admin→Firestore→google-gax/gaxios→rimraf5→glob10→minimatch9。檐岚业务仅导入firebase-admin/app、messaging，没有发现Firestore或用户可控glob表达式的业务调用，但这不等于全依赖无风险。不得为清理分支盲目跨大版本override。

为避免安全扫描先失败掩盖业务验证，将原安全检查拆为独立必需job，规则未改、失败仍令整个工作流失败；并行继续静态/数据库/浏览器回归。安全问题未解决前不建议合入dev；不自动豁免门禁。当前完整告警证据见security目录，计数取决于扫描时间，不把不同次结果混为同一快照。
