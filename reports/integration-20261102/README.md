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

只读复核发现 不同扫描时刻的告警计数不一致，具体原因未证实；本机显式npmjs扫描列出两个底层问题，沿Firebase可选Firestore依赖传播，不是每个受影响包都对应一项独立漏洞：`glob` GHSA-3g3m-2fjr-6pw4（修复14.0.2）及 `minimatch` GHSA-g3hv-75wg-m249（修复11.0.1）。路径为firebase-admin→Firestore→google-gax/gaxios→rimraf5→glob10→minimatch9。檐岚业务仅导入firebase-admin/app、messaging，没有发现Firestore或用户可控glob表达式的业务调用，但这不等于全依赖无风险。不得为清理分支盲目跨大版本override。

为避免安全扫描先失败掩盖业务验证，将原安全检查拆为独立安全job，规则未改、失败仍令整个工作流失败；并行继续静态/数据库/浏览器回归。安全问题未解决前不建议合入dev；不自动豁免门禁。当前完整告警证据见security目录，计数取决于扫描时间，不把不同次结果混为同一快照。

## 审核文件范围

GitHub网页/单次PR diff接口因超过300文件限制不能完整显示本次累积差异。`6ce40d0` 快照相对dev实际1390文件，不将API的406错误误记为0文件。可用[本地Git生成的完整增删统计](files-vs-dev.tsv)分组审核；与已发布来源功能线相比仅[本轮整合差异](changes-vs-source.tsv)，并非重写1390个文件。清单不包含源码正文或任何用户数据。

Android签名环境的只读分支策略仍为 `codex/yanlan-android-preview-phase2`，没有扩大权限。CI只构建独立Debug，不能用其签名或产物替代长期Preview。

## 新快照当前已验证

`6ce40d0` 对应PR模拟merge提交 `3f2417dff73cf4f8b7b3d19f1a244e12a9ae9e61`，两者Git tree均为 `530a4a7117734177c8dbdf7e00ddd1ddcad3823b`，确认CI检查的是本次整合后的同一份代码，而非旧PR。

[Android Debug 41418945067](https://github.com/maocomet/yanlan/actions/runs/41418945067) 编译、JVM、Lint、Debug包身份验证通过，本次Artifact上传亦成功（独立debug-only产物）。客户端Node8项、Python6项通过；未使用Preview签名，不等于手机或覆盖升级验收。此前 `19b2929` 的Android任务被新提交并发策略取消，不将其写成通过。

[综合检查41418945076](https://github.com/maocomet/yanlan/actions/runs/41418945076) 已通过类型/Lint/构建、37条迁移重入、旧库升级、虚构资料备份实际恢复与应用角色权限、独立额度续期夹具；完整业务测试结果为181文件中178通过/3失败、1801用例中1798通过/3失败，后续浏览器步骤因业务失败未执行。其独立安全job仍因生产6 moderate/全部22 moderate失败（high/critical 0），总体不得标绿。


三个失败均为历史断言未更新：轮换默认应为130（保留30+新增100）而非230；Drizzle导出新增TTS四表后应为60（与实际SQL74表不同）；工具箱页面的“无多余说明”检查应只限制工具搜索区域，STT必须保留未接线说明。相应测试修正保留版本/CAS、配置持久化、失败回滚和工具权限断言，并新增核验STT说明，未修改业务实现或跳过用例。下一轮CI仍必须通过本次快照验证；安全门禁继续独立失败，不能自动合入。

同时补齐旧聊天浏览器夹具中的音色/STT只读GET接口，位于原鉴权之后；避免当前UI访问新接口时被过时夹具模拟为404。保持登录、权限和聊天断言，不放宽真实服务认证。
