# 后续隔离迁移与权限：PASS，生产尚未执行

当前源码演练覆盖精确 0036 前缀→41 条 journal、四条迁移与角色/GRANT/writer 触发器原子激活。注入失败后新角色、扩展与迁移全部回滚，现有 app writer 继续可用；真实并发 writer、42501 窗口、受限连接、dump/restore、版本保护与再升级均通过。

两个新角色不继承应用角色、无超级权限/建库/建角色权限；reader 不能写，worker 只允许体检任务状态/待办写入，不能修改正式记忆或聊天。生产仅本地 peer 连接；新规则精确到本库、原应用 OS 身份及两个角色，保留旧规则，拒绝未加载的共享配置。仅 reload，不重启 PG，不开放 TCP。隔离演练已验证实际独立角色连接与错误身份拒绝。

全部结果见 `evidence/isolated-rehearsal.json`，其中绑定关键脚本源码哈希。正式 schema、角色和认证规则尚未变更。

---
以下为第一次 NO-GO 历史记录。

# 迁移与权限：本轮 BLOCKED / NOT_TESTED

真实只读探针核对 37 条 journal（至 0036）与候选精确匹配，待执行 0037 vector、0038 hybrid、0039 relations、0040 checkup。vector 未 available/installed，v2 表尚不存在。未执行生产 SQL 写入。

应用角色非 superuser/CREATEROLE，但有当前数据库 CREATE 权限；受限 reader/worker 连接未配置。此现状不能算新版权限部署完成。必须先在隔离库验证 41 条 journal、所有实际 writer、受限角色、触发器与 GRANT 原子激活、42501/失败事务以及 CAS/append_epoch/superseded/失效源保护。

未放宽 PR #20 预检，也未运行不允许 schema 差异的旧 update-preview 脚本。后续须先完成新的受审部署/兼容降级执行器及真实恢复，不将旧 CI 作为本轮迁移证明。
