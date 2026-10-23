# 维护分段 Skill 读取前置条件

基线：正式75797ce（含维护输出预算与诊断修复），开发继承0981a4c；独立分支codex/yanlan-maintenance-skill-read-guard。

## 已确认的新原因

用户北京时间23:32手动任务在第一个chunk失败。冻结46条来源，分成两个chunk和一个final；第一个chunk的维护Generation只有一次maintenance_finish成功调用，随后模型stop。实际输出985（推理92），上限16384，未耗尽；Skill已存在于冻结授权目录，但skill_read未调用。任务一尝试即失败，没有提案、正式记忆变更或Epoch。

后端在finish工具执行时曾接受了完成，直到整次生成结束的validatePart才发现漏读Skill，模型已没有机会接收工具反馈纠正。不是授权失败、输出额度不足或Claude Session故障。

## 最小改动

- maintenance_finish执行前，按持久化tool_call关联的真实Generation检查本阶段指定Skill的成功skill_read。缺失时拒绝保存result，通过现有工具错误结果明确提示先调用skill_read及正确ID；不伪造读取、不直接打开文件、不绕过Tool Runtime。
- 正常API工具循环可在同一Generation内收到反馈，真实读取后再次完成；最终validatePart校验仍保留。无来源的午夜唤醒保持原语义。
- 内部机械提示明确chunk/final每个非空阶段均需先读Skill，不修改用户Skill或正常聊天提示词。
- 不改输出预算、UI、Schema、Provider配置或正常Claude Session。没有迁移，不自动重跑/删除失败任务。

## 验证与发布

增加实际隔离数据库＋API Runtime回归：模型先finish→工具拒绝且result为空→同一Generation真实skill_read成功→finish成功→安全建立Epoch；正常记忆无修改，不重新创建Generation或整任务重试。原轮换/Claude隔离/空任务/提案和预算保护继续验证。

最终CI、实际部署SHA、备份恢复和健康结果以发布回执补充；未主动调用真实收费模型。
