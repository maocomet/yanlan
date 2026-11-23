import type { QueryPlan, QuerySource } from './types.js';
const bounded = (text: string, n: number) => Array.from(text.normalize('NFKC').trim()).slice(0, n).join('');
/** Social acknowledgements alone are not requests to retrieve unrelated past events. */
export const lacksRetrievalCue = (text: string) =>
  /^(咪+|喵+|嗯+|唔+|抱抱|亲亲|晚安|早安|早呀|晚好|你好|摸摸|哈哈+|谢谢|好的|好哒|好呀|okay|ok)[呀啊哦呢嘛咪喵～~！!。,.，？?\s]*$/iu.test(text.trim());
/** Bare pronouns/demonstratives with no predicate cannot search memory without auxiliary history. */
export const isPureDeictic = (text: string) =>
  /^(?:他|她|它|这|那|这个|那个|这件事|那件事|他们|她们|它们)[呀啊哦呢嘛？?。！!\s]*$/u.test(text.normalize('NFKC').trim());
export const needsDisambiguation = (text: string) => {
  const t = text.normalize('NFKC').trim();
  if (!t || lacksRetrievalCue(t)) return false;
  const len = Array.from(t).length;
  if (/^(那后来呢|那个呢|这个呢|后来呢|后来怎么办|然后呢|他呢|她呢|它呢|这件事呢|那件事呢|她怎么样了|他怎么样了|它怎么样了|上次那个|上次那个呢)[？?。！!\s]*$/u.test(t) && len <= 24) {
    return true;
  }
  if (len > 48) return false;
  if (isPureDeictic(t)) return true;
  if (
    /^(?:那|这|他|她|它|他们|她们|它们|那件事|这件事|那个|这个|上次|刚才|刚刚|前面|之前|后来|然后|结果|最后|为什么|为啥|怎么回事|怎么会)/u.test(t) &&
    /(?:后来|然后|现在|最后|结局|结果|怎么样|怎么了|怎么办|怎么处理|怎么解决|怎么回事|会这样|叫什么|是谁|在哪|那边|那儿|那里|那个|那件事|提到|说的|还在|呢|吗)/u.test(t)
  ) {
    return true;
  }
  return /^(?:还记得|你|您)?(?:刚刚|刚才|前面|上次|昨天|前几天|之前)?(?:提到|说的|聊到|讲到)的?(?:那个|那位|那个人|那件事|那家店|地方|她|他|它)/u.test(t) &&
    /(?:叫什么|是谁|后来|怎么样|怎么办|怎么处理|在哪|呢|吗)[？?。！!\s]*$/u.test(t);
};
/** Receives selection/prose from existing trigger/history boundaries. It never selects raw DB rows. */
export function planQuery(triggers: QuerySource[], history: QuerySource[], sourceKey: string): QueryPlan {
  const current = bounded(triggers.filter(m => m.effective && !m.internal && m.role === 'user').map(m => m.prose).join('\n'), 2000);
  // Deliberately narrow: an ordinary complete sentence never acquires stale historical topics.
  const deictic = needsDisambiguation(current);
  const auxiliary = deictic ? bounded(history.filter(m => m.effective && !m.internal && (m.role === 'user' || m.role === 'assistant')).slice(-2).map(m => m.prose).join('\n'), 400) : '';
  return { current, ...(auxiliary ? { auxiliary } : {}), sourceKey };
}
