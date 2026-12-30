const assert = require('assert');
const Glossary = require('../ui/glossary.js');

const parsed = Glossary.parseGlossary([
  'Veyra = Вейра',
  'Elian=Элиан',
  'Lantern Keeper = Хранитель фонарей',
  'строка без разделителя',
  '   = пусто',
  ''
].join('\n'));

assert.strictEqual(parsed.entries.length, 3);
assert.strictEqual(parsed.invalid, 2);
const byFrom = Object.fromEntries(parsed.entries.map((e) => [e.from, e.to]));
assert.strictEqual(byFrom['Veyra'], 'Вейра');
assert.strictEqual(byFrom['Elian'], 'Элиан');
assert.strictEqual(byFrom['Lantern Keeper'], 'Хранитель фонарей');

// Longest entries are applied first (Lantern Keeper before a shorter overlap).
const text = 'The Lantern Keeper of Veyra met Elian.';
const applied = Glossary.applyGlossary(text, parsed.entries);
assert.strictEqual(applied, 'The Хранитель фонарей of Вейра met Элиан.');

// Latin word boundaries: "Veyra" must not match inside "Veyrana".
assert.strictEqual(Glossary.applyGlossary('Veyrana', parsed.entries), 'Veyrana');
assert.strictEqual(Glossary.applyGlossary('', parsed.entries), '');
assert.strictEqual(Glossary.applyGlossary('text', []), 'text');

// Duplicate entries: last one wins, no crash.
const dup = Glossary.parseGlossary('Dragon = Дракон\nDragon = Дракончик');
assert.strictEqual(dup.entries.length, 1);
assert.strictEqual(dup.entries[0].to, 'Дракончик');

console.log('glossary.test.js: OK');
