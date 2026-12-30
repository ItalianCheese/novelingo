const assert = require('assert');
const Chunker = require('../ui/chunker.js');

// normalizeText
assert.strictEqual(Chunker.normalizeText('  \uFEFFHello\r\nworld  '), 'Hello\nworld');

// splitParagraphs
const paragraphs = Chunker.splitParagraphs('First paragraph.\n\nSecond paragraph.');
assert.strictEqual(paragraphs.length, 2);
assert.strictEqual(paragraphs[0].text, 'First paragraph.');
assert.strictEqual(paragraphs[1].sepBefore, '\n\n');

// buildChunks respects max length and keeps all words
const long = Array.from({ length: 120 }, (_, i) => 'word' + i).join(' ');
const chunks = Chunker.buildChunks(long, 120);
assert.ok(chunks.length > 1, 'long text should be split');
for (const chunk of chunks) assert.ok(chunk.text.length <= 120, 'chunk too large: ' + chunk.text.length);
const words = chunks.map((c) => c.text).join(' ').match(/word\d+/g);
assert.strictEqual(words.length, 120);
assert.strictEqual(words[0], 'word0');
assert.strictEqual(words[119], 'word119');

// oversized paragraph without spaces (CJK) is split
const cjk = 'あ'.repeat(95);
const cjkChunks = Chunker.buildChunks(cjk, 40);
assert.ok(cjkChunks.length >= 3);
assert.strictEqual(cjkChunks.map((c) => c.text).join(''), cjk);

// countWords and formatNumber
assert.strictEqual(Chunker.countWords('Hello world!'), 2);
assert.strictEqual(Chunker.countWords('Привет, мир и ещё раз мир'), 6);
assert.ok(Chunker.formatNumber(12345).replace(/\s/g, ' ').indexOf('12') === 0);

console.log('chunker.test.js: OK');
