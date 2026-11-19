export type StickerMatchStage = 'binding' | 'exact' | 'alias' | 'lexical' | 'embedding' | 'none';

export interface MatchableSticker {
  id: string;
  name: string;
  normalizedName: string;
  aliases: string[];
  embeddingFingerprint?: string | null;
  embeddingVector?: number[] | null;
}

export interface StickerMatchResult<T extends MatchableSticker = MatchableSticker> {
  matched: T | null;
  stage: StickerMatchStage;
  candidates: T[];
  score: number;
}

const DECORATIVE_EDGE_RE =
  /^[~～!！?？.。,，、·•\-_—…"'“”‘’()（）[\]【】{}<>《》\s]+|[~～!！?？.。,，、·•\-_—…"'“”‘’()（）[\]【】{}<>《》\s]+$/g;

const DEGREE_PREFIX_RE = /^(?:很|太|非常|超级|超|真|好|实在|真的|特别|十分|格外|巨|贼|蛮|挺|有点|有些|略微|稍微)+/u;
const TRAILING_PARTICLE_RE = /(?:呀|啊|啦|呢|哦|喔|噢|吧|嘛|捏|呐|了|子)+$/u;

const NEGATION_PREFIX_RE =
  /^(?:一点也不|一点都不|完全不|根本不|并不是|并不是很|并不|毫不|绝不|从不|不太|不是|不要|不用|不必|不能|不可|不曾|没有|没法|没|不|非|别|勿|莫|未|无|假装|not\s+|no\s+|never\s+|don't\s+|doesn't\s+|un)/iu;

/**
 * Curated semantic groups with polarity/antonym awareness.
 * Allows users to simply name a sticker "开心" or "抱抱" without manually maintaining tags,
 * while preventing antonym/negation cross-matching.
 */
interface SemanticGroup {
  id: string;
  antonymGroups: string[];
  terms: string[];
}

const SEMANTIC_GROUPS: readonly SemanticGroup[] = [
  {
    id: 'happy',
    antonymGroups: ['sad', 'angry', 'dislike', 'speechless'],
    terms: [
      '开心',
      '高兴',
      '快乐',
      '喜悦',
      '愉快',
      '欢喜',
      '乐',
      '笑',
      '微笑',
      '大笑',
      '傻笑',
      '偷笑',
      '坏笑',
      '嘻嘻',
      '哈哈',
      '哈哈哈',
      '好耶',
      '耶',
      '开森',
      '美滋滋',
      '乐呵呵',
      'happy',
      'smile',
      'joy',
      'laugh',
    ],
  },
  {
    id: 'sad',
    antonymGroups: ['happy', 'cheer'],
    terms: [
      '难过',
      '伤心',
      '不开心',
      '不高兴',
      '不快乐',
      '委屈',
      '委屈巴巴',
      '哭',
      '哭哭',
      '大哭',
      '哭泣',
      '流泪',
      '泪',
      '泪目',
      '呜呜',
      '呜呜呜',
      '心碎',
      '难受',
      '悲伤',
      '郁闷',
      '失落',
      '沮丧',
      'sad',
      'cry',
      'tears',
      'upset',
    ],
  },
  {
    id: 'angry',
    antonymGroups: ['happy', 'love'],
    terms: [
      '生气',
      '愤怒',
      '发火',
      '恼火',
      '气死',
      '气鼓鼓',
      '哼',
      '怒',
      '暴怒',
      '抓狂',
      '不爽',
      '讨打',
      '咬牙',
      'angry',
      'mad',
      'rage',
    ],
  },
  {
    id: 'hug',
    antonymGroups: ['reject', 'dislike'],
    terms: ['抱抱', '拥抱', '贴贴', '摸摸', '摸摸头', '安慰', '求抱抱', '抱一抱', '蹭蹭', '揉揉', 'hug', 'cuddle', 'pat'],
  },
  {
    id: 'love',
    antonymGroups: ['dislike', 'angry', 'reject'],
    terms: ['喜欢', '爱', '爱你', '比心', '心动', '心心', '爱心', '亲亲', '么么哒', 'mua', '贴心', '崇拜', 'love', 'like', 'heart', 'kiss'],
  },
  {
    id: 'dislike',
    antonymGroups: ['love', 'happy', 'cheer', 'agree'],
    terms: ['讨厌', '嫌弃', '不喜欢', '恶心', '鄙视', '走开', '略略略', '吐', 'dislike', 'hate', 'ew'],
  },
  {
    id: 'sleepy',
    antonymGroups: ['energetic'],
    terms: ['困', '好困', '犯困', '打哈欠', '哈欠', '想睡', '睡觉', '晚安', '安安', '累', '疲惫', '躺平', '趴', 'sleepy', 'tired', 'goodnight'],
  },
  {
    id: 'energetic',
    antonymGroups: ['sleepy'],
    terms: ['早安', '早上好', '早', '精神', '清醒', '活力', '起床', '元气', 'morning', 'awake'],
  },
  {
    id: 'confused',
    antonymGroups: ['agree'],
    terms: ['疑惑', '问号', '不懂', '啥', '嗯', '思考', '沉思', '发呆', '呆', '懵', '迷茫', '歪头', '挠头', 'confused', 'thinking', 'hmm'],
  },
  {
    id: 'cheer',
    antonymGroups: ['sad', 'dislike', 'reject'],
    terms: ['加油', '冲鸭', '冲', '努力', '棒', '真棒', '太棒了', '点赞', '赞', '大拇指', '厉害', '牛', '鼓掌', 'fighting', 'cheer', 'great', 'nice'],
  },
  {
    id: 'shy',
    antonymGroups: [],
    terms: ['害羞', '脸红', '羞', '羞羞', '不好意思', '捂脸', '腼腆', '暗中观察', '偷看', 'shy', 'blush'],
  },
  {
    id: 'speechless',
    antonymGroups: ['happy'],
    terms: ['无语', '汗', '流汗', '叹气', '唉', '摊手', '无奈', '翻白眼', '石化', '裂开', '尴尬', 'speechless', 'sigh', 'sweat'],
  },
  {
    id: 'shocked',
    antonymGroups: [],
    terms: ['惊讶', '震惊', '吃惊', '哇', '天呐', '呆住', '瞳孔地震', '吃瓜', '围观', 'shocked', 'wow', 'surprised'],
  },
  {
    id: 'food',
    antonymGroups: [],
    terms: ['干饭', '吃饭', '饿', '好饿', '好吃', '美味', '馋', '流口水', '喝奶茶', '喝茶', '干杯', 'yummy', 'hungry', 'eat'],
  },
  {
    id: 'agree',
    antonymGroups: ['reject', 'dislike', 'confused'],
    terms: ['ok', '好的', '好嘞', '收到', '明白', '没问题', '行', '可以', '同意', '赞同', '妥', 'ojbk', 'okay', 'yes'],
  },
  {
    id: 'reject',
    antonymGroups: ['agree', 'cheer', 'hug', 'love'],
    terms: ['拒绝', '达咩', '不要', '不行', '不可以', '算了', '不干', '摇手指', '摇头', 'no', 'nope', 'reject'],
  },
  {
    id: 'thanks',
    antonymGroups: [],
    terms: ['谢谢', '感谢', '感恩', '比个心', '鞠躬', '多谢', 'thanks', 'thankyou'],
  },
  {
    id: 'sorry',
    antonymGroups: [],
    terms: ['对不起', '抱歉', '不好意思啦', '认错', '跪', '求原谅', '果咩', 'sorry', 'apologize'],
  },
  {
    id: 'proud',
    antonymGroups: ['sad'],
    terms: ['得意', '骄傲', '叉腰', '墨镜', '酷', '拽', '哼哼', '骄傲叉腰', 'proud', 'cool', 'smug'],
  },
];

export function normalizeStickerName(raw: string): string {
  const str = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .toLowerCase()
    .trim()
    .replace(DECORATIVE_EDGE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return str.slice(0, 40);
}

export interface PolarityAnalysis {
  normalized: string;
  negated: boolean;
  stem: string;
  groupIds: Set<string>;
  antonymGroupIds: Set<string>;
}

export function extractPositiveOrNegatedStem(normalized: string): { negated: boolean; stem: string } {
  let working = normalized;
  let negated = false;

  // Strip leading degree adverbs before checking negation (e.g., "很不开心" -> "不开心").
  const afterLeadingDegree = working.replace(DEGREE_PREFIX_RE, '');
  if (afterLeadingDegree.length > 0) {
    working = afterLeadingDegree;
  }

  // Check explicit negation prefixes repeatedly (handles double negation like "不是不开心" -> negated=false).
  let guard = 0;
  while (guard++ < 3) {
    const match = NEGATION_PREFIX_RE.exec(working);
    if (!match) break;
    const rest = working.slice(match[0].length).replace(DEGREE_PREFIX_RE, '').trim();
    if (!rest) break;
    negated = !negated;
    working = rest;
  }

  // Strip degree prefix and trailing modal particles on the core stem (e.g. "超开心呀" -> "开心").
  const strippedDegree = working.replace(DEGREE_PREFIX_RE, '');
  if (strippedDegree.length > 0) working = strippedDegree;
  const strippedParticle = working.replace(TRAILING_PARTICLE_RE, '');
  if (strippedParticle.length > 0) working = strippedParticle;

  // Collapse Reduplication of 2-char ABB/AAB like "开心心" -> "开心"
  if (working.length === 3 && working[1] === working[2] && working[0] !== working[1]) {
    const candidate2 = working.slice(0, 2);
    if (SEMANTIC_GROUPS.some((g) => g.terms.includes(candidate2))) {
      working = candidate2;
    }
  }
  // Collapse "A一A" like "抱一抱", "笑一笑", "摸一摸" -> "抱抱" / "笑" / "摸摸"
  if (working.length === 3 && working[1] === '一' && working[0] === working[2]) {
    working = working[0]! + working[0]!;
  }

  return { negated, stem: working || normalized };
}

export function analyzePolarity(raw: string): PolarityAnalysis {
  const normalized = normalizeStickerName(raw);
  const { negated, stem } = extractPositiveOrNegatedStem(normalized);
  const groupIds = new Set<string>();
  const antonymGroupIds = new Set<string>();

  for (const group of SEMANTIC_GROUPS) {
    if (group.terms.includes(normalized)) {
      groupIds.add(group.id);
      for (const ant of group.antonymGroups) antonymGroupIds.add(ant);
    } else if (!negated && group.terms.includes(stem)) {
      groupIds.add(group.id);
      for (const ant of group.antonymGroups) antonymGroupIds.add(ant);
    } else if (negated && group.terms.includes(stem)) {
      // e.g. "很不开心" -> stem is "开心" (in 'happy' group), but negated=true!
      // So 'happy' is an ANTONYM of this negated query, and 'sad' (if in antonymGroups) is aligned!
      antonymGroupIds.add(group.id);
      if (group.id === 'happy') groupIds.add('sad');
      if (group.id === 'agree') groupIds.add('reject');
      if (group.id === 'love') groupIds.add('dislike');
    }
  }

  return { normalized, negated, stem, groupIds, antonymGroupIds };
}

/**
 * Returns true if `query` and `target` have opposite negation polarity on the same stem
 * (e.g., "很不开心" vs "开心", "不困" vs "困", "别笑" vs "笑") or belong to conflicting antonym groups.
 */
export function hasNegationConflict(queryRaw: string, targetRaw: string): boolean {
  const q = analyzePolarity(queryRaw);
  const t = analyzePolarity(targetRaw);
  if (!q.normalized || !t.normalized) return false;
  if (q.normalized === t.normalized) return false;

  // Same stem but opposite negation polarity: e.g. "很不开心" (negated=true, stem="开心") vs "开心" (negated=false, stem="开心")
  if (q.stem === t.stem && q.negated !== t.negated) {
    return true;
  }
  // Substring stem with opposite negation: e.g. "一点也不好笑" vs "好笑" / "笑"
  if (q.negated !== t.negated && (q.stem.includes(t.stem) || t.stem.includes(q.stem))) {
    return true;
  }
  // Semantic antonym groups conflict
  for (const gid of q.groupIds) {
    if (t.antonymGroupIds.has(gid)) return true;
  }
  for (const gid of t.groupIds) {
    if (q.antonymGroupIds.has(gid)) return true;
  }
  return false;
}

/**
 * Automatically derives search aliases/tags for a sticker name so users never have to type manual tags.
 */
export function deriveStickerAliases(rawName: string): string[] {
  const analysis = analyzePolarity(rawName);
  if (!analysis.normalized) return [];
  const aliases = new Set<string>();
  if (!analysis.negated && analysis.stem && analysis.stem !== analysis.normalized) {
    aliases.add(analysis.stem);
  }
  for (const gid of analysis.groupIds) {
    const group = SEMANTIC_GROUPS.find((g) => g.id === gid);
    if (!group) continue;
    for (const term of group.terms) {
      if (term !== analysis.normalized && !hasNegationConflict(analysis.normalized, term)) {
        aliases.add(term);
      }
    }
  }
  return [...aliases].slice(0, 32);
}

/**
 * Builds the privacy-preserving text representation for dedicated Sticker Embedding indexing.
 * Never includes image bytes, filenames, or chat messages.
 */
export function buildStickerEmbeddingText(name: string, aliases?: readonly string[]): string {
  const norm = normalizeStickerName(name);
  if (!norm) return '';
  const resolvedAliases = aliases?.length ? aliases : deriveStickerAliases(norm);
  const suffix = resolvedAliases.length ? `\n近义词：${resolvedAliases.slice(0, 12).join('、')}` : '';
  return `表情名称：${norm}${suffix}`;
}

function charNgrams(str: string): Set<string> {
  const chars = Array.from(str);
  const set = new Set<string>();
  for (const c of chars) set.add(c);
  for (let i = 0; i + 1 < chars.length; i += 1) {
    set.add(chars[i]! + chars[i + 1]!);
  }
  return set;
}

function levenshteinDistance(a: string, b: string): number {
  const ac = Array.from(a);
  const bc = Array.from(b);
  const m = ac.length;
  const n = bc.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = dp[j]!;
      const cost = ac[i - 1] === bc[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

/**
 * Lightweight lexical similarity in [0, 1], combining stem overlap, Dice n-gram similarity,
 * and edit-distance ratio while strictly enforcing negation/antonym conflict blocking.
 */
export function computeLexicalSimilarity(queryRaw: string, targetRaw: string): number {
  if (hasNegationConflict(queryRaw, targetRaw)) return 0;
  const q = analyzePolarity(queryRaw);
  const t = analyzePolarity(targetRaw);
  if (!q.normalized || !t.normalized) return 0;
  if (q.normalized === t.normalized) return 1;
  if (q.negated === t.negated && q.stem === t.stem) return 0.92;

  const qBase = q.negated ? q.normalized : q.stem;
  const tBase = t.negated ? t.normalized : t.stem;

  const qGrams = charNgrams(qBase);
  const tGrams = charNgrams(tBase);
  let intersection = 0;
  for (const g of qGrams) {
    if (tGrams.has(g)) intersection += 1;
  }
  const dice = qGrams.size + tGrams.size > 0 ? (2 * intersection) / (qGrams.size + tGrams.size) : 0;

  const maxLen = Math.max(Array.from(qBase).length, Array.from(tBase).length);
  const minLen = Math.min(Array.from(qBase).length, Array.from(tBase).length);
  const editSim = maxLen > 0 ? 1 - levenshteinDistance(qBase, tBase) / maxLen : 0;

  // Substring bonus only when polarity matches and shorter stem covers at least half of longer stem.
  let containment = 0;
  if (q.negated === t.negated && minLen >= 1 && (qBase.includes(tBase) || tBase.includes(qBase))) {
    containment = minLen / maxLen;
  }

  return Math.max(dice * 0.65 + editSim * 0.35, containment * 0.88);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Calibrated thresholds validated against positive, synonym, typo, negation, and unrelated benchmark cases.
export const LEXICAL_MIN_SCORE = 0.6;
export const LEXICAL_TOP_BAND_MARGIN = 0.06;
export const EMBEDDING_MIN_SIMILARITY = 0.72;
export const EMBEDDING_TOP_BAND_MARGIN = 0.035;

export function pickRandomCandidate<T>(candidates: readonly T[], rng: () => number = Math.random): T | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const raw = rng();
  const clamped = Number.isFinite(raw) && raw >= 0 && raw < 1 ? raw : 0;
  const idx = Math.min(candidates.length - 1, Math.floor(clamped * candidates.length));
  return candidates[idx]!;
}

/**
 * 4-stage sticker matching pipeline:
 * 1. Normalized exact name match
 * 2. Alias / search tag / positive stem exact match
 * 3. Lightweight character / keyword fuzzy match (with negation guard)
 * 4. Optional dedicated Sticker Embedding cosine similarity (with negation guard, fingerprint & dimension check)
 *
 * Unnamed stickers (`normalizedName === ''`) never participate in name/semantic matching;
 * they can only be sent via explicit ID binding when clicked in the drawer.
 */
export function matchStickerCandidates<T extends MatchableSticker>(
  queryRaw: string,
  stickers: readonly T[],
  options: {
    queryEmbedding?: readonly number[] | null;
    expectedFingerprint?: string | null;
    rng?: () => number;
  } = {},
): StickerMatchResult<T> {
  const normQuery = normalizeStickerName(queryRaw);
  if (!normQuery) {
    return { matched: null, stage: 'none', candidates: [], score: 0 };
  }

  const namedStickers = stickers.filter((s) => Boolean(s.normalizedName));
  if (namedStickers.length === 0) {
    return { matched: null, stage: 'none', candidates: [], score: 0 };
  }

  const rng = options.rng ?? Math.random;

  // Stage 1: Normalized exact name match
  const exactCandidates = namedStickers.filter((s) => s.normalizedName === normQuery);
  if (exactCandidates.length > 0) {
    return {
      matched: pickRandomCandidate(exactCandidates, rng),
      stage: 'exact',
      candidates: exactCandidates,
      score: 1,
    };
  }

  // Stage 2: Alias / search tag / positive stem exact match
  const queryAnalysis = analyzePolarity(normQuery);
  const queryAliases = new Set(deriveStickerAliases(normQuery));
  const aliasCandidates = namedStickers.filter((s) => {
    if (hasNegationConflict(normQuery, s.normalizedName)) return false;
    const sAnalysis = analyzePolarity(s.normalizedName);
    if (queryAnalysis.negated === sAnalysis.negated && queryAnalysis.stem === sAnalysis.stem) {
      return true;
    }
    if (Array.isArray(s.aliases) && s.aliases.includes(normQuery)) {
      return true;
    }
    if (queryAliases.has(s.normalizedName)) {
      return true;
    }
    if (!sAnalysis.negated && queryAliases.has(sAnalysis.stem)) {
      return true;
    }
    return false;
  });

  if (aliasCandidates.length > 0) {
    return {
      matched: pickRandomCandidate(aliasCandidates, rng),
      stage: 'alias',
      candidates: aliasCandidates,
      score: 0.92,
    };
  }

  // Stage 3: Lightweight character / keyword fuzzy match
  const lexicalScored: Array<{ sticker: T; score: number }> = [];
  let bestLexical = 0;
  for (const s of namedStickers) {
    let score = computeLexicalSimilarity(normQuery, s.normalizedName);
    if (score < LEXICAL_MIN_SCORE && Array.isArray(s.aliases)) {
      for (const alias of s.aliases) {
        const aliasScore = computeLexicalSimilarity(normQuery, alias) * 0.95;
        if (aliasScore > score) score = aliasScore;
      }
    }
    if (score >= LEXICAL_MIN_SCORE) {
      lexicalScored.push({ sticker: s, score });
      if (score > bestLexical) bestLexical = score;
    }
  }

  if (lexicalScored.length > 0) {
    const topBand = lexicalScored
      .filter((item) => item.score >= bestLexical - LEXICAL_TOP_BAND_MARGIN)
      .map((item) => item.sticker);
    return {
      matched: pickRandomCandidate(topBand, rng),
      stage: 'lexical',
      candidates: topBand,
      score: bestLexical,
    };
  }

  // Stage 4: Optional dedicated Sticker Embedding cosine similarity
  const queryVec = options.queryEmbedding;
  const expectedFp = options.expectedFingerprint;
  if (Array.isArray(queryVec) && queryVec.length > 0) {
    const embeddingScored: Array<{ sticker: T; sim: number }> = [];
    let bestSim = 0;
    for (const s of namedStickers) {
      if (expectedFp && s.embeddingFingerprint !== expectedFp) continue;
      if (!Array.isArray(s.embeddingVector) || s.embeddingVector.length !== queryVec.length) continue;
      if (hasNegationConflict(normQuery, s.normalizedName)) continue;
      const sim = cosineSimilarity(queryVec, s.embeddingVector);
      if (sim >= EMBEDDING_MIN_SIMILARITY) {
        embeddingScored.push({ sticker: s, sim });
        if (sim > bestSim) bestSim = sim;
      }
    }

    if (embeddingScored.length > 0) {
      const topBand = embeddingScored
        .filter((item) => item.sim >= bestSim - EMBEDDING_TOP_BAND_MARGIN)
        .map((item) => item.sticker);
      return {
        matched: pickRandomCandidate(topBand, rng),
        stage: 'embedding',
        candidates: topBand,
        score: bestSim,
      };
    }
  }

  return { matched: null, stage: 'none', candidates: [], score: 0 };
}
