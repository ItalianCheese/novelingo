const assert = require('assert');
const Library = require('../ui/library.js');

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

(async () => {
  const store = Library.createBrowserStore(fakeStorage());
  assert.strictEqual(store.kind, 'localStorage');

  const book = await store.addBook({
    title: 'Veyra', author: 'Elian', sourceLang: 'en',
    chapters: [{ title: 'Chapter 1', src: 'The quick brown fox', out: 'Быстрая лиса' }]
  });
  assert.ok(book.id);
  assert.strictEqual(book.chapters.length, 1);
  const chapterId = book.chapters[0].id;

  const list = await store.listBooks();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].chapters[0].srcChars, 19);

  const chapter = await store.getChapter(chapterId);
  assert.strictEqual(chapter.src, 'The quick brown fox');

  await store.setProgress(chapterId, 55);
  await store.setBookmark(chapterId, true);
  const updated = await store.getChapter(chapterId);
  assert.strictEqual(updated.progress, 55);
  assert.strictEqual(updated.bookmarked, true);

  await store.updateChapter(chapterId, { out: 'Быстрая коричневая лиса' });
  const search = await store.search('коричневая');
  assert.strictEqual(search.length, 1);
  assert.strictEqual(search[0].field, 'translation');
  assert.strictEqual(search[0].chapterId, chapterId);

  const added = await store.addChapter(book.id, { title: 'Chapter 2', src: 'Second', out: 'Вторая' });
  assert.strictEqual(added.chapters.length, 2);

  const exported = await store.exportLibrary();
  const parsed = JSON.parse(exported);
  assert.strictEqual(parsed.app, 'NovelLingo');
  assert.strictEqual(parsed.books.length, 1);

  const second = Library.createBrowserStore(fakeStorage());
  const count = await second.importLibrary(exported, true);
  assert.strictEqual(count, 1);
  assert.strictEqual((await second.listBooks()).length, 1);

  await store.deleteChapter(chapterId);
  const afterDelete = await store.getChapter(added.chapters[1].id);
  assert.strictEqual(afterDelete.title, 'Chapter 2');

  await store.deleteBook(book.id);
  assert.strictEqual((await store.listBooks()).length, 0);

  console.log('library.test.js: OK');
})().catch((err) => { console.error(err); process.exit(1); });
