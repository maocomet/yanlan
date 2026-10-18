# 按钮与网络中断检查（2026-10-18）

## 当前结论

正式域名问题尚未修复。用户后来明确给出同一次关闭VPN的对照：备用入口正常，正式入口仍超时。不能继续将所有现象解释为按钮绑定失效，也不能仅因CC/US2探测快而宣布手机网络正常。

两个入口首页实测 HTTP200、SHA256完全相同（4234字节），未发现 Rocket Loader / Zaraz 注入。新版连接后端测试阶段已在CC：浏览器→Quick Tunnel→CC前端4526→同源API→CC后端4503/独立Worker；正式入口使用不同Named Tunnel，终点是同一实例。证据：既有 `paper-stream-memory-ui.md`、`domain-cutover-20261018.md` 及本次公开页面字节核对。原先更早的US2部署不等同于该阶段的CC新UI验收。

## 手机配对探针：已与源站记录匹配

用户诊断时间2026-10-18T16:03:09.728Z，Chrome151 Android，检查从备用入口发起。

| 入口/轮次 | 手机结果 | 随机探针编号 | CC received时间UTC | CC sent时间UTC | 服务端写出耗时 |
| --- | --- | --- | --- | --- | --- |
| 正式1 | 超过10秒 | be01e0cfc91404f927eaf2e3 | 16:03:11.722764 | 16:03:11.723334 | 1ms |
| 备用1 | 200，1371ms，h2 | dd5e5e334eb878c3da19f4e1 | 16:03:11.420802 | 16:03:11.425322 | 2ms |
| 备用2 | 200，482ms，h2 | 01a7b2c4bc20dcbc17df09bc | 16:03:12.217908 | 16:03:12.218399 | 0ms |
| 正式2 | 超过10秒 | f1d690d234e4c1236211c3b3 | 16:03:20.853711 | 16:03:20.855388 | 2ms |

来源：用户复制的版本3报告；只读筛选 `yanlan-paper-ui-review.service` 的相同探针JSON及journal时间戳，未输出其他日志内容。手机时钟与服务器时钟不假定严格同步，不能拿两个时钟相减宣称精确单程耗时。正式1在备用2到达前已写出；响应写出并不证明Cloudflare或手机已完整收到。证据支持继续查正式hostname的回传/边缘/浏览器接收路径；不能进一步断言是具体ISP、某个Cloudflare节点、HTTP/3、DNS或安全规则。正式探针阶段数据未知，之前禁QUIC未改善。

隧道当前指标：Named4连接、Quick1连接，两边当前累计request_errors均0。这也不能替代手机端验证。后端日志聚合发现部分接口有429记录；没有输出请求正文/头或私人数据，也未关闭限流。429需与fetch超时区别，不认定是本次两个公开探针超时的原因。两个公开探针不读数据库或登录态。

## 代码中实际发现并修复的问题

1. `ui/diary/resources.js`：MCP页此前在 `await headers` 成功后才绑定添加/保存请求头、连接测试和发现工具。请求头读取慢或失败时，部分可见按钮没有操作。现在先绑定操作；请求头编辑区域有加载/失败状态，读取前禁用，失败可重试；连接测试/工具发现独立可用，不拿空数据覆盖已存请求头。`ui/diary/live.css`仅为fieldset去除额外边框。
2. `ui/diary/live.js`：原fetch捕获将超时和断开统称“网络连接中断”，而响应体json异常被吞成空对象，存在传输中断后误判成功的风险。现在覆盖响应头和响应体读取，区分读超时、读中断、提交超时/中断和成功HTTP返回非法JSON。读/认证默认20秒、其他写默认30秒，允许调用方显式signal；SSE仍使用原独立流式连接。写结果不明确时标明待核对，不自动重放普通写操作；既有消息/Generation幂等键与恢复机制保留。
3. 同文件：401后的续期若遇网络失败、429或5xx，过去也当作失效清除页面及草稿。现在只有续期明确401才走失效清理；传输/服务异常保留当前状态、草稿及发送身份，提示失败。并发请求仍共享正在进行的续期。

没有修改模型请求协议、ClaudeP session、MCP协议、记忆Schema/召回、正式数据库、DNS或Cloudflare整站配置。

## 检查范围与测试

- `ui/diary/browser.test.mjs` 增加 `YANLAN_TOUCH_AUDIT=1` 模式。常规点击改用真实touchscreen tap，显式右键上下文菜单测试保留；窄屏之外同时启用hasTouch/isMobile。124项回归通过，记录121次激活、118次trusted，35类操作（发送/停止、消息编辑/版本、思考折叠、返回/小屋、伙伴/基础信息/模型、提示词、记忆入口、MCP权限、提供商/连接、附件/头像/图库、外观、安装、退出等），无浏览器异常。部分勾选和专门上下文测试继续使用既有专用操作，不宣称每一步都是触摸手势。
- `ui/diary/mcp-loading.test.mjs`：真实触摸，在假后端故意挂起/503请求头读取，验证独立按钮提前绑定、加载时不可编辑、失败重试、遮蔽值不回显、添加/移除、320/390/768布局；HTTP200响应头之后故意中断正文，GET/PATCH分别报超时且写标记unknown；续期网络失败不清草稿，真正并发时共享一次续期。通过。
- `ui/diary/network-errors.test.mjs`：读超时、失联写、正文中断、非法JSON、503、成功恢复、写不自动重放、默认截止时间。通过。
- `ui/diary/resource-navigation.test.mjs`：两个列表仅必要GET、慢读返回、迟到响应、失败重试。通过。
- 原偏好CAS/导航及静态缓存隔离测试通过。ESLint与git diff --check通过。
- `prototypes/paper-ui-review/browser.test.mjs`：35项记忆星图/人物卡/保存手势/减少动效检查通过。明确是mock Demo，不证明真实记忆写入/召回已验收，没有触碰私人记忆。

没有为遍历按钮而在真实账号下点击删除、撤销设备、改Provider密钥、改记忆或调用付费模型。手势锁/群聊/未完待续等历史预留能力不在此轮补做；不把既有未实现功能冒充修复成功。不宣称已穷举每个状态下的所有按钮，实际手机的域名传输问题仍待解决。

## 后续排查边界

保留备用入口供使用，保留US2旧部署及所有备份，不清理测试数据。当前没有Cloudflare账户管理连接，不能自行检查或更改其控制面；不要索取Token正文，或用整站关闭安全/协议的方式影响其他项目。后续可在仅影响Yanlan的受控方案中对照正式hostname；正式域名仍保持未修复状态。

官方参考：[Tunnel排错与健康状态](https://developers.cloudflare.com/tunnel/troubleshooting/)、[Cloudflare排查资料范围](https://developers.cloudflare.com/support/troubleshooting/general-troubleshooting/gathering-information-for-troubleshooting-sites/)。HAR/NetLog可能包含敏感请求，不要求用户上传未脱敏的登录态抓包。

## 部署与回退

代码 `5450444db93a6136e9308acd5dae31f1a9f524b7` 已推送独立分支 `codex/yanlan-button-network-audit`，通过原更新脚本只重启 `yanlan-paper-ui-review.service`。随后只读验证 CC本机、正式、备用三个入口的首页/live.js/resources.js 均200且各文件SHA256逐一相同，包含本次修复；未登录agents均401。Yanlan前端、后端、独立Worker与RikkaHubGateway/Worker均active，没有重启隧道、后端或Worker。

旧版 `68d7ac47054628847295317c0eabcef086252680` 保留，新release目录中的 `previous-frontend-unit.txt` 为回退单元快照。仅恢复该单元并重启前端即可，不涉及数据回退。服务器侧上线核对通过；手机按钮和真实配置保存仍待人工验证，正式域名访问故障没有声称解决。
