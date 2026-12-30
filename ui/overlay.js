/*
 * NovelLingo — оверлей перевода по экрану.
 * Захватывает готовый снимок экрана из Rust, даёт выделить область,
 * распознаёт текст (Tesseract.js, полностью локально), переводит абзацы
 * и накладывает перевод поверх оригинала.
 */
(function () {
  'use strict';

  const TAURI = window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null;
  const IS_TAURI = Boolean(TAURI);
  const TESS = window.Tesseract || null;
  const PADDLE = window.PaddleOCRKit || null;
  const Glossary = window.NovelGlossary || null;
  const STITCH = window.NovelStitch || null;
  const EPUB = window.NovelEpub || null;
  const TESS_BASE = new URL('tesseract/', window.location.href).href;
  const PADDLE_BASE = new URL('paddle/', window.location.href).href;
  const TARGET = 'ru';
  const LANG_KEY = 'novelingo.screenLang';
  const BILINGUAL_KEY = 'novelingo.bilingual';
  const CHAPTER_MAX_STEPS = 48;
  const CHAPTER_SCROLL_DELAY = 720;
  const ALLOWED_LANGS = ['auto', 'en', 'es', 'zh-CN', 'ja', 'ko'];
  const LANG_BADGE = { en: 'EN', es: 'ES', 'zh-CN': 'ZH', ja: 'JA', ko: 'KO', ru: 'RU' };
  const PASS_FOR_SETTING = { en: 'eng+spa', es: 'eng+spa', 'zh-CN': 'chi_sim', ja: 'jpn', ko: 'kor' };
  const PASS_KIND = { 'eng+spa': 'latin', chi_sim: 'zh-CN', jpn: 'ja', kor: 'ko' };
  const RETRYABLE = new Set(['rate_limit', 'network', 'timeout', 'server', 'parse']);
  const RETRY_BASE = { rate_limit: 2200, timeout: 1100, network: 900, server: 1400, parse: 450 };
  const MAX_ATTEMPTS = 5;
  const MAX_DELAY = 15000;
  const MAX_UPSCALE = 1.6;
  const MAX_OCR_SIDE = 3000;

  const CJK_RANGE_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  const CJK_RANGE_GLOBAL_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  const LATIN_GLOBAL_RE = /[A-Za-z\u00C0-\u024F]/g;
  const LETTER_RE = /\p{L}/gu;

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);
  const els = {
    stage: $('stage'),
    shot: $('shot'),
    cards: $('cards'),
    selBox: $('selBox'),
    hintBar: $('hintBar'),
    hintTitle: $('hintTitle'),
    hintDetail: $('hintDetail'),
    hintChapterBtn: $('hintChapterBtn'),
    toolbar: $('toolbar'),
    bilingualBtn: $('bilingualBtn'),
    liveBtn: $('liveBtn'),
    tbStatus: $('tbStatus'),
    tbSpinner: $('tbSpinner'),
    tbStatusText: $('tbStatusText'),
    tbLangPair: $('tbLangPair'),
    tbLangFrom: $('tbLangFrom'),
    ovLang: $('ovLang'),
    retryBtn: $('retryBtn'),
    originalBtn: $('originalBtn'),
    copyBtn: $('copyBtn'),
    copyOriginalBtn: $('copyOriginalBtn'),
    saveBtn: $('saveBtn'),
    reselectBtn: $('reselectBtn'),
    closeBtn: $('closeBtn'),
    messageBox: $('messageBox'),
    msgIcon: $('msgIcon'),
    msgTitle: $('msgTitle'),
    msgText: $('msgText'),
    msgPrimary: $('msgPrimary'),
    msgSecondary: $('msgSecondary'),
    ovToast: $('ovToast'),
    liveBadge: $('liveBadge'),
    liveBadgeText: $('liveBadgeText'),
    chapterPanel: $('chapterPanel'),
    cpTitle: $('cpTitle'),
    cpSubtitle: $('cpSubtitle'),
    cpProgressFill: $('cpProgressFill'),
    cpSteps: $('cpSteps'),
    cpParagraphs: $('cpParagraphs'),
    cpTranslated: $('cpTranslated'),
    cpModel: $('cpModel'),
    cpPreview: $('cpPreview'),
    cpStopBtn: $('cpStopBtn'),
    cpCopyBtn: $('cpCopyBtn'),
    cpTxtBtn: $('cpTxtBtn'),
    cpEpubBtn: $('cpEpubBtn'),
    cpCloseBtn: $('cpCloseBtn'),
    cpLibraryBtn: $('cpLibraryBtn'),
    cpCancelBtn: $('cpCancelBtn')
  };

  // ---------------------------------------------------------------------------
  // Состояние
  // ---------------------------------------------------------------------------

  const state = {
    sessionId: 0,
    testSeq: 0,
    shotW: 0,
    shotH: 0,
    originX: 0,
    originY: 0,
    scale: 1,
    phase: 'idle',
    language: 'auto',
    selection: null,
    pendingSelection: null,
    drag: null,
    runSeq: 0,
    activeToken: 0,
    passName: '',
    passKind: 'latin',
    ocrSource: 'auto',
    detected: '',
    blocks: [],
    translations: [],
    failed: new Set(),
    batchDone: 0,
    batchTotal: 0,
    cooldownUntil: 0,
    shotCanvas: null,
    shotImageData: null,
    shotCrop: null,
    originalShown: false,
    cardStyle: 'auto',
    cardFont: 'sans',
    paddleEnabled: true,
    requestedLang: 'auto',
    translateSource: 'auto',
    glossary: [],
    historySaved: false,
    hintDefaultHtml: '',
    hintDefaultTitle: '',
    translationCache: new Map(),
    toastTimer: null,
    copyTimer: null,
    copyOriginalTimer: null,
    lastError: null,
    bilingual: false,
    liveWanted: false,
    liveActive: false,
    liveBusy: false,
    liveRect: null,
    liveTimer: null,
    liveErrors: 0,
    chapterArmed: false,
    chapter: null,
    verticalMode: false,
    bubbleMode: false,
    lastOrientation: '',
    livePresentation: false,
    liveCaptureExcluded: false,
    liveBadgeVisible: false,
    liveBadgeTimer: null,
    liveBaseShot: null,
    liveOcrPass: '',
    liveTextKey: '',
    liveCardsStale: false,
    liveFrameSig: ''
  };

  let ocrWorker = null;
  let ocrWorkerLang = '';
  let ocrQueue = Promise.resolve();
  let paddleService = null;
  let paddleInitPromise = null;
  let paddleUnavailable = false;
  let paddleKoService = null;
  let paddleKoInitPromise = null;
  let paddleKoUnavailable = false;

  class CancelledError extends Error {
    constructor() {
      super('cancelled');
      this.cancelled = true;
    }
  }

  // ---------------------------------------------------------------------------
  // Утилиты
  // ---------------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function plural(n, forms) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  function normalizeLanguage(value) {
    return ALLOWED_LANGS.indexOf(value) !== -1 ? value : 'auto';
  }

  function normalizeDetected(value) {
    const v = String(value || '').toLowerCase();
    if (v.indexOf('zh') === 0) return 'zh-CN';
    if (v.indexOf('en') === 0) return 'en';
    if (v.indexOf('es') === 0) return 'es';
    if (v.indexOf('ja') === 0) return 'ja';
    if (v.indexOf('ko') === 0) return 'ko';
    if (v.indexOf('ru') === 0) return 'ru';
    return '';
  }

  function countHangul(text) {
    const match = String(text || '').match(/[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/g);
    return match ? match.length : 0;
  }

  function countLetters(text) {
    const match = String(text || '').match(LETTER_RE);
    return match ? match.length : 0;
  }

  function countMeaningful(text) {
    const match = String(text || '').match(/[\p{L}\p{N}]/gu);
    return match ? match.length : 0;
  }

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
    const latin = (value.match(LATIN_GLOBAL_RE) || []).length;
    const cjk = (value.match(CJK_RANGE_GLOBAL_RE) || []).length;
    const hangul = countHangul(value);
    return { latin, cjk, hangul, total: latin + cjk + hangul };
  }

  function guessLatinLanguage(text) {
    const value = String(text || '');
    if (/[ñÑ¿¡]/.test(value) || /(?:^|\s)(?:el|la|los|las|del|que|una|por|para|con|como|pero|más|está|eran|fue|solo|cuando|donde|entre|desde|hasta)(?=\s|$)/i.test(value)) {
      return 'es';
    }
    return 'en';
  }

  function isCancelled(error) {
    return Boolean(error && error.cancelled === true);
  }

  function normalizeError(raw) {
    if (isCancelled(raw)) return { code: 'cancelled', message: 'Отменено', retryAfterMs: null };
    if (raw && typeof raw === 'object') {
      return {
        code: typeof raw.code === 'string' ? raw.code : 'unknown',
        message: typeof raw.message === 'string' ? raw.message : '',
        retryAfterMs: typeof raw.retryAfterMs === 'number' && raw.retryAfterMs > 0 ? raw.retryAfterMs : null
      };
    }
    const text = String(raw == null ? '' : raw);
    if (text.trim().charAt(0) === '{') {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && typeof parsed.code === 'string') return normalizeError(parsed);
      } catch (_) { /* ignore */ }
    }
    if (/429|too many|rate limit|много запросов/i.test(text)) return { code: 'rate_limit', message: text, retryAfterMs: null };
    if (/network|fetch|failed|соединен|сети/i.test(text)) return { code: 'network', message: text, retryAfterMs: null };
    return { code: 'unknown', message: text, retryAfterMs: null };
  }

  function friendlyError(error) {
    const code = error && error.code;
    if (code === 'rate_limit') return 'Сервис перевода временно ограничил частоту запросов. Подождите пару секунд и нажмите «Повторить» — готовые абзацы останутся на месте.';
    if (code === 'network') return 'Нет соединения с сервисом перевода. Проверьте интернет и попробуйте ещё раз.';
    if (code === 'timeout') return 'Сервис перевода отвечает слишком долго. Попробуйте ещё раз через несколько секунд.';
    if (code === 'server') return 'Сервис перевода временно недоступен. Попробуйте ещё раз через минуту.';
    if (code === 'parse') return 'Сервис перевода вернул неожиданный ответ. Попробуйте ещё раз.';
    return (error && error.message) ? error.message : 'Не удалось перевести текст. Попробуйте ещё раз.';
  }

  function truncate(text, limit) {
    const value = String(text || '');
    return value.length > limit ? value.slice(0, limit - 1).trimEnd() + '…' : value;
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ---------------------------------------------------------------------------
  // Связь с окном приложения и переводом
  // ---------------------------------------------------------------------------

  async function invoke(command, args) {
    if (!IS_TAURI) throw { code: 'not_tauri', message: 'Команда доступна только в настольном приложении.' };
    return TAURI.core.invoke(command, args);
  }

  function closeOverlayWindow() {
    // Останавливаем фоновые циклы, иначе субтитры или сбор главы вернут оверлей
    // на экран после закрытия.
    stopLive();
    clearTimeout(state.liveTimer);
    state.liveTimer = null;
    if (state.chapter) {
      state.chapter.cancelled = true;
      state.activeToken = ++state.runSeq;
    }
    if (IS_TAURI) {
      invoke('close_overlay').catch(() => {});
    } else {
      document.body.classList.add('is-test-closed');
      backToSelect(true);
      showTestToast('Закрытие оверлея доступно в приложении');
    }
  }

  function parseBrowserTranslation(data) {
    // Явно указанный язык: ["Перевод"]. Автоопределение: [["Перевод","en"]].
    if (typeof data === 'string') return { text: data, detected: '' };
    if (Array.isArray(data) && data.length > 0 && typeof data[0] === 'string') {
      return { text: data.filter((item) => typeof item === 'string').join(''), detected: '' };
    }
    const first = Array.isArray(data) ? data[0] : null;
    if (!Array.isArray(first) || first.length === 0) throw { code: 'parse', message: 'Сервис вернул пустой ответ.' };
    if (Array.isArray(first[0])) {
      let text = '';
      let detected = '';
      let found = false;
      for (const segment of first) {
        if (Array.isArray(segment)) {
          if (typeof segment[0] === 'string') { text += segment[0]; found = true; }
          if (!detected && typeof segment[1] === 'string') detected = segment[1];
        } else if (typeof segment === 'string') {
          text += segment;
          found = true;
        }
      }
      if (!found) throw { code: 'parse', message: 'Сервис вернул пустой ответ.' };
      return { text, detected };
    }
    if (typeof first[0] !== 'string') throw { code: 'parse', message: 'Сервис вернул неожиданный ответ.' };
    return { text: first[0], detected: typeof first[1] === 'string' ? first[1] : '' };
  }

  async function browserTranslate(text, source, target) {
    let response;
    try {
      response = await fetch('https://clients5.google.com/translate_a/t?client=dict-chrome-ex', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({ q: text, sl: source, tl: target }).toString()
      });
    } catch (_) {
      throw { code: 'network', message: 'Нет соединения с сервисом перевода.' };
    }
    if (response.status === 429) {
      const header = Number(response.headers.get('retry-after'));
      throw { code: 'rate_limit', message: 'Слишком много запросов.', retryAfterMs: Number.isFinite(header) && header > 0 ? header * 1000 : null };
    }
    if (response.status === 408 || response.status === 504) throw { code: 'timeout', message: 'Сервис не ответил вовремя.' };
    if (response.status >= 500) throw { code: 'server', message: 'Сервис временно недоступен.' };
    if (!response.ok) throw { code: 'http', message: 'Сервис перевода вернул ошибку (' + response.status + ').' };
    let data;
    try { data = await response.json(); } catch (_) { throw { code: 'parse', message: 'Сервис вернул неожиданный ответ.' }; }
    return parseBrowserTranslation(data);
  }

  async function requestTranslation(text, source, target) {
    if (IS_TAURI) return TAURI.core.invoke('translate_chunk', { text, source, target });
    return browserTranslate(text, source, target);
  }

  function cacheKey(text, source) {
    return source + '\u0000' + text;
  }

  function getCachedTranslation(text, source) {
    return state.translationCache.get(cacheKey(text, source)) || null;
  }

  function setCachedTranslation(text, source, value) {
    if (state.translationCache.size >= 600) {
      const oldest = state.translationCache.keys().next().value;
      state.translationCache.delete(oldest);
    }
    state.translationCache.set(cacheKey(text, source), value);
  }

  function ensureActive(token) {
    if (token !== state.activeToken) throw new CancelledError();
  }

  function sleep(ms, token) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (token !== state.activeToken) { reject(new CancelledError()); return; }
        if (Date.now() - started >= ms) { resolve(); return; }
        setTimeout(tick, Math.min(70, Math.max(10, ms - (Date.now() - started))));
      };
      tick();
    });
  }

  async function translateWithRetry(text, source, token) {
    const cached = getCachedTranslation(text, source);
    if (cached) return cached;

    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      ensureActive(token);
      const wait = state.cooldownUntil - Date.now();
      if (wait > 0) await sleep(wait + 20, token);
      ensureActive(token);

      try {
        const response = await requestTranslation(text, source, TARGET);
        ensureActive(token);
        if (!response || typeof response.text !== 'string') {
          throw { code: 'parse', message: 'Сервис перевода вернул пустой ответ.' };
        }
        const result = { text: response.text, detected: typeof response.detected === 'string' ? response.detected : '' };
        setCachedTranslation(text, source, result);
        return result;
      } catch (raw) {
        if (isCancelled(raw)) throw raw;
        ensureActive(token);
        const error = normalizeError(raw);
        lastError = error;
        if (!RETRYABLE.has(error.code) || attempt === MAX_ATTEMPTS - 1) throw error;
        const base = RETRY_BASE[error.code] || 800;
        let delay = error.retryAfterMs && error.retryAfterMs > 0 ? error.retryAfterMs : base * Math.pow(1.85, attempt);
        delay = Math.min(delay, MAX_DELAY) + Math.random() * 280;
        if (error.code === 'rate_limit') state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + delay);
        await sleep(delay, token);
      }
    }
    throw lastError || { code: 'unknown', message: 'Не удалось перевести фрагмент.' };
  }

  // ---------------------------------------------------------------------------
  // Интерфейс: подсказки, панель, сообщения
  // ---------------------------------------------------------------------------

  function showHint(visible) {
    els.hintBar.hidden = !visible;
  }

  function showToolbar(visible) {
    els.toolbar.hidden = !visible;
  }

  function setSpinner(visible) {
    els.tbSpinner.hidden = !visible;
  }

  function setStatus(text, kind) {
    els.tbStatusText.textContent = text;
    els.tbStatus.dataset.kind = kind || '';
  }

  function setLangPair(code) {
    const badge = LANG_BADGE[code];
    if (!badge) { els.tbLangPair.hidden = true; return; }
    els.tbLangFrom.textContent = badge;
    els.tbLangPair.hidden = false;
  }

  function showActions(options) {
    const opts = options || {};
    els.originalBtn.hidden = !opts.original;
    els.copyBtn.hidden = !opts.copy;
    els.copyOriginalBtn.hidden = !opts.copyOriginal;
    els.saveBtn.hidden = !opts.save;
    els.reselectBtn.hidden = !opts.reselect;
    els.retryBtn.hidden = !opts.retry;
    const hasContent = state.blocks.length > 0;
    const liveAllowed = state.liveActive || state.liveWanted || state.phase === 'done';
    if (els.bilingualBtn) {
      els.bilingualBtn.hidden = !hasContent;
      els.bilingualBtn.classList.toggle('is-active', state.bilingual);
      els.bilingualBtn.title = state.bilingual ? 'Обычный режим: только перевод' : 'Двуязычный режим: перевод и оригинал';
    }
    if (els.liveBtn) {
      els.liveBtn.hidden = !(liveAllowed && (hasContent || state.liveActive));
      updateLiveButton();
    }
  }

  function showMessage(options) {
    const opts = options || {};
    els.messageBox.hidden = false;
    els.messageBox.dataset.kind = opts.kind || 'info';
    els.msgIcon.innerHTML = '<svg class="icon"><use href="#' + (opts.icon || 'i-info') + '"/></svg>';
    els.msgTitle.textContent = opts.title || '';
    els.msgText.textContent = opts.text || '';
    if (opts.primary && opts.primary.label) {
      els.msgPrimary.hidden = false;
      els.msgPrimary.textContent = opts.primary.label;
      els.msgPrimary.onclick = opts.primary.onClick || null;
    } else {
      els.msgPrimary.hidden = true;
      els.msgPrimary.onclick = null;
    }
    if (opts.secondary && opts.secondary.label) {
      els.msgSecondary.hidden = false;
      els.msgSecondary.textContent = opts.secondary.label;
      els.msgSecondary.onclick = opts.secondary.onClick || null;
    } else {
      els.msgSecondary.hidden = true;
      els.msgSecondary.onclick = null;
    }
  }

  function hideMessage() {
    els.messageBox.hidden = true;
  }

  function showTestToast(text, isError) {
    clearTimeout(state.toastTimer);
    els.ovToast.textContent = text;
    els.ovToast.dataset.type = isError ? 'error' : 'info';
    els.ovToast.hidden = false;
    state.toastTimer = setTimeout(() => { els.ovToast.hidden = true; }, 2600);
  }

  function hideToast() {
    clearTimeout(state.toastTimer);
    els.ovToast.hidden = true;
  }

  function updateOriginalButton() {
    const shown = state.originalShown;
    els.originalBtn.classList.toggle('is-original', shown);
    const label = shown ? 'Показать перевод' : 'Показать оригинал';
    els.originalBtn.title = label;
    els.originalBtn.setAttribute('aria-label', label);
  }

  function toggleOriginal() {
    if (!state.blocks.length) return;
    state.originalShown = !state.originalShown;
    document.body.classList.toggle('show-original', state.originalShown);
    updateOriginalButton();
  }

  function restoreHintDetail() {
    if (els.hintDetail && state.hintDefaultHtml) els.hintDetail.innerHTML = state.hintDefaultHtml;
  }

  function setHintForChapter(armed) {
    if (!els.hintTitle || !els.hintDetail) return;
    state.chapterArmed = Boolean(armed);
    const iconUse = els.hintBar.querySelector('.hint-icon use');
    if (state.chapterArmed) {
      els.hintTitle.textContent = 'Выделите область главы';
      els.hintDetail.innerHTML = 'Протяните рамку — программа сама прокрутит страницу и склеит абзацы · <kbd>Esc</kbd> — отмена';
      if (iconUse) iconUse.setAttribute('href', '#i-layers');
      els.hintBar.classList.add('is-chapter');
      if (els.hintChapterBtn) els.hintChapterBtn.hidden = true;
    } else {
      els.hintTitle.textContent = state.hintDefaultTitle || 'Выделите текст на экране';
      restoreHintDetail();
      if (iconUse) iconUse.setAttribute('href', '#i-crop');
      els.hintBar.classList.remove('is-chapter');
      if (els.hintChapterBtn) els.hintChapterBtn.hidden = false;
    }
  }

  function resetUiToSelect() {
    document.body.classList.remove('show-original');
    state.originalShown = false;
    updateOriginalButton();
    hideMessage();
    hideToast();
    clearCards();
    els.toolbar.hidden = true;
    els.hintBar.hidden = false;
    els.selBox.hidden = true;
    els.ovLang.disabled = false;
    els.copyBtn.classList.remove('is-copied');
    els.copyOriginalBtn.classList.remove('is-copied');
    clearTimeout(state.copyTimer);
    clearTimeout(state.copyOriginalTimer);
    setHintForChapter(false);
  }

  // ---------------------------------------------------------------------------
  // Сцена и сессия захвата
  // ---------------------------------------------------------------------------

  function updateStageScale() {
    if (!state.shotW || !state.shotH) return;
    const vw = window.innerWidth || state.shotW;
    const vh = window.innerHeight || state.shotH;
    const scale = Math.min(vw / state.shotW, vh / state.shotH);
    state.scale = scale;
    els.stage.style.width = state.shotW + 'px';
    els.stage.style.height = state.shotH + 'px';
    els.stage.style.transform = 'scale(' + scale + ')';
  }

  async function applySession(session) {
    if (!session) return;
    if (state.chapter) state.chapter.cancelled = true;
    state.chapter = null;
    stopLive();
    state.chapterArmed = false;
    document.body.classList.remove('live-mode', 'chapter-mode');
    showChapterPanel(false);
    state.runSeq += 1;
    state.activeToken = state.runSeq;
    state.sessionId = session.id;
    state.shotW = session.width;
    state.shotH = session.height;
    state.originX = session.x || 0;
    state.originY = session.y || 0;
    state.phase = 'loading';
    document.body.dataset.phase = 'loading';
    state.selection = null;
    state.pendingSelection = null;
    state.drag = null;
    state.blocks = [];
    state.translations = [];
    state.failed = new Set();
    state.detected = '';
    state.passName = '';
    state.passKind = 'latin';
    state.ocrSource = 'auto';
    state.lastError = null;
    try {
      const savedLang = localStorage.getItem(LANG_KEY);
      if (savedLang !== null) {
        state.language = normalizeLanguage(savedLang);
        els.ovLang.value = state.language;
      }
      state.cardStyle = localStorage.getItem('novelingo.cardStyle') === 'glass' ? 'glass' : 'auto';
      state.cardFont = localStorage.getItem('novelingo.cardFont') === 'serif' ? 'serif' : 'sans';
      state.paddleEnabled = localStorage.getItem('novelingo.paddleOcr') !== '0';
      state.bilingual = localStorage.getItem(BILINGUAL_KEY) === '1';
    } catch (_) { /* ignore */ }
    state.glossary = [];
    state.historySaved = false;
    state.shotImageData = null;
    state.shotCanvas = null;
    state.shotCrop = null;
    state.liveBaseShot = null;
    state.liveOcrPass = '';
    state.liveTextKey = '';
    state.liveCardsStale = false;
    state.liveFrameSig = '';
    els.toolbar.hidden = true;
    els.hintBar.hidden = true;
    els.selBox.hidden = true;
    hideMessage();
    hideToast();
    clearCards();

    els.shot.src = session.dataUrl;
    try {
      if (els.shot.decode) await els.shot.decode();
    } catch (_) { /* обработка ниже */ }

    if (state.sessionId !== session.id) return;

    updateStageScale();

    try {
      const canvas = document.createElement('canvas');
      canvas.width = state.shotW;
      canvas.height = state.shotH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(els.shot, 0, 0, state.shotW, state.shotH);
      state.shotCanvas = canvas;
      state.shotImageData = ctx.getImageData(0, 0, state.shotW, state.shotH);
    } catch (_) {
      state.shotCanvas = null;
      state.shotImageData = null;
    }

    if (state.sessionId !== session.id) return;
    state.phase = 'select';
    state.selection = null;
    state.pendingSelection = null;
    state.liveWanted = Boolean(session.live);
    document.body.dataset.phase = 'select';
    resetUiToSelect();
    if (session.chapter) setHintForChapter(true);
    updateLiveButton();
    window.focus();

    // Полноэкранный режим и «Повторить последнюю область» приходят с готовым
    // прямоугольником — сразу запускаем распознавание без ручного выделения.
    const auto = session.autoRect;
    if (auto && auto.w >= 8 && auto.h >= 8) {
      const rect = {
        x: clamp(Math.round(auto.x), 0, state.shotW - 1),
        y: clamp(Math.round(auto.y), 0, state.shotH - 1),
        w: 0,
        h: 0
      };
      rect.w = Math.min(Math.round(auto.w), state.shotW - rect.x);
      rect.h = Math.min(Math.round(auto.h), state.shotH - rect.y);
      if (rect.w >= 8 && rect.h >= 8) {
        els.selBox.hidden = false;
        setSelectionBox(rect);
        setTimeout(() => {
          if (state.sessionId === session.id && state.phase === 'select') {
            startProcessing(rect, { liveWanted: Boolean(session.live) });
          }
        }, 30);
      }
    }
  }

  async function pullSession() {
    if (!IS_TAURI) return;
    // Во время сбора главы и субтитров оверлей сам управляет обновлением снимка:
    // события фокуса не должны сбрасывать текущий процесс новой сессией.
    if (state.chapter && !state.chapter.cancelled && state.chapter.phase !== 'done') return;
    if (state.liveActive) return;
    let session = null;
    try { session = await invoke('get_capture_session'); } catch (_) { return; }
    if (session && session.id !== state.sessionId) applySession(session);
  }

  // ---------------------------------------------------------------------------
  // Выделение области
  // ---------------------------------------------------------------------------

  function stagePoint(event) {
    return {
      x: clamp(event.clientX / state.scale, 0, state.shotW),
      y: clamp(event.clientY / state.scale, 0, state.shotH)
    };
  }

  function normalizeDrag(drag) {
    const x = Math.min(drag.x0, drag.x1);
    const y = Math.min(drag.y0, drag.y1);
    return {
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(Math.abs(drag.x1 - drag.x0)),
      h: Math.round(Math.abs(drag.y1 - drag.y0))
    };
  }

  function setSelectionBox(rect) {
    els.selBox.style.left = rect.x + 'px';
    els.selBox.style.top = rect.y + 'px';
    els.selBox.style.width = Math.max(0, rect.w) + 'px';
    els.selBox.style.height = Math.max(0, rect.h) + 'px';
  }

  function updateDragHint(rect) {
    if (!els.hintDetail) return;
    els.hintDetail.textContent = 'Выделено ' + rect.w + ' × ' + rect.h + ' px · отпустите мышь';
  }

  function onPointerDown(event) {
    if (state.phase !== 'select' || event.button !== 0) return;
    const p = stagePoint(event);
    state.drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, pointerId: event.pointerId };
    try { els.stage.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    els.selBox.hidden = false;
    const rect = { x: p.x, y: p.y, w: 0, h: 0 };
    setSelectionBox(rect);
    updateDragHint(normalizeDrag(state.drag));
    event.preventDefault();
  }

  function onPointerMove(event) {
    if (!state.drag || event.pointerId !== state.drag.pointerId) return;
    const p = stagePoint(event);
    state.drag.x1 = p.x;
    state.drag.y1 = p.y;
    const rect = normalizeDrag(state.drag);
    setSelectionBox(rect);
    updateDragHint(rect);
    event.preventDefault();
  }

  function onPointerUp(event) {
    if (!state.drag || event.pointerId !== state.drag.pointerId) return;
    const p = stagePoint(event);
    const drag = state.drag;
    drag.x1 = p.x;
    drag.y1 = p.y;
    state.drag = null;
    try { els.stage.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    const rect = normalizeDrag(drag);
    if (rect.w < 8 || rect.h < 8) {
      els.selBox.hidden = true;
      restoreHintDetail();
      return;
    }
    if (state.chapterArmed) startChapterCapture(rect);
    else startProcessing(rect, { liveWanted: state.liveWanted });
    event.preventDefault();
  }

  function onPointerCancel() {
    state.drag = null;
    if (state.phase === 'select') {
      els.selBox.hidden = true;
      restoreHintDetail();
    }
  }

  // ---------------------------------------------------------------------------
  // OCR: подготовка изображения
  // ---------------------------------------------------------------------------

  function sampleLuminance(crop) {
    const data = state.shotImageData;
    if (!data) return 245;
    // В live-режиме в памяти только вырезанная область кадра, а координаты
    // блока остаются в системе координат всего снимка.
    const off = state.shotCrop || { x: 0, y: 0 };
    const width = data.width;
    const height = data.height;
    const left = Math.max(0, Math.floor(crop.x - off.x));
    const top = Math.max(0, Math.floor(crop.y - off.y));
    const right = Math.min(width, Math.ceil(crop.x + crop.w - off.x));
    const bottom = Math.min(height, Math.ceil(crop.y + crop.h - off.y));
    if (right <= left || bottom <= top) return 245;
    const step = Math.max(3, Math.floor(Math.min(right - left, bottom - top) / 36));
    let sum = 0;
    let count = 0;
    const img = data.data;
    for (let y = top; y < bottom; y += step) {
      for (let x = left; x < right; x += step) {
        const idx = (y * width + x) * 4;
        sum += 0.299 * img[idx] + 0.587 * img[idx + 1] + 0.114 * img[idx + 2];
        count++;
      }
    }
    return count ? sum / count : 245;
  }

  function prepareOcrJob(rect) {
    const padShot = 4;
    const x1 = clamp(Math.floor(rect.x - padShot), 0, state.shotW - 1);
    const y1 = clamp(Math.floor(rect.y - padShot), 0, state.shotH - 1);
    const x2 = clamp(Math.ceil(rect.x + rect.w + padShot), 1, state.shotW);
    const y2 = clamp(Math.ceil(rect.y + rect.h + padShot), 1, state.shotH);
    const crop = { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };

    // Для live-субтитров снимок — только область субтитров; пересчитываем
    // исходный прямоугольник в координаты этого фрагмента.
    const off = state.shotCrop || { x: 0, y: 0 };
    const imgW = (els.shot && els.shot.naturalWidth) || state.shotW;
    const imgH = (els.shot && els.shot.naturalHeight) || state.shotH;
    const sx = clamp(Math.floor(crop.x - off.x), 0, Math.max(0, imgW - 1));
    const sy = clamp(Math.floor(crop.y - off.y), 0, Math.max(0, imgH - 1));
    const sw = clamp(Math.ceil(crop.x + crop.w - off.x) - sx, 1, imgW - sx);
    const sh = clamp(Math.ceil(crop.y + crop.h - off.y) - sy, 1, imgH - sy);

    const maxSide = Math.max(sw, sh);
    const live = state.liveActive;
    const upscale = Math.max(
      0.62,
      Math.min(live ? 1.25 : MAX_UPSCALE, (live ? 1800 : MAX_OCR_SIDE) / Math.max(1, maxSide))
    );
    const dw = Math.max(1, Math.round(sw * upscale));
    const dh = Math.max(1, Math.round(sh * upscale));
    const pad = 18;
    const canvas = document.createElement('canvas');
    canvas.width = dw + pad * 2;
    canvas.height = dh + pad * 2;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = live ? 'low' : 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(els.shot, sx, sy, sw, sh, pad, pad, dw, dh);

    const luminance = sampleLuminance(crop);
    const dark = luminance < 118;
    if (dark) {
      // Tesseract лучше читает тёмный текст на светлом фоне — инвертируем область.
      try {
        const image = ctx.getImageData(pad, pad, dw, dh);
        const d = image.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = 255 - d[i];
          d[i + 1] = 255 - d[i + 1];
          d[i + 2] = 255 - d[i + 2];
        }
        ctx.putImageData(image, pad, pad);
      } catch (_) { /* ignore */ }
    }

    return {
      canvas,
      crop,
      scale: upscale,
      pad,
      dw,
      dh,
      dark,
      lang: state.language,
      rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
    };
  }

  // ---------------------------------------------------------------------------
  // OCR: Tesseract и разбор TSV
  // ---------------------------------------------------------------------------

  async function ensureOcrWorker(lang) {
    if (!TESS) throw new Error('Модуль распознавания текста не загружен.');
    if (!ocrWorker) {
      ocrWorker = await TESS.createWorker(lang, 1, {
        workerPath: TESS_BASE + 'worker.min.js',
        corePath: TESS_BASE + 'core/tesseract-core-simd-lstm.wasm.js',
        langPath: TESS_BASE + 'lang',
        gzip: true,
        cacheMethod: 'none',
        workerBlobURL: true,
        logger: () => {},
        errorHandler: (error) => { console.warn('Tesseract:', error); }
      });
      ocrWorkerLang = lang;
      return ocrWorker;
    }
    if (ocrWorkerLang !== lang) {
      await ocrWorker.reinitialize(lang, 1);
      ocrWorkerLang = lang;
    }
    return ocrWorker;
  }

  function resetOcrWorker() {
    const worker = ocrWorker;
    ocrWorker = null;
    ocrWorkerLang = '';
    if (worker) {
      try { Promise.resolve(worker.terminate()).catch(() => {}); } catch (_) { /* ignore */ }
    }
  }

  async function runTesseract(canvas, pass) {
    const worker = await ensureOcrWorker(pass);
    await worker.setParameters({
      tessedit_pageseg_mode: '3',
      preserve_interword_spaces: '1'
    });
    const response = await worker.recognize(canvas, {}, { text: true, tsv: true, blocks: false, hocr: false });
    const data = response && response.data ? response.data : {};
    return { tsv: data.tsv || '', confidence: Number(data.confidence) || 0 };
  }

  function parseTsvLines(tsv, pass, job) {
    const rows = String(tsv || '').split(/\r?\n/);
    const lineMap = new Map();
    const words = [];

    for (const row of rows) {
      const cols = row.split('\t');
      if (cols.length < 12) continue;
      const level = cols[0];
      if (level === '4') {
        const key = cols[2] + '/' + cols[3] + '/' + cols[4];
        if (!lineMap.has(key)) {
          lineMap.set(key, { x: +cols[6], y: +cols[7], w: +cols[8], h: +cols[9], words: [] });
        }
      } else if (level === '5') {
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

    const isCjk = pass !== 'eng+spa';
    const lines = [];

    const pushCluster = (cluster) => {
      if (!cluster.length) return;
      // Tesseract иногда «приклеивает» к первому слову строки соседнюю строку
      // (например, маленький заголовок главы над названием). Подрезаем такие
      // выбросы по высоте, выравнивая слово по нижнему краю.
      const sortedHeights = cluster.map((w) => w.h).sort((a, b) => a - b);
      const medianHeight = sortedHeights[Math.floor(sortedHeights.length / 2)] || 0;
      const geometry = cluster.map((word) => {
        let wy = word.y;
        let wh = word.h;
        if (medianHeight > 0 && wh > medianHeight * 1.45) {
          const bottom = wy + wh;
          wh = medianHeight;
          wy = bottom - wh;
        }
        return { x: word.x, y: wy, w: word.w, h: wh };
      });
      let text = cluster.map((w) => w.text).join(' ');
      const conf = cluster.reduce((sum, w) => sum + w.conf, 0) / cluster.length;
      text = isCjk ? cleanCjkText(text) : text.replace(/\s+/g, ' ').trim();
      if (!text || conf < 22) return;

      const wx = Math.min.apply(null, geometry.map((g) => g.x));
      const wy = Math.min.apply(null, geometry.map((g) => g.y));
      const wr = Math.max.apply(null, geometry.map((g) => g.x + g.w));
      const wb = Math.max.apply(null, geometry.map((g) => g.y + g.h));
      const x = job.crop.x + (wx - job.pad) / job.scale;
      const y = job.crop.y + (wy - job.pad) / job.scale;
      const w = (wr - wx) / job.scale;
      const h = (wb - wy) / job.scale;
      if (h < 4 || w < 4) return;
      if (countMeaningful(text) === 0) return;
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
          const maxHeight = Math.max(prev.h, word.h, 1);
          // Большой горизонтальный разрыв — это соседняя колонка или элемент
          // интерфейса, а не продолжение той же строки.
          if (gap > maxHeight * 2.8) {
            pushCluster(cluster);
            cluster = [];
          }
        }
        cluster.push(word);
      }
      pushCluster(cluster);
    }
    return lines;
  }

  function evaluatePass(data, pass, job) {
    const lines = parseTsvLines(data.tsv, pass, job);
    const text = lines.map((l) => l.text).join(' ');
    const stats = scriptStats(text);
    const expectCjk = pass !== 'eng+spa' && pass !== 'kor';
    const purity = stats.total > 0
      ? (pass === 'kor' ? stats.hangul / stats.total : (expectCjk ? stats.cjk / stats.total : stats.latin / stats.total))
      : 0;
    const confidence = Number(data.confidence) || 0;
    const score = confidence * (0.35 + 0.65 * purity);
    return {
      pass,
      kind: PASS_KIND[pass] || 'latin',
      lines,
      stats,
      purity,
      confidence,
      score,
      translateSource: pass === 'eng+spa' ? 'auto' : (pass === 'kor' ? 'ko' : (PASS_KIND[pass] || 'auto')),
      blocks: []
    };
  }

  function isLatinStrong(evaluation) {
    return evaluation.lines.length > 0
      && evaluation.confidence >= 76
      && evaluation.purity >= 0.72
      && evaluation.stats.latin >= 8;
  }

  // В live-режиме нельзя тратить секунды на перебор корейского, китайского и
  // японского проходов из-за одной шумной строки субтитров: латиница с
  // приемлемой уверенностью принимается сразу.
  function isLatinUsable(evaluation) {
    return evaluation.lines.length > 0
      && evaluation.confidence >= 55
      && evaluation.purity >= 0.72
      && evaluation.stats.latin >= 5;
  }

  // Японский текст легко узнать по высокой уверенности и заметной доле каны.
  // Если проход jpn уже дал такой результат, проход chi_sim можно не делать.
  function isJapaneseStrong(evaluation) {
    if (!evaluation.lines.length || evaluation.confidence < 80 || evaluation.purity < 0.78) return false;
    const text = evaluation.lines.map((line) => line.text).join('');
    const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
    const cjk = evaluation.stats.cjk;
    if (!cjk) return false;
    return kana >= Math.max(2, cjk * 0.12);
  }

  // ---------------------------------------------------------------------------
  // OCR: PaddleOCR (ONNX) для китайского, японского и вертикального текста
  // ---------------------------------------------------------------------------

  async function ensurePaddleService() {
    if (!PADDLE) throw new Error('Модуль PaddleOCR не загружен.');
    if (paddleService) return paddleService;
    if (!paddleInitPromise) {
      paddleInitPromise = (async () => {
        const kit = PADDLE;
        kit.ort.env.wasm.wasmPaths = PADDLE_BASE;
        kit.ort.env.wasm.numThreads = 1;
        kit.ort.env.wasm.proxy = false;
        const getBuffer = async (name) => {
          const response = await fetch(PADDLE_BASE + name);
          if (!response.ok) throw new Error('Не удалось загрузить ' + name + ' (' + response.status + ')');
          return response.arrayBuffer();
        };
        const [det, rec, dictResponse] = await Promise.all([
          getBuffer('models/det.onnx'),
          getBuffer('models/rec_ch.onnx'),
          fetch(PADDLE_BASE + 'models/ppocrv5_ch_dict.txt')
        ]);
        if (!dictResponse.ok) throw new Error('Не удалось загрузить словарь PaddleOCR.');
        const dictText = await dictResponse.text();
        return kit.PaddleOcrService.createInstance({
          ort: kit.ort,
          modelPreset: 'PP-OCRv5_mobile',
          detection: { modelBuffer: det },
          recognition: {
            modelBuffer: rec,
            charactersDictionary: kit.parseRecognitionDictionary(dictText)
          }
        });
      })();
    }
    try {
      paddleService = await paddleInitPromise;
      return paddleService;
    } catch (error) {
      paddleInitPromise = null;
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

  function buildPaddleLines(results, job, rotated) {
    const lines = [];
    const originalCanvasW = job.canvas.width;
    for (const item of results || []) {
      const box = item && item.box;
      if (!box) continue;
      const text = cleanCjkText(String(item.text || '').replace(/\s+/g, ' ').trim());
      if (!text) continue;
      const conf = clamp(Number(item.confidence) || 0, 0, 1) * 100;
      if (conf < 26) continue;
      const bx = Number(box.x) || 0;
      const by = Number(box.y) || 0;
      const bw = Number(box.width != null ? box.width : box.w) || 0;
      const bh = Number(box.height != null ? box.height : box.h) || 0;
      let cx, cy, cw, ch;
      if (rotated) {
        // Поворот на 90° против часовой стрелки читает вертикальные колонки
        // справа налево, сверху вниз. Возвращаем координаты в исходный снимок.
        cx = originalCanvasW - (by + bh);
        cy = bx;
        cw = bh;
        ch = bw;
      } else {
        cx = bx; cy = by; cw = bw; ch = bh;
      }
      const x = job.crop.x + (cx - job.pad) / job.scale;
      const y = job.crop.y + (cy - job.pad) / job.scale;
      const w = cw / job.scale;
      const h = ch / job.scale;
      if (w < 4 || h < 4) continue;
      if (countMeaningful(text) === 0) continue;
      lines.push({ x, y, w, h, text, conf });
    }
    return lines;
  }

  function evaluatePaddle(lines, setting, rotated) {
    const text = lines.map((line) => line.text).join(' ');
    const stats = scriptStats(text);
    const totalWeight = lines.reduce((sum, line) => sum + Math.max(1, line.text.length), 0);
    const confidence = totalWeight
      ? lines.reduce((sum, line) => sum + line.conf * Math.max(1, line.text.length), 0) / totalWeight
      : 0;
    const purity = stats.total > 0 ? stats.cjk / stats.total : 0;
    const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
    const japanese = setting === 'ja' || (setting === 'auto' && kana >= 2 && kana >= stats.cjk * 0.035);
    const kind = setting === 'ja' || setting === 'zh-CN' ? setting : (japanese ? 'ja' : 'zh-CN');
    const translateSource = setting === 'auto' ? kind : setting;
    const coverage = Math.min(1, stats.cjk / 80);
    const score = confidence * (0.3 + 0.7 * purity) * (0.45 + 0.55 * coverage) * (rotated ? 0.97 : 1);
    return {
      pass: rotated ? 'paddle-vertical' : 'paddle',
      kind,
      passKind: 'cjk',
      lines,
      stats,
      purity,
      confidence,
      score,
      translateSource,
      vertical: Boolean(rotated),
      blocks: []
    };
  }

  function isPaddleUsable(evaluation) {
    return Boolean(evaluation)
      && evaluation.lines.length > 0
      && evaluation.blocks.length > 0
      && evaluation.stats.cjk >= 2
      && evaluation.purity >= 0.34
      && evaluation.confidence >= 38;
  }

  async function runPaddleOcr(job, rotated, token) {
    const service = await ensurePaddleService();
    ensureActive(token);
    const canvas = rotated ? rotateCanvasCCW(job.canvas) : job.canvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let results;
    try {
      results = await service.recognize({
        width: canvas.width,
        height: canvas.height,
        data: new Uint8Array(image.data.buffer)
      });
    } catch (error) {
      throw new Error('PaddleOCR: ' + (error && error.message ? error.message : String(error)));
    }
    ensureActive(token);
    return buildPaddleLines(results, job, rotated);
  }

  async function ensurePaddleKoService() {
    if (!PADDLE) throw new Error('Модуль PaddleOCR не загружен.');
    if (paddleKoService) return paddleKoService;
    if (!paddleKoInitPromise) {
      paddleKoInitPromise = (async () => {
        const kit = PADDLE;
        kit.ort.env.wasm.wasmPaths = PADDLE_BASE;
        kit.ort.env.wasm.numThreads = 1;
        kit.ort.env.wasm.proxy = false;
        const getBuffer = async (name) => {
          const response = await fetch(PADDLE_BASE + name);
          if (!response.ok) throw new Error('Не удалось загрузить ' + name + ' (' + response.status + ')');
          return response.arrayBuffer();
        };
        const [det, rec, dictResponse] = await Promise.all([
          getBuffer('models/det.onnx'),
          getBuffer('models/rec_ko.onnx'),
          fetch(PADDLE_BASE + 'models/ppocrv5_ko_dict.txt')
        ]);
        if (!dictResponse.ok) throw new Error('Не удалось загрузить корейский словарь PaddleOCR.');
        const dictText = await dictResponse.text();
        return kit.PaddleOcrService.createInstance({
          ort: kit.ort,
          modelPreset: 'PP-OCRv5_mobile',
          detection: { modelBuffer: det },
          recognition: {
            modelBuffer: rec,
            charactersDictionary: kit.parseRecognitionDictionary(dictText)
          }
        });
      })();
    }
    try {
      paddleKoService = await paddleKoInitPromise;
      return paddleKoService;
    } catch (error) {
      paddleKoInitPromise = null;
      throw error;
    }
  }

  async function runPaddleKoOcr(job, token) {
    const service = await ensurePaddleKoService();
    ensureActive(token);
    const canvas = job.canvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let results;
    try {
      results = await service.recognize({
        width: canvas.width,
        height: canvas.height,
        data: new Uint8Array(image.data.buffer)
      });
    } catch (error) {
      throw new Error('PaddleOCR (корейский): ' + (error && error.message ? error.message : String(error)));
    }
    ensureActive(token);
    return buildPaddleLines(results, job, false);
  }

  function evaluatePaddleKo(lines) {
    const text = lines.map((line) => line.text).join(' ');
    const stats = scriptStats(text);
    const totalWeight = lines.reduce((sum, line) => sum + Math.max(1, line.text.length), 0);
    const confidence = totalWeight
      ? lines.reduce((sum, line) => sum + line.conf * Math.max(1, line.text.length), 0) / totalWeight
      : 0;
    const purity = stats.total > 0 ? (stats.hangul + stats.latin * 0.25) / stats.total : 0;
    const coverage = Math.min(1, stats.hangul / 70);
    const score = confidence * (0.3 + 0.7 * purity) * (0.45 + 0.55 * coverage);
    return {
      pass: 'paddle-ko',
      kind: 'ko',
      passKind: 'ko',
      lines,
      stats,
      purity,
      confidence,
      score,
      translateSource: 'ko',
      vertical: false,
      bubbleMode: false,
      blocks: []
    };
  }

  function isPaddleKoUsable(evaluation) {
    return Boolean(evaluation)
      && evaluation.lines.length > 0
      && evaluation.blocks.length > 0
      && evaluation.stats.hangul >= 2
      && evaluation.purity >= 0.28
      && evaluation.confidence >= 38;
  }

  async function tryPaddleKo(job, token) {
    if (!state.paddleEnabled || !PADDLE || paddleKoUnavailable) return null;
    try {
      if (!paddleKoService) setStatus('Загружаю корейский OCR…', '');
      else setStatus('Распознаю корейский текст…', '');
      const lines = await runPaddleKoOcr(job, token);
      ensureActive(token);
      const evaluation = evaluatePaddleKo(lines);
      evaluation.blocks = buildBlocks(evaluation.lines, 'latin');
      return isPaddleKoUsable(evaluation) ? evaluation : null;
    } catch (error) {
      if (isCancelled(error)) throw error;
      console.warn('PaddleOCR Korean:', error);
      if (!paddleKoService) paddleKoUnavailable = true;
      return null;
    }
  }

  async function tryPaddle(job, setting, token) {
    if (!state.paddleEnabled || !PADDLE || paddleUnavailable) return null;
    if (setting === 'en' || setting === 'es' || setting === 'ko') return null;
    try {
      if (!paddleService) setStatus('Загружаю PaddleOCR…', '');
      else setStatus('Распознаю иероглифы…', '');

      // В режиме субтитров запоминаем ориентацию прошлого кадра и сначала
      // пробуем только её — это вдвое ускоряет обновление иероглифических субтитров.
      if (state.liveActive && state.lastOrientation === 'horizontal') {
        const quick = evaluatePaddle(await runPaddleOcr(job, false, token), setting, false);
        quick.blocks = buildBlocks(quick.lines, 'cjk');
        ensureActive(token);
        if (isPaddleUsable(quick) && quick.stats.cjk >= 4) return quick;
      } else if (state.liveActive && state.lastOrientation === 'vertical') {
        const quick = evaluatePaddle(await runPaddleOcr(job, true, token), setting, true);
        quick.blocks = buildBlocks(quick.lines, 'cjk');
        ensureActive(token);
        if (isPaddleUsable(quick) && quick.stats.cjk >= 4) return quick;
      }

      const horizontal = evaluatePaddle(await runPaddleOcr(job, false, token), setting, false);
      horizontal.blocks = buildBlocks(horizontal.lines, 'cjk');
      ensureActive(token);

      // Вертикальный проход нужен всегда: горизонтальный OCR иногда уверенно
      // читает vertical-колонки, но обрезает каждую строку на середине.
      setStatus('Проверяю вертикальный текст…', '');
      const vertical = evaluatePaddle(await runPaddleOcr(job, true, token), setting, true);
      vertical.blocks = buildBlocks(vertical.lines, 'cjk');
      ensureActive(token);

      let best = horizontal;
      if (vertical && vertical.lines.length) {
        // Высокие узкие боксы — признак вертикальных колонок, даже если
        // горизонтальная модель умудрилась уверенно прочитать каждую колонку.
        const horizontalTall = horizontal.lines.length > 0
          && median(horizontal.lines.map((line) => line.h / Math.max(1, line.w))) >= 1.25;
        const horizontalWeak = horizontalTall || horizontal.stats.cjk < 4 || horizontal.confidence < 55 || horizontal.purity < 0.5;
        // Вертикальные колонки: горизонтальный проход часто «обкусывает» строки,
        // поэтому сравниваем ещё и полный объём распознанных иероглифов.
        const verticalRicher = vertical.stats.cjk >= horizontal.stats.cjk * 1.08
          && vertical.stats.cjk >= 8
          && vertical.confidence >= Math.max(52, horizontal.confidence * 0.84)
          && vertical.purity >= 0.55;
        if (horizontalWeak ? vertical.score > horizontal.score * 0.74 : (vertical.score > horizontal.score * 1.04 || verticalRicher)) {
          best = vertical;
        }
      }
      state.lastOrientation = best === vertical ? 'vertical' : 'horizontal';
      if (!isPaddleUsable(best)) return null;
      if (best === vertical) {
        // Вертикальные колонки группируем в пузыри/абзацы: одна колонка = одна
        // строка пузыря, несколько соседних колонок = один пузырь с общим переводом.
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
      console.warn('PaddleOCR:', error);
      if (!paddleService) paddleUnavailable = true;
      return null;
    }
  }

  function buildBlocksForPass(candidate) {
    const latinScript = candidate.pass === 'eng+spa' || candidate.pass === 'kor';
    candidate.blocks = buildBlocks(candidate.lines, latinScript ? 'latin' : 'cjk');
    return candidate;
  }

  async function performOcr(job, token) {
    ensureActive(token);
    const setting = job.lang;

    if (setting === 'auto') {
      const latin = buildBlocksForPass(evaluatePass(await runTesseract(job.canvas, 'eng+spa'), 'eng+spa', job));
      ensureActive(token);
      if (isLatinStrong(latin) && latin.blocks.length) return latin;
      if (job.liveCycle && isLatinUsable(latin) && latin.blocks.length) return latin;
      // Язык уже определён в этом сеансе субтитров — не перебираем остальные
      // даже на пустом кадре между репликами (иначе каждый пропуск запускал бы
      // Paddle Korean/CJK и Tesseract jpn/zh/kor).
      if (job.forcedPass === 'eng+spa') return latin;

      // Сначала проверяем корейский текст (манхва): если хангыль уверенный,
      // не тратим время на китайско-японские проходы.
      const korean = await tryPaddleKo(job, token);
      ensureActive(token);
      const koreanStrong = Boolean(korean) && korean.confidence >= 80 && korean.stats.hangul >= 8 && korean.purity >= 0.7;
      if (koreanStrong) return korean;

      // Иероглифика: PaddleOCR (китайский/японский).
      const paddle = await tryPaddle(job, 'auto', token);
      ensureActive(token);
      const cjkStrong = Boolean(paddle) && paddle.confidence >= 84 && paddle.stats.cjk >= 10 && paddle.purity >= 0.82;
      if (cjkStrong) return paddle;

      const paddleCandidates = [paddle, korean].filter(Boolean);
      if (paddleCandidates.length) {
        paddleCandidates.sort((a, b) => (b.score - a.score) || (b.confidence - a.confidence));
        return paddleCandidates[0];
      }

      // Резервные проходы Tesseract, если PaddleOCR недоступен или не распознал.
      const ja = buildBlocksForPass(evaluatePass(await runTesseract(job.canvas, 'jpn'), 'jpn', job));
      ensureActive(token);
      if (isJapaneseStrong(ja) && ja.blocks.length) return ja;

      const zh = buildBlocksForPass(evaluatePass(await runTesseract(job.canvas, 'chi_sim'), 'chi_sim', job));
      ensureActive(token);
      const ko = buildBlocksForPass(evaluatePass(await runTesseract(job.canvas, 'kor'), 'kor', job));
      ensureActive(token);

      const candidates = [latin, zh, ja, ko].filter((c) => c.blocks.length > 0);
      if (!candidates.length) return latin;
      candidates.sort((a, b) => (b.score - a.score) || (b.confidence - a.confidence));
      return candidates[0];
    }

    if (setting === 'ko') {
      const korean = await tryPaddleKo(job, token);
      ensureActive(token);
      if (korean) return korean;
    }

    if (setting === 'zh-CN' || setting === 'ja') {
      const paddle = await tryPaddle(job, setting, token);
      ensureActive(token);
      if (paddle) {
        paddle.kind = setting;
        paddle.translateSource = setting;
        return paddle;
      }
    }

    const pass = PASS_FOR_SETTING[setting] || 'eng+spa';
    const evaluation = buildBlocksForPass(evaluatePass(await runTesseract(job.canvas, pass), pass, job));
    ensureActive(token);
    evaluation.kind = setting;
    evaluation.translateSource = setting;
    return evaluation;
  }

  // ---------------------------------------------------------------------------
  // Сборка абзацев из строк
  // ---------------------------------------------------------------------------

  function canMergeLines(prev, next) {
    const gap = next.y - (prev.y + prev.h);
    const maxH = Math.max(prev.h, next.h);
    const minH = Math.min(prev.h, next.h);
    if (!maxH || !minH) return false;
    if (gap < -maxH * 0.3) return false;
    if (gap > maxH * 0.98 + 1.5) return false;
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

  function detectAlignment(lines, blockX, blockW) {
    if (lines.length < 2 || blockW <= 0) return 'left';
    const lefts = lines.map((l) => l.x);
    const centers = lines.map((l) => l.x + l.w / 2);
    const rights = lines.map((l) => l.x + l.w);
    const spread = (arr) => Math.max.apply(null, arr) - Math.min.apply(null, arr);
    if (spread(lefts) > blockW * 0.08 && spread(centers) <= blockW * 0.065) return 'center';
    if (spread(rights) <= blockW * 0.065 && spread(lefts) > blockW * 0.08) return 'right';
    return 'left';
  }

  function joinBlockText(lines, isCjk) {
    let text = '';
    for (const line of lines) {
      const part = line.text.trim();
      if (!part) continue;
      if (!text) { text = part; continue; }

      if (!isCjk) {
        if (/[A-Za-z\u00C0-\u024F]-$/.test(text) && /^[a-z\u00DF-\u00FF]/.test(part)) {
          text = text.slice(0, -1) + part; // перенос слова
        } else {
          text += ' ' + part;
        }
      } else {
        const prevChar = text.charAt(text.length - 1);
        const nextChar = part.charAt(0);
        if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar)) text += ' ';
        text += part;
      }
    }
    return isCjk ? cleanCjkText(text) : text.replace(/\s+/g, ' ').trim();
  }

  function finalizeBlock(lines, isCjk) {
    const ordered = lines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const x = Math.min.apply(null, ordered.map((l) => l.x));
    const y = Math.min.apply(null, ordered.map((l) => l.y));
    const right = Math.max.apply(null, ordered.map((l) => l.x + l.w));
    const bottom = Math.max.apply(null, ordered.map((l) => l.y + l.h));
    const text = joinBlockText(ordered, isCjk);
    if (countLetters(text) < 2) return null;

    const weight = ordered.reduce((sum, l) => sum + Math.max(1, l.text.length), 0);
    const conf = ordered.reduce((sum, l) => sum + l.conf * Math.max(1, l.text.length), 0) / weight;
    const lineHeight = median(ordered.map((l) => l.h));
    const blockW = right - x;

    return {
      x, y, w: blockW, h: bottom - y,
      lines: ordered,
      text,
      conf,
      lineHeight,
      align: detectAlignment(ordered, x, blockW),
      isHeading: false,
      layout: null
    };
  }

  function buildBlocks(lines, script) {
    if (!lines.length) return [];
    const isCjk = script === 'cjk';
    const groups = [];
    let current = null;

    for (const line of lines) {
      if (current && canMergeLines(current.lines[current.lines.length - 1], line)) {
        current.lines.push(line);
      } else {
        current = { lines: [line] };
        groups.push(current);
      }
    }

    const blocks = [];
    for (const group of groups) {
      const block = finalizeBlock(group.lines, isCjk);
      if (block) blocks.push(block);
    }
    if (!blocks.length) return [];

    const heights = [];
    for (const block of blocks) for (const line of block.lines) heights.push(line.h);
    const bodyHeight = median(heights) || 16;

    for (const block of blocks) {
      block.isHeading = block.text.length <= 220 && block.lineHeight > bodyHeight * 1.16;
    }

    const colLeft = Math.min.apply(null, blocks.map((b) => b.x));
    const colRight = Math.max.apply(null, blocks.map((b) => b.x + b.w));
    const colW = Math.max(1, colRight - colLeft);
    const colCenter = (colLeft + colRight) / 2;

    for (const block of blocks) {
      if (block.align === 'left' && block.lines.length === 1 && colW > block.w * 1.15) {
        const center = block.x + block.w / 2;
        if (Math.abs(center - colCenter) < 0.055 * colW && (block.x - colLeft) > 0.08 * colW) {
          block.align = 'center';
        }
      }
    }

    blocks.forEach((block, index) => { block.index = index; });
    return blocks;
  }

  // Группирует вертикальные колонки в пузыри/абзацы (справа налево).
  // Полноформатная страница из длинных одиночных колонок остаётся в режиме
  // вертикальной панели, а пузыри манги получают отдельные карточки-переводы.
  function buildVerticalBubbleBlocks(lines) {
    if (!lines || !lines.length) return { blocks: [], bubble: false };
    const cols = lines.slice().sort((a, b) => (b.x - a.x) || (a.y - b.y));
    const medW = median(cols.map((line) => line.w)) || 20;
    const gapMax = medW * 1.55;
    // Объединяем соседние колонки одного пузыря через систему непересекающихся
    // множеств: результат не зависит от порядка обхода колонок.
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
      const text = cleanCjkText(ordered.map((line) => line.text).join(''));
      if (countLetters(text) < 2) continue;
      const weight = ordered.reduce((sum, line) => sum + Math.max(1, line.text.length), 0);
      const conf = ordered.reduce((sum, line) => sum + line.conf * Math.max(1, line.text.length), 0) / weight;
      const colW = median(ordered.map((line) => line.w)) || 22;
      const fontPx = clamp(colW * 0.78, 11, 28);
      blocks.push({
        x: cluster.x,
        y: cluster.y,
        w: cluster.right - cluster.x,
        h: cluster.bottom - cluster.y,
        lines: ordered,
        text,
        conf,
        lineHeight: fontPx,
        align: 'center',
        isHeading: false,
        layout: null,
        bubble: true,
        fontPx,
        columnCount: ordered.length
      });
    }
    if (!blocks.length) return { blocks: [], bubble: false };
    const singleColumns = blocks.every((block) => block.columnCount === 1);
    const medianRatio = median(blocks.map((block) => block.h / Math.max(1, block.w)));
    const pageColumns = singleColumns && blocks.length >= 3 && medianRatio >= 5.5;
    blocks.forEach((block, index) => { block.index = index; });
    return { blocks, bubble: !pageColumns };
  }

  // ---------------------------------------------------------------------------
  // Геометрия карточек и подбор цветов
  // ---------------------------------------------------------------------------

  function computeLayout() {
    const blocks = state.blocks;
    const sel = state.selection;
    const selLeft = sel.x;
    const selTop = sel.y;
    const selRight = sel.x + sel.w;
    const selBottom = sel.y + sel.h;
    const colLeft = Math.min.apply(null, blocks.map((b) => b.x));
    const colRight = Math.max.apply(null, blocks.map((b) => b.x + b.w));

    for (const block of blocks) {
      const padX = Math.max(1.5, block.lineHeight * 0.07);
      const padY = Math.max(1.5, block.lineHeight * 0.13);
      let freeLeft = Math.max(selLeft + 1, colLeft - 2);
      let freeRight = Math.min(selRight - 1, colRight + 2);

      for (const other of blocks) {
        if (other === block) continue;
        const overlapY = Math.min(block.y + block.h, other.y + other.h) - Math.max(block.y, other.y);
        if (overlapY <= 0) continue;
        if (other.x >= block.x + block.w * 0.55) freeRight = Math.min(freeRight, other.x - 3);
        if (other.x + other.w <= block.x + block.w * 0.45) freeLeft = Math.max(freeLeft, other.x + other.w + 3);
      }

      if (freeRight < block.x + block.w + padX) freeRight = Math.min(selRight - 1, block.x + block.w + padX);
      if (freeLeft > block.x - padX) freeLeft = Math.max(selLeft + 1, block.x - padX);
      if (freeRight - freeLeft < 12) {
        freeLeft = Math.max(selLeft + 1, block.x - padX);
        freeRight = Math.min(selRight - 1, block.x + block.w + padX);
      }

      let left;
      let width;
      if (block.align === 'center') {
        const center = block.x + block.w / 2;
        const maxWidth = Math.max(block.w + 2 * padX, Math.min(freeRight - freeLeft, block.w * (block.isHeading ? 1.75 : 1.42) + 2 * padX));
        width = maxWidth;
        left = clamp(center - width / 2, freeLeft, Math.max(freeLeft, freeRight - width));
        width = Math.min(width, freeRight - left);
      } else if (block.align === 'right') {
        const right = Math.min(freeRight, block.x + block.w + padX);
        left = Math.max(freeLeft, right - Math.max(block.w + 2 * padX, right - freeLeft));
        width = Math.max(12, right - left);
      } else {
        left = Math.max(selLeft + 1, block.x - padX);
        const right = Math.max(block.x + block.w + padX, freeRight);
        width = Math.max(12, right - left);
      }

      const top = Math.max(selTop + 1, block.y - padY);
      let bottomLimit = selBottom - 1;
      for (const other of blocks) {
        if (other === block) continue;
        if (other.y + 1 < block.y + block.h * 0.45) continue;
        const overlapX = Math.min(left + width, other.x + other.w + 2) - Math.max(left, other.x - 2);
        if (overlapX > 0) bottomLimit = Math.min(bottomLimit, other.y - 3);
      }
      bottomLimit = Math.max(top + 8, Math.min(bottomLimit, selBottom - 1));

      block.layout = {
        left, top, width, padX, padY,
        maxHeight: Math.max(8, bottomLimit - top),
        bottomLimit
      };
    }
  }

  function wcagLuminance(r, g, b) {
    const channel = (value) => {
      const v = value / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  }

  function contrastRatio(lum1, lum2) {
    const light = Math.max(lum1, lum2);
    const dark = Math.min(lum1, lum2);
    return (light + 0.05) / (dark + 0.05);
  }

  function medianFromHistogram(histogram, total) {
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += histogram[i];
      if (acc * 2 >= total) return i;
    }
    return 128;
  }

  function sampleColors(block) {
    const glass = { background: 'rgba(13, 16, 30, 0.93)', color: '#f4f5fb', glass: true };
    if (state.cardStyle === 'glass') return glass;
    const image = state.shotImageData;
    if (!image) return glass;
    const data = image.data;
    const W = image.width;
    const H = image.height;
    const off = state.shotCrop || { x: 0, y: 0 };
    const bx = block.x - off.x;
    const by = block.y - off.y;
    const m = clamp(Math.round(block.lineHeight * 0.4), 3, 9);
    const x0 = clamp(Math.floor(bx), 0, W - 1);
    const y0 = clamp(Math.floor(by), 0, H - 1);
    const x1 = clamp(Math.ceil(bx + block.w), 1, W);
    const y1 = clamp(Math.ceil(by + block.h), 1, H);
    const rx0 = Math.max(0, x0 - m);
    const ry0 = Math.max(0, y0 - m);
    const rx1 = Math.min(W, x1 + m);
    const ry1 = Math.min(H, y1 + m);

    const hR = new Uint32Array(256);
    const hG = new Uint32Array(256);
    const hB = new Uint32Array(256);
    const ringSamples = [];
    let ringCount = 0;
    const step = Math.max(2, Math.round(m / 3));

    for (let y = ry0; y < ry1; y += step) {
      for (let x = rx0; x < rx1; x += step) {
        if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
        const idx = (y * W + x) * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        hR[r]++; hG[g]++; hB[b]++;
        ringSamples.push(r, g, b);
        ringCount++;
      }
    }
    if (!ringCount) return glass;

    const bgR = medianFromHistogram(hR, ringCount);
    const bgG = medianFromHistogram(hG, ringCount);
    const bgB = medianFromHistogram(hB, ringCount);

    let similar = 0;
    for (let i = 0; i < ringSamples.length; i += 3) {
      const diff = Math.max(
        Math.abs(ringSamples[i] - bgR),
        Math.abs(ringSamples[i + 1] - bgG),
        Math.abs(ringSamples[i + 2] - bgB)
      );
      if (diff <= 34) similar++;
    }
    const uniformity = similar / ringCount;
    if (uniformity < 0.62) return glass;

    const bgLum = wcagLuminance(bgR, bgG, bgB);
    const bgY = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;

    // Ищем самые контрастные пиксели текста внутри блока.
    const innerStep = Math.max(1, Math.round(Math.min(block.w, block.h) / 120));
    let sumR = 0, sumG = 0, sumB = 0, chosen = 0;
    let count = 0;
    let sumR2 = 0, sumG2 = 0, sumB2 = 0;
    const threshold = 55;
    for (let y = y0; y < y1; y += innerStep) {
      for (let x = x0; x < x1; x += innerStep) {
        const idx = (y * W + x) * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        const yVal = 0.299 * r + 0.587 * g + 0.114 * b;
        const diff = Math.abs(yVal - bgY);
        count++;
        if (diff >= 70) { sumR2 += r; sumG2 += g; sumB2 += b; chosen++; }
        if (diff >= threshold) { sumR += r; sumG += g; sumB += b; }
      }
    }

    let fgR = 0, fgG = 0, fgB = 0;
    let haveFg = false;
    if (chosen > 0) {
      fgR = Math.round(sumR2 / chosen); fgG = Math.round(sumG2 / chosen); fgB = Math.round(sumB2 / chosen);
      haveFg = true;
    } else if (sumR > 0 || sumG > 0 || sumB > 0) {
      // Редкий случай: текста мало — постепенно снижаем порог контраста.
      for (let t = 65; t >= 22 && !haveFg; t -= 10) {
        let sR = 0, sG = 0, sB = 0, c = 0;
        for (let y = y0; y < y1; y += innerStep) {
          for (let x = x0; x < x1; x += innerStep) {
            const idx = (y * W + x) * 4;
            const r = data[idx], g = data[idx + 1], b = data[idx + 2];
            const yVal = 0.299 * r + 0.587 * g + 0.114 * b;
            if (Math.abs(yVal - bgY) >= t) { sR += r; sG += g; sB += b; c++; }
          }
        }
        if (c >= Math.max(2, count * 0.004)) {
          fgR = Math.round(sR / c); fgG = Math.round(sG / c); fgB = Math.round(sB / c);
          haveFg = true;
        }
      }
    }

    if (!haveFg) {
      const fallback = bgY > 140 ? [20, 23, 34] : [246, 247, 252];
      fgR = fallback[0]; fgG = fallback[1]; fgB = fallback[2];
    }

    const fgLum = wcagLuminance(fgR, fgG, fgB);
    if (contrastRatio(fgLum, bgLum) < 5.2) {
      if (bgLum > 0.38) { fgR = 18; fgG = 21; fgB = 32; }
      else { fgR = 247; fgG = 248; fgB = 252; }
    }

    return {
      background: 'rgb(' + bgR + ', ' + bgG + ', ' + bgB + ')',
      color: 'rgb(' + fgR + ', ' + fgG + ', ' + fgB + ')',
      glass: false
    };
  }

  // ---------------------------------------------------------------------------
  // Отрисовка карточек
  // ---------------------------------------------------------------------------

  function clearCards() {
    els.cards.innerHTML = '';
  }

  function renderVerticalSheet() {
    if (!state.verticalMode) return;
    const existing = els.cards.querySelector('.vertical-sheet');
    const sel = state.selection || { x: 0, y: 0, w: state.shotW, h: state.shotH };
    const width = Math.min(sel.w, Math.max(340, Math.min(760, Math.round(sel.w * 0.56))));
    const left = Math.max(sel.x, sel.x + sel.w - width);
    // Оставляем место под верхнюю панель, чтобы она не перекрывала начало текста.
    const top = Math.max(sel.y, 64);
    const height = Math.max(120, sel.y + sel.h - top);
    const sheet = existing || document.createElement('div');
    sheet.className = 'vertical-sheet';
    sheet.style.left = left + 'px';
    sheet.style.top = top + 'px';
    sheet.style.width = width + 'px';
    sheet.style.height = height + 'px';
    sheet.style.fontSize = clamp(height / 30, 13, 22).toFixed(1) + 'px';
    sheet.style.fontFamily = state.cardFont === 'serif'
      ? 'Georgia, "Times New Roman", serif'
      : '"Segoe UI Variable Text", "Segoe UI", Arial, sans-serif';
    let html = '';
    state.blocks.forEach((block, index) => {
      const translation = state.translations[index];
      if (typeof translation !== 'string' || !translation) return;
      const text = block.isHeading ? translation.charAt(0).toUpperCase() + translation.slice(1) : translation;
      html += '<div class="vs-item' + (block.isHeading ? ' is-heading' : '') + '">' +
        '<p class="vs-tr">' + escapeHtml(text) + '</p>' +
        (state.bilingual ? '<p class="vs-src">' + escapeHtml(block.text) + '</p>' : '') +
        '</div>';
    });
    if (!html) {
      if (existing) existing.remove();
      return;
    }
    sheet.innerHTML = html;
    if (!existing) els.cards.appendChild(sheet);
  }

  function renderBubbleCard(block, translation) {
    let text = String(translation || '').trim();
    if (!text) return;
    const colors = sampleColors(block);
    const el = document.createElement('div');
    el.className = 'ov-card ov-bubble-card';
    el.dataset.block = String(block.index);
    const serif = state.cardFont === 'serif';
    el.style.fontFamily = serif
      ? 'Georgia, "Times New Roman", serif'
      : '"Segoe UI Variable Text", "Segoe UI", Arial, sans-serif';
    el.style.background = colors.glass ? 'rgba(13, 16, 30, 0.93)' : colors.background;
    el.style.color = colors.glass ? '#f4f5fb' : colors.color;
    el.style.border = '1px solid rgba(255, 255, 255, 0.14)';
    el.style.boxShadow = '0 10px 26px rgba(0, 0, 0, 0.34), inset 0 0 0 1px rgba(255, 255, 255, 0.05)';
    el.style.borderRadius = '12px';
    el.style.padding = '8px 11px';
    el.style.textAlign = 'center';
    el.style.justifyContent = 'center';

    const tr = document.createElement('span');
    tr.className = 'card-tr';
    tr.textContent = text;
    el.appendChild(tr);
    if (state.bilingual) {
      const original = String(block.text || '').trim();
      if (original) {
        const srcSpan = document.createElement('span');
        srcSpan.className = 'card-src';
        srcSpan.textContent = original;
        el.appendChild(srcSpan);
        el.classList.add('is-bilingual');
      }
    }

    const maxW = Math.min(state.shotW - 12, Math.max(Math.round(block.w + 64), 170), 380);
    el.style.width = maxW + 'px';
    el.style.visibility = 'hidden';
    els.cards.appendChild(el);

    const startFont = clamp(block.fontPx || 16, 11, 26) * (state.bilingual ? 0.88 : 1);
    const maxH = Math.min(Math.max(110, state.shotH - 20), Math.max(block.h + 120, 140), 380);
    el.style.minHeight = Math.min(maxH, Math.max(46, Math.round(block.h * 0.8))) + 'px';
    let chosen = 10;
    for (let font = startFont; font >= 9.5; font *= 0.93) {
      el.style.fontSize = font.toFixed(2) + 'px';
      el.style.lineHeight = '1.27';
      if (el.offsetHeight <= maxH || font * 0.93 < 9.5) {
        chosen = Math.max(9.5, font);
        break;
      }
    }
    el.style.fontSize = chosen.toFixed(2) + 'px';
    const height = el.offsetHeight || 32;
    const centerX = block.x + block.w / 2;
    const centerY = block.y + block.h / 2;
    const minTop = state.selection ? Math.max(state.selection.y + 4, 62) : 62;
    const maxTop = state.shotH - height - 6;
    const top = maxTop >= minTop ? clamp(centerY - height / 2, minTop, maxTop) : Math.max(6, maxTop);
    const left = clamp(centerX - maxW / 2, 6, Math.max(6, state.shotW - maxW - 6));
    el.style.left = left.toFixed(2) + 'px';
    el.style.top = top.toFixed(2) + 'px';
    el.style.visibility = 'visible';
  }

  function renderCard(block, translation) {
    if (block.bubble) { renderBubbleCard(block, translation); return; }
    if (state.verticalMode) return;
    const layout = block.layout;
    if (!layout) return;
    let text = String(translation || '').trim();
    if (!text) return;
    if (block.isHeading) text = text.charAt(0).toUpperCase() + text.slice(1);

    const colors = sampleColors(block);
    const el = document.createElement('div');
    el.className = 'ov-card' + (block.isHeading ? ' is-heading' : '');
    el.dataset.block = String(block.index);
    el.style.left = layout.left.toFixed(2) + 'px';
    el.style.top = layout.top.toFixed(2) + 'px';
    el.style.width = Math.max(10, layout.width).toFixed(2) + 'px';
    el.style.background = colors.background;
    el.style.color = colors.color;

    if (colors.glass) {
      el.style.borderRadius = '10px';
      el.style.padding = (layout.padY + 1.5).toFixed(2) + 'px ' + (layout.padX + 3).toFixed(2) + 'px';
      el.style.boxShadow = '0 8px 22px rgba(0,0,0,.28), inset 0 0 0 1px rgba(255,255,255,.08)';
    } else {
      el.style.borderRadius = block.isHeading ? '4px' : '3px';
      el.style.padding = layout.padY.toFixed(2) + 'px ' + layout.padX.toFixed(2) + 'px';
    }

    el.style.textAlign = block.align === 'center' ? 'center' : (block.align === 'right' ? 'right' : 'left');
    const serif = state.cardFont === 'serif';
    if (block.isHeading) {
      el.style.fontFamily = serif
        ? 'Georgia, "Times New Roman", serif'
        : '"Segoe UI Variable Display", "Segoe UI", Arial, sans-serif';
      el.style.fontWeight = '700';
      el.style.letterSpacing = '-0.012em';
    } else {
      el.style.fontFamily = serif
        ? 'Georgia, "Times New Roman", serif'
        : '"Segoe UI Variable Text", "Segoe UI", Arial, sans-serif';
    }

    const span = document.createElement('span');
    span.className = 'card-tr';
    span.textContent = text;
    el.appendChild(span);
    if (state.bilingual) {
      const original = String(block.text || '').trim();
      if (original) {
        const srcSpan = document.createElement('span');
        srcSpan.className = 'card-src';
        srcSpan.textContent = original;
        el.appendChild(srcSpan);
        el.classList.add('is-bilingual');
      }
    }

    el.style.visibility = 'hidden';
    els.cards.appendChild(el);
    if (block.isHeading) el.classList.add('is-heading');

    const baseFont = clamp(block.lineHeight * (block.isHeading ? 1.08 : 1.0), 8, 160);
    const minFont = Math.max(baseFont * 0.54, 6.5);
    const lineHeightFor = (font) => {
      if (block.isHeading) return font < baseFont * 0.72 ? 1.12 : 1.2;
      return font < baseFont * 0.72 ? 1.22 : 1.28;
    };

    let chosen = minFont;
    for (let font = baseFont; font >= minFont; font *= 0.94) {
      el.style.fontSize = font.toFixed(2) + 'px';
      el.style.lineHeight = String(lineHeightFor(font));
      el.style.height = 'auto';
      const needed = el.offsetHeight;
      if (needed <= layout.maxHeight || font * 0.94 < minFont) {
        chosen = font;
        break;
      }
    }

    el.style.fontSize = chosen.toFixed(2) + 'px';
    el.style.lineHeight = String(lineHeightFor(chosen));
    el.style.height = 'auto';
    const contentHeight = el.offsetHeight;
    const height = Math.min(layout.maxHeight, Math.max(contentHeight, block.h + 2 * layout.padY));
    el.style.height = Math.max(6, height).toFixed(2) + 'px';
    el.style.visibility = 'visible';
  }

  function rerenderCards() {
    clearCards();
    state.blocks.forEach((block, index) => {
      if (typeof state.translations[index] === 'string' && state.translations[index]) {
        renderCard(block, state.translations[index]);
      }
    });
    if (state.verticalMode) renderVerticalSheet();
  }

  function toggleBilingual() {
    if (!state.blocks.length) return;
    state.bilingual = !state.bilingual;
    try { localStorage.setItem(BILINGUAL_KEY, state.bilingual ? '1' : '0'); } catch (_) { /* ignore */ }
    if (els.bilingualBtn) els.bilingualBtn.classList.toggle('is-active', state.bilingual);
    rerenderCards();
    showTestToast(state.bilingual ? 'Двуязычный режим: перевод + оригинал' : 'Режим перевода поверх текста');
  }

  // ---------------------------------------------------------------------------
  // Перевод и завершение
  // ---------------------------------------------------------------------------

  function translatedCount() {
    let count = 0;
    for (const value of state.translations) if (typeof value === 'string' && value) count++;
    return count;
  }

  function collectTranslatedText() {
    return state.blocks
      .map((block, index) => state.translations[index] || '')
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }

  function blocksOriginalText() {
    return state.blocks.map((block) => block.text).join('\n\n').trim();
  }

  function addScreenHistoryEntry() {
    if (state.historySaved) return;
    state.historySaved = true;
    const src = blocksOriginalText();
    const out = collectTranslatedText();
    if (!src || !out || src.length > 20000 || out.length > 20000) return;

    const source = state.requestedLang === 'auto' ? 'auto' : (state.requestedLang || state.ocrSource || 'auto');
    const detected = state.detected || '';
    let items = [];
    let raw = null;
    try { raw = localStorage.getItem('novelingo.history.v1'); } catch (_) { raw = null; }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) items = parsed;
      } catch (_) { items = []; }
    }
    items = items.filter((item) => item && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.out === 'string' && typeof item.ts === 'number'
      && !(item.src === src && item.source === source));
    items.unshift({
      id: 'h_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      ts: Date.now(),
      source,
      detected,
      src,
      out,
      kind: 'screen'
    });
    items = items.slice(0, 12);
    for (;;) {
      try {
        localStorage.setItem('novelingo.history.v1', JSON.stringify(items));
        return;
      } catch (_) {
        if (items.length <= 1) {
          try { localStorage.removeItem('novelingo.history.v1'); } catch (__) { /* ignore */ }
          return;
        }
        items.pop();
      }
    }
  }

  async function runTranslation(indices, token) {
    const blocks = state.blocks;
    const glossary = state.glossary || [];
    state.batchDone = 0;
    state.batchTotal = indices.length;
    let cursor = 0;
    let lastError = null;

    const updateProgress = () => {
      if (token !== state.activeToken) return;
      setSpinner(true);
      setStatus('Перевожу… ' + Math.min(state.batchDone, state.batchTotal) + ' из ' + state.batchTotal, '');
    };
    updateProgress();

    const worker = async () => {
      while (true) {
        if (token !== state.activeToken) return;
        const slot = cursor++;
        if (slot >= indices.length) return;
        const blockIndex = indices[slot];
        const block = blocks[blockIndex];
        if (!block) {
          state.batchDone++;
          updateProgress();
          continue;
        }
        try {
          const requestText = glossary.length ? Glossary.applyGlossary(block.text, glossary) : block.text;
          const result = await translateWithRetry(requestText, state.translateSource, token);
          if (token !== state.activeToken) return;
          state.translations[blockIndex] = result.text;
          if (state.passKind === 'latin' && result.detected) {
            const detected = normalizeDetected(result.detected);
            if (detected === 'en' || detected === 'es') {
              state.detected = detected;
              setLangPair(state.detected);
            }
          }
          if (state.liveActive && state.liveCardsStale) {
            // Первый готовый перевод новой реплики: заменяем старые карточки
            // синхронно, без пустого кадра между ними.
            clearCards();
            state.liveCardsStale = false;
          }
          if (state.verticalMode) renderVerticalSheet();
          else renderCard(block, result.text);
          if (translatedCount() > 0) {
            els.copyBtn.hidden = false;
            els.saveBtn.hidden = false;
            els.originalBtn.hidden = false;
          }
        } catch (raw) {
          if (isCancelled(raw)) return;
          ensureActive(token);
          const error = normalizeError(raw);
          lastError = error;
          state.failed.add(blockIndex);
        }
        state.batchDone++;
        updateProgress();
      }
    };

    await Promise.all([worker(), worker()]);
    if (token !== state.activeToken) return;
    finishTranslation(token, lastError);
  }

  function finishTranslation(token, lastError) {
    if (token !== state.activeToken) return;
    const total = state.blocks.length;
    const failed = state.failed.size;
    const translated = translatedCount();
    setSpinner(false);
    els.ovLang.disabled = false;
    els.selBox.hidden = true;
    setLangPair(state.detected);

    if (state.liveActive) {
      state.phase = 'done';
      document.body.dataset.phase = 'done';
      if (translated > 0) {
        state.liveErrors = 0;
        if (failed > 0) {
          // Неудавшиеся блоки повторим на следующем проходе; удачные уже в кэше.
          state.liveTextKey = '';
          state.liveFrameSig = '';
        }
        setStatus('Субтитры · ' + translated + (failed ? ' из ' + total : ' ' + plural(translated, ['абзац', 'абзаца', 'абзацев'])), failed ? '' : 'success');
        showActions({ original: true, copy: true, copyOriginal: true, save: true, reselect: false, retry: false });
        els.retryBtn.title = 'Повторить перевод';
        // Следующий кадр проверяем почти сразу, без паузы: иначе реплика
        // на экране успевает смениться, пока таймер «спит».
        scheduleLive(failed > 0 ? 250 : 80);
      } else {
        state.liveTextKey = '';
        state.liveFrameSig = '';
        state.liveErrors = (state.liveErrors || 0) + 1;
        if (state.liveErrors >= 3) {
          stopLive();
          setStatus('Субтитры остановлены: перевод недоступен', 'error');
          showActions({ original: state.blocks.length > 0, copy: false, copyOriginal: state.blocks.length > 0, save: false, reselect: true, retry: false });
        } else {
          setStatus('Субтитры · перевод не удался, пробую снова', 'error');
          showActions({ original: state.blocks.length > 0, copy: false, copyOriginal: state.blocks.length > 0, save: false, reselect: false, retry: false });
          scheduleLive(600);
        }
      }
      return;
    }

    if (failed === 0 && translated > 0) {
      state.phase = 'done';
      document.body.dataset.phase = 'done';
      setStatus('Готово · ' + total + ' ' + plural(total, ['абзац', 'абзаца', 'абзацев']), 'success');
      showActions({ original: true, copy: true, copyOriginal: true, save: true, reselect: true, retry: false });
      els.retryBtn.title = 'Повторить перевод';
      addScreenHistoryEntry();
      if (state.liveWanted) {
        startLive();
        return;
      }
      return;
    }

    if (translated > 0) {
      state.phase = 'done';
      document.body.dataset.phase = 'done';
      setStatus('Переведено не всё · осталось ' + failed, 'error');
      showActions({ original: true, copy: true, copyOriginal: true, save: true, reselect: true, retry: true });
      els.retryBtn.title = friendlyError(lastError || { code: 'unknown' });
      if (state.liveWanted) {
        startLive();
        return;
      }
      return;
    }

    state.phase = 'error';
    state.lastError = lastError || { code: 'unknown', message: '' };
    document.body.dataset.phase = 'error';
    setStatus('Не удалось перевести', 'error');
    showActions({ original: false, copy: false, copyOriginal: true, save: false, reselect: true, retry: true });
    els.retryBtn.title = friendlyError(state.lastError);
    showMessage({
      kind: 'error',
      icon: 'i-alert',
      title: 'Не удалось перевести текст',
      text: friendlyError(state.lastError),
      primary: { label: 'Повторить', onClick: retryFailed },
      secondary: { label: 'Закрыть', onClick: closeOverlayWindow }
    });
  }

  function retryFailed() {
    if (state.phase === 'processing') return;
    const indices = Array.from(state.failed).sort((a, b) => a - b);
    if (!indices.length) return;

    const token = ++state.runSeq;
    state.activeToken = token;
    state.failed = new Set();
    state.cooldownUntil = 0;
    state.phase = 'processing';
    document.body.dataset.phase = 'processing';
    els.ovLang.disabled = true;
    hideMessage();
    hideToast();
    showActions({
      original: translatedCount() > 0,
      copy: translatedCount() > 0,
      copyOriginal: state.blocks.length > 0,
      save: translatedCount() > 0,
      reselect: true,
      retry: false
    });
    runTranslation(indices, token).catch((raw) => {
      if (token !== state.activeToken) return;
      if (isCancelled(raw)) return;
      finishTranslation(token, normalizeError(raw));
    });
  }

  function beginTranslation(evaluation, job, token) {
    if (state.liveActive) {
      // Старые карточки остаются на экране, пока не придёт первый перевод
      // новой реплики: так субтитры не мигают на каждой смене текста.
      state.liveCardsStale = true;
      state.liveTextKey = evaluation.blocks.map((b) => b.text).join('\n');
      if (state.language === 'auto' && evaluation.pass === 'eng+spa'
        && (isLatinStrong(evaluation) || isLatinUsable(evaluation))) {
        state.liveOcrPass = 'eng+spa';
      }
    }
    state.bubbleMode = Boolean(evaluation.bubbleMode);
    state.verticalMode = Boolean(evaluation.vertical) && !state.bubbleMode;
    state.blocks = evaluation.blocks;
    state.translations = new Array(state.blocks.length);
    state.failed = new Set();
    state.passName = evaluation.pass;
    state.passKind = evaluation.pass === 'eng+spa' ? 'latin' : 'cjk';
    state.ocrSource = evaluation.translateSource;
    state.requestedLang = job.lang || 'auto';
    state.glossary = Glossary ? Glossary.loadGlossary() : [];
    state.historySaved = false;
    state.cooldownUntil = 0;

    if (job.lang === 'auto') {
      state.detected = evaluation.pass === 'eng+spa'
        ? guessLatinLanguage(state.blocks.map((b) => b.text).join(' '))
        : evaluation.kind;
    } else {
      state.detected = job.lang;
    }

    // Словарь подставляет русские термины в исходник. Чтобы они не сбили
    // автоопределение языка, для латиницы сразу передаём определённый en/es.
    state.translateSource = evaluation.translateSource;
    if (state.glossary.length && state.translateSource === 'auto') {
      state.translateSource = state.detected || 'en';
    }

    if (state.bubbleMode) {
      state.blocks.forEach((block) => { block.layout = { bubble: true }; });
    } else {
      computeLayout();
    }
    els.selBox.hidden = true;
    setLangPair(state.detected);
    els.ovLang.disabled = true;
    showActions({ original: true, copy: false, copyOriginal: true, save: false, reselect: true, retry: false });

    const indices = state.blocks.map((_, index) => index);
    runTranslation(indices, token).catch((raw) => {
      if (token !== state.activeToken) return;
      if (isCancelled(raw)) return;
      finishTranslation(token, normalizeError(raw));
    });
  }

  function handleOcrResult(evaluation, job, token) {
    if (token !== state.activeToken) return;
    if (!evaluation || !evaluation.blocks.length) {
      if (state.liveActive) {
        clearCards();
        state.blocks = [];
        state.translations = [];
        state.failed = new Set();
        state.liveTextKey = '';
        state.liveCardsStale = false;
        setSpinner(false);
        els.selBox.hidden = true;
        els.ovLang.disabled = false;
        setStatus('Субтитры · текст не найден', 'muted');
        showActions({ original: false, copy: false, copyOriginal: false, save: false, reselect: false, retry: false });
        scheduleLive(220);
        return;
      }
      state.phase = 'notext';
      document.body.dataset.phase = 'notext';
      setSpinner(false);
      els.selBox.hidden = true;
      els.ovLang.disabled = false;
      setStatus('Текст не найден', 'muted');
      showActions({ original: false, copy: false, copyOriginal: false, save: false, reselect: true, retry: false });
      const hint = state.language === 'auto'
        ? 'Попробуйте выделить область плотнее или выберите язык текста вручную в верхней панели.'
        : 'Попробуйте выделить область плотнее или изменить язык текста в верхней панели.';
      showMessage({
        kind: 'info',
        icon: 'i-info',
        title: 'Текст не найден',
        text: hint,
        primary: { label: 'Выделить заново', onClick: backToSelect },
        secondary: { label: 'Закрыть', onClick: closeOverlayWindow }
      });
      return;
    }
    if (state.liveActive) {
      const key = evaluation.blocks.map((b) => b.text).join('\n');
      if (key && key === state.liveTextKey) {
        // Кадр изменился (например, идёт видео), но текст субтитров тот же:
        // ничего не переводим и не перерисовываем, сразу проверяем новый кадр.
        setSpinner(false);
        els.ovLang.disabled = false;
        state.liveErrors = 0;
        state.phase = 'done';
        document.body.dataset.phase = 'done';
        scheduleLive(75);
        return;
      }
    }
    beginTranslation(evaluation, job, token);
  }

  function handleOcrError(error, token) {
    if (token !== state.activeToken) return;
    resetOcrWorker();
    if (state.liveActive) {
      // Тот же кадр нужно будет распознать заново, а не пропустить по сигнатуре.
      state.liveFrameSig = '';
      setSpinner(false);
      els.selBox.hidden = true;
      els.ovLang.disabled = false;
      state.liveErrors = (state.liveErrors || 0) + 1;
      if (state.liveErrors >= 3) {
        stopLive();
        setStatus('Субтитры остановлены: ошибка распознавания', 'error');
        showActions({ original: state.blocks.length > 0, copy: translatedCount() > 0, copyOriginal: state.blocks.length > 0, save: translatedCount() > 0, reselect: true, retry: false });
      } else {
        setStatus('Субтитры · ошибка распознавания, пробую снова', 'error');
        scheduleLive(350);
      }
      return;
    }
    state.phase = 'error';
    state.lastError = normalizeError(error);
    document.body.dataset.phase = 'error';
    setSpinner(false);
    els.selBox.hidden = true;
    els.ovLang.disabled = false;
    setStatus('Ошибка распознавания', 'error');
    showActions({ original: false, copy: false, copyOriginal: false, save: false, reselect: true, retry: true });
    const detail = state.lastError.message ? ' Технические подробности: ' + truncate(state.lastError.message, 180) : '';
    showMessage({
      kind: 'error',
      icon: 'i-alert',
      title: 'Не удалось распознать текст',
      text: 'Модуль распознавания не запустился или дал сбой.' + detail,
      primary: { label: 'Повторить', onClick: retryOcr },
      secondary: { label: 'Закрыть', onClick: closeOverlayWindow }
    });
  }

  function retryOcr() {
    if (state.phase === 'processing') return;
    if (state.pendingSelection) startProcessing(state.pendingSelection);
  }

  function startProcessing(selection, options) {
    const opts = options || {};
    const liveCycle = Boolean(opts.liveCycle);
    state.selection = {
      x: Math.round(selection.x),
      y: Math.round(selection.y),
      w: Math.round(selection.w),
      h: Math.round(selection.h)
    };
    state.pendingSelection = state.selection;
    state.activeToken = ++state.runSeq;
    const token = state.activeToken;

    state.phase = 'processing';
    state.drag = null;
    state.failed = new Set();
    state.detected = '';
    state.lastError = null;
    state.cooldownUntil = 0;
    state.historySaved = false;
    state.glossary = [];

    if (liveCycle) {
      // В режиме субтитров не прячем старые карточки до прихода нового OCR —
      // так экран не мигает между обновлениями. Новые блоки заменят старые
      // только когда распознавание вернёт результат.
      hideMessage();
      hideToast();
      showHint(false);
      els.ovLang.disabled = true;
      setSpinner(true);
      setStatus('Субтитры · обновляю…', '');
      showToolbar(true);
    } else {
      document.body.dataset.phase = 'processing';
      document.body.classList.remove('show-original');
      state.originalShown = false;
      updateOriginalButton();
      state.blocks = [];
      state.translations = [];
      state.liveWanted = Boolean(opts.liveWanted);

      // Запоминаем область для горячей клавиши «Повторить последнюю область».
      if (IS_TAURI) {
        invoke('remember_selection', {
          x: state.selection.x,
          y: state.selection.y,
          width: state.selection.w,
          height: state.selection.h,
          sw: state.shotW,
          sh: state.shotH
        }).catch(() => {});
      }

      clearCards();
      hideMessage();
      hideToast();
      showHint(false);
      showActions({ original: false, copy: false, copyOriginal: false, save: false, reselect: true, retry: false });
      els.selBox.hidden = false;
      setSelectionBox(state.selection);
      els.ovLang.disabled = true;
      setLangPair('');
      setSpinner(true);
      setStatus('Распознаю текст…', '');
      showToolbar(true);
    }

    let job;
    try {
      job = prepareOcrJob(state.selection);
    } catch (error) {
      handleOcrError(error, token);
      return;
    }

    job.liveCycle = liveCycle;
    job.forcedPass = liveCycle && state.language === 'auto' ? state.liveOcrPass : '';
    state.lastJob = {
      scale: job.scale, crop: job.crop, dw: job.dw, dh: job.dh,
      canvas: [job.canvas.width, job.canvas.height]
    };

    const ocrPromise = ocrQueue.then(() => {
      ensureActive(token);
      return performOcr(job, token);
    });
    ocrQueue = ocrPromise.catch(() => {});

    ocrPromise.then((evaluation) => {
      handleOcrResult(evaluation, job, token);
    }).catch((error) => {
      if (token !== state.activeToken) return;
      if (isCancelled(error)) return;
      handleOcrError(error, token);
    });
  }

  function backToSelect(silent) {
    stopLive();
    if (state.chapter) state.chapter.cancelled = true;
    state.chapter = null;
    state.chapterArmed = false;
    showChapterPanel(false);
    document.body.classList.remove('live-mode', 'chapter-mode');
    state.activeToken = ++state.runSeq;
    state.phase = 'select';
    state.selection = null;
    state.pendingSelection = null;
    state.drag = null;
    state.blocks = [];
    state.translations = [];
    state.failed = new Set();
    state.detected = '';
    state.originalShown = false;
    state.glossary = [];
    state.historySaved = false;
    state.verticalMode = false;
    state.bubbleMode = false;
    state.liveWanted = false;
    document.body.dataset.phase = 'select';
    document.body.classList.remove('show-original');
    resetUiToSelect();
    updateOriginalButton();
    if (!silent) {
      els.ovLang.disabled = false;
      setLangPair('');
    }
  }

  async function copyWithFeedback(button, text, okMessage, idleTitle, timerKey) {
    if (!text) return;
    try {
      if (IS_TAURI) {
        await invoke('clipboard_write', { text });
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard unavailable');
      }
      button.classList.add('is-copied');
      button.title = 'Скопировано';
      clearTimeout(state[timerKey]);
      state[timerKey] = setTimeout(() => {
        button.classList.remove('is-copied');
        button.title = idleTitle;
      }, 1600);
      showTestToast(okMessage);
    } catch (_) {
      showTestToast('Не удалось скопировать текст', true);
    }
  }

  function copyTranslation() {
    return copyWithFeedback(els.copyBtn, collectTranslatedText(), 'Перевод скопирован', 'Копировать перевод', 'copyTimer');
  }

  function copyOriginalText() {
    return copyWithFeedback(els.copyOriginalBtn, blocksOriginalText(), 'Оригинал скопирован', 'Копировать оригинал', 'copyOriginalTimer');
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function buildScreenFilename() {
    const now = new Date();
    const stamp = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())
      + '_' + pad2(now.getHours()) + '-' + pad2(now.getMinutes());
    return 'NovelLingo-экран-' + stamp + '.txt';
  }

  async function saveTranslationFile() {
    const text = collectTranslatedText();
    if (!text) return;
    if (!IS_TAURI) {
      showTestToast('Сохранение доступно в настольном приложении');
      return;
    }
    const filename = buildScreenFilename();
    try {
      const path = await invoke('save_translation', { content: text, filename: filename });
      const name = String(path || '').split(/[\\/]/).pop() || filename;
      showTestToast('Сохранено в «Загрузки»: ' + name);
    } catch (raw) {
      const error = normalizeError(raw);
      showTestToast(error.message || 'Не удалось сохранить файл', true);
    }
  }

  // ---------------------------------------------------------------------------
  // Обновление снимка, режим субтитров
  // ---------------------------------------------------------------------------

  async function updateShotFromSession(session) {
    if (!session || !session.dataUrl) return;
    state.sessionId = session.id;
    state.shotW = session.width;
    state.shotH = session.height;
    state.originX = session.x || 0;
    state.originY = session.y || 0;
    const crop = session.crop || null;
    state.shotCrop = crop ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : null;
    els.shot.src = session.dataUrl;
    try {
      if (els.shot.decode) await els.shot.decode();
    } catch (_) { /* ignore */ }
    updateStageScale();
    try {
      const iw = els.shot.naturalWidth || (crop ? crop.w : state.shotW);
      const ih = els.shot.naturalHeight || (crop ? crop.h : state.shotH);
      const canvas = document.createElement('canvas');
      canvas.width = iw;
      canvas.height = ih;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(els.shot, 0, 0, iw, ih);
      state.shotCanvas = canvas;
      state.shotImageData = ctx.getImageData(0, 0, iw, ih);
    } catch (_) {
      state.shotCanvas = null;
      state.shotImageData = null;
    }
  }

  function updateLiveButton() {
    if (!els.liveBtn) return;
    els.liveBtn.classList.toggle('is-live', state.liveActive);
    els.liveBtn.classList.toggle('is-active', state.liveActive);
    const label = state.liveActive ? 'Остановить режим субтитров' : 'Режим субтитров: периодически обновлять область';
    els.liveBtn.title = label;
    els.liveBtn.setAttribute('aria-label', label);
    els.liveBtn.setAttribute('aria-pressed', state.liveActive ? 'true' : 'false');
  }

  function leaveLivePresentation() {
    clearTimeout(state.liveBadgeTimer);
    state.liveBadgeVisible = false;
    if (els.liveBadge) els.liveBadge.hidden = true;
    if (els.cards) els.cards.style.visibility = '';
    if (els.shot) els.shot.style.visibility = '';
    // Live-циклы заменили полноэкранный снимок маленьким фрагментом —
    // возвращаем исходный кадр, если оверлей остаётся открытым.
    if (state.liveBaseShot) {
      try {
        els.shot.src = state.liveBaseShot.src;
        state.shotImageData = state.liveBaseShot.data;
        state.shotCanvas = state.liveBaseShot.canvas;
        state.shotCrop = state.liveBaseShot.crop;
      } catch (_) { /* ignore */ }
      state.liveBaseShot = null;
      updateStageScale();
    }
    state.liveCardsStale = false;
    document.body.classList.remove('live-mode');
    state.liveCaptureExcluded = false;
    if (!state.livePresentation) return;
    state.livePresentation = false;
    if (IS_TAURI) invoke('set_overlay_live', { enabled: false }).catch(() => {});
  }

  function showLiveBadge() {
    if (!els.liveBadge || !els.liveBadgeText) return;
    let hotkey = 'Ctrl+Alt+L';
    try { hotkey = localStorage.getItem('novelingo.liveHotkey') || hotkey; } catch (_) { /* ignore */ }
    els.liveBadgeText.textContent = 'Субтитры · остановить: ' + hotkey + ' или трей → «Остановить субтитры»';
    els.liveBadge.hidden = false;
    state.liveBadgeVisible = true;
    clearTimeout(state.liveBadgeTimer);
    state.liveBadgeTimer = setTimeout(() => {
      state.liveBadgeVisible = false;
      if (els.liveBadge) els.liveBadge.hidden = true;
    }, 6500);
  }

  function stopLive(keepWanted) {
    clearTimeout(state.liveTimer);
    state.liveTimer = null;
    state.liveActive = false;
    state.liveBusy = false;
    state.liveRect = null;
    state.liveErrors = 0;
    state.liveOcrPass = '';
    state.liveTextKey = '';
    state.liveCardsStale = false;
    state.liveFrameSig = '';
    if (keepWanted !== true) state.liveWanted = false;
    // Отменяем незавершённый цикл OCR/перевода, чтобы он не обновил оверлей после остановки.
    state.activeToken = ++state.runSeq;
    leaveLivePresentation();
    updateLiveButton();
  }

  function scheduleLive(delay) {
    clearTimeout(state.liveTimer);
    state.liveTimer = null;
    if (!state.liveActive) return;
    const token = state.activeToken;
    state.liveTimer = setTimeout(() => {
      state.liveTimer = null;
      if (!state.liveActive || token !== state.activeToken) return;
      runLiveCycle();
    }, delay == null ? 1000 : delay);
  }

  function startLive() {
    if (!state.blocks.length || !state.selection) return;
    state.liveWanted = true;
    state.liveActive = true;
    state.liveBusy = false;
    state.liveRect = { x: state.selection.x, y: state.selection.y, w: state.selection.w, h: state.selection.h };
    state.liveErrors = 0;
    // Запоминаем исходный текст и язык, чтобы не переводить ту же реплику заново
    // и не запускать повторное автоопределение на каждом кадре.
    state.liveTextKey = state.blocks.map((b) => b.text).join('\n');
    state.liveOcrPass = (state.passName === 'eng+spa' && state.language === 'auto') ? 'eng+spa' : '';
    state.liveCardsStale = false;
    state.liveFrameSig = '';
    if (!state.liveBaseShot) {
      state.liveBaseShot = {
        src: els.shot.src,
        data: state.shotImageData,
        canvas: state.shotCanvas,
        crop: state.shotCrop
      };
    }
    // Живой режим: окно становится прозрачным и пропускает мышь/клавиатуру
    // к приложению под ним. Снимок экрана больше не показывается — только карточки.
    state.livePresentation = true;
    document.body.classList.add('live-mode');
    showToolbar(false);
    showHint(false);
    hideMessage();
    hideToast();
    state.liveCaptureExcluded = false;
    if (IS_TAURI) {
      // Бэкенд исключает прозрачный оверлей из захвата экрана (WDA_EXCLUDEFROMCAPTURE):
      // тогда карточки остаются на экране даже в момент снимка и не мигают.
      invoke('set_overlay_live', { enabled: true })
        .then((excluded) => {
          if (state.liveActive) state.liveCaptureExcluded = Boolean(excluded);
        })
        .catch(() => {});
    }
    updateLiveButton();
    showLiveBadge();
    // Даём кадру под прозрачным окном появиться и сразу запускаем первый цикл.
    scheduleLive(250);
  }

  function toggleLive() {
    if (state.liveActive) {
      const count = translatedCount();
      stopLive();
      if (count > 0) setStatus('Готово · ' + count + ' ' + plural(count, ['абзац', 'абзаца', 'абзацев']), 'success');
      showTestToast('Режим субтитров остановлен');
      return;
    }
    if (!state.blocks.length || !state.selection) {
      showTestToast('Сначала переведите область, затем включите субтитры', true);
      return;
    }
    startLive();
    showTestToast('Субтитры включены: область обновляется автоматически');
  }

  async function runLiveCycle() {
    if (!state.liveActive || !state.liveRect) return;
    if (!IS_TAURI) {
      stopLive();
      setStatus('Режим субтитров доступен в приложении', 'muted');
      return;
    }
    const rect = { x: state.liveRect.x, y: state.liveRect.y, w: state.liveRect.w, h: state.liveRect.h };
    let frame = null;
    // Если Windows поддерживает исключение окна из захвата, карточки не прячем
    // вообще: субтитры остаются на экране и во время снимка, без мигания.
    const mustHide = !state.liveCaptureExcluded;
    const badgeWasVisible = Boolean(els.liveBadge && !els.liveBadge.hidden);
    const restoreCards = () => {
      if (!mustHide || !els.cards) return;
      els.cards.style.visibility = '';
      if (state.liveActive) rerenderCards();
    };
    const restoreBadge = () => {
      if (!mustHide) return;
      if (badgeWasVisible && state.liveBadgeVisible && els.liveBadge) els.liveBadge.hidden = false;
    };
    try {
      if (mustHide) {
        // Запасной путь для старых сборок Windows: убираем карточки и бейдж
        // на ~110 мс, чтобы захват получил чистый кадр приложения под оверлеем.
        if (els.cards) {
          els.cards.innerHTML = '';
          els.cards.style.visibility = 'hidden';
        }
        if (els.liveBadge) els.liveBadge.hidden = true;
        await new Promise((resolve) => setTimeout(resolve, 110));
      }
      // Захватываем только область субтитров в абсолютных координатах экрана.
      // Если пиксели не изменились, бэкенд не кодирует PNG и не шлёт картинку.
      frame = await invoke('live_capture', {
        x: state.originX + rect.x,
        y: state.originY + rect.y,
        width: rect.w,
        height: rect.h,
        lastSignature: state.liveFrameSig || ''
      });
    } catch (raw) {
      restoreCards();
      restoreBadge();
      if (!state.liveActive) return;
      state.liveErrors = (state.liveErrors || 0) + 1;
      if (state.liveErrors >= 3) {
        stopLive();
        setStatus('Субтитры остановлены: нет захвата экрана', 'error');
        showActions({ original: state.blocks.length > 0, copy: translatedCount() > 0, copyOriginal: state.blocks.length > 0, save: translatedCount() > 0, reselect: true, retry: false });
      } else {
        scheduleLive(350);
      }
      return;
    }
    restoreCards();
    restoreBadge();
    if (!state.liveActive || !frame) return;
    if (frame.unchanged) {
      state.liveErrors = 0;
      scheduleLive(95);
      return;
    }
    state.liveFrameSig = frame.signature || '';
    const session = frame.session;
    if (!session) {
      scheduleLive(120);
      return;
    }
    try {
      await updateShotFromSession(session);
      if (!state.liveActive) return;
      state.liveErrors = 0;
      setSpinner(true);
      setStatus('Субтитры · обновляю…', '');
      startProcessing(rect, { liveCycle: true });
    } catch (_) {
      state.liveFrameSig = '';
      scheduleLive(600);
    }
  }

  // ---------------------------------------------------------------------------
  // Сбор главы целиком
  // ---------------------------------------------------------------------------

  function showChapterPanel(visible) {
    if (els.chapterPanel) els.chapterPanel.hidden = !visible;
  }

  function chapterSetPhase(phase) {
    if (!els.chapterPanel) return;
    const capturing = phase === 'capturing';
    const done = phase === 'done';
    els.chapterPanel.dataset.phase = phase;
    if (els.cpStopBtn) {
      els.cpStopBtn.hidden = !capturing;
      els.cpStopBtn.disabled = false;
      const label = els.cpStopBtn.querySelector('span');
      if (label) label.textContent = 'Остановить и перевести';
    }
    if (els.cpLibraryBtn) els.cpLibraryBtn.hidden = !done;
    if (els.cpEpubBtn) els.cpEpubBtn.hidden = !done;
    if (els.cpTxtBtn) els.cpTxtBtn.hidden = !done;
    if (els.cpCopyBtn) els.cpCopyBtn.hidden = !done;
    if (els.cpCloseBtn) els.cpCloseBtn.hidden = !done;
    if (els.cpCancelBtn) els.cpCancelBtn.hidden = done;
    if (els.cpModel) els.cpModel.textContent = (state.paddleEnabled && PADDLE && !paddleUnavailable) ? 'PaddleOCR + Tesseract' : 'Tesseract';
  }

  function chapterActive(token) {
    return Boolean(state.chapter && state.chapter.token === token && !state.chapter.cancelled);
  }

  function renderChapterPreview(chapter) {
    if (!els.cpPreview) return;
    const phase = chapter.phase;
    let html = '';
    if (!chapter.paragraphs.length) {
      html = '<div class="cp-placeholder">Пока нет распознанного текста…</div>';
    } else if (phase === 'capturing') {
      const list = chapter.paragraphs.slice(-12);
      html = (chapter.paragraphs.length > 12 ? '<div class="cp-more">… предыдущие абзацы выше</div>' : '') +
        list.map((p) => '<p class="cp-orig">' + escapeHtml(p.src) + '</p>').join('');
    } else {
      html = chapter.paragraphs.map((p) => {
        if (p.tr) {
          return '<div class="cp-pair"><p class="cp-tr">' + escapeHtml(p.tr) + '</p>' +
            (state.bilingual ? '<p class="cp-orig">' + escapeHtml(p.src) + '</p>' : '') + '</div>';
        }
        return '<p class="cp-orig cp-pending">' + escapeHtml(p.src) + '</p>';
      }).join('');
    }
    els.cpPreview.innerHTML = html;
    if (phase !== 'done') els.cpPreview.scrollTop = els.cpPreview.scrollHeight;
  }

  function updateChapterPanel(chapter) {
    if (!els.chapterPanel || !chapter) return;
    const total = chapter.paragraphs.length;
    const done = chapter.translated || 0;
    let percent = 100;
    if (chapter.phase === 'capturing') percent = Math.min(90, 8 + chapter.steps * 7);
    else if (chapter.phase === 'translating') percent = 30 + (total ? 70 * done / total : 70);
    if (els.cpProgressFill) els.cpProgressFill.style.width = percent.toFixed(1) + '%';
    if (els.cpSteps) els.cpSteps.textContent = 'Шаг ' + chapter.steps;
    if (els.cpParagraphs) els.cpParagraphs.textContent = 'Абзацев: ' + total;
    if (els.cpTranslated) els.cpTranslated.textContent = 'Переведено: ' + done;
    if (els.cpTitle) {
      els.cpTitle.textContent = chapter.phase === 'capturing' ? 'Сбор главы'
        : (chapter.phase === 'translating' ? 'Перевожу главу' : 'Глава собрана');
    }
    if (els.cpSubtitle) {
      if (chapter.phase === 'capturing') {
        els.cpSubtitle.textContent = chapter.steps === 0
          ? 'Распознаю первый экран…'
          : 'Прокручиваю страницу и склеиваю абзацы… шаг ' + chapter.steps;
      } else if (chapter.phase === 'translating') {
        els.cpSubtitle.textContent = 'Переведено ' + done + ' из ' + total + (chapter.failed ? ' · ошибок: ' + chapter.failed : '');
      } else {
        els.cpSubtitle.textContent = 'Абзацев: ' + total + ' · переведено: ' + done +
          (chapter.failed ? ' · не удалось: ' + chapter.failed : '') +
          (chapter.savedBookId ? ' · сохранено в библиотеку' : '');
      }
    }
    renderChapterPreview(chapter);
  }

  function applyChapterFrame(chapter, evaluation) {
    if (!evaluation || !evaluation.blocks || !evaluation.blocks.length) return;
    const result = chapter.stitcher.addFrame(evaluation.blocks.map((block) => block.text));
    for (const src of result.added) chapter.paragraphs.push({ src, tr: '' });
    if (evaluation.translateSource && evaluation.translateSource !== 'auto' && !chapter.autoDetected) {
      chapter.autoDetected = evaluation.translateSource;
    }
  }

  function runQueuedOcr(job, token) {
    const promise = ocrQueue.then(() => {
      ensureActive(token);
      return performOcr(job, token);
    });
    ocrQueue = promise.catch(() => {});
    return promise;
  }

  function cancelChapter() {
    if (state.chapter) state.chapter.cancelled = true;
    state.activeToken = ++state.runSeq;
    backToSelect(false);
  }

  async function startChapterCapture(rect) {
    if (!STITCH || !EPUB) {
      showTestToast('Модуль сборки главы не загружен', true);
      return;
    }
    stopLive();
    showHint(false);
    hideMessage();
    hideToast();
    clearCards();
    els.toolbar.hidden = true;
    document.body.classList.remove('live-mode');
    document.body.classList.add('chapter-mode');
    document.body.dataset.phase = 'chapter';
    state.chapterArmed = false;

    const token = ++state.runSeq;
    state.activeToken = token;
    const chapter = {
      token,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) },
      stitcher: STITCH.createStitcher(),
      paragraphs: [],
      steps: 0,
      noNew: 0,
      cancelled: false,
      stopRequested: false,
      phase: 'capturing',
      translated: 0,
      failed: 0,
      lastError: null,
      baseSource: 'auto',
      autoDetected: '',
      sourceLang: 'auto',
      bookTitle: '',
      bookId: '',
      savedBookId: '',
      srcText: '',
      outText: ''
    };
    state.chapter = chapter;
    state.selection = { x: chapter.rect.x, y: chapter.rect.y, w: chapter.rect.w, h: chapter.rect.h };
    state.pendingSelection = state.selection;
    state.blocks = [];
    state.translations = [];
    els.selBox.hidden = false;
    setSelectionBox(chapter.rect);
    showChapterPanel(true);
    chapterSetPhase('capturing');
    updateChapterPanel(chapter);

    if (IS_TAURI) {
      invoke('remember_selection', {
        x: chapter.rect.x, y: chapter.rect.y, width: chapter.rect.w, height: chapter.rect.h,
        sw: state.shotW, sh: state.shotH
      }).catch(() => {});
    }

    try {
      const firstJob = prepareOcrJob(chapter.rect);
      chapter.baseSource = firstJob.lang || 'auto';
      const firstEvaluation = await runQueuedOcr(firstJob, token);
      if (!chapterActive(token)) return;
      applyChapterFrame(chapter, firstEvaluation);
      updateChapterPanel(chapter);

      while (chapterActive(token) && !chapter.stopRequested && chapter.steps < CHAPTER_MAX_STEPS) {
        chapter.steps += 1;
        if (els.cpSubtitle) els.cpSubtitle.textContent = 'Прокручиваю страницу… шаг ' + chapter.steps;
        const notches = clamp(Math.round(chapter.rect.h * 0.55 / 100), 2, 9);
        const session = await invoke('chapter_scroll_capture', {
          x: chapter.rect.x, y: chapter.rect.y, width: chapter.rect.w, height: chapter.rect.h,
          notches, delayMs: CHAPTER_SCROLL_DELAY
        });
        if (!chapterActive(token)) return;
        if (!session) break;
        await updateShotFromSession(session);
        if (!chapterActive(token)) return;
        setSelectionBox(chapter.rect);
        const job = prepareOcrJob(chapter.rect);
        const evaluation = await runQueuedOcr(job, token);
        if (!chapterActive(token)) return;
        const before = chapter.paragraphs.length;
        applyChapterFrame(chapter, evaluation);
        if (chapter.paragraphs.length === before) {
          chapter.noNew += 1;
          if (chapter.noNew >= 2) break;
        } else {
          chapter.noNew = 0;
        }
        updateChapterPanel(chapter);
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    } catch (error) {
      if (!chapterActive(token) || isCancelled(error)) return;
      chapter.lastError = normalizeError(error);
    }
    if (!chapterActive(token)) return;

    if (!chapter.paragraphs.length) {
      showTestToast('Текст не найден — выделите область с текстом главы ещё раз', true);
      cancelChapter();
      return;
    }
    await translateChapter(chapter, token);
  }

  async function translateChapter(chapter, token) {
    chapter.phase = 'translating';
    chapter.translated = 0;
    chapter.failed = 0;
    chapter.lastError = null;
    chapterSetPhase('translating');
    updateChapterPanel(chapter);

    const glossary = Glossary ? Glossary.loadGlossary() : [];
    const total = chapter.paragraphs.length;
    const base = chapter.baseSource !== 'auto' ? chapter.baseSource : (chapter.autoDetected || 'auto');
    let detectedFromApi = '';
    let cursor = 0;
    let done = 0;

    const worker = async () => {
      while (chapterActive(token)) {
        const index = cursor++;
        if (index >= total) return;
        const item = chapter.paragraphs[index];
        if (item.tr) {
          done += 1;
          chapter.translated += 1;
          updateChapterPanel(chapter);
          continue;
        }
        const source = (glossary.length && base === 'auto' && detectedFromApi) ? detectedFromApi : base;
        try {
          const requestText = glossary.length ? Glossary.applyGlossary(item.src, glossary) : item.src;
          const result = await translateWithRetry(requestText, source, token);
          if (!chapterActive(token)) return;
          item.tr = result.text || '';
          if (result.detected) {
            const detected = normalizeDetected(result.detected);
            if (detected) {
              detectedFromApi = detected;
              if (chapter.baseSource === 'auto' && !chapter.autoDetected) chapter.autoDetected = detected;
            }
          }
          chapter.translated += 1;
        } catch (raw) {
          if (isCancelled(raw)) return;
          chapter.failed += 1;
          chapter.lastError = normalizeError(raw);
        }
        done += 1;
        updateChapterPanel(chapter);
      }
    };
    await Promise.all([worker(), worker()]);
    if (!chapterActive(token)) return;

    const translatedParas = chapter.paragraphs.filter((item) => item.tr).length;
    chapter.translated = translatedParas;
    chapter.failed = total - translatedParas;
    chapter.phase = 'done';
    await finishChapter(chapter, token);
  }

  async function finishChapter(chapter, token) {
    const total = chapter.paragraphs.length;
    chapter.srcText = chapter.paragraphs.map((item) => item.src).join('\n\n');
    chapter.outText = chapter.paragraphs.map((item) => item.tr || '').filter(Boolean).join('\n\n');
    const heading = chapter.paragraphs.map((item) => item.src).find((line) => line.length >= 3 && line.length <= 70) || 'Собранная глава';
    chapter.bookTitle = heading.replace(/[.!?…]+$/g, '').trim().slice(0, 70) || 'Собранная глава';
    let sourceLang = chapter.baseSource !== 'auto' ? chapter.baseSource : (chapter.autoDetected || 'auto');
    if (['en', 'es', 'zh-CN', 'ja'].indexOf(sourceLang) === -1) sourceLang = 'auto';
    chapter.sourceLang = sourceLang;
    chapter.bookId = 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    chapterSetPhase('done');
    if (els.cpCopyBtn) els.cpCopyBtn.hidden = !chapter.outText;
    if (els.cpLibraryBtn) els.cpLibraryBtn.hidden = !chapter.savedBookId;
    updateChapterPanel(chapter);
    if (els.cpPreview) els.cpPreview.scrollTop = 0;

    if (IS_TAURI) {
      try {
        const book = await invoke('library_add_book', {
          book: {
            id: chapter.bookId,
            title: chapter.bookTitle,
            author: 'NovelLingo · сбор с экрана',
            sourceLang: chapter.sourceLang,
            chapters: [{
              id: 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              title: 'Глава целиком',
              sourceLang: chapter.sourceLang,
              src: chapter.srcText,
              out: chapter.outText
            }]
          }
        });
        if (!chapterActive(token)) return;
        chapter.savedBookId = book && book.id ? book.id : chapter.bookId;
      } catch (error) {
        if (!chapterActive(token)) return;
        chapter.lastError = normalizeError(error);
      }
    }
    if (els.cpLibraryBtn) els.cpLibraryBtn.hidden = !chapter.savedBookId;
    if (chapter.phase === 'done') updateChapterPanel(chapter);
  }

  function safeStem(text) {
    return String(text || 'NovelLingo').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 70) || 'NovelLingo';
  }

  async function saveChapterFile(kind) {
    const chapter = state.chapter;
    if (!chapter || chapter.phase !== 'done' || !chapter.srcText) return;
    if (!IS_TAURI) {
      showTestToast('Сохранение доступно в настольном приложении');
      return;
    }
    const book = {
      id: chapter.bookId,
      title: chapter.bookTitle,
      author: 'NovelLingo',
      sourceLang: chapter.sourceLang,
      chapters: [{ title: 'Глава целиком', sourceLang: chapter.sourceLang, src: chapter.srcText, out: chapter.outText }]
    };
    try {
      if (kind === 'epub') {
        if (!EPUB) throw new Error('Модуль EPUB не загружен.');
        const bytes = EPUB.buildEpub(book);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        const filename = safeStem(chapter.bookTitle) + '.epub';
        const path = await invoke('save_export', { content: btoa(binary), filename, encoding: 'base64' });
        showTestToast('EPUB сохранён: ' + (String(path || '').split(/[\\/]/).pop() || filename));
      } else {
        if (!EPUB) throw new Error('Модуль EPUB не загружен.');
        const text = EPUB.bookToTxt(book, { bilingual: false });
        const filename = safeStem(chapter.bookTitle) + '.txt';
        const path = await invoke('save_export', { content: text, filename });
        showTestToast('TXT сохранён: ' + (String(path || '').split(/[\\/]/).pop() || filename));
      }
    } catch (raw) {
      const error = normalizeError(raw);
      showTestToast(error.message || 'Не удалось сохранить файл', true);
    }
  }

  function copyChapterTranslation() {
    const chapter = state.chapter;
    if (!chapter) return;
    const text = chapter.outText || chapter.srcText;
    if (!text) { showTestToast('Нет текста для копирования', true); return; }
    const request = IS_TAURI ? invoke('clipboard_write', { text })
      : (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('clipboard')));
    request
      .then(() => showTestToast(chapter.outText ? 'Перевод главы скопирован' : 'Оригинал главы скопирован'))
      .catch(() => showTestToast('Не удалось скопировать текст', true));
  }

  function openChapterInLibrary() {
    const chapter = state.chapter;
    if (!chapter || !chapter.savedBookId) return;
    invoke('show_library', { bookId: chapter.savedBookId })
      .then(() => invoke('close_overlay').catch(() => {}))
      .catch((raw) => {
        const error = normalizeError(raw);
        showTestToast(error.message || 'Не удалось открыть библиотеку', true);
      });
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------

  function bindEvents() {
    els.stage.addEventListener('pointerdown', onPointerDown);
    els.stage.addEventListener('pointermove', onPointerMove);
    els.stage.addEventListener('pointerup', onPointerUp);
    els.stage.addEventListener('pointercancel', onPointerCancel);

    els.ovLang.addEventListener('change', () => {
      state.language = normalizeLanguage(els.ovLang.value);
      try { localStorage.setItem(LANG_KEY, state.language); } catch (_) { /* ignore */ }
      if (state.liveActive) stopLive();
      if (state.phase !== 'select' && state.pendingSelection && state.phase !== 'processing') {
        startProcessing(state.pendingSelection);
      }
    });

    els.retryBtn.addEventListener('click', () => {
      if (state.phase === 'error' && !state.blocks.length && state.pendingSelection) retryOcr();
      else retryFailed();
    });
    els.originalBtn.addEventListener('click', toggleOriginal);
    els.copyBtn.addEventListener('click', copyTranslation);
    els.copyOriginalBtn.addEventListener('click', copyOriginalText);
    els.saveBtn.addEventListener('click', saveTranslationFile);
    els.reselectBtn.addEventListener('click', () => backToSelect(false));
    els.closeBtn.addEventListener('click', closeOverlayWindow);
    if (els.bilingualBtn) els.bilingualBtn.addEventListener('click', toggleBilingual);
    if (els.liveBtn) els.liveBtn.addEventListener('click', toggleLive);
    if (els.hintChapterBtn) {
      els.hintChapterBtn.addEventListener('click', () => {
        if (state.phase !== 'select') return;
        setHintForChapter(true);
        showTestToast('Выделите область с текстом главы');
      });
    }
    if (els.cpStopBtn) {
      els.cpStopBtn.addEventListener('click', () => {
        const chapter = state.chapter;
        if (!chapter || chapter.phase !== 'capturing') return;
        chapter.stopRequested = true;
        els.cpStopBtn.disabled = true;
        const label = els.cpStopBtn.querySelector('span');
        if (label) label.textContent = 'Останавливаю…';
      });
    }
    if (els.cpCancelBtn) els.cpCancelBtn.addEventListener('click', cancelChapter);
    if (els.cpCloseBtn) els.cpCloseBtn.addEventListener('click', closeOverlayWindow);
    if (els.cpLibraryBtn) els.cpLibraryBtn.addEventListener('click', openChapterInLibrary);
    if (els.cpEpubBtn) els.cpEpubBtn.addEventListener('click', () => saveChapterFile('epub'));
    if (els.cpTxtBtn) els.cpTxtBtn.addEventListener('click', () => saveChapterFile('txt'));
    if (els.cpCopyBtn) els.cpCopyBtn.addEventListener('click', copyChapterTranslation);

    window.addEventListener('resize', updateStageScale);

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (state.chapter) cancelChapter();
        else closeOverlayWindow();
        return;
      }
      const target = event.target;
      const formTarget = target && target.closest && target.closest('button, select, input, textarea, a');
      if (event.key === 'Enter' && state.phase === 'select' && !formTarget) {
        event.preventDefault();
        const full = { x: 0, y: 0, w: state.shotW, h: state.shotH };
        if (state.chapterArmed) startChapterCapture(full);
        else startProcessing(full);
        return;
      }
      if ((event.key === ' ' || event.code === 'Space') && !formTarget && state.blocks.length > 0) {
        event.preventDefault();
        toggleOriginal();
      }
    });

    if (IS_TAURI) {
      TAURI.event.listen('novelingo://capture', () => { pullSession(); });
      TAURI.event.listen('novelingo://stop-live', () => {
        stopLive();
        closeOverlayWindow();
      });
      window.addEventListener('focus', () => { pullSession(); });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) pullSession();
      });
    }
  }

  function init() {
    let saved = 'auto';
    try {
      saved = localStorage.getItem(LANG_KEY) || 'auto';
      state.paddleEnabled = localStorage.getItem('novelingo.paddleOcr') !== '0';
      state.bilingual = localStorage.getItem(BILINGUAL_KEY) === '1';
    } catch (_) { /* ignore */ }
    state.language = normalizeLanguage(saved);
    els.ovLang.value = state.language;
    state.hintDefaultHtml = els.hintDetail ? els.hintDetail.innerHTML : '';
    state.hintDefaultTitle = els.hintTitle ? els.hintTitle.textContent : '';
    bindEvents();
    if (IS_TAURI) {
      pullSession();
      // Прогреваем OCR-движок в фоне, чтобы первый захват экрана переводился быстрее.
      setTimeout(() => {
        ocrQueue = ocrQueue.then(() => ensureOcrWorker('eng+spa')).catch(() => {});
      }, 1100);
    }
  }

  // Тестовый доступ из браузерной песочницы (не используется в Tauri).
  window.__OV_TEST__ = {
    state,
    startProcessing,
    backToSelect,
    retryFailed,
    async loadTestImage(url, lang) {
      if (lang) {
        state.language = normalizeLanguage(lang);
        els.ovLang.value = state.language;
      }
      const image = new Image();
      image.src = url;
      await image.decode();
      const session = {
        id: 900000 + (++state.testSeq),
        dataUrl: url,
        width: image.naturalWidth,
        height: image.naturalHeight,
        x: 0,
        y: 0,
        autoRect: null,
        live: false,
        chapter: false
      };
      await applySession(session);
      return { width: image.naturalWidth, height: image.naturalHeight };
    },
    toggleBilingual,
    setHintForChapter,
    startChapterCapture,
    toggleLive,
    getChapter: () => state.chapter
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
