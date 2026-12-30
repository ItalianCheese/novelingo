/*
 * NovelLingo — глоссарий (словарь терминов и имён).
 * Формат строки: «Оригинал = Перевод» (также поддерживаются «->», «=>», «→»).
 * Подстановка выполняется до отправки текста в переводчик: русские термины
 * помогают сохранить единообразие имён и названий, а переводчик согласует их
 * с падежами и контекстом.
 */
(function (root) {
  'use strict';

  const STORAGE_KEY = 'novelingo.glossary.v1';
  const MAX_ENTRIES = 200;
  const MAX_TERM_LENGTH = 120;

  function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isWordChar(ch) {
    return /[A-Za-z0-9\u00C0-\u024F\u0400-\u04FF]/.test(ch);
  }

  function hasCasedLetters(text) {
    return /[A-Za-z\u00C0-\u024F\u0400-\u04FF]/.test(text);
  }

  function compileEntry(from, to) {
    const escaped = escapeRegex(from);
    const prefix = isWordChar(from.charAt(0)) ? '(?<![\\p{L}\\p{N}])' : '';
    const suffix = isWordChar(from.charAt(from.length - 1)) ? '(?![\\p{L}\\p{N}])' : '';
    const flags = hasCasedLetters(from) ? 'giu' : 'gu';
    let regex;
    try {
      regex = new RegExp(prefix + escaped + suffix, flags);
    } catch (_) {
      regex = new RegExp(escaped, flags);
    }
    return { from: from, to: to, regex: regex };
  }

  function parseGlossary(raw) {
    const lines = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').split('\n');
    const entries = [];
    const seen = new Map();
    let invalid = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.charAt(0) === '#') continue;
      const match = line.match(/^(.*?)\s*(?:=>|->|→|=)\s*(.*)$/);
      if (!match) {
        invalid += 1;
        continue;
      }
      const from = match[1].trim();
      const to = match[2].trim();
      if (!from || !to || from.length > MAX_TERM_LENGTH || to.length > MAX_TERM_LENGTH) {
        invalid += 1;
        continue;
      }
      const key = from.toLocaleLowerCase('ru-RU');
      if (seen.has(key)) {
        entries[seen.get(key)] = compileEntry(from, to);
      } else {
        seen.set(key, entries.length);
        entries.push(compileEntry(from, to));
      }
    }

    entries.sort((a, b) => b.from.length - a.from.length);
    return { entries: entries.slice(0, MAX_ENTRIES), invalid: invalid };
  }

  function loadGlossary() {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(STORAGE_KEY) || '';
      return parseGlossary(raw).entries;
    } catch (_) {
      return [];
    }
  }

  function applyGlossary(text, entries) {
    if (!entries || !entries.length || !text) return String(text == null ? '' : text);
    let result = String(text);
    for (const entry of entries) {
      result = result.replace(entry.regex, () => entry.to);
    }
    return result;
  }

  const api = {
    STORAGE_KEY: STORAGE_KEY,
    MAX_ENTRIES: MAX_ENTRIES,
    parseGlossary: parseGlossary,
    loadGlossary: loadGlossary,
    applyGlossary: applyGlossary,
    compileEntry: compileEntry
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.NovelGlossary = api;
})(typeof window !== 'undefined' ? window : globalThis);
