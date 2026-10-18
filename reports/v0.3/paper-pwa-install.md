# 手绘图标与 PWA 安装入口

本轮仅修改当前正式使用的纸页前端。图标为独立绘制 SVG：纸白背景、灰色细线小屋、浅绿门、暖黄窗灯与月亮；使用 Chromium 按 SVG 渲染出 192/512 PNG，兼顾普通及 maskable 图标安全区域。没有复制其他产品素材或引入 UI 框架。

## 改动

- `ui/diary/pwa/`：根路径 manifest、图标、安装事件与网络直通 Service Worker。`start_url`/`scope` 都为 `/`，不会打开旧 `/app/` 前端或独立示例页。
- `ui/diary/serve.mjs`：仅对当前连接后端的页面加入 manifest、Apple touch icon、安装脚本和新 favicon；移除验收横幅 HTML；固定白名单提供 PWA 文件及正确 MIME，Worker 允许根 scope。
- `ui/diary/live.js`：应用信息展示图标与安装按钮，删除已经过时的验收文案；不改变静态原型的说明。
- `ui/diary/live.css`：轻量无边框安装按钮，移除横幅后补齐主页面与聊天的可用高度。
- `ui/diary/browser.test.mjs`：补充 manifest、PNG、根 scope、安装确认/取消/回退/已安装状态及布局检查。自由移动 Spark 使用确定的测试停靠位置，避免偶然遮住版本切换按钮；未关闭 Spark、未强制穿透点击。

## 行为与边界

Chromium 收到真实 `beforeinstallprompt` 后，用户点击才调用一次原生 prompt；串行门禁避免重复操作。取消、错误均恢复按钮；`appinstalled` 或 standalone 状态显示已安装。没有可用事件时提供浏览器菜单说明；iOS 提供 Safari 分享→添加到主屏幕说明，不假装网站可以强制弹出 iOS 安装窗口。

Service Worker 不调用 Cache API，不保存离线聊天、附件、账号或请求，不替换流式网络处理；因此不承诺离线聊天或后台自动唤醒。未改变数据库、模型协议、Worker 或权限。旧 `/app/` PWA 身份和旧 scope 不迁移、不删除；若曾安装旧入口，需要用户单独确认其是否仍在使用。

安装行为参考 [MDN 安装条件与浏览器差异](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)、[安装事件与单次 prompt](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeinstallprompt_event)。

## 验收

已通过 `npm run lint`、`npm run typecheck`、`npm run build`；`node ui/diary/browser.test.mjs` 最终 122 项检查全部通过，浏览器异常为零。测试使用本机独立假后端和虚构数据，不访问正式数据库或模型。新增检查包括真实浏览器 Worker 根 scope 注册、安装事件模拟、图标路由及 320/390/1280px 布局。

在正式域名刷新后进入「设置→应用信息」，确认顶部验收横幅消失，安装图标与小屋主题一致。Android Chrome/桌面 Chrome 或 Edge 点击安装并确认，退出后从桌面打开，检查是否进入当前新版并可继续登录聊天。iPhone Safari 按提示添加到主屏幕。检查取消安装、已有安装状态及刷新后的入口。

自动化仅模拟安装事件，不等同于手机 OS 实际安装；真实桌面图标、iOS 添加流程、浏览器是否主动发出安装事件仍需人工验收。未执行模型请求。

## 部署与回退

实现提交 `b70267bc09c1032bb7120fde1a7e1bb93de5b474` 已推送 `codex/yanlan-paper-pwa`。仅通过已有更新脚本重启 `yanlan-paper-ui-review.service`，冻结目录同提交 SHA；后端仍运行此前版本，数据库、Worker、隧道和 DNS 未修改。

正式 `https://yanlan.maomao.im` 首页、live.js、manifest、安装脚本、Worker 与两个 PNG 均 HTTP 200；PNG 校验和与提交文件相同，首页无验收横幅、manifest 指向 `/`，未登录访问 conversations 仍 HTTP 401。CC 后端/Worker/前端和 RikkaHub Gateway/Worker 均 active。此验证未登录真实账号，也未执行聊天或模型调用。

上一前端冻结版本 `565873e42ca6a716fe168bf2aeec5f2257c85d25` 保留。回退时恢复新冻结目录中的 `previous-frontend-unit.txt` 至原前端 unit，daemon-reload 后仅重启该前端。已安装客户端仍可能保留根 Worker，但本版 Worker 无缓存/响应拦截，不会强制保留旧资源；必要时单独审查它的注销，不能清空站点数据导致用户草稿丢失。
