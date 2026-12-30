/*
 * NovelLingo — экспорт и импорт EPUB / TXT для библиотеки и сборщика глав.
 * Использует fflate (window.fflate или require('./lib/fflate.min.js')).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./lib/fflate.min.js'));
  else root.NovelEpub = factory(root.fflate);
})(typeof self !== 'undefined' ? self : this, function (fflate) {
  'use strict';

  function escapeXml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function escapeHtml(value) {
    return escapeXml(value);
  }

  function decodeXml(value) {
    return String(value == null ? '' : value)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        try { return String.fromCodePoint(parseInt(hex, 16)); } catch (_) { return ''; }
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        try { return String.fromCodePoint(Number(dec)); } catch (_) { return ''; }
      })
      .replace(/&amp;/g, '&');
  }

  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function splitParagraphs(text) {
    return String(text || '').replace(/\r\n?/g, '\n').split(/\n\s*\n+/).map((p) => p.trim()).filter(Boolean);
  }

  function htmlToText(html) {
    const source = String(html || '')
      .replace(/<\s*(script|style|svg)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/\s*(p|div|h[1-6]|li|blockquote|section|article|tr)\s*>/gi, '\n\n')
      .replace(/<[^>]+>/g, '');
    let decoded = source;
    try {
      if (typeof DOMParser !== 'undefined') {
        const doc = new DOMParser().parseFromString('<body><textarea id="t">' + source.replace(/<\/textarea/gi, '&lt;/textarea') + '</textarea></body>', 'text/html');
        const ta = doc.getElementById('t');
        if (ta) decoded = ta.value;
      } else {
        decoded = source
          .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
          .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
          .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
      }
    } catch (_) { decoded = source; }
    return decoded
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Собирает EPUB 3 (с NCX для старых читалок).
   * book: { title, author, sourceLang, chapters: [{ title, out, src }] }
   */
  function buildEpub(book) {
    if (!fflate || !fflate.zipSync) throw new Error('Модуль fflate не загружен.');
    const title = String(book && book.title || 'Без названия').trim() || 'Без названия';
    const author = String(book && book.author || '').trim();
    const sourceLang = String(book && book.sourceLang || 'auto');
    const chapters = (book && Array.isArray(book.chapters) ? book.chapters : []).filter((c) => c && (c.out || c.src));
    if (!chapters.length) throw new Error('В книге нет глав для экспорта.');
    const lang = 'ru';
    const bookId = 'urn:uuid:' + (book && book.id ? String(book.id).replace(/[^a-zA-Z0-9-]/g, '') : uid('novel'));

    const files = {};
    files['mimetype'] = [fflate.strToU8('application/epub+zip'), { level: 0 }];
    files['META-INF/container.xml'] = fflate.strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
    );
    files['OEBPS/style.css'] = fflate.strToU8(
      'body{font-family:Georgia,"Times New Roman",serif;line-height:1.65;margin:1.2em;color:#1d1d22;background:#f8f5ef}' +
      'h1,h2{font-family:"Segoe UI",Arial,sans-serif;line-height:1.25;margin:.4em 0 .8em}' +
      'h1{font-size:1.5em}h2{font-size:1.15em;color:#55506a}p{margin:0 0 1em;text-indent:1.2em;text-align:justify}' +
      '.orig{font-size:.82em;color:#777;text-indent:0;margin-top:-.5em;font-style:italic}' +
      '.meta{font-size:.85em;color:#777;text-indent:0}'
    );

    const manifest = [];
    const spine = [];
    const navItems = [];
    chapters.forEach((chapter, index) => {
      const num = String(index + 1).padStart(3, '0');
      const id = 'ch' + num;
      const href = 'chapter' + num + '.xhtml';
      const chTitle = String(chapter.title || ('Глава ' + (index + 1))).trim();
      const translated = splitParagraphs(chapter.out);
      const original = splitParagraphs(chapter.src);
      let body = '';
      if (translated.length) {
        body += '<h2>' + escapeHtml(chTitle) + '</h2>';
        body += translated.map((p) => '<p>' + escapeHtml(p) + '</p>').join('\n');
      } else {
        body += '<h1>' + escapeHtml(chTitle) + '</h1>';
        body += original.map((p) => '<p>' + escapeHtml(p) + '</p>').join('\n');
      }
      files['OEBPS/' + href] = fflate.strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n' +
        '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="' + lang + '" lang="' + lang + '">' +
        '<head><meta charset="utf-8"/><title>' + escapeHtml(chTitle) + '</title>' +
        '<link rel="stylesheet" type="text/css" href="style.css"/></head>' +
        '<body><section epub:type="chapter" xmlns:epub="http://www.idpf.org/2007/ops">' + body + '</section></body></html>'
      );
      manifest.push('<item id="' + id + '" href="' + href + '" media-type="application/xhtml+xml"/>');
      spine.push('<itemref idref="' + id + '"/>');
      navItems.push('<li><a href="' + href + '">' + escapeHtml(chTitle) + '</a></li>');
    });

    const bookUuid = bookId.replace('urn:uuid:', '');
    files['OEBPS/content.opf'] = fflate.strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="' + lang + '">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<dc:identifier id="bookid">' + escapeXml(bookId) + '</dc:identifier>' +
      '<dc:title>' + escapeXml(title) + '</dc:title>' +
      '<dc:creator>' + escapeXml(author || 'NovelLingo') + '</dc:creator>' +
      '<dc:language>' + lang + '</dc:language>' +
      '<dc:source>' + escapeXml(sourceLang) + '</dc:source>' +
      '<meta property="dcterms:modified">' + new Date().toISOString().replace(/\.\d+Z$/, 'Z') + '</meta>' +
      '</metadata><manifest>' +
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
      '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      '<item id="css" href="style.css" media-type="text/css"/>' +
      manifest.join('') +
      '</manifest><spine toc="ncx">' + spine.join('') + '</spine></package>'
    );
    files['OEBPS/nav.xhtml'] = fflate.strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n' +
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="' + lang + '">' +
      '<head><meta charset="utf-8"/><title>Оглавление</title></head><body>' +
      '<nav epub:type="toc" id="toc"><h1>Оглавление</h1><ol>' + navItems.join('') + '</ol></nav></body></html>'
    );
    const navPoints = chapters.map((chapter, index) => {
      const num = String(index + 1).padStart(3, '0');
      return '<navPoint id="np' + num + '" playOrder="' + (index + 1) + '"><navLabel><text>' +
        escapeXml(String(chapter.title || ('Глава ' + (index + 1)))) + '</text></navLabel>' +
        '<content src="chapter' + num + '.xhtml"/></navPoint>';
    }).join('');
    files['OEBPS/toc.ncx'] = fflate.strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">' +
      '<head><meta name="dtb:uid" content="' + escapeXml(bookId) + '"/><meta name="dtb:depth" content="1"/>' +
      '<meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>' +
      '<docTitle><text>' + escapeXml(title) + '</text></docTitle>' +
      '<navMap>' + navPoints + '</navMap></ncx>'
    );

    return fflate.zipSync(files, { level: 6 });
  }

  function parseXml(text, mime) {
    const src = String(text || '');
    if (typeof DOMParser !== 'undefined') {
      return new DOMParser().parseFromString(src, mime || 'application/xml');
    }
    const doc = {
      _src: src,
      getElementsByTagName(tag) {
        // Поддерживаем и парные <tag>...</tag>, и самозакрывающиеся <tag .../>.
        const re = new RegExp('<' + tag + '\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/' + tag + '>)', 'gi');
        const out = [];
        let m;
        while ((m = re.exec(src))) {
          const attrs = {};
          const ar = /([\w:-]+)\s*=\s*"([^"]*)"/g;
          let a;
          while ((a = ar.exec(m[1]))) attrs[a[1]] = decodeXml(a[2]);
          out.push({ getAttribute: (name) => attrs[name] || '', textContent: m[2] || '', _attrs: attrs });
        }
        return out;
      }
    };
    return doc;
  }

  /** Разбирает EPUB (ArrayBuffer или Uint8Array) в книгу NovelLingo. */
  function parseEpub(buffer, fallbackTitle) {
    if (!fflate || !fflate.unzipSync) throw new Error('Модуль fflate не загружен.');
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const entries = fflate.unzipSync(bytes);
    const decoder = new TextDecoder('utf-8');
    const textOf = (path) => entries[path] ? decoder.decode(entries[path]) : '';
    const container = textOf('META-INF/container.xml');
    let opfPath = '';
    const rootMatch = container.match(/full-path\s*=\s*"([^"]+)"/i);
    if (rootMatch) opfPath = rootMatch[1];
    if (!opfPath) {
      opfPath = Object.keys(entries).find((name) => /\.opf$/i.test(name)) || '';
    }
    if (!opfPath || !entries[opfPath]) throw new Error('В EPUB не найден файл содержимого (OPF).');
    const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    const opf = parseXml(textOf(opfPath), 'application/xml');

    const resolve = (href) => {
      const clean = decodeURIComponent(String(href || '').split('#')[0]);
      if (!clean) return '';
      if (entries[baseDir + clean]) return baseDir + clean;
      if (entries[clean]) return clean;
      // Нормализация ../ и ./
      const parts = (baseDir + clean).split('/');
      const stack = [];
      for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') stack.pop(); else stack.push(part);
      }
      return stack.join('/');
    };

    const metaTitle = opf.getElementsByTagName('dc:title')[0];
    const metaCreator = opf.getElementsByTagName('dc:creator')[0];
    const metaLang = opf.getElementsByTagName('dc:language')[0];
    const metaSource = opf.getElementsByTagName('dc:source')[0];
    const title = (decodeXml(metaTitle && metaTitle.textContent) || fallbackTitle || 'Импортированная книга').trim();
    const author = decodeXml(metaCreator && metaCreator.textContent).trim();
    const language = (decodeXml(metaLang && metaLang.textContent) || 'auto').trim();
    const declaredSource = (decodeXml(metaSource && metaSource.textContent) || '').trim();
    const normalizeSourceLang = (value) => {
      const v = String(value || '').toLowerCase();
      if (v === 'en' || v.indexOf('en-') === 0) return 'en';
      if (v === 'es' || v.indexOf('es-') === 0) return 'es';
      if (v.indexOf('zh') === 0) return 'zh-CN';
      if (v === 'ja' || v.indexOf('ja-') === 0) return 'ja';
      return '';
    };
    const sourceLang = normalizeSourceLang(declaredSource) || normalizeSourceLang(language) || 'auto';

    const manifest = new Map();
    const items = opf.getElementsByTagName('item');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (id && href) manifest.set(id, { href, mediaType: item.getAttribute('media-type') || '' });
    }
    const chapters = [];
    const refs = opf.getElementsByTagName('itemref');
    for (let i = 0; i < refs.length; i++) {
      const idref = refs[i].getAttribute('idref');
      const item = manifest.get(idref);
      if (!item) continue;
      const path = resolve(item.href);
      if (!path || !entries[path]) continue;
      if (item.mediaType && !/html|xml/i.test(item.mediaType)) continue;
      const raw = textOf(path);
      const doc = parseXml(raw, 'text/html');
      let chapterTitle = '';
      const headings = doc.getElementsByTagName('h1');
      const headings2 = doc.getElementsByTagName('h2');
      const headings3 = doc.getElementsByTagName('h3');
      const firstHeading = (headings && headings[0]) || (headings2 && headings2[0]) || (headings3 && headings3[0]);
      if (firstHeading) chapterTitle = decodeXml(String(firstHeading.textContent || '')).replace(/\s+/g, ' ').trim();
      const bodyNode = doc.getElementsByTagName('body')[0];
      let bodyHtml = raw;
      if (bodyNode) {
        const m = String(raw).match(/<body[^>]*>([\s\S]*?)<\/body>/i);
        if (m) bodyHtml = m[1];
      }
      let text = htmlToText(bodyHtml);
      if (chapterTitle && text.startsWith(chapterTitle)) {
        text = text.slice(chapterTitle.length).trim();
      }
      if (!text) continue;
      chapters.push({
        id: uid('c'),
        title: chapterTitle || ('Глава ' + (chapters.length + 1)),
        sourceLang,
        src: text,
        out: ''
      });
    }
    if (!chapters.length) throw new Error('В EPUB не найдено текстовых глав.');
    return { id: uid('b'), title, author, sourceLang, chapters };
  }

  function looksLikeHeading(line) {
    const value = String(line || '').trim();
    if (!value || value.length > 90) return false;
    if (/^(chapter|глава|part|часть|book|книга|prologue|эпилог|epilogue|volume|том)\b[\s\dIVXLC.:—-]*$/i.test(value)) return true;
    if (/^(chapter|глава|part|часть|book|книга|volume|том)\s+[\w\dIVXLC]+.*$/i.test(value) && value.length <= 70) return true;
    if (/^(пролог|эпилог|интерлюдия|пролог|интермедия|prologue|epilogue|interlude)\b/i.test(value)) return true;
    return false;
  }

  /** Разбивает TXT на книгу: по заголовкам «Chapter N» / «Глава N» или на части по ~14 000 знаков. */
  function parseTxtBook(text, fallbackTitle) {
    const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) throw new Error('Текстовый файл пуст.');
    const lines = normalized.split('\n');
    const firstNonEmpty = (lines.find((line) => line.trim()) || '').trim();
    let title = String(fallbackTitle || 'Импортированная книга').replace(/\.(txt|md)$/i, '').trim() || 'Импортированная книга';
    let startIndex = 0;
    // Первая короткая строка без знаков конца предложения считается названием книги.
    if (firstNonEmpty.length <= 100 && !looksLikeHeading(firstNonEmpty) && !/[.!?…。！？]$/.test(firstNonEmpty) && lines.length > 1) {
      title = firstNonEmpty;
      startIndex = lines.indexOf(firstNonEmpty) + 1;
    }
    const bodyByLine = lines.slice(startIndex);
    const sections = [];
    let current = null;
    for (const line of bodyByLine) {
      if (looksLikeHeading(line)) {
        if (current && current.lines.join('\n').trim()) sections.push(current);
        current = { title: line.trim(), lines: [] };
      } else {
        if (!current) current = { title: '', lines: [] };
        current.lines.push(line);
      }
    }
    if (current && current.lines.join('\n').trim()) sections.push(current);

    const chapters = [];
    if (sections.length >= 2 || (sections.length === 1 && sections[0].title)) {
      sections.forEach((section, index) => {
        const content = section.lines.join('\n').trim();
        if (!content) return;
        chapters.push({
          id: uid('c'),
          title: section.title || ('Глава ' + (index + 1)),
          sourceLang: 'auto',
          src: content,
          out: ''
        });
      });
    }
    if (!chapters.length) {
      const fullText = bodyByLine.join('\n').trim() || normalized;
      const paras = fullText.split(/\n\s*\n+/).map((p) => p.trim()).filter(Boolean);
      const chunkSize = 14000;
      let buf = [];
      let size = 0;
      let part = 1;
      const flush = () => {
        if (!buf.length) return;
        chapters.push({ id: uid('c'), title: 'Часть ' + part, sourceLang: 'auto', src: buf.join('\n\n'), out: '' });
        part += 1; buf = []; size = 0;
      };
      for (const para of paras) {
        if (size + para.length > chunkSize && buf.length) flush();
        buf.push(para); size += para.length + 2;
      }
      flush();
    }
    return { id: uid('b'), title, author: '', sourceLang: 'auto', chapters };
  }

  /** Текст книги для сохранения в TXT. */
  function bookToTxt(book, options) {
    const opts = options || {};
    const parts = [];
    const title = String(book && book.title || 'Без названия').trim();
    const author = String(book && book.author || '').trim();
    parts.push(title);
    if (author) parts.push(author);
    parts.push('');
    (book && book.chapters || []).forEach((chapter, index) => {
      parts.push('=== ' + String(chapter.title || ('Глава ' + (index + 1))) + ' ===');
      parts.push('');
      const translated = splitParagraphs(chapter.out);
      const original = splitParagraphs(chapter.src);
      if (opts.bilingual && translated.length && original.length) {
        const n = Math.max(translated.length, original.length);
        for (let i = 0; i < n; i++) {
          if (translated[i]) parts.push(translated[i]);
          if (original[i]) parts.push('[' + original[i] + ']');
          parts.push('');
        }
      } else if (translated.length) {
        parts.push(translated.join('\n\n'));
      } else {
        parts.push(original.join('\n\n'));
      }
      parts.push('');
    });
    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  return {
    buildEpub, parseEpub, parseTxtBook, bookToTxt, splitParagraphs, htmlToText,
    looksLikeHeading, escapeXml, escapeHtml, uid
  };
});
