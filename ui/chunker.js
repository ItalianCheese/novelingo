/*
 * NovelLingo — разбиение больших текстов на фрагменты для перевода.
 * Чистый JS без зависимостей: используется в интерфейсе и в Node-тестах.
 */
(function (root) {
  'use strict';

  const MAX_CHARS = 200000;
  const CHUNK_SIZE = 3000;
  const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

  /** Нормализует переводы строк и убирает пустые края текста. */
  function normalizeText(raw) {
    return String(raw == null ? '' : raw)
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/^\s+|\s+$/g, '');
  }

  /** Делит текст на абзацы по пустым строкам. */
  function splitParagraphs(text) {
    const parts = text.split(/\n[ \t]*\n+/);
    const paragraphs = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].replace(/^[ \t]+|[ \t]+$/g, '');
      if (!part.trim()) continue;
      paragraphs.push({ text: part, sepBefore: paragraphs.length ? '\n\n' : '' });
    }
    return paragraphs;
  }

  /**
   * Ищет безопасное место разреза внутри первых maxLen символов:
   * конец предложения, затем пробел/перенос строки, затем жёсткий разрез.
   */
  function findCut(text, maxLen) {
    const limit = Math.min(maxLen, Math.max(1, text.length - 1));
    const minCut = Math.max(1, Math.floor(limit * 0.45));
    const probe = text.slice(0, Math.min(text.length, limit + 16));

    // Концы предложений: . ! ? … 。 ！ ？ с закрывающими кавычками/скобками.
    const sentenceRe = /[.!?…。！？]+[»”"'’)\]}」』】〕〉》]*(\s+|(?=[A-Za-zА-Яа-яЁё\u00c0-\u024f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]))/g;
    let best = -1;
    let match;
    while ((match = sentenceRe.exec(probe)) !== null) {
      const end = match.index + match[0].length;
      if (end <= limit && end >= minCut) best = end;
      if (match[0].length === 0) sentenceRe.lastIndex++;
    }
    if (best > 0) return best;

    // Пробел или перенос строки.
    for (let i = limit; i >= minCut; i--) {
      if (/\s/.test(text[i])) return i + 1;
    }

    // Жёсткий разрез (не разрываем суррогатную пару).
    let cut = limit;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut = Math.max(1, cut - 1);
    return cut;
  }

  /**
   * Делит слишком длинный абзац на куски длиной не больше maxLen.
   * Возвращает [{ text, sepAfter }], где sepAfter — разделитель,
   * который нужно поставить после перевода этого куска.
   */
  function splitOversizedParagraph(paragraph, maxLen) {
    const pieces = [];
    let rest = paragraph.replace(/^\s+/, '');

    while (rest.length > maxLen) {
      const cut = findCut(rest, maxLen);
      let piece = rest.slice(0, cut);
      let tail = rest.slice(cut);

      const ws = tail.match(/^\s+/);
      let whitespace = ws ? ws[0] : '';
      if (ws) tail = tail.slice(whitespace.length);

      // Пробелы в конце куска тоже становятся разделителем.
      const tailWs = piece.match(/\s+$/);
      if (tailWs) {
        whitespace = tailWs[0] + whitespace;
        piece = piece.slice(0, piece.length - tailWs[0].length);
      }

      if (!piece) {
        // Защита от зацикливания на экзотических пробелах.
        piece = rest.slice(0, cut);
        tail = rest.slice(cut);
        whitespace = '';
      }

      pieces.push({
        text: piece,
        sepAfter: /[\n\r]/.test(whitespace) ? '\n' : ' '
      });
      rest = tail.replace(/^\s+/, '');
    }

    const last = rest.replace(/\s+$/, '');
    if (last) pieces.push({ text: last, sepAfter: '' });

    // Если после обрезки пробелов кусок всё ещё длиннее лимита — режем повторно.
    const safe = [];
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (piece.text.length <= maxLen) {
        safe.push(piece);
      } else {
        const inner = splitOversizedParagraph(piece.text, maxLen);
        if (inner.length) inner[inner.length - 1].sepAfter = piece.sepAfter;
        for (let j = 0; j < inner.length; j++) safe.push(inner[j]);
      }
    }
    return safe;
  }

  /**
   * Собирает фрагменты для перевода.
   * Каждый фрагмент: { text, sep }. sep — строка, которая ставится ПЕРЕД
   * переводом этого фрагмента при склейке результата.
   */
  function buildChunks(raw, maxLen) {
    const limit = maxLen || CHUNK_SIZE;
    const text = normalizeText(raw);
    if (!text) return [];

    const paragraphs = splitParagraphs(text);
    const chunks = [];
    let buffer = [];
    let bufferLen = 0;
    let bufferStartSep = '';

    function flushBuffer() {
      if (!buffer.length) return;
      const first = chunks.length === 0;
      chunks.push({
        text: buffer.join('\n\n'),
        sep: first ? '' : (bufferStartSep || '\n\n')
      });
      buffer = [];
      bufferLen = 0;
      bufferStartSep = '';
    }

    for (let i = 0; i < paragraphs.length; i++) {
      const paragraph = paragraphs[i];
      if (paragraph.text.length <= limit) {
        const extra = (buffer.length ? 2 : 0) + paragraph.text.length;
        if (buffer.length && bufferLen + extra > limit) flushBuffer();
        if (!buffer.length) bufferStartSep = paragraph.sepBefore;
        bufferLen += (buffer.length ? 2 : 0) + paragraph.text.length;
        buffer.push(paragraph.text);
      } else {
        flushBuffer();
        const pieces = splitOversizedParagraph(paragraph.text, limit);
        for (let j = 0; j < pieces.length; j++) {
          let sep;
          if (j === 0) {
            sep = chunks.length === 0 ? '' : (paragraph.sepBefore || '\n\n');
          } else {
            sep = pieces[j - 1].sepAfter;
          }
          chunks.push({ text: pieces[j].text, sep: sep });
        }
      }
    }
    flushBuffer();

    return chunks;
  }

  /** Склеивает переводы фрагментов в итоговый текст. */
  function joinTranslations(chunks, results) {
    let output = '';
    for (let i = 0; i < chunks.length; i++) {
      const result = results[i];
      if (!result) break;
      output += chunks[i].sep + String(result.text || '').replace(/^\s+|\s+$/g, '');
    }
    return output;
  }

  function countWords(text) {
    const value = String(text || '');
    const cjk = (value.match(CJK_RE) || []).length;
    const rest = value.replace(CJK_RE, ' ');
    const words = (rest.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || []).length;
    return cjk + words;
  }

  function formatNumber(value) {
    return Math.round(Number(value) || 0).toLocaleString('ru-RU');
  }

  const api = {
    MAX_CHARS: MAX_CHARS,
    CHUNK_SIZE: CHUNK_SIZE,
    normalizeText: normalizeText,
    splitParagraphs: splitParagraphs,
    splitOversizedParagraph: splitOversizedParagraph,
    findCut: findCut,
    buildChunks: buildChunks,
    joinTranslations: joinTranslations,
    countWords: countWords,
    formatNumber: formatNumber
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.NovelChunker = api;
})(typeof window !== 'undefined' ? window : globalThis);
