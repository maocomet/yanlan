# 上下文轮换与记忆审核 v1

当前为独立分支的实现及验证记录，**此文档不构成正式部署成功声明**。最终实际发布 SHA、数据库迁移/权限、恢复校验和线上健康检查必须以发布回执为准。

- [架构、原有链路、事务与限制](ARCHITECTURE.md)
- [手机人工验收](ACCEPTANCE.md)
- [虚构数据浏览器截图](lake-review-fictional.png)

## 已实现

每伙伴一个绑定聊天、北京时间午夜 opt-in/手动整理、独立提示词及统一 Skill 读取、冻结来源及因果分段、持久租约与有限重试、后台独立维护 Session、同一聊天的 Context Epoch、固定 30 条基础与动态 ALWAYS、Claude P 明确 Epoch new/resume、无过期四类提案及 CAS 审核、固定资料及用户观点保护、海洋人物/事件审核、伙伴任务设置和湖泊。

Skill 读取默认 6000/max12000 Unicode codepoints，按剩余上下文缩小，保留 immutable version/offset 与权限；无 references 为正常情况，同名不同包继续明确冲突，不覆盖。

提交：

- `3b1d74f` Skill 分页与预算。
- `c7ea1f9` 后端、0027 增量迁移、任务/Epoch/审核及数据库测试。
- `c1293f0` 纸页任务/湖泊 UI、原生缓存隔离及浏览器验收。

## 已取得的本地证据

全为隔离 PostgreSQL、虚构账户/记忆/附件和模拟 Runtime，无真实付费模型调用。

- 基础多轮/Skill/升级回退回归：普通 API 五轮、工具/文件原文、历史 RECALL、更新 ALWAYS、Skill Bridge、升级→只读→再升级。
- `generation-create` / `generation-retry` / `rotation` / `rotation-cc` / schema 一组 **61 项通过**。
- 记忆完整性、私有快照、聊天/伙伴删除、rotation/rotation-cc 一组 **51 项通过**。
- 账号/设备同步、运行时边界、断线历史、rotation/rotation-cc 一组 **52 项通过**。
- 浏览器真实前后端＋独立库 **15 项通过**：任务入口/开关、关闭自动后实际手动完成、湖泊多批次、绑定保存、正确目标确认、四类提案、320/390/768/1280 布局、刷新重进坐标、真实编辑/通过/拒绝、长期存储/诊断无正文、匿名拒绝。
- Lint、TypeScript、后端及脚本编译通过。完整 0000—0027 迁移、旧版本升级与幂等验证，以及快照 `447bf3f` 的整套 CI 已通过：[CI 39897507229](https://github.com/maocomet/yanlan/actions/runs/39897507229)。湖泊多批次/点击锚点修订 `54ed301` 的 CI 也全部通过：[CI 39899118318](https://github.com/maocomet/yanlan/actions/runs/39899118318)。最终增加了冻结整轮的真实用户触发时间，避免维护模型猜测经历时间；专项 21 项数据库测试通过，最后快照仍须自身 CI 回执。新增发布创建锁的真实数据库竞态测试也已通过。

这些分组有重叠，不能简单相加为独立用例数。模拟 Claude P new/resume/fork 和真实工具闭环通过不代表实际 Claude 订阅已验收；手机与真实 Provider 操作尚待用户确认。

## 发布门槛与回退

正式前后端检查仍为 `012bdfe`；自己 Worker 为 `8ed37da`，迁移 27 项到 0026，检查时活跃 Generation/CLI run 均为 0。尚未对正式库执行 0027。

发布前必须完成当前最终快照 CI、旧数据保留检查、备份实际恢复、应用有效角色权限及同新结构只读降级演练，并再次确认空闲。回退不恢复旧生产数据库，不删除 Epoch/提案/版本，不启用忽略 Epoch 的旧可写代码。独立 Claude Gateway/Worker、Tunnel/GOST/Xray 与共享网络保持不变。
