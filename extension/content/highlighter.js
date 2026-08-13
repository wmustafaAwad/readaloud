// Word-level DOM highlighter. Wraps each word in the captured Range in
// <span class="ra-word" data-w="N">. Exposes window.__ReadAloud.Highlighter.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.Highlighter) return;

  // Two highlighting strategies share the same wordList shape:
  //   - "span"          : wrap each word in <span class="ra-word">. Free,
  //                       fast, supports full-page styling, mutates the DOM.
  //   - "css-highlight" : keep an unmutated Range per word and register it
  //                       in the browser's CSS Custom Highlight registry.
  //                       Used on contentEditable / textarea surfaces where
  //                       any DOM mutation corrupts the editor's model.
  const HL_ACTIVE = "ra-active-word";
  const HL_FULL = "ra-full-text";

  class Highlighter {
    constructor() {
      this.mode = null;          // "span" | "css-highlight" | null
      this.wrappers = [];        // span elements (span mode only)
      // wordList entries — one per source-text token (alpha OR symbol):
      //   { el?, range?, idxs: number[], text, isSymbol }
      // `idxs` lists every server-word global idx bound to this DOM range.
      // Alpha tokens typically hold exactly one (matched by text); symbol
      // tokens may hold zero, one, or several (each unmatched server word
      // that has no other home gets absorbed by the nearest symbol).
      this.wordList = [];
      this.fullHighlightStyle = null;
      this.wordHighlightStyle = null;
      this._reconcileCursor = 0;
      this._serverWordCounter = 0; // mirrors the audio queue's globalIdx counter
      this._cssActiveHL = null;  // browser Highlight for the active word
      this._cssFullHL = null;    // browser Highlight for the full selection
      this._cssStyleEl = null;   // fallback injected <style> for ::highlight()
      this._cssSheet = null;     // constructable stylesheet (preferred)
      this._lastActivePos = -1;  // wordList index last highlighted (resync anchor)
      // Memoize the last setActive() call so an unchanged frame is a no-op
      // (avoids O(n) work + duplicate resync logs at 60fps).
      this._lastGlobalIdx = NaN;
      this._lastSpokenText = undefined;
      this._lastResult = null;
    }

    setStyles(full, word) {
      this.fullHighlightStyle = full;
      this.wordHighlightStyle = word;
      this._applyStyleVars();
    }

    _applyStyleVars() {
      const root = document.documentElement;
      if (this.wordHighlightStyle?.enabled) {
        root.style.setProperty(
          "--ra-word-bg",
          hexWithAlpha(this.wordHighlightStyle.color, this.wordHighlightStyle.opacity)
        );
      }
      if (this.fullHighlightStyle?.enabled) {
        root.style.setProperty(
          "--ra-full-bg",
          hexWithAlpha(this.fullHighlightStyle.color, this.fullHighlightStyle.opacity)
        );
      }
    }

    /** Wrap each word inside `range`. Prefers the CSS Custom Highlight API
     *  EVERYWHERE: it never mutates the DOM, so the highlight survives
     *  virtual-DOM re-renders (X/Twitter and other React/SPA sites) and
     *  rich-text editors (Notion) alike. Falls back to wrapping each word in
     *  <span class="ra-word"> only when the API is unavailable (old browsers).
     *  Returns the word count (matching the audio queue's globalIdx space). */
    wrapRange(range) {
      if (cssHighlightSupported()) {
        return this._wrapAsCssHighlights(range);
      }
      return this._wrapAsSpans(range);
    }

    /** Append another selection's words to the existing wordList, continuing
     *  the globalIdx numbering. Used by "Append ReadAloud". Identical to a
     *  second wrapRange() call — the wrap methods seed globalIdx from the
     *  current wordList length, so numbering stays contiguous. Returns the
     *  number of words appended. */
    appendRange(range) {
      const before = this.wordList.length;
      this.wrapRange(range);
      return this.wordList.length - before;
    }

    _wrapAsCssHighlights(range) {
      this.mode = "css-highlight";
      this._installCssHighlightStyles();

      const textNodes = collectTextNodes(range);

      for (const tn of textNodes) {
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end = tn === range.endContainer ? range.endOffset : tn.data.length;
        if (end <= start) continue;
        let i = start;
        while (i < end) {
          while (i < end && /\s/.test(tn.data[i])) i++;
          if (i >= end) break;
          const tokStart = i;
          while (i < end && !/\s/.test(tn.data[i])) i++;
          const tok = tn.data.slice(tokStart, i);
          // Wrap EVERY non-whitespace token. Alpha tokens (containing a
          // letter or digit) match by text against server words; symbol
          // tokens (no alnum) absorb server tokens that have no other home —
          // Kokoro speaks symbols like "→" / "&" / "%" with real audio and
          // timing, and we need a DOM range to light up during that audio.
          const isSymbol = !/[\p{L}\p{N}]/u.test(tok);
          const wordRange = document.createRange();
          wordRange.setStart(tn, tokStart);
          wordRange.setEnd(tn, i);
          this.wordList.push({
            range: wordRange,
            idxs: [],
            text: tok.replace(/[^\w']/g, ""),
            isSymbol,
          });
          if (this.fullHighlightStyle?.enabled) {
            this._cssFullHL.add(wordRange);
          }
        }
      }
      return this.wordList.length;
    }

    _installCssHighlightStyles() {
      if (!this._cssActiveHL) {
        this._cssActiveHL = new Highlight();
        CSS.highlights.set(HL_ACTIVE, this._cssActiveHL);
      }
      if (!this._cssFullHL) {
        this._cssFullHL = new Highlight();
        CSS.highlights.set(HL_FULL, this._cssFullHL);
      }
      if (!this._cssSheet && !this._cssStyleEl) {
        const word = this.wordHighlightStyle;
        const full = this.fullHighlightStyle;
        const wordBg = word?.enabled
          ? hexWithAlpha(word.color, word.opacity)
          : "rgba(255, 241, 118, 0.8)";
        const fullBg = full?.enabled
          ? hexWithAlpha(full.color, full.opacity)
          : "transparent";
        // CSS Custom Highlight API only supports background-color, color,
        // text-decoration, text-shadow — no border-radius, no padding.
        const cssText =
          "::highlight(" + HL_ACTIVE + ") { background-color: " + wordBg + "; }\n" +
          "::highlight(" + HL_FULL +   ") { background-color: " + fullBg + "; }";

        // Prefer a constructable stylesheet adopted into the document. It lives
        // in the CSSOM, not as a DOM <style> node, so SPA frameworks (X/Twitter's
        // React, etc.) can't prune it from <head>, and it isn't subject to the
        // page's style-src CSP. Fall back to a <style> element if unsupported.
        let adopted = false;
        try {
          if ("adoptedStyleSheets" in Document.prototype && typeof CSSStyleSheet === "function") {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(cssText);
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            this._cssSheet = sheet;
            adopted = true;
          }
        } catch (_) { /* fall through to <style> */ }

        if (!adopted) {
          this._cssStyleEl = document.createElement("style");
          this._cssStyleEl.dataset.readaloud = "1";
          this._cssStyleEl.textContent = cssText;
          document.head.appendChild(this._cssStyleEl);
        }
      }
    }

    _wrapAsSpans(range) {
      this.mode = "span";
      const textNodes = collectTextNodes(range);

      for (const tn of textNodes) {
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end =
          tn === range.endContainer ? range.endOffset : tn.data.length;
        const slice = tn.data.slice(start, end);
        if (!slice.trim()) continue;

        // Tokenize: preserve whitespace as separate tokens.
        // Wrap EVERY non-whitespace token (alpha or symbol). Kokoro speaks
        // symbol tokens like "→" / "&" / "%" with real audio; we need a DOM
        // range to light up during their span. See the css-highlight wrap.
        const tokens = slice.split(/(\s+)/);
        const frag = document.createDocumentFragment();
        for (const tok of tokens) {
          if (!tok.length) continue;
          if (/^\s+$/.test(tok)) {
            frag.appendChild(document.createTextNode(tok));
          } else {
            const isSymbol = !/[\p{L}\p{N}]/u.test(tok);
            const span = document.createElement("span");
            span.className = "ra-word";
            span.dataset.w = "";
            span.textContent = tok;
            this.wrappers.push(span);
            this.wordList.push({
              el: span,
              idxs: [],
              text: tok.replace(/[^\w']/g, ""),
              isSymbol,
            });
            frag.appendChild(span);
          }
        }

        // Replace the slice in this text node with the fragment.
        const before = tn.data.slice(0, start);
        const after = tn.data.slice(end);
        const parent = tn.parentNode;
        if (!parent) continue;
        if (before) parent.insertBefore(document.createTextNode(before), tn);
        parent.insertBefore(frag, tn);
        if (after) parent.insertBefore(document.createTextNode(after), tn);
        parent.removeChild(tn);
      }

      if (this.fullHighlightStyle?.enabled) {
        for (const w of this.wrappers) w.classList.add("ra-word--full");
      }
      return this.wordList.length;
    }

    /** Reconcile wordList against the words the server actually produced, in
     *  streaming order. Each server word is assigned a monotonically-increasing
     *  index (`_serverWordCounter`) that EXACTLY mirrors the audio queue's
     *  globalIdx counter (both advance once per server word, in the same order,
     *  across sentences AND appended blocks).
     *
     *  Two kinds of DOM entries:
     *    - alpha (isSymbol=false): matched by normalized text.
     *    - symbol: never matched by text. Instead, it ABSORBS any server token
     *      that has no alpha home — Kokoro speaks symbols like "→" / "&" / "%"
     *      with real audio + timing, so the DOM symbol stays lit during that
     *      audio. One symbol can hold several server idxs (e.g. if Kokoro ever
     *      expanded "→" to "right" + "arrow" the same range absorbs both).
     *
     *  An unmatched-and-unabsorbable server token leaves a gap (no highlight
     *  for those few hundred ms) without desyncing the rest. */
    reconcileWithServerWords(serverWords) {
      const LOOKAHEAD = 5;
      const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9']/g, "");
      let dropped = 0;
      let matched = 0;
      let absorbed = 0;

      const findAlphaMatch = (key) => {
        // Look ahead from the cursor for an alpha word whose text matches.
        // Skip symbols while scanning — they don't match by text.
        const end = Math.min(this._reconcileCursor + LOOKAHEAD + 1, this.wordList.length);
        for (let i = this._reconcileCursor; i < end; i++) {
          const w = this.wordList[i];
          if (w.isSymbol) continue;
          if (norm(w.text) === key) return i;
        }
        return -1;
      };

      const nearestSymbol = () => {
        // First symbol at or just past the cursor (within the lookahead window).
        const end = Math.min(this._reconcileCursor + LOOKAHEAD, this.wordList.length);
        for (let i = this._reconcileCursor; i < end; i++) {
          if (this.wordList[i].isSymbol) return i;
        }
        return -1;
      };

      const dropAlphaExtras = (from, untilExclusive) => {
        // Drop ALPHA entries in [from, untilExclusive); keep symbols (they may
        // already hold absorbed server idxs from prior iterations).
        let writeIdx = from;
        let removed = 0;
        for (let i = from; i < untilExclusive; i++) {
          const w = this.wordList[i];
          if (w.isSymbol) {
            // keep — swap into the write position
            this.wordList[writeIdx++] = w;
          } else {
            if (w.el && w.el.parentNode) {
              w.el.parentNode.replaceChild(
                document.createTextNode(w.el.textContent || ""),
                w.el
              );
            }
            if (w.range && this._cssFullHL) {
              try { this._cssFullHL.delete(w.range); } catch (_) {}
            }
            removed++;
          }
        }
        if (removed > 0) {
          // Shift the tail down by `removed`.
          this.wordList.copyWithin(writeIdx, untilExclusive);
          this.wordList.length -= removed;
          this.wrappers = this.wrappers.filter((el) => el.parentNode);
        }
        return removed;
      };

      for (const sw of serverWords) {
        const serverIdx = this._serverWordCounter++; // mirrors audio globalIdx
        const key = norm(sw.text);

        let found = key ? findAlphaMatch(key) : -1;

        if (found !== -1) {
          // Drop any alpha extras (keeping symbols) sitting between cursor and match.
          if (found > this._reconcileCursor) {
            const removed = dropAlphaExtras(this._reconcileCursor, found);
            dropped += removed;
            found -= removed;
          }
          const w = this.wordList[found];
          w.idxs.push(serverIdx);
          if (w.el) w.el.dataset.w = w.idxs.join(",");
          this._reconcileCursor = found + 1;
          matched++;
          continue;
        }

        // No alpha text match. Try to absorb into a nearby symbol first.
        const sym = nearestSymbol();
        if (sym !== -1) {
          const w = this.wordList[sym];
          w.idxs.push(serverIdx);
          if (w.el) w.el.dataset.w = w.idxs.join(",");
          // Don't advance cursor — a symbol can absorb several consecutive
          // unmatched server tokens before an alpha match pushes past it.
          absorbed++;
          continue;
        }

        // Still no home. A pure-punctuation server token (empty norm — Kokoro
        // emits these for sentence-ending '.', ',', etc. that the DOM fused
        // into the prior alpha word, e.g. "then.") attaches to the most
        // recently stamped DOM entry, so its brief audio still lights
        // something — the trailing punctuation visually belongs to that word.
        if (!key && this._reconcileCursor > 0) {
          const prev = this.wordList[this._reconcileCursor - 1];
          if (prev) {
            prev.idxs.push(serverIdx);
            if (prev.el) prev.el.dataset.w = prev.idxs.join(",");
            absorbed++;
            continue;
          }
        }

        // Truly orphaned server token (an alpha word with no DOM word and no
        // symbol in range). Leaves a brief dark gap, but doesn't desync. This
        // is EXPECTED on complex pages (selection vs. server tokenization
        // differences), so it's a debug log, not a warning.
        console.debug(
          "[readaloud] reconcile: server word",
          JSON.stringify(sw.text),
          "(idx " + serverIdx + ") has no DOM match"
        );
      }

      if (dropped > 0) {
        console.log(
          "[readaloud] reconcile: dropped",
          dropped,
          "DOM alpha word(s) not matched to server words"
        );
      }
      return { dropped, matched, absorbed };
    }

    /** Highlight the word for `globalIdx`, cross-checking it against the word
     *  the audio is actually speaking (`spokenText`, from the host clock).
     *
     *  The index→DOM mapping (a word's `idxs`) can drift out of lockstep with
     *  the audio if a sentence advances one counter but not the other (a
     *  dropped/failed enqueue) — the highlight then walks the right cadence on
     *  the WRONG paragraph. When `spokenText` disagrees with the indexed DOM
     *  word we AUTO-RESYNC: relocate to the DOM word whose text matches, nearest
     *  the sequential position. If the spoken word has no DOM home we show a gap
     *  rather than a confidently-wrong word.
     *
     *  Returns { mode, pos, text, expectedPos, expectedText, spokenText, delta }
     *  where mode is "match" | "resync" | "gap" | "idx" (no spoken text) so the
     *  caller can surface/ log a resync. Pass globalIdx -1 to clear.
     *
     *  A single DOM entry can hold several server idxs (symbol absorption), so
     *  the index lookup tests membership, not equality. */
    setActive(globalIdx, spokenText) {
      if (globalIdx === this._lastGlobalIdx && spokenText === this._lastSpokenText) {
        return this._lastResult; // unchanged frame — nothing to do
      }
      const idxPos = this._posForIdx(globalIdx);
      const normSpoken = normWord(spokenText);
      let result;

      if (!normSpoken) {
        // Symbol / punctuation / no spoken text: can't verify by text — honor
        // the index mapping as-is.
        this._highlightAt(idxPos);
        if (idxPos !== -1) this._lastActivePos = idxPos;
        result = { mode: "idx", pos: idxPos, text: idxPos >= 0 ? this.wordList[idxPos].text : "", expectedPos: idxPos };
      } else {
        const expectedText = idxPos >= 0 ? this.wordList[idxPos].text : "";
        if (idxPos >= 0 && normWord(expectedText) === normSpoken) {
          this._highlightAt(idxPos);
          this._lastActivePos = idxPos;
          result = { mode: "match", pos: idxPos, text: expectedText, expectedPos: idxPos, expectedText, spokenText };
        } else if (idxPos >= 0) {
          // DRIFT: the index is bound to a DOM word, but it's the WRONG word.
          // Resync to the DOM word whose text matches, nearest the sequential
          // position; if the spoken word isn't in the DOM, show a gap.
          const anchor = this._lastActivePos >= 0 ? this._lastActivePos + 1 : idxPos;
          const q = this._findByText(normSpoken, anchor);
          if (q === -1) {
            this._highlightAt(-1);
            result = { mode: "gap", pos: -1, text: "", expectedPos: idxPos, expectedText, spokenText, anchor };
          } else {
            this._highlightAt(q);
            this._lastActivePos = q;
            result = { mode: "resync", pos: q, text: this.wordList[q].text, expectedPos: idxPos, expectedText, spokenText, anchor, delta: q - idxPos };
          }
        } else {
          // No index binding at all — an orphaned server word (expected on
          // complex pages where selection & server tokenization differ). This
          // is NOT drift; keep the prior behavior of a quiet gap (no resync).
          this._highlightAt(-1);
          result = { mode: "gap", pos: -1, text: "", expectedPos: -1, expectedText: "", spokenText };
        }
      }

      this._lastGlobalIdx = globalIdx;
      this._lastSpokenText = spokenText;
      this._lastResult = result;
      return result;
    }

    /** wordList index whose idxs bind `globalIdx`, or -1. */
    _posForIdx(globalIdx) {
      for (let i = 0; i < this.wordList.length; i++) {
        const w = this.wordList[i];
        if (w.idxs && w.idxs.includes(globalIdx)) return i;
      }
      return -1;
    }

    /** Nearest non-symbol wordList entry whose text matches, preferring a small
     *  window around `anchor` (cheap in steady state), widening to a full scan
     *  only when the window misses (a jump). */
    _findByText(normSpoken, anchor) {
      const W = 8;
      let best = -1, bestDist = Infinity;
      const consider = (lo, hi) => {
        for (let i = Math.max(0, lo); i < Math.min(this.wordList.length, hi); i++) {
          const w = this.wordList[i];
          if (w.isSymbol) continue;
          if (normWord(w.text) === normSpoken) {
            const d = Math.abs(i - anchor);
            if (d < bestDist) { best = i; bestDist = d; }
          }
        }
      };
      consider(anchor - W, anchor + W + 1);
      if (best === -1) consider(0, this.wordList.length);
      return best;
    }

    /** Apply the active highlight to wordList[pos] only (pos -1 clears). */
    _highlightAt(pos) {
      if (this.mode === "css-highlight") {
        if (!this._cssActiveHL) return;
        this._cssActiveHL.clear();
        if (pos >= 0 && this.wordList[pos]?.range) this._cssActiveHL.add(this.wordList[pos].range);
        return;
      }
      for (let i = 0; i < this.wordList.length; i++) {
        const w = this.wordList[i];
        if (!w.el) continue;
        if (i === pos) w.el.classList.add("ra-word--active");
        else w.el.classList.remove("ra-word--active");
      }
    }

    cleanup() {
      // Span mode: unwrap.
      for (const span of this.wrappers) {
        if (!span.parentNode) continue;
        const t = document.createTextNode(span.textContent || "");
        span.parentNode.replaceChild(t, span);
      }
      this.wrappers = [];
      // CSS-highlight mode: clear the registry and remove our <style>.
      if (this._cssActiveHL) {
        try { this._cssActiveHL.clear(); } catch (_) {}
        try { CSS.highlights.delete(HL_ACTIVE); } catch (_) {}
        this._cssActiveHL = null;
      }
      if (this._cssFullHL) {
        try { this._cssFullHL.clear(); } catch (_) {}
        try { CSS.highlights.delete(HL_FULL); } catch (_) {}
        this._cssFullHL = null;
      }
      if (this._cssStyleEl?.parentNode) {
        this._cssStyleEl.parentNode.removeChild(this._cssStyleEl);
      }
      this._cssStyleEl = null;
      if (this._cssSheet) {
        try {
          document.adoptedStyleSheets =
            document.adoptedStyleSheets.filter((s) => s !== this._cssSheet);
        } catch (_) {}
        this._cssSheet = null;
      }
      this.wordList = [];
      this._reconcileCursor = 0;
      this._serverWordCounter = 0;
      this._lastActivePos = -1;
      this._lastGlobalIdx = NaN;
      this._lastSpokenText = undefined;
      this._lastResult = null;
      this.mode = null;
    }
  }

  /** Collect the text nodes a range intersects. Roots the TreeWalker at the
   *  common ancestor's PARENT when that ancestor is itself a text node — a
   *  TreeWalker never yields its own root, so a range fully inside one text
   *  node (a plain paragraph with no child elements) would otherwise yield no
   *  nodes and wrap zero words. */
  function collectTextNodes(range) {
    const cac = range.commonAncestorContainer;
    if (cac.nodeType === Node.TEXT_NODE) {
      return [cac];
    }
    const walker = document.createTreeWalker(cac, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        range.intersectsNode(n) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    const out = [];
    let node;
    while ((node = walker.nextNode())) out.push(node);
    return out;
  }

  /** Normalize a word for text comparison (lowercase alnum + apostrophe).
   *  Symbols/punctuation-only tokens normalize to "" (unverifiable by text). */
  function normWord(s) {
    return (s || "").toLowerCase().replace(/[^a-z0-9']/g, "");
  }

  function cssHighlightSupported() {
    return (
      typeof Highlight === "function" &&
      typeof CSS !== "undefined" &&
      !!CSS.highlights
    );
  }

  function hexWithAlpha(hex, opacity) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${opacity})`;
  }

  NS.Highlighter = Highlighter;
})();
