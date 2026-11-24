# PWA / Capacitor 集成说明

你说的安卓那个 C 开头的套壳，十有八九是 **Capacitor**（PWA 套壳最常用的那个，Cordova 的继任者）。如果是 Cordova，下面这套也一样能用，因为两个都只是把你的网页装进 Android WebView 里跑，GIF 在 WebView 里照样能播。

好消息：不用写原生代码，不用装插件，不用改这两个小家伙的格式。

## 直接用这个 demo

```
demo/
  index.html        演示页，点按钮换动作，点小家伙会跳
  pets.js           核心就 60 行：换 GIF src，播完回 idle
  pets.css          很小的样式
  assets/codex/     Codex 的 9 个 GIF + 原图 spritesheet
  assets/clawd/     Clawd 的 6 个 GIF + clawd.svg
```

在电脑 / 手机浏览器里直接打开 `index.html` 就能看（用本地服务器打开最稳，比如 `python3 -m http.server`，别直接双击 file://，相对路径在有些 WebView 里会怪）。

## 放进你自己的 PWA

1. 把 `assets/`、`pets.js`、`pets.css` 拷到你的项目里，比如 `public/pets/`
2. 页面里这样用：

```html
<link rel="stylesheet" href="pets/pets.css">
<img data-pet="codex" src="pets/assets/codex/idle.gif" alt="Codex">
<img data-pet="clawd" src="pets/assets/clawd/clawd.svg" alt="Clawd">
<button data-play="codex:waving">挥手</button>
<button data-play="clawd:dancing">跳舞</button>
<script src="pets/pets.js"></script>
```

3. 注意：`pets.js` 里写的是相对路径 `assets/codex/…`，所以 `pets.js` 和 `assets/` 的相对位置别打散。

## 放进 Capacitor（Android 套壳）

1. 同样把上面那几个文件放进你的 web 目录，一般是 `www/`（Vite 项目就是 `dist/` 构建完的那个）
2. `npx cap sync android`，再在 Android Studio 里跑
3. 不用装任何 Capacitor 插件，这两个就是普通图片
4. 两个坑别踩：
   - **别用绝对路径 `/assets/…`**，Capacitor 的 WebView 是 `https://localhost/`，绝对路径有时候会跑偏，用相对路径最稳
   - **别指望 Service Worker 在套壳里缓存它们**，Capacitor 里 SW 不一定能注册成功，直接把图打进安装包里（也就是放 `www/` 里）最稳，离线也能播

## 想换成更省体积的办法

现在这个 demo 用的是 GIF，最简单也最稳。如果你以后想省体积：

- Codex：别用 9 个 GIF，改用一张原图 `assets/codex/codex-spritesheet-v4.webp`，用 CSS `background-position` 按 192×208 切帧播，9 个动作都在一张图里，帧数和时长见上一级目录的 `README.md` 和 `codex-frames/manifest.json`
- Clawd：静态时用 `clawd.svg`（才 322 字节），想动的时候再换 GIF

## 版权

私人用。别公开传播、别商用、别放进公开仓库。
