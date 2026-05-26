// Word-level DOM highlighter. Wraps each word in the captured Range in
// <span class="ra-word" data-w="N">. Exposes window.__ReadAloud.Highlighter.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.Highlighter) return;

  class Highlighter {
    constructor() {
      this.wrappers = [];  // span elements created, for cleanup
      this.wordList = [];  // [{el, idx, text}]
      this.fullHighlightStyle = null;
      this.wordHighlightStyle = null;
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

    /** Wrap each word inside `range` in <span class="ra-word">. Returns word count. */
    wrapRange(range) {
      const walker = document.createTreeWalker(
        range.commonAncestorContainer,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode: (n) =>
            range.intersectsNode(n)
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT,
        }
      );

      const textNodes = [];
      let node;
      while ((node = walker.nextNode())) textNodes.push(node);

      let globalIdx = 0;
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

    /** Highlight word at given global index. Pass -1 to clear. */
    setActive(globalIdx) {
      for (const w of this.wordList) {
        if (w.idx === globalIdx) w.el.classList.add("ra-word--active");
        else w.el.classList.remove("ra-word--active");
      }
    }

    cleanup() {
      for (const span of this.wrappers) {
        if (!span.parentNode) continue;
        const t = document.createTextNode(span.textContent || "");
        span.parentNode.replaceChild(t, span);
      }
      this.wrappers = [];
      this.wordList = [];
    }
  }

  function hexWithAlpha(hex, opacity) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${opacity})`;
  }

  NS.Highlighter = Highlighter;
})();
