// pets.js — Codex + Clawd 小宠物，PWA / Capacitor 通用
// 用法：把整个 demo/ 文件夹拷进你的项目，路径保持相对路径，
// PWA 放 public/，Capacitor 放 www/，都不用改代码，不用装插件。
// 原理很简单：GIF 本身就会循环播，JS 只负责换 src，
// 一次性动作播完就自动回 idle。GIF 在 Android WebView 里一样能播。

const PETS = {
  codex: {
    base: 'assets/codex/',
    idle: 'idle.gif',
    // 动作名 -> 文件；时长不用在 JS 里写，GIF 里已经带了官方时长
    actions: {
      idle: 'idle.gif',
      'running-right': 'running-right.gif',
      'running-left': 'running-left.gif',
      waving: 'waving.gif',
      jumping: 'jumping.gif',
      failed: 'failed.gif',
      waiting: 'waiting.gif',
      running: 'running.gif',
      review: 'review.gif',
    },
    // 一次性动作播多久后回 idle（约等于 GIF 播 3 遍，Codex 官方就是播 3 遍回 idle）
    onceMs: { waving: 2200, jumping: 2800, failed: 3800, review: 3600, waiting: 3600 },
  },
  clawd: {
    base: 'assets/clawd/',
    idle: 'clawd.svg',
    actions: {
      idle: 'clawd.svg',
      waving: 'Clawd-Waving.gif',
      jumping: 'Clawd-Jumping.gif',
      'jumping-happy': 'Clawd-JumpingHappy.gif',
      dancing: 'Clawd-Dancing.gif',
      lurking: 'Clawd-Lurking.gif',
      'racing-car': 'Clawd-RacingCar.gif',
    },
    onceMs: { waving: 1800, jumping: 2200, 'jumping-happy': 2200, dancing: 4000, lurking: 7000, 'racing-car': 5000 },
  },
};

class PetPlayer {
  constructor(imgEl, petName) {
    this.img = imgEl;
    this.pet = PETS[petName];
    this.petName = petName;
    this.timer = null;
    this.play('idle');
    // 点一下就戳一下：Codex 跳一下，Clawd 开心地跳一下
    this.img.addEventListener('click', () => {
      this.play(this.petName === 'codex' ? 'jumping' : 'jumping-happy');
    });
  }
  play(action) {
    const file = this.pet.actions[action] || this.pet.idle;
    // 换 src 前加个时间戳以外的办法：先清掉再设，GIF 才能从头播
    this.img.src = this.pet.base + file;
    this.img.dataset.action = action;
    clearTimeout(this.timer);
    const once = this.pet.onceMs[action];
    if (once) {
      this.timer = setTimeout(() => this.play('idle'), once);
    }
  }
}

// 页面上所有带 [data-pet] 的 <img> 自动接管
document.addEventListener('DOMContentLoaded', () => {
  const players = {};
  document.querySelectorAll('[data-pet]').forEach((img) => {
    players[img.dataset.pet] = new PetPlayer(img, img.dataset.pet);
  });
  // 按钮：data-play="codex:waving" 这种写法
  document.querySelectorAll('[data-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [pet, action] = btn.dataset.play.split(':');
      players[pet] && players[pet].play(action);
    });
  });
  window.__pets = players;
});
