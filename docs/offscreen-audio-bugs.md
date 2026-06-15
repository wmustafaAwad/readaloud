# Offscreen-audio migration — integration bugs found (manual testing)

Tracked during real-Chrome testing of the offscreen-audio change. The CSP fix
itself works (audio now plays on anthropic.com / media-src 'self' pages).

## Bug 1 — current-time overshoots; total never "completes" (clock relay dies)
**Symptom:** Reading a paragnaph, the elapsed time climbs PAST the total
(e.g. total 0:30 but elapsed keeps going 0:33, 0:40…), phase stays "playing"
and never reaches "playback done".
**Repro (deterministic):** `tests/e2e/repro_total.spec.ts` — the host clock
(`CLK`) messages stop arriving at ~t=28s; the content-side interpolator, frozen
on the last "playing" snapshot, extrapolates currentTime forever.
**Root cause:** MV3 service-worker eviction wipes the in-memory `_audioOwner`,
so the SW can no longer relay offscreen clock events to the owner tab. Clock
relay stops permanently.
**Fix (in progress):** persist `_audioOwner` in `chrome.storage.session` so it
survives SW restart; offscreen reconnects → relay resumes. (Interpolator snaps
back to truth on the next clock; phase reaches "playback_done".)
**Status:** fixing.

## Bug 2 — starting at 1.5× plays at 1×
**Symptom:** With playback speed set to 1.5× in settings, audio starts at 1×
even though the UI shows 1.5×.
**Root cause:** content.js calls `setSpeed`/`setVolume` BEFORE `start()`, so the
proxy sends `ra-audio:setSpeed/setVolume` before `ra-audio:reset`; the offscreen
has no queue yet and drops them. The queue is then created at the default 1×.
**Fix (in progress):** carry initial rate/volume IN the `reset` command so the
offscreen applies them atomically on queue creation (order-independent).
**Status:** fixing.

## Bug 3 — append generates audio but appended audio won't play
**Symptom:** "Append read aloud" streams + generates the new block's audio, but
the appended audio never plays.
**Investigation:** could NOT reproduce in isolation. `append_resume_e2e.spec.ts`
verifies the appended block actually plays in BOTH cases — appending after block
A finished (auto-resume path) and appending mid-play — and both pass
(currentTime advances past block A's total into block B).
**Conclusion:** almost certainly a downstream symptom of the SAME relay /
offscreen-doc-lifecycle failure as Bug 1: when block A runs long enough that the
SW is evicted (or, when muted, the offscreen doc is closed), block B's enqueue
lands in a stale/empty offscreen and never plays. The Bug 1 fixes (owner
persistence in storage.session + offscreen port reconnect + interpolator clamp)
should also resolve this. **Needs user re-test in real Chrome after reloading
the extension.**
**Status:** likely fixed via Bug 1; new regression test added; awaiting user
confirmation.

## Notes
- These are all consequences of splitting playback across the realm boundary
  (content ↔ SW ↔ offscreen), exactly the risk surface the pre-implementation
  review highlighted. Large ArrayBuffers over messaging were already fixed by
  switching the audio + MP3 payloads to base64 strings.
