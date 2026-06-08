// Reorders concurrently-streamed sentences back into COMMAND order.
//
// "Read aloud" is block 0; each "Append read aloud" is the next block. Every
// command opens its OWN SSE stream, and those streams generate CONCURRENTLY —
// so block 1's first sentence can arrive before block 0's last. Feeding the
// player + highlighter in network-arrival order splices block 1 into the middle
// of block 0 (and scrambles the word-highlight indices). This sequencer buffers
// out-of-order sentences and RELEASES them strictly in (blockIdx, withinIdx)
// order, so downstream only ever sees command order — while generation stays
// concurrent.
//
// Crucially, the single `release` callback performs BOTH the highlighter
// reconcile and the audio enqueue for one sentence. Because every sentence
// flows through this one cursor, the highlighter's word counter and the audio
// queue's word counter advance together and cannot desync.

(function () {
  const NS = (window.__ReadAloud ||= {});
  if (NS.StreamSequencer) return;

  class StreamSequencer {
    /**
     * @param {(payload:any)=>void} release  Invoked once per sentence, in
     *   command order. Must perform reconcile + enqueue together so the two
     *   word counters stay locked.
     */
    constructor(release) {
      this._release = release;
      this.reset();
    }

    reset() {
      this._pending = new Map(); // "block:within" -> payload
      this._ended = new Set();   // blockIdx whose stream has terminated
      this._block = 0;           // next block to release from
      this._within = 0;          // next within-block sentence index to release
    }

    /** A sentence arrived (possibly out of order across blocks). */
    addSentence(blockIdx, withinIdx, payload) {
      this._pending.set(blockIdx + ":" + withinIdx, payload);
      this._drain();
    }

    /** A block's stream terminated — for ANY reason: clean "done", server
     *  error, port disconnect, or ack-timeout. This is the gate signal: a block
     *  that ends abnormally (no clean "done", or zero sentences) must NOT pin
     *  every later block forever. */
    endBlock(blockIdx) {
      this._ended.add(blockIdx);
      this._drain();
    }

    /** True once every received sentence has been released. Used to gate global
     *  end-of-stream so the player doesn't report "done" while buffered
     *  sentences are still waiting to be enqueued. */
    get drained() {
      return this._pending.size === 0;
    }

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
