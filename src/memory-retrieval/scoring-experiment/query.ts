import type { QueryPlan, QuerySource } from './types.js';
const bounded = (text: string, n: number) => Array.from(text.normalize('NFKC').trim()).slice(0, n).join('');
export const needsDisambiguation = (text: string) => /^(那后来呢|那个呢|这个呢|后来呢|后来怎么办|然后呢|他呢|她呢|它呢|这件事呢|那件事呢|她怎么样了|他怎么样了|它怎么样了|上次那个|上次那个呢)[？?。！!\s]*$/u.test(text) && Array.from(text).length <= 24;
/** Social acknowledgements alone are not requests to retrieve unrelated past events. */
export const lacksRetrievalCue=(text:string)=>/^(咪+|喵+|嗯+|唔+|抱抱|亲亲|晚安|早安|你好|谢谢|好的|好哒|好呀|okay|ok)[呀啊哦呢嘛咪喵～~！!。,.，？?\s]*$/iu.test(text.trim());
/** Receives selection/prose from existing trigger/history boundaries. It never selects raw DB rows. */
export function planQuery(triggers: QuerySource[], history: QuerySource[], sourceKey: string): QueryPlan {
  const current = bounded(triggers.filter(m => m.effective && !m.internal && m.role === 'user').map(m => m.prose).join('\n'), 2000);
  // Deliberately narrow: an ordinary complete sentence never acquires stale historical topics.
  const deictic = needsDisambiguation(current);
  const auxiliary = deictic ? bounded(history.filter(m => m.effective && !m.internal && (m.role === 'user' || m.role === 'assistant')).slice(-2).map(m => m.prose).join('\n'), 400) : '';
  return { current, ...(auxiliary ? { auxiliary } : {}), sourceKey };
}
