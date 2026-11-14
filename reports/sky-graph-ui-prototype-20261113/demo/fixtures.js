/* Fully fictional sky-memory fixtures. Deterministic: the same size always yields the same data.
 * Shape mirrors only the fields the real sky card reads (section, title, content, keywords,
 * read_policy, appends, revisions, lifecycle_state, important, version) and the real relation
 * rows (from_memory_id, to_memory_id, kind, reason, created_at). No real user data. */
(() => {
  "use strict";
  function rng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const SECTIONS = ["DAILY", "AI_OPINIONS", "USER_OPINIONS"];
  const KINDS = ["same_topic", "continues", "revises", "split_from"];
  // 25 hand-written fictional entries (small sample used for the default view and screenshots).
  const BASE = [
    ["DAILY", "雨天借出的那把伞", "周三傍晚突然下雨，猫猫把唯一的格子伞借给了楼下的同事，自己顶着帆布包跑回家。到家后说“淋一点雨也挺好闻的”。", ["雨天", "伞"]],
    ["DAILY", "伞还回来了", "同事周五把伞还回来，伞柄上系了一张小纸条，写着谢谢和一颗画歪的星星。猫猫把纸条夹进了日记本。", ["伞", "纸条"]],
    ["USER_OPINIONS", "下雨天适合慢慢走路", "猫猫认为小雨天不必赶路，慢慢走反而能注意到平时忽略的店铺招牌。", ["雨天", "散步"]],
    ["DAILY", "阳台第一朵薄荷花", "春末阳台那盆薄荷开出第一串小白花，猫猫拍了三张照片，说想留着不摘叶子。", ["薄荷", "阳台"]],
    ["DAILY", "薄荷被晒蔫了", "七月连续高温，薄荷叶子卷起来。挪到窗帘后面两天才恢复。", ["薄荷", "高温"]],
    ["AI_OPINIONS", "植物照顾宜少量多次", "我觉得对阳台植物，少量多次浇水比一次浇透更适合猫猫的作息；这是根据前两次经历得出的看法，可以再修正。", ["浇水", "植物"]],
    ["DAILY", "第一次自己做柠檬挞", "周末尝试做柠檬挞，挞皮有点厚但内馅很成功。猫猫说下次要少放一点糖。", ["烘焙", "柠檬挞"]],
    ["USER_OPINIONS", "甜点要偏酸一点", "猫猫更喜欢带酸味的甜点，太甜的奶油蛋糕吃两口就够了。", ["甜点", "口味"]],
    ["DAILY", "柠檬挞第二版", "第二次做的柠檬挞把糖减了三分之一，挞皮也压薄了。拍照时阳光刚好照在盘子上。", ["烘焙", "柠檬挞"]],
    ["AI_OPINIONS", "烘焙记录值得留笔记", "我认为把每次配方的调整写下来，比只记成功版本更有帮助。", ["烘焙", "笔记"]],
    ["DAILY", "旧书店里的地图册", "在街角旧书店淘到一本九十年代的地图册，封底写着前主人的名字和一个日期。", ["旧书", "地图"]],
    ["DAILY", "照着地图册散步", "按地图册里的老街名走了一圈，有两条街已经改名，一条变成了小公园。", ["地图", "散步"]],
    ["USER_OPINIONS", "旧物带着别人的时间", "猫猫觉得二手书最动人的地方是页边别人留下的痕迹。", ["旧书", "旧物"]],
    ["AI_OPINIONS", "散步路线可以留白", "我的看法：周末散步不必提前规划完整路线，留一段随意拐弯的空白更符合猫猫的习惯。", ["散步", "周末"]],
    ["DAILY", "夜里听到的鸟叫", "凌晨两点醒来，听到窗外有一只鸟反复叫同一个短句，后来查到可能是夜鹭。", ["夜晚", "鸟"]],
    ["DAILY", "早起看到的薄雾", "十一月的一个早晨，河边起了很薄的雾，桥只露出一半。", ["清晨", "雾"]],
    ["USER_OPINIONS", "早晨比夜晚更适合写字", "猫猫最近觉得早上头脑更清楚，写日记更顺；夜里更适合读东西。", ["写字", "作息"]],
    ["AI_OPINIONS", "作息变化不必立刻纠正", "我认为季节变化带来的作息调整是自然的，不需要每次都当成问题处理。", ["作息", "季节"]],
    ["DAILY", "给朋友寄的明信片", "给远方的朋友寄了一张手绘明信片，画的是阳台和薄荷。", ["明信片", "朋友"]],
    ["DAILY", "收到回信", "朋友回了一张海边的明信片，邮戳盖歪了，字迹很潦草但很开心。", ["明信片", "回信"]],
    ["DAILY", "整理了抽屉里的票根", "把这两年的电影票和展览票根按日期贴进了一个小本子。", ["票根", "整理"]],
    ["USER_OPINIONS", "纸质记录更安心", "猫猫觉得纸本记录比手机相册更让人安心，翻起来有温度。", ["纸本", "记录"]],
    ["DAILY", "第一次在公园写生", "带着小速写本在公园坐了一个下午，画了一棵很老的槐树。", ["写生", "公园"]],
    ["AI_OPINIONS", "孤立的想法也值得记下", "我觉得有些记忆暂时找不到关联也没关系，先让它安静地待在天空里。", ["记忆", "整理"]],
    ["DAILY", "楼下新开的面包店", "楼下开了一家面包店，第一天排队的人很多，猫猫买到了最后一个可颂。", ["面包", "街角"]],
  ];
  // Real relation rows for the 25-sample: clusters (rain, mint, baking, maps, mornings, mail), isolates.
  const BASE_LINKS = [
    [0, 1, "continues", "伞被归还"], [0, 2, "same_topic", "都与雨天有关"], [1, 18, "same_topic", "纸条与明信片"],
    [3, 4, "continues", "同一盆薄荷"], [4, 5, "revises", "依据高温经验修正照顾方式"], [3, 18, "same_topic", "明信片画的是薄荷"],
    [6, 8, "continues", "第二版配方"], [7, 8, "same_topic", "减糖来自口味偏好"], [6, 9, "same_topic", "烘焙笔记"], [8, 9, "same_topic", "配方调整记录"],
    [10, 11, "continues", "按地图册散步"], [10, 12, "same_topic", "旧物"], [11, 13, "same_topic", "散步"], [2, 13, "same_topic", "慢慢走路"],
    [14, 16, "same_topic", "夜晚与清晨"], [15, 16, "same_topic", "清晨"], [16, 17, "revises", "作息看法修正"],
    [18, 19, "continues", "回信"], [20, 21, "same_topic", "纸本记录"], [12, 21, "same_topic", "纸上的痕迹"],
  ];
  const TOPICS = ["雨天", "薄荷", "烘焙", "旧书", "散步", "清晨", "明信片", "写生", "海边", "猫咪", "地铁", "咖啡", "电影", "围巾", "邻居", "旅行", "夏夜", "图书馆", "花市", "钢笔", "唱片", "早餐", "风筝", "积雪", "灯笼", "织毛线", "银杏", "果酱", "晚霞", "茶"];
  const DAILY_T = ["第一次{t}", "{t}那天的小事", "又遇到{t}", "{t}的下午", "关于{t}的一张照片", "{t}之后的晚饭", "周末的{t}", "{t}时听到的话"];
  const AI_T = ["我对{t}的看法", "{t}或许可以慢一点", "{t}这件事的另一面", "为什么{t}让人放松"];
  const USER_T = ["猫猫喜欢{t}", "{t}比想象中更重要", "猫猫不太喜欢太吵的{t}", "{t}应该留给自己"];
  const sentence = (t, r) =>
    [
      `这是一条完全虚构的演示记忆，主题是${t}。`,
      `那天的光线很好，记录下来是为了以后翻看时还能想起当时的心情。`,
      `后来又想到一些细节：路边的${TOPICS[Math.floor(r() * TOPICS.length)]}、一杯温热的茶、和一句没说完的话。`,
      `这段文字只用于检验卡片排版与长正文滚动，不对应任何真实的人或事件。`,
    ]
      .slice(0, 1 + Math.floor(r() * 4))
      .join("");

  function decorate(m, i, r) {
    m.read_policy = ["MANUAL", "RECALL", "RECALL", "ALWAYS"][Math.floor(r() * 4)];
    if (m.read_policy === "RECALL" && !m.keywords.length) m.read_policy = "MANUAL";
    m.type = m.section === "DAILY" ? "EVENT" : "OPINION";
    m.version = 1 + Math.floor(r() * 4);
    m.lifecycle_state = "active";
    m.important = i % 17 === 5;
    m.created_at = new Date(Date.UTC(2026, 3 + (i % 7), 1 + (i % 27), 9)).toISOString();
    m.appends = r() < 0.3 ? [{ content: "补充：后来又想起一个小细节，记在这里。", created_at: new Date(Date.UTC(2026, 9, 1 + (i % 27))).toISOString() }] : [];
    m.revisions =
      m.version > 2
        ? [{ reason: m.type === "OPINION" ? "看法有了新的体会" : "补全了时间", old_content: "（较早的版本，演示文本）", new_content: m.content.slice(0, 40) + "…", created_at: new Date(Date.UTC(2026, 9, 3 + (i % 20))).toISOString() }]
        : [];
    return m;
  }

  function build(size) {
    const r = rng(20261113 + size);
    const memories = [];
    const relations = [];
    const id = (i) => "sky-" + String(i + 1).padStart(3, "0");
    for (let i = 0; i < size; i++) {
      let section, title, content, keywords;
      if (i < BASE.length) [section, title, content, keywords] = BASE[i];
      else {
        const t = TOPICS[Math.floor(r() * TOPICS.length)];
        section = SECTIONS[r() < 0.5 ? 0 : r() < 0.5 ? 1 : 2];
        const pool = section === "DAILY" ? DAILY_T : section === "AI_OPINIONS" ? AI_T : USER_T;
        title = pool[Math.floor(r() * pool.length)].replace("{t}", t) + " · " + (i + 1);
        content = sentence(t, r);
        keywords = r() < 0.7 ? [t] : [];
      }
      memories.push(decorate({ id: id(i), agent_id: "demo-agent", section, title, content, keywords: [...keywords] }, i, r));
    }
    const seen = new Set();
    const add = (a, b, kind, reason) => {
      if (a === b) return;
      const key = a < b ? a + ":" + b : b + ":" + a;
      if (seen.has(key)) return;
      seen.add(key);
      relations.push({
        id: "rel-" + (relations.length + 1),
        from_memory_id: id(a),
        to_memory_id: id(b),
        kind,
        reason,
        version: 1,
        created_at: new Date(Date.UTC(2026, 9, 1 + (relations.length % 27))).toISOString(),
      });
    };
    for (const [a, b, kind, reason] of BASE_LINKS) if (a < size && b < size) add(a, b, kind, reason);
    // Generated clusters for the larger stress fixtures: ~15% isolated, some hubs, few bridges.
    if (size > BASE.length) {
      const rest = [];
      for (let i = BASE.length; i < size; i++) rest.push(i);
      let cursor = 0;
      while (cursor < rest.length) {
        const clusterSize = r() < 0.18 ? 1 : 2 + Math.floor(r() * 9);
        const members = rest.slice(cursor, cursor + clusterSize);
        cursor += clusterSize;
        for (let k = 1; k < members.length; k++) {
          const parent = members[Math.floor(r() * k)];
          add(parent, members[k], KINDS[Math.floor(r() * 4)], "演示关联");
          if (r() < 0.22 && k > 1) add(members[k], members[Math.floor(r() * k)], "same_topic", "演示关联");
        }
        if (members.length > 1 && r() < 0.35) add(members[0], Math.floor(r() * (BASE.length + cursor - clusterSize)), "same_topic", "跨簇演示关联");
      }
    }
    // A superseded (historical) memory reachable from a relation but not drawn on the sky graph,
    // mirroring how the real card can open read-only historical items.
    const historical = decorate(
      { id: "sky-hist-1", agent_id: "demo-agent", section: "AI_OPINIONS", title: "（旧版）浇水一次浇透", content: "我曾认为一次浇透最好。这条观点已被新的看法取代，只读保留。", keywords: ["浇水"] },
      999,
      r,
    );
    historical.lifecycle_state = "superseded";
    historical.revisions = [];
    return { memories, relations, historical: [historical], historicalRelations: [{ id: "rel-h1", from_memory_id: id(5), to_memory_id: historical.id, kind: "revises", reason: "新看法取代旧看法", version: 1, created_at: "2026-07-20T09:00:00.000Z", to_state: "superseded" }] };
  }
  const cache = new Map();
  window.SkyDemoFixtures = {
    sizes: [25, 100, 300],
    get(size) {
      if (!cache.has(size)) cache.set(size, build(size));
      return cache.get(size);
    },
    proposals: [
      { title: "猫猫观点修改：甜点要偏酸一点", base: "猫猫更喜欢带酸味的甜点。", next: "猫猫更喜欢带酸味的甜点，但巧克力例外。", reason: "聊天中提到" },
    ],
  };
})();
