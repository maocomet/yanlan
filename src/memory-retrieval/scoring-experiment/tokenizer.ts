/** High-frequency conversational/ambiguous terms cannot independently retrieve old events. */
const weak = new Set(['的','了','在','他','她','它','我','你','我们','今天','好','好累','累','在吗','部署','问题','有','吗','呢','那','那个','这个','后来','怎么办','还','记得','上次','一下','是','和','与','一个','the','a','is','and']);
export function chineseTokenizer(dictionary: string[] = []): (text: string) => string[] {
  if (typeof Intl.Segmenter !== 'function' || Intl.Segmenter.supportedLocalesOf(['zh-Hans']).length === 0) throw new Error('tokenizer_unavailable');
  if (dictionary.length > 1000 || dictionary.some(t => !t.trim() || Array.from(t).length > 64)) throw new Error('invalid_dictionary');
  const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
  const terms = [...new Set(dictionary.map(t => t.normalize('NFKC').toLocaleLowerCase('und')))];
  return raw => {
    const text = raw.normalize('NFKC').toLocaleLowerCase('und');
    const tokens = [...segmenter.segment(text)].filter(s => s.isWordLike).map(s => s.segment)
      .filter(t => !weak.has(t) && (Array.from(t).length > 1 || terms.includes(t)));
    // Dictionary terms preserve rare names / specialist single characters. Non-overlapping occurrences give real TF.
    for (const term of terms) {
      if (weak.has(term)) continue;
      let from = 0, count = 0;
      while (from <= text.length) { const at = text.indexOf(term, from); if (at < 0) break; count++; from = at + term.length; }
      // Don't double-count a term already emitted by ICU.
      const existing = tokens.filter(t => t === term).length;
      for (let n = existing; n < count; n++) tokens.push(term);
    }
    return tokens;
  };
}
