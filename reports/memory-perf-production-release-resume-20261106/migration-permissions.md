# 迁移与权限：本轮 BLOCKED / NOT_TESTED

真实只读探针核对 37 条 journal（至 0036）与候选精确匹配，待执行 0037 vector、0038 hybrid、0039 relations、0040 checkup。vector 未 available/installed，v2 表尚不存在。未执行生产 SQL 写入。

应用角色非 superuser/CREATEROLE，但有当前数据库 CREATE 权限；受限 reader/worker 连接未配置。此现状不能算新版权限部署完成。必须先在隔离库验证 41 条 journal、所有实际 writer、受限角色、触发器与 GRANT 原子激活、42501/失败事务以及 CAS/append_epoch/superseded/失效源保护。

未放宽 PR #20 预检，也未运行不允许 schema 差异的旧 update-preview 脚本。后续须先完成新的受审部署/兼容降级执行器及真实恢复，不将旧 CI 作为本轮迁移证明。
