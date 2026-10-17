# 檐岚 · 精致手绘日记本 v1 独立原型

这是一套可操作的视觉与导航原型，全部使用虚构内容。正式 UI、数据库、记忆召回、Provider、MCP、Claude P 代码和服务均未修改。浏览器数据只写入 `yanlan.diary.prototype.v1`；没有 API 请求，没有真实模型请求，没有 Service Worker，不读取正式应用数据。

## 设计选择

- 灰白纸张 `#f5f5f2`、深灰钢笔 `#393d42`、灰绿 `#dfe8df`、雾蓝 `#e3e9ef`、淡玫瑰 `#f0e3e4`、少量淡金 `#c5a661`。避免奶油黄、大面积夜空渐变和后台卡片网格。
- 复用项目的霞鹜文楷字体与 Spark 动画资源；桌面聊天采用日记页边注，手机去掉边注，优先留给正文与输入框。
- 手绘感集中在原创 SVG 窗边书桌、小猫与月亮，以及少量不规则头像线和文字标注；按钮无外围边框。列表分隔线只用于信息层级。
- 默认恢复上次示例聊天；无常驻四栏底部导航。左上会话入口、伙伴名称入口、右上统一导航弹层。全局连接与伙伴权限分开，记忆属于伙伴。

使用用户选定的指导：

- A1 [Anthropic frontend-design](https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md)：产品定位、视觉语言和排版。
- B1 [Line Interior](https://github.com/MengTo/Skills/blob/main/agent-skills/illustration/illustration-line-interior/SKILL.md)：留白、细线室内插画；本原型按用户要求改为深灰线，自绘无人物小屋，没有复制示例插画或工具包源码。
- C1 [animate](https://github.com/emilkowalski/skills/blob/main/skills/animate/SKILL.md)：高频导航不额外演出；按钮反馈 120ms；原生 dialog 弹层进入 240ms、退出 180ms，使用指定缓动。
- C2 [ui-animation](https://github.com/nexu-io/open-design/blob/main/skills/ui-animation/SKILL.md)：展开/收起与状态变化保持成对、反馈接近操作来源。本轮没有参考录屏，没有声称测得录屏时长或弹簧参数。
- C3 [animation-performance](https://github.com/emilkowalski/skills/blob/main/skills/animation-performance/SKILL.md)：主要运动只涉及 transform/opacity，无 transition:all，无全页漂浮动效；实际手机性能待人工体验。
- D2 [Rough Notation](https://roughnotation.com/)：实际使用 0.5.1，仅标题下划线；不自动标注用户聊天正文。依赖与 MIT 许可证位于 vendor/，未修改项目 package/lock。

技能仅在临时目录阅读，没有安装全局技能或 hooks。原生 dialog 提供模态、焦点限制、Escape 与焦点返回，无新 UI 框架。

## 可体验路径

1. 默认聊天：模拟发送/停止、预置公开摘要展开、示例附件、Spark、草稿和上次会话恢复。
2. 会话：最近/归档、新会话选择伙伴、重命名、归档，伙伴快捷入口可筛选会话。
3. 伙伴：列表、资料弹层、提示词、默认模型、记忆开关、本地与 MCP 权限。修改仅绑定当前示例伙伴。
4. 记忆：星空/天空/海洋入口、独立亲密偏好与具体事件、读取规则光点、文字双击/显式编辑、观点修订原因、人物与事件。
5. 设置：共享模型连接与 MCP 连接；多组请求头展示，示例敏感值保存后清空、不持久化、不发送。
6. 小屋：插画、继续聊天、少量伙伴快捷入口，没有重复的完整列表。

## 真实边界与待完善项

- 本原型的本地保存、模拟流式和权限开关只用于设计验收，不能证明正式模型、召回、工具执行或加密已验证。
- 账号安全、图库上传、安装更新只呈现页面归属与说明，未接入真实接口；模型能力、完整高级字段、工具目录均需将来复用正式实现。
- 会话临时模型覆盖未实现；仅演示伙伴默认设置。Provider/Claude P 的真实可用性明确为未验证。
- 原型中的人物卡片用资料/事件标签切换，未实现完整右滑手势；所有记忆都为虚构，不对底层记忆结构提出变更。
- 原型编辑弹层的复杂草稿保护、完整历史消息与长内容压力、触屏软键盘/安全区、真实 iOS/Safari 和中端手机性能仍待后续验证。
- “时钟”是明确标注的示例工具，不声称正式 Yanlan 已有该工具。正式接线应按实际工具目录呈现。
- 不部署到正式域名，不修改现有 Yanlan 验收实例或其他项目服务。独立预览使用临时隧道，地址可能变化；原型进程设七天上限。

## 本地运行与验证

在项目根目录：

```sh
node prototypes/diary-v1/serve.mjs
# 浏览器打开 http://127.0.0.1:4517
```

服务器只监听 loopback，只允许明确列出的原型资源及已有字体/Spark文件，拒绝其他路径与写请求；CSP connect-src none 阻止原型连接后端。

浏览器测试使用项目现有临时 Chromium 环境：

```sh
FONTCONFIG_FILE=/tmp/yanlan-v03-fontconfig.xml \
LD_LIBRARY_PATH=/tmp/yanlan-v03-browser-libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_BROWSERS_PATH=/tmp/yanlan-v03-browsers \
node prototypes/diary-v1/browser.test.mjs
```

2026-10-17：最终浏览器检查 **36/36 通过**，没有页面 JS 错误，没有正式 API 或外部请求。覆盖发送/停止、摘要、草稿、伙伴隔离、MCP 选择保留、记忆条目隔离、敏感示例值不落盘、320/390/768/1280 宽度、小屏聊天控件、标注重排、减少动态效果、原生 dialog 焦点恢复，以及只读服务器路径/请求限制。项目 `npm run lint` 通过；本轮没有后端改动，不以运行正式数据库测试作为原型验收。

日志：`/tmp/yanlan-diary-browser-delivery.log`、`/tmp/yanlan-diary-project-lint.log`。截图均为虚构数据，位于 screenshots/。公网预览地址在后续交付记录补充。

## 交付记录

- 原型地址：**https://rings-pink-lie-suited.trycloudflare.com/**，无需登录。默认进入示例聊天，右上角 `···` 打开导航。
- 代码提交：`6401654`；独立分支 `codex/yanlan-diary-prototype-v1`，未合并进正式 UI。
- CC 原型服务：`yanlan-diary-prototype.service`，用户 codexdev，仅 `127.0.0.1:4517`，只读文件系统、192MiB 内存上限。
- 独立临时隧道：`yanlan-diary-prototype-tunnel.service`，显式空配置，不复用正式隧道配置。两个单元为 transient，七天运行上限，不承诺整机重启后恢复；隧道重启可能改变地址。
- 公开 `/healthz` 通过；index.html、app.js、style.css、room.svg、Rough Notation 的公开字节与提交文件 SHA-256 相同。公网手机尺寸 Chromium 实际打开聊天和小屋通过，无 JS 错误。
- 原有 Yanlan 验收版 `/meta` 仍为 `88419723d6ce1c98aece5f35e58679466c1037a6`、启动时间 `2026-10-16T16:19:55.197Z`，没有重启或替换。本轮没有操作旧 Yanlan、RikkaHub Claude P、Gateway、Worker、OB 或正式域名。
- 仅退役这个原型时，停止 `yanlan-diary-prototype-tunnel.service` 和 `yanlan-diary-prototype.service` 即可。它没有数据库、迁移或正式路由变更，不需要恢复正式数据。

请优先验收纸张/字体/线条、聊天输入区域、导航与返回、伙伴配置分类、记忆卡片与动效手感。真实手机键盘、Safari、长对话和触屏手势仍需后续人工验证。确认原型后再单独安排正式 UI 接线，不能把本原型的本地状态当作正式配置实现。
