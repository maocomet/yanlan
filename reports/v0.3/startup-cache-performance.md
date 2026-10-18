# 开屏与导航性能修复

用户反馈正式网页/PWA 开屏长时间等待。CC 与 US2 对正式域名请求正常，Chromium 干净环境能显示登录页；这不能代表用户手机网络正常，也不能证明已复现其全部故障。vivo 浏览器此前单独无法访问的问题未因此宣称解决。

## 已确认的问题与修复

- 真实前端在 bootstrap 完成前不渲染主 UI；上次聊天读取失败可能逃出初始化，缺少统一的重试页。现在 HTML 提供即时启动提示，阶段标记覆盖配置读取及会话恢复，初始化异常显示明确的重新连接入口，保留草稿与幂等恢复信息。登录及刷新认证请求补上 20 秒超时；已有聊天提交语义不变。
- HTML 使用多个依次阻塞的脚本。当前连接后端的页面改为有序 defer，脚本并行下载、按依赖顺序执行；静态原型原入口不受影响。
- 公开脚本、CSS、字体原先与私有 API 一样全部 no-store/no-transform。现在冻结 release 的 Git SHA 加入公开资源 URL；版本匹配的文件使用一年 immutable 浏览器 HTTP 缓存，HTML 和无版本地址仍从网络读取/校验；变更提交会生成新 URL。字体 CSS 内部 font URL 同步带版本，不把旧字体无限复用。
- 无版本公开资产提供 ETag/304；错误版本不能获得 immutable。SW 脚本仍 no-store；现有网络直通 SW 没有新增 Cache API，不写入离线聊天库。
- 静态文件不再使用 no-transform，以允许 Cloudflare 文本压缩。API/SSE 继续 no-store/no-transform，不改变流式传输。
- 进入设置不再全量读取伙伴、会话和工具；相关实际管理页面仍读取服务端配置。每个伙伴的配置/会话两个独立读请求并行；伙伴之间保持顺序，避免改变共享目录行为。基础信息仅预取当前提供商模型，切换提供商时已有逻辑按需读取。
- 登录页移除已失效的“正式域名尚未切换”文字。

公开缓存白名单不含 API、附件、私人头像、会话、账号及认证响应。模型与工具权限仍由服务端执行，不使用缓存决定授权。没有修改数据库或真实记忆，也没有模型请求。

## 验证

- `node --test ui/diary/cache.test.mjs` 通过：版本缓存、ETag/304、错误版本回退、字体版本化、Worker no-store，以及 API/附件/头像/生成事件不会因版本参数变成公开缓存。
- `node ui/diary/startup.test.mjs` 通过：模拟慢读时显示阶段；503 进入重试页；草稿保留；点击重试后进入小屋；零模型请求、零浏览器异常。
- `node ui/diary/browser.test.mjs`：124 项通过、零浏览器异常，包括新增“设置无全量重读”“不等待无关提供商模型列表”，及既有流式、停止、编辑重生成、恢复与安装检查。
- lint、typecheck、build 通过。浏览器测试使用隔离的本机虚构后端，不访问正式聊天。

修改前服务器侧一次采样：正式域名 root TTFB 164ms，app.js 187ms，字体 CSS 116ms；备用入口分别 428/199/273ms。只是单次服务器网络采样，不能据此称正式域名比备用入口始终更快，不能代替手机测速。公开脚本 app.js 约 97KB、字体 CSS 约 105KB，原 no-transform 禁止边缘压缩，是明确可改善的传输开销。

静态压缩规则参考 [Cloudflare 官方内容压缩说明](https://developers.cloudflare.com/speed/optimization/content/compression/)。

## 人工验收与限制

更新后刷新正式网页；PWA 完全关闭后重新打开。首次新版本仍需下载，之后相同版本可复用静态缓存。检查开屏阶段、切页和伙伴基础信息，确认聊天及草稿仍正常。不需要清站点数据或卸载应用。

这不是完整离线应用：启动仍要联网认证和读取真实配置。较多伙伴、很长的历史分页或手机到 Cloudflare 的高延迟仍可能慢。此次修复不把权限/聊天写入本地离线缓存；不伪称已在用户 vivo 真机上复现或验收。

## 实际部署与公开入口验证

代码提交 `ff3b5507d202c9b43f14c3eb77339929d377eacd`，分支 `codex/yanlan-navigation-performance` 已推送。只切换并重启 `yanlan-paper-ui-review.service`，前端上一版本 `b70267bc09c1032bb7120fde1a7e1bb93de5b474` 与新目录中的 `previous-frontend-unit.txt` 保留用于回退；后端、Worker、数据库、域名和其他项目均未修改。

正式域名实测：版本 app.js gzip 下载 27,156 字节，版本字体 CSS gzip 30,785 字节，均返回 `public, max-age=31536000, immutable`；Worker 仍 no-store/no-transform；带相同 rev 参数访问 conversations 返回 401、no-store/no-transform、无 ETag。相关 Yanlan 与 RikkaHub 服务均 active。

干净的服务器侧 Chromium 手机尺寸窗口实测正式域名登录页：首次 38 项公开资源合计 transferSize 923,576 字节、DOMContentLoaded 550ms；同窗口正常刷新后 38 项均从浏览器缓存读取、transferSize 合计 0、DOMContentLoaded 162ms，两次均无浏览器异常。此统计不包含根 HTML/API 流量，也不是用户手机的实测结果，不能将 162ms 宣称为所有设备的打开速度。没有登录真实账号或调用模型。
