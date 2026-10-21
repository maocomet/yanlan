# 多轮上下文只读审计与最小实现方案

基线：`bb40ee5`，完整继承记忆完整性分支。远端27分支全部对象可核对，除本基线外均为祖先（dev落后323提交）；没有覆盖或合并其他分支。既有两份未跟踪域名文档保持不变。正式服务和上一轮手机验收实例不操作。

| 内容 | 原管线证据 | 缺口与最小方案 |
|---|---|---|
| ALWAYS | generation-create调用managed-memory.recall，每轮查询ALWAYS，追加systemPrompt；其预算还按4000/12000字符裁剪 | 首次创建Generation的事务内锁会话，冻结唯一初始化；新增conversation私有JSON元数据列；空白对话不初始化；初始化与Generation提交/回滚一致，后续不查询ALWAYS |
| RECALL | runtime_snapshot.memory_recall有最终renderedReference；lifecycle只追加当轮trigger | HistoryBuilder依据原Generation冻结参考重建到所属trigger；最终完整有效messages另存Generation私有快照，retry直接复用 |
| 历史版本 | GenerationRepository已按chat_turn_selection和当前trigger版本筛选completed | 保留选择规则，扩充failed/aborted等已真实发生的部分轮，选中版本优先；不改为汇总所有完成代 |
| 工具 | tool_call保存完整脱敏result，call_seq/状态/时间已存在；普通HistoryBuilder没读取；retry只取父链摘要 | 复用tool_call与事件，按因果位置冻结工具帧；Provider在消息正确位置展开assistant call/tool result；大结果保留原表，以明确引用和只读分页工具按需读，不重新执行 |
| 附件 | generation_attachment_link冻结content_part，HistoryBuilder已装载；纯文本loader限制256KiB并严格UTF-8 | 保留冻结快照；大文件/预算不足改为明确内容引用，提供按需只读片段；原文件不因截断删除；不能把无法解码的内容称为完整读取 |
| 截断 | truncation默认8192，最新轮放不下时选择消息后缀；二次memory fit把所有历史折为一轮 | 模型窗口减输出预留与安全余量，未知保守降级；整轮取舍，取消孤立回复兜底，保留因果分组和结构化审计 |
| Claude P | Worker new发送全部，resume/fork只筛is_trigger；CLI每次写system-prompt-file | 明确初始化和新RECALL传输；正常resume不重放历史；fork保留父Session上下文；new/rebuild提供后端冻结历史。原生压缩后的保真不等于数据库持久化；仅用模拟CLI验证边界，不声称真实CLI完整保留 |
| 回忆UI | 私有详情现在返回冻结正文；共享面板交互已完成 | 改为仅该轮新增标题/分类；首轮显示初始化ALWAYS；后续只显示新RECALL；维持鉴权/归属/no-store/公开脱敏 |

只在全新隔离数据库验证增量迁移；不回填、删除、重写旧记录。新初始化字段空值表示尚未初始化；已有历史会话优先从最早可用冻结快照提取初始ALWAYS，缺失则明确标注旧格式限制，不用当前记忆冒充过去。正式迁移和部署另待批准。

五阶段独立提交：会话记忆 → 工具历史 → 附件/预算 → Provider/Claude P → 标题回忆UI及端到端回归。测试用虚构身份/附件/工具、模拟Provider和CLI，不付费，不接触真实数据。完整报告补充请求示例、迁移与兼容回滚、实际验证及限制。
