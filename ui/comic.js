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
    allBtn: $('comicAllBtn'),
    allLabel: $('comicAllLabel'),
    saveBtn: $('comicSaveBtn'),
    editBtn: $('comicEditBtn'),
    editLabel: $('comicEditLabel'),
    editModal: $('comicEditModal'),
    editForm: $('comicEditForm'),
    editSource: $('comicEditSource'),
    editTranslation: $('comicEditTranslation'),
    editHint: $('comicEditHint'),
    editRetranslate: $('comicEditRetranslate'),
    editCancel: $('comicEditCancel'),
    editClose: $('comicEditClose'),
    editSave: $('comicEditSave'),
    exportModal: $('comicExportModal'),
    exportForm: $('comicExportForm'),
    exportSummary: $('comicExportSummary'),
    exportAllHint: $('comicExportAllHint'),
    exportCurrentHint: $('comicExportCurrentHint'),
    exportOriginalsRow: $('comicExportOriginalsRow'),
    exportOriginals: $('comicExportOriginals'),
    exportTranslateRow: $('comicExportTranslateRow'),
    exportTranslateMissing: $('comicExportTranslateMissing'),
    exportNote: $('comicExportNote'),
    exportCancel: $('comicExportCancel'),
    exportClose: $('comicExportClose'),
    exportConfirm: $('comicExportConfirm'),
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
    hidden: new Set(),
    originalShown: false,
    cache: new Map(),
    ocrCache: new Map(),
    pageResults: new Map(),
    batchRunning: false,
    batchCancel: false,
    batchId: 0,
    exporting: false,
    editMode: false,
    editIndex: -1,
    label: '',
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

  function toast(message, type, action) {
    window.dispatchEvent(new CustomEvent('novelingo:toast', { detail: { message, type: type || 'info', action: action || null } }));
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
      const meaningful = countMeaningful(text);
      if (!isCjk) {
        // Мусорные «строки» на волосах/одежде обычно короткие и низкоуверенные.
        if (conf < 30) return;
        if (conf < 80 && meaningful <= 4) return;
        if (pass === 'eng+spa') {
          // Tesseract часто путает заглавную I с вертикальной чертой.
          text = text.replace(/\|/g, 'I').replace(/\s+/g, ' ').trim();
        }
      }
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

  async function runTess(pageCanvas, pass, scale, token, psm) {
    const worker = await ensureTessWorker(pass);
    ensureToken(token);
    await worker.setParameters({ tessedit_pageseg_mode: String(psm || '3'), preserve_interword_spaces: '1' });
    const response = await worker.recognize(pageCanvas, {}, { text: true, tsv: true, blocks: false, hocr: false });
    ensureToken(token);
    return parseTsvLines(response && response.data ? response.data.tsv || '' : '', pass, scale);
  }

  // Два прохода Tesseract (обычный и разреженный) ловят больше реплик в пузырях;
  // пересекающиеся строки заменяем более уверенным вариантом.
  function mergeOcrLines(primary, secondary) {
    const result = (primary || []).slice();
    const score = (l) => (Number(l.conf) || 0) * Math.max(1, countMeaningful(l.text)) * Math.sqrt(Math.max(1, l.w * l.h));
    const overlapRatio = (a, b) => {
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      return (ix * iy) / Math.max(1, Math.min(a.w * a.h, b.w * b.h));
    };
    for (const line of (secondary || [])) {
      let bestIdx = -1, bestOverlap = 0;
      for (let i = 0; i < result.length; i++) {
        const r = overlapRatio(result[i], line);
        if (r > bestOverlap) { bestOverlap = r; bestIdx = i; }
      }
      if (bestIdx >= 0 && bestOverlap >= 0.35) {
        if (score(line) > score(result[bestIdx])) result[bestIdx] = line;
      } else if (bestOverlap < 0.35) {
        result.push(line);
      }
    }
    return result;
  }

  async function runTessLatin(pageCanvas, scale, token) {
    // Разреженный режим Tesseract лучше находит отдельные реплики в пузырях.
    return runTess(pageCanvas, 'eng+spa', scale, token, '11');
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

  // Две строки принадлежат одному пузырю, если они соседние по вертикали
  // и выровнены по центру/краю или заметно перекрываются по ширине.
  function linesBelongTogether(a, b) {
    const first = a.y <= b.y ? a : b;
    const second = first === a ? b : a;
    const maxH = Math.max(first.h, second.h);
    const minH = Math.min(first.h, second.h);
    if (!maxH || !minH || minH / maxH < 0.55) return false;
    const gap = second.y - (first.y + first.h);
    if (gap < -maxH * 0.6 || gap > Math.max(maxH * 0.95, 4)) return false;
    const overlap = Math.min(first.x + first.w, second.x + second.w) - Math.max(first.x, second.x);
    const minW = Math.max(1, Math.min(first.w, second.w));
    const maxW = Math.max(first.w, second.w);
    if (overlap >= minW * 0.45) return true;
    const centerDiff = Math.abs((first.x + first.w / 2) - (second.x + second.w / 2));
    if (centerDiff <= maxW * 0.24) return true;
    const leftDiff = Math.abs(first.x - second.x);
    const rightDiff = Math.abs((first.x + first.w) - (second.x + second.w));
    return leftDiff <= maxW * 0.12 || rightDiff <= maxW * 0.12;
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

  function makeBlockFromLines(inputLines, script) {
    const isCjk = script === 'cjk';
    const ordered = inputLines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const text = joinBlockText(ordered, isCjk);
    if (countLetters(text) < 2) return null;
    const x = Math.min.apply(null, ordered.map((l) => l.x));
    const y = Math.min.apply(null, ordered.map((l) => l.y));
    const right = Math.max.apply(null, ordered.map((l) => l.x + l.w));
    const bottom = Math.max.apply(null, ordered.map((l) => l.y + l.h));
    const weight = ordered.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
    const conf = ordered.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / Math.max(1, weight);
    return {
      x, y, w: right - x, h: bottom - y, lines: ordered, text, conf, script,
      lineHeight: median(ordered.map((l) => l.h)) || (bottom - y),
      bubble: true
    };
  }

  // Склеиваем осколки одного пузыря (например, отдельно распознанный короткий фрагмент).
  function mergeBlockFragments(blocks) {
    const list = blocks.slice();
    let changed = true;
    while (changed && list.length > 1) {
      changed = false;
      outer: for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
          const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
          const areaA = Math.max(1, a.w * a.h), areaB = Math.max(1, b.w * b.h);
          const overlapRatio = (ix * iy) / Math.min(areaA, areaB);
          const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
          const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
          const gapY = Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
          const lineH = Math.max(a.lineHeight || a.h, b.lineHeight || b.h, 8);
          const tiny = (small, big) => small.w * small.h < big.w * big.h * 0.3;
          const inside = (small, big) => {
            const cx = small.x + small.w / 2, cy = small.y + small.h / 2;
            return cx >= big.x - big.w * 0.12 && cx <= big.x + big.w * 1.12
              && cy >= big.y - big.h * 0.3 && cy <= big.y + big.h * 1.3;
          };
          const closeFragment = (small, big) => tiny(small, big) && inside(small, big)
            && overlapX > Math.min(a.w, b.w) * 0.25
            && gapY > -Math.max(lineH * 0.5, 2) && gapY <= Math.max(lineH * 0.75, 5);
          const shouldMerge = overlapRatio > 0.28
            || closeFragment(a, b) || closeFragment(b, a)
            || (overlapX > Math.min(a.w, b.w) * 0.5 && overlapY > -Math.max(lineH * 0.35, 2)
                && ((tiny(a, b) && inside(a, b)) || (tiny(b, a) && inside(b, a))));
          if (!shouldMerge) continue;
          const merged = makeBlockFromLines(a.lines.concat(b.lines), a.script || b.script || 'latin');
          if (!merged) { list.splice(j, 1); changed = true; break outer; }
          list[i] = merged;
          list.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
    return list;
  }

  function buildBlocks(lines, script) {
    if (!lines.length) return [];
    const isCjk = script === 'cjk';
    const n = lines.length;
    const parent = lines.map((_, i) => i);
    const find = (i) => {
      let x = i;
      while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (linesBelongTogether(lines[i], lines[j])) union(i, j);
      }
    }
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(lines[i]);
    }
    let blocks = [];
    for (const group of groups.values()) {
      const block = makeBlockFromLines(group, isCjk ? 'cjk' : script);
      if (block) blocks.push(block);
    }
    blocks = mergeBlockFragments(blocks);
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
      let lines = await runTessLatin(canvas, scale, token);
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
    const lines = await runTessLatin(canvas, scale, token);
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

  // ---------------------------------------------------------------------------
  // Отрисовка перевода в стиле BallonsTranslator: заплатка-пузырь + вписанный текст
  // ---------------------------------------------------------------------------

  let fitCanvasCtx = null;

  function wrapComicText(ctx, text, maxWidth) {
    const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    const lines = [];
    let current = '';
    const pushLine = (line) => { if (line) lines.push(line); };
    for (const word of words) {
      if (ctx.measureText(word).width > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          const next = chunk + ch;
          if (ctx.measureText(next).width <= maxWidth || !chunk) chunk = next;
          else { pushLine(chunk); chunk = ch; }
        }
        if (chunk) {
          const test = current ? current + ' ' + chunk : chunk;
          if (ctx.measureText(test).width <= maxWidth) current = test;
          else { pushLine(current); current = chunk; }
        }
        continue;
      }
      if (!current) { current = word; continue; }
      const test = current + ' ' + word;
      if (ctx.measureText(test).width <= maxWidth) current = test;
      else { pushLine(current); current = word; }
    }
    pushLine(current);
    return lines;
  }

  function fitComicText(text, fontFamily, maxW, maxH) {
    if (!fitCanvasCtx) {
      const canvas = document.createElement('canvas');
      fitCanvasCtx = canvas.getContext('2d');
    }
    const ctx = fitCanvasCtx;
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    const limitW = Math.max(8, maxW);
    const limitH = Math.max(8, maxH);
    const hi = Math.max(12, Math.min(72, Math.floor(Math.min(limitW, limitH * 0.9))));
    for (let size = hi; size >= 7; size -= 0.5) {
      ctx.font = '700 ' + size.toFixed(2) + 'px ' + fontFamily;
      const lines = wrapComicText(ctx, clean, limitW);
      const lineHeight = size * 1.14;
      let widest = 0;
      for (const line of lines) widest = Math.max(widest, ctx.measureText(line).width);
      if (widest <= limitW + 0.5 && lines.length * lineHeight <= limitH + 0.5) {
        return { fontSize: size, lineHeight, lines };
      }
    }
    ctx.font = '700 7px ' + fontFamily;
    return { fontSize: 7, lineHeight: 7.8, lines: wrapComicText(ctx, clean, limitW) };
  }

  function ensureSampleCtx() {
    if (state.sampleCtx) return state.sampleCtx;
    const w = state.naturalW || 1, h = state.naturalH || 1;
    const scale = Math.min(1, 1800 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    try { ctx.drawImage(els.img, 0, 0, canvas.width, canvas.height); } catch (_) { /* ignore */ }
    state.sampleCanvas = canvas;
    state.sampleCtx = ctx;
    state.sampleScale = scale;
    state.sampleData = null;
    state.floodMarks = null;
    state.floodStamp = 0;
    state.floodQueue = null;
    try { state.sampleData = ctx.getImageData(0, 0, canvas.width, canvas.height); } catch (_) { /* ignore */ }
    return ctx;
  }

  // Ищет внутреннюю область пузыря (заливка цветом фона вокруг текста) и возвращает её bbox.
  function detectBubbleRegion(block, bg) {
    const ctx = ensureSampleCtx();
    if (!state.sampleData) return null;
    const data = state.sampleData.data;
    const W = state.sampleCanvas.width, H = state.sampleCanvas.height;
    const scale = state.sampleScale || 1;
    const [br, bGreen, bb] = bg.rgb;
    const tol2 = 56 * 56;
    const matches = (idx) => {
      const i = idx * 4;
      const dr = data[i] - br, dg = data[i + 1] - bGreen, db = data[i + 2] - bb;
      return data[i + 3] > 128 && (dr * dr + dg * dg + db * db) <= tol2;
    };
    // Зерно ищем ближе к центру блока — это гарантированно внутренность пузыря.
    const cx = (block.x + block.w / 2) * scale;
    const cy = (block.y + block.h / 2) * scale;
    const sx0 = Math.max(0, Math.floor((block.x - block.w * 0.18) * scale));
    const sx1 = Math.min(W - 1, Math.ceil((block.x + block.w * 1.18) * scale));
    const sy0 = Math.max(0, Math.floor((block.y - block.h * 0.18) * scale));
    const sy1 = Math.min(H - 1, Math.ceil((block.y + block.h * 1.18) * scale));
    let seed = -1, best = Infinity;
    for (let y = sy0; y <= sy1; y += 2) {
      for (let x = sx0; x <= sx1; x += 2) {
        const idx = y * W + x;
        if (!matches(idx)) continue;
        const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d < best) { best = d; seed = idx; }
      }
    }
    if (seed < 0) return null;
    if (!state.floodMarks) state.floodMarks = new Int32Array(W * H);
    if (!state.floodQueue) state.floodQueue = new Int32Array(W * H);
    const marks = state.floodMarks;
    const queue = state.floodQueue;
    const stamp = ++state.floodStamp;
    const blockAreaScaled = Math.max(1, block.w * scale * block.h * scale);
    const maxArea = Math.min(Math.floor(W * H * 0.2), Math.max(blockAreaScaled * 10, 12000));
    let head = 0, tail = 0, count = 0;
    let minX = W, minY = H, maxX = -1, maxY = -1;
    queue[tail++] = seed;
    marks[seed] = stamp;
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % W, y = (idx / W) | 0;
      count += 1;
      if (count > maxArea) return null;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      const left = idx - 1, right = idx + 1, up = idx - W, down = idx + W;
      if (x > 0 && marks[left] !== stamp && matches(left)) { marks[left] = stamp; queue[tail++] = left; }
      if (x + 1 < W && marks[right] !== stamp && matches(right)) { marks[right] = stamp; queue[tail++] = right; }
      if (y > 0 && marks[up] !== stamp && matches(up)) { marks[up] = stamp; queue[tail++] = up; }
      if (y + 1 < H && marks[down] !== stamp && matches(down)) { marks[down] = stamp; queue[tail++] = down; }
    }
    if (count < 64) return null;
    const rw = maxX - minX + 1, rh = maxY - minY + 1;
    if (rw > W * 0.82 || rh > H * 0.68) return null; // заливка «утекла» на фон страницы
    const bx0 = minX / scale, by0 = minY / scale;
    const bx1 = (maxX + 1) / scale, by1 = (maxY + 1) / scale;
    const width = bx1 - bx0, height = by1 - by0;
    // Пузырь должен реально вмещать текстовый блок.
    if (bx0 > block.x + block.w * 0.1 || by0 > block.y + block.h * 0.15
      || bx1 < block.x + block.w * 0.9 || by1 < block.y + block.h * 0.85) return null;
    const fillRatio = count / Math.max(1, rw * rh);
    // Форму определяем по углам области: у прямоугольной рамки нарратива
    // углы залиты фоном, у овального пузыря — нет (там фон страницы/контур).
    const inset = Math.max(2, Math.min(6, Math.round(Math.min(rw, rh) * 0.05)));
    const cornerPts = [
      [minX + inset, minY + inset], [maxX - inset, minY + inset],
      [minX + inset, maxY - inset], [maxX - inset, maxY - inset]
    ];
    let cornersMarked = 0;
    for (const [x, y] of cornerPts) {
      const idx = Math.max(0, Math.min(H - 1, y)) * W + Math.max(0, Math.min(W - 1, x));
      if (marks[idx] === stamp) cornersMarked += 1;
    }
    const rectangular = cornersMarked >= 3;
    const aspect = width / Math.max(1, height);
    const ellipse = !rectangular && fillRatio < 0.92 && aspect > 0.4 && aspect < 2.5;
    return { left: Math.max(1, bx0), top: Math.max(1, by0), width: Math.min(state.naturalW - 2, width), height: Math.min(state.naturalH - 2, height), ellipse };
  }

  function collectSamples(ctx, x, y, w, h, acc, maxPerRegion) {
    const scale = state.sampleScale || 1;
    const sx = Math.floor(x * scale), sy = Math.floor(y * scale);
    const sw = Math.max(1, Math.ceil(w * scale)), sh = Math.max(1, Math.ceil(h * scale));
    if (sx < 0 || sy < 0 || sx + sw > ctx.canvas.width || sy + sh > ctx.canvas.height) return;
    let data;
    try { data = ctx.getImageData(sx, sy, sw, sh).data; } catch (_) { return; }
    const total = sw * sh;
    const step = Math.max(1, Math.floor(Math.sqrt(total / Math.max(1, maxPerRegion))));
    for (let py = 0; py < sh; py += step) {
      for (let px = 0; px < sw; px += step) {
        const i = (py * sw + px) * 4;
        if (data[i + 3] < 200) continue;
        acc.push([data[i], data[i + 1], data[i + 2]]);
        if (acc.length >= 900) return;
      }
    }
  }

  function sampleBubbleBackground(block) {
    const ctx = ensureSampleCtx();
    const acc = [];
    const lines = (block.lines || []).slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
    for (const line of lines) {
      const pad = Math.max(2, Math.min(line.h * 0.55, line.w * 0.25));
      const y0 = line.y + line.h * 0.12, hh = Math.max(1, line.h * 0.76);
      collectSamples(ctx, line.x - pad, y0, pad - 0.5, hh, acc, 40);
      collectSamples(ctx, line.x + line.w + 1, y0, pad - 0.5, hh, acc, 40);
      // Небольшие полосы над/под строкой — цвет пузыря сразу вокруг текста.
      collectSamples(ctx, line.x + line.w * 0.2, line.y - 2, line.w * 0.6, 1.5, acc, 16);
      collectSamples(ctx, line.x + line.w * 0.2, line.y + line.h + 0.5, line.w * 0.6, 1.5, acc, 16);
    }
    for (let i = 1; i < lines.length; i++) {
      const prev = lines[i - 1], cur = lines[i];
      const gap = cur.y - (prev.y + prev.h);
      if (gap > 2) {
        const x1 = Math.max(prev.x, cur.x), x2 = Math.min(prev.x + prev.w, cur.x + cur.w);
        if (x2 > x1) collectSamples(ctx, x1 + (x2 - x1) * 0.15, prev.y + prev.h + gap * 0.25, (x2 - x1) * 0.7, Math.max(1, gap * 0.5), acc, 60);
      }
    }
    if (!acc.length) {
      // Резерв: кольцо снаружи блока.
      const pad = 4;
      collectSamples(ctx, block.x, block.y - pad, block.w, pad, acc, 60);
      collectSamples(ctx, block.x, block.y + block.h, block.w, pad, acc, 60);
      collectSamples(ctx, block.x - pad, block.y, pad, block.h, acc, 60);
      collectSamples(ctx, block.x + block.w, block.y, pad, block.h, acc, 60);
    }
    if (!acc.length) return { fill: '#ffffff', text: '#111111', dark: false, rgb: [255, 255, 255] };
    const medianChannel = (index) => {
      const values = acc.map((c) => c[index]).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    };
    const r = medianChannel(0), g = medianChannel(1), b = medianChannel(2);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (r >= 238 && g >= 238 && b >= 238) return { fill: '#ffffff', text: '#111111', dark: false, rgb: [255, 255, 255] };
    const dark = lum < 120;
    return { fill: 'rgb(' + r + ',' + g + ',' + b + ')', text: dark ? '#ffffff' : '#111111', dark, rgb: [r, g, b] };
  }

  function comicCardBox(block) {
    const lineH = block.lineHeight || block.h || 12;
    const padX = clamp(block.w * 0.1, 4, Math.max(8, lineH * 0.9));
    const padY = clamp(lineH * 0.34, 3, Math.max(6, lineH * 0.85));
    let left = block.x - padX, top = block.y - padY;
    let right = block.x + block.w + padX, bottom = block.y + block.h + padY;
    const lines = block.lines || [];
    const verticalBlock = block.h > block.w * 2 && lines.length > 0 && lines.every((l) => l.h > l.w * 1.15);
    if (verticalBlock) {
      // Вертикальные колонки (японский/китайский): переводу нужна ширина пошире.
      const cx = block.x + block.w / 2;
      const desiredW = Math.min(state.naturalW - 4, Math.max(block.w + padX * 2, Math.min(block.h * 0.62, block.w * 3.4)));
      left = cx - desiredW / 2;
      right = cx + desiredW / 2;
      top = block.y - padY;
      bottom = block.y + block.h + padY;
    }
    left = Math.max(2, left); top = Math.max(2, top);
    right = Math.min(state.naturalW - 2, right); bottom = Math.min(state.naturalH - 2, bottom);
    // Не залезаем на соседние блоки: при пересечении сжимаем заплатку до границ текста.
    const overlapsOther = (l, t, r, b) => state.blocks.some((other) => other !== block
      && l < other.x + other.w && r > other.x && t < other.y + other.h && b > other.y);
    if (overlapsOther(left, top, right, bottom)) {
      left = Math.max(2, block.x - 3); top = Math.max(2, block.y - 2);
      right = Math.min(state.naturalW - 2, block.x + block.w + 3); bottom = Math.min(state.naturalH - 2, block.y + block.h + 2);
      if (overlapsOther(left, top, right, bottom)) {
        left = Math.max(2, block.x); top = Math.max(2, block.y);
        right = Math.min(state.naturalW - 2, block.x + block.w); bottom = Math.min(state.naturalH - 2, block.y + block.h);
      }
    }
    return { left, top, width: Math.max(8, right - left), height: Math.max(8, bottom - top) };
  }

  function renderComicCards() {
    clearCards();
    if (!state.blocks.length) return;
    for (let i = 0; i < state.blocks.length; i++) {
      const tr = state.translations[i];
      if (typeof tr === 'string' && tr) addComicCard(state.blocks[i], tr, i);
      else if (state.editMode) addComicPlaceholder(state.blocks[i], i);
    }
  }

  function buildComicCardModel(block, translation) {
    const text = String(translation || '').trim();
    if (!text) return null;
    let serif = false;
    try { serif = (localStorage.getItem('novelingo.cardFont') || 'sans') === 'serif'; } catch (_) { /* ignore */ }
    const fontFamily = serif ? 'Georgia, "Times New Roman", serif' : '"Segoe UI", Arial, sans-serif';
    const background = sampleBubbleBackground(block);
    const bubble = detectBubbleRegion(block, background);
    const box = bubble
      ? { left: bubble.left, top: bubble.top, width: Math.min(bubble.width, state.naturalW - bubble.left - 1), height: Math.min(bubble.height, state.naturalH - bubble.top - 1) }
      : comicCardBox(block);
    const ellipse = Boolean(bubble && bubble.ellipse);
    const fit = bubble
      ? fitComicText(text, fontFamily, Math.max(8, box.width * (ellipse ? 0.7 : 0.86)), Math.max(8, box.height * (ellipse ? 0.68 : 0.82)))
      : fitComicText(text, fontFamily, Math.max(8, box.width - 4), Math.max(8, box.height - 2));

    // Дополнительная заплатка ровно по текстовому блоку: даже если пузырь овальный
    // и оригинальные буквы заходили в его боковые части, они будут полностью закрыты.
    let cover = null;
    if (bubble) {
      const coverPad = Math.max(3, Math.min(10, (block.lineHeight || 12) * 0.38));
      const cl = Math.max(1, block.x - coverPad), ct = Math.max(1, block.y - coverPad);
      const cr = Math.min(state.naturalW - 1, block.x + block.w + coverPad);
      const cb = Math.min(state.naturalH - 1, block.y + block.h + coverPad);
      cover = {
        left: cl, top: ct, width: Math.max(4, cr - cl), height: Math.max(4, cb - ct),
        radius: Math.round(Math.min(cr - cl, cb - ct) * 0.28)
      };
    }
    const radius = ellipse ? 0 : Math.round(Math.min(box.height * 0.42, Math.max(4, Math.min(box.width, box.height) * (bubble ? 0.22 : 0.4))));
    return { text, fontFamily, background, bubble, box, ellipse, fit, cover, radius };
  }

  function addComicCard(block, translation, blockIndex) {
    const model = buildComicCardModel(block, translation);
    if (!model) return;
    const { fontFamily, background, box, ellipse, fit, cover } = model;
    if (cover) {
      const patch = document.createElement('div');
      patch.className = 'comic-patch';
      patch.style.left = cover.left.toFixed(2) + 'px';
      patch.style.top = cover.top.toFixed(2) + 'px';
      patch.style.width = cover.width.toFixed(2) + 'px';
      patch.style.height = cover.height.toFixed(2) + 'px';
      patch.style.background = background.fill;
      patch.style.borderRadius = cover.radius + 'px';
      els.cards.appendChild(patch);
    }

    const card = document.createElement('div');
    card.className = 'comic-card comic-bubble';
    if (typeof blockIndex === 'number') card.dataset.blockIndex = String(blockIndex);
    card.style.left = box.left.toFixed(2) + 'px';
    card.style.top = box.top.toFixed(2) + 'px';
    card.style.width = box.width.toFixed(2) + 'px';
    card.style.height = box.height.toFixed(2) + 'px';
    card.style.fontFamily = fontFamily;
    card.style.fontSize = fit.fontSize.toFixed(2) + 'px';
    card.style.lineHeight = fit.lineHeight.toFixed(2) + 'px';
    card.style.background = background.fill;
    card.style.color = background.text;
    if (background.dark) card.style.textShadow = '0 1px 2px rgba(0,0,0,0.5)';
    card.style.borderRadius = ellipse ? '50%' : model.radius + 'px';
    for (const line of fit.lines) {
      const div = document.createElement('div');
      div.textContent = line;
      card.appendChild(div);
    }
    els.cards.appendChild(card);
  }

  function addComicPlaceholder(block, blockIndex) {
    const box = comicCardBox(block);
    const card = document.createElement('div');
    card.className = 'comic-card comic-placeholder';
    if (typeof blockIndex === 'number') card.dataset.blockIndex = String(blockIndex);
    card.style.left = box.left.toFixed(2) + 'px';
    card.style.top = box.top.toFixed(2) + 'px';
    card.style.width = box.width.toFixed(2) + 'px';
    card.style.height = box.height.toFixed(2) + 'px';
    const badge = document.createElement('span');
    badge.textContent = '+ перевод';
    card.appendChild(badge);
    els.cards.appendChild(card);
  }

  // ---------------------------------------------------------------------------
  // Экспорт переведённых страниц: PNG / CBZ / PDF
  // ---------------------------------------------------------------------------

  function fillRoundedPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
    ctx.fill();
  }

  function drawComicCardModel(ctx, model) {
    const { background, box, ellipse, fit, cover, radius } = model;
    ctx.save();
    ctx.fillStyle = background.fill;
    if (cover) fillRoundedPath(ctx, cover.left, cover.top, cover.width, cover.height, cover.radius);
    if (ellipse) {
      ctx.beginPath();
      ctx.ellipse(box.left + box.width / 2, box.top + box.height / 2, box.width / 2, box.height / 2, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      fillRoundedPath(ctx, box.left, box.top, box.width, box.height, radius);
    }
    ctx.fillStyle = background.text;
    ctx.font = '700 ' + fit.fontSize.toFixed(2) + 'px ' + model.fontFamily;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (background.dark) {
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 2;
      ctx.shadowOffsetY = 1;
    }
    const totalH = fit.lines.length * fit.lineHeight;
    let y = box.top + box.height / 2 - totalH / 2 + fit.lineHeight / 2;
    const cx = box.left + box.width / 2;
    for (const line of fit.lines) {
      ctx.fillText(line, cx, y);
      y += fit.lineHeight;
    }
    ctx.restore();
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error('Не удалось подготовить изображение.')); }, mime, quality);
      } catch (error) { reject(error); }
    });
  }

  async function bakeCurrentPage(mime, quality) {
    const w = state.naturalW, h = state.naturalH;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(els.img, 0, 0, w, h);
    for (let i = 0; i < state.blocks.length; i++) {
      const tr = state.translations[i];
      if (typeof tr !== 'string' || !tr) continue;
      const model = buildComicCardModel(state.blocks[i], tr);
      if (model) drawComicCardModel(ctx, model);
    }
    const blob = await canvasToBlob(canvas, mime, quality);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    canvas.width = 0; canvas.height = 0;
    return bytes;
  }

  async function bakeOriginalPage(mime, quality) {
    const w = state.naturalW, h = state.naturalH;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(els.img, 0, 0, w, h);
    const blob = await canvasToBlob(canvas, mime, quality);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    canvas.width = 0; canvas.height = 0;
    return bytes;
  }

  function bytesToBase64(bytes) {
    const parts = [];
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(''));
  }

  function buildPdf(pages) {
    const encoder = new TextEncoder();
    const chunks = [];
    let total = 0;
    const pushStr = (s) => { const b = encoder.encode(s); chunks.push(b); total += b.length; };
    const pushBytes = (b) => { chunks.push(b); total += b.length; };
    pushStr('%PDF-1.4\n');
    const offsets = [0];
    const objectCount = 2 + pages.length * 3;
    const addObject = (num, parts) => {
      offsets[num] = total;
      pushStr(num + ' 0 obj\n');
      for (const part of parts) { if (typeof part === 'string') pushStr(part); else pushBytes(part); }
      pushStr('\nendobj\n');
    };
    const kids = pages.map((_, i) => (3 + i * 3) + ' 0 R').join(' ');
    addObject(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
    addObject(2, ['<< /Type /Pages /Kids [' + kids + '] /Count ' + pages.length + ' >>']);
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const w = Math.max(1, Math.round(p.width)), h = Math.max(1, Math.round(p.height));
      const pageNum = 3 + i * 3, contentNum = pageNum + 1, imgNum = pageNum + 2;
      addObject(pageNum, ['<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h + '] /Resources << /XObject << /Im0 ' + imgNum + ' 0 R >> >> /Contents ' + contentNum + ' 0 R >>']);
      const content = 'q\n' + w + ' 0 0 ' + h + ' 0 0 cm\n/Im0 Do\nQ\n';
      addObject(contentNum, ['<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream']);
      addObject(imgNum, ['<< /Type /XObject /Subtype /Image /Width ' + w + ' /Height ' + h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + (p.bytes.length + 1) + ' >>\nstream\n', p.bytes, '\nendstream']);
    }
    const xrefOffset = total;
    let xref = 'xref\n0 ' + (objectCount + 1) + '\n0000000000 65535 f \n';
    for (let i = 1; i <= objectCount; i++) xref += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
    pushStr(xref);
    pushStr('trailer\n<< /Size ' + (objectCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefOffset + '\n%%EOF\n');
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.length; }
    return out;
  }

  function exportBaseName() {
    let label = String(state.label || 'манга').replace(/\.(cbz|zip)$/i, '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!label) label = 'манга';
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    return 'NovelLingo-манга-' + label + '-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function revealSavedPath(path) {
    if (!IS_TAURI || !path) return;
    TAURI.core.invoke('reveal_path', { path }).catch(() => {});
  }

  function exportScope() {
    if (!els.exportForm) return 'all';
    const checked = els.exportForm.querySelector('input[name="comicExportScope"]:checked');
    return checked ? checked.value : 'all';
  }

  function exportFormat() {
    if (!els.exportForm) return 'cbz';
    const checked = els.exportForm.querySelector('input[name="comicExportFormat"]:checked');
    return checked ? checked.value : 'cbz';
  }

  function updateExportModal() {
    if (!els.exportModal || els.exportModal.hidden) return;
    const scope = exportScope();
    const format = exportFormat();
    const total = state.pages.length;
    const complete = countCompletePages();
    const curIdx = state.index;
    const curSaved = state.pageResults.get(pageResultKey(curIdx, state.lang));
    const curComplete = isPageComplete(curIdx, state.lang);
    const curCount = curSaved ? (curSaved.translated || 0) : 0;
    els.exportSummary.textContent = 'Готово страниц: ' + complete + ' из ' + total + ' · текущая: ' + (curIdx + 1)
      + (curComplete ? (curSaved && curSaved.empty ? ' (текста нет)' : ' (переведена)') : ' (не переведена)');
    if (els.exportAllHint) els.exportAllHint.textContent = '· готово ' + complete + ' из ' + total;
    if (els.exportCurrentHint) els.exportCurrentHint.textContent = curComplete ? '· переведена' : '· ещё не переведена';
    if (els.exportOriginalsRow) els.exportOriginalsRow.hidden = scope === 'current';
    const needTranslate = scope === 'current' ? !curComplete : complete < total;
    if (els.exportTranslateRow) {
      els.exportTranslateRow.hidden = !needTranslate;
      if (els.exportTranslateMissing) els.exportTranslateMissing.disabled = !needTranslate;
    }
    if (els.exportNote) {
      let note = format === 'png'
        ? (scope === 'current' ? 'Текущая страница будет сохранена в «Загрузки» как PNG.' : 'Все страницы будут сохранены в новую папку в «Загрузках».')
        : format === 'cbz'
          ? (scope === 'current' ? 'Текущая страница будет сохранена как CBZ-архив в «Загрузках».' : 'Готовые страницы будут упакованы в CBZ-архив в «Загрузках».')
          : 'PDF-файл будет сохранён в «Загрузках» (JPEG-страницы высокого качества).';
      if (scope === 'all' && complete < total) {
        note += els.exportTranslateMissing && els.exportTranslateMissing.checked
          ? ' Недостающие страницы будут сначала переведены.'
          : ' Будут сохранены только уже переведённые страницы.';
      }
      els.exportNote.textContent = note;
    }
  }

  function openExportModal() {
    if (!els.exportModal || !state.pages.length || state.exporting || state.batchRunning || state.translating) return;
    const form = els.exportForm;
    if (form) {
      const all = form.querySelector('input[name="comicExportScope"][value="all"]');
      const cbz = form.querySelector('input[name="comicExportFormat"][value="cbz"]');
      if (all) all.checked = true;
      if (cbz) cbz.checked = true;
    }
    if (els.exportOriginals) els.exportOriginals.checked = false;
    if (els.exportTranslateMissing) els.exportTranslateMissing.checked = true;
    els.exportModal.hidden = false;
    updateExportModal();
  }

  function closeExportModal() {
    if (els.exportModal) els.exportModal.hidden = true;
  }

  async function performExport(options) {
    if (!state.pages.length || state.exporting) return;
    const { scope, format, includeOriginals, translateMissing } = options;
    const originalIndex = state.index;
    const total = state.pages.length;
    state.exporting = true;
    updateToolbar();
    let finalStatus = '';
    let finalKind = 'success';
    try {
      if (scope === 'current') {
        if (!isPageComplete(state.index, state.lang)) {
          if (!translateMissing) throw new Error('Текущая страница ещё не переведена.');
          setStatus('Перевожу текущую страницу перед сохранением…', '');
          await translatePage();
          if (!isPageComplete(state.index, state.lang)) throw new Error('Не удалось перевести текущую страницу.');
        }
      } else if (translateMissing) {
        const hasMissing = state.pages.some((_, i) => !isPageComplete(i, state.lang));
        if (hasMissing) {
          setStatus('Перевожу недостающие страницы перед сохранением…', '');
          const result = await translateAllPages();
          if (result && result.cancelled) throw new Error('Сохранение отменено.');
        }
      }
      let indices = scope === 'current' ? [originalIndex] : Array.from({ length: total }, (_, i) => i);
      indices = indices.filter((i) => isPageComplete(i, state.lang));
      if (!indices.length) throw new Error('Нет переведённых страниц для сохранения.');
      const skipped = scope === 'all' ? total - indices.length : 0;
      const pdfMode = format === 'pdf';
      const mime = pdfMode ? 'image/jpeg' : 'image/png';
      const quality = pdfMode ? 0.92 : undefined;
      const pagesData = [];
      for (let n = 0; n < indices.length; n++) {
        const idx = indices[n];
        setStatus('Сохраняю страницы: ' + (n + 1) + ' / ' + indices.length + '…', '');
        await loadPage(idx, { auto: false });
        if (state.index !== idx) continue;
        const translated = await bakeCurrentPage(mime, quality);
        let original = null;
        if (scope === 'all' && includeOriginals) original = await bakeOriginalPage(mime, quality);
        pagesData.push({ index: idx, translated, original, width: state.naturalW, height: state.naturalH });
      }
      if (!pagesData.length) throw new Error('Не удалось подготовить страницы для сохранения.');
      const baseName = exportBaseName();
      const pad3 = (n) => String(n).padStart(3, '0');
      const showSaved = (message) => {
        finalStatus = message;
        finalKind = 'success';
        setStatus(message, 'success');
        toast(message + (skipped ? ' · пропущено страниц: ' + skipped : ''), 'success', {
          label: 'Показать', onClick: () => revealSavedPath(savedPath)
        });
      };
      let savedPath = '';
      const bytes = (arr) => bytesToBase64(arr);
      if (scope === 'current') {
        const item = pagesData[0];
        const pageTag = 'стр-' + (item.index + 1);
        if (format === 'png') {
          savedPath = await TAURI.core.invoke('save_export', { content: bytes(item.translated), filename: baseName + '-' + pageTag + '.png', encoding: 'base64' });
        } else if (format === 'cbz') {
          if (!ff || !ff.zipSync) throw new Error('Модуль упаковки ZIP не загружен.');
          const zip = ff.zipSync({ ['page-' + pad3(item.index + 1) + '.png']: [item.translated, { level: 0 }] }, { level: 0 });
          savedPath = await TAURI.core.invoke('save_export', { content: bytes(zip), filename: baseName + '-' + pageTag + '.cbz', encoding: 'base64' });
        } else {
          const pdf = buildPdf([{ bytes: item.translated, width: item.width, height: item.height }]);
          savedPath = await TAURI.core.invoke('save_export', { content: bytes(pdf), filename: baseName + '-' + pageTag + '.pdf', encoding: 'base64' });
        }
        if (!savedPath) throw new Error('Не удалось сохранить файл.');
        showSaved('Сохранено: ' + String(savedPath).split(/[\\/]/).pop());
      } else if (format === 'png') {
        const files = [];
        for (const item of pagesData) {
          files.push({ name: 'page-' + pad3(item.index + 1) + '.png', content: bytes(item.translated) });
          if (item.original) files.push({ name: 'page-' + pad3(item.index + 1) + '-original.png', content: bytes(item.original) });
        }
        savedPath = await TAURI.core.invoke('save_export_folder', { folderName: baseName, files });
        if (!savedPath) throw new Error('Не удалось сохранить папку.');
        showSaved('Сохранено в папку: ' + String(savedPath).split(/[\\/]/).pop() + ' · страниц: ' + pagesData.length);
      } else if (format === 'cbz') {
        if (!ff || !ff.zipSync) throw new Error('Модуль упаковки ZIP не загружен.');
        const entries = {};
        for (const item of pagesData) {
          entries['page-' + pad3(item.index + 1) + '.png'] = [item.translated, { level: 0 }];
          if (item.original) entries['page-' + pad3(item.index + 1) + '-original.png'] = [item.original, { level: 0 }];
        }
        const zip = ff.zipSync(entries, { level: 0 });
        savedPath = await TAURI.core.invoke('save_export', { content: bytes(zip), filename: baseName + '.cbz', encoding: 'base64' });
        if (!savedPath) throw new Error('Не удалось сохранить архив.');
        showSaved('Сохранено: ' + String(savedPath).split(/[\\/]/).pop() + ' · страниц: ' + pagesData.length);
      } else {
        const pdfPages = [];
        for (const item of pagesData) {
          pdfPages.push({ bytes: item.translated, width: item.width, height: item.height });
          if (item.original) pdfPages.push({ bytes: item.original, width: item.width, height: item.height });
        }
        const pdf = buildPdf(pdfPages);
        savedPath = await TAURI.core.invoke('save_export', { content: bytes(pdf), filename: baseName + '.pdf', encoding: 'base64' });
        if (!savedPath) throw new Error('Не удалось сохранить PDF.');
        showSaved('Сохранено: ' + String(savedPath).split(/[\\/]/).pop() + ' · страниц: ' + pdfPages.length);
      }
    } catch (raw) {
      const message = raw && raw.message ? raw.message : String(raw || 'Не удалось сохранить');
      finalStatus = message;
      finalKind = 'error';
      toast(message, 'error');
    } finally {
      if (state.pages.length && state.index !== originalIndex) {
        try { await loadPage(originalIndex, { auto: false }); } catch (_) { /* ignore */ }
      }
      state.exporting = false;
      updateToolbar();
      if (finalStatus) setStatus(finalStatus, finalKind);
    }
  }

  // ---------------------------------------------------------------------------
  // Ручной редактор перевода на странице
  // ---------------------------------------------------------------------------

  function resetEditState() {
    state.editMode = false;
    state.editIndex = -1;
    if (els.cards) els.cards.classList.remove('is-editing');
    if (els.editModal) els.editModal.hidden = true;
  }

  function setEditMode(enabled) {
    const value = Boolean(enabled) && state.pages.length > 0;
    state.editMode = value;
    if (els.cards) els.cards.classList.toggle('is-editing', value);
    if (!value) closeEditModal();
    renderComicCards();
    updateToolbar();
    if (value) {
      toast(state.blocks.length
        ? 'Нажмите на карточку перевода, чтобы изменить текст'
        : 'Сначала переведите страницу — затем карточки можно будет править', 'info');
    }
  }

  function openEditModal(index) {
    const block = state.blocks[index];
    if (!block || !els.editModal) return;
    state.editIndex = index;
    if (els.editSource) els.editSource.value = block.text || '';
    if (els.editTranslation) els.editTranslation.value = state.translations[index] || '';
    if (els.editHint) els.editHint.textContent = 'Текст автоматически переносится и вписывается в пузырь. Ctrl+Enter — сохранить.';
    if (els.editRetranslate) {
      els.editRetranslate.disabled = false;
      const span = els.editRetranslate.querySelector('span');
      if (span) span.textContent = 'Перевести заново';
    }
    els.editModal.hidden = false;
    setTimeout(() => {
      try {
        const target = (els.editTranslation && els.editTranslation.value) ? els.editTranslation : els.editSource;
        if (target) target.focus();
      } catch (_) { /* ignore */ }
    }, 40);
  }

  function closeEditModal() {
    if (els.editModal) els.editModal.hidden = true;
    state.editIndex = -1;
  }

  async function retranslateEdit() {
    if (state.editIndex < 0) return;
    const src = (els.editSource ? els.editSource.value : '').trim();
    if (!src) { toast('Нет исходного текста для перевода', 'info'); return; }
    const btn = els.editRetranslate;
    const span = btn ? btn.querySelector('span') : null;
    const oldLabel = span ? span.textContent : 'Перевести заново';
    if (btn) btn.disabled = true;
    if (span) span.textContent = 'Перевожу…';
    try {
      const sourceLang = state.lang === 'auto' ? 'auto' : state.lang;
      const result = await invokeTranslate(src, sourceLang);
      if (els.editTranslation) els.editTranslation.value = (result && result.text) || '';
      if (els.editHint) {
        els.editHint.textContent = (result && result.detected ? 'Определён язык: ' + result.detected + '. ' : '') + 'Ctrl+Enter — сохранить.';
      }
    } catch (raw) {
      toast('Не удалось перевести: ' + friendlyError(normalizeError(raw)), 'error');
    } finally {
      if (btn) btn.disabled = false;
      if (span) span.textContent = oldLabel;
    }
  }

  function saveEditModal() {
    const idx = state.editIndex;
    if (idx >= 0 && state.blocks[idx]) {
      const newSource = (els.editSource ? els.editSource.value : '').trim();
      const newTranslation = (els.editTranslation ? els.editTranslation.value : '').trim();
      if (newSource) state.blocks[idx].text = newSource;
      state.translations[idx] = newTranslation;
      state.failed.delete(idx);
      if (newTranslation) state.hidden.delete(idx);
      else state.hidden.add(idx);
      state.translatedOnce = true;
      savePageResult();
      renderComicCards();
      setStatus(newTranslation ? 'Перевод изменён' : 'Карточка скрыта — показан оригинал', 'success');
    }
    closeEditModal();
    updateToolbar();
  }

  function updateToolbar() {
    const hasPages = state.pages.length > 0;
    const batch = state.batchRunning;
    const exporting = state.exporting;
    const busy = batch || exporting;
    els.pageLabel.textContent = hasPages ? (state.index + 1) + ' / ' + state.pages.length : '0 / 0';
    els.prevBtn.disabled = !hasPages || state.index <= 0 || busy;
    els.nextBtn.disabled = !hasPages || state.index >= state.pages.length - 1 || busy;
    els.translateBtn.disabled = !hasPages || state.translating || busy;
    const hasAny = state.translations.some((t) => typeof t === 'string' && t);
    els.translateLabel.textContent = state.translating ? 'Перевожу…' : (hasAny ? 'Обновить перевод' : 'Перевести страницу');
    if (els.allBtn) {
      els.allBtn.disabled = !hasPages || exporting || (state.translating && !batch);
      els.allLabel.textContent = batch ? 'Остановить перевод' : 'Перевести всё';
      els.allBtn.title = batch ? 'Остановить пакетный перевод' : 'Перевести все страницы подряд';
      els.allBtn.classList.toggle('is-stopping', batch);
    }
    if (els.saveBtn) {
      els.saveBtn.disabled = !hasPages || busy || state.translating;
    }
    if (els.editBtn) {
      els.editBtn.disabled = !hasPages || busy || state.translating || (!hasAny && !state.blocks.length && !state.editMode);
      els.editBtn.classList.toggle('is-active', state.editMode);
      if (els.editLabel) els.editLabel.textContent = state.editMode ? 'Готово' : 'Править';
      els.editBtn.title = (state.editMode ? 'Выйти из режима редактирования' : 'Редактировать перевод на странице') + ' (Ctrl+E)';
    }
    if (els.langSelect) els.langSelect.disabled = busy;
    if (els.autoChk) els.autoChk.disabled = busy;
    els.originalBtn.classList.toggle('is-active', state.originalShown);
    els.originalBtn.textContent = state.originalShown ? 'Показать перевод' : 'Оригинал';
    els.zoomLabel.textContent = Math.round(state.fitScale * state.zoom * 100) + '%';
  }

  function pageResultKey(index, lang) {
    const page = state.pages[index];
    return (page && page.url ? page.url : ('#' + index)) + '\u0000' + lang;
  }

  function savePageResult() {
    const key = pageResultKey(state.index, state.lang);
    const blocks = state.blocks.slice();
    const translations = state.translations.slice();
    const hidden = Array.from(state.hidden);
    const translated = blocks.filter((_, i) => typeof translations[i] === 'string' && translations[i]).length;
    const empty = blocks.length === 0;
    const allCovered = blocks.every((_, i) => (typeof translations[i] === 'string' && translations[i]) || state.hidden.has(i));
    const complete = state.failed.size === 0 && (empty || allCovered);
    state.pageResults.set(key, { blocks, translations, failed: Array.from(state.failed), hidden, complete, empty, translated });
    if (state.pageResults.size > 300) {
      const oldest = state.pageResults.keys().next().value;
      state.pageResults.delete(oldest);
    }
  }

  function isPageComplete(index, lang) {
    const saved = state.pageResults.get(pageResultKey(index, lang));
    return Boolean(saved && saved.complete);
  }

  function countCompletePages() {
    let count = 0;
    for (let i = 0; i < state.pages.length; i++) if (isPageComplete(i, state.lang)) count += 1;
    return count;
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
    state.hidden = new Set();
    state.originalShown = false;
    state.error = null;
    state.naturalW = 0;
    state.naturalH = 0;
    state.sampleCanvas = null;
    state.sampleCtx = null;
    state.sampleScale = 1;
    state.sampleData = null;
    state.floodMarks = null;
    state.floodStamp = 0;
    state.floodQueue = null;
    resetEditState();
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
    state.hidden = new Set();
    state.originalShown = false;
    state.zoom = 1;
    state.error = null;
    state.sampleCanvas = null;
    state.sampleCtx = null;
    state.sampleScale = 1;
    state.sampleData = null;
    state.floodMarks = null;
    state.floodStamp = 0;
    state.floodQueue = null;
    resetEditState();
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
    const saved = state.pageResults.get(pageResultKey(index, state.lang));
    if (saved && saved.complete) {
      state.blocks = saved.blocks;
      state.translations = saved.translations.slice();
      state.failed = new Set(saved.failed || []);
      state.hidden = new Set(saved.hidden || []);
      state.translatedOnce = true;
      renderComicCards();
      updateToolbar();
      const count = saved.translated || 0;
      if (saved.empty) setStatus('На странице не найден текст', 'error');
      else setStatus('Переведено (из кэша) · ' + count + ' ' + plural(count, ['блок', 'блока', 'блоков']), 'success');
      return;
    }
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
    state.hidden = new Set();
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
          if (token !== state.token) return;
          const prefix = state.batchRunning ? 'Все страницы ' + (state.index + 1) + '/' + state.pages.length + ' · ' : '';
          setStatus(prefix + text, '');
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
        savePageResult();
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
            const prefix = state.batchRunning ? 'Все страницы ' + (state.index + 1) + '/' + state.pages.length + ' · ' : '';
            setStatus(prefix + 'перевожу… ' + done + ' из ' + total, '');
            renderComicCards();
            updateToolbar();
          }
        }
      };
      await Promise.all([worker(), worker()]);
      if (token !== state.token) return;
      state.translating = false;
      state.translatedOnce = true;
      savePageResult();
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

  function stopBatchTranslation() {
    if (!state.batchRunning) return;
    state.batchCancel = true;
    state.token += 1;
    state.translating = false;
    setStatus('Останавливаю пакетный перевод…', '');
    updateToolbar();
  }

  async function translateAllPages() {
    let finalResult = { cancelled: true, done: 0, total: state.pages.length };
    if (!state.pages.length || state.batchRunning || state.translating) return finalResult;
    state.batchRunning = true;
    state.batchCancel = false;
    const batchId = ++state.batchId;
    const total = state.pages.length;
    updateToolbar();
    try {
      for (let i = 0; i < total; i++) {
        if (state.batchId !== batchId || state.batchCancel) break;
        if (isPageComplete(i, state.lang)) continue;
        await loadPage(i, { auto: false });
        if (state.batchId !== batchId || state.batchCancel) break;
        if (i >= state.pages.length) break;
        setStatus('Перевод всех страниц: ' + (i + 1) + ' / ' + total + ' · распознаю…', '');
        await translatePage();
        if (state.batchId !== batchId || state.batchCancel) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    } finally {
      if (state.batchId === batchId) {
        const cancelled = state.batchCancel;
        state.batchRunning = false;
        state.batchCancel = false;
        updateToolbar();
        if (state.pages.length) {
          const done = countCompletePages();
          if (cancelled) {
            setStatus('Пакетный перевод остановлен: готово ' + done + ' из ' + total + ' страниц', '');
            toast('Пакетный перевод остановлен', 'info');
          } else {
            const allDone = done === total;
            setStatus('Готово: переведено страниц ' + done + ' из ' + total, allDone ? 'success' : 'error');
            toast('Перевод всех страниц завершён · ' + done + ' из ' + total, allDone ? 'success' : 'info');
          }
          finalResult = { cancelled, done, total };
        }
      }
    }
    return finalResult;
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
    state.pageResults = new Map();
    state.batchRunning = false;
    state.batchCancel = false;
    state.batchId += 1;
    state.label = label || 'манга';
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
    if (els.allBtn) els.allBtn.addEventListener('click', () => {
      if (state.batchRunning) stopBatchTranslation();
      else translateAllPages();
    });
    if (els.saveBtn) els.saveBtn.addEventListener('click', openExportModal);
    if (els.editBtn) els.editBtn.addEventListener('click', () => setEditMode(!state.editMode));
    if (els.cards) els.cards.addEventListener('click', (event) => {
      if (!state.editMode) return;
      const card = event.target && event.target.closest ? event.target.closest('.comic-card') : null;
      if (!card) return;
      const idx = Number(card.dataset.blockIndex);
      if (Number.isFinite(idx)) openEditModal(idx);
    });
    if (els.editCancel) els.editCancel.addEventListener('click', closeEditModal);
    if (els.editClose) els.editClose.addEventListener('click', closeEditModal);
    if (els.editRetranslate) els.editRetranslate.addEventListener('click', retranslateEdit);
    if (els.editModal) els.editModal.addEventListener('click', (event) => {
      if (event.target === els.editModal) closeEditModal();
    });
    if (els.editForm) {
      els.editForm.addEventListener('submit', (event) => {
        event.preventDefault();
        saveEditModal();
      });
      els.editForm.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault();
          saveEditModal();
        }
      });
    }
    if (els.exportCancel) els.exportCancel.addEventListener('click', closeExportModal);
    if (els.exportClose) els.exportClose.addEventListener('click', closeExportModal);
    if (els.exportModal) els.exportModal.addEventListener('click', (event) => {
      if (event.target === els.exportModal) closeExportModal();
    });
    if (els.exportForm) {
      els.exportForm.addEventListener('change', updateExportModal);
      els.exportForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (state.exporting) return;
        const scope = exportScope();
        const format = exportFormat();
        const includeOriginals = Boolean(els.exportOriginals && els.exportOriginals.checked && scope === 'all');
        const translateMissing = Boolean(els.exportTranslateMissing && els.exportTranslateMissing.checked);
        closeExportModal();
        performExport({ scope, format, includeOriginals, translateMissing });
      });
    }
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
      // В русской раскладке event.key для Ctrl+S / Ctrl+E — «ы»/«у», поэтому
      // ориентируемся на физическую клавишу (event.code), а key — как запасной вариант.
      const isLetter = (letter) => {
        const code = event.code || '';
        if (code === 'Key' + letter.toUpperCase()) return true;
        return String(event.key || '').toLowerCase() === letter.toLowerCase();
      };
      const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
      if (els.editModal && !els.editModal.hidden) {
        if (event.key === 'Escape') { event.preventDefault(); closeEditModal(); }
        else if (event.key === 'Enter' && mod) { event.preventDefault(); saveEditModal(); }
        else if (mod && isLetter('s')) { event.preventDefault(); saveEditModal(); }
        return;
      }
      if (els.exportModal && !els.exportModal.hidden) {
        if (event.key === 'Escape') { event.preventDefault(); closeExportModal(); }
        else if (mod && isLetter('s')) { event.preventDefault(); }
        return;
      }
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (mod && !event.shiftKey && isLetter('s')) {
        event.preventDefault();
        if (!state.batchRunning && !state.exporting && !state.translating) openExportModal();
        return;
      }
      if (mod && !event.shiftKey && isLetter('e')) {
        event.preventDefault();
        if (!typing && els.editBtn && !els.editBtn.disabled) els.editBtn.click();
        return;
      }
      if (typing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === '+' || event.key === '=') { event.preventDefault(); els.zoomInBtn.click(); return; }
      if (event.key === '-' || event.key === '_') { event.preventDefault(); els.zoomOutBtn.click(); return; }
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
