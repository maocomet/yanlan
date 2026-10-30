# 发布记录

- 正式纸页前端：89c132ab3e7ad110c89a73e72f46eb009ac607d8。
- 后端仍为 aabca825f62d39ceed9c466f18b825fe7cd7600c；自有 Claude P Worker 代码/进程未变。
- 仅切换前端版本目录和启动路径，检查时活跃生成/整理/唤醒/共读工作合计为零；仅前端重启。
- 数据库无迁移，无数据备份恢复/写入操作；旧前端目录保留，前端配置备份及可执行回退脚本保存在服务器 root 私有备份目录。回退仅撤销本轮前端 override 并重启前端，不回滚用户绑定数据。
- 后端、自有 Worker、独立 Claude Gateway/Worker、GOST、Xray、Tunnel 的 ActiveState/MainPID/WorkingDirectory 前后一致。Claude Code 2.1.280 二进制哈希未变。
- 本地前端首页及脚本版本检查通过；正式 miao.maomao.im 首页和 reading.js/app.js/live.js 新版本特征 HTTP 200；私有 reading/settings 匿名 HTTP 401 + no-store。默认 Python UA 得到入口 403，使用既有浏览器 UA 的发布冒烟请求全部通过；未修改入口规则。
- 验证：完整 TypeScript、Lint、build；5 个隔离数据库测试；29 项真实 Chromium 检查通过。最后代码变更后针对改动 JS 再次 ESLint 通过。未运行全套 CI、Android 构建、真实模型或手机真机测试。
- PR：https://github.com/maocomet/yanlan/pull/7 ，目标为当前有效 reading-room-v1，未合并旧 dev，未删除或覆盖任何旧分支。PR 保留供后续整合，正式前端实际使用上述独立提交。
- 本轮 PWA/Web 已更新；Android 已安装包内置资源未更新，未声称 APK 已上线。

手机：刷新 PWA → 书房 → 书房设置 → 绑定聊天框 → 点助手 → 点聊天标题；自动返回显示保存结果。重进核对标题；离线选择应保留旧绑定并允许联网重试。活跃共读的旧任务仍使用冻结目标，改绑只影响新任务。
