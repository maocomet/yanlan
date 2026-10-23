# 维护分段 Skill 读取前置条件

已发布至 https://miao.maomao.im/ ，实际前后端 SHA **787fbfa47225b1959f3112a2df9a7b49709295a2**。基线为75797ce（含维护预算与诊断），开发继承0981a4c；独立分支codex/yanlan-maintenance-skill-read-guard。文档后续提交不改变部署SHA。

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

## 输出上限说明

本次Skill前置检查没有再调整预算。上次维护输出策略不是所有模型统一16384：已核实官方标准API端点的GLM-5.3 Flash/FlashX默认16384且受上限/总窗口约束；其他API有可信输出上限元数据时默认至多8192并取更小上限；未知模型无可靠元数据时不擅自提高原预算；用户显式参数保留。普通聊天与Claude P配置不变。

本地验证：Lint、TypeScript通过；真实隔离PostgreSQL与模拟Runtime共28项通过（27轮换＋1 Claude P），包括新增的过早finish同次Generation恢复闭环。没有读取真实聊天或Skill正文作为测试材料，也没有真实模型调用。最终CI与受控部署结果后续补充。

## 实际验收与发布回执

最终快照CI所有步骤成功：[39980407798](https://github.com/maocomet/yanlan/actions/runs/39980407798)。含Lint/TypeScript/构建、完整与旧版迁移、数据库和Runtime回归、真实前后端浏览器、旧聊天/诊断/开屏及Android JS策略检查；未构建APK。

部署在空闲与数据库创建门禁下执行，数据库与文件一致性备份在隔离库真实恢复，全部表/序列指纹、约束和257个文件验证通过；已有数据保持，迁移仍28项，无结构变更。备份为本机root私有备份，无异地副本。真实服务身份连接验证应用角色五张表权限，没有向正式库写入虚构测试资料。

实际运行目录、后端healthz build及正式入口HTML SHA均为787fbfa；readyz/首页HTTP200，私有接口保持鉴权。自用Worker仍8ed37da，只因后端依赖重启自己的单元；独立Claude Gateway/Worker、Tunnel、GOST、备用Xray的状态和PID不变，共享current链接未移动。没有更改网络或原生Session。

两次旧任务分别保留3次和1次Generation，均仍failed/提案未保存/周期未轮换；没有清理、改写或自动重新触发。新任务才使用此次前置检查。所有真实Provider与手机效果仍待用户单次验收。

## 安全回退与手机操作

新数据库兼容只读降级保留全部数据，隔离升级/只读/恢复回归通过。私有助手包含空闲门禁，拒绝打断活跃任务：

```sh
sudo -n python3 /var/lib/yanlan-maintenance-skill-guard-release-20261023.py rollback
# 解决原因并确认空闲后恢复同一封存版本：
sudo -n python3 /var/lib/yanlan-maintenance-skill-guard-release-20261023.py resume
```

不恢复旧生产数据库覆盖新数据，不删除失败任务、Session或历史。详细备份、权限和部署回执以及运行手册保存在服务器root专用目录，不提交私人内容。

手机刷新正式入口，伙伴→定时任务→日夜轮换，先保持自动关闭，核对对话和Skill后仅手动提交一次并确认额度。旧失败记录不会变为成功；查看新任务和湖泊。模型若仍不遵守工具反馈，应保留新task_id继续调查，不连续点击，不以放松Skill校验冒充成功。
