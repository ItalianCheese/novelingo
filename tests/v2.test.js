const assert = require('assert');
const Stitch = require('../ui/chapter_stitch.js');
const Epub = require('../ui/epub.js');

// --- chapter_stitch: overlap between frames ---
const stitcher = Stitch.createStitcher();
let r = stitcher.addFrame(['Первый абзац.', 'Второй абзац.']);
assert.deepStrictEqual(r.added, ['Первый абзац.', 'Второй абзац.']);
r = stitcher.addFrame(['Второй абзац.', 'Третий абзац.']);
assert.deepStrictEqual(r.added, ['Третий абзац.']);
assert.strictEqual(r.overlap, 1);
r = stitcher.addFrame(['Второй абзац.', 'Третий абзац.']);
assert.deepStrictEqual(r.added, []);
assert.strictEqual(r.repeated, true);
r = stitcher.addFrame(['Четвёртый абзац.']);
assert.deepStrictEqual(r.added, ['Четвёртый абзац.']);
stitcher.reset();
assert.strictEqual(stitcher.previous.length, 0);

// --- EPUB build + parse roundtrip ---
const book = {
  id: 'b_test',
  title: 'Лантерн & Вейра',
  author: 'Elian',
  sourceLang: 'en',
  chapters: [
    { title: 'Глава 1', src: 'The Lantern Keeper of Veyra.\n\nHe left the valley.', out: 'Хранитель фонарей Вейры.\n\nОн покинул долину.' },
    { title: 'Глава 2', src: 'Second chapter.', out: 'Вторая глава.' }
  ]
};
const bytes = Epub.buildEpub(book);
assert.ok(bytes instanceof Uint8Array && bytes.length > 200);
const parsed = Epub.parseEpub(bytes);
assert.strictEqual(parsed.title.indexOf('Лантерн') === 0 || parsed.title.indexOf('Вейра') !== -1, true, 'unexpected title: ' + parsed.title);
assert.strictEqual(parsed.chapters.length, 2);
assert.ok(parsed.chapters[0].src.indexOf('Хранитель фонарей') !== -1);
assert.ok(parsed.chapters[1].src.indexOf('Вторая глава') !== -1);

// --- TXT export ---
const txt = Epub.bookToTxt(book, { bilingual: true });
assert.ok(txt.indexOf('Хранитель фонарей Вейры.') !== -1);
assert.ok(txt.indexOf('[The Lantern Keeper of Veyra.]') !== -1);

// --- TXT import: headings and fallback split ---
const txtBook = Epub.parseTxtBook('Глава 1\nТекст первой главы.\n\nГлава 2\nТекст второй главы.', 'Книга');
assert.strictEqual(txtBook.chapters.length, 2);
assert.strictEqual(txtBook.chapters[0].title, 'Глава 1');
assert.ok(txtBook.chapters[1].src.indexOf('Текст второй главы.') !== -1);

const longText = ('Очень длинный абзац. '.repeat(80) + '\n\n').repeat(20);
const big = Epub.parseTxtBook(longText, 'Большая книга');
assert.ok(big.chapters.length >= 2, 'long text should be split into parts');
assert.strictEqual(big.chapters[0].title, 'Часть 1');

console.log('v2.test.js: OK');
