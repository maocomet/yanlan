# 五项后端功能：CC 验收环境部署记录

日期：2026-10-17。用户在独立分支测试完成后授权部署供验收。

## 访问与状态

验收地址继续使用：**https://mods-buffalo-hometown-field.trycloudflare.com/** 。沿用原账号、密码及登录会话，未重置登录信息。页面和资源禁止缓存；若旧页面尚未关闭，请刷新后开始验收。

业务代码部署版本：`3e7bb54a32c2d617c94c9205cf7a6974734a24cb`，分支 `codex/yanlan-usage-avatar-last-turn-v1`。随后提交只补运维探针、部署脚本保护和记录，无业务代码变化。

这次更新的是既有 **CC 隔离验收环境**，不是正式域名切换。没有更改 DNS、正式入口、RikkaHub、Gateway、OB 或其他项目；没有发起真实模型请求。真实供应商回复、工具副作用及手机手感仍待用户验收。

## 部署关系

| 组件 | 单元/位置 | 本次行为 |
| --- | --- | --- |
| 验收后端 | `yanlan-v03-preview.service`，127.0.0.1:4503 | 更新不可变 release 并重启；readyz 200 |
| Yanlan 专属 Worker | `yanlan-v03-worker-preview.service`，`/run/yanlan-v03/cc-worker.sock` | 随后端更新重启；本地 `/healthz` 200；无模型请求 |
| 日记本前端 | `yanlan-diary-connected.service`，127.0.0.1:4518 | 更新为相同版本的独立日记本 release |
| HTTPS 临时隧道 | 原 `yanlan-diary-connected-tunnel.service` | 未重启、未改路由，原网址保留 |
| 数据库 | `yanlan_v03_preview_test`，PostgreSQL16.15 | 18→20 migrations，只新增使用时长及轮次版本选择表 |
| 附件/头像 | `/var/lib/yanlan-v03/attachments`、`/var/lib/yanlan-v03/avatars` | 保留位置与文件，备份恢复校验2个既有文件通过 |
| 运行凭证 | 既有专属 systemd EnvironmentFile | 原路径复用，没有输出、提交或迁入前端 |

RikkaHub 的 `claude-p-gateway.service` 和 `claude-p-worker.service` 进程 ID 在更新前后仍分别为881334、836404，均 active。没有修改它们的代码、配置或凭据。

## 数据保护与迁移

部署脚本：`ops/v03/deploy-backend-features.py`。限定目录归属标记、明确单元名称、指定分支、干净工作树、未改旧 migration 和未改依赖；发现 active Generation 会拒绝更新。

短暂停止 Yanlan 验收后端及专属 Worker 后，取得无应用写入的数据库和文件快照。备份位于 root 私有目录：

- `/var/backups/yanlan-v03/20261017T155811Z-backend-features`
- `/var/backups/yanlan-v03/20261017T155931Z-backend-features`（成功部署对应备份）

归档包含数据库、附件、头像、Yanlan 专属 Worker 状态、凭证配置及三个验收单元；目录0700，私有内容没有输出。备份仅本机，未声称有异地副本。

数据库分别恢复到 `yanlan_v03_features_restore_20261017t155811z_test`、`yanlan_v03_features_restore_20261017t155931z_test`，撤销 PUBLIC 的 CONNECT/TEMPORARY，仅作受限恢复验证。核对消息、会话、附件、账号数量与源库一致，并验证附件/头像归档恢复后的 SHA256。随后在恢复库执行并重复执行迁移，再更新验收库。未操作正式数据库，未删旧表、聊天、真实记忆或历史版本。

第一轮发布遇到前端刚启动尚未监听的健康检查竞态，自动恢复了旧代码和前端单元，新表保留；没有数据删除。已给前端资源检查补充等待，第二次发布成功。部署预检的 root Git 状态刷新曾影响开发者索引所有权，已精确恢复本仓库 `.git/index` 所有权，并设置 `GIT_OPTIONAL_LOCKS=0` 防止重现，未改提交或分支历史。

成功部署回执保存在第二个备份目录的 `deployment-receipt.json`；现行元数据位于 `/opt/yanlan-v03/preview-receipt.json`。

## 部署后验证

`ops/v03/verify-backend-features.mjs` 通过 systemd 使用 Yanlan 专属账户和现有 EnvironmentFile 运行，凭据只在内存使用。真实后端/数据库/前端代理链路 **15/15通过**：

- 专属测试库、20项迁移、既有登录账号存在。
- 登录后的使用时长读取、未登录拒绝、非法时区拒绝。
- 虚构伙伴头像状态保存、第二伙伴隔离、未登录拒绝及变更历史；此项用临时元数据资产检查持久化，不冒充实际图片上传验收。
- API 与 external 的最后一轮支持边界。
- 虚构已完成回复的版本选择、重新读取恢复、过期版本冲突拒绝；这些 Generation 是明确标记的本地 fixture，不由模型产生。
- Yanlan 专属 Worker `/healthz` 成功。

临时会话、虚构伙伴、头像元数据、会话及 Generation 探针已清理；保留正常审计/幂等记录。没有读取真实聊天内容、记忆正文或调用记忆工具。验证日志可按 systemd invocation `8a83cfab61984cfea466dbb5f55d9111` 查询。

公网实测：首页、`/last-turn.js`、`/usage.js` 均200；未登录访问时长接口401。Chromium以390×844访问真实HTTPS入口：登录表单正常，新模块均加载，无横向溢出、无页面异常；截图 `/tmp/yanlan-backend-features-deployed-login.png`，只含未登录页面。

先前独立测试结果继续有效：后端225项套件通过，补充最后一轮文件19项通过（含新增4项）；虚构后端浏览器71项、独立原型143项，以及类型检查、lint、构建通过。不得把这些结果等同于真实模型已验证。

## 建议验收顺序

1. 刷新原网址，在小屋活动一两分钟后查看今日使用时长；切到后台后停止计时。
2. 伙伴 → 基础信息 → 点击头像，选择/上传头像，重新进入确认保存；检查其他伙伴不变。
3. 选择普通 API 伙伴，使用不支持附件的模型附图或文档发送文字，检查能正常回复且明确未读取内容。实际请求由用户自行触发。
4. 正常聊一轮，长按最后用户消息原地编辑并重新生成；再检查生成中编辑、停止后编辑、同内容重新生成、`‹ n/N ›` 切换及刷新恢复。
5. 切到想保留的版本，再发下一条消息，确认后续回答依据当前版本。Claude P 暂不支持该编辑功能。
6. 在明确授权的伙伴上尝试一个安全的本地/MCP工具，确认不再逐次审批；关闭权限后仍不能执行。

已授权写工具会直接产生效果，免审批不等于免授权。切换回复版本不会撤销工具已经执行的外部操作。

## 回退路径

保留旧后端 release `/opt/yanlan-v03/releases/88419723d6ce1c98aece5f35e58679466c1037a6`、旧前端 release `35b54ce8baa268dd8e8a3ac509bfd64e940058f3`、旧单元归档及恢复库。

没有用户新写入时，可停止本次三个验收单元，将 current 和前端单元指向原版本，恢复后端旧 BUILD_ID 后重新启动；新增表保留，不执行破坏性 down migration。**用户开始使用版本编辑后，旧后端缺少版本隔离语义，不能盲目切回旧代码继续聊天**：应先停止验收写入，在独立恢复库验证旧快照，再决定修复新代码或切回隔离的旧快照，保留新数据另行处理。不得直接覆盖当前数据库或删除新记录。

本次完成到“可访问的验收环境 + 无模型的实际进程验证”，正式域名和真实模型验收仍保持独立决策。
