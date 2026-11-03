# Memory relations v2：未部署的迁移与兼容降级说明

仅为后续获批上线准备。本阶段禁止在生产执行。

1. 在独立库执行40项迁移及重复migrate，检查0039、原记录/追加/历史及既有pgvector分阶段激活状态。
2. 在生产另获批准后先做一致性备份、实际隔离恢复、空闲边界与兼容降级演练。不得触碰ClaudeP进程/代理/Session文件。
3. 迁移新增`managed_memory.lifecycle_state`（默认active），关系表、同伙伴双端FK、唯一键及操作幂等索引；不自动拆分、归档或外发任何既有记忆。
4. **新后端启动前**，由有权限的运维账号使用实际运行角色执行：
   `psql -v app_role=ACTUAL_APP_ROLE -f ops/memory-relations/grant-application.sql`。
   只授予关系表SELECT/INSERT/UPDATE，不授予PUBLIC、不需要表DELETE。原记忆/审核/向量表继续现有最小权限；不通过此脚本安装vector或开启旧触发器。
5. 以实际角色验证普通memory_get、关系创建/软解除、拆分及审核；检查没有42501。新关系元数据沿用身份校验/no-store，不开放静态资源路径。
6. 先后端与静态前端兼容发布；新增工具声明可能按**既有**CC配置哈希规则创建新Session，不删除旧Session文件。生产任务及付费验证均需另获授权。

## 数据安全降级

- **不可直接退回不识别lifecycle_state的旧后端**；它会把已被取代来源当作当前内容，导致双重召回。
- 使用本轮兼容安全后端（保留lifecycle筛选、superseded普通写入/关系变更门禁、明确恢复激活与CAS、append_epoch、历史、审核及私有DTO），可回用阶段3静态前端；针对每位伙伴禁用`memory_link`/`memory_split`/`memory_merge`。memory_create的related_to也受memory_link禁用控制，旧普通create行为保留。
- 新代码不再提供自动结构操作，用户仍能读取/编辑合法当前记忆；所有关系/新版本/来源与追加继续保存。降级不drop列/表、不批量改状态、不清历史、不恢复旧生产库覆盖新数据。若必须完全冻结结构写入，应在受控维护边界暂停对应新入口，再核对在途Generation工具声明。
- 旧前端没有关联管理入口；如需要保留新版UI，应禁用关联操作区，并明确不可操作，不能只藏按钮当作权限。
- 独立演练`tests/memory-relations-migration.mjs`实际验证pre0039升级、pg_dump/restore、来源/追加/关系/幂等恢复、兼容读路径、降级期间新写入及再升级不丢数据。它不等于已生成/部署生产回退构建产物；正式发布前仍要冻结并验证实际产物。
