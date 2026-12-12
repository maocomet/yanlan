# 迁移前核对

基线 af4c5fd 包含 cf6ec64 和 fe28e6d。9a5d188 仅增加报告及 benchmark。未改原工作树。UI Dev a65e100 只新增任务，源码 cadd14e。差异为 live.js、status.js 原生恢复，保持正式实现。

|层级|正式组件及数据边界|按需资源和生命周期|回归|
|---|---|---|---|
|小屋 → 外观 → UI 风格|app.appearance、本机分段，其他项走 savePreferences|无偏好默认手绘，选中才加载，失败恢复|离线、快切、同节点|
|伙伴、聊天列表 → 助手 → 九卡|live.loadResources、refreshSessions、beforeNavigate、rendered|列表摘要，点击拉取资料或工具，卡片 AbortSignal|新增、收卡、权限、返回|
|记忆|memory、memory-checks、anchors/page|点击才建场，详情/历史/诊断按需|保护、分页、CAS|
|书房|reading.reader、library、books、rooms|点击才加载，纸面暂停场景|导入、翻页、批注、讨论|
|设置和诊断|resources、settings、skills、diagnostics|折叠和原表单，退出销毁|模型、授权、错误|
|单聊|app.chat、live.loadChat、loadOlderMessages|静态皮肤，同一 DOM、幂等、SSE|首批 50、增量、发送、滚动|

82e4747、dd091b7、e3f0225 保护增量翻页、绘制与观察器，ff3b550 保护静态缓存。保留 d89cb30、c3d6328、9e9b076、f7d5f35 的 epoch 候选、召回、共读索引。原版基线为隔离回环 3 助手、801 记忆、多个书位，6/600/5000 消息，各 6 次。放行要求不新增无关 API，单流、单次发送，P95 增量超过 1 帧且超过 20% 时排查复测，场景离开后不得继续绘制。
