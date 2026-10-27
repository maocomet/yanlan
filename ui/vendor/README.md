# Gate 5 本地前端依赖

这些文件由对应 npm 包的固定版本中原样提取（字体 CSS 仅机械移除了未随包提交的 `.woff` 回退引用），浏览器运行时不访问 CDN。

| 组件 | 固定版本 | 本地用途 | 许可证 |
|---|---:|---|---|
| markdown-it | 14.1.0 | 安全 Markdown 解析（`html: false`） | MIT |
| markdown-it-task-lists | 2.1.1 | 任务列表 | ISC |
| DOMPurify | 3.2.6 | 最终 HTML 净化 | Apache-2.0 OR MPL-2.0 |
| KaTeX（含 auto-render、mhchem） | 0.16.22 | 数学与化学公式 | MIT |
| @highlightjs/cdn-assets | 11.11.1 | 代码高亮浏览器构建 | BSD-3-Clause |
| Lucide | 0.383.0 | 保留现有界面图标 | ISC |
| lxgw-wenkai-webfont | 1.7.0 | 霞鹜文楷 400，本地中文子集 | OFL-1.1 |
| @fontsource/ma-shan-zheng | 5.2.5 | 马善政楷书 400，本地 WOFF2 子集 | OFL-1.1 |
| @fontsource/zcool-kuaile | 5.2.5 | 站酷快乐体 400，本地 WOFF2 子集 | OFL-1.1 |

完整许可证文本位于 [`licenses/`](licenses/)。本实现未复制或改写 RikkaHub 的 AGPL 源码。
