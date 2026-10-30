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
    const enc = encodeURIComponent, path = '/reading', drafts = new Map();
    let cleanup = () => { };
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
        const feedback = status(root), tools = node('nav', undefined, 'reading-actions');
        tools.append(button('书房设置', () => host.ui.go('reading-settings')));
        root.append(tools);
        const upload = node('label', '＋ EPUB / TXT', 'avatar-upload'), file = node('input');
        file.type = 'file';
        file.accept = '.epub,.txt';
        file.setAttribute('aria-label', '导入书籍');
        upload.append(file);
        root.append(upload);
        file.onchange = () => {
            const f = file.files[0];
            if (!f)
                return;
            void busy(file, feedback, async () => {
                if (f.size > 16 * 1024 * 1024)
                    throw Error('书籍最大 16 MiB');
                const body = new FormData();
                body.append('file', f);
                await host.api(path + '/import', { method: 'POST', body });
                if (root.isConnected)
                    await shelf(root, host);
            });
        };
        const data = await host.api(path + '/library');
        if (!root.isConnected)
            return;
        file.disabled = !data.enabled;
        const list = node('section', undefined, 'reading-shelf');
        list.setAttribute('aria-label', '我的书架');
        root.append(list);
        if (!data.books.length)
            list.append(node('p', '这里还空着，放一本喜欢的书吧。', 'fineprint'));
        for (const b of data.books) {
            const row = button('', () => host.ui.go('reading-reader', { bid: b.id }), 'reading-book');
            const cover = node('span', '▱', 'reading-cover');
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
    }
    async function records(root, host) {
        const body = fold(root, '共读记录');
        const feedback = status(body);
        async function load(before) {
            const data = await host.api(path + '/rooms' + (before ? '?before=' + enc(before) : ''));
            if (!root.isConnected) return;
            for (const r of data.rooms) {
                const detail = await host.api(path + '/rooms/' + enc(r.id));
                if (!root.isConnected) return;
                const names = [...new Set((detail.tasks || []).map(t => t.name).filter(Boolean))].join('、');
                body.append(button([r.title, { active:'共读中', paused:'已暂停', closing:'正在收尾', finished:'已结束', error:'待处理' }[r.status] || r.status, names].filter(Boolean).join(' · '), () => host.ui.go('reading-reader', { bid:r.book_id, rid:r.id }), 'row'));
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
            const avatar = node('span', a.name.slice(0, 1), 'avatar'); avatar.setAttribute('aria-hidden', 'true');
            const text = node('span', undefined, 'row-body');
            text.append(node('strong', a.name), node('small', saved?.title || (a.conversation_id ? '需要重新绑定' : '未绑定')));
            const arrow = node('span', '›', 'arrow'); arrow.setAttribute('aria-hidden', 'true');
            row.append(avatar, text, arrow); root.append(row);
            void host.api('/agents/' + enc(a.id) + '/avatar').then(result => {
                const id = result.avatar?.avatar_asset_id;
                if (!id || !avatar.isConnected) return;
                const image = node('img'); image.alt = ''; image.src = '/api/v1/avatar-assets/' + enc(id) + '/content';
                image.onerror = () => avatar.replaceChildren(document.createTextNode(a.name.slice(0, 1)));
                avatar.replaceChildren(image);
            }).catch(() => {});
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
        cleanup();
        root.replaceChildren();
        root.classList.add('reading-reader','paper-settings');
        root.setAttribute('aria-busy', 'true');
        const feedback = status(root), book = await host.api(path + '/books/' + enc(route.bid));
        if (!root.isConnected)
            return;
        let cachedNotes = [], notesDirty = false;
        let page = book, ordinal = Number(book.progress.current_ordinal || 0), prefs = { font: 18, line_height: 1.8, theme: 'paper', ...book.progress.settings }, room = route.rid ? await host.api(path + '/rooms/' + enc(route.rid)) : null, stopped = false, drawerOpen = false, lastSeq = 0, lastRead = -1, roomStatus, seenEvents = new Set(), timer, observer, escape = () => { }, outside = () => { };
        cleanup = () => { stopped = true; clearInterval(timer); observer?.disconnect(); document.removeEventListener('keydown', escape, true); document.removeEventListener('pointerdown', outside); };
        const toolbar = node('nav', undefined, 'reading-actions');
        const menu = fold(toolbar, '阅读'), toc = choice(menu, '目录', book.toc.map(c => [String(c.ordinal), c.title]), String(book.toc[0].ordinal));
        toc.onchange = () => void load(Number(toc.value));
        const size = field(menu, '字号', prefs.font, 'number');
        size.min = 12;
        size.max = 40;
        const height = field(menu, '行距', prefs.line_height, 'number');
        height.min = 1.4;
        height.max = 2.4;
        height.step = .1;
        const theme = choice(menu, '纸页', [['paper', '纸白'], ['sage', '浅绿'], ['night', '夜读']], prefs.theme);
        const apply = () => {
            prefs = { font: Number(size.value), line_height: Number(height.value), theme: theme.value };
            if (!Number.isInteger(prefs.font) || prefs.font < 12 || prefs.font > 40 || prefs.line_height < 1.4 || prefs.line_height > 2.4)
                return;
            article.style.fontSize = prefs.font + 'px';
            article.style.lineHeight = prefs.line_height;
            root.dataset.readingTheme = prefs.theme;
            void saveProgress();
        };
        size.onchange = height.onchange = theme.onchange = apply;
        const invite = fold(toolbar, room ? '本轮共读' : '邀请共读');
        let inviteControls;
        if (!room) {
            const settings = await host.api(path + '/settings');
            inviteControls = node('fieldset', undefined, 'reading-invite');
            inviteControls.append(node('legend', '同行伙伴'));
            for (const a of settings.agents) {
                const label = node('label', a.name), check = node('input');
                check.type = 'checkbox';
                check.value = a.id;
                check.setAttribute('aria-label', '邀请 ' + a.name);
                label.append(check);
                inviteControls.append(label);
            }
            invite.append(inviteControls);
            const minutes = field(invite, '分钟', 60, 'number');
            minutes.min = 5;
            minutes.max = 240;
            const idle = field(invite, '空闲结束（分钟）', 30, 'number');
            idle.min = 5;
            idle.max = 120;
            const calls = field(invite, '最多唤醒次数', 20, 'number');
            calls.min = 2;
            calls.max = 200;
            const randomLabel = node('label', '偶尔自主阅读', 'switch'), random = node('input');
            random.type = 'checkbox';
            random.setAttribute('aria-label', '偶尔自主阅读');
            randomLabel.append(random);
            invite.append(randomLabel);
            const start = button('开始', () => void busy(start, feedback, async () => {
                const agents = [...inviteControls.querySelectorAll('input:checked')].map(e => e.value);
                for (const a of agents)
                    await host.api(path + '/books/' + enc(route.bid) + '/grants/' + enc(a), { method: 'PUT', body: { enabled: true } });
                const result = await host.api(path + '/rooms', { method: 'POST', body: { book_id: route.bid, agent_ids: agents, minutes: Number(minutes.value), idle_minutes: Number(idle.value), max_calls: Number(calls.value), random_enabled: random.checked, operation_key: crypto.randomUUID() } });
                await host.ui.go('reading-reader', { bid: route.bid, rid: result.id });
            }));
            invite.append(start);
        }
        else {
            const label = node('p', room.room.status, 'fineprint');
            roomStatus = label;
            invite.append(label);
            for (const [title, action] of [['暂停', 'pause'], ['继续', 'resume'], ['结束并保存摘要', 'finish']]) {
                const b = button(title, () => void busy(b, feedback, async () => { await host.api(path + '/rooms/' + enc(route.rid) + '/control', { method: 'POST', body: { action } }); label.textContent = action === 'finish' ? '正在收尾，摘要保存后投递' : action === 'pause' ? '已暂停' : '共读中'; }));
                invite.append(b);
            }
            for (const t of room.tasks) {
                invite.append(node('small', t.name + ' · ' + t.status + (t.error_code ? ' · ' + t.error_code : '')));
                if (t.failed_work_id) {
                    const retry = button('重试（会使用模型额度）', () => void busy(retry, feedback, async () => { await host.api(path + '/tasks/' + enc(t.id) + '/retry', { method: 'POST', body: { work_id: t.failed_work_id, confirm_cost: true, operation_key: crypto.randomUUID() } }); feedback.textContent = '已排队重试，原失败记录保留'; }));
                    invite.append(retry);
                }
            }
        }
        const access = fold(toolbar, '访问权限');
        let accessLoaded = false;
        access.parentElement.addEventListener('toggle', async () => { if (!access.parentElement.open || accessLoaded)
            return; accessLoaded = true; try {
            const [settings, grants] = await Promise.all([host.api(path + '/settings'), host.api(path + '/books/' + enc(route.bid) + '/grants')]);
            if (!root.isConnected)
                return;
            for (const a of settings.agents) {
                const label = node('label', a.name, 'switch'), check = node('input');
                check.type = 'checkbox';
                check.checked = grants.agents.includes(a.id);
                check.setAttribute('aria-label', '允许 ' + a.name + ' 读这本书');
                label.append(check);
                access.append(label);
                check.onchange = () => { const next = check.checked; void busy(check, feedback, async () => { try {
                    await host.api(path + '/books/' + enc(route.bid) + '/grants/' + enc(a.id), { method: 'PUT', body: { enabled: next } });
                }
                catch (e) {
                    check.checked = !next;
                    throw e;
                } }); };
            }
            window.YanlanPencilSwitch?.enhance(access);
        }
        catch (e) {
            accessLoaded = false;
            feedback.textContent = e.message;
        } });
        root.append(toolbar);
        const article = node('article', undefined, 'reading-text');
        article.setAttribute('aria-label', book.title);
        root.append(article);
        const pagination = node('nav', undefined, 'reading-actions');
        root.append(pagination);
        async function saveProgress() {
            try {
                if (ordinal > lastRead) {
                    lastRead = ordinal;
                    lastSeq = 0;
                }
                await host.api(path + '/books/' + enc(route.bid) + '/progress', { method: 'PUT', body: { ordinal, settings: prefs } });
            }
            catch (e) {
                feedback.textContent = e.message;
            }
        }
        function paintNotes() { for (const element of article.querySelectorAll('[data-paragraph]')) {
            const p = page.paragraphs.find(p => p.id === element.dataset.paragraph), notes = cachedNotes.filter(n => n.paragraph_id === p.id && n.fingerprint === p.fingerprint && n.kind !== 'bookmark'), chars = Array.from(p.text), cuts = [...new Set([0, chars.length, ...notes.flatMap(n => [n.start_offset, n.end_offset])])].filter(v => Number.isInteger(v) && v >= 0 && v <= chars.length).sort((a, b) => a - b);
            element.replaceChildren();
            for (let i = 0; i < cuts.length - 1; i++) {
                const start = cuts[i], end = cuts[i + 1], over = notes.filter(n => n.start_offset <= start && n.end_offset >= end), part = over.length ? node('mark', chars.slice(start, end).join(''), 'reading-mark') : document.createTextNode(chars.slice(start, end).join(''));
                if (over.length) {
                    const human = over.some(n => n.actor_key.startsWith('human:'));
                    part.dataset.hand = human ? 'human' : 'partner';
                    part.title = over.map(n => n.author_name + (n.content ? ' · ' + n.content : '')).join(' / ');
                    part.setAttribute('aria-label', over.map(n => n.author_name + '的' + (n.kind === 'comment' ? '批注' : '划线')).join('、') + '：' + chars.slice(start, end).join(''));
                }
                element.append(part);
            }
        } }
        async function load(after) {
            try {
                page = after === 0 ? book : await host.api(path + '/books/' + enc(route.bid) + '?after=' + after);
                if (stopped)
                    return;
                observer?.disconnect();
                article.replaceChildren(node('h2', page.toc.findLast(c => c.ordinal <= after)?.title || book.title));
                for (const p of page.paragraphs) {
                    const paragraph = node('p', p.text);
                    paragraph.dataset.paragraph = p.id;
                    paragraph.dataset.ordinal = p.ordinal;
                    paragraph.tabIndex = 0;
                    article.append(paragraph);
                }
                pagination.replaceChildren();
                if (after > 0)
                    pagination.append(button('上一页', () => void load(Math.max(0, after - 30))));
                if (page.next_ordinal !== null)
                    pagination.append(button('下一页', () => void load(page.next_ordinal)));
                observer = new IntersectionObserver(entries => {
                    const visible = entries.filter(e => e.isIntersecting).map(e => Number(e.target.dataset.ordinal));
                    if (visible.length) {
                        ordinal = Math.max(...visible);
                        void saveProgress();
                    }
                }, { threshold: .6 });
                for (const p of article.querySelectorAll('p[data-paragraph]'))
                    observer.observe(p);
                paintNotes();
                apply();
            }
            catch (e) {
                feedback.textContent = e.message;
            }
        }
        const annotation = fold(root, '笔记'), comment = node('textarea');
        comment.rows = 3;
        comment.placeholder = '写在页边的话';
        comment.setAttribute('aria-label', '批注内容');
        annotation.append(comment);
        const visibility = choice(annotation, '可见范围', [['private', '仅自己'], ...(room ? [['shared', '本轮参与者']] : [])], 'private');
        const noteButton = button('保存选区批注', () => void busy(noteButton, feedback, async () => {
            const selection = getSelection(), range = savedRange || (selection?.rangeCount ? selection.getRangeAt(0) : null);
            let paragraph = range?.startContainer?.parentElement?.closest('[data-paragraph]');
            if (!paragraph || !article.contains(paragraph) || !range)
                throw Error('请先选中同一段中的文字');
            if (!paragraph.contains(range.endContainer))
                throw Error('请在同一段中选择文字');
            const prefix = range.cloneRange();
            prefix.selectNodeContents(paragraph);
            prefix.setEnd(range.startContainer, range.startOffset);
            const p = page.paragraphs.find(p => p.id === paragraph.dataset.paragraph), start = Array.from(prefix.toString()).length, end = start + Array.from(range.toString()).length;
            await host.api(path + '/books/' + enc(route.bid) + '/notes', { method: 'POST', body: { paragraph_id: p.id, fingerprint: p.fingerprint, start, end, kind: comment.value.trim() ? 'comment' : 'highlight', content: comment.value, ...(room ? { room_id: route.rid } : {}), visibility: visibility.value === 'shared' ? ['human', ...room.tasks.map(t => t.agent_id)] : ['human'], operation_key: crypto.randomUUID() } });
            comment.value = '';
            feedback.textContent = '已保存';
            await loadNotes();
        }));
        // Save a selection before touching controls/IME; text offsets remain Unicode-based.
        let savedRange = null;
        article.addEventListener('pointerup', () => {
            const s = getSelection();
            if (s?.rangeCount && article.contains(s.anchorNode))
                savedRange = s.getRangeAt(0).cloneRange();
        });
        noteButton.addEventListener('pointerdown', () => {
            if (savedRange) {
                const s = getSelection();
                s.removeAllRanges();
                s.addRange(savedRange);
            }
        });
        annotation.append(noteButton);
        const bookmark = button('书签', () => void busy(bookmark, feedback, async () => { const p = page.paragraphs.find(p => p.ordinal === ordinal) || page.paragraphs[0]; await host.api(path + '/books/' + enc(route.bid) + '/notes', { method: 'POST', body: { paragraph_id: p.id, fingerprint: p.fingerprint, kind: 'bookmark', operation_key: crypto.randomUUID() } }); await loadNotes(); }));
        annotation.append(bookmark);
        const notes = node('div');
        annotation.append(notes);
        async function loadNotes(after) {
            const data = await host.api(path + '/books/' + enc(route.bid) + '/notes' + (after ? '?after=' + enc(after) : ''));
            if (stopped)
                return;
            if (!after) {
                notes.replaceChildren();
                cachedNotes = [];
            }
            cachedNotes.push(...data.notes);
            paintNotes();
            for (const n of data.notes) {
                const b = button((n.kind === 'bookmark' ? '◇ ' : n.author_name + ' · ') + (n.content || '划线'), () => void load(n.ordinal), 'reading-note');
                notes.append(b);
            }
            if (data.notes.length === 50) {
                const more = button('更多笔记', () => void busy(more, feedback, async () => { await loadNotes(data.notes.at(-1).id); more.remove(); }));
                notes.append(more);
            }
        }
        let panel, chatInput, chatLog, chatButton, target, notify, send, previousFocus;
        escape = e => {
            if (e.key === 'Escape' && drawerOpen) {
                e.preventDefault();
                e.stopImmediatePropagation();
                closeDrawer();
            }
        };
        outside = e => {
            if (drawerOpen && !panel.contains(e.target) && !chatButton.contains(e.target))
                closeDrawer();
        };
        function closeDrawer() {
            if (!panel)
                return;
            drawerOpen = false;
            drafts.set(route.rid, chatInput.value);
            panel.hidden = true;
            chatButton.setAttribute('aria-expanded', 'false');
            previousFocus?.focus?.({ preventScroll: true });
        }
        if (room?.tasks.length) {
            chatButton = button('共读', () => {
                previousFocus = document.activeElement;
                drawerOpen = !drawerOpen;
                panel.hidden = !drawerOpen;
                chatButton.setAttribute('aria-expanded', String(drawerOpen));
                if (drawerOpen)
                    void host.api(path + '/rooms/' + enc(route.rid) + '/control', { method: 'POST', body: { action: 'seen' } }).catch(() => { });
            }, 'reading-chat-open');
            chatButton.setAttribute('aria-expanded', 'false');
            chatButton.setAttribute('aria-controls', 'reading-chat-panel');
            root.append(chatButton);
            panel = node('section', undefined, 'reading-chat-panel');
            panel.id = 'reading-chat-panel';
            panel.hidden = true;
            panel.setAttribute('role', 'region');
            panel.setAttribute('aria-label', '共读消息');
            chatLog = node('div', undefined, 'reading-chat-log');
            chatLog.setAttribute('role', 'log');
            panel.append(chatLog);
            target = choice(panel, '收件伙伴', room.tasks.map(t => [t.id, t.name]), room.tasks[0].id);
            notify = choice(panel, '发送方式', [['notify', '发送并通知'], ['leave', '仅留言']], 'notify');
            chatInput = node('textarea');
            chatInput.rows = 2;
            chatInput.setAttribute('aria-label', '共读消息');
            chatInput.value = drafts.get(route.rid) || '';
            chatInput.oninput = () => drafts.set(route.rid, chatInput.value);
            panel.append(chatInput);
            send = button('发送', () => void busy(send, feedback, async () => {
                const content = chatInput.value.trim();
                if (!content)
                    return;
                await host.api(path + '/rooms/' + enc(route.rid) + '/send', { method: 'POST', body: { content, task_id: target.value, notify: notify.value === 'notify', operation_key: crypto.randomUUID() } });
                chatInput.value = '';
                drafts.delete(route.rid);
                await refreshEvents();
            }), 'primary');
            panel.append(send);
            root.append(panel);
            document.addEventListener('keydown', escape, true);
            document.addEventListener('pointerdown', outside);
        }
        async function refreshEvents() {
            if (!room || stopped)
                return;
            try {
                const data = await host.api(path + '/rooms/' + enc(route.rid) + '/events?after=' + lastSeq);
                if (stopped)
                    return;
                for (const e of data.events) {
                    lastSeq = Math.max(lastSeq, e.seq);
                    if (seenEvents.has(e.id))
                        continue;
                    seenEvents.add(e.id);
                    if (e.kind === 'annotation')
                        notesDirty = true;
                    if (chatLog) {
                        const near = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 60;
                        chatLog.append(node('p', (e.actor_key.startsWith('human:') ? '我' : room.tasks.find(t => t.agent_id === e.actor_key)?.name || '伙伴') + ' · ' + e.content, 'reading-chat-event'));
                        if (near)
                            chatLog.scrollTop = chatLog.scrollHeight;
                        if (!drawerOpen && e.kind === 'assistant_message') {
                            chatButton.textContent = '共读 · 新消息';
                            chatButton.setAttribute('aria-label', '共读，有新消息');
                        }
                    }
                }
                if (notesDirty && document.activeElement !== comment && (!getSelection() || getSelection().isCollapsed)) {
                    notesDirty = false;
                    await loadNotes();
                }
                const latest = await host.api(path + '/rooms/' + enc(route.rid));
                if (stopped)
                    return;
                room = latest;
                if (roomStatus)
                    roomStatus.textContent = (latest.tasks.some(t => t.status === 'error') ? '需要查看 · ' + (latest.tasks.find(t => t.status === 'error')?.error_code || '共读未完成') : ({ active: '共读中', paused: '已暂停', closing: '正在收尾', finished: '已结束', error: '需要查看' }[latest.room.status] || latest.room.status));
                if (send)
                    send.disabled = latest.room.status !== 'active';
            }
            catch (e) {
                feedback.textContent = e.message;
            }
        }
        timer = setInterval(() => {
            if (!root.isConnected) {
                cleanup();
                return;
            }
            void refreshEvents();
        }, 3000);
        await load(ordinal);
        await loadNotes();
        await refreshEvents();
        window.YanlanPencilSwitch?.enhance(root);
        root.setAttribute('aria-busy', 'false');
    }
    window.YanlanReading = { shelf, settings, bindings, selectBinding, reader, back() {
            const p = document.getElementById('reading-chat-panel');
            if (p && !p.hidden) {
                document.querySelector('.reading-chat-open')?.click();
                return true;
            }
            return false;
        }, close() { cleanup(); }, clearPrivateState() { cleanup(); drafts.clear(); } };
})();
