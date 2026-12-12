export const memoryMarkup = `
  <main id="memory-stage" aria-labelledby="memory-title">
    <div id="memory-view" tabindex="0" role="group" aria-label="三维记忆引力场" aria-describedby="memory-instructions">
      <canvas id="memory-gl" aria-hidden="true"></canvas>
      <canvas id="memory-still" aria-hidden="true" hidden></canvas>
      <div class="physics-nodes" role="group" aria-label="当前可见光点"></div>
      <div id="memory-stick" hidden></div>
    </div>
    <header class="physics-heading" aria-label="当前位置"><h2 id="memory-title" tabindex="-1">记忆引力场</h2></header>
    <details id="memory-options"><summary>更多</summary><section></section></details>
    <button type="button" id="memory-enter" class="physics-node" aria-label="进入记忆引力场" hidden><span>记忆</span></button>
    <p id="memory-function-formula" hidden><i>y</i> = 1.1 sin 1.4<i>x</i></p>
    <svg id="memory-fan" role="group" aria-label="飞行与记忆控制" hidden></svg>
    <section id="memory-search-panel" aria-label="搜索记忆" hidden>
      <div class="memory-search-row">
        <input id="memory-query" type="search" maxlength="120" autocomplete="off" aria-label="搜索标题、正文或关键词" placeholder="标题、正文或关键词">
        <button type="button" id="memory-clear">清除</button>
      </div>
      <p id="memory-search-status" role="status"></p>
      <div id="memory-results" aria-label="搜索结果"></div>
    </section>
    <footer class="physics-footer memory-footer">
      <button type="button" id="memory-return" hidden>返回</button>
    </footer>
    <section id="memory-directory" aria-label="光点目录" hidden></section>
    <p id="memory-instructions" class="memory-sr">左下触摸移动，右侧拖动观察。键盘可用 WASD 移动、方向键观察、Q/E 升降。全貌可拖动及双指缩放。光点目录可访问记忆、设置与每日待办。</p>
    <p id="memory-notice" role="status"></p>
  </main>
`;
