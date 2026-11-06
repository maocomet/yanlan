(function initYanlanRichText(global) {
  'use strict';

  const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
  const SANITIZE_CONFIG = Object.freeze({
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form', 'img', 'svg', 'math', 'template'],
    FORBID_ATTR: ['style', 'srcset', 'formaction'],
    ALLOW_DATA_ATTR: true,
    RETURN_TRUSTED_TYPE: false,
  });
  const MATH_OPTIONS = Object.freeze({
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '\\(', right: '\\)', display: false },
      { left: '$', right: '$', display: false },
    ],
    ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
    throwOnError: false,
    errorColor: '#a45b68',
    strict: 'warn',
    trust: false,
  });

  function isSafeUrl(value) {
    const url = String(value || '').trim();
    if (!url || /[\u0000-\u001f\u007f]/.test(url)) return false;
    if (url.startsWith('//')) return false;
    if (url[0] === '#' || url[0] === '/' || url.startsWith('./') || url.startsWith('../')) return true;
    if (!/^[a-z][a-z\d+.-]*:/i.test(url)) return true;
    try {
      return SAFE_SCHEMES.has(new URL(url, global.location?.href || 'https://local.invalid/').protocol);
    } catch {
      return false;
    }
  }

  function findUnescaped(source, marker, from) {
    let at = from;
    while ((at = source.indexOf(marker, at)) >= 0) {
      let slashes = 0;
      for (let i = at - 1; i >= 0 && source[i] === '\\'; i -= 1) slashes += 1;
      if (slashes % 2 === 0) return at;
      at += marker.length;
    }
    return -1;
  }

  // Preserve complete math spans as text tokens so Markdown emphasis/escapes cannot
  // alter LaTeX. Code spans/fences are consumed by markdown-it before their contents
  // are revisited, so formulas inside code remain literal.
  function mathDelimiterPassthrough(state, silent) {
    const source = state.src;
    const pos = state.pos;
    let open = '';
    let close = '';
    if (source.startsWith('$$', pos)) [open, close] = ['$$', '$$'];
    else if (source[pos] === '$') [open, close] = ['$', '$'];
    else if (source.startsWith('\\(', pos)) [open, close] = ['\\(', '\\)'];
    else if (source.startsWith('\\[', pos)) [open, close] = ['\\[', '\\]'];
    else if (source.startsWith('\\)', pos) || source.startsWith('\\]', pos)) {
      open = source.slice(pos, pos + 2);
    } else return false;

    const closingAt = close ? findUnescaped(source, close, pos + open.length) : -1;
    const end = closingAt >= 0 ? closingAt + close.length : pos + open.length;
    if (!silent) {
      const token = state.push('text', '', 0);
      token.content = source.slice(pos, end);
    }
    state.pos = end;
    return true;
  }

  function normalizeLanguage(info) {
    const language = String(info || '').trim().split(/\s+/, 1)[0].toLowerCase();
    return /^[a-z\d_+-]{1,40}$/i.test(language) ? language : '';
  }

  function createMarkdownRenderer() {
    if (typeof global.markdownit !== 'function') throw new Error('markdown-it 未加载');
    const md = global.markdownit({ html: false, linkify: true, breaks: true, typographer: false });
    md.disable(['image']);
    md.validateLink = isSafeUrl;
    md.inline.ruler.before('escape', 'yanlan_math_delimiters', mathDelimiterPassthrough);
    if (typeof global.markdownitTaskLists === 'function') {
      md.use(global.markdownitTaskLists, { enabled: false, label: false });
    }

    const defaultLinkOpen = md.renderer.rules.link_open
      || ((tokens, idx, options, env, renderer) => renderer.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, renderer) => {
      const token = tokens[idx];
      const hrefIndex = token.attrIndex('href');
      if (hrefIndex >= 0 && !isSafeUrl(token.attrs[hrefIndex][1])) token.attrs.splice(hrefIndex, 1);
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
      return defaultLinkOpen(tokens, idx, options, env, renderer);
    };

    md.renderer.rules.fence = (tokens, idx) => {
      const token = tokens[idx];
      const language = normalizeLanguage(token.info);
      let code = md.utils.escapeHtml(token.content);
      if (language && global.hljs?.getLanguage(language)) {
        try {
          code = global.hljs.highlight(token.content, { language, ignoreIllegals: true }).value;
        } catch {
          code = md.utils.escapeHtml(token.content);
        }
      }
      const label = md.utils.escapeHtml(language || 'text');
      const languageClass = language ? ` language-${md.utils.escapeHtml(language)}` : '';
      return `<div class="code-block"><div class="code-head"><span>${label}</span><button type="button" data-copy-code>复制</button></div><pre><code class="hljs${languageClass}">${code}</code></pre></div>`;
    };
    return md;
  }

  let markdownRenderer = null;
  function getMarkdownRenderer() {
    if (!markdownRenderer) markdownRenderer = createMarkdownRenderer();
    return markdownRenderer;
  }

  function enforceSafeLinks(root) {
    root.querySelectorAll('a').forEach((anchor) => {
      const href = anchor.getAttribute('href');
      if (!isSafeUrl(href)) anchor.removeAttribute('href');
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    });
  }

  function sanitizedMarkdown(raw) {
    if (!global.DOMPurify?.sanitize) throw new Error('DOMPurify 未加载');
    const parsed = getMarkdownRenderer().render(String(raw ?? ''));
    return global.DOMPurify.sanitize(parsed, SANITIZE_CONFIG);
  }

  function renderInto(element, raw, options) {
    if (!(element instanceof global.Element)) throw new TypeError('renderInto 需要 DOM Element');
    const source = String(raw ?? '');
    element.classList.remove('richtext-fallback', 'richtext-math-warning');
    let safeHtml;
    try {
      safeHtml = sanitizedMarkdown(source);
      element.innerHTML = safeHtml;
      enforceSafeLinks(element);
    } catch (error) {
      element.textContent = source;
      element.classList.add('richtext-fallback');
      return { ok: false, stage: 'markdown', error };
    }

    if (!options?.skipMath && typeof global.renderMathInElement === 'function') {
      try {
        global.renderMathInElement(element, MATH_OPTIONS);
      } catch (error) {
        // Restore the already-sanitized Markdown. A malformed formula must never
        // blank the message or turn an exception string into HTML.
        element.innerHTML = safeHtml;
        enforceSafeLinks(element);
        element.classList.add('richtext-math-warning');
        return { ok: false, stage: 'math', error };
      }
    }
    return { ok: true };
  }

  global.YanlanRichText = Object.freeze({
    isSafeUrl,
    renderInto,
    sanitizedMarkdown,
    versions: Object.freeze({
      markdownIt: '14.1.0',
      markdownItTaskLists: '2.1.1',
      domPurify: '3.2.6',
      katex: '0.16.22',
      highlightJs: '11.11.1',
    }),
  });
}(window));
