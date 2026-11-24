# Codex 蓝色小宠物 + Clawd —— 原素材包（私人用）

maomao 要把这两个小家伙做几个动作，放进自己私人用的 app 里。这是小团子找到的原代码 / 原图，全部已经下载、验证、切好帧了。

**重要：这两个形象分别是 OpenAI 和 Anthropic 的商标 / 版权美术，只能私人用，不要公开传播、不要拿去商用、不要放进公开仓库。**

## 1. OpenAI Codex（蓝色的那只）

它根本没有 SVG 原图。官方的原图是一张 WebP 精灵图（spritesheet），不是矢量图。

- 原图：`codex-spritesheet-v4.webp` —— 1536 × 1872，868 KB
  - 来源：OpenAI 官方 CDN，`https://persistent.oaistatic.com/codex/pets/v1/codex-spritesheet-v4.webp`
  - 这个地址不是我猜的，是 Codex 开源仓库里的原代码写死的：
    - `codex-source/catalog.rs` —— 内置宠物目录，`codex` 这一只就是 `codex-spritesheet-v4.webp`，描述是 “The original Codex companion”
    - `codex-source/asset_pack.rs` —— 写明了内置宠物不随仓库带图，第一次用时从上面那个 CDN 下载、校验尺寸、装进 `CODEX_HOME/cache/tui-pets/v1/assets/`
    - `codex-source/model.rs` —— 动画定义
  - 原仓库：`https://github.com/openai/codex`，路径 `codex-rs/tui/src/pets/`

- 格式：8 列 × 9 行，每格 192 × 208 px
- 9 个动作（行号 / 帧数 / 每帧时长，来自 `model.rs` 的 `default_animations()`）：
  - Row 0 `idle`：6 帧，1680, 660, 660, 840, 840, 1920 ms
  - Row 1 `running-right`：8 帧，120 ms，最后一帧 220 ms
  - Row 2 `running-left`：8 帧，120 ms，最后一帧 220 ms
  - Row 3 `waving`：4 帧，140 ms，最后一帧 280 ms
  - Row 4 `jumping`：5 帧，140 ms，最后一帧 280 ms
  - Row 5 `failed`：8 帧，140 ms，最后一帧 240 ms
  - Row 6 `waiting`：6 帧，150 ms，最后一帧 260 ms
  - Row 7 `running`：6 帧，120 ms，最后一帧 220 ms
  - Row 8 `review`：6 帧，150 ms，最后一帧 280 ms

- 切好的帧在 `codex-frames/`：
  - 每个动作一个文件夹，`frame-0.png` …，每张 192 × 208，透明底
  - 每个动作还有一个直接能播的 `codex-frames/<动作>.gif`，时长已经按上面那张表填好了
  - `codex-frames/manifest.json` 是动作清单

- 想在你自己的 app 里直接用这张原图：按 `codex-source/pet.json` 的格式，`pet.json` + `spritesheet.webp` 放一个文件夹就行，Codex 官方就是这么认的。

## 2. Claude Clawd（橙色的那只）

Clawd 有两种原形态，别搞混：

### A. 终端里的 ASCII 版（原代码）
- `clawd-code/Clawd.tsx` —— Claude Code 里渲染 Clawd 的原组件，239 行
  - 来源是 Claude Code 的镜像 fork `leoyin1127/cc`，`src/components/LogoV2/Clawd.tsx`（Anthropic 官方仓库的 raw 直链当时 404，用镜像 fork 拿到的同一份文件）
  - 4 种姿势：`default` / `arms-up` / `look-left` / `look-right`
  - 它不是画出来的图，是用 Unicode 方块字拼的：眼睛 `▛███▜`，手臂 `▝▜` / `▛▘`，9 列宽
  - 想在 app 里复刻这个味道，直接抄这份 `Clawd.tsx` 的字符画最原汁原味

### B. 官网的 GIF / SVG 版（原图）
- 在 `clawd-official/`，都是从 `https://claude.ai` 直接下载的，下载方法来自开源项目 `ItzSkyeYT/clawd-pet` 的 `tools/fetch_official.py`：
  - `clawd.svg` —— **这就是你要的原 SVG**，66 × 52，322 字节，橙色 `#D97757` 的身体 + 两个黑色眼睛，就是 Clawd 的 logo 本体
  - `clawd-guest-pass.svg` —— 另一个官方 SVG
  - `Clawd-Waving.gif` —— 挥手，17 帧，2750 × 1850
  - `Clawd-Jumping.gif` —— 跳，21 帧
  - `Clawd-JumpingHappy.gif` —— 开心地跳，21 帧
  - `Clawd-Dancing.gif` —— 跳舞，20 帧
  - `Clawd-Lurking.gif` —— 潜伏/探头，67 帧，1189 × 800
  - `Clawd-RacingCar.gif` —— 开赛车，48 帧，1189 × 800
- 切好的帧在 `clawd-frames/`，每个 GIF 一个文件夹，`frame-*.png`，`manifest.json` 里有帧数和尺寸
- 另外还有一份逐像素描摹的数据：`clawd-code/clawd-traced.json`
  - 来自 `ItzSkyeYT/clawd-pet` 的 `sprites/clawd.json`，是把官方 GIF 一帧一帧描出来的调色板 + 动画帧 + 时间点，做 app 动画可以直接读它
  - 注意：那份数据里的美术仍归 Anthropic 所有，代码是 MIT

### 没拿到的两个
- `Clawd-CrabWalking.gif` 和 `Clawd-Cloud-once.gif` / `Clawd-Cloud-still.png`：现在那几个地址返回的是 claude.ai 的网页 HTML，不是图片了，应该是官方下掉了，验证过 Content-Type 是 `text/html`，所以没放进来，别再去那个旧地址找了。

## 怎么放进你的 app

- 最省事：Codex 直接用 `codex-frames/<动作>.gif`，Clawd 直接用 `clawd-official/*.gif`，或者用切好的 PNG 帧自己按 `manifest.json` 里的时长播
- 想要矢量 / 能任意缩放：Clawd 用 `clawd-official/clawd.svg`；Codex 没有官方 SVG，别拿网上随便找的蓝色机器人冒充原图
- 想要终端那种像素感：Clawd 用 `clawd-code/Clawd.tsx` 的字符画，或者读 `clawd-code/clawd-traced.json` 按 24×16 的格子画

## 文件清单

```
codex-clawd/
  README.md                         本文件
  codex-spritesheet-v4.webp         Codex 蓝色原图，1536×1872
  codex-source/catalog.rs           Codex 原代码：内置宠物目录
  codex-source/asset_pack.rs        Codex 原代码：从 CDN 下载、校验
  codex-source/model.rs             Codex 原代码：9 个动画的定义
  codex-source/pet.json             Codex 宠物包的清单格式
  codex-frames/                     Codex 9 个动作的 PNG 帧 + GIF + manifest.json
  clawd-official/                   Clawd 官方 GIF + clawd.svg + clawd-guest-pass.svg
  clawd-code/Clawd.tsx              Clawd 终端版原组件（镜像 fork）
  clawd-code/clawd-traced.json      Clawd 官方 GIF 的逐像素描摹数据
  clawd-frames/                     Clawd 6 个 GIF 的 PNG 帧 + manifest.json
```

做的时候如果卡在某个动作的帧数、时长，或者想让我帮你把这几个动作拼成一个小 demo，先告诉我你 app 是什么平台（网页 / iOS / Android / 桌面），我就按那个平台给你拼。
