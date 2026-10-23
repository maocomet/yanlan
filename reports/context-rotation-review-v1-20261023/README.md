# 上下文轮换与记忆审核 v1：开发与正式发布报告

已完成受控发布，正式入口为 https://miao.maomao.im/ 。**前后端实际运行 SHA 均为 `d94689f8716d946f5427baed2ae256e892cd98c5`**。本报告的后续文档提交不代表重新部署。

- [架构、事务、数据保护与限制](ARCHITECTURE.md)
- [手机人工验收步骤](ACCEPTANCE.md)
- [虚构数据浏览器截图](lake-review-fictional.png)
- [最终发布快照 CI：39899658489，通过](https://github.com/maocomet/yanlan/actions/runs/39899658489)

## 已完成：功能与代码

开发基线 `c2bc3f6` 已包含统一 Skill 和应用角色权限修复；独立分支 `codex/yanlan-context-rotation-review-v1`，没有用旧 dev 覆盖，也没有改 Tag、构建或发布 APK。

| 领域 | 实现与主要文件 |
| --- | --- |
| 绑定与调度 | `src/rotation/time.ts`、`service.ts`：每伙伴一个真实对话，自动默认关闭；IANA Asia/Shanghai 午夜与手动两份提示词；日期游标、唯一约束、取消、重绑定及重启补偿 |
| 隐藏整理 | `runner.ts`、`tools.ts`：冻结用户触发时间及完整因果范围，跨午夜等待旧日整轮完成；独立内部维护上下文、指定 Skill 真正读取、分段与最终综合、持久租约、最多三次尝试、前台优先 |
| 上下文周期 | `epoch.ts`、ContextAssembler/HistoryBuilder、Generation、CC Session Coordinator：同一聊天框，固定最近30条基础及因果数据；周期内新增历史保留；最新确认 ALWAYS 稳定比较；Epoch 改变明确 Claude new，旧绑定保留 |
| 审核 | `review.ts`、`social-review.ts`、`routes.ts`：新增/追加/修改/删除建议，无自动过期；编辑、刷新基准、CAS 通过/拒绝；固定资料及 USER_OPINIONS 保护，兼容人物与事件 |
| 前端 | `ui/diary/rotation.js`、`rotation.css`、`live.js`、原纸页壳：伙伴→定时任务→日夜轮换；记忆→湖泊，四色四形状、稳定坐标、分批/列表/筛选、完整原文与结果预览、成功回执后消失 |
| Skill | `src/skills/service.ts`：默认6000、最大12000 Unicode字符，按剩余模型预算缩小，保留 offset/next_offset/version/hash 与权限，不执行脚本 |
| 隐私与兼容 | 管理接口鉴权、所有权校验、no-store；隐藏内部会话不进入聊天/同步；诊断不记录正文；Android 仅更新资源清单与敏感路径缓存策略，未生成 APK |

独立提交：`3b1d74f` Skill 分页；`c7ea1f9` 后端/迁移/数据库测试；`c1293f0` UI/缓存/浏览器测试；`447bf3f` CI及失败提案保护；`54ed301` 湖泊点击、分批和绑定状态；`d94689f` 冻结真实轮次时间及来源。

## 已验证：测试结果

数据库开发测试均使用隔离 PostgreSQL、虚构账号/记忆/附件和模拟 Runtime，没有读取正式私人内容作为测试材料，也没有真实付费模型调用。

- `npm run lint`、`npm run typecheck`、`npm run build`、`npm run build:scripts`：通过。
- 完整0000—0027迁移、重复执行、空库与旧版本升级验证：通过；28项迁移、51张表的校验随最终 CI 通过。
- 最终轮换专项真实数据库测试21项通过，覆盖调度、跨午夜范围、重启/取消/并发、持久提案及真实角色权限、Epoch与因果范围、分段、动态 ALWAYS、失败不轮换、发布创建锁竞态等；独立 CC 数据库模拟用例通过。
- `generation-create` / retry / rotation / CC / schema 组合61项通过；记忆完整性/快照/删除组合51项通过；账号/设备同步/边界/断线组合52项通过；ContextAssembler/MCP Bridge/Skill打包/工具声明/预算补充70项通过。分组有重叠，**不能相加为独立用例总数**。
- 实际前后端＋独立测试库浏览器验收15项通过：自动关闭仍可实际手动完成、目标确认、湖泊分批和稳定点击、编辑通过/拒绝、鉴权、隐私、刷新重进、减少动态效果、320/390/768/1280布局。
- 最终 CI 全部步骤成功，另覆盖 Skill GitHub/ZIP/权限/Bridge、五轮聊天、文件与工具历史、升级→兼容只读→再升级、旧聊天/诊断/开屏浏览器回归、Android JS资源和网络策略；**未触发 Android APK CI**。

可复现入口为 `.github/workflows/context-rotation.yml`；数据库命令必须指向专用测试库，禁止把 `TEST_DATABASE_URL` 指向正式库。

## 已验证：正式发布与数据安全

| 项目 | 发布回执及再次核验 |
| --- | --- |
| 原版本 | 前后端 `012bdfe`，数据库到0026 |
| 新前后端 | `d94689f8716d946f5427baed2ae256e892cd98c5`，服务均 active；后端 `/healthz` 的 build 和实际服务目录一致 |
| Worker | Yanlan 自用 Worker 仍为 `8ed37daa27bb873e78abacf2e45cec731f7f750c`，因为后端依赖而重启自身单元，健康通过；独立 Claude Gateway/Worker 未重启 |
| 迁移 | 新增0027，正式迁移总数28；只增列/表/索引/触发器，迁移前后原有列数据指纹一致 |
| 权限 | 真实服务身份连接的有效角色 `yanlan-v03`；五张新表均实际执行零行 SELECT/INSERT/UPDATE 验证；Skill授权保留，未向正式库插入虚构测试记录 |
| 备份恢复 | 空闲写入门禁下，一致性数据库及持久文件/配置/构建备份；真实恢复至隔离库，所有表/序列指纹一致、约束有效、233个文件校验通过；恢复副本先升级成功 |
| 数据保护 | 未恢复旧备份覆盖正式库，未删除聊天、记忆、附件、Skill或原生Session文件；新增数据保留 |
| 自动任务 | 发布后只读检查：配置0、任务0、Epoch0；部署没有替用户开启自动任务或调用真实模型 |
| 入口 | `miao.maomao.im` HTML HTTP200，含实际新SHA及rotation JS/CSS；后端readyz数据库健康；未登录私有接口拒绝访问 |
| 其他服务 | 发布前后独立 Claude Gateway/Worker、GOST、备用Xray、原Tunnel的状态与PID一致；共享current链接未移动，无DNS/代理/防火墙修改 |

备份、部署脚本、原配置和详细回执保存在服务器 root 私有位置，不进入 Git；**目前备份为本机安全备份，未完成异地副本**。公开健康接口保留旧字段 `production_entry_switched:false`，它是历史标签，不能作为部署SHA或路由现状依据；本轮以运行目录、build及HTML版本核验。

一次 Python 默认 User-Agent 的公共首页请求返回403；同机浏览器式 User-Agent的 curl请求首页HTTP200，公开healthz也200。没有为此放宽Cloudflare规则，且不能据单机成功认定用户手机链路稳定。

## 回退与恢复

安全回退是**当前新代码＋新数据库的只读降级**，不是运行不理解 Epoch/append epoch 的旧可写版本。它保留上线后数据，停止调度和写入，不恢复旧数据库、不删除新列。隔离环境升级→只读→再升级演练通过。

私有受控助手已安装；仅在核实无活跃 Generation、Claude run和维护任务后执行：

```sh
sudo -n python3 /var/lib/yanlan-context-rotation-release-20261023.py rollback
# 原因排除、确认仍为空闲并完成修复检查后，恢复同一已封存版本：
sudo -n python3 /var/lib/yanlan-context-rotation-release-20261023.py resume
```

命令包含空闲/创建锁门禁及受保护单元比对；不强制终止正在生成的回复。详细恢复步骤和回执目录见服务器私有运行手册。旧 Skill 发布助手不得作为本轮回退路径。

## 待人工验收与限制

**代码实现、模拟测试、隔离数据库和浏览器验证已通过；真实手机、真实普通API/Claude订阅、实际午夜调度尚未验收。** 本轮没有主动执行付费模型烟雾测试。请按[手机清单](ACCEPTANCE.md)在虚构新对话中逐步验证。

- 自动默认关闭；开启后的午夜任务即使无新增也会真实唤醒模型，可能消耗额度。手动空任务不调用模型，不生成空Epoch。
- 保留原生Session及旧绑定；未读取Claude私有JSONL，不能证明其内部压缩仍保留某段历史。
- 跨Epoch旧消息重新生成、编辑或选择版本明确拒绝；同周期retry仍使用原冻结请求，下一条正常消息才应用最新ALWAYS。
- 无Generation关联的孤立消息、无法恢复原文的附件、不支持的二进制输入、单轮过大、超过32段或最终综合超预算明确失败并保留旧周期，不伪称完成。
- 30条为固定可见消息基础；必要完整因果轮次可能多保留配套消息，不能保证模型窗口不足时仍完整携带所有历史。
- 没有扩展向量搜索、旧历史主动检索、Skill商店、脚本执行、主动闲聊或新公网入口。完成本轮后等待用户验收，不继续扩大范围。
