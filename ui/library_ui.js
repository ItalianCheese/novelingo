/*
 * NovelLingo — интерфейс библиотеки и встроенной читалки (v2.0).
 */
(function () {
  'use strict';

  const TAURI = window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null;
  const IS_TAURI = Boolean(TAURI);
  const Store = window.NovelLibrary;
  const Epub = window.NovelEpub;
  const $ = (id) => document.getElementById(id);

  const FONT_KEY = 'novelingo.readerFont';
  const BILINGUAL_KEY = 'novelingo.readerBilingual';
  const SPACING_KEY = 'novelingo.readerSpacing';
  const SPACING_STEPS = [1.55, 1.8, 2.05];

  const els = {
    pane: $('paneLibrary'),
    shelf: $('libShelf'),
    empty: $('libEmpty'),
    results: $('libResults'),
    stats: $('libStats'),
    searchInput: $('libSearchInput'),
    searchClear: $('libSearchClear'),
    filters: $('libFilters'),
    importBtn: $('libImportTxtBtn'),
    importInput: $('libImportInput'),
    emptyImportBtn: $('libEmptyImportBtn'),
    fromTextBtn: $('libFromTextBtn'),
    emptyTextBtn: $('libEmptyTextBtn'),
    reader: $('readerView'),
    readerBack: $('readerBackBtn'),
    readerBookTitle: $('readerBookTitle'),
    readerAuthor: $('readerAuthor'),
    chapterSelect: $('readerChapterSelect'),
    bilingualBtn: $('readerBilingualBtn'),
    spacingBtn: $('readerSpacingBtn'),
    speakBtn: $('readerSpeakBtn'),
    fontDown: $('readerFontDownBtn'),
    fontUp: $('readerFontUpBtn'),
    bookmarkBtn: $('readerBookmarkBtn'),
    exportEpub: $('readerExportBtn'),
    exportTxt: $('readerExportTxtBtn'),
    progressFill: $('readerProgressFill'),
    readerScroll: $('readerScroll'),
    chapterNum: $('readerChapterNum'),
    chapterTitle: $('readerChapterTitle'),
    readerText: $('readerText'),
    readerEnd: $('readerEnd'),
    prevBtn: $('readerPrevBtn'),
    nextBtn: $('readerNextBtn'),
    modal: $('libModal'),
    modalForm: $('libBookForm'),
    modalHeading: $('libModalHeading'),
    modalTitle: $('libTitleInput'),
    modalAuthor: $('libAuthorInput'),
    modalChapter: $('libChapterInput'),
    modalChapterRow: $('libChapterRow'),
    modalCancel: $('libModalCancel'),
    modalCancelBtn: $('libModalCancelBtn'),
    modalSave: $('libModalSave'),
    searchWrap: $('libSearchWrap')
  };

  if (!els.pane || !Store) return;

  const state = {
    store: null,
    books: [],
    filter: 'all',
    query: '',
    searchTimer: null,
    searchSeq: 0,
    view: 'shelf',          // shelf | results | reader
    currentBook: null,      // полная книга с главами
    currentChapter: null,
    readerFont: 18,
    readerSpacing: 1.8,
    bilingual: false,
    restoring: false,
    progressTimer: null,
    pendingBook: null,      // для модального окна «из текста»
    deleteArmed: null,
    deleteTimer: null,
    readerOpen: false
  };

  function toast(message, type) {
    window.dispatchEvent(new CustomEvent('novelingo:toast', {
      detail: { message, type: type || 'info' }
    }));
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function plural(n, forms) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  function formatDate(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (_) { return ''; }
  }

  function langCode(value) {
    const v = String(value || 'auto').toLowerCase();
    if (v.indexOf('zh') === 0) return { code: 'ZH', label: 'Китайский' };
    if (v.indexOf('ja') === 0) return { code: 'JA', label: 'Японский' };
    if (v.indexOf('ko') === 0) return { code: 'KO', label: 'Корейский' };
    if (v.indexOf('es') === 0) return { code: 'ES', label: 'Испанский' };
    if (v.indexOf('en') === 0) return { code: 'EN', label: 'Английский' };
    return { code: 'XX', label: 'Авто' };
  }

  function hashHue(text) {
    let hash = 0;
    const value = String(text || '');
    for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) | 0;
    return Math.abs(hash) % 360;
  }

  function bookProgress(book) {
    const chapters = (book && book.chapters) || [];
    if (!chapters.length) return 0;
    const sum = chapters.reduce((acc, c) => acc + (Number(c.progress) || 0), 0);
    return Math.round(sum / chapters.length);
  }

  function hasBookmark(book) {
    return ((book && book.chapters) || []).some((c) => c.bookmarked);
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function browserDownload(bytes, filename, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function saveBytes(bytes, filename, mime) {
    if (IS_TAURI) {
      return TAURI.core.invoke('save_export', {
        content: bytesToBase64(bytes), filename, encoding: 'base64'
      });
    }
    browserDownload(bytes, filename, mime);
    return filename;
  }

  async function saveText(content, filename) {
    if (IS_TAURI) {
      return TAURI.core.invoke('save_export', { content, filename });
    }
    browserDownload(new TextEncoder().encode(content), filename, 'text/plain;charset=utf-8');
    return filename;
  }

  function safeFileStem(text) {
    return String(text || 'NovelLingo').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 70) || 'NovelLingo';
  }

  function toastSaved(path, fallbackName) {
    const name = String(path || fallbackName || '').split(/[\\/]/).pop() || fallbackName;
    toast('Сохранено в «Загрузки»: ' + name, 'success');
  }

  // ---------------------------------------------------------------------------
  // Загрузка и отрисовка полки
  // ---------------------------------------------------------------------------

  function updateStats() {
    if (!els.stats) return;
    const books = state.books;
    const chapters = books.reduce((sum, b) => sum + (b.chapters ? b.chapters.length : 0), 0);
    els.stats.textContent = books.length + ' ' + plural(books.length, ['книга', 'книги', 'книг']) + ' · ' + chapters + ' ' + plural(chapters, ['глава', 'главы', 'глав']);
  }

  function sortedBooks() {
    return state.books.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function filteredBooks() {
    const books = sortedBooks();
    if (state.filter === 'bookmarks') return books.filter(hasBookmark);
    if (state.filter === 'reading') return books.filter((b) => bookProgress(b) > 0 || (b.lastChapterId && b.chapters.length > 0));
    return books;
  }

  function renderShelf() {
    state.view = 'shelf';
    els.results.hidden = true;
    els.reader.hidden = true;
    els.readerOpen = false;
    const books = filteredBooks();
    const anyBooks = state.books.length > 0;
    els.empty.hidden = anyBooks;
    els.emptyTextBtn.hidden = anyBooks;
    els.shelf.hidden = !books.length;
    updateStats();
    if (!books.length) {
      if (anyBooks) {
        els.shelf.hidden = true;
        els.empty.hidden = false;
        const title = els.empty.querySelector('h3');
        const text = els.empty.querySelector('p');
        if (title) title.textContent = state.filter === 'bookmarks' ? 'Закладок пока нет' : 'Здесь пока пусто';
        if (text) text.textContent = state.filter === 'bookmarks'
          ? 'Откройте главу в читалке и нажмите на флажок — она появится в этом фильтре.'
          : (state.filter === 'reading' ? 'Начните читать любую книгу — она появится здесь.' : 'Соберите главу с экрана, переведите текст или импортируйте TXT / EPUB.');
      }
      return;
    }
    const html = books.map((book) => {
      const progress = bookProgress(book);
      const hue = hashHue(book.title);
      const lang = langCode(book.sourceLang);
      const chaptersCount = book.chapters ? book.chapters.length : 0;
      const bookmarks = (book.chapters || []).filter((c) => c.bookmarked).length;
      return '' +
        '<article class="book-card" data-id="' + escapeHtml(book.id) + '">' +
          '<button class="book-cover" type="button" data-act="read" style="--cover-hue:' + hue + '" title="Открыть книгу">' +
            '<span class="book-cover-spine"></span>' +
            '<span class="book-cover-lang">' + lang.code + '</span>' +
            '<span class="book-cover-title">' + escapeHtml(book.title) + '</span>' +
            '<span class="book-cover-author">' + escapeHtml(book.author || 'NovelLingo') + '</span>' +
            (progress > 0 ? '<span class="book-cover-badge">' + progress + '%</span>' : '') +
          '</button>' +
          '<div class="book-info">' +
            '<h3 class="book-title">' + escapeHtml(book.title) + '</h3>' +
            '<p class="book-meta">' + escapeHtml(book.author || 'Автор не указан') + ' · ' + chaptersCount + ' ' + plural(chaptersCount, ['глава', 'главы', 'глав']) + '</p>' +
            '<div class="book-progress" title="Средний прогресс чтения"><span style="width:' + progress + '%"></span></div>' +
            '<div class="book-foot">' +
              '<span class="book-status">' + (progress > 0 ? progress + '% прочитано' : 'Не начата') + (bookmarks ? ' · ★ ' + bookmarks : '') + '</span>' +
              '<div class="book-actions">' +
                '<button type="button" data-act="read" title="Читать">Читать</button>' +
                '<button type="button" data-act="export" title="Экспортировать книгу в EPUB">EPUB</button>' +
                '<button type="button" data-act="delete" title="Удалить книгу из библиотеки">Удалить</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</article>';
    }).join('');
    els.shelf.innerHTML = html;
    if (!anyBooks) {
      // Пустая библиотека: возвращаем исходный текст-приглашение.
      const title = els.empty.querySelector('h3');
      const text = els.empty.querySelector('p');
      if (title) title.textContent = 'Библиотека пока пуста';
      if (text) text.textContent = 'Соберите главу с экрана, переведите текст или импортируйте TXT / EPUB — книги останутся на этом компьютере.';
    }
  }

  async function refresh() {
    try {
      state.books = await state.store.listBooks();
    } catch (error) {
      state.books = [];
      toast((error && error.message) || 'Не удалось загрузить библиотеку', 'error');
    }
    if (state.view === 'reader' && state.readerOpen) return;
    if (state.query.trim().length >= 2) await runSearch(state.query);
    else renderShelf();
  }

  // ---------------------------------------------------------------------------
  // Поиск
  // ---------------------------------------------------------------------------

  function fieldLabel(field) {
    switch (field) {
      case 'translation': return 'Перевод';
      case 'original': return 'Оригинал';
      case 'chapter': return 'Название главы';
      case 'book': return 'Название книги';
      case 'author': return 'Автор';
      default: return 'Совпадение';
    }
  }

  function highlightSnippet(snippet, query) {
    const safe = escapeHtml(snippet || '');
    const q = String(query || '').trim();
    if (!q) return safe;
    const escapedQuery = escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return safe.replace(new RegExp('(' + escapedQuery + ')', 'gi'), '<mark>$1</mark>');
    } catch (_) { return safe; }
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    state.query = query;
    if (els.searchClear) els.searchClear.hidden = !q;
    if (q.length < 2) {
      if (state.view === 'results') renderShelf();
      return;
    }
    const seq = ++state.searchSeq;
    els.reader.hidden = true;
    els.readerOpen = false;
    els.shelf.hidden = true;
    els.empty.hidden = true;
    els.results.hidden = false;
    state.view = 'results';
    let hits = [];
    try { hits = await state.store.search(q); } catch (error) {
      if (seq !== state.searchSeq) return;
      toast((error && error.message) || 'Поиск не удался', 'error');
    }
    if (seq !== state.searchSeq) return;
    if (!hits.length) {
      els.results.innerHTML =
        '<div class="lib-no-results"><div class="drawer-empty-art" aria-hidden="true"><svg viewBox="0 0 120 90"><circle cx="52" cy="44" r="26"/><path d="M72 64l22 22"/><path d="M42 44h20M52 34v20"/></svg></div>' +
        '<h3>Ничего не найдено</h3><p>Попробуйте другое слово или измените запрос «' + escapeHtml(q) + '».</p></div>';
      return;
    }
    els.results.innerHTML =
      '<div class="lib-results-head"><strong>Найдено: ' + hits.length + '</strong><span>по запросу «' + escapeHtml(q) + '»</span></div>' +
      hits.map((hit, index) =>
        '<button class="search-hit" type="button" data-index="' + index + '">' +
          '<span class="search-hit-book">' + escapeHtml(hit.bookTitle) + '</span>' +
          '<span class="search-hit-chapter">' + escapeHtml(hit.chapterTitle) + '<em>' + fieldLabel(hit.field) + '</em></span>' +
          '<span class="search-hit-snippet">' + highlightSnippet(hit.snippet, q) + '</span>' +
        '</button>'
      ).join('');
    els.results._hits = hits;
  }

  function clearSearch(render) {
    state.query = '';
    if (els.searchInput) els.searchInput.value = '';
    if (els.searchClear) els.searchClear.hidden = true;
    state.searchSeq += 1;
    if (render !== false) renderShelf();
  }

  // ---------------------------------------------------------------------------
  // Читалка
  // ---------------------------------------------------------------------------

  function loadReaderPrefs() {
    try {
      const font = Number(localStorage.getItem(FONT_KEY));
      state.readerFont = font >= 14 && font <= 30 ? font : 18;
      state.bilingual = localStorage.getItem(BILINGUAL_KEY) === '1';
      const spacing = Number(localStorage.getItem(SPACING_KEY));
      state.readerSpacing = SPACING_STEPS.indexOf(spacing) !== -1 ? spacing : 1.8;
    } catch (_) { /* ignore */ }
  }

  function saveReaderPrefs() {
    try {
      localStorage.setItem(FONT_KEY, String(state.readerFont));
      localStorage.setItem(BILINGUAL_KEY, state.bilingual ? '1' : '0');
      localStorage.setItem(SPACING_KEY, String(state.readerSpacing));
    } catch (_) { /* ignore */ }
  }

  let readerSpeechActive = false;

  function speechSupported() {
    return typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined';
  }

  function setReaderSpeechUi(active) {
    readerSpeechActive = active;
    if (!els.speakBtn) return;
    els.speakBtn.classList.toggle('is-active', active);
    els.speakBtn.title = active ? 'Остановить озвучку' : 'Озвучить главу';
  }

  function stopReaderSpeech() {
    if (speechSupported()) {
      try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    }
    setReaderSpeechUi(false);
  }

  function toggleReaderSpeech() {
    if (!speechSupported()) { toast('Озвучка недоступна в этой системе', 'info'); return; }
    if (readerSpeechActive || window.speechSynthesis.speaking) { stopReaderSpeech(); return; }
    const chapter = state.currentChapter;
    if (!chapter) return;
    const paragraphs = Epub.splitParagraphs(chapter.out || '') || [];
    const original = Epub.splitParagraphs(chapter.src || '') || [];
    const text = (paragraphs.length ? paragraphs : original).join('\n').trim();
    if (!text) { toast('В этой главе нет текста для озвучки', 'info'); return; }
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    const utterance = new window.SpeechSynthesisUtterance(text);
    utterance.lang = chapter.out ? 'ru-RU' : 'en-US';
    utterance.rate = 1.0;
    const voices = window.speechSynthesis.getVoices() || [];
    const voice = voices.find((v) => (chapter.out ? /^ru/i : /^en/i).test(v.lang));
    if (voice) utterance.voice = voice;
    utterance.onend = () => setReaderSpeechUi(false);
    utterance.onerror = () => setReaderSpeechUi(false);
    window.speechSynthesis.speak(utterance);
    setReaderSpeechUi(true);
  }

  function updateReaderTools() {
    if (els.bilingualBtn) {
      els.bilingualBtn.classList.toggle('is-active', state.bilingual);
      els.bilingualBtn.title = state.bilingual ? 'Скрыть оригинал' : 'Показать оригинал рядом с переводом';
    }
    if (els.readerText) {
      els.readerText.style.fontSize = state.readerFont + 'px';
      els.readerText.style.lineHeight = String(state.readerSpacing);
    }
    if (els.spacingBtn) els.spacingBtn.title = 'Межстрочный интервал: ' + state.readerSpacing;
    if (els.speakBtn) els.speakBtn.classList.toggle('is-active', readerSpeechActive);
    if (els.bookmarkBtn && state.currentChapter) {
      els.bookmarkBtn.classList.toggle('is-active', Boolean(state.currentChapter.bookmarked));
      els.bookmarkBtn.title = state.currentChapter.bookmarked ? 'Убрать закладку' : 'Поставить закладку';
    }
  }

  function renderChapterParagraphs() {
    const chapter = state.currentChapter;
    if (!chapter || !els.readerText) return;
    const translated = Epub.splitParagraphs(chapter.out || '');
    const original = Epub.splitParagraphs(chapter.src || '');
    const hasTranslation = translated.length > 0;
    const main = hasTranslation ? translated : original;
    const html = main.map((paragraph, index) => {
      const showOriginal = state.bilingual && hasTranslation && original.length > 0;
      const origText = showOriginal ? (original[index] || (original.length === 1 ? original[0] : '')) : '';
      return '<div class="reader-para">' +
        '<p class="reader-p">' + escapeHtml(paragraph) + '</p>' +
        (origText ? '<p class="reader-orig">' + escapeHtml(origText) + '</p>' : '') +
        '</div>';
    }).join('');
    els.readerText.innerHTML = html || '<p class="reader-empty">В этой главе пока нет текста.</p>';
    if (els.readerEnd) {
      els.readerEnd.textContent = hasTranslation ? 'Конец главы' : 'Оригинал главы — перевода пока нет';
    }
  }

  function renderReaderChrome() {
    const book = state.currentBook;
    const chapter = state.currentChapter;
    if (!book || !chapter) return;
    els.readerBookTitle.textContent = book.title;
    els.readerAuthor.textContent = book.author || '';
    els.readerAuthor.hidden = !book.author;
    els.chapterSelect.innerHTML = book.chapters.map((c, index) =>
      '<option value="' + escapeHtml(c.id) + '"' + (c.id === chapter.id ? ' selected' : '') + '>' +
      escapeHtml((index + 1) + '. ' + c.title) + '</option>'
    ).join('');
    els.chapterNum.textContent = 'Глава ' + (chapter.idx + 1) + ' из ' + book.chapters.length;
    els.chapterTitle.textContent = chapter.title;
    const idx = book.chapters.findIndex((c) => c.id === chapter.id);
    els.prevBtn.disabled = idx <= 0;
    els.nextBtn.disabled = idx === -1 || idx >= book.chapters.length - 1;
    els.progressFill.style.width = Math.max(0, Math.min(100, Number(chapter.progress) || 0)) + '%';
    updateReaderTools();
  }

  async function loadChapter(chapterId, options) {
    if (!state.currentBook) return;
    stopReaderSpeech();
    const opts = options || {};
    let chapter;
    try {
      chapter = await state.store.getChapter(chapterId);
    } catch (error) {
      toast((error && error.message) || 'Не удалось открыть главу', 'error');
      return;
    }
    state.currentChapter = chapter;
    // Синхронизируем метаданные в текущей книге.
    const meta = state.currentBook.chapters.find((c) => c.id === chapterId);
    if (meta) { meta.progress = chapter.progress; meta.bookmarked = chapter.bookmarked; }
    renderReaderChrome();
    renderChapterParagraphs();
    const scroller = els.readerScroll;
    scroller.scrollTop = 0;
    state.restoring = true;
    requestAnimationFrame(() => {
      const pct = Math.max(0, Math.min(100, Number(chapter.progress) || 0));
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.round(max * pct / 100);
      setTimeout(() => { state.restoring = false; }, 120);
    });
    try { await state.store.updateBook(state.currentBook.id, { lastChapterId: chapterId }); } catch (_) { /* ignore */ }
    if (opts.focusReader) { try { scroller.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
  }

  async function openBook(bookId, options) {
    const opts = options || {};
    let bookMeta = state.books.find((b) => b.id === bookId);
    let chapters = [];
    if (bookMeta) {
      for (const meta of bookMeta.chapters) {
        try { chapters.push(await state.store.getChapter(meta.id)); } catch (_) { /* пропускаем */ }
      }
    }
    if (!bookMeta || !chapters.length) {
      // Возможно, книга только что создана — обновим список.
      await refresh();
      bookMeta = state.books.find((b) => b.id === bookId);
      if (bookMeta) {
        chapters = [];
        for (const meta of bookMeta.chapters) {
          try { chapters.push(await state.store.getChapter(meta.id)); } catch (_) { /* ignore */ }
        }
      }
    }
    if (!bookMeta || !chapters.length) {
      toast('В книге пока нет глав', 'info');
      return;
    }
    state.currentBook = Object.assign({}, bookMeta, { chapters });
    state.view = 'reader';
    state.readerOpen = true;
    els.shelf.hidden = true;
    els.empty.hidden = true;
    els.results.hidden = true;
    els.reader.hidden = false;
    els.pane.classList.add('is-reading');
    let targetId = opts.chapterId || bookMeta.lastChapterId || chapters[0].id;
    if (!chapters.some((c) => c.id === targetId)) targetId = chapters[0].id;
    await loadChapter(targetId, { focusReader: true });
  }

  function closeReader() {
    stopReaderSpeech();
    state.readerOpen = false;
    state.currentBook = null;
    state.currentChapter = null;
    els.pane.classList.remove('is-reading');
    els.reader.hidden = true;
    state.view = 'shelf';
    refresh();
  }

  function queueProgressSave() {
    if (!state.currentChapter || state.restoring) return;
    clearTimeout(state.progressTimer);
    state.progressTimer = setTimeout(() => {
      const scroller = els.readerScroll;
      const max = scroller.scrollHeight - scroller.clientHeight;
      const progress = max <= 0 ? 100 : Math.max(0, Math.min(100, (scroller.scrollTop / max) * 100));
      if (!state.currentChapter) return;
      state.currentChapter.progress = progress;
      const meta = state.currentBook && state.currentBook.chapters.find((c) => c.id === state.currentChapter.id);
      if (meta) meta.progress = progress;
      els.progressFill.style.width = progress + '%';
      state.store.setProgress(state.currentChapter.id, Math.round(progress * 10) / 10).catch(() => {});
    }, 450);
  }

  async function toggleBookmark() {
    const chapter = state.currentChapter;
    if (!chapter) return;
    const next = !chapter.bookmarked;
    chapter.bookmarked = next;
    const meta = state.currentBook && state.currentBook.chapters.find((c) => c.id === chapter.id);
    if (meta) meta.bookmarked = next;
    updateReaderTools();
    try {
      await state.store.setBookmark(chapter.id, next);
      toast(next ? 'Закладка добавлена' : 'Закладка убрана', 'success');
    } catch (_) {
      chapter.bookmarked = !next;
      updateReaderTools();
      toast('Не удалось изменить закладку', 'error');
    }
  }

  async function exportBook(bookId, format) {
    let book = state.currentBook && state.currentBook.id === bookId ? state.currentBook : null;
    if (!book) {
      const meta = state.books.find((b) => b.id === bookId);
      if (!meta) return;
      const chapters = [];
      for (const m of meta.chapters) {
        try { chapters.push(await state.store.getChapter(m.id)); } catch (_) { /* ignore */ }
      }
      book = Object.assign({}, meta, { chapters });
    }
    if (!book.chapters.length) { toast('В книге нет глав', 'info'); return; }
    const stem = safeFileStem(book.title);
    try {
      if (format === 'epub') {
        const bytes = Epub.buildEpub(book);
        const path = await saveBytes(bytes, stem + '.epub', 'application/epub+zip');
        toastSaved(path, stem + '.epub');
      } else {
        const text = Epub.bookToTxt(book, { bilingual: state.bilingual });
        const path = await saveText(text, stem + '.txt');
        toastSaved(path, stem + '.txt');
      }
    } catch (error) {
      toast((error && error.message) || 'Не удалось сохранить книгу', 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Импорт и добавление книг
  // ---------------------------------------------------------------------------

  async function addBookAndRefresh(book, openAfter) {
    const saved = await state.store.addBook(book);
    await refresh();
    toast('Книга «' + saved.title + '» добавлена в библиотеку', 'success');
    if (openAfter && saved.chapters && saved.chapters.length) {
      await openBook(saved.id);
    }
    return saved;
  }

  async function importFile(file) {
    if (!file) return;
    const name = String(file.name || '');
    try {
      let book;
      if (/\.epub$/i.test(name)) {
        const buffer = await file.arrayBuffer();
        book = Epub.parseEpub(buffer, name.replace(/\.epub$/i, ''));
      } else if (/\.(txt|md)$/i.test(name)) {
        const text = await file.text();
        book = Epub.parseTxtBook(text, name.replace(/\.(txt|md)$/i, ''));
      } else {
        toast('Поддерживаются файлы .txt, .md и .epub', 'info');
        return;
      }
      clearSearch(false);
      await addBookAndRefresh(book, false);
    } catch (error) {
      toast((error && error.message) || 'Не удалось импортировать файл', 'error');
    }
  }

  function openModalForBook(book) {
    state.pendingBook = book;
    if (els.modalHeading) els.modalHeading.textContent = 'Добавить книгу в библиотеку';
    els.modalTitle.value = (book && book.title) || '';
    els.modalAuthor.value = (book && book.author) || '';
    if (els.modalChapter) {
      const first = book && book.chapters && book.chapters[0];
      els.modalChapter.value = (first && first.title) || 'Глава 1';
    }
    if (els.modalChapterRow) els.modalChapterRow.hidden = !(book && book.chapters && book.chapters.length === 1);
    els.modal.hidden = false;
    setTimeout(() => { try { els.modalTitle.focus(); els.modalTitle.select(); } catch (_) { /* ignore */ } }, 30);
  }

  function closeModal() {
    els.modal.hidden = true;
    state.pendingBook = null;
  }

  async function submitModal(event) {
    event.preventDefault();
    const book = state.pendingBook;
    if (!book) { closeModal(); return; }
    const title = els.modalTitle.value.trim() || book.title || 'Без названия';
    const author = els.modalAuthor.value.trim();
    if (book.chapters.length === 1 && els.modalChapter && els.modalChapter.value.trim()) {
      book.chapters[0].title = els.modalChapter.value.trim();
    }
    book.title = title;
    book.author = author;
    closeModal();
    try {
      clearSearch(false);
      await addBookAndRefresh(book, true);
    } catch (error) {
      toast((error && error.message) || 'Не удалось добавить книгу', 'error');
    }
  }

  /** Вызывается из app.js: добавить текущий текст/перевод как книгу. */
  function addFromText(payload) {
    const data = payload || {};
    const src = String(data.src || '').trim();
    const out = String(data.out || '').trim();
    if (!src && !out) {
      toast('Сначала переведите текст — затем его можно сохранить в библиотеку', 'info');
      return;
    }
    const now = new Date();
    const stamp = now.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    const firstLine = (out || src).split(/\n/).map((line) => line.trim()).find(Boolean) || '';
    const title = firstLine.length <= 60 ? firstLine : 'Перевод от ' + stamp;
    const chapterTitle = firstLine.length <= 60 && firstLine ? 'Глава 1' : (firstLine.slice(0, 60) || 'Глава 1');
    openModalForBook({
      id: Store.uid('b'),
      title: title || 'Перевод от ' + stamp,
      author: '',
      sourceLang: data.sourceLang || 'auto',
      chapters: [{
        id: Store.uid('c'), title: chapterTitle, sourceLang: data.sourceLang || 'auto', src, out
      }]
    });
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------

  function bind() {
    if (els.searchInput) {
      els.searchInput.addEventListener('input', () => {
        const value = els.searchInput.value;
        state.query = value;
        if (els.searchClear) els.searchClear.hidden = !value;
        clearTimeout(state.searchTimer);
        if (state.view === 'reader' && value.trim().length >= 2) closeReader();
        state.searchTimer = setTimeout(() => { runSearch(value); }, 240);
      });
      els.searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && els.searchInput.value) {
          event.stopPropagation();
          clearSearch(true);
          els.searchInput.blur();
        }
      });
    }
    if (els.searchClear) {
      els.searchClear.addEventListener('click', () => {
        clearSearch(true);
        if (els.searchInput) els.searchInput.focus();
      });
    }

    if (els.filters) {
      els.filters.addEventListener('click', (event) => {
        const btn = event.target.closest('.lib-filter');
        if (!btn) return;
        state.filter = btn.dataset.filter || 'all';
        els.filters.querySelectorAll('.lib-filter').forEach((b) => b.classList.toggle('is-active', b === btn));
        if (state.readerOpen) closeReader();
        if (state.query.trim().length >= 2) runSearch(state.query);
        else renderShelf();
      });
    }

    const triggerImport = () => { if (els.importInput) els.importInput.click(); };
    if (els.importBtn) els.importBtn.addEventListener('click', triggerImport);
    if (els.emptyImportBtn) els.emptyImportBtn.addEventListener('click', triggerImport);
    if (els.importInput) {
      els.importInput.addEventListener('change', () => {
        const file = els.importInput.files && els.importInput.files[0];
        els.importInput.value = '';
        if (file) importFile(file);
      });
    }
    const gotoText = () => window.dispatchEvent(new CustomEvent('novelingo:goto-text'));
    if (els.fromTextBtn) els.fromTextBtn.addEventListener('click', gotoText);
    if (els.emptyTextBtn) els.emptyTextBtn.addEventListener('click', gotoText);

    // Полка: делегирование
    if (els.shelf) {
      els.shelf.addEventListener('click', async (event) => {
        const card = event.target.closest('.book-card');
        if (!card) return;
        const id = card.dataset.id;
        const actBtn = event.target.closest('[data-act]');
        const act = actBtn ? actBtn.dataset.act : 'read';
        if (act === 'delete') {
          const btn = actBtn;
          if (state.deleteArmed !== id) {
            if (state.deleteArmed) {
              const prev = els.shelf.querySelector('.book-card[data-id="' + state.deleteArmed + '"] [data-act="delete"]');
              if (prev) { prev.textContent = 'Удалить'; prev.classList.remove('is-armed'); }
            }
            state.deleteArmed = id;
            btn.textContent = 'Точно удалить?';
            btn.classList.add('is-armed');
            clearTimeout(state.deleteTimer);
            state.deleteTimer = setTimeout(() => {
              if (state.deleteArmed === id) {
                btn.textContent = 'Удалить';
                btn.classList.remove('is-armed');
                state.deleteArmed = null;
              }
            }, 2600);
          } else {
            clearTimeout(state.deleteTimer);
            state.deleteArmed = null;
            try {
              await state.store.deleteBook(id);
              await refresh();
              toast('Книга удалена из библиотеки', 'info');
            } catch (error) {
              toast((error && error.message) || 'Не удалось удалить книгу', 'error');
            }
          }
          return;
        }
        if (act === 'export') {
          event.stopPropagation();
          exportBook(id, 'epub');
          return;
        }
        openBook(id);
      });
    }

    // Поиск: делегирование
    if (els.results) {
      els.results.addEventListener('click', (event) => {
        const hit = event.target.closest('.search-hit');
        if (!hit) return;
        const hits = els.results._hits || [];
        const item = hits[Number(hit.dataset.index)];
        if (!item) return;
        openBook(item.bookId, { chapterId: item.chapterId });
      });
    }

    // Читалка
    if (els.readerBack) els.readerBack.addEventListener('click', closeReader);
    if (els.chapterSelect) {
      els.chapterSelect.addEventListener('change', () => {
        loadChapter(els.chapterSelect.value, { focusReader: true });
      });
    }
    if (els.bilingualBtn) {
      els.bilingualBtn.addEventListener('click', () => {
        state.bilingual = !state.bilingual;
        saveReaderPrefs();
        renderChapterParagraphs();
        updateReaderTools();
      });
    }
    if (els.spacingBtn) {
      els.spacingBtn.addEventListener('click', () => {
        const index = SPACING_STEPS.indexOf(state.readerSpacing);
        state.readerSpacing = SPACING_STEPS[(index + 1) % SPACING_STEPS.length];
        saveReaderPrefs();
        updateReaderTools();
      });
    }
    if (els.speakBtn) els.speakBtn.addEventListener('click', toggleReaderSpeech);
    if (els.fontDown) {
      els.fontDown.addEventListener('click', () => {
        state.readerFont = Math.max(14, state.readerFont - 2);
        saveReaderPrefs();
        updateReaderTools();
      });
    }
    if (els.fontUp) {
      els.fontUp.addEventListener('click', () => {
        state.readerFont = Math.min(30, state.readerFont + 2);
        saveReaderPrefs();
        updateReaderTools();
      });
    }
    if (els.bookmarkBtn) els.bookmarkBtn.addEventListener('click', toggleBookmark);
    if (els.exportEpub) els.exportEpub.addEventListener('click', () => {
      if (state.currentBook) exportBook(state.currentBook.id, 'epub');
    });
    if (els.exportTxt) els.exportTxt.addEventListener('click', () => {
      if (state.currentBook) exportBook(state.currentBook.id, 'txt');
    });
    if (els.prevBtn) {
      els.prevBtn.addEventListener('click', () => {
        if (!state.currentBook || !state.currentChapter) return;
        const idx = state.currentBook.chapters.findIndex((c) => c.id === state.currentChapter.id);
        if (idx > 0) loadChapter(state.currentBook.chapters[idx - 1].id, { focusReader: true });
      });
    }
    if (els.nextBtn) {
      els.nextBtn.addEventListener('click', () => {
        if (!state.currentBook || !state.currentChapter) return;
        const idx = state.currentBook.chapters.findIndex((c) => c.id === state.currentChapter.id);
        if (idx !== -1 && idx < state.currentBook.chapters.length - 1) loadChapter(state.currentBook.chapters[idx + 1].id, { focusReader: true });
      });
    }
    if (els.readerScroll) {
      els.readerScroll.addEventListener('scroll', queueProgressSave, { passive: true });
    }
    window.addEventListener('keydown', (event) => {
      if (!state.readerOpen) return;
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (event.key === 'ArrowLeft' && els.prevBtn && !els.prevBtn.disabled) { event.preventDefault(); els.prevBtn.click(); }
      if (event.key === 'ArrowRight' && els.nextBtn && !els.nextBtn.disabled) { event.preventDefault(); els.nextBtn.click(); }
    });

    // Модальное окно
    if (els.modalForm) els.modalForm.addEventListener('submit', submitModal);
    if (els.modalCancel) els.modalCancel.addEventListener('click', closeModal);
    if (els.modalCancelBtn) els.modalCancelBtn.addEventListener('click', closeModal);
    if (els.modal) {
      els.modal.addEventListener('click', (event) => {
        if (event.target === els.modal) closeModal();
      });
    }
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && els.modal && !els.modal.hidden) {
        event.stopPropagation();
        closeModal();
      }
    }, true);
  }

  const api = {
    get ready() { return Boolean(state.store); },
    init() {
      if (state.store) return;
      state.store = IS_TAURI && TAURI
        ? Store.createTauriStore((command, args) => TAURI.core.invoke(command, args))
        : Store.createBrowserStore(window.localStorage);
      // Модальное окно должно работать и со вкладки «Текст», поэтому выносим его
      // из скрытой панели библиотеки на верхний уровень документа.
      if (els.modal && els.modal.parentElement !== document.body) document.body.appendChild(els.modal);
      loadReaderPrefs();
      bind();
      refresh();
    },
    refresh,
    openBook,
    addFromText,
    importFile,
    async exportLibraryJson() {
      return state.store.exportLibrary();
    },
    async importLibraryJson(json, replace) {
      const count = await state.store.importLibrary(json, replace);
      clearSearch(false);
      await refresh();
      return count;
    },
    get store() { return state.store; },
    get state() { return state; }
  };

  window.NovelLibraryUI = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.init(), { once: true });
  else api.init();
})();
