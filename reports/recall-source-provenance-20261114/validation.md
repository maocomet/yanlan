# 影子召回原始消息校验修复

## 根因与最小实现

生产基线 `841ff948db04ea07b660720ee3ecfb0dc26f85ed`。影子来源校验把历史 `generation_message_link.content_snapshot` 中已经冻结的 RECALL 附加参考与 `message.content` 原始正文直接比较，误报 `reviewer_source_changed`。只读调查确认最近六轮为 Claude Opus 5.5 resume，Epoch 未变化，无生成后编辑或触发消息重新选代。进一步只读比对确认差异精确等于原消息对应 Generation 的冻结记忆参考；不在报告中包含私人正文。

`src/memory-retrieval/reviewer/source.ts` 只对非 trigger 的历史 user 输入增加一个例外：同一伙伴、同一 conversation、同一 message 的已完成且不晚于当前生成的原始 trigger link 必须保存完全相同的用户原文，历史输入必须精确等于这份原文加该原始 Generation 的冻结 `renderedReference`。不做任意前缀匹配、字符串猜测或查询当前记忆来替换快照。

当前 trigger、真实编辑、回复重新生成、Epoch、原生压缩与 Session 交付证明、候选版本/权限、独立外发授权和限额仍执行原检查。正式关键词召回、有效上下文、去重算法和聊天工具不变；历史失败记录不删除、不重跑付费请求。

## 验证

隔离 PostgreSQL、虚构用户和模拟审核器：

- `tests/recall-reviewer.db.test.ts`：50 项通过。新增 API / Claude new / resume 的历史参考附加回归；未知附加片段、原始 link 不一致、真实编辑、Epoch 不匹配、trigger 差异仍拒绝。验证影子成功不改原 Generation。
- `tests/recall-reviewer.unit.test.ts`：16 项通过。
- `tests/recall-dedup.test.ts`：20 项通过（包括部分送达片段去重）。
- `tests/cc-recall-dedup.db.test.ts`：1 项通过（resume / 重建、保留基线、压缩后重新召回）。
- `tests/wakeup-recall-dedup-cc.db.test.ts`：1 项通过（唤醒及 Epoch 省略后的重新召回）。
- TypeScript、构建、修改文件 ESLint 通过。

首次测试的三项新案例仅处理了前一轮 fixture 的队列任务，目标任务仍 queued；修正测试为按实际单任务领取语义消费两次，重新运行整个 reviewer 数据库文件，50/50 通过。未跳过失败、未修改 Runtime 来迁就测试。

仅后端校验改动，无 UI / Android / 数据库迁移，不重复跑无关浏览器、APK 或全项目回归。真实模型效果仍由用户正常聊天验收；本轮不主动调用收费模型、不外发历史私人内容作测试。

## 发布与回退

仅更新自有 Yanlan 后端；前端和 Claude P Worker 保持原构建。正式 schema 不变，保留用户已开启的影子与授权配置。发布须确认聊天/后台/影子任务空闲、加密备份恢复通过；保留原后端构建。回退为安全空闲时恢复原后端入口，不恢复旧数据库、不删历史、不改变 Session。发布实际 SHA 与结果另见 deployment.md。

手机：在原 Opus 会话正常发送下一条消息，完成后查看「回忆」右栏与影子诊断。旧失败记录继续保留；成功可能为选中、合法零条或无候选，不保证一定选中记忆。
