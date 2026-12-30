/*
 * NovelLingo — чтение манги/манхвы: CBZ/ZIP и папки с картинками,
 * OCR (Tesseract + PaddleOCR CJK/Korean), перевод по пузырям.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TAURI = window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null;
  const IS_TAURI = Boolean(TAURI);
  const PADDLE = window.PaddleOCRKit || null;
  const TESS = window.Tesseract || null;
  const ff = window.fflate || null;
  const Glossary = window.NovelGlossary || null;
  const TESS_BASE = new URL('tesseract/', window.location.href).href;
  const PADDLE_BASE = new URL('paddle/', window.location.href).href;
  const LANG_KEY = 'novelingo.comicLang';
  const AUTO_KEY = 'novelingo.comicAuto';
  const IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
  const ALLOWED_LANGS = ['auto', 'ko', 'ja', 'zh-CN', 'en', 'es'];
  const MAX_OCR_SIDE = 2200;
  const TARGET_LANG = 'ru';

  const els = {
    pane: $('paneComic'),
    empty: $('comicEmpty'),
    reader: $('comicReader'),
    openCbzBtn: $('comicOpenCbzBtn'),
    openFolderBtn: $('comicOpenFolderBtn'),
    emptyCbzBtn: $('comicEmptyCbzBtn'),
    emptyFolderBtn: $('comicEmptyFolderBtn'),
    cbrInput: $('comicCbzInput'),
    folderInput: $('comicFolderInput'),
    prevBtn: $('comicPrevBtn'),
    nextBtn: $('comicNextBtn'),
    pageLabel: $('comicPageLabel'),
    langSelect: $('comicLang'),
    autoChk: $('comicAutoChk'),
    translateBtn: $('comicTranslateBtn'),
    translateLabel: $('comicTranslateLabel'),
    originalBtn: $('comicOriginalBtn'),
    zoomOutBtn: $('comicZoomOutBtn'),
    zoomInBtn: $('comicZoomInBtn'),
    zoomLabel: $('comicZoomLabel'),
    status: $('comicStatus'),
    viewport: $('comicViewport'),
    stageWrap: $('comicStageWrap'),
    stage: $('comicStage'),
    img: $('comicPageImg'),
    cards: $('comicCards')
  };

  if (!els.pane) return;

  const state = {
    pages: [],
    index: 0,
    token: 0,
    translating: false,
    translatedOnce: false,
    lang: 'auto',
    auto: true,
    zoom: 1,
    fitScale: 1,
    naturalW: 0,
    naturalH: 0,
    blocks: [],
    translations: [],
    failed: new Set(),
    originalShown: false,
    cache: new Map(),
    ocrCache: new Map(),
    error: null,
    resizeTimer: null
  };

  const ocr = {
    tessWorker: null,
    tessLang: '',
    paddle: {
      cjk: { service: null, promise: null },
      ko: { service: null, promise: null }
    }
  };

  function toast(message, type) {
    window.dispatchEvent(new CustomEvent('novelingo:toast', { detail: { message, type: type || 'info' } }));
  }

  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  function normalizeLang(value) { return ALLOWED_LANGS.indexOf(value) !== -1 ? value : 'auto'; }
  function countLetters(text) { const m = String(text || '').match(/\p{L}/gu); return m ? m.length : 0; }
  function countMeaningful(text) { const m = String(text || '').match(/[\p{L}\p{N}]/gu); return m ? m.length : 0; }
  function countHangul(text) { const m = String(text || '').match(/[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/g); return m ? m.length : 0; }
  function cleanCjkText(text) {
    return String(text || '')
      .replace(/([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])[ \t\u3000]+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g, '$1')
      .replace(/[ \t\u3000]+(?=[、。，．！？：；「」『』（）〔〕【】《》])/g, '')
      .replace(/([、。，．！？：；「」『』（）〔〕【】《》])[ \t\u3000]+/g, '$1')
      .replace(/\s+([、。，．！？：；])/g, '$1')
      .trim();
  }
  function scriptStats(text) {
    const value = String(text || '');
    const latin = (value.match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
    const cjk = (value.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
    const hangul = countHangul(value);
    return { latin, cjk, hangul, total: latin + cjk + hangul };
  }
  function isCancelled(error) { return Boolean(error && error.cancelled === true); }
  function ensureToken(token) {
    if (token !== state.token) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
  }
  function friendlyError(error) {
    if (isCancelled(error)) return '';
    const code = error && error.code;
    if (code === 'rate_limit') return 'Сервис перевода временно ограничил частоту запросов. Подождите пару секунд и нажмите «Повторить».';
    if (code === 'network') return 'Не удалось связаться с сервисом перевода. Проверьте интернет.';
    if (code === 'timeout') return 'Сервис перевода не ответил вовремя. Попробуйте ещё раз.';
    if (code === 'server') return 'Сервис перевода временно недоступен. Попробуйте позже.';
    if (code === 'parse') return 'Сервис перевода вернул неожиданный ответ. Попробуйте ещё раз.';
    return (error && error.message) ? String(error.message) : 'Не удалось перевести страницу.';
  }
  function normalizeError(raw) {
    if (raw && typeof raw === 'object' && typeof raw.code === 'string') return raw;
    const text = String(raw == null ? '' : raw);
    if (text.trim().charAt(0) === '{') {
      try { const p = JSON.parse(text); if (p && typeof p.code === 'string') return p; } catch (_) { /* ignore */ }
    }
    if (/429|rate limit|too many/i.test(text)) return { code: 'rate_limit', message: text };
    if (/network|fetch|failed|соединен|сети/i.test(text)) return { code: 'network', message: text };
    return { code: 'unknown', message: text };
  }

  function setStatus(text, kind, title) {
    els.status.textContent = text || '';
    els.status.dataset.kind = kind || '';
    els.status.title = title || text || '';
  }

  function clearCards() {
    els.cards.innerHTML = '';
  }

  function loadPrefs() {
    try {
      state.lang = normalizeLang(localStorage.getItem(LANG_KEY) || 'auto');
      state.auto = localStorage.getItem(AUTO_KEY) !== '0';
    } catch (_) { /* ignore */ }
    els.langSelect.value = state.lang;
    els.autoChk.checked = state.auto;
  }

  function savePrefs() {
    try {
      localStorage.setItem(LANG_KEY, state.lang);
      localStorage.setItem(AUTO_KEY, state.auto ? '1' : '0');
    } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // OCR: Tesseract
  // ---------------------------------------------------------------------------

  async function ensureTessWorker(lang) {
    if (!TESS) throw new Error('Модуль Tesseract не загружен.');
    if (!ocr.tessWorker) {
      ocr.tessWorker = await TESS.createWorker(lang, 1, {
        workerPath: TESS_BASE + 'worker.min.js',
        corePath: TESS_BASE + 'core/tesseract-core-simd-lstm.wasm.js',
        langPath: TESS_BASE + 'lang',
        gzip: true,
        cacheMethod: 'none',
        workerBlobURL: true,
        logger: () => {},
        errorHandler: (error) => console.warn('Tesseract:', error)
      });
      ocr.tessLang = lang;
    } else if (ocr.tessLang !== lang) {
      await ocr.tessWorker.reinitialize(lang, 1);
      ocr.tessLang = lang;
    }
    return ocr.tessWorker;
  }

  function parseTsvLines(tsv, pass, scale) {
    const rows = String(tsv || '').split(/\r?\n/);
    const lineMap = new Map();
    const words = [];
    for (const row of rows) {
      const cols = row.split('\t');
      if (cols.length < 12) continue;
      if (cols[0] === '4') {
        const key = cols[2] + '/' + cols[3] + '/' + cols[4];
        if (!lineMap.has(key)) lineMap.set(key, { words: [] });
      } else if (cols[0] === '5') {
        const text = cols[11].replace(/\s+/g, ' ').trim();
        if (!text) continue;
        words.push({
          key: cols[2] + '/' + cols[3] + '/' + cols[4],
          x: +cols[6], y: +cols[7], w: +cols[8], h: +cols[9],
          conf: +cols[10], text
        });
      }
    }
    for (const word of words) {
      const line = lineMap.get(word.key);
      if (line) line.words.push(word);
    }
    const isCjk = pass !== 'eng+spa' && pass !== 'kor';
    const lines = [];
    const pushCluster = (cluster) => {
      if (!cluster.length) return;
      const heights = cluster.map((w) => w.h).sort((a, b) => a - b);
      const medianHeight = heights[Math.floor(heights.length / 2)] || 0;
      const geom = cluster.map((word) => {
        let wy = word.y, wh = word.h;
        if (medianHeight > 0 && wh > medianHeight * 1.45) { wh = medianHeight; wy = word.y + word.h - wh; }
        return { x: word.x, y: wy, w: word.w, h: wh };
      });
      let text = cluster.map((w) => w.text).join(' ');
      const conf = cluster.reduce((sum, w) => sum + w.conf, 0) / cluster.length;
      text = isCjk ? cleanCjkText(text) : text.replace(/\s+/g, ' ').trim();
      if (!text || conf < 20) return;
      const wx = Math.min.apply(null, geom.map((g) => g.x));
      const wy = Math.min.apply(null, geom.map((g) => g.y));
      const wr = Math.max.apply(null, geom.map((g) => g.x + g.w));
      const wb = Math.max.apply(null, geom.map((g) => g.y + g.h));
      const x = wx / scale, y = wy / scale, w = (wr - wx) / scale, h = (wb - wy) / scale;
      if (h < 4 || w < 4 || countMeaningful(text) === 0) return;
      lines.push({ x, y, w, h, text, conf });
    };
    for (const line of lineMap.values()) {
      if (!line.words.length) continue;
      line.words.sort((a, b) => a.x - b.x);
      let cluster = [];
      for (const word of line.words) {
        if (cluster.length) {
          const prev = cluster[cluster.length - 1];
          const gap = word.x - (prev.x + prev.w);
          if (gap > Math.max(prev.h, word.h, 1) * 2.8) { pushCluster(cluster); cluster = []; }
        }
        cluster.push(word);
      }
      pushCluster(cluster);
    }
    return lines;
  }

  async function runTess(pageCanvas, pass, scale, token) {
    const worker = await ensureTessWorker(pass);
    ensureToken(token);
    await worker.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' });
    const response = await worker.recognize(pageCanvas, {}, { text: true, tsv: true, blocks: false, hocr: false });
    ensureToken(token);
    return parseTsvLines(response && response.data ? response.data.tsv || '' : '', pass, scale);
  }

  // ---------------------------------------------------------------------------
  // OCR: PaddleOCR (китайский/японский и корейский)
  // ---------------------------------------------------------------------------

  async function ensurePaddleService(kind) {
    if (!PADDLE) throw new Error('Модуль PaddleOCR не загружен.');
    const slot = ocr.paddle[kind];
    if (slot.service) return slot.service;
    if (!slot.promise) {
      slot.promise = (async () => {
        const kit = PADDLE;
        kit.ort.env.wasm.wasmPaths = PADDLE_BASE;
        kit.ort.env.wasm.numThreads = 1;
        kit.ort.env.wasm.proxy = false;
        const getBuffer = async (name) => {
          const r = await fetch(PADDLE_BASE + name);
          if (!r.ok) throw new Error('Не удалось загрузить ' + name + ' (' + r.status + ')');
          return r.arrayBuffer();
        };
        const cfg = kind === 'ko'
          ? { rec: 'models/rec_ko.onnx', dict: 'models/ppocrv5_ko_dict.txt' }
          : { rec: 'models/rec_ch.onnx', dict: 'models/ppocrv5_ch_dict.txt' };
        const [det, rec, dictRes] = await Promise.all([
          getBuffer('models/det.onnx'), getBuffer(cfg.rec), fetch(PADDLE_BASE + cfg.dict)
        ]);
        if (!dictRes.ok) throw new Error('Не удалось загрузить словарь PaddleOCR.');
        const dictText = await dictRes.text();
        return kit.PaddleOcrService.createInstance({
          ort: kit.ort,
          modelPreset: 'PP-OCRv5_mobile',
          detection: { modelBuffer: det },
          recognition: { modelBuffer: rec, charactersDictionary: kit.parseRecognitionDictionary(dictText) }
        });
      })();
    }
    try {
      slot.service = await slot.promise;
      return slot.service;
    } catch (error) {
      slot.promise = null;
      throw error;
    }
  }

  function rotateCanvasCCW(source) {
    const canvas = document.createElement('canvas');
    canvas.width = source.height;
    canvas.height = source.width;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(0, source.width);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(source, 0, 0);
    return canvas;
  }

  async function runPaddle(service, canvas, token) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let result;
    try {
      result = await service.recognize({
        width: canvas.width, height: canvas.height, data: new Uint8Array(image.data.buffer)
      });
    } catch (error) {
      throw new Error('PaddleOCR: ' + (error && error.message ? error.message : String(error)));
    }
    ensureToken(token);
    return result;
  }

  function buildPaddleLines(results, ocrW, ocrH, scale, rotated) {
    const lines = [];
    for (const item of results || []) {
      const box = item && item.box;
      if (!box) continue;
      const text = cleanCjkText(String(item.text || '').replace(/\s+/g, ' ').trim());
      if (!text) continue;
      const conf = clamp(Number(item.confidence) || 0, 0, 1) * 100;
      if (conf < 24) continue;
      const bx = Number(box.x) || 0;
      const by = Number(box.y) || 0;
      const bw = Number(box.width != null ? box.width : box.w) || 0;
      const bh = Number(box.height != null ? box.height : box.h) || 0;
      let cx, cy, cw, ch;
      if (rotated) {
        cx = ocrW - (by + bh);
        cy = bx;
        cw = bh;
        ch = bw;
      } else {
        cx = bx; cy = by; cw = bw; ch = bh;
      }
      const x = cx / scale, y = cy / scale, w = cw / scale, h = ch / scale;
      if (w < 4 || h < 4 || countMeaningful(text) === 0) continue;
      lines.push({ x, y, w, h, text, conf });
    }
    return lines;
  }

  function evalCjkPaddle(lines, setting, rotated) {
    const text = lines.map((l) => l.text).join(' ');
    const stats = scriptStats(text);
    const weight = lines.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
    const confidence = weight ? lines.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight : 0;
    const purity = stats.total > 0 ? stats.cjk / stats.total : 0;
    const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
    const japanese = setting === 'ja' || (setting === 'auto' && kana >= 2 && kana >= stats.cjk * 0.035);
    const kind = setting === 'ja' || setting === 'zh-CN' ? setting : (japanese ? 'ja' : 'zh-CN');
    const coverage = Math.min(1, stats.cjk / 80);
    const score = confidence * (0.3 + 0.7 * purity) * (0.45 + 0.55 * coverage) * (rotated ? 0.97 : 1);
    return {
      pass: rotated ? 'paddle-vertical' : 'paddle',
      kind, lines, stats, purity, confidence, score,
      translateSource: setting === 'auto' ? kind : setting,
      vertical: Boolean(rotated), bubbleMode: false, blocks: []
    };
  }

  function isCjkUsable(ev) {
    return Boolean(ev) && ev.lines.length > 0 && ev.blocks.length > 0
      && ev.stats.cjk >= 2 && ev.purity >= 0.34 && ev.confidence >= 38;
  }

  function evalKoPaddle(lines) {
    const text = lines.map((l) => l.text).join(' ');
    const stats = scriptStats(text);
    const weight = lines.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
    const confidence = weight ? lines.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight : 0;
    const purity = stats.total > 0 ? (stats.hangul + stats.latin * 0.25) / stats.total : 0;
    const coverage = Math.min(1, stats.hangul / 70);
    const score = confidence * (0.3 + 0.7 * purity) * (0.45 + 0.55 * coverage);
    return {
      pass: 'paddle-ko', kind: 'ko', lines, stats, purity, confidence, score,
      translateSource: 'ko', vertical: false, bubbleMode: false, blocks: []
    };
  }

  function isKoUsable(ev) {
    return Boolean(ev) && ev.lines.length > 0 && ev.blocks.length > 0
      && ev.stats.hangul >= 2 && ev.purity >= 0.28 && ev.confidence >= 38;
  }

  async function tryPaddleCjk(pageCanvas, ocrW, ocrH, scale, setting, token) {
    if (!PADDLE) return null;
    try {
      const service = await ensurePaddleService('cjk');
      ensureToken(token);
      const rawH = await runPaddle(service, pageCanvas, token);
      const horizontal = evalCjkPaddle(buildPaddleLines(rawH, ocrW, ocrH, scale, false), setting, false);
      horizontal.blocks = buildBlocks(horizontal.lines, 'cjk');
      ensureToken(token);

      const rotatedCanvas = rotateCanvasCCW(pageCanvas);
      const rawV = await runPaddle(service, rotatedCanvas, token);
      const vertical = evalCjkPaddle(buildPaddleLines(rawV, ocrW, ocrH, scale, true), setting, true);
      vertical.blocks = buildBlocks(vertical.lines, 'cjk');
      ensureToken(token);

      let best = horizontal;
      if (vertical.lines.length) {
        const horizontalTall = horizontal.lines.length > 0
          && median(horizontal.lines.map((line) => line.h / Math.max(1, line.w))) >= 1.25;
        const horizontalWeak = horizontalTall || horizontal.stats.cjk < 4 || horizontal.confidence < 55 || horizontal.purity < 0.5;
        const verticalRicher = vertical.stats.cjk >= horizontal.stats.cjk * 1.08
          && vertical.stats.cjk >= 8
          && vertical.confidence >= Math.max(52, horizontal.confidence * 0.84)
          && vertical.purity >= 0.55;
        if (horizontalWeak ? vertical.score > horizontal.score * 0.74 : (vertical.score > horizontal.score * 1.04 || verticalRicher)) {
          best = vertical;
        }
      }
      if (!isCjkUsable(best)) return null;
      if (best === vertical) {
        const grouping = buildVerticalBubbleBlocks(best.lines);
        if (grouping.bubble && grouping.blocks.length) {
          best.blocks = grouping.blocks;
          best.vertical = false;
          best.bubbleMode = true;
        }
      }
      return best;
    } catch (error) {
      if (isCancelled(error)) throw error;
      console.warn('PaddleOCR CJK:', error);
      return null;
    }
  }

  async function tryPaddleKo(pageCanvas, ocrW, ocrH, scale, token) {
    if (!PADDLE) return null;
    try {
      const service = await ensurePaddleService('ko');
      ensureToken(token);
      const raw = await runPaddle(service, pageCanvas, token);
      const ev = evalKoPaddle(buildPaddleLines(raw, ocrW, ocrH, scale, false));
      ev.blocks = buildBlocks(ev.lines, 'latin');
      return isKoUsable(ev) ? ev : null;
    } catch (error) {
      if (isCancelled(error)) throw error;
      console.warn('PaddleOCR Korean:', error);
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Сборка строк в абзацы/блоки
  // ---------------------------------------------------------------------------

  function canMergeLines(prev, next) {
    const gap = next.y - (prev.y + prev.h);
    const maxH = Math.max(prev.h, next.h);
    const minH = Math.min(prev.h, next.h);
    if (!maxH || !minH) return false;
    if (gap < -maxH * 0.3 || gap > maxH * 0.98 + 1.5) return false;
    if (minH / maxH < 0.72) return false;
    const maxW = Math.max(prev.w, next.w);
    const minW = Math.max(1, Math.min(prev.w, next.w));
    const overlap = Math.min(prev.x + prev.w, next.x + next.w) - Math.max(prev.x, next.x);
    const leftDiff = Math.abs(prev.x - next.x);
    const centerDiff = Math.abs((prev.x + prev.w / 2) - (next.x + next.w / 2));
    const rightDiff = Math.abs((prev.x + prev.w) - (next.x + next.w));
    const alignedLeft = leftDiff <= maxW * 0.105 + 1.5;
    const alignedCenter = centerDiff <= maxW * 0.085 + 1.5;
    const alignedRight = rightDiff <= maxW * 0.105 + 1.5;
    if (overlap < minW * 0.3 && !alignedCenter) return false;
    return alignedLeft || alignedCenter || alignedRight || overlap >= minW * 0.6;
  }

  function joinBlockText(lines, isCjk) {
    let text = '';
    for (const line of lines) {
      const part = line.text.trim();
      if (!part) continue;
      if (!text) { text = part; continue; }
      if (!isCjk) {
        if (/[A-Za-z\u00C0-\u024F]-$/.test(text) && /^[a-z\u00DF-\u00FF]/.test(part)) text = text.slice(0, -1) + part;
        else text += ' ' + part;
      } else {
        const prevChar = text.charAt(text.length - 1);
        const nextChar = part.charAt(0);
        if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)) text += ' ';
        text += part;
      }
    }
    return isCjk ? cleanCjkText(text) : text.replace(/\s+/g, ' ').trim();
  }

  function buildBlocks(lines, script) {
    if (!lines.length) return [];
    const isCjk = script === 'cjk';
    const sorted = lines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const groups = [];
    let current = null;
    for (const line of sorted) {
      if (current && canMergeLines(current.lines[current.lines.length - 1], line)) current.lines.push(line);
      else { current = { lines: [line] }; groups.push(current); }
    }
    const blocks = [];
    for (const group of groups) {
      const ordered = group.lines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
      const text = joinBlockText(ordered, isCjk);
      if (countLetters(text) < 2) continue;
      const x = Math.min.apply(null, ordered.map((l) => l.x));
      const y = Math.min.apply(null, ordered.map((l) => l.y));
      const right = Math.max.apply(null, ordered.map((l) => l.x + l.w));
      const bottom = Math.max.apply(null, ordered.map((l) => l.y + l.h));
      const weight = ordered.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
      const conf = ordered.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight;
      blocks.push({
        x, y, w: right - x, h: bottom - y, lines: ordered, text, conf,
        lineHeight: median(ordered.map((l) => l.h)),
        bubble: false
      });
    }
    blocks.sort((a, b) => (a.y - b.y) || (a.x - b.x));
    blocks.forEach((block, index) => { block.index = index; });
    return blocks;
  }

  function buildVerticalBubbleBlocks(lines) {
    if (!lines || !lines.length) return { blocks: [], bubble: false };
    const cols = lines.slice().sort((a, b) => (b.x - a.x) || (a.y - b.y));
    const medW = median(cols.map((l) => l.w)) || 20;
    const gapMax = medW * 1.55;
    const parent = cols.map((_, i) => i);
    const find = (i) => {
      let n = i;
      while (parent[n] !== n) { parent[n] = parent[parent[n]]; n = parent[n]; }
      return n;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    for (let i = 0; i < cols.length; i++) {
      for (let j = i + 1; j < cols.length; j++) {
        let right = cols[i], left = cols[j];
        if (left.x > right.x) { const tmp = left; left = right; right = tmp; }
        const gap = right.x - (left.x + left.w);
        if (gap < -medW * 1.05 || gap > gapMax) continue;
        const overlapY = Math.min(right.y + right.h, left.y + left.h) - Math.max(right.y, left.y);
        const minH = Math.min(right.h, left.h);
        if (overlapY < minH * 0.3) continue;
        const topDiff = Math.abs(right.y - left.y);
        if (topDiff <= Math.max(medW * 2.4, minH * 0.4) || overlapY >= minH * 0.6) union(i, j);
      }
    }
    const groupMap = new Map();
    cols.forEach((col, i) => {
      const root = find(i);
      if (!groupMap.has(root)) {
        groupMap.set(root, { lines: [], x: col.x, y: col.y, right: col.x + col.w, bottom: col.y + col.h });
      }
      const cluster = groupMap.get(root);
      cluster.lines.push(col);
      cluster.x = Math.min(cluster.x, col.x);
      cluster.y = Math.min(cluster.y, col.y);
      cluster.right = Math.max(cluster.right, col.x + col.w);
      cluster.bottom = Math.max(cluster.bottom, col.y + col.h);
    });
    const clusters = Array.from(groupMap.values());
    const rowBand = Math.max(medW * 2.2, 32);
    clusters.sort((a, b) => (Math.round(a.y / rowBand) - Math.round(b.y / rowBand)) || (b.right - a.right));
    const blocks = [];
    for (const cluster of clusters) {
      const ordered = cluster.lines.slice().sort((a, b) => (b.x - a.x) || (a.y - b.y));
      const text = cleanCjkText(ordered.map((l) => l.text).join(''));
      if (countLetters(text) < 2) continue;
      const weight = ordered.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
      const conf = ordered.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight;
      const colW = median(ordered.map((l) => l.w)) || 22;
      blocks.push({
        x: cluster.x, y: cluster.y, w: cluster.right - cluster.x, h: cluster.bottom - cluster.y,
        lines: ordered, text, conf, lineHeight: clamp(colW * 0.78, 11, 28),
        bubble: true, fontPx: clamp(colW * 0.78, 11, 28), columnCount: ordered.length
      });
    }
    if (!blocks.length) return { blocks: [], bubble: false };
    const single = blocks.every((b) => b.columnCount === 1);
    const medianRatio = median(blocks.map((b) => b.h / Math.max(1, b.w)));
    const pageColumns = single && blocks.length >= 3 && medianRatio >= 5.5;
    blocks.forEach((b, i) => { b.index = i; });
    return { blocks, bubble: !pageColumns };
  }

  function evalTess(lines, pass) {
    const text = lines.map((l) => l.text).join(' ');
    const stats = scriptStats(text);
    const weight = lines.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
    const confidence = weight ? lines.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight : 0;
    const purity = stats.total > 0
      ? (pass === 'kor' ? stats.hangul / stats.total : (pass === 'eng+spa' ? stats.latin / stats.total : stats.cjk / stats.total))
      : 0;
    const kind = pass === 'eng+spa' ? 'latin' : pass === 'kor' ? 'ko' : pass === 'jpn' ? 'ja' : 'zh-CN';
    return {
      pass, kind, lines, stats, purity, confidence,
      score: confidence * (0.35 + 0.65 * purity),
      translateSource: pass === 'eng+spa' ? 'auto' : (pass === 'kor' ? 'ko' : kind),
      vertical: false, bubbleMode: false, blocks: []
    };
  }

  function isLatinStrong(ev) {
    return ev.lines.length > 0 && ev.confidence >= 76 && ev.purity >= 0.72 && ev.stats.latin >= 8;
  }
  function isJapaneseStrong(ev) {
    if (!ev.lines.length || ev.confidence < 80 || ev.purity < 0.78) return false;
    const text = ev.lines.map((l) => l.text).join('');
    const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
    return ev.stats.cjk > 0 && kana >= Math.max(2, ev.stats.cjk * 0.12);
  }

  function prepCanvas(img) {
    const naturalW = img.naturalWidth, naturalH = img.naturalHeight;
    let scale = clamp(1400 / Math.max(1, naturalW), 1, 2);
    if (Math.max(naturalW, naturalH) * scale > MAX_OCR_SIDE) scale = MAX_OCR_SIDE / Math.max(naturalW, naturalH);
    scale = Math.max(0.35, scale);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(naturalW * scale));
    canvas.height = Math.max(1, Math.round(naturalH * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { canvas, scale, ocrW: canvas.width, ocrH: canvas.height, naturalW, naturalH };
  }

  async function recognizePage(img, setting, token, progress) {
    const prep = prepCanvas(img);
    const { canvas, scale, ocrW, ocrH } = prep;
    progress('Распознаю текст…');

    if (setting === 'auto') {
      let lines = await runTess(canvas, 'eng+spa', scale, token);
      let latin = evalTess(lines, 'eng+spa');
      latin.blocks = buildBlocks(lines, 'latin');
      if (isLatinStrong(latin) && latin.blocks.length) return latin;

      progress('Распознаю корейский текст…');
      let ko = await tryPaddleKo(canvas, ocrW, ocrH, scale, token);
      if (ko && ko.confidence >= 78 && ko.stats.hangul >= 8 && ko.purity >= 0.68) return ko;

      progress('Распознаю иероглифы…');
      let cjk = await tryPaddleCjk(canvas, ocrW, ocrH, scale, 'auto', token);
      if (cjk && cjk.confidence >= 84 && cjk.stats.cjk >= 10 && cjk.purity >= 0.82) return cjk;

      const paddleCandidates = [ko, cjk].filter(Boolean);
      if (paddleCandidates.length) {
        paddleCandidates.sort((a, b) => (b.score - a.score) || (b.confidence - a.confidence));
        return paddleCandidates[0];
      }

      progress('Распознаю текст (резервный движок)…');
      const ja = evalTess(await runTess(canvas, 'jpn', scale, token), 'jpn');
      ja.blocks = buildBlocks(ja.lines, 'cjk');
      if (isJapaneseStrong(ja) && ja.blocks.length) return ja;
      const zh = evalTess(await runTess(canvas, 'chi_sim', scale, token), 'chi_sim');
      zh.blocks = buildBlocks(zh.lines, 'cjk');
      const kor = evalTess(await runTess(canvas, 'kor', scale, token), 'kor');
      kor.blocks = buildBlocks(kor.lines, 'latin');
      const candidates = [latin, zh, ja, kor].filter((c) => c.blocks.length > 0);
      if (!candidates.length) return latin;
      candidates.sort((a, b) => (b.score - a.score) || (b.confidence - a.confidence));
      return candidates[0];
    }

    if (setting === 'ko') {
      progress('Распознаю корейский текст…');
      const ko = await tryPaddleKo(canvas, ocrW, ocrH, scale, token);
      if (ko) return ko;
      const fallback = evalTess(await runTess(canvas, 'kor', scale, token), 'kor');
      fallback.kind = 'ko';
      fallback.translateSource = 'ko';
      fallback.blocks = buildBlocks(fallback.lines, 'latin');
      return fallback;
    }

    if (setting === 'zh-CN' || setting === 'ja') {
      progress(setting === 'ja' ? 'Распознаю японский текст…' : 'Распознаю китайский текст…');
      const cjk = await tryPaddleCjk(canvas, ocrW, ocrH, scale, setting, token);
      if (cjk) { cjk.kind = setting; cjk.translateSource = setting; return cjk; }
      const pass = setting === 'ja' ? 'jpn' : 'chi_sim';
      const fallback = evalTess(await runTess(canvas, pass, scale, token), pass);
      fallback.kind = setting;
      fallback.translateSource = setting;
      fallback.blocks = buildBlocks(fallback.lines, 'cjk');
      return fallback;
    }

    // en / es
    progress('Распознаю текст…');
    const lines = await runTess(canvas, 'eng+spa', scale, token);
    const ev = evalTess(lines, 'eng+spa');
    ev.kind = setting;
    ev.translateSource = setting;
    ev.blocks = buildBlocks(lines, 'latin');
    return ev;
  }

  // ---------------------------------------------------------------------------
  // Перевод и карточки
  // ---------------------------------------------------------------------------

  async function invokeTranslate(text, source) {
    if (IS_TAURI) return TAURI.core.invoke('translate_chunk', { text, source, target: TARGET_LANG });
    // Браузерный предпросмотр: напрямую публичный endpoint Google.
    const response = await fetch('https://clients5.google.com/translate_a/t?client=dict-chrome-ex', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ q: text, sl: source, tl: TARGET_LANG }).toString()
    });
    if (!response.ok) throw { code: response.status === 429 ? 'rate_limit' : 'network', message: 'HTTP ' + response.status };
    const data = await response.json();
    let out = '', detected = '';
    if (typeof data === 'string') out = data;
    else if (Array.isArray(data) && typeof data[0] === 'string') out = data.filter((x) => typeof x === 'string').join('');
    else if (Array.isArray(data) && Array.isArray(data[0])) {
      for (const seg of data[0]) {
        if (Array.isArray(seg)) { if (typeof seg[0] === 'string') out += seg[0]; if (!detected && typeof seg[1] === 'string') detected = seg[1]; }
        else if (typeof seg === 'string') out += seg;
      }
    }
    if (!out) throw { code: 'parse', message: 'Пустой ответ сервиса перевода.' };
    return { text: out, detected };
  }

  function guessLatinSource(text) {
    const value = String(text || '');
    if (/[ñÑ¿¡]/.test(value) || /(?:^|\s)(?:el|la|los|las|del|que|una|por|para|con|como|pero|más|está|eran|fue|solo|cuando|donde|entre|desde|hasta)(?=\s|$)/i.test(value)) return 'es';
    return 'en';
  }

  function renderComicCards() {
    clearCards();
    if (!state.blocks.length) return;
    for (let i = 0; i < state.blocks.length; i++) {
      const tr = state.translations[i];
      if (typeof tr === 'string' && tr) addComicCard(state.blocks[i], tr);
    }
  }

  function addComicCard(block, translation) {
    const text = String(translation || '').trim();
    if (!text) return;
    let serif = false;
    try { serif = (localStorage.getItem('novelingo.cardFont') || 'sans') === 'serif'; } catch (_) { /* ignore */ }
    const card = document.createElement('div');
    card.className = 'comic-card';
    card.style.fontFamily = serif ? 'Georgia, "Times New Roman", serif' : '"Segoe UI Variable Text", "Segoe UI", Arial, sans-serif';
    card.textContent = text;
    card.style.visibility = 'hidden';
    els.cards.appendChild(card);

    const startFont = clamp(block.bubble ? (block.fontPx || 16) : (block.lineHeight || block.h * 0.8) * 0.86, 12, 30);
    const maxW = Math.min(Math.max(120, state.naturalW - 12), Math.max(block.bubble ? block.w + 84 : block.w * 1.2 + 36, 156), block.bubble ? 360 : 500);
    card.style.width = maxW + 'px';
    const maxH = Math.min(Math.max(100, state.naturalH - 12), Math.max(block.bubble ? block.h * 1.45 + 90 : block.h * 1.45 + 60, 110), 440);
    if (block.bubble) card.style.minHeight = Math.min(maxH, Math.max(46, Math.round(block.h * 0.8))) + 'px';
    let chosen = 11;
    for (let font = startFont; font >= 10; font *= 0.93) {
      card.style.fontSize = font.toFixed(2) + 'px';
      if (card.offsetHeight <= maxH || font * 0.93 < 10) { chosen = Math.max(10, font); break; }
    }
    card.style.fontSize = chosen.toFixed(2) + 'px';
    const height = card.offsetHeight || 32;
    const cx = block.x + block.w / 2;
    const cy = block.y + block.h / 2;
    const left = clamp(cx - maxW / 2, 6, Math.max(6, state.naturalW - maxW - 6));
    const top = clamp(cy - height / 2, 6, Math.max(6, state.naturalH - height - 6));
    card.style.left = left.toFixed(2) + 'px';
    card.style.top = top.toFixed(2) + 'px';
    card.style.visibility = 'visible';
  }

  function updateToolbar() {
    const hasPages = state.pages.length > 0;
    els.pageLabel.textContent = hasPages ? (state.index + 1) + ' / ' + state.pages.length : '0 / 0';
    els.prevBtn.disabled = !hasPages || state.index <= 0;
    els.nextBtn.disabled = !hasPages || state.index >= state.pages.length - 1;
    els.translateBtn.disabled = !hasPages || state.translating;
    const hasAny = state.translations.some((t) => typeof t === 'string' && t);
    els.translateLabel.textContent = state.translating ? 'Перевожу…' : (hasAny ? 'Обновить перевод' : 'Перевести страницу');
    els.originalBtn.classList.toggle('is-active', state.originalShown);
    els.originalBtn.textContent = state.originalShown ? 'Показать перевод' : 'Оригинал';
    els.zoomLabel.textContent = Math.round(state.fitScale * state.zoom * 100) + '%';
  }

  function layoutStage() {
    if (!state.naturalW || !state.naturalH) return;
    const available = Math.max(200, els.viewport.clientWidth - 32);
    state.fitScale = clamp(available / state.naturalW, 0.1, 1.35);
    const scale = state.fitScale * state.zoom;
    els.stage.style.width = state.naturalW + 'px';
    els.stage.style.height = state.naturalH + 'px';
    els.stage.style.transform = 'scale(' + scale.toFixed(4) + ')';
    els.stageWrap.style.width = Math.round(state.naturalW * scale) + 'px';
    els.stageWrap.style.height = Math.round(state.naturalH * scale) + 'px';
    updateToolbar();
  }

  function resetForNewComic() {
    state.token += 1;
    state.translating = false;
    state.translatedOnce = false;
    state.index = 0;
    state.zoom = 1;
    state.blocks = [];
    state.translations = [];
    state.failed = new Set();
    state.originalShown = false;
    state.error = null;
    state.naturalW = 0;
    state.naturalH = 0;
    clearCards();
    els.stage.classList.remove('show-original');
  }

  async function loadPage(index, options) {
    const opts = options || {};
    if (!state.pages.length) return;
    index = clamp(index, 0, state.pages.length - 1);
    state.token += 1;
    const token = state.token;
    state.translating = false;
    state.index = index;
    state.blocks = [];
    state.translations = [];
    state.failed = new Set();
    state.originalShown = false;
    state.zoom = 1;
    state.error = null;
    els.stage.classList.remove('show-original');
    clearCards();
    updateToolbar();
    setStatus('Загружаю страницу…', '');
    els.empty.hidden = true;
    els.reader.hidden = false;

    const page = state.pages[index];
    els.img.src = page.url;
    try {
      if (els.img.decode) await els.img.decode();
      else await new Promise((resolve, reject) => { els.img.onload = resolve; els.img.onerror = reject; });
    } catch (_) {
      if (token !== state.token) return;
      setStatus('Не удалось открыть изображение', 'error');
      return;
    }
    if (token !== state.token) return;
    state.naturalW = els.img.naturalWidth || 1;
    state.naturalH = els.img.naturalHeight || 1;
    layoutStage();
    setStatus(state.translatedOnce && state.auto ? 'Перевожу страницу…' : 'Нажмите «Перевести страницу»', '');
    if (opts.auto !== false && state.translatedOnce && state.auto) translatePage();
  }

  async function translatePage() {
    if (!state.pages.length || state.translating) return;
    const token = ++state.token;
    state.translating = true;
    state.translations = [];
    state.blocks = [];
    state.failed = new Set();
    state.originalShown = false;
    state.error = null;
    els.stage.classList.remove('show-original');
    clearCards();
    updateToolbar();

    try {
      const page = state.pages[state.index];
      const ocrKey = (page && page.url ? page.url : ('#' + state.index)) + '\u0000' + state.lang;
      let ev = state.ocrCache.get(ocrKey);
      if (!ev) {
        const recognized = await recognizePage(els.img, state.lang, token, (text) => {
          if (token === state.token) setStatus(text, '');
        });
        ev = { blocks: recognized.blocks || [], translateSource: recognized.translateSource || '', kind: recognized.kind || '' };
        if (token !== state.token) return;
        state.ocrCache.set(ocrKey, ev);
        if (state.ocrCache.size > 120) {
          const oldest = state.ocrCache.keys().next().value;
          state.ocrCache.delete(oldest);
        }
      } else if (token === state.token) {
        setStatus('Страница уже распознана — беру текст из кэша OCR', '');
      }
      if (token !== state.token) return;
      state.blocks = ev.blocks || [];
      state.translations = new Array(state.blocks.length);
      let source = state.lang !== 'auto' ? state.lang : (ev.translateSource || 'auto');
      const glossary = Glossary ? Glossary.loadGlossary() : [];
      if (glossary.length && source === 'auto') source = guessLatinSource(state.blocks.map((b) => b.text).join(' '));

      if (!state.blocks.length) {
        state.translating = false;
        updateToolbar();
        setStatus('Текст не найден. Попробуйте выбрать язык вручную.', 'error');
        return;
      }

      let cursor = 0, done = 0, lastError = null;
      const total = state.blocks.length;
      const worker = async () => {
        while (true) {
          if (token !== state.token) return;
          const index = cursor++;
          if (index >= total) return;
          const block = state.blocks[index];
          const requestText = glossary.length ? Glossary.applyGlossary(block.text, glossary) : block.text;
          const key = source + '\u0000' + requestText;
          try {
            let result = state.cache.get(key);
            if (!result) {
              result = await invokeTranslate(requestText, source);
              if (!result || typeof result.text !== 'string') throw { code: 'parse', message: 'Пустой ответ сервиса перевода.' };
              state.cache.set(key, result);
            }
            if (token !== state.token) return;
            state.translations[index] = result.text;
          } catch (raw) {
            if (token !== state.token) return;
            state.failed.add(index);
            lastError = normalizeError(raw);
          }
          done += 1;
          if (token === state.token) {
            setStatus('Перевожу… ' + done + ' из ' + total, '');
            renderComicCards();
            updateToolbar();
          }
        }
      };
      await Promise.all([worker(), worker()]);
      if (token !== state.token) return;
      state.translating = false;
      state.translatedOnce = true;
      renderComicCards();
      updateToolbar();
      const translated = state.blocks.filter((_, i) => typeof state.translations[i] === 'string' && state.translations[i]).length;
      if (translated === 0) {
        setStatus('Не удалось перевести: ' + friendlyError(lastError || { code: 'unknown' }), 'error');
      } else if (state.failed.size > 0) {
        setStatus('Переведено ' + translated + ' из ' + total + ' · ошибка: ' + friendlyError(lastError || { code: 'unknown' }), 'error');
      } else {
        setStatus('Готово · ' + translated + ' ' + plural(translated, ['блок', 'блока', 'блоков']), 'success');
      }
    } catch (raw) {
      if (token !== state.token || isCancelled(raw)) return;
      state.translating = false;
      updateToolbar();
      const error = normalizeError(raw);
      console.warn('Comic OCR:', error);
      setStatus('Ошибка распознавания: ' + (error.message || friendlyError(error)), 'error');
    }
  }

  function plural(n, forms) {
    const n10 = n % 10, n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  // ---------------------------------------------------------------------------
  // Открытие CBZ / папки
  // ---------------------------------------------------------------------------

  function mimeFor(name) {
    const ext = String(name).split('.').pop().toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'bmp') return 'image/bmp';
    if (ext === 'avif') return 'image/avif';
    return 'image/jpeg';
  }

  function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  function revokePages() {
    for (const page of state.pages) {
      try { URL.revokeObjectURL(page.url); } catch (_) { /* ignore */ }
    }
  }

  function setPages(pages, label) {
    if (!pages.length) {
      toast('В выбранном месте не найдено изображений (JPG, PNG, WebP, GIF, BMP)', 'error');
      return;
    }
    revokePages();
    resetForNewComic();
    state.pages = pages;
    state.cache = new Map();
    state.ocrCache = new Map();
    els.empty.hidden = true;
    els.reader.hidden = false;
    els.img.removeAttribute('src');
    toast('Открыто: ' + label + ' · страниц: ' + pages.length, 'success');
    loadPage(0, { auto: false });
  }

  async function openCbz(file) {
    if (!file) return;
    if (!ff || !ff.unzipSync) { toast('Модуль распаковки ZIP не загружен', 'error'); return; }
    toast('Открываю архив ' + file.name + '…', 'info');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const entries = ff.unzipSync(bytes, {
        filter: (f) => IMAGE_RE.test(f.name)
          && !f.name.startsWith('__MACOSX/')
          && !/(^|\/)\._/.test(f.name)
          && !/(^|\/)\./.test(f.name.split('/').pop() || '')
      });
      const names = Object.keys(entries).sort(naturalCompare);
      const pages = names.map((name) => ({
        name,
        url: URL.createObjectURL(new Blob([entries[name]], { type: mimeFor(name) }))
      }));
      setPages(pages, file.name);
    } catch (error) {
      console.warn('CBZ:', error);
      toast('Не удалось открыть архив. Нужен обычный CBZ/ZIP с картинками.', 'error');
    }
  }

  function openFolderFiles(fileList) {
    const files = Array.from(fileList || [])
      .filter((f) => IMAGE_RE.test(f.name) && !f.name.startsWith('._') && !/(^|\/)\._/.test(f.webkitRelativePath || ''))
      .sort((a, b) => naturalCompare(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));
    if (!files.length) { toast('В папке не найдено изображений', 'error'); return; }
    const folder = (files[0].webkitRelativePath || '').split('/')[0] || (files.length === 1 ? files[0].name : 'папка');
    const pages = files.map((f) => ({ name: f.webkitRelativePath || f.name, url: URL.createObjectURL(f) }));
    setPages(pages, folder);
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------

  function bind() {
    const triggerCbz = () => els.cbrInput.click();
    const triggerFolder = () => els.folderInput.click();
    els.openCbzBtn.addEventListener('click', triggerCbz);
    els.emptyCbzBtn.addEventListener('click', triggerCbz);
    els.openFolderBtn.addEventListener('click', triggerFolder);
    els.emptyFolderBtn.addEventListener('click', triggerFolder);
    els.cbrInput.addEventListener('change', () => {
      const file = els.cbrInput.files && els.cbrInput.files[0];
      els.cbrInput.value = '';
      if (file) openCbz(file);
    });
    els.folderInput.addEventListener('change', () => {
      const files = els.folderInput.files;
      openFolderFiles(files);
      els.folderInput.value = '';
    });

    els.prevBtn.addEventListener('click', () => loadPage(state.index - 1));
    els.nextBtn.addEventListener('click', () => loadPage(state.index + 1));
    els.langSelect.addEventListener('change', () => {
      state.lang = normalizeLang(els.langSelect.value);
      savePrefs();
      if (state.translations.some((t) => typeof t === 'string' && t)) translatePage();
    });
    els.autoChk.addEventListener('change', () => {
      state.auto = els.autoChk.checked;
      savePrefs();
      if (state.auto && state.translatedOnce && !state.translations.some((t) => typeof t === 'string' && t)) translatePage();
    });
    els.translateBtn.addEventListener('click', () => translatePage());
    els.originalBtn.addEventListener('click', () => {
      state.originalShown = !state.originalShown;
      els.stage.classList.toggle('show-original', state.originalShown);
      updateToolbar();
    });
    const changeZoom = (delta) => {
      state.zoom = clamp(state.zoom + delta, 0.5, 3);
      layoutStage();
    };
    els.zoomOutBtn.addEventListener('click', () => changeZoom(-0.15));
    els.zoomInBtn.addEventListener('click', () => changeZoom(0.15));
    window.addEventListener('resize', () => {
      clearTimeout(state.resizeTimer);
      state.resizeTimer = setTimeout(() => { if (!els.reader.hidden) layoutStage(); }, 140);
    });
    window.addEventListener('keydown', (event) => {
      if (els.pane.hidden) return;
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (event.key === 'ArrowLeft' && !els.prevBtn.disabled) { event.preventDefault(); els.prevBtn.click(); }
      else if (event.key === 'ArrowRight' && !els.nextBtn.disabled) { event.preventDefault(); els.nextBtn.click(); }
    });
    window.addEventListener('beforeunload', revokePages);
  }

  const api = {
    init() {
      loadPrefs();
      bind();
      updateToolbar();
    },
    onShow() { if (!els.reader.hidden) setTimeout(layoutStage, 30); },
    get state() { return state; },
    openCbz,
    openFolderFiles
  };

  window.NovelComicUI = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.init(), { once: true });
  else api.init();
})();
