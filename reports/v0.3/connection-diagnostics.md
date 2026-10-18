# 正式入口与备用入口连接对照

用户反馈 Wi-Fi、流量访问正式域名均慢/经常打不开，但备用入口很快。两入口 HTML SHA256 相同，均指向 CC 新版前端；因此优先排查正式域名/隧道路径，不能继续简单归因于手机整体网速，也不能据服务器侧快就声称真机正常。

## 观察与受控调整

正式 `cloudflared-yanlan-cc-staging.service` 使用 auto，实际有 QUIC 指标；备用 `yanlan-paper-ui-review-tunnel.service` 明确使用 HTTP/2。正式隧道调整前 4 条连接，累计 request_errors=36、QUIC reordering_threshold lost_packets=56；这是累计计数，缺少时间窗口/总包数，不能据此认定当前故障由 QUIC 丢包引起。

已备份原单元至 `/var/backups/yanlan/tunnel-http2-20261018T113757Z`，新增唯一 drop-in `/etc/systemd/system/cloudflared-yanlan-cc-staging.service.d/50-yanlan-http2.conf`：`TUNNEL_TRANSPORT_PROTOCOL=http2`，仅重连该 Yanlan 隧道。过滤后的新日志确认 protocol=http2，至少两条连接就绪；随后正式根页面 HTTP 200、服务器侧单次 TTFB 99ms。没有修改 DNS、安全规则、后端、数据库、Worker、备用隧道或其他项目。无法根据这个单次采样声称用户手机问题已修复。

回退只需移除此份明确所属 drop-in，daemon-reload 并重启同一 Yanlan 专用隧道；不覆盖原 unit、不停止共享 Cloudflare 服务。若 HTTP/2 无改善，应继续调查客户端到 Cloudflare 的正式域名线路、域名安全策略或其他差异。QUIC 默认通常有性能优势，此调整仅是与快速备用入口对齐的可回退实验，不能泛化为 HTTP/2 总是更快。

依据：[Cloudflare 隧道传输参数](https://developers.cloudflare.com/tunnel/reference/run-parameters/)。

## 轻量检查页

`/connection-check` 不加载字体、Spark、聊天界面或 PWA 注册脚本；只加载一个小脚本，分别测公开 health、auth/status 与公开 live.js。每次 5 个公开请求、单请求超时 10 秒；不发送 Cookie、不访问聊天/记忆/私人附件、结果不自动上传。显示状态码、时间与公开 Ray ID，复制由用户主动触发。可通过正式和备用两个域名分别打开。

代码：`ui/diary/connection-check.html`、`.js`、`.test.mjs` 与现有 serve 路由。

隔离 Chromium 测试通过：正常连接、后端 503 与网络失败分别显示，未携带虚构 Cookie，未访问任何私有 API，浏览器异常为零。静态缓存隔离测试、lint/typecheck 通过；没有修改已有聊天交互，不重复运行整套业务/数据库测试。

用户验收需对比两份检查结果，或说明检查页本身无法打开。该页面不能直接证明登录后每条业务接口的速度；必要时后续再增加有明确隐私边界的初始化阶段计时。

## 部署与实际验证

前端提交 `12a8ef5feb9f364d6efa13297f433119f120120f` 已推送并部署，仅重启现有新前端；上一版本 `aedccf3bfe09088394b277135b98fbd401131ca0` 及 unit 快照保留。此部署在前述隧道协议调整完成后单独执行，没有再改隧道或后端。

正式与备用 `/connection-check` 均在 Chromium 中实际完成 5 项探测，全 HTTP 200、无浏览器异常；服务器侧本轮正式探测耗时 35～105ms、备用 30～222ms。这不是用户手机的测量，也不是整站性能保证。等待用户重新打开 PWA 后验收；若仍慢，可主动复制两份诊断结果继续定位。无需卸载、清 Cookie 或清草稿。

## 用户手机的真实反例（尚未解决）

用户提供 2026-10-18T13:39:34.632Z 正式域名检查：Chrome 151 Android、页面受 Service Worker 控制；首轮入口、公开后端状态和公开脚本全部超过 10 秒超时；第二轮入口/后端 HTTP 200，分别 3930/3933ms，Ray 后缀 LAX。此结果证明服务器侧快并不能代表用户路径正常，前述 HTTP/2 调整尚不能声称解决了问题。

复核时正式隧道 4 条连接、当前运行周期 request_errors=0，应用无重启，近30分钟过滤日志无连接失败/超时标记。最轻的前端 health 不访问数据库也慢，应优先排查共同访问链路，仍不能仅凭此断言是 Cloudflare 故障或用户运营商问题。请求同手机/同浏览器/相同代理状态的备用诊断作下一步对照；不改聊天数据库、不继续盲目堆 UI 性能改动。

用户又提供 14:54:51.910Z 备用诊断：同一 UA，全部 HTTP 200；首轮入口1086ms、脚本1123ms、后端1134ms，第二轮入口293ms/后端308ms，均 LAX。与前次正式诊断并非同时测量，不能当成严格控制实验，但明显支持优先排查正式 hostname 路径。

进一步只读检查发现正式响应有 `Alt-Svc: h3=":443"; ma=86400`，备用无 Alt-Svc；服务器 curl 实际均为 HTTP/2。这只证明正式允许手机选择 HTTP/3，不证明该手机确实使用了 HTTP/3，也不证明它是根因。之前的隧道 HTTP/2 是 origin↔Cloudflare，与手机↔Cloudflare 两段不同。官方说明见 [HTTP/3 设置范围](https://developers.cloudflare.com/speed/optimization/protocol/http3/)。未操作 zone HTTP/3、其他 hostname 或全局安全设置。

为验证该线索，诊断脚本追加 Resource Timing 的实际 nextHopProtocol、DNS、建连、等待首字节与下载时间；0可能为复用，未知不伪填真实数据。仍只检查公开资源、不带 Cookie。正常、503、网络失败及计时格式的隔离浏览器检查全部通过；等待手机正式入口的新报告。

计时增强版本 `09518f46895dad54f75a1a2978b8dec2bc000843` 已仅更新前端部署。服务器侧真实 Chromium 打开正式诊断，报告完成、有阶段数据、实际协议 h3、零浏览器异常。这也说明不能泛称 HTTP/3 本身有故障；需要手机实测确认其协议与等待阶段。未更改任何 zone 级协议或安全设置。

## 15:20 手机报告与诊断版本修正

用户报告正式入口第一轮入口1509ms/后端1512ms，公开脚本和第二轮入口/后端均超过10秒。报告仍是旧版结尾，没有新增协议/阶段数据，不能据此判断手机实际采用 h2/h3。可能是旧页面或缓存脚本，具体缓存层未确认。

检查发现诊断 HTML 的脚本引用尚未版本化，是本方遗漏；修正为独立 `/connection-check-v2` 页面别名、`/connection-check-v2.js?rev=<release>` 脚本路径，并在复制结果中显示“诊断版本：2”和资源版本。独立路径避免与旧无版本脚本混淆，模板全部替换版本占位符。正常/失败/版本标记/静态缓存隔离测试通过。

查阅 [Cloudflare 官方协议排错](https://developers.cloudflare.com/speed/optimization/protocol/troubleshooting/protocol-troubleshooting/#chrome-stalls-or-fails-only-on-http3)：Chrome 在部分 HTTP/3 场景可出现长时间挂起，官方建议临时在 chrome://flags 禁用 QUIC 做对照；仅是下一项验证，不宣称当前用户已命中该问题。已请用户只调整手机 Chrome 的该项，Relaunch 后对比正式入口，测试后可恢复 Default。未擅自关闭整个 maomao.im 的 HTTP/3，未改其他项目或降低 HTTPS 校验。

## 浏览器 QUIC 对照未改善，待面板证据

用户反馈按上述对照后仍无法打开，故 HTTP/3 假设未获支持，不能声称已定位或已修复；已提示可恢复 Chrome Default。未追加其他浏览器实验开关。

再次跨主机检查：CC 正式 health/v2 页面 HTTP200、TTFB约114/145ms；US2 正式 health HTTP200、约318ms；CC 备用约245～447ms、US2备用约335ms。正式隧道4连接、当前周期 request_errors=0，相关应用 active。用户到正式域名的间歇性超时仍存在，服务器采样不能替代用户实测。

只读 DNS 检查：正式与备用的 Cloudflare IPv4 地址组不同；正式 HTTPS RR 提供 h3/h2 与 ECH，备用仅h2。这些是配置差异，不是已确认故障原因；没有继续调整 ECH、IPv6、DNS、整站安全或其他项目。

当前无 Cloudflare 账户管理连接，已请求用户只读查看 maomao.im Security Events，筛选 Host=yanlan.maomao.im 最近一小时，反馈 Block/Managed Challenge 及规则名称。未请求任何凭证。安全事件可能采样且不是全部HTTP请求，因此没有事件不能证明链路无故障，也不能据此直接关闭防护。官方：[安全事件范围与采样](https://developers.cloudflare.com/waf/analytics/security-events/)。本次没有改代码、部署或重启服务。

## 配对检查与源站收件编号

用户确认未开启代理。安全事件中一个是其他主机的扫描请求，一个为本方早前Python只读探测；未找到对应手机Chrome的拦截证据，保持BIC等安全设置。没有匹配事件也不足以排除全部安全规则。

新增 `/connection-check-v3`，从备用入口同页并行比较正式/备用各两次，避免分开测试的时间差。仅访问新公开 `/connection-probe?id=<96bit随机编号>`，不附带Cookie、不读账号聊天、不发模型请求；结果由用户自行复制。该公开端点只为两个精确入口Origin设置CORS/Timing-Allow-Origin，其他API的CORS及认证不变；不允许凭据，禁止缓存，每分钟最多120次。源站只记录随机编号、received/sent及处理耗时，便于后续匹配手机超时请求是否到达并完成服务器发送。sent仅表示服务器交付socket，不代表手机收到。合法编号之外400、其他方法405。

隔离浏览器验证：两个域名拦截为虚构响应，正式503/断网不会隐藏备用结果；4个唯一编号、请求不带Cookie、陌生Origin无CORS授权、私人API仍401且无跨域授权、无浏览器异常；缓存隔离测试和lint通过。尚不能将诊断工具完成等同于正式入口问题修复。
