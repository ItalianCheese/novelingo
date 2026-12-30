/*
 * NovelLingo — логика приложения.
 * Работает внутри Tauri (нативный бэкенд) и в обычном браузере (резервный fetch).
 */
(function () {
  'use strict';

  const Chunker = window.NovelChunker;
  const Glossary = window.NovelGlossary;
  const TAURI = window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null;
  const IS_TAURI = Boolean(TAURI);
  if (IS_TAURI) document.documentElement.classList.add('is-tauri');

  // ---------------------------------------------------------------------------
  // Константы и справочники
  // ---------------------------------------------------------------------------

  const TARGET_LANG = 'ru';
  const MAX_CHARS = Chunker.MAX_CHARS;
  const CHUNK_SIZE = Chunker.CHUNK_SIZE;
  const CACHE_LIMIT = 2400;
  const MAX_ATTEMPTS = 5;
  const MAX_HISTORY = 12;
  const MAX_HISTORY_TEXT = 20000;
  const CONCURRENCY = 2;
  const STORAGE_KEYS = {
    theme: 'novelingo.theme',
    source: 'novelingo.source',
    history: 'novelingo.history.v1',
    mode: 'novelingo.mode',
    screenLang: 'novelingo.screenLang',
    cardStyle: 'novelingo.cardStyle',
    cardFont: 'novelingo.cardFont',
    paddleOcr: 'novelingo.paddleOcr',
    updateUrl: 'novelingo.updateUrl'
  };
  const MODE_NOTE_TEXT = 'До 200 000 знаков · библиотека и история хранятся локально';
  const LIBRARY_NOTE_TEXT = 'Книги и прогресс чтения хранятся в SQLite на этом компьютере';
  const COMIC_NOTE_TEXT = 'Манга и манхва: CBZ/ZIP или папка · перевод по пузырям';
  const HOTKEY_ACTIONS = ['select', 'full', 'repeat', 'hover', 'live', 'chapter', 'clipboard'];
  const ACTION_DEFAULTS = {
    select: 'Ctrl+Alt+T', full: 'Ctrl+Alt+F', repeat: 'Ctrl+Alt+R',
    hover: 'Alt+Q', live: 'Ctrl+Alt+L', chapter: 'Ctrl+Alt+C', clipboard: 'Ctrl+Alt+V'
  };
  const ACTION_TITLES = {
    select: 'Перевести область',
    full: 'Перевести весь экран',
    repeat: 'Повторить последнюю область',
    hover: 'Перевести абзац под курсором',
    live: 'Режим субтитров',
    chapter: 'Собрать главу целиком',
    clipboard: 'Перевести буфер обмена'
  };
  const HOTKEY_HINT_DEFAULT = 'Нажмите на поле и введите клавишу или сочетание: можно одиночную букву, цифру, F1–F12 или «Ё» (клавиша слева от цифры 1), а также сочетание с Ctrl / Alt / Shift. Одиночные клавиши срабатывают в любой программе — выбирайте их осознанно. Esc — отмена; занятое сочетание не применится.';
  const CARD_FONTS = ['sans', 'serif'];
  // Публичный манифест обновлений NovelLingo. Используется, если пользователь
  // не указал свой адрес в настройках.
  const DEFAULT_UPDATE_URL = 'https://raw.githubusercontent.com/ItalianCheese/novelingo/main/update.json';

  function savedUpdateUrl() {
    const saved = storageGet(STORAGE_KEYS.updateUrl);
    return saved && saved.trim() ? saved.trim() : DEFAULT_UPDATE_URL;
  }

  const LANG_INFO = {
    en: { name: 'Английский', code: 'EN', key: 'en' },
    es: { name: 'Испанский', code: 'ES', key: 'es' },
    'zh-CN': { name: 'Китайский', code: 'ZH', key: 'zh' },
    ja: { name: 'Японский', code: 'JA', key: 'ja' },
    ko: { name: 'Корейский', code: 'KO', key: 'ko' },
    ru: { name: 'Русский', code: 'RU', key: 'ru' }
  };
  const EXTRA_LANG_NAMES = {
    de: 'Немецкий', fr: 'Французский', it: 'Итальянский', pt: 'Португальский',
    ko: 'Корейский', ar: 'Арабский', tr: 'Турецкий', pl: 'Польский',
    uk: 'Украинский', vi: 'Вьетнамский', th: 'Тайский', id: 'Индонезийский',
    nl: 'Нидерландский', sv: 'Шведский', hi: 'Хинди'
  };
  const ALLOWED_SOURCES = new Set(['auto', 'en', 'es', 'zh-CN', 'ja', 'ko']);
  const RETRYABLE = new Set(['rate_limit', 'network', 'timeout', 'server', 'parse']);
  const RETRY_BASE_DELAY = { rate_limit: 2200, timeout: 1100, network: 900, server: 1400, parse: 450 };
  const MAX_DELAY = 15000;

  const EXAMPLE_TEXT = [
    'The Lantern Keeper of Veyra',
    '',
    'The morning sun rose over the quiet village of Veyra, painting the rooftops in gold. Elian pulled his cloak tighter and looked at the letter in his hand. The seal was broken, but the words inside were still clear.',
    '',
    '"The Lantern will burn out before the next moon," it read. "Find the Keeper before the light dies."',
    '',
    'He had never left the valley. Yet the road beyond the hills seemed to be waiting for him, as if it had known his name long before he was born.'
  ].join('\n');

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);
  const els = {
    titlebar: $('titlebar'),
    historyBtn: $('historyBtn'),
    historyCount: $('historyCount'),
    themeBtn: $('themeBtn'),
    settingsBtn: $('settingsBtn'),
    tabBtnScreen: $('tabBtnScreen'),
    tabBtnText: $('tabBtnText'),
    tabBtnLibrary: $('tabBtnLibrary'),
    tabBtnComic: $('tabBtnComic'),
    paneScreen: $('paneScreen'),
    paneText: $('paneText'),
    paneLibrary: $('paneLibrary'),
    paneComic: $('paneComic'),
    collectChapterBtn: $('collectChapterBtn'),
    hoverBtn: $('hoverBtn'),
    liveBtn: $('liveBtn'),
    toLibraryBtn: $('toLibraryBtn'),
    ttsBtn: $('ttsBtn'),
    modeNoteText: $('modeNoteText'),
    screenTranslateBtn: $('screenTranslateBtn'),
    screenBtnLabel: $('screenBtnLabel'),
    screenLang: $('screenLang'),
    fullScreenBtn: $('fullScreenBtn'),
    repeatRegionBtn: $('repeatRegionBtn'),
    winMin: $('winMin'),
    winMax: $('winMax'),
    winMaxIcon: $('winMaxIcon'),
    winClose: $('winClose'),
    translateBtn: $('translateBtn'),
    translateLabel: $('translateLabel'),
    translateKbd: $('translateKbd'),
    sourceLang: $('sourceLang'),
    editorWrap: $('editorWrap'),
    sourceText: $('sourceText'),
    dropOverlay: $('dropOverlay'),
    sourceCounts: $('sourceCounts'),
    exampleBtn: $('exampleBtn'),
    uploadBtn: $('uploadBtn'),
    clearBtn: $('clearBtn'),
    pasteBtn: $('pasteBtn'),
    fileInput: $('fileInput'),
    bridgeOrb: $('bridgeOrb'),
    detectedChip: $('detectedChip'),
    detectedCode: $('detectedCode'),
    routeArrow: $('routeArrow'),
    progressTrack: $('progressTrack'),
    progressFill: $('progressFill'),
    copyBtn: $('copyBtn'),
    saveBtn: $('saveBtn'),
    outputWrap: $('outputWrap'),
    outputEmpty: $('outputEmpty'),
    outputSkeleton: $('outputSkeleton'),
    outputContent: $('outputContent'),
    outputText: $('outputText'),
    outputCaret: $('outputCaret'),
    errorBanner: $('errorBanner'),
    errorText: $('errorText'),
    retryBtn: $('retryBtn'),
    statusPill: $('statusPill'),
    statusText: $('statusText'),
    outputCounts: $('outputCounts'),
    historyDrawer: $('historyDrawer'),
    drawerBackdrop: $('drawerBackdrop'),
    clearHistoryBtn: $('clearHistoryBtn'),
    closeHistoryBtn: $('closeHistoryBtn'),
    historyList: $('historyList'),
    historyEmpty: $('historyEmpty'),
    settingsDrawer: $('settingsDrawer'),
    closeSettingsBtn: $('closeSettingsBtn'),
    hotkeyHint: $('hotkeyHint'),
    cardStyleGroup: $('cardStyleGroup'),
    cardFontGroup: $('cardFontGroup'),
    glossaryInput: $('glossaryInput'),
    glossaryHint: $('glossaryHint'),
    autostartSwitch: $('autostartSwitch'),
    autostartHint: $('autostartHint'),
    ocrEngineGroup: $('ocrEngineGroup'),
    updateUrlInput: $('updateUrlInput'),
    updateCheckBtn: $('updateCheckBtn'),
    updateResult: $('updateResult'),
    backupExportBtn: $('backupExportBtn'),
    backupImportBtn: $('backupImportBtn'),
    backupImportInput: $('backupImportInput'),
    cacheStats: $('cacheStats'),
    cacheClearBtn: $('cacheClearBtn'),
    portableSwitch: $('portableSwitch'),
    portableHint: $('portableHint'),
    appInfoHint: $('appInfoHint'),
    openChangelogBtn: $('openChangelogBtn'),
    changelogModal: $('changelogModal'),
    closeChangelogBtn: $('closeChangelogBtn'),
    changelogBody: $('changelogBody'),
    toastStack: $('toastStack')
  };

  // ---------------------------------------------------------------------------
  // Состояние
  // ---------------------------------------------------------------------------

  const state = {
    running: false,
    currentRun: null,
    runSeq: 0,
    lastOutput: '',
    lastTranslatedInput: null,
    lastSource: null,
    detected: '',
    statusMode: 'idle',
    history: [],
    clearArmed: false,
    clearHistoryTimer: null,
    followOutput: true,
    historyOpen: false,
    settingsOpen: false,
    mode: 'screen',
    hotkeys: Object.assign({}, ACTION_DEFAULTS),
    recordingAction: null,
    cardStyle: 'auto',
    cardFont: 'sans',
    paddleOcr: true,
    appInfo: null,
    appInfoLoaded: false,
    updateInfo: null,
    portableBusy: false,
    backupBusy: false
  };

  const chunkCache = new Map();
  let screenBusy = false;
  let cooldownUntil = 0;
  let progressHideTimer = null;
  let donePulseTimer = null;
  let copiedTimer = null;
  let dragDepth = 0;

  // ---------------------------------------------------------------------------
  // Утилиты
  // ---------------------------------------------------------------------------

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (_) { /* ignore */ }
  }

  function plural(n, forms) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  function formatCounts(length, words) {
    return `${Chunker.formatNumber(length)} ${plural(length, ['знак', 'знака', 'знаков'])} · ${Chunker.formatNumber(words)} ${plural(words, ['слово', 'слова', 'слов'])}`;
  }

  function normalizeSource(value) {
    return ALLOWED_SOURCES.has(value) ? value : 'auto';
  }

  function langInfo(rawCode) {
    const raw = String(rawCode || '').trim();
    const lower = raw.toLowerCase();
    const prefix = lower.split(/[-_]/)[0] || '';
    let canonical = prefix;
    if (prefix === 'zh') canonical = 'zh-CN';
    if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') canonical = 'zh-CN';
    if (LANG_INFO[canonical]) return LANG_INFO[canonical];
    const code = (prefix || '??').slice(0, 2).toUpperCase();
    return {
      name: EXTRA_LANG_NAMES[prefix] || (raw ? raw : 'Неизвестный язык'),
      code,
      key: 'other'
    };
  }

  function cleanText(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
  }

  function previewText(text, limit) {
    const compact = String(text || '').replace(/\s+/g, ' ').trim();
    return compact.length > limit ? compact.slice(0, limit - 1).trimEnd() + '…' : compact;
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sleep(ms, run) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (run && run.cancelled) { reject(new CancelledError()); return; }
        if (Date.now() - started >= ms) { resolve(); return; }
        setTimeout(tick, Math.min(70, Math.max(10, ms - (Date.now() - started))));
      };
      tick();
    });
  }

  class CancelledError extends Error {
    constructor() {
      super('Перевод остановлен');
      this.cancelled = true;
    }
  }

  function isCancelled(error) {
    return Boolean(error && error.cancelled === true);
  }

  function normalizeError(raw) {
    if (isCancelled(raw)) return { code: 'cancelled', message: 'Перевод остановлен.', retryAfterMs: null };
    if (raw && typeof raw === 'object') {
      const code = typeof raw.code === 'string' ? raw.code : 'unknown';
      const retry = typeof raw.retryAfterMs === 'number' && raw.retryAfterMs > 0 ? raw.retryAfterMs : null;
      return { code, message: typeof raw.message === 'string' ? raw.message : '', retryAfterMs: retry };
    }
    const text = String(raw == null ? '' : raw);
    if (text.trim().startsWith('{')) {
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
    switch (error.code) {
      case 'rate_limit':
        return 'Сервис перевода временно ограничил частоту запросов. Подождите несколько секунд и нажмите «Повторить» — уже готовые фрагменты сохранятся.';
      case 'network':
        return 'Не удалось связаться с сервисом перевода. Проверьте подключение к интернету и попробуйте ещё раз.';
      case 'timeout':
        return 'Сервис перевода отвечает слишком долго. Попробуйте ещё раз через несколько секунд.';
      case 'server':
        return 'Сервис перевода временно недоступен. Попробуйте ещё раз через минуту.';
      case 'parse':
        return 'Сервис перевода вернул неожиданный ответ. Попробуйте ещё раз.';
      case 'chunk_too_large':
        return 'Один из фрагментов оказался слишком большим для сервиса перевода. Попробуйте ещё раз.';
      default:
        return error.message || 'Не удалось перевести текст. Попробуйте ещё раз.';
    }
  }

  // ---------------------------------------------------------------------------
  // Бэкенд: Tauri или браузерный резерв
  // ---------------------------------------------------------------------------

  function parseBrowserTranslation(data) {
    // Явно указанный язык: ["Перевод"]. Автоопределение: [["Перевод","en"]].
    if (typeof data === 'string') return { text: data, detected: '' };
    if (Array.isArray(data) && data.length > 0 && typeof data[0] === 'string') {
      return { text: data.filter((item) => typeof item === 'string').join(''), detected: '' };
    }
    const first = Array.isArray(data) ? data[0] : null;
    if (!Array.isArray(first) || first.length === 0) {
      throw { code: 'parse', message: 'Сервис вернул пустой ответ.' };
    }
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
    if (typeof first[0] !== 'string') {
      throw { code: 'parse', message: 'Сервис вернул неожиданный ответ.' };
    }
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
      throw {
        code: 'rate_limit',
        message: 'Сервис временно ограничил частоту запросов.',
        retryAfterMs: Number.isFinite(header) && header > 0 ? header * 1000 : null
      };
    }
    if (response.status === 408 || response.status === 504) {
      throw { code: 'timeout', message: 'Сервис не ответил вовремя.' };
    }
    if (response.status >= 500) {
      throw { code: 'server', message: 'Сервис временно недоступен.' };
    }
    if (!response.ok) {
      throw { code: 'http', message: 'Сервис перевода вернул ошибку (' + response.status + ').' };
    }

    let data;
    try { data = await response.json(); } catch (_) {
      throw { code: 'parse', message: 'Сервис вернул ответ в неожиданном формате.' };
    }
    return parseBrowserTranslation(data);
  }

  async function browserWriteClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return; } catch (_) { /* резервный способ ниже */ }
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(helper);
    helper.focus();
    helper.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    helper.remove();
    if (!ok) throw { code: 'clipboard', message: 'Не удалось скопировать текст в буфер обмена.' };
  }

  async function browserReadClipboard() {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      throw { code: 'clipboard', message: 'Буфер обмена недоступен.' };
    }
    try {
      return await navigator.clipboard.readText();
    } catch (_) {
      throw { code: 'clipboard', message: 'Нет доступа к буферу обмена.' };
    }
  }

  function browserDownload(content, filename) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  const backend = {
    async translate(text, source, target) {
      if (IS_TAURI) return TAURI.core.invoke('translate_chunk', { text, source, target });
      return browserTranslate(text, source, target);
    },
    async readClipboard() {
      if (IS_TAURI) return TAURI.core.invoke('clipboard_read');
      return browserReadClipboard();
    },
    async writeClipboard(text) {
      if (IS_TAURI) return TAURI.core.invoke('clipboard_write', { text });
      return browserWriteClipboard(text);
    },
    async saveFile(content, filename) {
      if (IS_TAURI) {
        const path = await TAURI.core.invoke('save_translation', { content, filename });
        return { path };
      }
      browserDownload(content, filename);
      return { downloaded: true };
    },
    async saveExport(content, filename, encoding) {
      if (IS_TAURI) {
        const args = { content, filename };
        if (encoding) args.encoding = encoding;
        const path = await TAURI.core.invoke('save_export', args);
        return { path };
      }
      const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = filename;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      return { downloaded: true };
    },
    async reveal(path) {
      if (IS_TAURI) return TAURI.core.invoke('reveal_path', { path });
    },
    windowMinimize() { if (IS_TAURI) TAURI.core.invoke('window_minimize').catch(() => {}); },
    windowToggleMaximize() { if (IS_TAURI) TAURI.core.invoke('window_toggle_maximize').catch(() => {}); },
    windowClose() { if (IS_TAURI) TAURI.core.invoke('window_close').catch(() => {}); },
    async windowIsMaximized() {
      if (!IS_TAURI) return false;
      try { return await TAURI.core.invoke('window_is_maximized'); } catch (_) { return false; }
    }
  };

  // ---------------------------------------------------------------------------
  // Кэш фрагментов
  // ---------------------------------------------------------------------------

  function cacheKey(text, source, target) {
    return source + '\u0000' + target + '\u0000' + text;
  }
  function cacheGet(key) {
    return chunkCache.get(key) || null;
  }
  function cacheSet(key, value) {
    if (chunkCache.size >= CACHE_LIMIT) {
      const oldest = chunkCache.keys().next().value;
      chunkCache.delete(oldest);
    }
    chunkCache.set(key, value);
  }

  // ---------------------------------------------------------------------------
  // Уведомления, статус, прогресс
  // ---------------------------------------------------------------------------

  function toast(message, type, action, duration) {
    const kind = type || 'info';
    const iconId = kind === 'success' ? 'i-check' : kind === 'error' ? 'i-alert' : 'i-info';
    while (els.toastStack.children.length >= 3) els.toastStack.firstElementChild.remove();

    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.type = kind;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');

    const iconWrap = document.createElement('span');
    iconWrap.className = 'toast-icon';
    iconWrap.innerHTML = `<svg class="icon"><use href="#${iconId}"/></svg>`;

    const text = document.createElement('span');
    text.className = 'toast-msg';
    text.textContent = message;
    el.append(iconWrap, text);

    let timer = null;
    const dismiss = () => {
      if (!el.isConnected) return;
      clearTimeout(timer);
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 230);
    };

    if (action && action.label && typeof action.onClick === 'function') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-action';
      button.textContent = action.label;
      button.addEventListener('click', () => {
        try { action.onClick(); } catch (_) { /* ignore */ }
        dismiss();
      });
      el.append(button);
    }

    els.toastStack.append(el);
    timer = setTimeout(dismiss, duration || (action ? 5200 : 3200));
    el.addEventListener('mouseenter', () => clearTimeout(timer), { once: true });

    return el;
  }

  function setStatus(mode, text) {
    state.statusMode = mode;
    els.statusPill.dataset.state = mode;
    els.statusText.textContent = text;
  }

  function startProgress() {
    clearTimeout(progressHideTimer);
    els.progressTrack.classList.add('is-active');
    els.progressFill.style.width = '0%';
    els.progressTrack.setAttribute('aria-valuenow', '0');
  }

  function setProgress(percent) {
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    els.progressFill.style.width = value + '%';
    els.progressTrack.setAttribute('aria-valuenow', String(value));
  }

  function hideProgressSoon(delay) {
    clearTimeout(progressHideTimer);
    progressHideTimer = setTimeout(() => {
      if (state.running) return;
      els.progressTrack.classList.remove('is-active');
      els.progressFill.style.width = '0%';
      els.progressTrack.setAttribute('aria-valuenow', '0');
    }, delay == null ? 200 : delay);
  }

  function finishProgressVisual() {
    setProgress(100);
    clearTimeout(progressHideTimer);
    progressHideTimer = setTimeout(() => {
      if (state.running) return;
      els.progressTrack.classList.remove('is-active');
      els.progressFill.style.width = '0%';
      els.progressTrack.setAttribute('aria-valuenow', '0');
    }, 560);
  }

  function pulseBridgeDone() {
    clearTimeout(donePulseTimer);
    els.bridgeOrb.classList.remove('is-active');
    els.bridgeOrb.classList.remove('is-done');
    // перезапуск анимации
    void els.bridgeOrb.offsetWidth;
    els.bridgeOrb.classList.add('is-done');
    donePulseTimer = setTimeout(() => els.bridgeOrb.classList.remove('is-done'), 700);
  }

  // ---------------------------------------------------------------------------
  // Счётчики и состояние элементов ввода
  // ---------------------------------------------------------------------------

  function updateSourceMeta() {
    const normalized = Chunker.normalizeText(els.sourceText.value);
    const length = normalized.length;
    const words = Chunker.countWords(normalized);
    if (length > MAX_CHARS) {
      els.sourceCounts.textContent = `${Chunker.formatNumber(length)} / ${Chunker.formatNumber(MAX_CHARS)} — превышен лимит`;
      els.sourceCounts.classList.add('is-over');
    } else {
      els.sourceCounts.textContent = formatCounts(length, words);
      els.sourceCounts.classList.remove('is-over');
    }
  }

  function updateOutputCounts(text) {
    const normalized = cleanText(text);
    els.outputCounts.textContent = formatCounts(normalized.length, Chunker.countWords(normalized));
    els.outputCounts.classList.remove('is-over');
  }

  function updateClearState() {
    els.clearBtn.disabled = state.running || els.sourceText.value.length === 0;
  }

  function updateTranslateEnabled() {
    if (state.running) {
      els.translateBtn.disabled = false;
      return;
    }
    const length = Chunker.normalizeText(els.sourceText.value).length;
    els.translateBtn.disabled = length === 0 || length > MAX_CHARS;
  }

  let ttsSpeaking = false;

  function speechSupported() {
    return typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined';
  }

  function setTtsButtonState(speaking) {
    ttsSpeaking = speaking;
    if (!els.ttsBtn) return;
    els.ttsBtn.classList.toggle('is-speaking', speaking);
    els.ttsBtn.title = speaking ? 'Остановить озвучку' : 'Озвучить перевод';
  }

  function stopTextTts() {
    if (speechSupported()) {
      try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    }
    setTtsButtonState(false);
  }

  function toggleTextTts() {
    if (!speechSupported()) {
      toast('Озвучка недоступна в этой системе', 'info');
      return;
    }
    if (ttsSpeaking || window.speechSynthesis.speaking) {
      stopTextTts();
      return;
    }
    const text = (state.lastOutput || els.outputText.textContent || '').trim();
    if (!text) {
      toast('Нет текста для озвучки', 'info');
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'ru-RU';
    utterance.rate = 1.0;
    utterance.pitch = 1.0;
    const voice = (window.speechSynthesis.getVoices() || []).find((v) => /^ru/i.test(v.lang));
    if (voice) utterance.voice = voice;
    const finish = () => setTtsButtonState(false);
    utterance.onend = finish;
    utterance.onerror = finish;
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    window.speechSynthesis.speak(utterance);
    setTtsButtonState(true);
  }

  function enableOutputActions(enabled) {
    els.copyBtn.disabled = !enabled;
    els.saveBtn.disabled = !enabled;
    if (els.toLibraryBtn) els.toLibraryBtn.disabled = !enabled;
    if (els.ttsBtn) els.ttsBtn.disabled = !enabled;
    if (!enabled) stopTextTts();
  }

  function updateStaleState() {
    if (state.running) return;
    if (state.statusMode !== 'done' && state.statusMode !== 'stale') return;
    const currentInput = Chunker.normalizeText(els.sourceText.value);
    const currentSource = normalizeSource(els.sourceLang.value);
    const stale = currentInput !== state.lastTranslatedInput || currentSource !== state.lastSource;
    if (stale) setStatus('stale', 'Текст изменён');
    else setStatus('done', 'Готово');
  }

  function setRunningUI(running) {
    state.running = running;
    els.translateBtn.classList.toggle('is-running', running);
    els.translateLabel.textContent = running ? 'Остановить' : 'Перевести';
    els.translateKbd.textContent = running ? 'Esc' : 'Ctrl ↵';
    if (running) els.translateBtn.setAttribute('aria-label', 'Остановить перевод');
    else els.translateBtn.removeAttribute('aria-label');

    els.bridgeOrb.classList.toggle('is-active', running);
    if (running) els.bridgeOrb.classList.remove('is-done');

    els.sourceLang.disabled = running;
    els.exampleBtn.disabled = running;
    els.uploadBtn.disabled = running;
    els.pasteBtn.disabled = running;

    updateClearState();
    if (running) els.translateBtn.disabled = false;
    else updateTranslateEnabled();
  }

  // ---------------------------------------------------------------------------
  // Отображение перевода
  // ---------------------------------------------------------------------------

  function hideErrorBanner() {
    els.errorBanner.hidden = true;
    els.errorText.textContent = '';
  }

  function resetOutputToEmpty() {
    stopTextTts();
    els.outputEmpty.hidden = false;
    els.outputSkeleton.hidden = true;
    els.outputContent.hidden = true;
    els.outputText.textContent = '';
    els.outputCaret.hidden = true;
    els.outputWrap.scrollTop = 0;
    updateOutputCounts('');
  }

  function renderOutputText(text, streaming) {
    const hasText = text.length > 0;
    els.outputEmpty.hidden = true;
    els.outputSkeleton.hidden = hasText;
    els.outputContent.hidden = !hasText;
    els.outputText.textContent = text;
    els.outputCaret.hidden = !(streaming && hasText);
    updateOutputCounts(text);
    if (streaming && state.followOutput) {
      els.outputWrap.scrollTop = els.outputWrap.scrollHeight;
    }
  }

  function renderFinalOutput(text) {
    const hasText = text.length > 0;
    els.outputEmpty.hidden = hasText;
    els.outputSkeleton.hidden = true;
    els.outputContent.hidden = !hasText;
    els.outputText.textContent = text;
    els.outputCaret.hidden = true;
    updateOutputCounts(text);
    els.outputWrap.scrollTop = 0;
    if (!hasText) resetOutputToEmpty();
  }

  function hideDetectedChip() {
    els.detectedChip.hidden = true;
    els.routeArrow.hidden = true;
  }

  function updateDetectedChip(rawCode) {
    if (!rawCode) { hideDetectedChip(); return; }
    const info = langInfo(rawCode);
    els.detectedChip.hidden = false;
    els.routeArrow.hidden = false;
    els.detectedChip.dataset.lang = info.key;
    els.detectedCode.textContent = info.code;
    els.detectedChip.title = 'Определён язык: ' + info.name;
  }

  function updateDetectedFromRun(run) {
    if (run.detected) { updateDetectedChip(run.detected); return; }
    if (run.source !== 'auto') { updateDetectedChip(run.source); return; }
    hideDetectedChip();
  }

  // ---------------------------------------------------------------------------
  // Перевод: подготовка, воркеры, завершение
  // ---------------------------------------------------------------------------

  function assemblePrefix(run) {
    let output = '';
    for (let i = 0; i < run.chunks.length; i++) {
      const result = run.results[i];
      if (!result) break;
      output += run.chunks[i].sep + cleanText(result.text);
    }
    return output;
  }

  function canonicalLanguage(rawCode) {
    const value = String(rawCode || '').toLowerCase();
    if (value.indexOf('zh') === 0) return 'zh-CN';
    if (value.indexOf('en') === 0) return 'en';
    if (value.indexOf('es') === 0) return 'es';
    if (value.indexOf('ja') === 0) return 'ja';
    if (value.indexOf('ko') === 0) return 'ko';
    return '';
  }

  async function requestChunk(text, source, target, run) {
    const key = cacheKey(text, source, target);
    const cached = cacheGet(key);
    if (cached) return cached;

    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (run.cancelled) throw new CancelledError();

      const cooldown = cooldownUntil - Date.now();
      if (cooldown > 0) await sleep(cooldown + 30, run);
      if (run.cancelled) throw new CancelledError();

      try {
        const result = await backend.translate(text, source, target);
        if (!result || typeof result.text !== 'string') {
          throw { code: 'parse', message: 'Сервис перевода вернул пустой ответ.' };
        }
        const normalized = {
          text: result.text,
          detected: typeof result.detected === 'string' ? result.detected : ''
        };
        cacheSet(key, normalized);
        return normalized;
      } catch (raw) {
        if (isCancelled(raw)) throw raw;
        const error = normalizeError(raw);
        lastError = error;
        if (!RETRYABLE.has(error.code) || attempt === MAX_ATTEMPTS - 1) throw error;

        const base = RETRY_BASE_DELAY[error.code] || 900;
        let delay = error.retryAfterMs && error.retryAfterMs > 0
          ? error.retryAfterMs
          : base * Math.pow(1.85, attempt);
        delay = Math.min(delay, MAX_DELAY) + Math.random() * 320;

        if (error.code === 'rate_limit') {
          cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
        }
        await sleep(delay, run);
      }
    }
    throw lastError || { code: 'unknown', message: 'Не удалось перевести фрагмент.' };
  }

  function onRunProgress(run) {
    if (state.currentRun !== run) return;
    const total = run.chunks.length;
    const percent = total ? (run.doneCount / total) * 100 : 0;
    setProgress(percent);
    setStatus('running', 'Перевод… ' + Math.round(percent) + '%');

    const partial = assemblePrefix(run);
    if (partial.length > 0) {
      state.lastOutput = partial;
      renderOutputText(partial, true);
      enableOutputActions(true);
    }
    updateDetectedFromRun(run);
  }

  async function executeRun(run) {
    const total = run.chunks.length;
    let nextIndex = 0;
    let failure = null;
    const workerCount = Math.min(CONCURRENCY, total);
    const workers = [];

    // Если включён словарь, а язык определён как «Авто», сначала узнаём язык
    // по короткому фрагменту без подстановок: иначе русские термины из словаря
    // могут сбить автоопределение языка.
    if (run.glossary.length && run.source === 'auto' && run.effectiveSource === 'auto') {
      try {
        const sample = run.chunks[0].text.slice(0, 240);
        const probe = await backend.translate(sample, 'auto', TARGET_LANG);
        if (run.cancelled) return;
        const detected = canonicalLanguage(probe && probe.detected);
        if (detected) {
          run.effectiveSource = detected;
          run.detected = detected;
          if (state.currentRun === run) {
            updateDetectedFromRun(run);
            toast('Со словарём: язык оригинала определён как ' + langInfo(detected).name.toLowerCase(), 'info');
          }
        }
      } catch (_) {
        // Не удалось определить язык заранее — переводим с автоопределением.
      }
      if (run.cancelled) return;
    }
    const requestSource = run.effectiveSource || run.source;

    for (let w = 0; w < workerCount; w++) {
      workers.push((async () => {
        try {
          if (w > 0) await sleep(220 * w, run);
          while (true) {
            if (run.cancelled || failure) return;
            const index = nextIndex++;
            if (index >= total) return;
            try {
              const originalText = run.chunks[index].text;
              const chunkText = run.glossary.length
                ? Glossary.applyGlossary(originalText, run.glossary)
                : originalText;
              const result = await requestChunk(chunkText, requestSource, TARGET_LANG, run);
              if (run.cancelled) return;
              run.results[index] = result;
              run.doneCount += 1;
              if (!run.detected && result.detected) run.detected = result.detected;
              onRunProgress(run);
            } catch (raw) {
              if (isCancelled(raw)) return;
              if (!failure) failure = normalizeError(raw);
              run.cancelled = true;
              return;
            }
          }
        } catch (raw) {
          if (!isCancelled(raw) && !failure) failure = normalizeError(raw);
          run.cancelled = true;
        }
      })());
    }

    await Promise.all(workers);

    if (failure) { finishError(run, failure); return; }
    if (run.cancelled) return; // отмена обработана в cancelCurrentRun
    finishDone(run);
  }

  function startTranslation() {
    if (state.running) return;

    const raw = els.sourceText.value;
    const normalized = Chunker.normalizeText(raw);
    if (!normalized) {
      toast('Вставьте текст для перевода', 'info');
      els.sourceText.focus();
      return;
    }
    if (normalized.length > MAX_CHARS) {
      toast(`Лимит — ${Chunker.formatNumber(MAX_CHARS)} знаков. Сократите текст или разделите его на части.`, 'error');
      return;
    }

    const source = normalizeSource(els.sourceLang.value);
    const chunks = Chunker.buildChunks(raw, CHUNK_SIZE);
    if (!chunks.length) {
      toast('Не удалось разбить текст на фрагменты', 'error');
      return;
    }
    const glossary = Glossary ? Glossary.loadGlossary() : [];

    const run = {
      id: ++state.runSeq,
      chunks,
      results: new Array(chunks.length),
      doneCount: 0,
      source,
      effectiveSource: source,
      glossary,
      inputSnapshot: normalized,
      detected: source === 'auto' ? '' : source,
      cancelled: false,
      startedAt: Date.now()
    };

    state.currentRun = run;
    state.detected = run.detected;
    state.lastOutput = '';
    state.followOutput = true;
    cooldownUntil = 0;

    hideErrorBanner();
    clearTimeout(progressHideTimer);
    clearTimeout(donePulseTimer);
    els.bridgeOrb.classList.remove('is-done');

    resetOutputForRun();
    setRunningUI(true);
    updateDetectedFromRun(run);
    setStatus('running', 'Перевод… 0%');
    startProgress();
    enableOutputActions(false);

    executeRun(run).catch((raw) => {
      if (state.currentRun !== run) return;
      finishError(run, normalizeError(raw));
    });
  }

  function resetOutputForRun() {
    els.outputEmpty.hidden = true;
    els.outputContent.hidden = true;
    els.outputText.textContent = '';
    els.outputCaret.hidden = true;
    els.outputSkeleton.hidden = false;
    els.outputWrap.scrollTop = 0;
    updateOutputCounts('');
  }

  function cancelCurrentRun(showToast) {
    const run = state.currentRun;
    if (!run) return;
    run.cancelled = true;
    finishCancelled(run, showToast);
  }

  function finishCancelled(run, showToast) {
    if (state.currentRun !== run) return;
    state.currentRun = null;
    setRunningUI(false);
    hideProgressSoon(120);
    hideErrorBanner();

    const partial = cleanText(assemblePrefix(run));
    state.lastOutput = partial;
    state.followOutput = true;
    els.outputSkeleton.hidden = true;
    updateDetectedFromRun(run);
    updateTranslateEnabled();

    if (partial) {
      els.outputEmpty.hidden = true;
      els.outputContent.hidden = false;
      els.outputText.textContent = partial;
      els.outputCaret.hidden = true;
      updateOutputCounts(partial);
      enableOutputActions(true);
      setStatus('cancelled', 'Остановлено');
    } else {
      resetOutputToEmpty();
      enableOutputActions(false);
      setStatus('idle', 'Ожидание');
    }

    if (showToast) {
      toast(partial ? 'Перевод остановлен — готовые фрагменты сохранены' : 'Перевод остановлен', 'info');
    }
    updateStaleState();
  }

  function finishError(run, error) {
    if (state.currentRun !== run) return;
    run.cancelled = true;
    state.currentRun = null;
    setRunningUI(false);
    hideProgressSoon(160);

    const partial = cleanText(assemblePrefix(run));
    state.lastOutput = partial;
    state.followOutput = true;
    els.outputSkeleton.hidden = true;
    updateDetectedFromRun(run);
    updateTranslateEnabled();

    if (partial) {
      els.outputEmpty.hidden = true;
      els.outputContent.hidden = false;
      els.outputText.textContent = partial;
      els.outputCaret.hidden = true;
      updateOutputCounts(partial);
      enableOutputActions(true);
    } else {
      resetOutputToEmpty();
      enableOutputActions(false);
    }

    setStatus('error', 'Ошибка');
    els.errorText.textContent = friendlyError(error);
    els.errorBanner.hidden = false;
    toast('Не удалось перевести текст', 'error');
  }

  function finishDone(run) {
    if (state.currentRun !== run) return;
    state.currentRun = null;

    const full = cleanText(assemblePrefix(run));
    state.lastOutput = full;
    state.lastTranslatedInput = run.inputSnapshot;
    state.lastSource = run.source;
    state.detected = run.detected || (run.source !== 'auto' ? run.source : '');
    state.followOutput = true;
    delete state.hasError;

    setRunningUI(false);
    hideErrorBanner();
    updateDetectedFromRun(run);
    renderFinalOutput(full);
    enableOutputActions(full.length > 0);
    finishProgressVisual();
    pulseBridgeDone();
    setStatus('done', 'Готово');
    updateTranslateEnabled();

    saveHistoryEntry(run, full);
  }

  // ---------------------------------------------------------------------------
  // История
  // ---------------------------------------------------------------------------

  function loadHistory() {
    const raw = storageGet(STORAGE_KEYS.history);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && typeof item === 'object'
          && typeof item.id === 'string'
          && typeof item.src === 'string'
          && typeof item.out === 'string'
          && typeof item.ts === 'number')
        .slice(0, MAX_HISTORY);
    } catch (_) {
      return [];
    }
  }

  function persistHistory() {
    for (;;) {
      try {
        localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.history));
        return;
      } catch (_) {
        if (state.history.length <= 1) {
          try { localStorage.removeItem(STORAGE_KEYS.history); } catch (__) { /* ignore */ }
          return;
        }
        state.history.pop();
      }
    }
  }

  function formatHistoryTime(ts) {
    const date = new Date(ts);
    const now = new Date();
    const time = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    if (date.toDateString() === now.toDateString()) return 'сегодня, ' + time;
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return 'вчера, ' + time;
    if (date.getFullYear() === now.getFullYear()) {
      return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + ', ' + time;
    }
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function disarmClearHistory() {
    state.clearArmed = false;
    clearTimeout(state.clearHistoryTimer);
    els.clearHistoryBtn.classList.remove('is-armed');
    els.clearHistoryBtn.textContent = 'Очистить';
  }

  function refreshHistoryFromStorage() {
    const fresh = loadHistory();
    if (JSON.stringify(fresh) === JSON.stringify(state.history)) return;
    state.history = fresh;
    renderHistory();
  }

  function renderHistory() {
    const items = state.history;
    const hasItems = items.length > 0;

    els.historyCount.hidden = !hasItems;
    els.historyCount.textContent = String(items.length);
    els.clearHistoryBtn.hidden = !hasItems;
    els.historyEmpty.hidden = hasItems;
    els.historyList.hidden = !hasItems;
    if (!hasItems) disarmClearHistory();

    els.historyList.innerHTML = '';
    for (const entry of items) {
      const detected = entry.detected || (entry.source && entry.source !== 'auto' ? entry.source : '');
      const srcInfo = langInfo(detected || entry.source);
      const article = document.createElement('article');
      article.className = 'history-item';
      article.dataset.id = entry.id;
      article.setAttribute('role', 'button');
      article.setAttribute('tabindex', '0');
      article.setAttribute('aria-label', 'Открыть перевод из истории');
      article.title = 'Открыть этот перевод';
      article.innerHTML =
        '<div class="hi-top">' +
          '<div class="hi-langs">' +
            `<span class="hi-badge" data-lang="${srcInfo.key}">${escapeHtml(srcInfo.code)}</span>` +
            '<svg class="icon" aria-hidden="true"><use href="#i-arrow-right"/></svg>' +
            '<span class="hi-badge" data-lang="ru">RU</span>' +
          '</div>' +
          (entry.kind === 'screen' ? '<span class="hi-kind">ЭКРАН</span>' : '') +
          `<time class="hi-time">${escapeHtml(formatHistoryTime(entry.ts))}</time>` +
          '<button class="hi-copy" type="button" title="Копировать перевод" aria-label="Копировать перевод">' +
            '<svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>' +
          '</button>' +
          '<button class="hi-del" type="button" title="Удалить из истории" aria-label="Удалить из истории">' +
            '<svg class="icon" aria-hidden="true"><use href="#i-x"/></svg>' +
          '</button>' +
        '</div>' +
        `<p class="hi-src">${escapeHtml(previewText(entry.src, 160))}</p>` +
        `<p class="hi-out">${escapeHtml(previewText(entry.out, 190))}</p>`;
      els.historyList.appendChild(article);
    }
  }

  function saveHistoryEntry(run, output) {
    if (!output) return;
    if (run.inputSnapshot.length > MAX_HISTORY_TEXT || output.length > MAX_HISTORY_TEXT) return;

    const detected = run.detected || (run.source !== 'auto' ? run.source : '');
    const id = 'h_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

    state.history = state.history.filter(
      (entry) => !(entry.src === run.inputSnapshot && entry.source === run.source)
    );
    state.history.unshift({
      id,
      ts: Date.now(),
      source: run.source,
      detected,
      src: run.inputSnapshot,
      out: output
    });
    state.history = state.history.slice(0, MAX_HISTORY);
    persistHistory();
    renderHistory();
  }

  function deleteHistoryEntry(id) {
    state.history = state.history.filter((entry) => entry.id !== id);
    persistHistory();
    renderHistory();
  }

  function loadHistoryEntry(id) {
    const entry = state.history.find((item) => item.id === id);
    if (!entry) return;

    if (state.running) cancelCurrentRun(false);
    closeHistory();

    els.sourceText.value = entry.src;
    els.sourceLang.value = ALLOWED_SOURCES.has(entry.source) ? entry.source : 'auto';
    storageSet(STORAGE_KEYS.source, els.sourceLang.value);
    onSourceInput();

    const source = normalizeSource(els.sourceLang.value);
    const detected = entry.detected || (source !== 'auto' ? source : '');
    state.lastOutput = entry.out;
    state.lastTranslatedInput = Chunker.normalizeText(entry.src);
    state.lastSource = source;
    state.detected = detected;

    hideErrorBanner();
    clearTimeout(progressHideTimer);
    els.progressTrack.classList.remove('is-active');
    els.progressFill.style.width = '0%';
    els.outputSkeleton.hidden = true;
    renderFinalOutput(entry.out);
    updateDetectedChip(detected);
    enableOutputActions(entry.out.length > 0);
    pulseBridgeDone();
    setStatus('done', 'Готово');
    updateTranslateEnabled();
    updateStaleState();

    els.sourceText.scrollTop = 0;
    els.sourceText.setSelectionRange(0, 0);
    toast('Перевод загружен из истории', 'info');
  }

  function openHistory() {
    if (state.historyOpen) return;
    if (state.settingsOpen) closeSettings(false);
    if (state.mode !== 'text') setMode('text', true);
    disarmClearHistory();
    refreshHistoryFromStorage();
    state.historyOpen = true;
    renderHistory();
    els.historyDrawer.classList.add('is-open');
    els.drawerBackdrop.classList.add('is-open');
    els.historyDrawer.setAttribute('aria-hidden', 'false');
    els.historyBtn.setAttribute('aria-expanded', 'true');
    setTimeout(() => { try { els.closeHistoryBtn.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }, 60);
  }

  function closeHistory() {
    if (!state.historyOpen) return;
    state.historyOpen = false;
    els.historyDrawer.classList.remove('is-open');
    if (!state.settingsOpen) els.drawerBackdrop.classList.remove('is-open');
    els.historyDrawer.setAttribute('aria-hidden', 'true');
    els.historyBtn.setAttribute('aria-expanded', 'false');
    disarmClearHistory();
  }

  function toggleHistory() {
    if (state.historyOpen) closeHistory();
    else openHistory();
  }

  function openSettings() {
    if (state.settingsOpen) return;
    if (state.historyOpen) closeHistory();
    state.settingsOpen = true;
    // Сначала показываем панель (анимация стартует сразу), затем обновляем данные в фоне.
    els.settingsDrawer.classList.add('is-open');
    els.drawerBackdrop.classList.add('is-open');
    els.settingsDrawer.setAttribute('aria-hidden', 'false');
    els.settingsBtn.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => { if (state.settingsOpen) refreshSettingsPanel(); });
    setTimeout(() => { try { els.closeSettingsBtn.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }, 60);
  }

  function closeSettings(restoreFocus) {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    els.settingsDrawer.classList.remove('is-open');
    if (!state.historyOpen) els.drawerBackdrop.classList.remove('is-open');
    els.settingsDrawer.setAttribute('aria-hidden', 'true');
    els.settingsBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) {
      try { els.settingsBtn.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  function toggleSettings() {
    if (state.settingsOpen) closeSettings(false);
    else openSettings();
  }

  // ---------------------------------------------------------------------------
  // Действия пользователя
  // ---------------------------------------------------------------------------

  function onSourceInput() {
    if (state.running) cancelCurrentRun(false);
    updateSourceMeta();
    updateClearState();
    updateTranslateEnabled();
    updateStaleState();
  }

  function setSourceText(text) {
    if (state.running) cancelCurrentRun(false);
    els.sourceText.value = text;
    onSourceInput();
    els.sourceText.scrollTop = 0;
    try { els.sourceText.setSelectionRange(0, 0); } catch (_) { /* ignore */ }
  }

  function insertAtCursor(text) {
    if (state.running) return;
    const el = els.sourceText;
    const focused = document.activeElement === el;
    const start = focused && typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
    const end = focused && typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    const pos = start + text.length;
    el.focus({ preventScroll: true });
    el.setSelectionRange(pos, pos);
    onSourceInput();
  }

  async function handlePaste() {
    if (state.running) return;
    try {
      const clip = await backend.readClipboard();
      if (!clip) {
        toast('Буфер обмена пуст', 'info');
        return;
      }
      insertAtCursor(clip);
    } catch (raw) {
      const error = normalizeError(raw);
      if (error.code === 'network') {
        toast('Не удалось вставить текст', 'error');
      } else {
        toast('Нет доступа к буферу обмена. Нажмите Ctrl+V в поле текста.', 'error');
      }
    }
  }

  function handleClear() {
    if (state.running) return;
    if (!els.sourceText.value) return;
    els.sourceText.value = '';
    onSourceInput();
    els.sourceText.focus({ preventScroll: true });
  }

  function handleExample() {
    if (state.running) return;
    setSourceText(EXAMPLE_TEXT);
    toast('Пример загружен — нажмите «Перевести»', 'info');
  }

  function loadTextFile(file, sourceLabel) {
    if (!file) return;
    const looksText = /\.(txt|md|markdown|text)$/i.test(file.name) || (file.type && file.type.indexOf('text/') === 0);
    if (!looksText) {
      toast('Поддерживаются только текстовые файлы .txt и .md', 'error');
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      toast('Файл слишком большой. Максимальный размер — 3 МБ.', 'error');
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => toast('Не удалось прочитать файл', 'error');
    reader.onload = () => {
      let text = String(reader.result || '');
      if (text.indexOf('\u0000') !== -1) {
        toast('Файл не похож на обычный текст', 'error');
        return;
      }
      const normalized = Chunker.normalizeText(text);
      if (!normalized) {
        toast('Файл пуст', 'info');
        return;
      }
      if (normalized.length > MAX_CHARS) {
        toast(`В файле ${Chunker.formatNumber(normalized.length)} знаков — лимит ${Chunker.formatNumber(MAX_CHARS)}. Разделите текст на части.`, 'error');
        return;
      }
      if (state.running) cancelCurrentRun(false);
      els.sourceText.value = normalized;
      onSourceInput();
      els.sourceText.scrollTop = 0;
      try { els.sourceText.setSelectionRange(0, 0); } catch (_) { /* ignore */ }
      toast((sourceLabel || 'Файл') + ' загружен', 'success');
    };
    reader.readAsText(file, 'utf-8');
  }

  function handleUploadClick() {
    if (state.running) return;
    els.fileInput.value = '';
    els.fileInput.click();
  }

  async function handleCopy() {
    const text = state.lastOutput;
    if (!text) return;
    try {
      await backend.writeClipboard(text);
      els.copyBtn.classList.add('is-copied');
      els.copyBtn.title = 'Скопировано';
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        els.copyBtn.classList.remove('is-copied');
        els.copyBtn.title = 'Копировать перевод';
      }, 1700);
      toast('Перевод скопирован', 'success');
    } catch (_) {
      toast('Не удалось скопировать текст', 'error');
    }
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function buildExportFilename() {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}_${pad2(now.getHours())}-${pad2(now.getMinutes())}`;
    return `NovelLingo-перевод-${stamp}.txt`;
  }

  async function handleSave() {
    const text = state.lastOutput;
    if (!text) return;
    const filename = buildExportFilename();
    try {
      const result = await backend.saveFile(text, filename);
      if (result && result.path) {
        const savedName = String(result.path).split(/[\\/]/).pop();
        toast(`Файл сохранён: ${savedName}`, 'success', {
          label: 'Показать',
          onClick: () => { backend.reveal(result.path).catch(() => {}); }
        }, 6000);
      } else {
        toast('Перевод сохранён в файл', 'success');
      }
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось сохранить файл', 'error');
    }
  }

  function handleRetry() {
    if (state.running) return;
    startTranslation();
  }

  function handleClearHistory() {
    if (!state.history.length) return;
    if (!state.clearArmed) {
      state.clearArmed = true;
      els.clearHistoryBtn.classList.add('is-armed');
      els.clearHistoryBtn.textContent = 'Точно очистить?';
      clearTimeout(state.clearHistoryTimer);
      state.clearHistoryTimer = setTimeout(disarmClearHistory, 3000);
      return;
    }
    disarmClearHistory();
    state.history = [];
    persistHistory();
    renderHistory();
    toast('История очищена', 'success');
  }

  function handleTranslateClick() {
    if (state.running) cancelCurrentRun(true);
    else startTranslation();
  }

  // ---------------------------------------------------------------------------
  // Режимы «Экран» / «Текст» и запуск захвата экрана
  // ---------------------------------------------------------------------------

  function setMode(mode, persist) {
    const value = mode === 'text' ? 'text'
      : (mode === 'library' ? 'library' : (mode === 'comic' ? 'comic' : 'screen'));
    state.mode = value;
    const isScreen = value === 'screen';
    const isText = value === 'text';
    const isLibrary = value === 'library';
    const isComic = value === 'comic';
    els.tabBtnScreen.classList.toggle('is-active', isScreen);
    els.tabBtnText.classList.toggle('is-active', isText);
    if (els.tabBtnLibrary) els.tabBtnLibrary.classList.toggle('is-active', isLibrary);
    if (els.tabBtnComic) els.tabBtnComic.classList.toggle('is-active', isComic);
    els.tabBtnScreen.setAttribute('aria-selected', isScreen ? 'true' : 'false');
    els.tabBtnText.setAttribute('aria-selected', isText ? 'true' : 'false');
    if (els.tabBtnLibrary) els.tabBtnLibrary.setAttribute('aria-selected', isLibrary ? 'true' : 'false');
    if (els.tabBtnComic) els.tabBtnComic.setAttribute('aria-selected', isComic ? 'true' : 'false');
    els.paneScreen.hidden = !isScreen;
    els.paneText.hidden = !isText;
    if (els.paneLibrary) els.paneLibrary.hidden = !isLibrary;
    if (els.paneComic) els.paneComic.hidden = !isComic;
    if (isLibrary && window.NovelLibraryUI && window.NovelLibraryUI.ready) window.NovelLibraryUI.refresh();
    if (isComic && window.NovelComicUI && window.NovelComicUI.onShow) window.NovelComicUI.onShow();
    updateModeNote();
    if (persist) storageSet(STORAGE_KEYS.mode, value);
  }

  function prettyAccel(accelerator) {
    return String(accelerator || '').split('+').join(' + ');
  }

  function hotkeyFor(action) {
    return state.hotkeys[action] || ACTION_DEFAULTS[action] || ACTION_DEFAULTS.select;
  }

  function updateModeNote() {
    if (state.mode === 'text') els.modeNoteText.textContent = MODE_NOTE_TEXT;
    else if (state.mode === 'library') els.modeNoteText.textContent = LIBRARY_NOTE_TEXT;
    else if (state.mode === 'comic') els.modeNoteText.textContent = COMIC_NOTE_TEXT;
    else els.modeNoteText.textContent = 'Сворачивается в трей · ' + hotkeyFor('select') + ' работает из любого приложения';
  }

  function refreshRecorderButtons() {
    document.querySelectorAll('.hotkey-recorder').forEach((button) => {
      const action = button.dataset.action;
      if (state.recordingAction === action) return;
      const kbd = button.querySelector('kbd');
      if (kbd) kbd.textContent = prettyAccel(hotkeyFor(action));
    });
  }

  function applyHotkeys(dto) {
    for (const action of HOTKEY_ACTIONS) {
      if (dto && typeof dto[action] === 'string' && dto[action].trim()) {
        state.hotkeys[action] = dto[action].trim();
      }
    }
    document.querySelectorAll('.js-hotkey').forEach((el) => { el.textContent = hotkeyFor('select'); });
    document.querySelectorAll('.js-hotkey-full').forEach((el) => { el.textContent = hotkeyFor('full'); });
    document.querySelectorAll('.js-hotkey-repeat').forEach((el) => { el.textContent = hotkeyFor('repeat'); });
    document.querySelectorAll('.js-hotkey-hover').forEach((el) => { el.textContent = hotkeyFor('hover'); });
    document.querySelectorAll('.js-hotkey-live').forEach((el) => { el.textContent = hotkeyFor('live'); });
    document.querySelectorAll('.js-hotkey-chapter').forEach((el) => { el.textContent = hotkeyFor('chapter'); });
    document.querySelectorAll('.js-hotkey-clipboard').forEach((el) => { el.textContent = hotkeyFor('clipboard'); });
    try { localStorage.setItem('novelingo.liveHotkey', hotkeyFor('live')); } catch (_) { /* ignore */ }
    refreshRecorderButtons();
    if (state.mode) updateModeNote();
  }

  async function initHotkeys() {
    if (!IS_TAURI) {
      applyHotkeys(ACTION_DEFAULTS);
      return;
    }
    try {
      applyHotkeys(await TAURI.core.invoke('get_hotkeys'));
    } catch (_) {
      applyHotkeys(ACTION_DEFAULTS);
    }
  }

  function isModifierCode(code) {
    return code === 'ControlLeft' || code === 'ControlRight'
      || code === 'AltLeft' || code === 'AltRight'
      || code === 'ShiftLeft' || code === 'ShiftRight'
      || code === 'MetaLeft' || code === 'MetaRight';
  }

  function keyTokenFromCode(code) {
    // Клавиша «Ё» на русской раскладке (она же `/~ на английской) физически
    // находится на Backquote — слева от цифры 1.
    if (code === 'Backquote') return 'Ё';
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    return '';
  }

  function keyTokenFromEvent(event) {
    const byCode = keyTokenFromCode(event.code || '');
    if (byCode) return byCode;
    // Резерв для виртуальных клавиатур, макросов и удалённого рабочего стола,
    // где event.code может быть пустым.
    const key = String(event.key || '');
    if (key === 'ё' || key === 'Ё' || key === '`' || key === '~') return 'Ё';
    if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
    if (/^[0-9]$/.test(key)) return key;
    if (/^F([1-9]|1[0-2])$/.test(key)) return key;
    return '';
  }

  function setRecorderPreview(action, text) {
    const button = document.querySelector('.hotkey-recorder[data-action="' + action + '"]');
    if (!button) return;
    const kbd = button.querySelector('kbd');
    if (kbd) kbd.textContent = text;
  }

  function startRecording(action) {
    if (!ACTION_DEFAULTS[action]) return;
    if (state.recordingAction === action) {
      stopRecording();
      return;
    }
    stopRecording();
    state.recordingAction = action;
    document.querySelectorAll('.hotkey-row').forEach((row) => {
      row.classList.toggle('is-recording', row.dataset.action === action);
    });
    document.querySelectorAll('.hotkey-recorder').forEach((button) => {
      button.classList.toggle('is-recording', button.dataset.action === action);
    });
    setRecorderPreview(action, 'Нажмите клавишу…');
    els.hotkeyHint.textContent = 'Записываю… Нажмите одну клавишу (A–Z, 0–9, F1–F12, Ё) или сочетание с Ctrl / Alt / Shift. Одиночная клавиша будет срабатывать в любой программе. Esc — отмена.';
  }

  function stopRecording(restoreHint) {
    const action = state.recordingAction;
    if (!action) return;
    state.recordingAction = null;
    document.querySelectorAll('.hotkey-row').forEach((row) => row.classList.remove('is-recording'));
    document.querySelectorAll('.hotkey-recorder').forEach((button) => button.classList.remove('is-recording'));
    refreshRecorderButtons();
    if (restoreHint !== false) els.hotkeyHint.textContent = HOTKEY_HINT_DEFAULT;
  }

  function handleHotkeyRecorderKey(event) {
    const action = state.recordingAction;
    if (!action) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;

    const modifiers = [];
    if (event.ctrlKey) modifiers.push('Ctrl');
    if (event.altKey) modifiers.push('Alt');
    if (event.shiftKey) modifiers.push('Shift');
    const code = event.code || '';
    const keyName = event.key || '';

    if ((code === 'Escape' || keyName === 'Escape') && modifiers.length === 0 && !event.metaKey) {
      stopRecording();
      return;
    }
    const modifierKey = isModifierCode(code)
      || keyName === 'Control' || keyName === 'Alt' || keyName === 'Shift'
      || keyName === 'Meta' || keyName === 'OS';
    if (modifierKey) {
      if (event.metaKey) {
        els.hotkeyHint.textContent = 'Клавиша Windows не поддерживается — используйте Ctrl, Alt или Shift.';
      } else {
        setRecorderPreview(action, modifiers.length ? modifiers.join(' + ') + ' + …' : 'Нажмите сочетание…');
      }
      return;
    }
    if (event.metaKey) {
      els.hotkeyHint.textContent = 'Клавиша Windows не поддерживается — используйте Ctrl, Alt или Shift.';
      return;
    }

    const token = keyTokenFromEvent(event);
    if (!token) {
      els.hotkeyHint.textContent = 'Эта клавиша не поддерживается. Используйте A–Z, 0–9, F1–F12 или «Ё» (клавиша слева от цифры 1).';
      return;
    }
    if (token === 'F4' && event.altKey) {
      els.hotkeyHint.textContent = 'Alt+F4 зарезервирована Windows — выберите другое сочетание.';
      return;
    }

    const accelerator = modifiers.concat(token).join('+');
    stopRecording();
    setHotkey(action, accelerator);
  }

  async function setHotkey(action, accelerator) {
    if (!IS_TAURI) {
      toast('Смена горячих клавиш доступна в настольном приложении', 'info');
      return;
    }
    try {
      const dto = await TAURI.core.invoke('set_hotkey', { action, accelerator });
      applyHotkeys(dto);
      toast('«' + ACTION_TITLES[action] + '»: ' + prettyAccel(hotkeyFor(action)), 'success');
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось изменить сочетание клавиш', 'error');
      refreshRecorderButtons();
    }
  }

  async function resetHotkey(action) {
    if (state.recordingAction) stopRecording();
    await setHotkey(action, ACTION_DEFAULTS[action]);
  }

  function updateCardStyleUi() {
    if (!els.cardStyleGroup) return;
    els.cardStyleGroup.querySelectorAll('.seg-btn').forEach((button) => {
      const active = button.dataset.cardStyle === state.cardStyle;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function applyCardStyle(style, persist) {
    const value = style === 'glass' ? 'glass' : 'auto';
    state.cardStyle = value;
    updateCardStyleUi();
    if (persist) storageSet(STORAGE_KEYS.cardStyle, value);
  }

  function updateCardFontUi() {
    if (!els.cardFontGroup) return;
    els.cardFontGroup.querySelectorAll('.seg-btn').forEach((button) => {
      const active = button.dataset.cardFont === state.cardFont;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function applyCardFont(font, persist) {
    const value = CARD_FONTS.indexOf(font) !== -1 ? font : 'sans';
    state.cardFont = value;
    updateCardFontUi();
    if (persist) storageSet(STORAGE_KEYS.cardFont, value);
  }

  function loadGlossaryText() {
    return storageGet(Glossary.STORAGE_KEY) || '';
  }

  function updateGlossaryHint() {
    if (!els.glossaryHint || !els.glossaryInput) return;
    const parsed = Glossary.parseGlossary(els.glossaryInput.value);
    const count = parsed.entries.length;
    const base = count
      ? 'Терминов: ' + count + '. Формат: «Оригинал = Перевод», по одному в строке.'
      : 'По одному термину в строке: «Оригинал = Перевод». Работает и для экрана, и для текста.';
    els.glossaryHint.textContent = parsed.invalid
      ? base + ' Строк без разделителя: ' + parsed.invalid + '.'
      : base;
  }

  function initGlossaryUi() {
    if (!els.glossaryInput) return;
    els.glossaryInput.value = loadGlossaryText();
    updateGlossaryHint();
    els.glossaryInput.addEventListener('input', () => {
      storageSet(Glossary.STORAGE_KEY, els.glossaryInput.value);
      updateGlossaryHint();
    });
  }

  function setAutostartUi(enabled) {
    els.autostartSwitch.setAttribute('aria-checked', enabled ? 'true' : 'false');
  }

  function updateAutostartHint(enabled) {
    els.autostartHint.textContent = enabled
      ? 'NovelLingo запускается при входе в Windows и ждёт в трее. Выключите переключатель, чтобы отменить.'
      : 'При включении NovelLingo стартует свёрнутым в трей — перевести экран можно сразу по горячей клавише.';
  }

  let autostartCached = null;

  async function refreshAutostartUi() {
    if (!IS_TAURI) {
      els.autostartSwitch.disabled = true;
      setAutostartUi(false);
      els.autostartHint.textContent = 'Автозапуск доступен в настольной версии для Windows.';
      return;
    }
    // Мгновенно показываем последнее известное значение, затем тихо обновляем.
    if (typeof autostartCached === 'boolean') {
      setAutostartUi(autostartCached);
      updateAutostartHint(autostartCached);
      els.autostartSwitch.disabled = false;
    } else {
      els.autostartSwitch.disabled = true;
    }
    try {
      const enabled = Boolean(await TAURI.core.invoke('get_autostart'));
      autostartCached = enabled;
      setAutostartUi(enabled);
      updateAutostartHint(enabled);
    } catch (_) {
      if (autostartCached === null) setAutostartUi(false);
    } finally {
      els.autostartSwitch.disabled = false;
    }
  }

  async function handleAutostartToggle() {
    if (!IS_TAURI) {
      toast('Автозапуск доступен в настольной версии для Windows', 'info');
      return;
    }
    const next = els.autostartSwitch.getAttribute('aria-checked') !== 'true';
    els.autostartSwitch.disabled = true;
    try {
      const enabled = Boolean(await TAURI.core.invoke('set_autostart', { enabled: next }));
      autostartCached = enabled;
      setAutostartUi(enabled);
      updateAutostartHint(enabled);
      toast(enabled ? 'Автозапуск с Windows включён' : 'Автозапуск с Windows выключен', 'success');
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось изменить автозапуск', 'error');
    } finally {
      els.autostartSwitch.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // v2.0: OCR-движок, обновления, резервные копии, портативный режим
  // ---------------------------------------------------------------------------

  function updateOcrEngineUi() {
    if (!els.ocrEngineGroup) return;
    const engine = state.paddleOcr ? 'paddle' : 'tess';
    els.ocrEngineGroup.querySelectorAll('.seg-btn').forEach((button) => {
      const active = button.dataset.ocrEngine === engine;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function applyOcrEngine(engine, persist) {
    state.paddleOcr = engine !== 'tess';
    updateOcrEngineUi();
    if (persist) storageSet(STORAGE_KEYS.paddleOcr, state.paddleOcr ? '1' : '0');
  }

  function renderUpdateResult(info, message, kind) {
    if (!els.updateResult) return;
    els.updateResult.hidden = false;
    els.updateResult.classList.toggle('is-ok', kind === 'ok');
    els.updateResult.classList.toggle('is-error', kind === 'error');
    if (typeof message === 'string') {
      els.updateResult.innerHTML = '<span>' + escapeHtml(message) + '</span>';
      return;
    }
    if (!info) { els.updateResult.hidden = true; return; }
    if (!info.hasUpdate) {
      els.updateResult.innerHTML = '<span><strong>У вас последняя версия.</strong> Установлено: ' + escapeHtml(info.current) + '.</span>';
      return;
    }
    const hasUrl = /^https?:\/\//i.test(String(info.url || ''));
    els.updateResult.innerHTML =
      '<span><strong>Доступна версия ' + escapeHtml(info.latest) + '</strong> (сейчас ' + escapeHtml(info.current) + ').</span>' +
      (info.notes ? '<span>' + escapeHtml(info.notes) + '</span>' : '') +
      (hasUrl
        ? '<div class="update-result-actions"><button class="soft-btn" id="updateInstallBtn" type="button"><svg class="icon"><use href="#i-download"/></svg><span>Скачать и установить ' + escapeHtml(info.latest) + '</span></button></div>'
        : '<span>В манифесте не указана ссылка на установщик.</span>');
    const installBtn = document.getElementById('updateInstallBtn');
    if (installBtn) installBtn.addEventListener('click', handleInstallUpdate);
  }

  async function handleCheckUpdate() {
    const url = (els.updateUrlInput.value || '').trim();
    storageSet(STORAGE_KEYS.updateUrl, url);
    if (!/^https?:\/\//i.test(url)) {
      renderUpdateResult(null, 'Укажите адрес манифеста обновлений, начинающийся с https:// (или http://).', 'error');
      try { els.updateUrlInput.focus(); } catch (_) { /* ignore */ }
      return;
    }
    if (!IS_TAURI) {
      renderUpdateResult(null, 'Проверка обновлений доступна в настольном приложении Windows.', 'error');
      return;
    }
    els.updateCheckBtn.disabled = true;
    const label = els.updateCheckBtn.querySelector('span');
    if (label) label.textContent = 'Проверяю…';
    try {
      const info = await TAURI.core.invoke('check_update', { url });
      state.updateInfo = info;
      renderUpdateResult(info);
    } catch (raw) {
      const error = normalizeError(raw);
      renderUpdateResult(null, error.message || 'Не удалось проверить обновления.', 'error');
    } finally {
      els.updateCheckBtn.disabled = false;
      if (label) label.textContent = 'Проверить';
    }
  }

  async function handleInstallUpdate() {
    const info = state.updateInfo;
    if (!info || !info.url) return;
    if (!IS_TAURI) { toast('Установка обновлений доступна в настольном приложении', 'info'); return; }
    const btn = document.getElementById('updateInstallBtn');
    if (btn) { btn.disabled = true; const sp = btn.querySelector('span'); if (sp) sp.textContent = 'Скачиваю и запускаю…'; }
    try {
      await TAURI.core.invoke('install_update', { url: info.url });
      toast('Установщик запущен — приложение закроется для обновления', 'success');
    } catch (raw) {
      const error = normalizeError(raw);
      renderUpdateResult(null, error.message || 'Не удалось установить обновление.', 'error');
    }
  }

  function backupFilename(ext) {
    const now = new Date();
    return 'NovelLingo-резервная-копия-' + now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) + '.' + ext;
  }

  async function collectBackup() {
    const storage = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.indexOf('novelingo.') === 0 && key.indexOf('novelingo.library.') !== 0) {
          storage[key] = localStorage.getItem(key);
        }
      }
    } catch (_) { /* ignore */ }
    let library = { app: 'NovelLingo', version: 2, books: [] };
    try {
      if (window.NovelLibraryUI && window.NovelLibraryUI.ready) {
        library = JSON.parse(await window.NovelLibraryUI.exportLibraryJson());
      }
    } catch (_) { /* ignore */ }
    return {
      app: 'NovelLingo', kind: 'full-backup', version: 2, exportedAt: Date.now(),
      localStorage: storage, library
    };
  }

  async function handleBackupExport() {
    if (state.backupBusy) return;
    state.backupBusy = true;
    if (els.backupExportBtn) els.backupExportBtn.disabled = true;
    try {
      const backup = await collectBackup();
      const content = JSON.stringify(backup, null, 2);
      const filename = backupFilename('novelingo');
      const result = await backend.saveExport(content, filename);
      if (result && result.path) {
        toast('Резервная копия сохранена: ' + String(result.path).split(/[\\/]/).pop(), 'success', {
          label: 'Показать', onClick: () => { backend.reveal(result.path).catch(() => {}); }
        }, 6000);
      } else {
        toast('Резервная копия сохранена', 'success');
      }
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось сохранить резервную копию', 'error');
    } finally {
      state.backupBusy = false;
      if (els.backupExportBtn) els.backupExportBtn.disabled = false;
    }
  }

  async function handleBackupImportFile(file) {
    if (!file || state.backupBusy) return;
    state.backupBusy = true;
    if (els.backupImportBtn) els.backupImportBtn.disabled = true;
    try {
      const text = await file.text();
      let backup;
      try { backup = JSON.parse(text); } catch (_) { throw new Error('Файл не похож на резервную копию NovelLingo.'); }
      if (!backup || backup.app !== 'NovelLingo' || !backup.library) {
        throw new Error('Файл не похож на резервную копию NovelLingo.');
      }
      // Сначала восстанавливаем локальные настройки, затем библиотеку.
      const storage = backup.localStorage && typeof backup.localStorage === 'object' ? backup.localStorage : {};
      for (const [key, value] of Object.entries(storage)) {
        if (key.indexOf('novelingo.') !== 0 || typeof value !== 'string') continue;
        try { localStorage.setItem(key, value); } catch (_) { /* ignore */ }
      }
      let importedBooks = 0;
      if (window.NovelLibraryUI && window.NovelLibraryUI.ready) {
        importedBooks = await window.NovelLibraryUI.importLibraryJson(JSON.stringify(backup.library), true);
      }
      // Применяем восстановленные настройки к интерфейсу.
      applyTheme(storageGet(STORAGE_KEYS.theme) === 'light' ? 'light' : 'dark', false);
      applyCardStyle(storageGet(STORAGE_KEYS.cardStyle), false);
      applyCardFont(storageGet(STORAGE_KEYS.cardFont), false);
      applyOcrEngine(storageGet(STORAGE_KEYS.paddleOcr) === '0' ? 'tess' : 'paddle', false);
      els.sourceLang.value = normalizeSource(storageGet(STORAGE_KEYS.source));
      els.screenLang.value = normalizeSource(storageGet(STORAGE_KEYS.screenLang) || 'auto');
      els.updateUrlInput.value = savedUpdateUrl();
      els.glossaryInput.value = loadGlossaryText();
      updateGlossaryHint();
      state.history = loadHistory();
      renderHistory();
      state.updateInfo = null;
      if (els.updateResult) els.updateResult.hidden = true;
      toast('Данные восстановлены · книг: ' + importedBooks + '. Перезапуск не требуется.', 'success');
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось импортировать резервную копию', 'error');
    } finally {
      state.backupBusy = false;
      if (els.backupImportBtn) els.backupImportBtn.disabled = false;
    }
  }

  function renderAppInfo(info) {
    state.appInfo = info;
    const textEl = els.portableHint ? (els.portableHint.querySelector('.portable-text') || els.portableHint) : null;
    if (state.portableBusy) {
      if (textEl) textEl.textContent = 'Переключаю портативный режим…';
      return;
    }
    if (!info) {
      if (els.portableSwitch) { els.portableSwitch.setAttribute('aria-checked', 'false'); els.portableSwitch.disabled = true; }
      if (textEl) textEl.textContent = 'Портативный режим доступен в настольном приложении Windows.';
      return;
    }
    if (els.portableSwitch) {
      els.portableSwitch.disabled = state.portableBusy;
      els.portableSwitch.setAttribute('aria-checked', info.portable ? 'true' : 'false');
    }
    if (textEl) {
      textEl.textContent = info.portable
        ? 'Портативный режим включён: настройки и библиотека хранятся в папке NovelLingo-data рядом с exe. После переключения перезапустите программу.'
        : 'Настройки и библиотека хранятся в папке данных приложения. Включите портативный режим, чтобы держать их в папке NovelLingo-data рядом с exe. После переключения перезапустите программу.';
    }
    if (els.appInfoHint) {
      els.appInfoHint.textContent = 'Версия ' + info.version + ' · ' + (info.portable ? 'портативный режим' : 'обычный режим') + ' · данные: ' + info.dataDir;
    }
  }

  async function refreshAppInfo(force) {
    if (!IS_TAURI) { renderAppInfo(null); return; }
    if (state.appInfoLoaded && !force) { renderAppInfo(state.appInfo); return; }
    try {
      const info = await TAURI.core.invoke('get_app_info');
      state.appInfoLoaded = true;
      renderAppInfo(info);
    } catch (_) {
      renderAppInfo(null);
    }
  }

  async function handlePortableToggle() {
    if (!IS_TAURI || state.portableBusy || !els.portableSwitch) return;
    const next = els.portableSwitch.getAttribute('aria-checked') !== 'true';
    state.portableBusy = true;
    if (els.portableSwitch) els.portableSwitch.disabled = true;
    if (els.portableHint) els.portableHint.textContent = 'Переключаю портативный режим…';
    try {
      const info = await TAURI.core.invoke('set_portable_mode', { enabled: next });
      state.appInfo = info;
      state.appInfoLoaded = true;
      toast(next ? 'Портативный режим включён. Перезапустите NovelLingo — данные будут храниться рядом с exe.' : 'Портативный режим выключен. Перезапустите NovelLingo.', 'success', null, 6000);
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось переключить портативный режим', 'error');
    } finally {
      state.portableBusy = false;
      renderAppInfo(state.appInfo);
    }
  }

  function renderChangelog() {
    if (!els.changelogBody) return;
    const list = Array.isArray(window.NovelChangelog) ? window.NovelChangelog : [];
    if (!list.length) {
      els.changelogBody.innerHTML = '<p class="setting-hint">История обновлений пока пуста.</p>';
      return;
    }
    els.changelogBody.innerHTML = list.map((entry, index) => {
      const items = Array.isArray(entry.items) ? entry.items : [];
      return '<section class="changelog-entry' + (index === 0 ? ' is-latest' : '') + '">' +
        '<div class="changelog-entry-head">' +
          '<span class="changelog-version">' + escapeHtml(entry.version || '') + '</span>' +
          (index === 0 ? '<span class="changelog-current">текущая версия</span>' : '') +
          '<time class="changelog-date">' + escapeHtml(entry.date || '') + '</time>' +
        '</div>' +
        (entry.title ? '<h4 class="changelog-entry-title">' + escapeHtml(entry.title) + '</h4>' : '') +
        '<ul class="changelog-list">' + items.map((item) => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul>' +
      '</section>';
    }).join('');
  }

  function openChangelog() {
    if (!els.changelogModal) return;
    renderChangelog();
    els.changelogModal.hidden = false;
    setTimeout(() => { try { els.closeChangelogBtn.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }, 40);
  }

  function closeChangelog() {
    if (els.changelogModal) els.changelogModal.hidden = true;
  }

  async function refreshCacheStats() {
    if (!els.cacheStats) return;
    if (!IS_TAURI) {
      els.cacheStats.textContent = 'Кэш переводов работает в настольном приложении.';
      if (els.cacheClearBtn) els.cacheClearBtn.disabled = true;
      return;
    }
    try {
      const stats = await TAURI.core.invoke('translation_cache_stats');
      const entries = Number(stats && stats.entries) || 0;
      const hits = Number(stats && stats.hits) || 0;
      const misses = Number(stats && stats.misses) || 0;
      els.cacheStats.textContent = entries
        ? 'В кэше переводов: ' + entries + ' · попаданий: ' + hits + ' · промахов: ' + misses
        : 'Кэш переводов пуст · попаданий: ' + hits + ' · промахов: ' + misses;
      if (els.cacheClearBtn) els.cacheClearBtn.disabled = entries === 0;
    } catch (_) {
      els.cacheStats.textContent = 'Не удалось получить статистику кэша.';
    }
  }

  async function handleCacheClear() {
    if (!IS_TAURI) return;
    try {
      const removed = await TAURI.core.invoke('translation_cache_clear');
      toast('Кэш переводов очищен' + (removed ? ' · удалено: ' + removed : ''), 'success');
      refreshCacheStats();
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось очистить кэш переводов', 'error');
    }
  }

  function refreshSettingsPanel() {
    refreshRecorderButtons();
    updateCardStyleUi();
    updateCardFontUi();
    updateOcrEngineUi();
    refreshCacheStats();
    if (document.activeElement !== els.glossaryInput) {
      els.glossaryInput.value = loadGlossaryText();
      updateGlossaryHint();
    }
    if (els.updateUrlInput && document.activeElement !== els.updateUrlInput) {
      els.updateUrlInput.value = savedUpdateUrl();
    }
    refreshAutostartUi();
    refreshAppInfo(false);
  }

  async function captureScreen(mode) {
    if (screenBusy) return;
    if (!IS_TAURI) {
      toast('Захват экрана работает в настольном приложении NovelLingo', 'info');
      return;
    }
    screenBusy = true;
    storageSet(STORAGE_KEYS.screenLang, normalizeSource(els.screenLang.value));
    const isSelect = mode === 'select';
    if (isSelect) {
      els.screenTranslateBtn.classList.add('is-busy');
      els.screenBtnLabel.textContent = 'Захватываю экран…';
    }
    try {
      if (isSelect) await TAURI.core.invoke('start_screen_capture');
      else await TAURI.core.invoke('start_screen_capture_mode', { mode });
    } catch (raw) {
      const error = normalizeError(raw);
      toast(error.message || 'Не удалось захватить экран', 'error');
    } finally {
      screenBusy = false;
      els.screenTranslateBtn.classList.remove('is-busy');
      els.screenBtnLabel.textContent = 'Перевести экран';
    }
  }

  function handleScreenTranslate() {
    captureScreen('select');
  }

  function handleFullScreenCapture() {
    captureScreen('full');
  }

  function handleRepeatCapture() {
    captureScreen('repeat');
  }

  function handleHoverCapture() {
    captureScreen('hover');
  }

  function handleLiveCapture() {
    captureScreen('live');
  }

  function handleChapterCapture() {
    captureScreen('chapter');
  }

  function handleScreenLangChange() {
    const value = normalizeSource(els.screenLang.value);
    els.screenLang.value = value;
    storageSet(STORAGE_KEYS.screenLang, value);
  }

  // ---------------------------------------------------------------------------
  // Перетаскивание файлов
  // ---------------------------------------------------------------------------

  function hasFiles(event) {
    const dt = event.dataTransfer;
    if (!dt || !dt.types) return false;
    return Array.from(dt.types).indexOf('Files') !== -1;
  }

  function hideDropOverlay() {
    dragDepth = 0;
    els.dropOverlay.classList.remove('is-visible');
  }

  function bindDragAndDrop() {
    const area = els.editorWrap;

    area.addEventListener('dragenter', (event) => {
      if (!hasFiles(event) || state.running) return;
      event.preventDefault();
      dragDepth += 1;
      els.dropOverlay.classList.add('is-visible');
    });

    area.addEventListener('dragover', (event) => {
      if (!hasFiles(event) || state.running) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });

    area.addEventListener('dragleave', (event) => {
      if (!hasFiles(event) || state.running) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) els.dropOverlay.classList.remove('is-visible');
    });

    area.addEventListener('drop', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      hideDropOverlay();
      if (state.running) return;
      const files = event.dataTransfer && event.dataTransfer.files;
      if (files && files.length) {
        const file = files[0];
        const isImage = /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name) || (file.type || '').indexOf('image/') === 0;
        const isArchive = /\.(cbz|zip)$/i.test(file.name);
        if (isImage && window.NovelComicUI && window.NovelComicUI.openFolderFiles) {
          setMode('comic', true);
          window.NovelComicUI.openFolderFiles(files);
          return;
        }
        if (isArchive && window.NovelComicUI && window.NovelComicUI.openCbz) {
          setMode('comic', true);
          window.NovelComicUI.openCbz(file);
          return;
        }
        loadTextFile(file, 'Файл «' + file.name + '»');
      }
    });

    // Не даём браузеру открыть файл, если его бросили мимо зоны редактора.
    window.addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
    window.addEventListener('drop', (event) => { if (hasFiles(event)) event.preventDefault(); });
  }

  // ---------------------------------------------------------------------------
  // Тема и окно
  // ---------------------------------------------------------------------------

  function applyTheme(theme, persist) {
    const value = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', value);
    const label = value === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему';
    els.themeBtn.title = label;
    els.themeBtn.setAttribute('aria-label', label);
    if (persist) storageSet(STORAGE_KEYS.theme, value);
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    applyTheme(current === 'dark' ? 'light' : 'dark', true);
  }

  async function refreshMaximizeIcon() {
    if (!IS_TAURI) return;
    const maximized = await backend.windowIsMaximized();
    const use = els.winMaxIcon.querySelector('use');
    if (use) use.setAttribute('href', maximized ? '#i-restore' : '#i-max');
    els.winMax.title = maximized ? 'Восстановить' : 'Развернуть';
    els.winMax.setAttribute('aria-label', maximized ? 'Восстановить окно' : 'Развернуть окно');
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // Главная кнопка
    els.translateBtn.addEventListener('click', handleTranslateClick);

    // Ввод
    els.sourceText.addEventListener('input', onSourceInput);
    els.sourceLang.addEventListener('change', () => {
      storageSet(STORAGE_KEYS.source, normalizeSource(els.sourceLang.value));
      updateStaleState();
    });

    els.exampleBtn.addEventListener('click', handleExample);
    els.clearBtn.addEventListener('click', handleClear);
    els.pasteBtn.addEventListener('click', handlePaste);
    els.uploadBtn.addEventListener('click', handleUploadClick);
    els.fileInput.addEventListener('change', () => {
      const file = els.fileInput.files && els.fileInput.files[0];
      if (file) loadTextFile(file, 'Файл «' + file.name + '»');
    });

    // Результат
    els.copyBtn.addEventListener('click', handleCopy);
    els.saveBtn.addEventListener('click', handleSave);
    if (els.ttsBtn) els.ttsBtn.addEventListener('click', toggleTextTts);
    els.retryBtn.addEventListener('click', handleRetry);

    els.outputWrap.addEventListener('scroll', () => {
      if (!state.running) return;
      const distance = els.outputWrap.scrollHeight - els.outputWrap.scrollTop - els.outputWrap.clientHeight;
      state.followOutput = distance < 40;
    }, { passive: true });

    // Тема и переключатель режимов
    els.themeBtn.addEventListener('click', toggleTheme);
    els.tabBtnScreen.addEventListener('click', () => setMode('screen', true));
    els.tabBtnText.addEventListener('click', () => setMode('text', true));
    if (els.tabBtnLibrary) els.tabBtnLibrary.addEventListener('click', () => setMode('library', true));
    if (els.tabBtnComic) els.tabBtnComic.addEventListener('click', () => setMode('comic', true));
    els.screenTranslateBtn.addEventListener('click', handleScreenTranslate);
    els.fullScreenBtn.addEventListener('click', handleFullScreenCapture);
    els.repeatRegionBtn.addEventListener('click', handleRepeatCapture);
    if (els.collectChapterBtn) els.collectChapterBtn.addEventListener('click', handleChapterCapture);
    if (els.hoverBtn) els.hoverBtn.addEventListener('click', handleHoverCapture);
    if (els.liveBtn) els.liveBtn.addEventListener('click', handleLiveCapture);
    if (els.toLibraryBtn) {
      els.toLibraryBtn.addEventListener('click', () => {
        if (!window.NovelLibraryUI) { toast('Библиотека ещё загружается', 'info'); return; }
        window.NovelLibraryUI.addFromText({
          src: els.sourceText.value,
          out: state.lastOutput,
          sourceLang: normalizeSource(els.sourceLang.value)
        });
      });
    }
    els.screenLang.addEventListener('change', handleScreenLangChange);

    if (els.ocrEngineGroup) {
      els.ocrEngineGroup.addEventListener('click', (event) => {
        const button = event.target.closest('.seg-btn');
        if (!button || !button.dataset.ocrEngine) return;
        applyOcrEngine(button.dataset.ocrEngine, true);
        toast(button.dataset.ocrEngine === 'paddle' ? 'OCR: Tesseract + PaddleOCR (китайский и японский — PaddleOCR)' : 'OCR: только Tesseract', 'success');
      });
    }
    if (els.updateCheckBtn) els.updateCheckBtn.addEventListener('click', handleCheckUpdate);
    if (els.updateUrlInput) {
      els.updateUrlInput.value = savedUpdateUrl();
      els.updateUrlInput.addEventListener('change', () => {
        storageSet(STORAGE_KEYS.updateUrl, els.updateUrlInput.value.trim());
      });
    }
    if (els.backupExportBtn) els.backupExportBtn.addEventListener('click', handleBackupExport);
    if (els.backupImportBtn) els.backupImportBtn.addEventListener('click', () => { if (els.backupImportInput) els.backupImportInput.click(); });
    if (els.backupImportInput) {
      els.backupImportInput.addEventListener('change', () => {
        const file = els.backupImportInput.files && els.backupImportInput.files[0];
        els.backupImportInput.value = '';
        if (file) handleBackupImportFile(file);
      });
    }
    if (els.portableSwitch) els.portableSwitch.addEventListener('click', handlePortableToggle);
    if (els.cacheClearBtn) els.cacheClearBtn.addEventListener('click', handleCacheClear);
    if (els.openChangelogBtn) els.openChangelogBtn.addEventListener('click', openChangelog);
    if (els.closeChangelogBtn) els.closeChangelogBtn.addEventListener('click', closeChangelog);
    if (els.changelogModal) {
      els.changelogModal.addEventListener('click', (event) => {
        if (event.target === els.changelogModal) closeChangelog();
      });
    }

    // События от библиотеки и оверлея
    window.addEventListener('novelingo:toast', (event) => {
      const detail = event.detail || {};
      toast(detail.message || '', detail.type || 'info', detail.action || null);
    });
    window.addEventListener('novelingo:goto-text', () => setMode('text', true));
    if (IS_TAURI) {
      TAURI.event.listen('novelingo://open-library', (event) => {
        setMode('library', true);
        const bookId = typeof event.payload === 'string' ? event.payload : '';
        if (bookId && window.NovelLibraryUI && window.NovelLibraryUI.ready) {
          setTimeout(() => window.NovelLibraryUI.openBook(bookId), 60);
        }
      });
      TAURI.event.listen('novelingo://translate-clipboard', (event) => {
        const text = typeof event.payload === 'string' ? event.payload : '';
        if (!text.trim()) {
          toast('Буфер обмена пуст', 'info');
          return;
        }
        if (state.running) cancelCurrentRun(false);
        setMode('text', true);
        els.sourceText.value = text;
        onSourceInput();
        els.sourceText.focus();
        startTranslation();
      });
    }
    window.addEventListener('focus', () => {
      syncScreenLangFromStorage();
      refreshHistoryFromStorage();
    });
    els.settingsBtn.addEventListener('click', toggleSettings);
    els.closeSettingsBtn.addEventListener('click', () => closeSettings(true));
    els.autostartSwitch.addEventListener('click', handleAutostartToggle);
    els.cardStyleGroup.addEventListener('click', (event) => {
      const button = event.target.closest('.seg-btn');
      if (!button || !button.dataset.cardStyle) return;
      applyCardStyle(button.dataset.cardStyle, true);
    });
    els.cardFontGroup.addEventListener('click', (event) => {
      const button = event.target.closest('.seg-btn');
      if (!button || !button.dataset.cardFont) return;
      applyCardFont(button.dataset.cardFont, true);
    });

    // Ускоренная прокрутка длинной панели настроек: одно колесо — ~1.75 обычного шага.
    const settingsBody = els.settingsDrawer ? els.settingsDrawer.querySelector('.settings-body') : null;
    if (settingsBody) {
      settingsBody.addEventListener('wheel', (event) => {
        if (event.ctrlKey) return;
        event.preventDefault();
        const delta = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
        const speed = Math.abs(delta) >= 40 ? 1.75 : 1.0;
        settingsBody.scrollTop += delta * speed;
      }, { passive: false });
    }

    // Запись горячих клавиш в настройках
    document.querySelectorAll('.hotkey-recorder').forEach((button) => {
      button.addEventListener('click', () => startRecording(button.dataset.action));
    });
    document.querySelectorAll('.hotkey-reset').forEach((button) => {
      button.addEventListener('click', () => resetHotkey(button.dataset.action));
    });
    window.addEventListener('keydown', handleHotkeyRecorderKey, true);
    document.addEventListener('click', (event) => {
      if (!state.recordingAction) return;
      const target = event.target;
      if (target && target.closest && (target.closest('.hotkey-recorder') || target.closest('.hotkey-reset'))) return;
      stopRecording();
    }, true);

    // Окно
    els.winMin.addEventListener('click', () => backend.windowMinimize());
    els.winMax.addEventListener('click', () => backend.windowToggleMaximize());
    els.winClose.addEventListener('click', () => backend.windowClose());
    if (IS_TAURI) {
      let resizeTimer = null;
      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(refreshMaximizeIcon, 120);
      });
    }

    // История и настройки
    els.historyBtn.addEventListener('click', toggleHistory);
    els.closeHistoryBtn.addEventListener('click', closeHistory);
    els.drawerBackdrop.addEventListener('click', () => {
      if (state.historyOpen) closeHistory();
      else if (state.settingsOpen) closeSettings(false);
    });
    els.clearHistoryBtn.addEventListener('click', handleClearHistory);

    els.historyList.addEventListener('click', (event) => {
      const item = event.target.closest('.history-item');
      if (!item) return;
      if (event.target.closest('.hi-del')) {
        event.stopPropagation();
        deleteHistoryEntry(item.dataset.id);
        return;
      }
      if (event.target.closest('.hi-copy')) {
        event.stopPropagation();
        const entry = state.history.find((candidate) => candidate.id === item.dataset.id);
        if (!entry) return;
        backend.writeClipboard(entry.out)
          .then(() => toast('Перевод скопирован', 'success'))
          .catch(() => toast('Не удалось скопировать текст', 'error'));
        return;
      }
      loadHistoryEntry(item.dataset.id);
    });

    els.historyList.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const item = event.target.closest('.history-item');
      if (!item || event.target !== item) return;
      event.preventDefault();
      loadHistoryEntry(item.dataset.id);
    });

    // Горячие клавиши
    window.addEventListener('keydown', (event) => {
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier && event.key === 'Enter') {
        if (state.mode !== 'text') return;
        event.preventDefault();
        if (state.historyOpen) closeHistory();
        if (state.settingsOpen) closeSettings(false);
        if (!state.running) startTranslation();
        return;
      }
      if (event.key === 'Escape') {
        if (els.changelogModal && !els.changelogModal.hidden) {
          event.preventDefault();
          closeChangelog();
          return;
        }
        if (state.historyOpen) {
          event.preventDefault();
          closeHistory();
          return;
        }
        if (state.settingsOpen) {
          event.preventDefault();
          closeSettings(false);
          return;
        }
        if (state.running) {
          event.preventDefault();
          cancelCurrentRun(true);
        }
      }
    });

    bindDragAndDrop();
  }

  // ---------------------------------------------------------------------------
  // Запуск
  // ---------------------------------------------------------------------------

  function init() {
    applyTheme(storageGet(STORAGE_KEYS.theme) === 'light' ? 'light' : 'dark', false);

    const savedSource = normalizeSource(storageGet(STORAGE_KEYS.source));
    els.sourceLang.value = savedSource;
    els.screenLang.value = normalizeSource(storageGet(STORAGE_KEYS.screenLang) || 'auto');
    const savedModeRaw = storageGet(STORAGE_KEYS.mode);
    const savedMode = savedModeRaw === 'text' ? 'text'
      : (savedModeRaw === 'library' ? 'library' : (savedModeRaw === 'comic' ? 'comic' : 'screen'));

    state.history = loadHistory();

    bindEvents();
    applyCardStyle(storageGet(STORAGE_KEYS.cardStyle), false);
    applyCardFont(storageGet(STORAGE_KEYS.cardFont), false);
    applyOcrEngine(storageGet(STORAGE_KEYS.paddleOcr) === '0' ? 'tess' : 'paddle', false);
    setMode(savedMode, false);
    initHotkeys();
    initGlossaryUi();
    updateSourceMeta();
    updateClearState();
    updateTranslateEnabled();
    updateOutputCounts('');
    setStatus('idle', 'Ожидание');
    hideDetectedChip();
    renderHistory();
    if (IS_TAURI) {
      refreshMaximizeIcon();
      // Прогреваем данные настроек заранее, чтобы панель открывалась без ожидания.
      setTimeout(() => {
        refreshAppInfo(true);
        refreshAutostartUi();
        refreshCacheStats();
      }, 1200);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
