# 唤醒控制工具声明稳定性最小修复

基线：874a5f8（包含最近书房绑定界面成果），未合并或切换旧 dev。实际发布前核对后端为 aabca82、前端为 89c132a，自有 Worker 仍为原版本。

## 范围

仅修改 src/chat/generation-create.ts 的工具声明筛选。保持原工具解析/总开关不变；普通 Generation 在当前 conversation_id + agent_id 存在 enabled 且未删除 wakeup_plan_v1 时保留 wakeup_decide。后台唤醒继续按原 input.wakeup 规则保留；没有启用计划、仅其他聊天框启用、已禁用或已删除计划均维持原行为。

普通 API 与 ClaudeP 在同一生成创建路径生效。没有重构工具箱、Session 配置哈希、调度或权限。工具仍受保护，不进入工具箱；普通聊天仍必须被执行器拒绝，不能因为声明可见便获得后台唤醒授权。

## 专项验证

- TypeScript、修改文件 ESLint、构建通过。
- tests/wakeup.db.test.ts 针对两条测试：普通/唤醒声明完全一致；无计划、其他会话计划、禁用、删除不携带；普通聊天尝试执行得到 tool_error 且没有创建唤醒执行记录。
- tests/wakeup-cc.db.test.ts：原 Session/MCP Bridge/跨 Epoch/并发恢复回归中新增启用计划后的普通聊天声明断言，与唤醒声明完全一致，保持 resume。
- CC 第一次运行仅因增加了一轮测试聊天而触发原用户消息总数断言（6→7），已同步该夹具计数，之后仅重跑该项。
- 全部测试使用全新隔离 PostgreSQL 与模拟 Runtime，零真实模型调用。没有 UI/Android 改动，不运行浏览器或 APK 构建。

## 发布边界

仅后端代码与构建产物版本切换，无数据库迁移或人工业务数据写入。保留旧后端目录、原 systemd 配置及可执行回退脚本。由于自有 Worker 对后端的 Requires 依赖，后端正常停止会连带停止自有 Worker，健康通过后显式启动同一原 Worker 版本；其代码、CLI、代理配置、原生 Session 文件均不改变。前端和独立服务保持原进程。

回退在确认空闲后恢复旧后端启动路径，启动后端及原 Worker，不恢复旧数据库、不删除 Session 或用户记录。生产烟雾只检查健康/鉴权，不创建真实计划或付费生成；手机真实模型验收留给用户。

最终结果：两项普通 API 专项通过；修正新增夹具计数后，ClaudeP 唯一关联测试通过（含 Bridge、resume、Epoch 切换与孤儿任务恢复）。未扩跑其余 39 项无关 API 测试。
