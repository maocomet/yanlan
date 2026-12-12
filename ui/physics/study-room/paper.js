export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text, run, className) {
  const control = element('button', className, text);
  control.type = 'button';
  control.onclick = run;
  return control;
}

export function heading(section, label, title, detail) {
  const running = element('div', 'study-running');
  running.append(element('span', '', '檐岚 / ' + section), element('span', '', label));
  const block = element('header', 'study-chapter');
  const eyebrow = element('div', 'study-eyebrow', detail);
  const name = element('h1', '', title);
  const ornament = element('div', 'study-ornament');
  ornament.setAttribute('aria-hidden', 'true');
  ornament.append(element('i'));
  block.append(eyebrow, name, ornament);
  return { running, block, eyebrow };
}

export function flip(stage, pane, direction) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  stage.querySelector('.study-turn')?.remove();
  const old = pane.cloneNode(true);
  old.removeAttribute('tabindex');
  old.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
  old.classList.add('study-turn');
  old.classList.toggle('back', direction < 0);
  old.setAttribute('aria-hidden', 'true');
  old.inert = true;
  const dispose = () => { clearTimeout(fallback); old.remove(); };
  const fallback = setTimeout(dispose,450);
  old.addEventListener('animationend',dispose,{once:true});
  stage.append(old);
}

function discussionLayout(root, {panel, log, composer, input, top, bottom}, signal) {
  let pinned = true;
  const sync = () => {
    root.style.setProperty('--study-bottom-bar',bottom.offsetHeight + 'px');
    panel.style.insetBlockStart = top.offsetHeight + 'px';
    panel.style.insetBlockEnd = root.clientHeight - composer.offsetTop + 10 + 'px';
    if (pinned) log.scrollTop = log.scrollHeight;
  };
  const resizeInput = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(112,input.scrollHeight) + 'px';
    sync();
  };
  const size = new ResizeObserver(sync);
  for (const node of [root,top,bottom,composer,log]) size.observe(node);
  const messages = new MutationObserver(sync);
  messages.observe(log,{subtree:true,characterData:true,childList:true});
  log.addEventListener('scroll', () => {
    pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 18;
  },{passive:true,signal});
  input.addEventListener('input',resizeInput,{signal});
  document.fonts?.addEventListener('loadingdone',resizeInput,{signal});
  signal.addEventListener('abort',() => { size.disconnect(); messages.disconnect(); },{once:true});
  resizeInput();
  return { resizeInput };
}

export function readerPaper(isCurrent) {
  let frame, folio, eyebrow, paragraphs;
  return {
    isCurrent,
    defaults: { font:16, line_height:1.9 },
    mount(root, stage, book) {
      root.classList.add('study-reader');
      root.dataset.studyBook = book.id;
      paragraphs = book.paragraph_count;
      const title = heading('私人藏书', book.author ?? '', book.title, book.toc[0]?.title ?? '');
      eyebrow = title.eyebrow;
      folio = element('footer', 'study-folio', '01');
      stage.classList.add('study-sheet');
      stage.prepend(title.running, title.block);
      stage.append(folio);
      frame = stage;
    },
    chrome(root, panel, log) {
      const stamp = element('div', 'study-chat-date', '本页讨论');
      const note = element('p', 'study-chat-hint', '邀请伙伴一起共读');
      panel.prepend(stamp);
      log.append(note);
      root.dataset.studyReader = '';
      return note;
    },
    discussion: discussionLayout,
    theme(root,current) {
      const field = element('div','study-theme-options');
      field.setAttribute('role','group');
      field.setAttribute('aria-label','纸页色板');
      const control = { value:current, onchange:null };
      const choices = [['paper','纸白'],['sage','浅绿'],['night','夜读']].map(([value,label]) => {
        const item = button(label, () => {
          control.value=value;
          choices.forEach(choice => choice.setAttribute('aria-pressed',String(choice===item)));
          control.onchange?.();
        });
        item.setAttribute('aria-pressed', String(value===current));
        return item;
      });
      field.append(...choices);
      root.append(field);
      return control;
    },
    layout(stage) {
      const block = stage.querySelector('.study-chapter');
      if (block) stage.style.setProperty('--study-copy-top',
        Math.max(stage.clientHeight < 440 ? 96 : 166, block.offsetTop + block.offsetHeight + 12) + 'px');
    },
    position(index, count, control, ordinal) {
      const number = String(index + 1).padStart(2, '0');
      const percent = Math.floor((ordinal + 1) / (paragraphs || 1) * 100);
      folio.textContent = number;
      eyebrow.textContent = control.textContent;
      control.append(element('span', 'study-reader-progress', number + ' / ' + count + ' · ' + percent + '%'));
    },
    turn(root, direction) { if (frame) flip(root, frame, direction); },
  };
}
