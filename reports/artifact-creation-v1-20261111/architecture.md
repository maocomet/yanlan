# 文件创造 V1：实现边界与架构

基线：`99e32b0`，包含真实运行后端/Worker `fe28e6d`，前端 `3ba4606`，当前生产迁移 0040（journal 41）。PR #23 仅有任务文档，已单独拣取，不合并旧 dev。新分支 `codex/yanlan-artifact-creation-v1`。

- 新增显式伙伴组授权（缺省 OFF），版本化设置；发现、快照和执行三道检查。后台 wakeup/reading/maintenance 禁止文件副作用。
- 草稿/分段事务：Generation、tool_call 身份推导 owner；随机 draft id；序号+内容摘要幂等；源文受限保存，不放工具结果/日志。所有副作用再次读取有效授权和 Generation/Conversation/伙伴状态。
- finalize 将成品流式写入现有 AttachmentStorage，SHA/大小/用户配额检查。durable fsync 后原子提交 attachment_asset ready + output generation link；消息关联在最终 assistant 消息事务中执行。若最终回复失败，Generation 产物可鉴权补读，聊天仍可查看已完成文件。
- PDF：无 JS 的 WeasyPrint 渲染引擎，受限 HTML/CSS/SVG，拒绝外部资源和文件协议。独立 Unix Socket 渲染服务；严格 non-root、独立网络/文件系统、无凭据、资源/页数限制；不能仅靠 HTML 过滤器假装隔离。开发测试仅使用新建临时沙箱，不改正式服务。未通过隔离 readiness 时明确 unavailable。
- UI：复用本地工具分组纸张开关、简洁下载卡片，不做预览。Android 10 MiB 成品限额低于既有原生 20 MiB 下载边界；复用原生文件下载。
- 新迁移 0041 仅增量表/索引及最小应用角色权限；不改旧附件 MIME 探测。关闭组授权即可安全回退功能，保留新增产物与链接；旧数据库备份不能覆盖新增数据。

验证分层：权限/CAS/幂等真数据库；模拟 API/Claude MCP 工具闭环；真实隔离 PDF 单/多页与中文/SVG；拒绝网络/文件/脚本/耗尽；消息卡片与下载浏览器窄屏；既有工具、附件、Claude 及 Android JS 协议回归。真实手机与生产隔离部署不在本轮授权内。
