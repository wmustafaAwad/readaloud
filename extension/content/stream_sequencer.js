/**
 * StreamSequencer: puts concurrently streamed sentences back into command
 * order. Registers `window.__ReadAloud.StreamSequencer` (skipped if present).
 * It is used by the content script: addSentence / endBlock are called as SSE
 * events arrive, and the `release` callback passed to the constructor receives
 * each payload in order.
 *
 *
 * "Read aloud" is block 0; each "Append read aloud" is the next block. Every
 * command opens its OWN SSE stream, and those streams generate CONCURRENTLY —
 * so block 1's first sentence can arrive before block 0's last. Feeding the
 * player + highlighter in network-arrival order splices block 1 into the middle
 * of block 0 (and scrambles the word-highlight indices). This sequencer buffers
 * out-of-order sentences and RELEASES them strictly in (blockIdx, withinIdx)
 * order, so downstream only ever sees command order — while generation stays
 * concurrent.
 *
 * Crucially, the single `release` callback performs BOTH the highlighter
 * reconcile and the audio enqueue for one sentence. Because every sentence
 * flows through this one cursor, the highlighter's word counter and the audio
 * queue's word counter advance together and cannot desync.
 */

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.StreamSequencer) return;

  /**
   * Buffers sentences keyed by (block index, sentence index within block) and
   * releases them in ascending order.
   * State: _release (callback), _pending (Map "block:within" -> payload),
   * _ended (Set of block indexes whose stream has ended), _block (block
   * currently being released, starts 0), _within (next sentence index in that
   * block, starts 0).
   */
  class StreamSequencer {
    /**
     * Create a sequencer in the reset state.
     * @param {(payload:any)=>void} release  Invoked once per sentence, in
     *   command order. Must perform reconcile + enqueue together so the two
     *   word counters stay locked.
     */
    constructor(release) {
      this._release = release;
      this.reset();
    }

    /** Discard all buffered sentences and ended-block marks and go back to
     *  block 0, sentence 0 (the release callback is kept). @returns {void} */
    reset() {
      this._pending = new Map(); // "block:within" -> payload
      this._ended = new Set();   // blockIdx whose stream has terminated
      this._block = 0;           // next block to release from
      this._within = 0;          // next within-block sentence index to release
    }

    /**
     * A sentence arrived (possibly out of order across blocks).
     * Stores it and releases everything that is now releasable. A repeated
     * (blockIdx, withinIdx) replaces the buffered payload if it has not been
     * released yet. A sentence for a position already passed is stored but
     * never released (and keeps `drained` false).
     * @param {number} blockIdx Block index, 0-based integer (0 = first "Read aloud").
     * @param {number} withinIdx Sentence index inside the block, 0-based integer.
     * @param {any} payload Opaque value handed to the release callback.
     * @returns {void}
     */
    addSentence(blockIdx, withinIdx, payload) {
      this._pending.set(blockIdx + ":" + withinIdx, payload);
      this._drain();
    }

    /**
     * A block's stream terminated, for any reason (clean "done", server error,
     * port disconnect, ack timeout). Marks the block ended and releases
     * whatever is now releasable: once the current block is ended and its next
     * expected sentence is missing, the cursor moves to the following block,
     * and keeps moving over consecutive ended blocks.
     * @param {number} blockIdx Block index, 0-based integer.
     * @returns {void}
     */
    endBlock(blockIdx) {
      this._ended.add(blockIdx);
      this._drain();
    }

    /**
     * Whether no sentence is still buffered.
     * @returns {boolean} true when the buffer is empty (also true before any
     *   sentence arrives), false while any received sentence is unreleased.
     */
    get drained() {
      return this._pending.size === 0;
    }

    /**
     * Release every sentence that can be released, in order. At the cursor
     * (_block, _within): a buffered sentence is removed, the cursor moves to
     * the next sentence, and `release(payload)` is called; otherwise, if the
     * current block has ended, the cursor moves to sentence 0 of the next
     * block; otherwise stop. Exceptions thrown by the release callback
     * propagate to the caller of addSentence / endBlock.
     * @returns {void}
     */
    _drain() {
      // Release contiguously from the cursor. Within the current block, flush
      // sentences as soon as they're present (low latency for the block being
      // listened to). When the expected sentence is absent: if the current
      // block has ended, no more of its sentences will ever come, so advance to
      // the next block; otherwise wait for the network.
      //
      // Termination: every iteration either releases a pending sentence (the
      // map shrinks) or advances the block index. The block index only keeps
      // advancing while successive blocks are already ended; reaching a block
      // that is neither ended nor has a sentence at the cursor breaks the loop.
      for (;;) {
        const key = this._block + ":" + this._within;
        if (this._pending.has(key)) {
          const payload = this._pending.get(key);
          this._pending.delete(key);
          this._within += 1;
          this._release(payload);
          continue;
        }
        if (this._ended.has(this._block)) {
          this._block += 1;
          this._within = 0;
          continue;
        }
        break;
      }
    }
  }

  NS.StreamSequencer = StreamSequencer;
})();
