# 设计参考来源（仅作方法借鉴，不直接复制代码）

以下为公开项目与规范的原始链接。Yanlan 自己的设计语言是第一优先级；外部 Skill 若与既有界面冲突，以现有产品和当前用户明确要求为准。不要在仓库里整包安装，也不要逐字复制受许可保护的 Skill 内容。

1. **Anthropic Frontend Design** — https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md
   学习：先确立设计意图、避免“AI 模板感”、 typography / layout 的一致选择、克制动画、完成后截图自评。不要照搬其默认视觉风格。

2. **Vercel Web Interface Guidelines** — https://github.com/vercel-labs/web-interface-guidelines
   学习：状态反馈、可点击热区、焦点/键盘管理、表单、响应式、安全的异步交互、网站审查清单。需核对最新版。

3. **mblode UI Animation skill** — https://github.com/mblode/agent-skills/blob/main/skills/ui-animation/SKILL.md
   学习：动效目的、可以打断的过渡、空间连续性、触控反馈、动效预算。只吸收原则，不强制使用其某种动画框架。

4. **UI UX Pro Max skill** — https://github.com/nextlevelbuilder/ui-ux-pro-max-skill
   学习：视觉系统资料检索、可访问性、字体/布局适配、跨端检查。目录规模很大，只按具体问题查找，不让其自动替 Yanlan 换风格。

5. **W3C WCAG 2.2** — https://www.w3.org/TR/WCAG22/
   学习：可见焦点、输入目标、颜色对比、拖拽替代、减少动态干扰等。请区分合规的最低要求与本项目更高的舒适度目标。

6. **Material Motion（概念参考）** — https://m1.material.io/motion/duration-easing.html
   学习：动画时长与距离、进入和退出曲线。不是要求 Yanlan 变成 Material Design。

实践原则：从原则推导出 Yanlan 自己的规范；如果没有网络，不阻断实现，本 Skill 的本地规则可以独立工作。不要依赖外部链接在每个任务都能成功访问。
