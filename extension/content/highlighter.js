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
      this.wordList = [];        // [{ el?, range?, idx, text }]
      this.fullHighlightStyle = null;
      this.wordHighlightStyle = null;
      this._reconcileCursor = 0;
      this._serverWordCounter = 0; // mirrors the audio queue's globalIdx counter
      this._cssActiveHL = null;  // browser Highlight for the active word
      this._cssFullHL = null;    // browser Highlight for the full selection
      this._cssStyleEl = null;   // fallback injected <style> for ::highlight()
      this._cssSheet = null;     // constructable stylesheet (preferred)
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

      let globalIdx = this.wordList.length; // continue numbering for appends
      for (const tn of textNodes) {
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end = tn === range.endContainer ? range.endOffset : tn.data.length;
        if (end <= start) continue;
        // Walk char-by-char so we know exact offsets into the text node.
        let i = start;
        while (i < end) {
          // Skip whitespace
          while (i < end && /\s/.test(tn.data[i])) i++;
          if (i >= end) break;
          const tokStart = i;
          while (i < end && !/\s/.test(tn.data[i])) i++;
          const tok = tn.data.slice(tokStart, i);
          if (!/[\p{L}\p{N}]/u.test(tok)) continue; // punctuation-only
          const wordRange = document.createRange();
          wordRange.setStart(tn, tokStart);
          wordRange.setEnd(tn, i);
          this.wordList.push({
            range: wordRange,
            idx: globalIdx,
            text: tok.replace(/[^\w']/g, ""),
          });
          globalIdx += 1;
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

      let globalIdx = this.wordList.length; // continue numbering for appends
      for (const tn of textNodes) {
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end =
          tn === range.endContainer ? range.endOffset : tn.data.length;
        const slice = tn.data.slice(start, end);
        if (!slice.trim()) continue;

        // Tokenize: preserve whitespace as separate tokens.
        // Pure-punctuation tokens (no letters/digits) are NOT wrapped — the
        // server's word alignment skips punctuation, so wrapping them here
        // would drift the highlighter's globalIdx ahead of the audio queue's
        // globalIdx by one per punctuation token.
        const tokens = slice.split(/(\s+)/);
        const frag = document.createDocumentFragment();
        for (const tok of tokens) {
          if (!tok.length) continue;
          if (/^\s+$/.test(tok)) {
            frag.appendChild(document.createTextNode(tok));
          } else if (!/[\p{L}\p{N}]/u.test(tok)) {
            // Punctuation-only chunk (e.g. "(", ".", ").") — emit as plain text.
            frag.appendChild(document.createTextNode(tok));
          } else {
            const span = document.createElement("span");
            span.className = "ra-word";
            span.dataset.w = String(globalIdx);
            span.textContent = tok;
            this.wrappers.push(span);
            this.wordList.push({
              el: span,
              idx: globalIdx,
              text: tok.replace(/[^\w']/g, ""),
            });
            globalIdx += 1;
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
     *  across sentences AND appended blocks). The matched DOM word is stamped
     *  with that index.
     *
     *  Why not a contiguous renumber: the audio queue assigns globalIdx per
     *  SERVER word. If a server word has no DOM match (a normalization quirk —
     *  more common in appended tweets with numbers/punctuation), a contiguous
     *  renumber would shift every following DOM word's index by one, and the
     *  highlight would drift ahead of the audio from that point on. By keying
     *  the DOM index to the server-word counter, an unmatched server word just
     *  leaves a gap (that word doesn't highlight) without desyncing the rest. */
    reconcileWithServerWords(serverWords) {
      const LOOKAHEAD = 5;
      const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9']/g, "");
      let dropped = 0;
      let matched = 0;

      for (const sw of serverWords) {
        const serverIdx = this._serverWordCounter++; // mirrors audio globalIdx
        const key = norm(sw.text);
        if (!key) continue;

        const end = Math.min(
          this._reconcileCursor + LOOKAHEAD + 1,
          this.wordList.length
        );
        let found = -1;
        for (let i = this._reconcileCursor; i < end; i++) {
          if (norm(this.wordList[i].text) === key) { found = i; break; }
        }
        if (found === -1) {
          // No DOM word for this server word — leave a gap (it won't highlight)
          // but do NOT desync the indices of the words that follow.
          console.warn(
            "[readaloud] reconcile: server word",
            JSON.stringify(sw.text),
            "(idx " + serverIdx + ") has no DOM match"
          );
          continue;
        }
        // Drop extra DOM words sitting before the match.
        if (found > this._reconcileCursor) {
          for (let i = this._reconcileCursor; i < found; i++) {
            const w = this.wordList[i];
            if (w.el && w.el.parentNode) {
              w.el.parentNode.replaceChild(
                document.createTextNode(w.el.textContent || ""),
                w.el
              );
            }
            if (w.range && this._cssFullHL) {
              try { this._cssFullHL.delete(w.range); } catch (_) {}
            }
          }
          const removed = found - this._reconcileCursor;
          this.wordList.splice(this._reconcileCursor, removed);
          this.wrappers = this.wrappers.filter((el) => el.parentNode);
          dropped += removed;
          found = this._reconcileCursor;
        }
        // Stamp the matched DOM word with the SERVER word's index so it maps
        // 1:1 onto the audio queue's globalIdx.
        this.wordList[found].idx = serverIdx;
        if (this.wordList[found].el) {
          this.wordList[found].el.dataset.w = String(serverIdx);
        }
        this._reconcileCursor++;
        matched++;
      }

      if (dropped > 0) {
        console.log(
          "[readaloud] reconcile: dropped",
          dropped,
          "DOM word(s) not matched to server words"
        );
      }
      return { dropped, matched };
    }

    /** Highlight word at given global index. Pass -1 to clear. */
    setActive(globalIdx) {
      if (this.mode === "css-highlight") {
        if (!this._cssActiveHL) return;
        this._cssActiveHL.clear();
        for (const w of this.wordList) {
          if (w.idx === globalIdx && w.range) {
            this._cssActiveHL.add(w.range);
            return;
          }
        }
        return;
      }
      for (const w of this.wordList) {
        if (!w.el) continue;
        if (w.idx === globalIdx) w.el.classList.add("ra-word--active");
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
