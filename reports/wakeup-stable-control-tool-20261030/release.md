# 受控发布结果

- 实际后端 SHA：11d6051213b5dc328bed8eca5fbbfc1843850962。
- 前端维持 89c132ab3e7ad110c89a73e72f46eb009ac607d8；本轮无需更新 PWA 资源或 APK。
- 新启动目录仅包含当前源码、通过构建的 dist 和与旧版 package-lock 完全一致的原依赖。
- 切换前读取活跃聊天/轮换/唤醒/共读/原生执行计数为零，短期数据库锁防止 Generation 创建竞态；未执行迁移、手工业务数据修改或恢复旧数据库。
- 自有 Worker 因现有 Requires 后端依赖正常停止后恢复，仍运行原 7a9088b 构建；CLI 二进制、代理配置指纹及 Worker 工作目录一致。前端和独立 Gateway/Worker/GOST/Xray/Tunnel 进程与目录不变。
- 本地 healthz 确认上述后端 SHA，readyz=ok；实际应用角色对 wakeup_plan_v1 的 SELECT 权限为真。
- 正式入口首页 HTTP 200，前端仍为上述版本；匿名 agents API HTTP 401。
- 旧后端产物保留，后端及自有 Worker 的原 systemd 配置与回退脚本存放在 root 私有备份目录。空闲时回退仅恢复旧后端启动路径并启动原 Worker，不动数据库、原生 Session 文件或前端。
- 类型、定向 Lint、构建通过；普通 API 两项和 ClaudeP 一项隔离模拟回归最终通过。没有真实付费调用、真机模型验收、浏览器回归或 Android 构建，未借用旧 CI 绿灯。

验收：已有启用唤醒计划的同一聊天中，正常聊天和随后定时唤醒均携带 wakeup_decide；普通聊天调用该控制工具仍被拒绝。停用/删除计划后普通聊天恢复不携带的旧行为；其他聊天框不受该计划影响。真实 Provider/手机体验由用户后续验收。
