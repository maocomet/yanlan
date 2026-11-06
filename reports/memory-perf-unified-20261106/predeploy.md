# 只读生产预检与发布门禁

**NO-GO：本轮仅提交联合候选供审，不上线。** CC 就是当前VPS；本轮使用本机可读元数据，未因`ssh cc`别名缺失而猜测地址、提权或修改SSH。

## 本轮新证据

| 对象 | 实际只读结果 | 可信边界 |
| --- | --- | --- |
| `miao.maomao.im`、`yanlan.maomao.im` | curl健康与诊断页均200；两站诊断资源SHA `61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd` | 单次无登录探测不是全链路/手机稳定性证明；Python urllib曾HTTP错误，不能据此误判服务故障 |
| `yanlan-paper-ui-review` 主前端 | active/running；加载ExecStart指向61b5bcf构建；实际可读入口文件SHA256见JSON | 不是仅看cwd/git；同时核对公开资源。但/proc进程命令行不可读，未声称核验内存字节 |
| `yanlan-diary-connected` 备用前端 | active/running；加载入口与目录为`3e7bb54a32c2d617c94c9205cf7a6974734a24cb` | 解释PR16只读报告与公开资源不同：当时记录的是备用，不是把两个SHA认成同一产物 |
| `yanlan-v03-preview` 后端 | active/running；OS用户yanlan-v03；加载ExecStart构建61b5bcf | OS用户不是DB角色；未把后端cwd当作公开API自报运行SHA |
| `yanlan-v03-worker-preview` 自有Worker | active/running；OS用户yanlan-v03-cc；加载ExecStart构建`7a9088b4137334951a1e52a411d32d0115d2009c` | 没有重启/更新Worker或读取Session/聊天凭据；不是独立Gateway |
| Cloudflare / Tunnel | 原有授权Token仅在内存用于官方GET；两个域名均proxied CNAME，远程managed ingress确实含两域名、同一target | 本地Tunnel使用token-file而非已发现yaml；未读该token文件。监听存在但PID归属未显示，单元到socket的直接归属仍未证实 |
| 前端到后端 | 实际入口源码含loopback代理默认配置，两前端均与既有后端目标角色一致 | 只保留角色匹配布尔值，不公开端口/路径。不是认证聊天API探测或访问私人正文 |
| 资源 | workspace/部署/持久数据所在文件系统当前约22GiB可用；systemd各单元当前/峰值内存已记录 | 主前端约36/97MiB，后端约85/373MiB，Worker约40/639MiB；只是运行周期观测，不是备份容量承诺 |
| 正式数据库 | 后端与自有Worker配置的EnvironmentFiles均无读取权限，未读内容；未取得生产catalog、PG/UTF8/vector、迁移journal、真实写入者/reader/worker角色证据 | **未验证，阻断发布。** 没有提权、读生产env/连接串或把隔离PG16当生产版本 |
| 活跃Generation/唤醒/轮换/真实备份 | 未读取正文、未变更生产；活跃数和备份恢复未验证 | 切换前必须重新做聚合检查；本轮没有生产备份授权 |

见`evidence/readonly-preflight.json`、`frontend-artifacts.json`、`cloudflare-readonly.json`、`public-health.json`。私有路径、端口、IP、Tunnel ID、账户ID、密钥全部省略。配置加载SHA与public资源可相互校验，但不冒称每个进程都已提供运行时self-report。

原性能报告18条迁移是它独立staging，不是当前联合候选。原“3秒回滚”是单独纯前端假设。本候选需41项迁移与安全读写语义，不能使用该脚本或直接回退旧后端。

## 另获批准后才可执行的发布清单

1. 冻结**复审后的统一候选**及前后端/Worker实际需要更新的差异；本轮相对PR16没有改后端或Worker业务代码，不能借整合顺手重启无关服务。
2. 只读核实真实PG、编码、vector可用性、0036/0037–0040起点、所有写入者及受限reader/worker角色、连接容量与触发器原子激活要求。逐一以实际应用角色验证，防42501空窗。
3. 授权真实一致性备份：数据库、附件、Skill、配置及必要会话绑定；安全位置保留旧与新兼容产物。实际恢复到另一隔离库，核对数据、权限和持续写入，容量不足停止。
4. 空闲边界等待正常聊天、唤醒、轮换结束，不强制中断真实Session。批准增量迁移/受限角色授权和前后端原子切换；不操作网络、Gateway、代理或无关Worker。
5. 三项外发同意、索引、混合/影子召回和午夜整理员默认关闭；先关键词与原业务健康，再经用户逐项授权灰度。配置模型不等于外发授权。
6. CAS、42501、superseded/已删除内容泄漏、重复工具执行或Session串台为停止条件。执行[兼容回退](rollback.md)，不恢复旧库覆盖新数据。

本轮审批只授权候选分支整合和隔离验收。上述数据库、备份、正式发布、真实模型费用及Preview/真机安装需另外明确批准。
