export interface SearchDocument { id: string; title: string; keywords: string[]; body: string }
export interface BM25Params { k1: number; b: number; titleWeight: number; keywordWeight: number; bodyWeight: number }
export const BM25_DEFAULTS: Readonly<BM25Params> = Object.freeze({ k1: 1.2, b: .75, titleWeight: 2, keywordWeight: 1.5, bodyWeight: 1 });
/** In-memory experimental BM25: weighted TF, unweighted document length, no DB/index migration. */
export class ChineseBM25 {
  private readonly docs: { id: string; tf: Map<string, number>; length: number }[];
  private readonly df = new Map<string, number>();
  private readonly avgdl: number;
  constructor(documents: SearchDocument[], private readonly tokenize: (text: string) => string[], private readonly params: BM25Params = BM25_DEFAULTS) {
    if (!Number.isFinite(params.k1) || params.k1 <= 0 || !Number.isFinite(params.b) || params.b < 0 || params.b > 1
      || [params.titleWeight, params.keywordWeight, params.bodyWeight].some(n => !Number.isFinite(n) || n <= 0)) throw new Error('invalid_bm25_params');
    if (new Set(documents.map(d => d.id)).size !== documents.length) throw new Error('duplicate_document');
    this.docs = documents.map(d => {
      const tf = new Map<string, number>(); let length = 0;
      for (const [text, weight] of [[d.title, params.titleWeight], [d.keywords.join('\n'), params.keywordWeight], [d.body, params.bodyWeight]] as const) {
        const tokens = tokenize(text); length += tokens.length;
        for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + weight);
      }
      for (const term of tf.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
      return { id: d.id, tf, length };
    });
    this.avgdl = this.docs.reduce((sum, d) => sum + d.length, 0) / (this.docs.length || 1) || 1;
  }
  search(query: string, limit = Number.POSITIVE_INFINITY): { id: string; score: number }[] {
    const terms = [...new Set(this.tokenize(query))];
    const { k1, b } = this.params, n = this.docs.length;
    return this.docs.map(d => ({ id: d.id, score: terms.reduce((sum, term) => {
      const f = d.tf.get(term) ?? 0; if (!f) return sum;
      const df = this.df.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + .5) / (df + .5));
      return sum + idf * f * (k1 + 1) / (f + k1 * (1 - b + b * d.length / this.avgdl));
    }, 0) })).filter(d => d.score > 0).sort((a, b) => b.score - a.score || compareIds(a.id, b.id)).slice(0, Math.max(0, Math.floor(limit)));
  }
}
export const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
