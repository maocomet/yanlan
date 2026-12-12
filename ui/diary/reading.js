/* Private reading state lives in this page only. Book text, notes and drafts never enter diagnostic/localStorage caches. */
(() => {
    'use strict';
    const node = (tag, text, cls) => {
        const e = document.createElement(tag);
        if (text !== undefined)
            e.textContent = text;
        if (cls)
            e.className = cls;
        return e;
    };
    const button = (label, run, cls = 'quiet') => { const b = node('button', label, cls); b.type = 'button'; b.onclick = run; return b; };
    const enc = encodeURIComponent, path = '/reading', drafts = new Map(), attempts = new Map(), progressWrites = new Map(), companionAvatars = new Map();
    let cleanup = () => { }, readerBack = () => false;
    const status = root => { const n = node('p', '', 'inline-status'); n.setAttribute('role', 'status'); root.append(n); return n; };
    const field = (root, label, value, type = 'text') => { const l = node('label', label), input = node('input'); input.type = type; input.value = value; input.setAttribute('aria-label', label); l.append(input); root.append(l); return input; };
    const choice = (...args) => window.YanlanSettings.choice(...args), fold = (...args) => window.YanlanSettings.fold(...args);
    async function busy(b, feedback, work) {
        if (b.disabled)
            return;
        b.disabled = true;
        feedback.textContent = '';
        try {
            await work();
        }
        catch (e) {
            feedback.textContent = e.message || '未完成，请重新连接后核对';
        }
        finally {
            b.disabled = false;
        }
    }
    async function shelf(root, host) {
        cleanup();
        root.replaceChildren();
        const feedback = status(root);
        const file = node('input'), upload = button('', () => file.click(), 'reading-book reading-import');
        upload.setAttribute('aria-label', '导入新书');
        const importCover = node('span', undefined, 'reading-cover reading-import-cover');
        importCover.setAttribute('aria-hidden', 'true');
        importCover.innerHTML = '<svg viewBox="0 0 32 32"><path d="M16 7q-.5 9 0 18M7 16q9-.5 18 0"/></svg>';
        upload.append(importCover);
        file.type = 'file';
        file.hidden = true;
        file.accept = '.epub,.txt';
        file.setAttribute('aria-label', '导入书籍');
        root.append(file);
        file.onchange = () => {
            const f = file.files[0];
            if (!f)
                return;
            void busy(upload, feedback, async () => {
                if (f.size > 16 * 1024 * 1024)
                    throw Error('书籍最大 16 MiB');
                const body = new FormData();
                body.append('file', f);
                await host.api(path + '/import', { method: 'POST', body });
                if (root.isConnected)
                    await shelf(root, host);
            }).finally(() => { file.value = ''; });
        };
        const data = await host.api(path + '/library');
        if (!root.isConnected)
            return;
        file.disabled = upload.disabled = !data.enabled;
        const list = node('section', undefined, 'reading-shelf');
        list.setAttribute('aria-label', '我的书架');
        root.append(list);
        for (const b of data.books) {
            const row = button('', () => host.ui.go('reading-reader', { bid: b.id, rid:null, showDiscussion:false }), 'reading-book');
            row.dataset.bookId=b.id;const cover = node('span', '▱', 'reading-cover');
            if (b.has_cover) {
                const img = node('img');
                img.alt = '';
                img.loading = 'lazy';
                img.onerror = () => { cover.textContent = '▱'; };
                img.src = '/api/v1/reading/books/' + enc(b.id) + '/cover';
                cover.replaceChildren(img);
            }
            const text = node('span');
            text.append(node('strong', b.title), node('small', b.author || 'EPUB / TXT'));
            row.append(cover, text);
            list.append(row);
        }
        list.append(upload);
    }
    async function records(root, host) {
        const body = fold(root, '共读记录');
        const feedback = status(body);
        async function load(before) {
            const data = await host.api(path + '/rooms' + (before ? '?before=' + enc(before) : ''));
            if (!root.isConnected) return;
            for (const r of data.rooms) {
                const people = Array.isArray(r.participants) ? r.participants : (await host.api(path + '/rooms/' + enc(r.id))).tasks.map(t => t.name);
                if (!root.isConnected) return;
                const names = [...new Set(people.filter(Boolean))].join('、');
                const row = button('', () => host.ui.go('reading-reader', { bid:r.book_id, rid:r.id, showDiscussion:false }), 'reading-record');
                for (const value of [r.title, { active:'共读中', paused:'已暂停', closing:'正在收尾', finished:'已结束', error:'待处理' }[r.status] || r.status, names || '独自阅读']) { const text = node('span',value); text.title=value; row.append(text); }
                body.append(row);
            }
            if (data.next_cursor) {
                const more = button('更早的共读', () => void busy(more, feedback, async () => { await load(data.next_cursor); more.remove(); }));
                body.append(more);
            }
        }
        let loaded = false;
        const details = body.closest('details');
        details.addEventListener('toggle', () => { if (details.open && !loaded) { loaded = true; void load().catch(e => { loaded = false; feedback.textContent = e.message; }); } });
    }
    async function settings(root, host) {
        cleanup(); root.replaceChildren(); root.classList.add('paper-settings');
        root.append(button('绑定聊天框　›', () => host.ui.go('reading-bindings'), 'row'));
        await records(root, host);
    }
    async function bindings(root, host) {
        cleanup(); root.replaceChildren(); root.classList.add('paper-settings');
        const loading = node('p', '正在读取…', 'fineprint'); root.append(loading);
        const data = await host.api(path + '/settings');
        if (!root.isConnected) return;
        loading.remove();
        if (!data.agents.length) root.append(node('p', '暂无助手', 'fineprint'));
        for (const a of data.agents) {
            const saved = data.conversations.find(c => c.id === a.conversation_id && c.agent_id === a.id);
            const row = button('', () => host.ui.go('reading-select', { aid:a.id }), 'row reading-binding');
            const text = node('span', undefined, 'row-body');
            text.append(node('strong', a.name), node('small', saved?.title || (a.conversation_id ? '需要重新绑定' : '未绑定')));
            const arrow = node('span', '›', 'arrow'); arrow.setAttribute('aria-hidden', 'true');
            row.append(text, arrow); root.append(row);
        }
    }
    async function selectBinding(root, route, host) {
        cleanup(); root.replaceChildren(); root.classList.add('paper-settings');
        const loading = node('p', '正在读取…', 'fineprint'); root.append(loading);
        const data = await host.api(path + '/settings');
        if (!root.isConnected) return;
        loading.remove();
        const a = data.agents.find(a => a.id === route.aid);
        if (!a) { root.append(node('p', '助手已不可用', 'fineprint')); return; }
        root.append(node('p', a.name, 'fineprint'));
        const list = node('section', undefined, 'reading-binding-options'); list.setAttribute('aria-label', '聊天框'); root.append(list);
        const feedback = status(root), options = data.conversations.filter(c => c.agent_id === a.id);
        let sending = false;
        async function save(id, confirmed = false) {
            if (sending) return;
            if (id === a.conversation_id) { await host.ui.back(); return; }
            if (!confirmed && data.active.some(t => t.agent_id === a.id)) {
                confirm.replaceChildren(node('p', '当前共读仍使用原聊天框。', 'fineprint'), button('继续更换', () => void save(id, true)), button('取消', () => confirm.replaceChildren()));
                return;
            }
            sending = true; feedback.textContent = '正在绑定…';
            root.querySelectorAll('button').forEach(b => b.disabled = true);
            try {
                await host.api(path + '/bindings/' + enc(a.id), { method:'PUT', body:{ conversation_id:id, revision:a.revision || 0, confirm_active:confirmed } });
                if (root.isConnected) { await host.ui.back(); host.ui.notice('已绑定'); }
            } catch (e) {
                feedback.textContent = e.message || '绑定失败，请重试';
                // Re-read the CAS revision before retry, without altering a saved binding on failure.
                try { const fresh = await host.api(path + '/settings'); Object.assign(a, fresh.agents.find(x => x.id === a.id) || {}); data.active = fresh.active; } catch { /* Offline: preserve old revision and binding. */ }
            } finally { sending = false; root.querySelectorAll('button').forEach(b => b.disabled = false); }
        }
        if (!options.length) { list.append(node('p', '暂无可绑定的聊天框', 'fineprint'), button('去聊天', () => host.ui.go('sessions', { pid:a.id }))); }
        if (options.length > 8) {
            const search = node('input'); search.type = 'search'; search.placeholder = '查找聊天框'; search.setAttribute('aria-label', '查找聊天框'); root.insertBefore(search, list);
            search.oninput = () => list.querySelectorAll('button').forEach(b => b.hidden = !b.textContent.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase()));
        }
        for (const c of options) {
            const b = button('', () => void save(c.id), 'row');
            b.append(node('span', c.title, 'row-body'), node('span', c.id === a.conversation_id ? '✓' : '', 'reading-binding-check'));
            b.setAttribute('aria-pressed', String(c.id === a.conversation_id)); list.append(b);
        }
        const confirm = node('div', undefined, 'reading-confirm'); root.append(confirm);
        if (a.conversation_id) root.append(button('解除绑定', () => {
            confirm.replaceChildren(node('p', '解除之后，新共读将不再使用此聊天框。', 'fineprint'), button('解除绑定', () => void save(null, true)), button('取消', () => confirm.replaceChildren()));
        }));
    }
    async function reader(root, route, host) {
        cleanup(); root.replaceChildren(); root.classList.add('reading-reader', 'paper-settings'); root.dataset.readingRoom = route.rid || '';
        root.setAttribute('aria-busy', 'true');
        await progressWrites.get(route.bid);
        const feedback = status(root), book = host.paper?.preloaded ?? await host.api(path + '/books/' + enc(route.bid));
        if (!root.isConnected || host.paper?.isCurrent() === false) return;
        const controller = new AbortController(), signal = controller.signal;
        let stopped = false, room = route.rid ? await host.api(path + '/rooms/' + enc(route.rid)) : null;
        if(!root.isConnected || host.paper?.isCurrent() === false)return;
        if(room&&String(room.room.book_id)!==String(route.bid))throw Error('共读房间与书籍不一致，请返回重新打开');
        let prefs = { font:18, line_height:1.8, theme:'paper', anchor_offset:0, ...host.paper?.defaults, ...book.progress.settings };
        let currentAnchor = { ordinal:Number(book.progress.current_ordinal || 0), offset:Number(prefs.anchor_offset || 0) };
        let batch = book, batchStart = 0, index = 0, count = 1, stride = 0, moving = false, loadTicket = 0;
        let chrome = false, popover = null, notes = [], lastSeq = 0, polling = false, noteAnchors = [], noteEditing = false, noteVisibility = 'shared';
        let lastReadOrdinal = Number(book.progress.max_ordinal || 0);
        let configured = !!room, configuration = { minutes:60, idle_minutes:30, max_calls:room?.tasks[0]?.max_calls||20, random_enabled:false, ...room?.room.config };
        const cache = new Map([[0, book]]), previousBatches = [], seen = new Set(), reduced = matchMedia('(prefers-reduced-motion: reduce)');
        let pendingProgress = null, saving = null, resizeFrame = 0, selectionFrame = 0, drag = null, ignoreClick = false, releasePoint = null;
        document.body.classList.add('reading-immersive');
        const stage = node('div', undefined, 'reading-pages'), article = node('article', undefined, 'reading-text');
        stage.tabIndex = 0; stage.setAttribute('role','region'); stage.setAttribute('aria-roledescription','书页'); stage.setAttribute('aria-label', book.title); article.setAttribute('aria-label', book.title); stage.append(article); root.append(stage); host.paper?.mount(root, stage, book);
        const dim = node('div', undefined, 'reading-dim'); root.append(dim);
        function icon(label, drawing, run, cls = '') {
            const b = button('', run, 'reading-icon ' + cls); b.setAttribute('aria-label', label); b.title = label;
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 32 32'); svg.setAttribute('aria-hidden', 'true');
            const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', drawing); svg.append(path); b.append(svg); return b;
        }
        const drawings = { back:'M20 6Q15 11 10 16L20 26', toc:'M7 8h19M7 16h18M7 24h19', settings:'M6 8h20M6 16h20M6 24h20M11 5v6M21 13v6M14 21v6', heart:'M16 27C12 23 3 17 4 10C5 3 13 3 16 9C20 2 28 4 28 11C28 17 20 24 16 27Z', plus:'M16 3C33 3 33 29 16 29C-1 29-1 3 16 3ZM8 16h16M16 8v16', pause:'M11 7v18M22 7v18', play:'M10 6l16 10L10 26Z', end:'M8 8l16 16M24 8L8 24', check:'M6 16l7 8L27 8', mark:'M7 22l16-16 4 4-16 16H6Z M5 29h23', note:'M6 5h20v17l-7 6H6ZM12 12h9M12 17h7', send:'M6 24L16 7l10 17M16 8v20', bookmark:'M10 4h13v24l-6-5-7 5Z' };
        const top = node('nav', undefined, 'reading-top'), bottom = node('nav', undefined, 'reading-bottom');
        top.setAttribute('aria-label', '阅读工具栏'); bottom.setAttribute('aria-label', '共读工具栏');
        const exit = icon('返回书房', drawings.back, () => { setChrome(false); closePopover(); closeNote(); host.ui.back(); });
        const position = node('small', '', 'reading-position'), tocButton = icon('目录', drawings.toc, () => openToc()); top.append(exit, position, tocButton);
        const end = icon('结束共读', drawings.end, () => { if (!host.paper || confirm('结束本轮共读并把摘要送回主聊天？')) void control(end, 'finish'); });
        const pause = icon('暂停共读', drawings.pause, () => void control(pause, room?.room.status === 'paused' ? 'resume' : 'pause'));
        const left = node('span', undefined, 'reading-controls'); left.append(end, pause);
        const heart = icon('添加书签', drawings.heart, () => void busy(heart, feedback, async () => {
            const p = batch.paragraphs.find(p => p.ordinal === currentAnchor.ordinal) || batch.paragraphs[0];
            await host.api(path + '/books/' + enc(route.bid) + '/notes', { method:'POST', body:{ paragraph_id:p.id, fingerprint:p.fingerprint, kind:'bookmark', operation_key:crypto.randomUUID() } });
            heart.setAttribute('aria-pressed', 'true'); await loadNotes();
        }));
        const mine = button('', () => openNotes(), 'reading-icon reading-person'); mine.setAttribute('aria-label', '我的笔记');
        function avatar(person) {
            const el = node('span', person?.name?.slice(0,1) || '猫', 'avatar'), asset = host.ui.state.avatars.find(a => a.id === person?.avatar);
            if (asset?.src && /^\/api\/v1\/avatar-assets\/[^/]+\/content$/.test(asset.src)) { const img = node('img'); img.src = asset.src; img.alt = ''; el.replaceChildren(img); }
            el.setAttribute('aria-hidden','true'); return el;
        }
        mine.append(avatar(host.ui.state.profile));
        const plus = icon('邀请共读', drawings.plus, () => configured ? void openInvite() : openOptions(true));
        const inviteIcon = plus.firstElementChild.cloneNode(true);
        let companionSignature;
        function updateCompanionAvatar() {
            const members = (room?.tasks || []).filter(t => t.status !== 'cancelled');
            const roomId = room?.room.id;
            const membership = members.map(t => t.agent_id).sort().join(',');
            const previous = companionAvatars.get(roomId);
            let selected = previous?.agent;
            if (previous?.membership !== membership) {
                selected = members.length ? members[Math.floor(Math.random() * members.length)].agent_id : undefined;
                if (roomId && selected) {
                    companionAvatars.set(roomId, {agent:selected, membership});
                    if (companionAvatars.size > 100) companionAvatars.delete(companionAvatars.keys().next().value);
                }
            }
            const member = members.find(t => t.agent_id === selected);
            const person = member && (host.ui.state.partners.find(p => p.id === selected) || member);
            const signature = person ? JSON.stringify([selected, person.name, person.avatar, host.ui.state.avatars.find(a => a.id === person.avatar)?.src]) : '';
            if (signature === companionSignature) return;
            companionSignature = signature;
            plus.classList.toggle('reading-person', !!person);
            plus.replaceChildren(person ? avatar(person) : inviteIcon.cloneNode(true));
            if (person) plus.dataset.readingPartner = selected;
            else delete plus.dataset.readingPartner;
            plus.title = person ? person.name + ' · 邀请共读' : '邀请共读';
        }
        const middle = node('span', undefined, 'reading-companions'); middle.append(mine, heart, plus);
        const settingsButton = icon('共读设置', drawings.settings, () => openOptions(false)); bottom.append(left, middle, settingsButton); root.append(top, bottom);
        const panel = node('section', undefined, 'reading-chat-panel'); panel.id = 'reading-chat-panel'; panel.setAttribute('aria-label','共读消息');
        const chatLog = node('div', undefined, 'reading-chat-log'); chatLog.setAttribute('role','log'); panel.append(chatLog); root.append(panel); const paperHint=host.paper?.chrome(root,panel,chatLog);
        let noteViewer = null;
        function closeNoteViewer() {
            if (!noteViewer) return;
            const trigger = noteViewer.trigger;
            noteViewer.remove(); noteViewer = null;
            trigger?.focus({preventScroll:true});
        }
        function showNoteViewer(mark) {
            const ids = (mark.dataset.notes || '').split(',');
            const comments = notes.filter(n => ids.includes(n.id) && n.kind === 'comment');
            if (!comments.length) return;
            closeNoteViewer(); closeNote(); getSelection()?.removeAllRanges(); setChrome(false);
            const box = node('section', undefined, 'reading-note-overlay');
            box.setAttribute('role','dialog'); box.setAttribute('aria-modal','true'); box.setAttribute('aria-label','批注'); box.tabIndex=-1; box.trigger=mark; box.onkeydown=e=>{if(e.key==='Tab')e.preventDefault();};
            const p = batch.paragraphs.find(p => p.id === comments[0].paragraph_id);
            const quote = node('blockquote', Array.from(p?.text || '').slice(Math.min(...comments.map(n=>n.start_offset)), Math.max(...comments.map(n=>n.end_offset))).join(''), 'reading-note-quote');
            box.append(quote);
            const list = node('div', undefined, 'reading-note-comments');
            for (const n of comments) {
                const human = n.actor_key.startsWith('human:'), person = human ? host.ui.state.profile : host.ui.state.partners.find(a=>a.id===n.actor_key) || {name:n.author_name};
                const card = node('article', undefined, 'reading-note-card'), author = node('div', undefined, 'reading-note-author');
                author.append(avatar(person), node('span', person?.name || n.author_name)); card.append(author, node('p', n.content)); list.append(card);
            }
            box.append(list); box.onclick=e=>{if(e.target===box)closeNoteViewer();};
            root.append(box); noteViewer=box; box.focus({preventScroll:true});
        }
        const composer = node('form', undefined, 'reading-composer'), input = node('textarea'); input.rows = 1; input.setAttribute('aria-label','共读消息'); input.placeholder = '说给同行的伙伴听…';
        input.value = drafts.get(route.rid) || ''; input.oninput = () => drafts.set(route.rid, input.value);
        const send = icon('发送', drawings.send, () => composer.requestSubmit()); composer.append(input, send); root.append(composer); const studyDiscussion=host.paper?.discussion(root,{panel,log:chatLog,composer,input,top,bottom},signal);
        composer.onsubmit = e => { e.preventDefault(); void busy(send, feedback, async () => {
            const content = input.value.trim(); if (!content || !room) return;
            const key = 'send:' + route.rid, prior = attempts.get(key), operation = prior?.content === content ? prior.operation : crypto.randomUUID(); attempts.set(key,{content,operation});
            const confirmed = await host.api(path + '/rooms/' + enc(route.rid) + '/send', { method:'POST', body:{content, operation_key:operation} });
            renderChatEvent(confirmed);
            if (input.value.trim() === content) { input.value = ''; drafts.delete(route.rid); studyDiscussion?.resizeInput(); } attempts.delete(key); await refresh();
        }).finally(()=>{if(host.paper&&!stopped)updateRoom();}); };
        const annotation = node('div', undefined, 'reading-annotation'); annotation.hidden = true; annotation.setAttribute('aria-label','选区操作');
        const noteInput = node('textarea'); noteInput.rows = 1; noteInput.setAttribute('aria-label','批注内容'); noteInput.placeholder = '写在页边…';
        const highlight = icon('划线', drawings.mark, () => void saveNote('highlight'));
        const comment = icon('批注', drawings.note, () => { noteEditing = true; annotation.classList.add('editing'); noteInput.focus(); });
        const noteSave = icon('保存批注', drawings.check, () => void saveNote('comment')); annotation.append(highlight, comment, noteInput, noteSave); root.append(annotation);
        async function saveNote(kind) {
            if (!noteAnchors.length || noteSave.disabled || (kind === 'comment' && !noteInput.value.trim())) return;
            noteSave.disabled = highlight.disabled = true;
            const text = noteInput.value;
            try {
                for (const a of noteAnchors) {
                    const signature=kind+':'+text;if(a.signature!==signature){a.signature=signature;a.operation=crypto.randomUUID();}
                    await host.api(path + '/books/' + enc(route.bid) + '/notes', { method:'POST', body:{paragraph_id:a.paragraph_id,fingerprint:a.fingerprint,start:a.start,end:a.end,kind,content:kind === 'comment' ? text : '', operation_key:a.operation,
                        ...(room ? {room_id:route.rid} : {}), visibility:noteVisibility==='shared'&&room?['human',...room.tasks.map(t=>t.agent_id)]:['human']} });
                }
                noteInput.value = ''; closeNote(); getSelection()?.removeAllRanges(); await loadNotes();
            } catch (e) { feedback.textContent = e.message; } finally { noteSave.disabled = highlight.disabled = false; }
        }
        function closeNote() { noteEditing = false; annotation.hidden = true; annotation.classList.remove('editing'); noteInput.blur(); }
        function setChrome(value) { chrome = value; root.classList.toggle('chrome-open', chrome); for (const el of [top,bottom,panel,composer]) { el.inert = !chrome; el.setAttribute('aria-hidden',String(!chrome)); } if (!chrome) { input.blur(); closePopover(); } else if(room) { heart.classList.remove('unread'); void host.api(path+'/rooms/'+enc(route.rid)+'/control',{method:'POST',body:{action:'seen'}}).catch(()=>{}); } }
        function closePopover() { if (popover) { const old = popover; popover = null; old.remove(); old.trigger?.focus({preventScroll:true}); } tocButton.setAttribute('aria-expanded','false'); plus.setAttribute('aria-expanded','false'); settingsButton.setAttribute('aria-expanded','false'); mine.setAttribute('aria-expanded','false'); }
        function openPopover(label, trigger, cls = '') {
            closePopover(); const box = node('section', undefined, 'reading-popover ' + cls); box.setAttribute('role','dialog'); box.setAttribute('aria-label',label); box.trigger = trigger;
            trigger.setAttribute('aria-expanded','true'); box.addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();closePopover();}},{signal}); if(host.paper)box.append(node('h2',label));root.append(box); popover = box; requestAnimationFrame(()=>{if(popover===box)box.querySelector('summary,button,input,textarea')?.focus({preventScroll:true});}); return box;
        }
        function openToc() {
            if (popover?.classList.contains('reading-toc')) { closePopover(); return; }
            const box = openPopover('目录',tocButton,'reading-toc');
            for (const c of book.toc) { const b = button(c.title, () => {closePopover();void navigate(c.ordinal,0);}, 'reading-toc-row'); b.setAttribute('aria-current',String(c.ordinal <= currentAnchor.ordinal && (book.toc[book.toc.indexOf(c)+1]?.ordinal ?? Infinity)>currentAnchor.ordinal)); box.append(b); }
            box.querySelector('button')?.focus({preventScroll:true});
        }
        function typography(box) {
            const size = field(box,'字号',prefs.font,'number'); size.min=12;size.max=40;
            const line = field(box,'行距',prefs.line_height,'number'); line.min=1.4;line.max=2.4;line.step=.1;
            const theme = host.paper?.theme(box,prefs.theme) ?? choice(box,'纸页',[['paper','纸白'],['sage','浅绿'],['night','夜读']],prefs.theme);
            const apply = () => {
                const font=Number(size.value),height=Number(line.value); if(!Number.isInteger(font)||font<12||font>40||height<1.4||height>2.4)return;
                prefs={...prefs,font,line_height:height,theme:theme.value}; layout(currentAnchor); void persist();
            }; size.onchange=line.onchange=theme.onchange=apply;
        }
        function openOptions(inviteAfter) {
            const box = openPopover('共读设置',settingsButton,'reading-session-options');
            const fields = node('div', undefined, 'reading-session-fields'); box.append(fields);
            const number = (name, value, unit, min, max) => {
                const input = field(fields,name,value,'number'); input.min=min;input.max=max;input.inputMode='numeric';
                const valueBox=node('span',undefined,'reading-setting-value');input.parentElement.append(valueBox);valueBox.append(input,node('span',unit,'reading-setting-unit'));return input;
            };
            const minutes = number('共读时长',configuration.minutes,'分钟',5,240);
            const idle = number('空闲结束',configuration.idle_minutes,'分钟',5,120);
            const calls = number('唤醒上限',configuration.max_calls,'次',2,200);
            const label = node('label','偶尔自主阅读','switch'), random=node('input');random.type='checkbox';random.checked=configuration.random_enabled;label.append(random);box.append(label);
            const appearance=host.paper ? node('section',undefined,'study-type-options') : fold(box,'阅读'); if(host.paper){appearance.append(node('h2','阅读排版'));box.append(appearance);} typography(appearance);
            if(room){const visibility=choice(appearance,'批注可见',[['private','仅自己'],['shared','共读伙伴']],noteVisibility);visibility.onchange=()=>{noteVisibility=visibility.value;};}
            for(const f of [minutes,idle,calls,random]) f.disabled=!!room;
            if(room) {
                for(const t of room.tasks.filter(t=>t.failed_work_id&&['error','closing'].includes(t.status))) { const retry=button(t.name+' · 重试',()=>{if(host.paper&&!confirm('重新尝试会产生新的模型用量。继续吗？'))return;void busy(retry,feedback,async()=>{await host.api(path+'/tasks/'+enc(t.id)+'/retry',{method:'POST',body:{work_id:t.failed_work_id,confirm_cost:true,operation_key:crypto.randomUUID()}});await refresh();closePopover();});});box.append(retry); }
            }
            const apply=()=>{
                const value={minutes:Number(minutes.value),idle_minutes:Number(idle.value),max_calls:Number(calls.value),random_enabled:random.checked};
                if(!Number.isInteger(value.minutes)||value.minutes<5||value.minutes>240||!Number.isInteger(value.idle_minutes)||value.idle_minutes<5||value.idle_minutes>120||!Number.isInteger(value.max_calls)||value.max_calls<2||value.max_calls>200){feedback.textContent='请检查时间与次数';return;}
                configuration=value;configured=true;closePopover();if(inviteAfter)void openInvite();
            };if(host.paper){const actions=node('div',undefined,'study-pop-actions');actions.append(button('取消',closePopover),button('完成',apply));box.append(actions);}else {box.append(icon('完成设置',drawings.check,apply));window.YanlanPencilSwitch?.enhance(box);}
        }
        async function openInvite() {
            const box=openPopover('邀请共读',plus,'reading-invite-picker'), loading=node('p','正在读取…','fineprint');box.append(loading);
            try {
                const data=await host.api(path+'/settings');if(box!==popover||stopped)return;loading.remove();
                const list=node('div',undefined,'reading-invite-list');box.append(list);
                const available=data.agents.filter(a=>a.reading_enabled!==false);
                if(!available.length)list.append(node('p','暂无可共读的伙伴','fineprint'));
                for(const a of available){const label=node('label',undefined,'reading-invite-row'),check=node('input');check.type='checkbox';check.value=a.id;check.setAttribute('aria-label','邀请 '+a.name);check.checked=!!room?.tasks.some(t=>t.agent_id===a.id);check.disabled=check.checked;label.append(avatar(host.ui.state.partners.find(p=>p.id===a.id)||a),node('span',a.name),check);list.append(label);}
                const updateInvite=()=>{if(host.paper&&!list.inert)start.disabled=!list.querySelector('input:checked:not(:disabled)');};const start=icon('开始共读',drawings.check,()=>void busy(start,feedback,async()=>{if(host.paper)list.inert=true;
                    const agents=[...list.querySelectorAll('input:checked:not(:disabled)')].map(c=>c.value);if(!agents.length)return;
                    const payload={book_id:route.bid,agent_ids:agents,...configuration,...(room?{room_id:route.rid}:{})};
                    const key='invite:'+route.bid+':'+(route.rid||''),content=JSON.stringify(payload),prior=attempts.get(key),operation=prior?.content===content?prior.operation:crypto.randomUUID();attempts.set(key,{content,operation});
                    const result=await host.api(path+'/rooms',{method:'POST',body:{...payload,operation_key:operation}});attempts.delete(key);
                    if(room){await refresh();closePopover();}else{await persist();await host.ui.go('reading-reader',{bid:route.bid,rid:result.id,showDiscussion:false},true);}
                }).finally(()=>{if(host.paper){list.inert=false;updateInvite();}}));box.append(start);if(host.paper){start.classList.add('study-invite-confirm');list.addEventListener('change',updateInvite,{signal});updateInvite();}list.querySelector('input:not(:disabled)')?.focus({preventScroll:true});
            }catch(e){loading.textContent=e.message;}
        }
        function openNotes() {
            const box=openPopover('我的笔记',mine); const bookmark=icon('添加书签',drawings.bookmark,()=>heart.click());box.append(bookmark);
            for(const n of notes)box.append(button(n.kind==='bookmark'?'书签':n.content||'划线',()=>{closePopover();void navigate(n.ordinal,n.start_offset||0);},'reading-note'));
            if(!notes.length)box.append(node('p','还没有笔记','fineprint'));
            if(notesCursor){const more=button('更多',()=>void busy(more,feedback,async()=>{await loadNotes(notesCursor);openNotes();}));box.append(more);}
        }
        async function control(b, action) { if(!room)return; await busy(b,feedback,async()=>{await host.api(path+'/rooms/'+enc(route.rid)+'/control',{method:'POST',body:{action}});await refresh();}); if(host.paper)updateRoom(); }
        function updateRoom() {
            updateCompanionAvatar();
            const active=room?.room.status==='active'; end.disabled=!room||['finished','closing'].includes(room.room.status);pause.disabled=!room||!['active','paused'].includes(room.room.status);
            const paused=room?.room.status==='paused';pause.setAttribute('aria-label',paused?'继续共读':'暂停共读');pause.querySelector('path').setAttribute('d',paused?drawings.play:drawings.pause);
            const canReceive=active&&room.tasks.some(t=>['queued','active'].includes(t.status) && (!host.paper || Number(t.model_calls ?? 0) < Number(t.max_calls ?? Infinity)));
            if (host.paper) { root.dataset.readingRoomStatus=room?.room.status || 'private'; paperHint.textContent=canReceive?'':active?'伙伴暂不可回复':room ? ({paused:'本轮已暂停',closing:'正在生成摘要',finished:'本轮已结束',error:'共读任务失败，请查看设置'}[room.room.status] || '共读暂不可用') : '邀请伙伴一起共读'; }
            input.disabled=send.disabled=!canReceive; input.placeholder=active&&!canReceive?'伙伴暂不可回复，请查看共读状态':active?'说给同行的伙伴听…':room?.room.status==='paused'?'本轮已暂停':room?'本轮已结束':'邀请伙伴一起共读';plus.disabled=!!room&&!active;
        }
        // Paragraph IDs and Unicode offsets are the only durable reading anchors, never screen/page numbers.
        function rangeAt(p, offset) {
            const value=p.textContent,point=Array.from(value).slice(0,Math.min(offset,Math.max(0,Array.from(value).length-1))).join('').length;
            const walk=document.createTreeWalker(p,NodeFilter.SHOW_TEXT);let n,used=0;
            while((n=walk.nextNode())){if(used+n.length>point){const r=document.createRange();r.setStart(n,point-used);r.setEnd(n,Math.min(n.length,point-used+(value.codePointAt(point)>65535?2:1)));return r;}used+=n.length;}
            return null;
        }
        function visibleAnchor() {
            const bounds=stage.getBoundingClientRect();
            for(const p of article.querySelectorAll('[data-paragraph]')){
                if(![...p.getClientRects()].some(r=>r.right>bounds.left+20&&r.left<bounds.right-20))continue;
                const length=Array.from(p.textContent).length;let lo=0,hi=Math.max(0,length-1);
                while(lo<hi){const mid=(lo+hi)>>1,r=rangeAt(p,mid)?.getBoundingClientRect();if(r&&r.right>bounds.left+20)hi=mid;else lo=mid+1;}
                return {ordinal:Number(p.dataset.ordinal),offset:lo};
            }
            return currentAnchor;
        }
        function translate(extra=0,animate=false) {article.style.transition=animate&&!host.paper&&!reduced.matches?'transform 220ms ease-out':'none';article.style.transform=`translate3d(${-index*stride+extra}px,0,0)`;root.dataset.readingPage=String(index);root.dataset.readingPageCount=String(count);}
        function layout(anchor=currentAnchor) {
            if(stopped||!batch.paragraphs.length)return;
            article.style.transition='none';article.style.transform='none';article.style.fontSize=prefs.font+'px';article.style.lineHeight=prefs.line_height;root.dataset.readingTheme=prefs.theme;
            host.paper?.layout(stage);stride=stage.clientWidth;const inset=host.paper?54:48;article.style.columnWidth=Math.max(1,stride-inset)+'px';
            count=Math.max(1,Math.ceil((article.scrollWidth+inset)/stride));
            const p=[...article.querySelectorAll('[data-paragraph]')].find(p=>Number(p.dataset.ordinal)===anchor.ordinal),r=p&&rangeAt(p,anchor.offset)?.getBoundingClientRect();
            index=r?Math.max(0,Math.min(count-1,Math.floor((r.left-article.getBoundingClientRect().left+1)/stride))):Math.min(index,count-1);
            translate();currentAnchor={...anchor};position.textContent=book.toc.findLast(c=>c.ordinal<=currentAnchor.ordinal)?.title||book.title;host.paper?.position(index,count,position,currentAnchor.ordinal);root.dataset.readingOrdinal=String(currentAnchor.ordinal);root.dataset.readingOffset=String(currentAnchor.offset);
        }
        function renderText() {
            article.replaceChildren();
            for(const p of batch.paragraphs){const el=node('p',p.text);el.dataset.paragraph=p.id;el.dataset.ordinal=p.ordinal;article.append(el);}paintNotes();
        }
        function paintNotes() {
            for(const el of article.querySelectorAll('[data-paragraph]')){
                const p=batch.paragraphs.find(p=>p.id===el.dataset.paragraph), marks=notes.filter(n=>n.paragraph_id===p.id&&n.fingerprint===p.fingerprint&&n.kind!=='bookmark'),chars=Array.from(p.text);
                const cuts=[...new Set([0,chars.length,...marks.flatMap(n=>[n.start_offset,n.end_offset])])].filter(v=>Number.isInteger(v)&&v>=0&&v<=chars.length).sort((a,b)=>a-b);el.replaceChildren();
                for(let i=0;i<cuts.length-1;i++){const a=cuts[i],b=cuts[i+1],over=marks.filter(n=>n.start_offset<=a&&n.end_offset>=b),part=over.length?node('mark',chars.slice(a,b).join(''),'reading-mark'):document.createTextNode(chars.slice(a,b).join(''));if(over.length){part.dataset.hand=over.some(n=>n.actor_key.startsWith('human:'))?'human':'partner';const comments=over.filter(n=>n.kind==='comment');if(comments.length){part.dataset.notes=comments.map(n=>n.id).join(',');part.tabIndex=0;part.setAttribute('role','button');part.setAttribute('aria-label','查看批注');part.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();showNoteViewer(part);}};}}el.append(part);}
            }
        }
        async function getBatch(after) {
            if(cache.has(after))return cache.get(after);
            const value=await host.api(path+'/books/'+enc(route.bid)+'?after='+after);cache.set(after,value);if(cache.size>3)cache.delete(cache.keys().next().value);return value;
        }
        async function navigate(after,offset=0,last=false) {
            const ticket=++loadTicket;stage.setAttribute('aria-busy','true');
            try {const value=await getBatch(after);if(stopped||ticket!==loadTicket)return;batch=value;batchStart=after;renderText();currentAnchor={ordinal:after,offset};layout();if(last){index=count-1;translate();currentAnchor=visibleAnchor();}void persist();}
            catch(e){feedback.textContent=e.message;translate(0,true);}finally{if(ticket===loadTicket)stage.setAttribute('aria-busy','false');}
        }
        async function turn(direction) {
            if(moving||stopped)return;moving=true;closeNote();getSelection()?.removeAllRanges();
            try {
                if(index+direction>=0&&index+direction<count){host.paper?.turn(root,direction);const from=getComputedStyle(article).transform;index+=direction;translate();currentAnchor=visibleAnchor();article.style.transform=from;void article.offsetWidth;requestAnimationFrame(()=>translate(0,true));position.textContent=book.toc.findLast(c=>c.ordinal<=currentAnchor.ordinal)?.title||book.title;host.paper?.position(index,count,position,currentAnchor.ordinal);void persist();}
                else if(direction>0&&batch.next_ordinal!==null){host.paper?.turn(root,direction);previousBatches.push(batchStart);await navigate(batch.next_ordinal);article.style.transition='none';translate(Math.min(64,stride*.18));requestAnimationFrame(()=>translate(0,true));}
                else if(direction<0&&batchStart>0){host.paper?.turn(root,direction);const previous=previousBatches.pop();if(previous!==undefined)await navigate(previous,0,true);else{const anchor={...currentAnchor};await navigate(Math.max(0,batchStart-1));layout(anchor);index=Math.max(0,index-1);translate();currentAnchor=visibleAnchor();await persist();}}
                else translate(0,true);
            }finally{setTimeout(()=>{moving=false;},reduced.matches?0:host.paper?440:220);}
        }
        function persist() {
            if(host.paper)heart.setAttribute('aria-pressed',String(notes.some(n=>n.kind==='bookmark'&&n.ordinal===currentAnchor.ordinal)));
            if(currentAnchor.ordinal>lastReadOrdinal){lastReadOrdinal=currentAnchor.ordinal;lastSeq=0;}
            root.dataset.readingOrdinal=String(currentAnchor.ordinal);root.dataset.readingOffset=String(currentAnchor.offset);
            pendingProgress={ordinal:currentAnchor.ordinal,settings:{...prefs,anchor_offset:currentAnchor.offset}};
            if(!saving){saving=(async()=>{while(pendingProgress){const value=pendingProgress;pendingProgress=null;try{await host.api(path+'/books/'+enc(route.bid)+'/progress',{method:'PUT',body:value});}catch(e){if(!stopped)feedback.textContent=e.message;}}})().finally(()=>{if(progressWrites.get(route.bid)===saving)progressWrites.delete(route.bid);saving=null;});progressWrites.set(route.bid,saving);}
            return saving;
        }
        let notesCursor=null;
        async function loadNotes(after) {const data=await host.api(path+'/books/'+enc(route.bid)+'/notes'+(after?'?after='+enc(after):''));if(stopped)return;notes=after?[...notes,...data.notes]:data.notes;notesCursor=Object.hasOwn(data,'next_cursor')?data.next_cursor:data.notes.length===50?data.notes.at(-1).id:null;paintNotes();layout(currentAnchor);if(host.paper)heart.setAttribute('aria-pressed',String(notes.some(n=>n.kind==='bookmark'&&n.ordinal===currentAnchor.ordinal)));}
        function selectionChanged() {
            if(stopped||noteEditing||drag?.swiping)return;
            const selection=getSelection();if(!selection?.rangeCount||selection.isCollapsed){annotation.hidden=true;return;}
            const range=selection.getRangeAt(0);if(!article.contains(range.startContainer)||!article.contains(range.endContainer))return;
            const anchors=[];
            for(const el of article.querySelectorAll('[data-paragraph]')){
                if(!range.intersectsNode(el))continue;
                const clipped=document.createRange();clipped.selectNodeContents(el);if(el.contains(range.startContainer))clipped.setStart(range.startContainer,range.startOffset);if(el.contains(range.endContainer))clipped.setEnd(range.endContainer,range.endOffset);
                if(clipped.collapsed||!clipped.toString())continue;
                const prefix=document.createRange();prefix.selectNodeContents(el);prefix.setEnd(clipped.startContainer,clipped.startOffset);const p=batch.paragraphs.find(p=>p.id===el.dataset.paragraph),start=Array.from(prefix.toString()).length;
                anchors.push({paragraph_id:p.id,fingerprint:p.fingerprint,start,end:start+Array.from(clipped.toString()).length});
            }
            if(!anchors.length)return;noteAnchors=anchors;
            const rects=[...range.getClientRects()].filter(r=>r.width&&r.left<innerWidth&&r.right>0),r=rects.at(-1);if(!r)return;
            annotation.hidden=false;annotation.style.left=Math.max(8,Math.min(r.right-44,stage.clientWidth-108))+'px';annotation.style.top=Math.min(r.bottom+8,root.clientHeight-60)+'px';
        }
        document.addEventListener('selectionchange',()=>{cancelAnimationFrame(selectionFrame);selectionFrame=requestAnimationFrame(selectionChanged);},{signal});article.addEventListener('pointerup',selectionChanged,{signal});
        // Only commit a horizontal gesture after intent is clear. Edge swipes and long presses stay native.
        stage.addEventListener('pointerdown',e=>{if(e.button!==0||e.clientX<24||e.clientX>innerWidth-24||!getSelection()?.isCollapsed)return;drag={x:e.clientX,y:e.clientY,t:performance.now(),id:e.pointerId,swiping:false,dx:0};},{signal});
        stage.addEventListener('pointermove',e=>{if(!drag||drag.id!==e.pointerId)return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(!drag.swiping){if(performance.now()-drag.t>350||Math.abs(dy)>12||!getSelection()?.isCollapsed){drag=null;return;}if(Math.abs(dx)<12||Math.abs(dx)<Math.abs(dy)*1.4)return;drag.swiping=true;stage.setPointerCapture(e.pointerId);}e.preventDefault();drag.dx=dx;const boundary=dx>0?index===0&&batchStart===0:index===count-1&&batch.next_ordinal===null;if(!host.paper)translate(boundary?dx*.25:dx);},{signal});
        const finishDrag=e=>{if(!drag||drag.id!==e.pointerId)return;const value=drag;drag=null;if(host.paper&&e.pointerType==='touch'&&!value.swiping&&performance.now()-value.t<300&&Math.hypot(e.clientX-value.x,e.clientY-value.y)<8){paperTap(e);paperClickUntil=performance.now()+360;}if(value.swiping){releasePoint={x:e.clientX,y:e.clientY};ignoreClick=true;setTimeout(()=>ignoreClick=false,350);if(Math.abs(value.dx)>stride*.22)void turn(value.dx<0?1:-1);else translate(0,true);}};
        stage.addEventListener('pointerup',finishDrag,{signal});stage.addEventListener('pointercancel',()=>{drag=null;translate(0,true);},{signal});
        let paperClickUntil=0;const paperTap=e=>{if(ignoreClick&&releasePoint&&Math.abs(e.clientX-releasePoint.x)<12&&Math.abs(e.clientY-releasePoint.y)<12)return;if(!getSelection()?.isCollapsed)return;if(chrome || performance.now()<ignorePaperUntil)return;const marked=e.target.closest('[data-notes]');if(marked){showNoteViewer(marked);return;}const x=e.clientX-stage.getBoundingClientRect().left;if(x<stride*.28)void turn(-1);else if(x>stride*.72)void turn(1);else setChrome(true);};stage.addEventListener('click',e=>{if(!host.paper||performance.now()>=paperClickUntil)paperTap(e);},{signal});
        stage.addEventListener('keydown',e=>{if(e.target!==stage||!getSelection()?.isCollapsed)return;if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();void turn(e.key==='ArrowRight'?1:-1);}if(e.key==='Enter'||e.key===' '){e.preventDefault();setChrome(!chrome);}},{signal});
        // A double tap anywhere in the discussion (including bubbles) returns to reading.
        // Ignore controls/editors and drags; a single tap keeps the discussion open.
        let discussionTap = null, lastDiscussionTap = null, ignorePaperUntil = 0;
        root.addEventListener('pointerdown',e=>{
            if(!chrome || !e.isPrimary || e.button!==0 || e.target.closest('button,input,textarea,.reading-popover,.reading-annotation'+(host.paper?',nav,form':''))){discussionTap=null;lastDiscussionTap=null;return;}
            discussionTap={x:e.clientX,y:e.clientY,t:performance.now()};
        },{signal});
        root.addEventListener('pointermove',e=>{if(discussionTap&&Math.hypot(e.clientX-discussionTap.x,e.clientY-discussionTap.y)>12){discussionTap=null;lastDiscussionTap=null;}},{signal});
        root.addEventListener('pointerup',e=>{
            if(!discussionTap || !chrome)return;
            const tap=discussionTap,now=performance.now();discussionTap=null;
            if(now-tap.t>300 || (host.paper && !getSelection()?.isCollapsed) || Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>12){lastDiscussionTap=null;return;}
            if(lastDiscussionTap && now-lastDiscussionTap.t<350 && Math.hypot(e.clientX-lastDiscussionTap.x,e.clientY-lastDiscussionTap.y)<28){lastDiscussionTap=null;if(host.paper)ignorePaperUntil=now+450;getSelection()?.removeAllRanges();setChrome(false);}
            else lastDiscussionTap={x:e.clientX,y:e.clientY,t:now};
        },{signal});
        root.addEventListener('pointercancel',()=>{discussionTap=null;lastDiscussionTap=null;},{signal});
        root.addEventListener('pointerdown',e=>{if(popover&&!popover.contains(e.target)&&!popover.trigger.contains(e.target))closePopover();if(!annotation.contains(e.target)&&!stage.contains(e.target)&&!noteEditing)closeNote();},{signal});
        const backLayer=()=>{if(noteViewer){closeNoteViewer();return true;}if(popover){closePopover();return true;}if(!annotation.hidden){closeNote();return true;}if(chrome){setChrome(false);return true;}return false;};readerBack=backLayer;
        document.addEventListener('keydown',e=>{if(e.key==='Escape'&&backLayer()){e.preventDefault();e.stopImmediatePropagation();}},{capture:true,signal});
        function renderChatEvent(e) {
            if(seen.has(e.id))return;seen.add(e.id);
            if(!['user_message','assistant_message'].includes(e.kind))return;
            const isHuman=e.actor_key.startsWith('human:'),person=isHuman?host.ui.state.profile:host.ui.state.partners.find(p=>p.id===e.actor_key)||{name:room.tasks.find(t=>t.agent_id===e.actor_key)?.name||'伙伴'};
            const row=node('div',undefined,'reading-chat-event '+(isHuman?'human':'assistant')),bubble=node('p',e.content,'reading-bubble');row.dataset.seq=String(e.seq);if(host.paper){const block=node('div',undefined,'study-chat-message');block.append(node('div',isHuman?'我':person.name,'study-chat-name'),bubble);row.append(avatar(person),block);}else row.append(avatar(person),bubble);
            const near=chatLog.scrollHeight-chatLog.scrollTop-chatLog.clientHeight<60,next=[...chatLog.children].find(n=>Number(n.dataset.seq)>Number(e.seq));chatLog.insertBefore(row,next||null);
            if(!host.paper&&near)chatLog.scrollTop=chatLog.scrollHeight;if(!chrome&&!isHuman&&(!host.paper||e.seq>(room.room.seen_seq??0)))heart.classList.add('unread');
        }
        async function refresh() {
            if(!room||stopped||polling||(host.paper&&document.hidden))return;polling=true;
            try {
                const data=await host.api(path+'/rooms/'+enc(route.rid)+'/events?after='+lastSeq);if(stopped)return;
                let changedNotes=false;
                for(const e of data.events){lastSeq=Math.max(lastSeq,e.seq);if(e.kind==='annotation'&&!seen.has(e.id))changedNotes=true;renderChatEvent(e);}
                room=await host.api(path+'/rooms/'+enc(route.rid));if(stopped)return;updateRoom();if(host.paper&&chrome&&(room.room.event_seq??0)>(room.room.seen_seq??0))void host.api(path+'/rooms/'+enc(route.rid)+'/control',{method:'POST',body:{action:'seen'}}).catch(()=>{});if(changedNotes&&!noteEditing&&getSelection()?.isCollapsed)await loadNotes();
            }catch(e){if(!stopped)feedback.textContent=e.message;}finally{polling=false;}
        }
        function viewport() {root.style.setProperty('--reading-height',(window.visualViewport?.height||innerHeight)+'px');root.style.setProperty('--reading-top',(window.visualViewport?.offsetTop||0)+'px');if(noteEditing)annotation.style.top=Math.max(8,root.clientHeight-64)+'px';cancelAnimationFrame(resizeFrame);resizeFrame=requestAnimationFrame(()=>layout(currentAnchor));}
        const observer=new ResizeObserver(()=>{cancelAnimationFrame(resizeFrame);resizeFrame=requestAnimationFrame(()=>layout(currentAnchor));});observer.observe(stage);
        document.fonts.ready.then(()=>{if(!stopped)layout(currentAnchor);});
        window.visualViewport?.addEventListener('resize',viewport,{signal});window.visualViewport?.addEventListener('scroll',viewport,{signal});window.addEventListener('resize',viewport,{signal});
        const timer=setInterval(()=>{if(!host.paper||room?.room.status!=='finished')void refresh();},3000);
        cleanup=()=>{stopped=true;noteViewer?.remove();noteViewer=null;controller.abort();clearInterval(timer);observer.disconnect();cancelAnimationFrame(resizeFrame);cancelAnimationFrame(selectionFrame);readerBack=()=>false;document.body.classList.remove('reading-immersive');};
        setChrome(false);updateRoom();viewport();await navigate(currentAnchor.ordinal,currentAnchor.offset);await loadNotes();await refresh();
        if(!stopped){if(route.showDiscussion&&room)setChrome(true);root.setAttribute('aria-busy','false');}
    }
    window.YanlanReading = { shelf, settings, bindings, selectBinding, reader, back() { return readerBack(); }, close() { cleanup(); }, clearPrivateState() { cleanup(); drafts.clear(); attempts.clear(); progressWrites.clear(); companionAvatars.clear(); } };
})();
