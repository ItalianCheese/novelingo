/*
 * NovelLingo — склейка абзацев при автоматической прокрутке главы.
 * Работает и в браузере (window.NovelStitch), и в Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NovelStitch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function normalize(text) {
    return String(text == null ? '' : text)
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function createStitcher() {
    let prev = [];

    function addFrame(texts) {
      const curr = [];
      for (const raw of texts || []) {
        const src = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
        const norm = normalize(src);
        if (src && norm) curr.push({ src, norm });
      }
      if (!curr.length) return { added: [], overlap: 0, repeated: false };

      let overlap = 0;
      if (prev.length) {
        const max = Math.min(prev.length, curr.length);
        for (let k = max; k >= 1; k--) {
          let same = true;
          for (let i = 0; i < k; i++) {
            if (prev[prev.length - k + i].norm !== curr[i].norm) { same = false; break; }
          }
          if (same) { overlap = k; break; }
        }
        // Иногда при прокрутке начало текущего кадра оказывается хвостом
        // последнего абзаца предыдущего кадра.
        if (!overlap) {
          const last = prev[prev.length - 1].norm;
          const first = curr[0].norm;
          if (last && first && (last.endsWith(first) || last === first)) overlap = 1;
        }
      }

      const repeated = prev.length > 0 && overlap === curr.length && curr.length <= prev.length;
      const fresh = curr.slice(overlap);
      const added = fresh.map((item) => item.src);
      prev = curr;
      return { added, overlap, repeated };
    }

    return {
      addFrame,
      reset() { prev = []; },
      get previous() { return prev.slice(); }
    };
  }

  return { normalize, createStitcher };
});
