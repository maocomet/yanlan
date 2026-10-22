# 檐岚开屏动画（给 Codex 的接入说明）

一段约 2.5 秒的开屏：纸面背景上淡雾飘过，一笔画出飞檐，檐角风铃晃动，一只淡芒果色小猫从屋檐后探头、眨眼，檐上亮起一颗芥末黄小星，然后整屏淡出，露出首页（“猫猫，你回来啦。”那一页）。

## 行为要求

- 只在应用**冷启动**时播放；同一会话内（sessionStorage 标记 `yl-splash`）不重复播放。
- 点击任意位置立即跳过。
- 系统开启「减少动态效果」（`prefers-reduced-motion: reduce`）时显示静态画面，约 0.7 秒后淡出。
- 播放结束后元素从 DOM 移除，不影响后续页面交互。
- 全部为纯 CSS + 内联 SVG + 原生 JS，无外部依赖、无图片资源。
- 选择器全部以 `#yl-splash` 开头，`@keyframes` 以 `yl-` 开头，不会与现有样式冲突。
- `z-index: 600`，需高于首页及任何锁屏 / 会话层；若现有层级更高请相应调整。
- 已适配刘海 / 底部安全区（`env(safe-area-inset-*)`）。

## 接入步骤

1. 把下面的 **CSS** 放进主页面的样式表（或 `<style>`）。
2. 把下面的 **HTML** 放在主页面 `<body>` 的最前面（越早出现在 DOM 里越好，避免首页先闪一下）。
3. 把下面的 **JS** 放进主脚本，并在页面初始化时调用一次 `ylSplash()`（`DOMContentLoaded` 或现有 init 函数开头即可）。
4. 若首页背景色不是 `#f5f4f0`，把 CSS 里 `--paper` 改成首页实际背景色，保证淡出时无缝衔接。
5. 若是安卓客户端里的 WebView 页面，同样适用；若安卓端是原生界面，请保留这里的动画时间线和配色，用原生动画复刻。

## 配色（与当前纸面风格一致）

| 变量 | 值 | 用途 |
|---|---|---|
| `--paper` | `#f5f4f0` | 背景（米白纸底） |
| `--ink` | `#6b6b66` | 屋檐、猫猫描边 |
| `--ink-l` | `#c9c8c1` | 细辅助线、风铃线 |
| `--mustard` | `#d3b46c` | 星星（与首页月亮同色） |
| `--coral` | `#e2785c` | 风铃铃铛、腮红（与墙上星芒同色） |
| `--cat` | `#efdfb4` | 猫猫填充（淡芒果色） |

## 时间线

| 时间 | 动作 |
|---|---|
| 0 – 3.0s | 三团淡雾从两侧飘过 |
| 0.15 – 1.15s | 飞檐一笔画出 |
| 0.45 – 1.45s | 下方细线画出 |
| 0.9s | 风铃出现并摆动两次 |
| 1.0 – 1.6s | 猫猫从屋檐后弹性探头 |
| 1.35 – 2.25s | 星星旋转放大亮起 |
| 1.9s | 猫猫眨眼 |
| 2.5s | 整屏 0.5s 淡出并移除 |

## CSS

```css
/* ════════ 檐岚开屏动画 CSS ════════
   配色照着现在的“纸面”风格：米白纸底、灰色细线、淡芥末黄、一点珊瑚橘 */
#yl-splash{
  --paper:#f5f4f0; --ink:#6b6b66; --ink-l:#c9c8c1; --mustard:#d3b46c; --coral:#e2785c; --cat:#efdfb4;
  position:fixed;inset:0;z-index:600;display:flex;align-items:center;justify-content:center;
  padding:calc(24px + env(safe-area-inset-top,0px)) 16px calc(24px + env(safe-area-inset-bottom,0px));
  background:var(--paper);overflow:hidden;cursor:pointer;
  transition:opacity .5s ease,visibility .5s ease;-webkit-tap-highlight-color:transparent
}
#yl-splash.yl-out{opacity:0;visibility:hidden;pointer-events:none}

/* 岚：纸上淡淡飘过的雾 */
#yl-splash .yl-fog{position:absolute;border-radius:50%;filter:blur(30px);opacity:0;animation:yl-fog 3s ease-in-out forwards}
#yl-splash .yl-fog.f1{width:70vmax;height:22vmax;left:-30vmax;top:36%;background:#e9e7df;--o:.9}
#yl-splash .yl-fog.f2{width:56vmax;height:18vmax;right:-26vmax;top:50%;background:#efe6d2;--o:.6;animation-delay:.15s;animation-direction:reverse}
#yl-splash .yl-fog.f3{width:48vmax;height:14vmax;left:-20vmax;top:58%;background:#e3e9e0;--o:.5;animation-delay:.3s}
@keyframes yl-fog{0%{opacity:0;transform:translateX(0)}30%{opacity:var(--o)}100%{opacity:calc(var(--o) * .4);transform:translateX(22vmax)}}

#yl-splash .yl-scene{position:relative;width:min(78vw,340px);aspect-ratio:320/130}
#yl-splash svg{width:100%;height:100%;overflow:visible}

/* 檐：灰色细线，一笔画出来 */
#yl-splash .yl-eave{fill:none;stroke:var(--ink);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:420;stroke-dashoffset:420;animation:yl-draw 1s cubic-bezier(.55,.1,.3,1) .15s forwards}
#yl-splash .yl-eave.thin{stroke:var(--ink-l);stroke-width:1.2;animation-delay:.45s}
@keyframes yl-draw{to{stroke-dashoffset:0}}

/* 风铃 */
#yl-splash .yl-chime{transform-origin:262px 76px;opacity:0;animation:yl-in .3s ease .9s forwards,yl-sway 1.6s ease-in-out .9s 2}
#yl-splash .yl-chime line{stroke:var(--ink-l);stroke-width:1}
#yl-splash .yl-chime circle{fill:var(--coral)}
@keyframes yl-sway{0%,100%{transform:rotate(0)}30%{transform:rotate(9deg)}70%{transform:rotate(-6deg)}}

/* 猫猫探头 */
#yl-splash .yl-cat{transform:translateY(30px);animation:yl-peek .6s cubic-bezier(.3,1.4,.5,1) 1s forwards}
#yl-splash .yl-cat .body{fill:var(--cat);stroke:var(--ink);stroke-width:1.6;stroke-linejoin:round}
#yl-splash .yl-cat .eye{fill:var(--ink);transform-box:fill-box;transform-origin:center;animation:yl-blink .22s ease 1.9s 1}
#yl-splash .yl-cat .blush{fill:var(--coral);opacity:.35}
#yl-splash .yl-cat .mouth{fill:none;stroke:var(--ink);stroke-width:1.4;stroke-linecap:round}
@keyframes yl-peek{to{transform:translateY(0)}}
@keyframes yl-blink{50%{transform:scaleY(.1)}}

/* 星：芥末黄，像屋里那个月亮的颜色 */
#yl-splash .yl-star{fill:none;stroke:var(--mustard);stroke-width:1.6;stroke-linejoin:round;transform-box:fill-box;transform-origin:center;opacity:0;animation:yl-twinkle .9s ease 1.35s forwards}
@keyframes yl-twinkle{0%{opacity:0;transform:scale(.2) rotate(-40deg)}60%{opacity:1;transform:scale(1.2) rotate(8deg)}100%{opacity:1;transform:scale(1) rotate(0)}}
@keyframes yl-in{to{opacity:1}}

@media (prefers-reduced-motion: reduce){
  #yl-splash *{animation:none!important}
  #yl-splash .yl-eave{stroke-dashoffset:0}
  #yl-splash .yl-cat{transform:none}
  #yl-splash .yl-chime,#yl-splash .yl-star{opacity:1}
  #yl-splash .yl-fog{opacity:.4}
}
```

## HTML

```html
<div id="yl-splash" role="img" aria-label="檐岚启动中">
  <div class="yl-fog f1"></div><div class="yl-fog f2"></div><div class="yl-fog f3"></div>
  <div class="yl-scene">
    <svg viewBox="0 0 320 130" aria-hidden="true">
      <defs><clipPath id="yl-above-eave"><rect x="0" y="-60" width="320" height="133"/></clipPath></defs>
      <path class="yl-star" d="M226 8 L229 18 L239 21 L229 24 L226 34 L223 24 L213 21 L223 18 Z"/>
      <g clip-path="url(#yl-above-eave)">
        <g class="yl-cat">
          <path class="body" d="M140 76 L140 52 L146 36 L155 47 Q160 45 165 47 L174 36 L180 52 L180 76 Z"/>
          <ellipse class="eye" cx="152" cy="58" rx="2.2" ry="3"/>
          <ellipse class="eye" cx="168" cy="58" rx="2.2" ry="3"/>
          <ellipse class="blush" cx="146.5" cy="65" rx="3.2" ry="1.8"/>
          <ellipse class="blush" cx="173.5" cy="65" rx="3.2" ry="1.8"/>
          <path class="mouth" d="M157 64 Q160 67 163 64"/>
        </g>
      </g>
      <path class="yl-eave" d="M14 50 Q30 68 72 72 L248 72 Q290 68 306 50"/>
      <path class="yl-eave thin" d="M60 80 L260 80"/>
      <g class="yl-chime"><line x1="262" y1="76" x2="262" y2="96"/><circle cx="262" cy="100" r="3.5"/></g>
    </svg>
  </div>
</div>
```

## JS

```js
function ylSplash(){
  var el=document.getElementById('yl-splash');if(!el)return;
  var seen=false;try{seen=sessionStorage.getItem('yl-splash')==='1'}catch(e){}
  if(seen){el.remove();return}            // 同一次打开只放一遍
  try{sessionStorage.setItem('yl-splash','1')}catch(e){}
  var reduce=false;try{reduce=matchMedia('(prefers-reduced-motion: reduce)').matches}catch(e){}
  var timer=setTimeout(done,reduce?700:2500);
  function done(){clearTimeout(timer);el.classList.add('yl-out');setTimeout(function(){el.remove()},520)}
  el.addEventListener('click',done);       // 点一下就跳过
}

// 页面初始化时调用一次：
// ylSplash();
```
