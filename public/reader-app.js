/* 墨韵书阁 reader app v2 */
(function () {
  const state = {
    books: [], currentBook: null, currentRoles: [], currentChapters: [],
    currentTab: 'chapters', readingChapter: null, writingStatus: null, config: null,
    theme: localStorage.getItem('inkos_theme') || 'sepia',
    fontSize: parseInt(localStorage.getItem('inkos_fontsize') || '19', 10),
    fontFamily: localStorage.getItem('inkos_font') || 'serif',
    readerWidth: parseInt(localStorage.getItem('inkos_width') || '820', 10),
    lineHeight: parseFloat(localStorage.getItem('inkos_lh') || '1.95'),
    portraitMode: localStorage.getItem('inkos_portrait_mode') || 'clothed',
    chromeHidden: false, assistantOpen: false, assistantThread: 'default',
  };

  function applyPreferences() {
    document.documentElement.setAttribute('data-theme', state.theme);
    document.querySelectorAll('.theme-dot').forEach((el) => el.classList.toggle('active', el.classList.contains('dot-' + state.theme)));
    const fontMap = {
      serif: '"Noto Serif SC","Source Han Serif SC","Songti SC",serif',
      kaiti: '"Kaiti SC","STKaiti","KaiTi",serif',
      sans: '-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
    };
    document.documentElement.style.setProperty('--reader-font', fontMap[state.fontFamily] || fontMap.serif);
    document.documentElement.style.setProperty('--reader-size', state.fontSize + 'px');
    document.documentElement.style.setProperty('--reader-width', state.readerWidth + 'px');
    document.documentElement.style.setProperty('--reader-lh', String(state.lineHeight));
  }
  function setTheme(t) { state.theme = t; localStorage.setItem('inkos_theme', t); applyPreferences(); }
  function setFontSize(delta) { state.fontSize = Math.max(14, Math.min(30, state.fontSize + delta)); localStorage.setItem('inkos_fontsize', String(state.fontSize)); applyPreferences(); const l = document.getElementById('fontSizeLabel'); if (l) l.textContent = state.fontSize + 'px'; }
  function setFontFamily(f) { state.fontFamily = f; localStorage.setItem('inkos_font', f); applyPreferences(); }
  function setReaderWidth(w) { state.readerWidth = w; localStorage.setItem('inkos_width', String(w)); applyPreferences(); }
  function setLineHeight(v) { state.lineHeight = v; localStorage.setItem('inkos_lh', String(v)); applyPreferences(); const l = document.getElementById('lhLabel'); if (l) l.textContent = v.toFixed(2); }

  function escapeHtml(str) { return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function formatTime(iso) { if (!iso) return '刚刚'; try { return new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Singapore', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return iso; } }
  function encodeBook(id) { return encodeURIComponent(id); }

  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts });
    if (res.status === 401) { location.reload(); throw new Error('Unauthorized'); }
    return res.json();
  }

  function getLastPos(bookId) {
    try { const raw = localStorage.getItem('inkos_lastpos_' + bookId); if (raw) { const o = JSON.parse(raw); if (o && o.chapterNum) return o; } } catch {}
    const chap = parseInt(localStorage.getItem('inkos_progress_' + bookId) || '0', 10);
    return chap > 0 ? { chapterNum: chap, percent: 0, updatedAt: null } : null;
  }
  function saveLastPos(bookId, chapterNum, percent) {
    const payload = { chapterNum: Number(chapterNum) || 1, percent: Math.max(0, Math.min(1, Number(percent) || 0)), updatedAt: new Date().toISOString() };
    localStorage.setItem('inkos_lastpos_' + bookId, JSON.stringify(payload));
    localStorage.setItem('inkos_progress_' + bookId, String(payload.chapterNum));
    queueCloudBookmarks(bookId);
    return payload;
  }
  function getScrollPercent() { const el = document.documentElement; const max = Math.max(1, (el.scrollHeight || 1) - (window.innerHeight || 1)); return Math.max(0, Math.min(1, window.scrollY / max)); }
  function restoreScrollPercent(percent) { const p = Math.max(0, Math.min(1, Number(percent) || 0)); requestAnimationFrame(() => { const el = document.documentElement; const max = Math.max(0, (el.scrollHeight || 0) - (window.innerHeight || 0)); window.scrollTo({ top: Math.round(max * p), behavior: 'auto' }); }); }
  function getBookmarks(bookId) { try { const arr = JSON.parse(localStorage.getItem('inkos_bookmarks_' + bookId) || '[]'); return Array.isArray(arr) ? arr : []; } catch { return []; } }
  function setBookmarks(bookId, list) { localStorage.setItem('inkos_bookmarks_' + bookId, JSON.stringify(list || [])); queueCloudBookmarks(bookId); }
  function getVisibleSnippet() {
    const nodes = Array.from(document.querySelectorAll('.reader-content p'));
    const mid = window.scrollY + window.innerHeight * 0.35;
    for (const p of nodes) { const top = p.offsetTop, bottom = top + p.offsetHeight; if (bottom >= mid) return (p.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 72); }
    return (nodes[0]?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 72);
  }
  function showReaderToast(msg) {
    let el = document.getElementById('bookmarkToast');
    if (!el) { el = document.createElement('div'); el.id = 'bookmarkToast'; el.className = 'bookmark-toast'; document.body.appendChild(el); }
    el.textContent = msg; el.classList.add('show');
    clearTimeout(window.__bookmarkToastTimer);
    window.__bookmarkToastTimer = setTimeout(() => el.classList.remove('show'), 1800);
  }
  function persistCurrentReadingPos() { const b = state.currentBook, ch = state.readingChapter; if (!b || !ch) return; saveLastPos(b.id, ch.chapter_num, getScrollPercent()); updateReadProgressBar(); }
  function updateReadProgressBar() { const bar = document.getElementById('readerProgress'); if (bar) bar.style.width = (getScrollPercent() * 100).toFixed(2) + '%'; }
  function addBookmarkHere() {
    const b = state.currentBook, ch = state.readingChapter; if (!b || !ch) return;
    const percent = getScrollPercent(); const list = getBookmarks(b.id);
    list.unshift({ id: 'bm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7), chapterNum: ch.chapter_num, title: ch.title || '', percent, snippet: getVisibleSnippet() || ('第' + ch.chapter_num + '章'), createdAt: new Date().toISOString() });
    setBookmarks(b.id, list.slice(0, 200)); saveLastPos(b.id, ch.chapter_num, percent); showReaderToast('已添加书签 · 第' + ch.chapter_num + '章');
  }
  function removeBookmark(bookId, bookmarkId) { setBookmarks(bookId, getBookmarks(bookId).filter((x) => x.id !== bookmarkId)); openBookmarksDrawer(); }
  async function jumpToLastRead(bookId) { const pos = getLastPos(bookId); if (!pos) { showReaderToast('还没有阅读记录'); return; } await openChapter(bookId, pos.chapterNum, { restorePercent: pos.percent }); }
  async function jumpToBookmark(bookId, bookmarkId) { const bm = getBookmarks(bookId).find((x) => x.id === bookmarkId); if (!bm) return; closeModal(); await openChapter(bookId, bm.chapterNum, { restorePercent: bm.percent }); }

  let cloudBmTimer = null;
  function queueCloudBookmarks(bookId) {
    clearTimeout(cloudBmTimer);
    cloudBmTimer = setTimeout(async () => {
      try { await api('/api/bookmarks', { method: 'POST', body: JSON.stringify({ book_id: bookId, bookmarks: getBookmarks(bookId), lastPos: getLastPos(bookId) }) }); } catch {}
    }, 1200);
  }
  async function pullCloudBookmarks(bookId) {
    try {
      const data = await api('/api/bookmarks?book_id=' + encodeURIComponent(bookId));
      if (Array.isArray(data.bookmarks) && data.bookmarks.length) {
        const local = getBookmarks(bookId);
        if (!local.length) setBookmarks(bookId, data.bookmarks.map((b) => ({ id: b.id, chapterNum: b.chapter_num, title: b.title, percent: b.percent, snippet: b.snippet, createdAt: b.created_at })));
      }
      if (data.lastPos && !getLastPos(bookId)) saveLastPos(bookId, data.lastPos.chapter_num, data.lastPos.scroll_pct);
    } catch {}
  }

  function openBookmarksDrawer() {
    const b = state.currentBook; if (!b) return;
    const list = getBookmarks(b.id); const pos = getLastPos(b.id);
    const modal = document.getElementById('modalContent');
    modal.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:12px;"><h3 style="margin:0;">书签 · 《' + escapeHtml(b.title) + '》</h3><button class="btn" onclick="closeModal()">关闭</button></div>' +
      (pos ? ('<div style="margin-bottom:14px;padding:12px 14px;border:1px solid var(--border);border-radius:12px;background:var(--bg-elevated);display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;"><div><div style="font-weight:700;">上次看到这</div><div style="font-size:13px;color:var(--text-secondary);margin-top:4px;">第 ' + pos.chapterNum + ' 章 · 约 ' + Math.round((pos.percent || 0) * 100) + '% · ' + (pos.updatedAt ? formatTime(pos.updatedAt) : '较早记录') + '</div></div><button class="btn btn-primary" onclick="closeModal();jumpToLastRead(\'' + escapeHtml(b.id) + '\')">跳转</button></div>') : '<p style="color:var(--text-secondary);font-size:14px;">还没有「上次看到这」记录。</p>') +
      (list.length ? list.map((bm) => '<div class="bookmark-list-item"><div class="bookmark-list-main" onclick="jumpToBookmark(\'' + escapeHtml(b.id) + '\',\'' + escapeHtml(bm.id) + '\')"><div class="bookmark-list-title">第' + bm.chapterNum + '章 ' + escapeHtml(bm.title || '') + '</div><div class="bookmark-list-snippet">' + escapeHtml(bm.snippet || '') + '</div><div class="bookmark-list-meta">约 ' + Math.round((bm.percent || 0) * 100) + '% · ' + formatTime(bm.createdAt) + '</div></div><button class="btn" onclick="event.stopPropagation();removeBookmark(\'' + escapeHtml(b.id) + '\',\'' + escapeHtml(bm.id) + '\')">删除</button></div>').join('') : '<p style="color:var(--text-secondary);font-size:14px;margin-top:8px;">暂无书签。</p>');
    document.getElementById('modalBackdrop').classList.add('open');
  }

  function startReadingPosTracker() {
    stopReadingPosTracker();
    window.__readingPosTimer = setInterval(() => { if (!state.readingChapter || !state.currentBook) return; persistCurrentReadingPos(); }, 2500);
    window.__onReadingScroll = () => { clearTimeout(window.__readingScrollDebounce); window.__readingScrollDebounce = setTimeout(persistCurrentReadingPos, 400); updateReadProgressBar(); };
    window.addEventListener('scroll', window.__onReadingScroll, { passive: true });
    window.addEventListener('pagehide', persistCurrentReadingPos);
  }
  function stopReadingPosTracker() {
    if (window.__readingPosTimer) { clearInterval(window.__readingPosTimer); window.__readingPosTimer = null; }
    if (window.__onReadingScroll) { window.removeEventListener('scroll', window.__onReadingScroll); window.__onReadingScroll = null; }
  }

  function renderMarkdown(md) {
    if (!md) return '<p style="color:var(--text-secondary)">暂无内容</p>';
    const lines = String(md).replace(/\r\n/g, '\n').split('\n');
    let html = '', inTable = false, inList = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('|') && line.endsWith('|')) {
        if (inList) { html += '</ul>'; inList = false; }
        const cells = line.slice(1, -1).split('|').map((c) => c.trim());
        if (cells.every((c) => /^[-:\s]+$/.test(c))) continue;
        if (!inTable) { html += '<table><thead><tr>' + cells.map((c) => '<th>' + formatInline(c) + '</th>').join('') + '</tr></thead><tbody>'; inTable = true; }
        else html += '<tr>' + cells.map((c) => '<td>' + formatInline(c) + '</td>').join('') + '</tr>';
        continue;
      } else if (inTable) { html += '</tbody></table>'; inTable = false; }
      if (!line) { if (inList) { html += '</ul>'; inList = false; } continue; }
      if (line.startsWith('### ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h3>' + formatInline(line.slice(4)) + '</h3>'; }
      else if (line.startsWith('## ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h2>' + formatInline(line.slice(3)) + '</h2>'; }
      else if (line.startsWith('# ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h1>' + formatInline(line.slice(2)) + '</h1>'; }
      else if (line.startsWith('- ') || line.startsWith('* ')) { if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + formatInline(line.slice(2)) + '</li>'; }
      else if (line.startsWith('> ')) { if (inList) { html += '</ul>'; inList = false; } html += '<blockquote style="border-left:3px solid var(--accent);padding-left:12px;color:var(--text-secondary);margin:10px 0;">' + formatInline(line.slice(2)) + '</blockquote>'; }
      else { if (inList) { html += '</ul>'; inList = false; } html += '<p>' + formatInline(line) + '</p>'; }
    }
    if (inList) html += '</ul>'; if (inTable) html += '</tbody></table>';
    return html;
  }
  function formatInline(text) { return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`(.+?)`/g, '<code style="background:var(--bg-elevated);padding:2px 5px;border-radius:4px;">$1</code>'); }

  function statusPillHtml(ws) {
    if (!ws) return '<span class="status-pill is-idle"><span class="live-dot"></span>待命</span>';
    const st = ws.state || 'idle';
    const cls = st === 'writing' ? 'is-writing' : (st === 'error' ? 'is-error' : 'is-idle');
    const label = st === 'writing' ? ('连载中 · 第' + (ws.writing_chapter || '?') + '章 · ' + (ws.stage || '')) : (st === 'error' ? '写作异常' : ('已完成第' + (ws.last_chapter || 0) + '章'));
    return '<span class="status-pill ' + cls + '" title="' + escapeHtml((ws.model || '') + ' / ' + (ws.reasoning || '') + ' / ' + (ws.detail || '')) + '"><span class="live-dot"></span>' + escapeHtml(label) + '</span>';
  }
  function writingLineHtml(ws) {
    if (!ws) return '';
    if (ws.state === 'writing') return '<div class="writing-line"><span class="live-dot"></span>正在写第 ' + (ws.writing_chapter || '?') + ' 章 · ' + escapeHtml(ws.stage || '') + ' · ' + escapeHtml(ws.model || '') + (ws.reasoning ? (' · reasoning ' + escapeHtml(ws.reasoning)) : '') + '</div>';
    if (ws.state === 'error') return '<div class="writing-line" style="color:var(--danger)">写作异常：' + escapeHtml(ws.detail || ws.stage || '') + '</div>';
    return '';
  }

  // One line about the separate intimacy-expansion pass (books.intimacy_status, JSON written by the local sync).
  function intimacyLineHtml(b) {
    let s = null; try { s = b && b.intimacy_status ? JSON.parse(b.intimacy_status) : null; } catch { s = null; }
    if (!s || !s.applied) return '';
    const done = s.state === 'done';
    return '<div class="writing-line" title="' + escapeHtml((s.model || '') + (s.updatedAt ? ' · 更新于 ' + s.updatedAt.slice(0, 16).replace('T', ' ') : '')) + '">' + (done ? '' : '<span class="live-dot"></span>') + '亲密戏扩写（' + escapeHtml(s.label || '') + '）：已扩写 ' + s.applied + ' 章' + (s.detail ? '（' + escapeHtml(s.detail) + '）' : '') + (done ? ' · 已完成' : ' · 进行中') + '</div>';
  }
  async function loadConfig() { try { state.config = await api('/api/config'); } catch { state.config = { grokbotAgentId: '' }; } }
  async function refreshWritingStatus(bookId) {
    try {
      const q = bookId ? ('?book_id=' + encodeURIComponent(bookId)) : '';
      const data = await api('/api/writing-status' + q);
      if (bookId) state.writingStatus = data.status; else if (data.statuses && data.statuses[0]) state.writingStatus = data.statuses[0];
      const el = document.getElementById('globalStatus'); if (el) el.innerHTML = statusPillHtml(state.writingStatus);
      const line = document.getElementById('bookWritingLine'); if (line) line.innerHTML = writingLineHtml(state.writingStatus);
    } catch {}
  }

  function parseHash() {
    const h = location.hash || '';
    let m = h.match(/^#read\/([^/]+)\/(\d+)/); if (m) return { view: 'read', bookId: decodeURIComponent(m[1]), chap: parseInt(m[2], 10) };
    m = h.match(/^#book\/([^/]+)(?:\/(chapters|outline|roles|hooks))?/); if (m) return { view: 'book', bookId: decodeURIComponent(m[1]), tab: m[2] || 'chapters' };
    return { view: 'home' };
  }
  async function routeFromHash() {
    const r = parseHash();
    if (r.view === 'read') await openChapter(r.bookId, r.chap, { fromHash: true });
    else if (r.view === 'book') { state.currentTab = r.tab || 'chapters'; await openBook(r.bookId, r.tab, { fromHash: true }); }
    else await loadBookshelf();
  }

  async function navigateHome() { location.hash = ''; await loadBookshelf(); }
  async function loadBookshelf() {
    persistCurrentReadingPos(); stopReadingPosTracker(); document.body.classList.remove('reader-mode');
    const data = await api('/api/books'); state.books = data.books || []; state.currentBook = null; state.readingChapter = null;
    await refreshWritingStatus();
    const root = document.getElementById('appRoot');
    const totalWords = state.books.reduce((a, b) => a + (b.word_count || 0), 0);
    const totalChaps = state.books.reduce((a, b) => a + (b.chapter_count || 0), 0);
    root.innerHTML = '<div class="shelf-header"><div class="shelf-title"><h1>私人藏书阁</h1><p>宣纸气质书城 · 桌面/移动双端 · 与 Grok Bot 原生协作 · 累计 ' + (totalWords / 10000).toFixed(2) + ' 万字 / ' + totalChaps + ' 章</p></div><div>' + statusPillHtml(state.writingStatus) + '</div></div><div class="books-grid">' +
      state.books.map((b) => {
        let tags = []; try { tags = JSON.parse(b.tags_json || '[]'); } catch {}
        const lastPos = getLastPos(b.id); const bmCount = getBookmarks(b.id).length; const ws = b.writing_status;
        const pct = Math.min(100, Math.round(((b.chapter_count || 0) / (b.target_chapters || 500)) * 100));
        return '<div class="book-card" onclick="openBook(\'' + escapeHtml(b.id) + '\')"><div class="book-cover" style="background:linear-gradient(145deg,' + escapeHtml(b.cover_color || '#8c2d19') + ',#1f1916);"><span class="book-cover-genre">' + escapeHtml(b.genre || '都市重生') + '</span><div class="book-cover-title">' + escapeHtml(b.title) + '</div><div class="book-cover-author">' + escapeHtml(b.author || 'InkOS') + ' 著</div></div><div class="book-info"><div><div class="book-title">' + escapeHtml(b.title) + '</div><div class="book-tags"><span class="tag tag-accent">' + escapeHtml(b.status || '连载中') + '</span><span class="tag">已更 ' + (b.chapter_count || 0) + '/' + (b.target_chapters || 500) + ' 章</span>' + tags.slice(0, 2).map((t) => '<span class="tag">' + escapeHtml(t) + '</span>').join('') + '</div><div class="book-desc">' + escapeHtml(b.summary || '点击查看分卷大纲、角色卡与连载正文…') + '</div>' + writingLineHtml(ws) + '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div></div><div class="book-meta"><span>' + (lastPos ? ('继续：第' + lastPos.chapterNum + '章 · ' + Math.round((lastPos.percent || 0) * 100) + '%' + (bmCount ? (' · 书签' + bmCount) : '')) : (b.latest_chapter_num ? ('最新：第' + b.latest_chapter_num + '章 ' + escapeHtml(b.latest_chapter_title)) : '大纲已就绪')) + '</span><span>' + ((b.word_count || 0) / 10000).toFixed(2) + '万字</span></div></div></div>';
      }).join('') + '</div>';
  }

  async function openBook(bookId, tab, opts = {}) {
    persistCurrentReadingPos(); stopReadingPosTracker(); document.body.classList.remove('reader-mode');
    if (tab) state.currentTab = tab;
    if (!opts.fromHash) location.hash = '#book/' + encodeBook(bookId) + '/' + (state.currentTab || 'chapters');
    const data = await api('/api/books/' + encodeBook(bookId));
    state.currentBook = data.book; state.currentRoles = data.roles || []; state.currentChapters = data.chapters || []; state.readingChapter = null; state.writingStatus = data.writing_status || null;
    await pullCloudBookmarks(bookId); renderBookDetail(); refreshWritingStatus(bookId);
  }

  function feedbackFormHtml(targetType) {
    const b = state.currentBook; if (!b) return '';
    return '<div class="feedback-card"><h3>向 Grok Bot 提交修改意见</h3><p style="margin:0 0 8px;color:var(--text-secondary);font-size:13px;">意见会入库；配置 webhook 例程后会自动唤醒助手。</p><textarea id="feedbackNote" placeholder="例如：第1卷节奏偏慢；江若溪外貌再浓一点…"></textarea><div class="feedback-actions"><button class="btn btn-primary" onclick="submitFeedback(\'' + escapeHtml(targetType) + '\')">提交修改意见</button><button class="btn" onclick="handoffFeedbackToBot(\'' + escapeHtml(targetType) + '\')">一键带到 Bot</button></div></div>';
  }
  async function submitFeedback(targetType) {
    const b = state.currentBook; const note = (document.getElementById('feedbackNote') || {}).value || '';
    if (!note.trim()) { showReaderToast('请先填写意见'); return; }
    const data = await api('/api/feedback', { method: 'POST', body: JSON.stringify({ book_id: b.id, target_type: targetType, note: note.trim() }) });
    showReaderToast(data.message || '已提交');
    if (document.getElementById('feedbackNote')) document.getElementById('feedbackNote').value = '';
  }
  function handoffFeedbackToBot(targetType) {
    const b = state.currentBook; const note = ((document.getElementById('feedbackNote') || {}).value || '').trim() || ('请帮我审阅并修改《' + b.title + '》的' + targetType + '设定');
    openBotHandoff('【墨韵书阁修改意见】书：《' + b.title + '》\n目标：' + targetType + '\n阅读页：' + location.origin + '/#book/' + encodeBook(b.id) + '/' + (targetType === 'roles' ? 'roles' : targetType === 'hooks' ? 'hooks' : 'outline') + '\n\n意见：\n' + note);
  }

  // Continued in part 2 file write...

  const CN_NUM_LIST = ['一','二','三','四','五','六','七','八','九','十'];
  const CN_VOL = { '一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10 };
  function buildVolumeSectionMeta(volumeMap) {
    const titles = {}, order = [];
    for (const line of String(volumeMap || '').split('\n')) {
      const m = line.match(/^#{1,4}\s*(第([一二三四五六七八九十]|\d+)卷[^\n]*)$/);
      if (!m) continue;
      const raw = m[2]; const n = CN_VOL[raw] || parseInt(raw, 10);
      if (!n || n < 1 || n > 10) continue;
      const cn = CN_NUM_LIST[n - 1]; if (titles[cn]) continue;
      titles[cn] = m[1].replace(/\*+/g, '').trim(); order.push(n);
    }
    const nums = order.length ? order : [1,2,3,4,5];
    return [{ key:'male', title:'男主角', badge:'男主角' }]
      .concat(nums.map((n) => { const c = CN_NUM_LIST[n-1]; return { key:'v'+n, title: titles[c] ? (titles[c] + ' · 女主') : ('第' + c + '卷女主'), badge: '第' + c + '卷' }; }))
      .concat([{ key:'villain', title:'反派与配角', badge:'反派/配角' }]);
  }
  let VOLUME_SECTION_META = buildVolumeSectionMeta('');
  const PORTRAIT_NAME_ALIAS = { '罗敷（罗玉娇）': '罗玉娇', '罗玉娇': '罗玉娇' };
  function extractVolumeNumber(text) {
    if (!text) return null;
    const arabic = String(text).match(/第(\d{1,2})卷/);
    if (arabic) { const n = parseInt(arabic[1], 10); if (n >= 1 && n <= 10) return n; }
    const cn = String(text).match(/第([一二三四五六七八九十])卷/);
    if (cn && CN_VOL[cn[1]]) return CN_VOL[cn[1]];
    return null;
  }
  function portraitFileStem(name) {
    const raw = String(name || '').trim(); if (!raw) return '';
    if (PORTRAIT_NAME_ALIAS[raw]) return PORTRAIT_NAME_ALIAS[raw];
    const paren = raw.match(/（([^）]+)）/);
    if (paren) { const inner = paren[1].trim(); if (/[\u4e00-\u9fff]/.test(inner)) return inner; }
    if (raw.includes('（')) return raw.split('（')[0].trim();
    return raw;
  }
  function portraitUrlFor(name, isLingerie) {
    const stem = portraitFileStem(name); if (!stem) return '';
    return '/portraits/' + encodeURIComponent(stem + (isLingerie ? '_内衣' : '')) + '.jpg';
  }
  function shortenRoleHeading(title) {
    const t = String(title || '').trim(); if (!t) return t;
    if (t.includes('容貌风格')) return '设定';
    if (t.includes('外貌')) return '外貌';
    if (t.includes('欢好') || t.includes('攻略')) return '攻略弧线';
    if (t.includes('定位')) return '定位';
    if (t.includes('金手指')) return '金手指';
    return t.length > 18 ? t.slice(0, 18) : t;
  }
  function cleanRoleContentForDisplay(md) {
    if (!md) return '';
    const lines = String(md).replace(/\r\n/g, '\n').split('\n'); const out = []; let skip = false;
    for (const raw of lines) {
      const trimmed = raw.trim(); const hm = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (hm) { const title = hm[2].replace(/\*+/g, '').trim(); if (title.startsWith('说话方式')) { skip = true; continue; } skip = false; out.push(hm[1] + ' ' + shortenRoleHeading(title)); continue; }
      if (skip) continue; out.push(raw);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function classifyRoleVolume(r) {
    const tag = r.role_tag || '';
    if (tag === '男主角' || (r.content || '').includes('男主角')) return 'male';
    if (tag === '反派' || (r.content || '').includes('反派')) return 'villain';
    const n = extractVolumeNumber(tag) || extractVolumeNumber(r.content) || 1;
    return 'v' + n;
  }
  function groupRolesByVolume(roles) {
    VOLUME_SECTION_META = buildVolumeSectionMeta(state.currentBook?.volume_map || '');
    const map = new Map(VOLUME_SECTION_META.map((m) => [m.key, { key: m.key, title: m.title, roles: [] }]));
    for (const r of roles) {
      const key = classifyRoleVolume(r); const meta = VOLUME_SECTION_META.find((m) => m.key === key);
      r._volBadge = meta ? meta.badge : '';
      if (!map.has(key)) map.set(key, { key, title: meta ? meta.title : key, roles: [] });
      map.get(key).roles.push(r);
    }
    return Array.from(map.values()).filter((g) => g.roles.length);
  }
  function filterRoleVolumes(key, btn) {
    document.querySelectorAll('[data-role-filter]').forEach((el) => el.classList.toggle('active', el === btn));
    document.querySelectorAll('.role-volume-section').forEach((sec) => {
      sec.setAttribute('data-hidden', key === 'all' || sec.getAttribute('data-role-group') === key ? '0' : '1');
    });
  }
  function applyWrapPortraitMode(wrap, mode) {
    if (!wrap) return;
    wrap.classList.toggle('dual-mode', mode === 'dual');
    wrap.querySelectorAll('.role-portrait-tab').forEach((btn) => btn.classList.toggle('active', btn.getAttribute('data-ptab') === mode));
    const clothed = wrap.querySelector('[data-pslot="clothed"]'); const lingerie = wrap.querySelector('[data-pslot="lingerie"]');
    if (clothed) clothed.setAttribute('data-slot-hidden', mode === 'lingerie' ? '1' : '0');
    if (lingerie) lingerie.setAttribute('data-slot-hidden', mode === 'clothed' ? '1' : '0');
  }
  function switchCardPortrait(btn, mode) { applyWrapPortraitMode(btn ? btn.closest('.heroine-portrait-wrap') : null, mode); }
  function setGlobalPortraitMode(mode) {
    state.portraitMode = mode; localStorage.setItem('inkos_portrait_mode', mode);
    document.querySelectorAll('[data-pmode-btn]').forEach((el) => el.classList.toggle('active', el.getAttribute('data-pmode-btn') === mode));
    document.querySelectorAll('.heroine-portrait-wrap').forEach((wrap) => applyWrapPortraitMode(wrap, mode));
  }
  function rolePortraitFallback(img, msg) {
    const ph = document.createElement('div'); ph.className = 'role-portrait-placeholder'; ph.innerHTML = '<div class="ph-initial">' + (msg || '暂无立绘') + '</div>'; img.replaceWith(ph);
  }
  function ensurePortraitLightbox() {
    let el = document.getElementById('portraitLightbox'); if (el) return el;
    el = document.createElement('div'); el.id = 'portraitLightbox'; el.className = 'portrait-lightbox'; el.hidden = true;
    el.innerHTML = '<div class="portrait-lightbox-inner" onclick="event.stopPropagation()"><button type="button" class="portrait-lightbox-close" onclick="closePortraitLightbox()">×</button><img alt="立绘放大" /><div class="portrait-lightbox-caption" id="portraitLightboxCaption"></div><div id="portraitLightboxSwitch" style="display:flex;justify-content:center;gap:10px;margin-top:10px;"></div></div>';
    el.addEventListener('click', closePortraitLightbox); document.body.appendChild(el); return el;
  }
  function openPortraitLightbox(img) {
    if (!img || !img.getAttribute('src')) return;
    const box = ensurePortraitLightbox(); const full = box.querySelector('img'); const cap = document.getElementById('portraitLightboxCaption'); const sw = document.getElementById('portraitLightboxSwitch');
    full.src = img.getAttribute('src'); let label = img.alt || '立绘放大'; if (cap) cap.textContent = label;
    if (sw) {
      const clothedSrc = img.getAttribute('data-clothed-src') || ''; const lingerieSrc = img.getAttribute('data-lingerie-src') || '';
      if (img.getAttribute('data-heroine') === '1' && clothedSrc && lingerieSrc) {
        const base = label.split(' · ')[0];
        sw.innerHTML = '<button class="btn" onclick="switchLightboxImage(\'' + clothedSrc + '\',\'' + escapeHtml(base) + ' · 着装立绘\')">👗 着装</button><button class="btn" onclick="switchLightboxImage(\'' + lingerieSrc + '\',\'' + escapeHtml(base) + ' · 内衣立绘\')">👙 内衣</button>';
      } else sw.innerHTML = '';
    }
    box.hidden = false; document.body.style.overflow = 'hidden';
  }
  function switchLightboxImage(src, captionText) {
    const box = document.getElementById('portraitLightbox'); if (!box) return;
    const full = box.querySelector('img'); const cap = document.getElementById('portraitLightboxCaption');
    if (full) full.src = src; if (cap && captionText) cap.textContent = captionText;
  }
  function closePortraitLightbox() {
    const box = document.getElementById('portraitLightbox'); if (!box) return; box.hidden = true;
    const full = box.querySelector('img'); if (full) full.removeAttribute('src'); document.body.style.overflow = '';
  }

  function renderRolesTab(b) {
    VOLUME_SECTION_META = buildVolumeSectionMeta(b.volume_map);
    const roleGroups = groupRolesByVolume(state.currentRoles);
    const filterChips = [['all','全部'],['male','男主']].concat(VOLUME_SECTION_META.filter((m) => /^v\d+$/.test(m.key)).map((m) => [m.key, '第' + m.key.slice(1) + '卷'])).concat([['villain','反派']]);
    const chipHtml = filterChips.map(([key, label]) => '<button type="button" class="roles-filter-chip' + (key === 'all' ? ' active' : '') + '" data-role-filter="' + key + '" onclick="filterRoleVolumes(\'' + key + '\', this)">' + label + '</button>').join('');
    const pMode = state.portraitMode || 'clothed';
    const sectionsHtml = roleGroups.map((g) => {
      const isHeroine = g.key !== 'male' && g.key !== 'villain';
      const cards = g.roles.map((r) => {
        const volBadge = r._volBadge ? ('<span class="role-vol-badge">' + escapeHtml(r._volBadge) + '</span>') : '';
        const tag = '<span class="tag tag-accent">' + escapeHtml(r.role_tag || r.category || '') + '</span>';
        const clothedSrc = portraitUrlFor(r.name, false); const lingerieSrc = portraitUrlFor(r.name, true);
        let portrait = '';
        if (isHeroine) {
          portrait = '<div class="role-portrait-wrap heroine-portrait-wrap' + (pMode === 'dual' ? ' dual-mode' : '') + '"><div class="role-portrait-tabs"><button type="button" class="role-portrait-tab' + (pMode === 'clothed' ? ' active' : '') + '" data-ptab="clothed" onclick="switchCardPortrait(this,\'clothed\')">👗 着装</button><button type="button" class="role-portrait-tab' + (pMode === 'lingerie' ? ' active' : '') + '" data-ptab="lingerie" onclick="switchCardPortrait(this,\'lingerie\')">👙 内衣</button><button type="button" class="role-portrait-tab' + (pMode === 'dual' ? ' active' : '') + '" data-ptab="dual" onclick="switchCardPortrait(this,\'dual\')">✨ 双图</button></div><div class="role-portrait-stage"><div class="role-portrait-slot" data-pslot="clothed" data-slot-hidden="' + (pMode === 'lingerie' ? '1' : '0') + '"><img class="role-portrait" src="' + clothedSrc + '" data-clothed-src="' + clothedSrc + '" data-lingerie-src="' + lingerieSrc + '" data-heroine="1" alt="' + escapeHtml(r.name) + ' · 着装立绘" loading="lazy" onclick="openPortraitLightbox(this)" onerror="rolePortraitFallback(this,\'着装立绘生成中\')" /><span class="role-portrait-badge">着装</span></div><div class="role-portrait-slot" data-pslot="lingerie" data-slot-hidden="' + (pMode === 'clothed' ? '1' : '0') + '"><img class="role-portrait" src="' + lingerieSrc + '" data-clothed-src="' + clothedSrc + '" data-lingerie-src="' + lingerieSrc + '" data-heroine="1" alt="' + escapeHtml(r.name) + ' · 内衣立绘" loading="lazy" onclick="openPortraitLightbox(this)" onerror="rolePortraitFallback(this,\'内衣立绘生成中\')" /><span class="role-portrait-badge">内衣</span></div></div></div>';
        } else {
          portrait = '<div class="role-portrait-wrap"><img class="role-portrait" src="' + clothedSrc + '" alt="' + escapeHtml(r.name) + ' 立绘" loading="lazy" onclick="openPortraitLightbox(this)" onerror="rolePortraitFallback(this,\'暂无立绘\')" /></div>';
        }
        return '<div class="role-card"><div class="role-card-body">' + portrait + '<div class="role-info"><div class="role-head"><span class="role-name">' + escapeHtml(r.name) + '</span><div class="role-head-tags">' + volBadge + tag + '</div></div><div style="font-size:14px;line-height:1.75;">' + renderMarkdown(cleanRoleContentForDisplay(r.content)) + '</div></div></div></div>';
      }).join('');
      return '<div class="role-volume-section" data-role-group="' + g.key + '"><div class="role-volume-header"><span class="role-volume-title">' + escapeHtml(g.title) + '</span><span class="role-volume-count">' + g.roles.length + ' 人</span></div><div class="roles-grid">' + cards + '</div></div>';
    }).join('');
    const modeBar = '<div class="roles-mode-group"><span class="roles-filter-label">女主立绘：</span><button type="button" class="roles-filter-chip' + (pMode === 'clothed' ? ' active' : '') + '" data-pmode-btn="clothed" onclick="setGlobalPortraitMode(\'clothed\')">👗 全部着装</button><button type="button" class="roles-filter-chip' + (pMode === 'lingerie' ? ' active' : '') + '" data-pmode-btn="lingerie" onclick="setGlobalPortraitMode(\'lingerie\')">👙 全部内衣</button><button type="button" class="roles-filter-chip' + (pMode === 'dual' ? ' active' : '') + '" data-pmode-btn="dual" onclick="setGlobalPortraitMode(\'dual\')">✨ 双立绘并排</button></div>';
    return '<p class="roles-filter-hint">杂志风人物卡 · 按卷筛选 · 着装/内衣/双图 · 点击放大</p><div class="roles-filter-bar"><span class="roles-filter-label">按卷筛选：</span>' + chipHtml + modeBar + '</div>' + (sectionsHtml || '<div class="prose-box"><p>暂无人物卡。</p></div>');
  }

  function renderBookDetail() {
    const b = state.currentBook; if (!b) return;
    const root = document.getElementById('appRoot');
    const lastPos = getLastPos(b.id); const savedChap = lastPos?.chapterNum || parseInt(localStorage.getItem('inkos_progress_' + b.id) || '1', 10);
    const firstOrSaved = state.currentChapters.find((c) => c.chapter_num === savedChap) ? savedChap : (state.currentChapters[0]?.chapter_num || 1);
    const bookmarkCount = getBookmarks(b.id).length; const lastPercentLabel = lastPos ? Math.round((lastPos.percent || 0) * 100) : 0;
    const pct = Math.min(100, Math.round(((b.chapter_count || 0) / (b.target_chapters || 500)) * 100));
    let tabContentHtml = '';
    if (state.currentTab === 'chapters') {
      const groups = new Map();
      for (const ch of state.currentChapters) { const vKey = ch.volume_title || '正文卷'; if (!groups.has(vKey)) groups.set(vKey, []); groups.get(vKey).push(ch); }
      if (!state.currentChapters.length) tabContentHtml = '<div class="prose-box"><p>章节正在后台撰写，写完后会自动推送。</p>' + writingLineHtml(state.writingStatus) + '</div>';
      else {
        for (const [vTitle, chList] of groups.entries()) {
          tabContentHtml += '<div class="volume-section"><div class="volume-header"><span class="volume-title">' + escapeHtml(vTitle) + '（共 ' + chList.length + ' 章）</span></div><div class="chapter-grid">' + chList.map((c) => '<div class="chapter-item ' + (c.chapter_num === firstOrSaved ? 'is-last-read' : '') + ' ' + (getBookmarks(b.id).some((bm) => bm.chapterNum === c.chapter_num) ? 'has-bookmark' : '') + '" onclick="openChapter(\'' + escapeHtml(b.id) + '\',' + c.chapter_num + ')"><span class="chapter-item-title">第' + c.chapter_num + '章 ' + escapeHtml(c.title) + (c.chapter_num === firstOrSaved ? '<span class="last-read-badge">上次看到这</span>' : '') + '</span><span class="chapter-item-meta">' + (c.word_count || 0) + '字</span></div>').join('') + '</div></div>';
        }
      }
    } else if (state.currentTab === 'outline') {
      tabContentHtml = '<div class="prose-box" style="margin-bottom:20px;"><h2>一、全书分卷大纲与节奏规划</h2>' + renderMarkdown(b.volume_map) + '</div><div class="prose-box"><h2>二、故事主框架与世界观铁律</h2>' + renderMarkdown(b.story_frame) + '</div>' + feedbackFormHtml('outline');
    } else if (state.currentTab === 'roles') {
      tabContentHtml = renderRolesTab(b) + feedbackFormHtml('roles');
    } else if (state.currentTab === 'hooks') {
      tabContentHtml = '<div class="prose-box" style="margin-bottom:20px;"><h2>伏笔池与回收追踪</h2>' + renderMarkdown(b.pending_hooks) + '</div>' + (b.current_state ? '<div class="prose-box" style="margin-bottom:20px;"><h2>当前世界状态快照</h2>' + renderMarkdown(b.current_state) + '</div>' : '') + (b.style_guide ? '<div class="prose-box"><h2>文风与叙事规范</h2>' + renderMarkdown(b.style_guide) + '</div>' : '') + feedbackFormHtml('hooks');
    }
    root.innerHTML = '<div style="margin-bottom:14px;display:flex;gap:8px;flex-wrap:wrap;"><button class="btn" onclick="navigateHome()">← 返回书阁</button><span id="bookWritingLine">' + writingLineHtml(state.writingStatus) + '</span>' + intimacyLineHtml(b) + '</div>' +
      '<div class="detail-hero"><div class="detail-cover" style="background:linear-gradient(145deg,' + escapeHtml(b.cover_color || '#8c2d19') + ',#1f1916);"><span class="book-cover-genre">' + escapeHtml(b.genre || '') + '</span><div class="book-cover-title">' + escapeHtml(b.title) + '</div><div class="book-cover-author">' + escapeHtml(b.author || '') + ' 著</div></div><div class="detail-main"><div class="detail-title">' + escapeHtml(b.title) + '</div><div class="book-tags"><span class="tag tag-accent">' + escapeHtml(b.status || '') + '</span><span class="tag">目标 ' + (b.target_chapters || 500) + ' 章</span><span class="tag">最近同步：' + formatTime(b.updated_at) + '</span></div><p style="font-size:14px;color:var(--text-secondary);line-height:1.7;margin-top:10px;">' + escapeHtml(b.summary || '') + '</p><div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div><div class="detail-stats"><div class="stat-item"><span class="stat-val">' + (b.chapter_count || 0) + ' / ' + (b.target_chapters || 500) + '</span><span class="stat-lbl">已更章节</span></div><div class="stat-item"><span class="stat-val">' + ((b.word_count || 0) / 10000).toFixed(2) + ' 万字</span><span class="stat-lbl">正文字数</span></div><div class="stat-item"><span class="stat-val">' + state.currentRoles.length + ' 位</span><span class="stat-lbl">人物卡</span></div></div><div class="detail-actions">' + (state.currentChapters.length ? ('<button class="btn btn-primary" onclick="jumpToLastRead(\'' + escapeHtml(b.id) + '\')">' + (lastPos ? ('继续阅读 · 第 ' + firstOrSaved + ' 章 ' + lastPercentLabel + '%') : ('立即阅读（第 ' + firstOrSaved + ' 章）')) + '</button>') : '') + '<button class="btn" onclick="openBookmarksDrawer()">书签 (' + bookmarkCount + ')</button><button class="btn" onclick="openAssistant()">问助手</button></div></div></div>' +
      '<div class="tabs"><button class="tab-btn ' + (state.currentTab === 'chapters' ? 'active' : '') + '" onclick="switchBookTab(\'chapters\')">章节目录 (' + state.currentChapters.length + ')</button><button class="tab-btn ' + (state.currentTab === 'outline' ? 'active' : '') + '" onclick="switchBookTab(\'outline\')">分卷大纲与世界观</button><button class="tab-btn ' + (state.currentTab === 'roles' ? 'active' : '') + '" onclick="switchBookTab(\'roles\')">角色人物卡 (' + state.currentRoles.length + ')</button><button class="tab-btn ' + (state.currentTab === 'hooks' ? 'active' : '') + '" onclick="switchBookTab(\'hooks\')">伏笔池与状态追踪</button></div><div id="tabBody">' + tabContentHtml + '</div>';
  }

  function switchBookTab(t) { state.currentTab = t; if (state.currentBook) { location.hash = '#book/' + encodeBook(state.currentBook.id) + '/' + t; renderBookDetail(); } }

  function chapterToHtml(content) {
    const paras = String(content || '').replace(/\r\n/g, '\n').split(/\n+/).map((s) => s.trim()).filter(Boolean);
    return paras.map((p) => { if (/^第.+章/.test(p) && p.length < 40) return '<h2>' + escapeHtml(p) + '</h2>'; return '<p>' + escapeHtml(p) + '</p>'; }).join('');
  }

  async function openChapter(bookId, chapNum, opts = {}) {
    persistCurrentReadingPos();
    if (!opts.fromHash) location.hash = '#read/' + encodeBook(bookId) + '/' + chapNum;
    const data = await api('/api/books/' + encodeBook(bookId) + '/chapters/' + chapNum);
    if (!state.currentBook || state.currentBook.id !== bookId) {
      const bd = await api('/api/books/' + encodeBook(bookId));
      state.currentBook = bd.book; state.currentChapters = bd.chapters || []; state.currentRoles = bd.roles || []; state.writingStatus = bd.writing_status || null;
    }
    state.readingChapter = data.chapter; document.body.classList.add('reader-mode');
    const ch = data.chapter; const b = state.currentBook; const root = document.getElementById('appRoot');
    root.innerHTML = '<div class="reader-progress" id="readerProgress"></div><div class="reader-shell"><div class="reader-topbar" id="readerTopbar"><div><div class="reader-title">第' + ch.chapter_num + '章 ' + escapeHtml(ch.title || '') + '</div><div class="reader-sub">' + escapeHtml(b.title) + ' · ' + (ch.word_count || 0) + ' 字</div></div><div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;"><button class="btn hide-sm" onclick="openBook(\'' + escapeHtml(bookId) + '\',\'chapters\')">目录</button><button class="btn hide-sm" onclick="addBookmarkHere()">加书签</button><button class="btn hide-sm" onclick="openSettingsSheet()">设置</button><button class="btn" onclick="openBotChapterMenu()">发给 Bot</button></div></div><div class="bot-chips"><button class="chip" onclick="handoffChapter(\'refine\')">✨ 精修本章</button><button class="chip" onclick="handoffChapter(\'discuss\')">💬 讨论剧情</button><button class="chip" onclick="handoffChapter(\'intimacy\')">💋 扩写亲密戏</button><button class="chip" onclick="openAssistant(true)">🤖 站内助手</button></div><article class="reader-content" id="readerContent" onclick="toggleReaderChrome()">' + chapterToHtml(ch.content) + '</article><div class="reader-nav"><button class="btn" ' + (ch.prev_num == null ? 'disabled' : '') + ' onclick="openChapter(\'' + escapeHtml(bookId) + '\',' + (ch.prev_num || 1) + ')">← 上一章</button><button class="btn btn-primary" ' + (ch.next_num == null ? 'disabled' : '') + ' onclick="openChapter(\'' + escapeHtml(bookId) + '\',' + (ch.next_num || ch.chapter_num) + ')">下一章 →</button></div></div>';
    renderMobileBar(bookId, ch); startReadingPosTracker();
    if (opts.restorePercent != null) restoreScrollPercent(opts.restorePercent); else window.scrollTo({ top: 0, behavior: 'auto' });
    updateReadProgressBar();
  }

  function renderMobileBar(bookId, ch) {
    let bar = document.getElementById('mobileBar');
    if (!bar) { bar = document.createElement('div'); bar.id = 'mobileBar'; bar.className = 'mobile-bar'; document.body.appendChild(bar); }
    bar.innerHTML = '<button onclick="openTocDrawer()">目录</button><button onclick="addBookmarkHere()">书签</button><button onclick="openSettingsSheet()">设置</button><button ' + (ch.prev_num == null ? 'disabled' : '') + ' onclick="openChapter(\'' + escapeHtml(bookId) + '\',' + (ch.prev_num || 1) + ')">上一章</button><button ' + (ch.next_num == null ? 'disabled' : '') + ' onclick="openChapter(\'' + escapeHtml(bookId) + '\',' + (ch.next_num || ch.chapter_num) + ')">下一章</button>';
  }
  function toggleReaderChrome() { if (!document.body.classList.contains('reader-mode')) return; state.chromeHidden = !state.chromeHidden; document.body.classList.toggle('chrome-hidden', state.chromeHidden); }

  function openTocDrawer() {
    const b = state.currentBook; if (!b) return;
    let el = document.getElementById('tocDrawer');
    if (!el) { el = document.createElement('div'); el.id = 'tocDrawer'; el.className = 'toc-drawer'; el.innerHTML = '<div class="sheet-panel" id="tocPanel"></div>'; el.addEventListener('click', (e) => { if (e.target === el) el.classList.remove('open'); }); document.body.appendChild(el); }
    document.getElementById('tocPanel').innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;"><h3 style="margin:0;">目录</h3><button class="btn" onclick="document.getElementById(\'tocDrawer\').classList.remove(\'open\')">关闭</button></div>' + state.currentChapters.map((c) => '<div class="chapter-item" style="margin-bottom:6px;" onclick="document.getElementById(\'tocDrawer\').classList.remove(\'open\');openChapter(\'' + escapeHtml(b.id) + '\',' + c.chapter_num + ')"><span class="chapter-item-title">第' + c.chapter_num + '章 ' + escapeHtml(c.title) + '</span><span class="chapter-item-meta">' + (c.word_count || 0) + '</span></div>').join('');
    el.classList.add('open');
  }
  function openSettingsSheet() {
    let el = document.getElementById('settingsSheet');
    if (!el) { el = document.createElement('div'); el.id = 'settingsSheet'; el.className = 'settings-sheet'; el.innerHTML = '<div class="sheet-panel" id="settingsPanel"></div>'; el.addEventListener('click', (e) => { if (e.target === el) el.classList.remove('open'); }); document.body.appendChild(el); }
    document.getElementById('settingsPanel').innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;"><h3 style="margin:0;">阅读设置</h3><button class="btn" onclick="document.getElementById(\'settingsSheet\').classList.remove(\'open\')">完成</button></div><div style="margin-top:14px;display:grid;gap:12px;"><div><div style="margin-bottom:8px;font-weight:700;">主题</div><div class="theme-pills"><div class="theme-dot dot-sepia" onclick="setTheme(\'sepia\')"></div><div class="theme-dot dot-white" onclick="setTheme(\'white\')"></div><div class="theme-dot dot-green" onclick="setTheme(\'green\')"></div><div class="theme-dot dot-dark" onclick="setTheme(\'dark\')"></div></div></div><div><div style="margin-bottom:8px;font-weight:700;">字号 <span id="fontSizeLabel">' + state.fontSize + 'px</span></div><button class="btn" onclick="setFontSize(-1)">A-</button> <button class="btn" onclick="setFontSize(1)">A+</button></div><div><div style="margin-bottom:8px;font-weight:700;">字体</div><button class="btn" onclick="setFontFamily(\'serif\')">宋体</button> <button class="btn" onclick="setFontFamily(\'kaiti\')">楷体</button> <button class="btn" onclick="setFontFamily(\'sans\')">黑体</button></div><div><div style="margin-bottom:8px;font-weight:700;">行距 <span id="lhLabel">' + state.lineHeight.toFixed(2) + '</span></div><button class="btn" onclick="setLineHeight(Math.max(1.5,+(state.lineHeight-0.1).toFixed(2)))">疏-</button> <button class="btn" onclick="setLineHeight(Math.min(2.4,+(state.lineHeight+0.1).toFixed(2)))">疏+</button></div><div><div style="margin-bottom:8px;font-weight:700;">版心宽度</div><button class="btn" onclick="setReaderWidth(680)">窄</button> <button class="btn" onclick="setReaderWidth(820)">中</button> <button class="btn" onclick="setReaderWidth(980)">宽</button></div></div>';
    applyPreferences(); el.classList.add('open');
  }

  function buildChapterPrompt(kind) {
    const b = state.currentBook, ch = state.readingChapter; if (!b || !ch) return '';
    const link = location.origin + '/#read/' + encodeBook(b.id) + '/' + ch.chapter_num;
    const head = '【墨韵书阁协作】《' + b.title + '》第' + ch.chapter_num + '章「' + ch.title + '」\n阅读链接：' + link + '\n';
    if (kind === 'refine') return head + '请精修本章：提升文采与节奏，保留剧情与人物性格，外貌描写更有代入感，系统互动保留。直接给出可替换正文。';
    if (kind === 'intimacy') return head + '请扩写本章亲密戏。' + ((state.config && state.config.collabRules && state.config.collabRules.intimacyPrompt) || '按书里的亲密戏规定写：双方自愿、全员成年；写完整，前戏和正式亲密过程都不能省略，不要吻后淡出；按这位女主人物卡上的性格与亲密风格来写，和其他女主区分开；不改剧情走向，不出现现实城市名；整章不超过 10000 字。');
    return head + '请和我讨论本章剧情：优缺点、伏笔、下一章建议，以及女主互动是否到位。';
  }
  function openBotHandoff(prompt) {
    const agentId = (state.config && state.config.grokbotAgentId) || '';
    const text = encodeURIComponent(prompt); let opened = false;
    if (agentId) {
      try { const a = document.createElement('a'); a.href = 'grokbot://app/v1/prompt?id=' + encodeURIComponent(agentId) + '&text=' + text; a.style.display = 'none'; document.body.appendChild(a); a.click(); a.remove(); opened = true; } catch {}
    }
    navigator.clipboard.writeText(prompt).then(() => showReaderToast(opened ? '已尝试打开 Grok Bot，并复制提示词' : '已复制给 Bot 的提示词，请粘贴到对话')).catch(() => showReaderToast('请手动复制提示词'));
    try { sessionStorage.setItem('inkos_last_handoff', prompt); } catch {}
  }
  function handoffChapter(kind) { openBotHandoff(buildChapterPrompt(kind)); }
  function openBotChapterMenu() { handoffChapter('discuss'); }
  function closeModal() { document.getElementById('modalBackdrop').classList.remove('open'); }
  async function logout() { await api('/api/logout', { method: 'POST' }); location.reload(); }
  async function refreshCurrentView() { const r = parseHash(); if (r.view === 'read') await openChapter(r.bookId, r.chap); else if (r.view === 'book') await openBook(r.bookId, r.tab); else await loadBookshelf(); showReaderToast('已刷新'); }

  function ensureAssistant() {
    let el = document.getElementById('assistantPanel'); if (el) return el;
    el = document.createElement('div'); el.id = 'assistantPanel'; el.className = 'assistant-panel';
    el.innerHTML = '<div class="assistant-inner"><div class="assistant-head"><div><strong>墨韵助手</strong><div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">与 Grok Bot 异步协作</div></div><button class="btn" onclick="closeAssistant()">关闭</button></div><div class="assistant-msgs" id="assistantMsgs"></div><div class="assistant-input"><textarea id="assistantInput" placeholder="问剧情、要精修、提大纲修改意见…"></textarea><button class="btn btn-primary" onclick="sendAssistantMessage()">发送</button></div></div>';
    el.addEventListener('click', (e) => { if (e.target === el) closeAssistant(); }); document.body.appendChild(el); return el;
  }
  function openAssistant(seedChapter) {
    const el = ensureAssistant(); el.classList.add('open'); state.assistantOpen = true; loadAssistantThread();
    if (seedChapter && state.readingChapter) { const input = document.getElementById('assistantInput'); if (input && !input.value) input.value = buildChapterPrompt('discuss'); }
  }
  function closeAssistant() { const el = document.getElementById('assistantPanel'); if (el) el.classList.remove('open'); state.assistantOpen = false; }
  async function loadAssistantThread() {
    const data = await api('/api/assistant/thread?thread_id=' + encodeURIComponent(state.assistantThread));
    const box = document.getElementById('assistantMsgs'); if (!box) return;
    const msgs = data.messages || [];
    if (!msgs.length) { box.innerHTML = '<div class="msg system">向助手提问后消息会入队。配置 webhook 例程后，Grok Bot 会异步回复。</div>'; return; }
    box.innerHTML = msgs.map((m) => '<div class="msg ' + escapeHtml(m.role) + '">' + escapeHtml(m.content) + '<div style="font-size:11px;opacity:.7;margin-top:4px;">' + formatTime(m.created_at) + '</div></div>').join('');
    box.scrollTop = box.scrollHeight;
  }
  async function sendAssistantMessage() {
    const input = document.getElementById('assistantInput'); const content = (input && input.value || '').trim(); if (!content) return;
    input.value = '';
    const data = await api('/api/assistant/message', { method: 'POST', body: JSON.stringify({ content, thread_id: state.assistantThread, book_id: state.currentBook ? state.currentBook.id : null }) });
    await loadAssistantThread();
    if (data.webhook === 'not_configured') showReaderToast('已入队，等待配置 webhook 例程后由 Bot 回复');
    else if (data.webhook === 'fired') showReaderToast('已通知助手');
    else showReaderToast('已入队');
  }

  setInterval(() => { if (state.assistantOpen) loadAssistantThread().catch(() => {}); }, 8000);
  setInterval(() => { refreshWritingStatus(state.currentBook ? state.currentBook.id : null); }, 15000);

  Object.assign(window, {
    navigateHome, openBook, openChapter, switchBookTab, setTheme, setFontSize, setFontFamily, setReaderWidth, setLineHeight,
    logout, refreshCurrentView, openBookmarksDrawer, jumpToLastRead, jumpToBookmark, removeBookmark, addBookmarkHere, closeModal,
    filterRoleVolumes, rolePortraitFallback, openPortraitLightbox, closePortraitLightbox, switchCardPortrait, setGlobalPortraitMode, switchLightboxImage,
    submitFeedback, handoffFeedbackToBot, handoffChapter, openBotChapterMenu, openAssistant, closeAssistant, sendAssistantMessage,
    openTocDrawer, openSettingsSheet, toggleReaderChrome, renderBookDetail
  });

  applyPreferences();
  loadConfig().then(routeFromHash);
  window.addEventListener('hashchange', () => routeFromHash());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closePortraitLightbox(); closeAssistant(); closeModal();
      const s = document.getElementById('settingsSheet'); if (s) s.classList.remove('open');
      const t = document.getElementById('tocDrawer'); if (t) t.classList.remove('open');
    }
  });

})();
