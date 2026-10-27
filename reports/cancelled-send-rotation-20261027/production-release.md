# 取消发送阻塞与后台整理指令修复：受控发布记录

- 发布候选：`6ed3291e19352608facc4c9ea1f3c4bd5a001e0d`。
- 旧后端：`60a4b0bfff0b8ba8ada1d51d2a2444545f4df1a2`；旧纸页前端与自有 Worker：`101ca5d16d54ddeed537d4a85dd42e14b7d501e5`。
- 不新增迁移，既有 33 项迁移保持原样；不改 Skill、原生 Session 文件、账号凭据或 APK。
- 后端与纸页前端切换；自有 Worker 代码保持不变，但其 systemd `Requires=Yanlan 后端` 使后端停止时 Worker 也被 systemd 停止，因此在零活跃任务边界恢复原 Worker。独立 Claude Gateway/Worker、GOST、Xray 和 Tunnel 必须保持原 PID/状态。
- 用户已经授权正式部署及指定失败记录的一次付费维护补跑，其他失败记录不重跑。

## 备份与回退

正式写入暂停期间创建数据库 dump、持久化文件与运行配置备份；随后恢复原服务，并将备份真正恢复至限制访问的独立数据库和私有文件目录。全部表及 sequence 指纹、约束、946 个持久化文件校验一致。生产数据库未从备份覆盖。

恢复库中验证新产物只读入口：健康检查通过、写入返回 503、私人接口未认证返回 401；重复迁移不改数据指纹；应用角色具备 message.source_event 的读写权限。

私有回退脚本：`/var/lib/yanlan-cancelled-send-release-20261027/controlled-release.py fallback`，仅在安全空闲状态执行。使用兼容现有数据库的新产物进入只读模式，保留上线后新增的全部消息、记忆、审核和取消标记；不恢复旧数据库、不删除字段。诊断及完整备份路径只保存在 root 私有运行记录中。

## 一次恢复边界

指定失败任务必须仍为 freezing/failed、attempts=0，没有 part、维护 Generation、提案及 Epoch，绑定版本、Skill 内容版本、模型和原 Epoch 必须一致。事务锁定 conversation、task、配置和相关资源后再重新排队，保留所有旧事件，增加 recovery_requested 事件。未满足任一条件则停止。

旧任务使用原 upper_user_seq 和 previous_boundary；trusted `recovery_frozen_replay` 标记选择现有维护 new 重建路径，不 fork 已包含后来聊天的当前正常 Session。后续正常聊天不算入旧范围；旧 Session 文件及正常绑定保持。

## 验收

PWA 刷新后确认新资源版本。尝试发送后立即停止，再发送正常消息；刷新后不出现重复回复。伙伴→本地工具→上下文轮换查看补跑状态，记忆湖泊查看实际待审核建议。模型合法零提案仍可能发生，不强制编造记忆。

Preview 3 本轮无需重新下载；后端兼容旧未关联记录。APK 若需立即持久记录取消按钮动作，未来需同一签名覆盖更新内置前端，不能用卸载清库处理。

## 最终结果（2026-10-27）

已完成用户授权的正式发布：后端、纸页前端实际运行 `6ed3291e19352608facc4c9ea1f3c4bd5a001e0d`；自有 Worker 仍为 `101ca5d16d54ddeed537d4a85dd42e14b7d501e5`。本机健康检查、公共入口浏览器 User-Agent 请求均为 HTTP 200，公共页面包含新资源 SHA；未认证私人接口返回 401，数据库仍为 33 项迁移。独立受保护服务状态/PID 未变化。

最终 CI：[40544709275](https://github.com/maocomet/yanlan/actions/runs/40544709275)，对应发布提交。168 个测试文件、1673 个用例通过；类型、Lint、构建、数据库迁移与隔离恢复、真实浏览器、Android 共用资源和通知桥模拟检查全部通过。未构建 APK，未更换签名。

指定原失败任务仅追加一次 recovery_requested 事件并补跑，保留原 attempt_failed。实际结果：一个维护 Generation、attempts=1，9 次工具调用全部完成、5 条 pending 审核提案，任务 completed/rotated，proposal_saved 与 rotation_saved 均为 true。该次真实模型运行属于用户单独授权的验收；不能由此宣称所有模型均已实测。

恢复使用独立的 Claude new 维护 Session，已确认与正常聊天 Session 不同。原 upper_user_seq=494 与最终冻结/轮换边界均为494，后续聊天没有被标成已整理；未删除原 Session 文件或原失败记录。

发布前后 managed_memory、memory_append_v03、memory_revision_v03、memory_mutation_v03、social_person_v03、social_event_v03、skill_package_v1、skill_file_v1、agent_skill_v1 的整表指纹一致。5 条建议仍在待审核队列，正式记忆、社交图谱和 Skill 未被后台任务直接改写。

PR #2 已就绪，未合并默认 dev；整合 PR #1 也未合并，旧分支和 Tag 均保留。手机端请刷新 PWA，再进入伙伴→本地工具→上下文轮换查看完成记录，进入记忆湖泊审核5条建议。审核通过前不会进入正式记忆。真机新增取消交互仍需用户自行验收。
