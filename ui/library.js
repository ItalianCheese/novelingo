/*
 * NovelLingo — хранилище библиотеки.
 * В настольном приложении используется SQLite (Rust-команды library_*),
 * в браузерном предпросмотре — localStorage с тем же API.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NovelLibrary = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LS_KEY = 'novelingo.library.v1';

  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function metaOf(chapter) {
    return {
      id: chapter.id,
      bookId: chapter.bookId,
      idx: chapter.idx,
      title: chapter.title,
      sourceLang: chapter.sourceLang || 'auto',
      srcChars: (chapter.src || '').length,
      outChars: (chapter.out || '').length,
      progress: chapter.progress || 0,
      bookmarked: Boolean(chapter.bookmarked),
      createdAt: chapter.createdAt || Date.now(),
      updatedAt: chapter.updatedAt || Date.now()
    };
  }

  function createTauriStore(invoke) {
    const call = (name, args) => invoke(name, args || {});
    return {
      kind: 'sqlite',
      async listBooks() { return call('library_list_books'); },
      async getChapter(id) { return call('library_get_chapter', { id }); },
      async addBook(book) {
        const payload = {
          id: book.id || undefined,
          title: book.title || 'Без названия',
          author: book.author || '',
          sourceLang: book.sourceLang || 'auto',
          chapters: (book.chapters || []).map((c) => ({
            id: c.id || undefined,
            title: c.title || '',
            sourceLang: c.sourceLang || 'auto',
            src: c.src || '',
            out: c.out || ''
          }))
        };
        return call('library_add_book', { book: payload });
      },
      async deleteBook(id) { return call('library_delete_book', { id }); },
      async addChapter(bookId, chapter) {
        return call('library_add_chapter', {
          bookId,
          chapter: {
            id: chapter.id || undefined,
            title: chapter.title || '',
            sourceLang: chapter.sourceLang || 'auto',
            src: chapter.src || '',
            out: chapter.out || ''
          }
        });
      },
      async updateBook(id, patch) {
        const args = { id };
        if (patch.title !== undefined) args.title = patch.title;
        if (patch.author !== undefined) args.author = patch.author;
        if (patch.lastChapterId !== undefined) args.lastChapterId = patch.lastChapterId;
        return call('library_update_book', args);
      },
      async updateChapter(id, patch) {
        const args = { id };
        if (patch.title !== undefined) args.title = patch.title;
        if (patch.src !== undefined) args.src = patch.src;
        if (patch.out !== undefined) args.out = patch.out;
        return call('library_update_chapter', args);
      },
      async deleteChapter(id) { return call('library_delete_chapter', { id }); },
      async setProgress(id, progress) { return call('library_set_progress', { id, progress: Number(progress) || 0 }); },
      async setBookmark(id, bookmarked) { return call('library_set_bookmark', { id, bookmarked: Boolean(bookmarked) }); },
      async search(query) { return call('library_search', { query }); },
      async exportLibrary() { return call('library_export_json'); },
      async importLibrary(json, replace) { return call('library_import_json', { json, replace: Boolean(replace) }); }
    };
  }

  function createBrowserStore(storage) {
    const store = storage || root.localStorage;
    function load() {
      try {
        const raw = store.getItem(LS_KEY);
        if (!raw) return { books: [] };
        const data = JSON.parse(raw);
        return data && Array.isArray(data.books) ? data : { books: [] };
      } catch (_) { return { books: [] }; }
    }
    function save(data) {
      try { store.setItem(LS_KEY, JSON.stringify(data)); } catch (_) { /* ignore quota */ }
    }
    function toBookDto(book) {
      return {
        id: book.id, title: book.title, author: book.author || '', sourceLang: book.sourceLang || 'auto',
        createdAt: book.createdAt, updatedAt: book.updatedAt, lastChapterId: book.lastChapterId || null,
        chapters: (book.chapters || []).slice().sort((a, b) => a.idx - b.idx).map(metaOf)
      };
    }
    return {
      kind: 'localStorage',
      async listBooks() {
        return load().books.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(toBookDto);
      },
      async getChapter(id) {
        for (const book of load().books) {
          const chapter = (book.chapters || []).find((c) => c.id === id);
          if (chapter) return JSON.parse(JSON.stringify(chapter));
        }
        throw new Error('Глава не найдена.');
      },
      async addBook(book) {
        const data = load();
        const now = Date.now();
        let id = book.id || uid('b');
        while (data.books.some((b) => b.id === id)) id = uid('b');
        const chapters = (book.chapters || []).map((c, idx) => ({
          id: c.id || uid('c'), bookId: id, idx,
          title: c.title || ('Глава ' + (idx + 1)), sourceLang: c.sourceLang || book.sourceLang || 'auto',
          src: c.src || '', out: c.out || '', progress: 0, bookmarked: false,
          createdAt: now, updatedAt: now
        }));
        const record = {
          id, title: book.title || 'Без названия', author: book.author || '', sourceLang: book.sourceLang || 'auto',
          createdAt: now, updatedAt: now, lastChapterId: chapters[0] ? chapters[0].id : null, chapters
        };
        data.books.unshift(record);
        save(data);
        return toBookDto(record);
      },
      async deleteBook(id) {
        const data = load();
        data.books = data.books.filter((b) => b.id !== id);
        save(data);
      },
      async addChapter(bookId, chapter) {
        const data = load();
        const book = data.books.find((b) => b.id === bookId);
        if (!book) throw new Error('Книга не найдена.');
        const now = Date.now();
        const idx = book.chapters.reduce((max, c) => Math.max(max, c.idx), -1) + 1;
        book.chapters.push({
          id: chapter.id || uid('c'), bookId, idx, title: chapter.title || ('Глава ' + (idx + 1)),
          sourceLang: chapter.sourceLang || 'auto', src: chapter.src || '', out: chapter.out || '',
          progress: 0, bookmarked: false, createdAt: now, updatedAt: now
        });
        book.updatedAt = now;
        save(data);
        return toBookDto(book);
      },
      async updateBook(id, patch) {
        const data = load();
        const book = data.books.find((b) => b.id === id);
        if (!book) return;
        if (patch.title !== undefined) book.title = patch.title || 'Без названия';
        if (patch.author !== undefined) book.author = patch.author || '';
        if (patch.lastChapterId !== undefined && book.chapters.some((c) => c.id === patch.lastChapterId)) {
          book.lastChapterId = patch.lastChapterId;
        }
        data.books.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        save(data);
      },
      async updateChapter(id, patch) {
        const data = load();
        for (const book of data.books) {
          const chapter = (book.chapters || []).find((c) => c.id === id);
          if (!chapter) continue;
          if (patch.title !== undefined) chapter.title = patch.title || 'Без названия';
          if (patch.src !== undefined) chapter.src = patch.src;
          if (patch.out !== undefined) chapter.out = patch.out;
          chapter.updatedAt = Date.now();
          save(data);
          return;
        }
      },
      async deleteChapter(id) {
        const data = load();
        for (const book of data.books) {
          const index = (book.chapters || []).findIndex((c) => c.id === id);
          if (index === -1) continue;
          book.chapters.splice(index, 1);
          if (book.lastChapterId === id) book.lastChapterId = book.chapters[0] ? book.chapters[0].id : null;
          save(data);
          return;
        }
      },
      async setProgress(id, progress) {
        const data = load();
        for (const book of data.books) {
          const chapter = (book.chapters || []).find((c) => c.id === id);
          if (!chapter) continue;
          chapter.progress = Math.max(0, Math.min(100, Number(progress) || 0));
          chapter.updatedAt = Date.now();
          save(data);
          return;
        }
      },
      async setBookmark(id, bookmarked) {
        const data = load();
        for (const book of data.books) {
          const chapter = (book.chapters || []).find((c) => c.id === id);
          if (!chapter) continue;
          chapter.bookmarked = Boolean(bookmarked);
          chapter.updatedAt = Date.now();
          save(data);
          return;
        }
      },
      async search(query) {
        const q = String(query || '').trim().toLowerCase();
        if (q.length < 2) return [];
        const hits = [];
        const data = load();
        for (const book of data.books) {
          for (const chapter of book.chapters || []) {
            const fields = [['translation', chapter.out], ['original', chapter.src], ['chapter', chapter.title], ['book', book.title], ['author', book.author]];
            for (const [field, text] of fields) {
              const value = String(text || '');
              const pos = value.toLowerCase().indexOf(q);
              if (pos === -1) continue;
              const start = Math.max(0, pos - 60);
              const end = Math.min(value.length, pos + q.length + 60);
              hits.push({
                bookId: book.id, bookTitle: book.title, chapterId: chapter.id, chapterTitle: chapter.title,
                snippet: (start > 0 ? '…' : '') + value.slice(start, end).replace(/\s+/g, ' ') + (end < value.length ? '…' : ''),
                field
              });
              break;
            }
            if (hits.length >= 60) return hits;
          }
        }
        return hits;
      },
      async exportLibrary() {
        const data = load();
        return JSON.stringify({ app: 'NovelLingo', version: 2, exportedAt: Date.now(), books: data.books });
      },
      async importLibrary(json, replace) {
        let parsed;
        try { parsed = JSON.parse(json); } catch (_) { throw new Error('Файл не похож на резервную копию NovelLingo.'); }
        if (!parsed || !Array.isArray(parsed.books)) throw new Error('Файл не похож на резервную копию NovelLingo.');
        const data = replace ? { books: [] } : load();
        const now = Date.now();
        for (const book of parsed.books) {
          let id = book.id || uid('b');
          while (data.books.some((b) => b.id === id)) id = uid('b');
          const chapters = (book.chapters || []).map((c, idx) => ({
            id: c.id || uid('c'), bookId: id, idx, title: c.title || ('Глава ' + (idx + 1)),
            sourceLang: c.sourceLang || 'auto', src: c.src || '', out: c.out || '',
            progress: Number(c.progress) || 0, bookmarked: Boolean(c.bookmarked),
            createdAt: c.createdAt || now, updatedAt: c.updatedAt || now
          }));
          data.books.unshift({
            id, title: book.title || 'Без названия', author: book.author || '', sourceLang: book.sourceLang || 'auto',
            createdAt: book.createdAt || now, updatedAt: book.updatedAt || now,
            lastChapterId: chapters.some((c) => c.id === book.lastChapterId) ? book.lastChapterId : (chapters[0] ? chapters[0].id : null),
            chapters
          });
        }
        save(data);
        return parsed.books.length;
      }
    };
  }

  return { createTauriStore, createBrowserStore, LS_KEY, uid };
});
