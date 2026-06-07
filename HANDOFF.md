# Handoff — ReadAloud: PDF modes shipped, mobile (PWA) up next

**Date:** 2026-05-29
**Working directory:** `/Users/walid/claudesfolder/readaloud`
**Goal (immediate):** Decide on, and likely build, a mobile-friendly delivery for ReadAloud (hosted PWA + remote TTS server) so the user can read websites and PDFs aloud on their phone.

The desktop Chrome extension is feature-complete for the user's current asks. The live thread is about taking it to mobile.

---

## Current progress

### What just shipped (committed on `main`, no PR — this is local-only)
- `e5bf058` **PDF audio-only fallback** — selections with no DOM range (Chrome's built-in PDF viewer) now read aloud without highlighting, instead of erroring with "lost track of selection."
- `ab90c68` **PDF.js viewer with text layer** — `extension/pdfviewer/viewer.{html,js,css}` renders any PDF (by `?file=` URL) to canvas + a selectable pdf.js text layer. ReadAloud engine is included on the page, so select → read → **word highlighting** all work. Triggers: popup button "Open this PDF in ReadAloud" and a context-menu item on `.pdf` documents.
- `060ba12` Popup gives clearer guidance when `tab.url` is hidden (the file://-without-file-access case).
- `a08cedf` / `456439c` `userflow.md` updated (sub-agent): 1st commit captures the as-authored version, 2nd rewrites it to match the now-implemented feature set.
- Tests: 40/40 passing, including the new `tests/e2e/pdf_viewer.spec.ts` which renders `tests/e2e/fixture.pdf` (copy of `~/dreamplace2.pdf`) into the viewer via route-intercepted fetch, drives the real `chrome.tabs.sendMessage` trigger from the SW, and asserts the active-word highlight lands inside `.textLayer`.

### Mobile design conversation (open — no code written yet)
The user asked: "How do I get this on my phone? I can host the models on a remote server. I want to open a website or PDF and immediately read it."

Recommendation given (their response is what continues this handoff):
- **Hosted PWA reader** that reuses the existing vanilla-JS player/highlighter/audio_queue/PDF.js viewer modules and talks to a remote FastAPI/Kokoro server (HTTPS + token).
- **PDFs:** the existing PDF.js viewer already does what's needed; in a PWA it works on any phone.
- **Websites:** "reader view" only — fetch + Readability-style extraction server-side, render in the PWA, highlight there. Live in-page highlighting on arbitrary sites isn't possible from a PWA (only an extension can do that).
- **Glue:** register the PWA as a **Share Target** so "Share → ReadAloud" from any browser/app delivers the URL or PDF. Use the **MediaSession API** for lock-screen controls.
- **iPhone-only escape hatch** if live-website highlighting is mandatory: port the extension to a Safari Web Extension (Xcode app wrapper + Apple Developer account). Skipped for now per the cross-platform goal.

Awaiting answers from the user:
1. Primary phone target — iPhone, Android, or both?
2. Is "reader view" acceptable for websites, or do they require live-page highlighting (which forces the iOS-Safari-extension path)?
3. Where will the remote TTS server live (we need a hostname for HTTPS + a token scheme)?

---

## What worked
- **Vendoring pdf.js 4.10.38** (`pdf.min.mjs` + `pdf.worker.min.mjs`) from jsdelivr into `extension/vendor/pdfjs/`. Module worker loads fine from the extension page; **no `web_accessible_resources` entry needed** (the viewer is the extension's own page and loads its own resources).
- **Including ReadAloud content scripts as classic `<script>` tags in `viewer.html`** — the entire engine (with `chrome.runtime` available because it's an extension page) just works. `lamejs` is included directly here (~150KB) so Download works without lazy-injection (which is awkward from extension pages).
- `chrome.tabs.sendMessage` from the background service worker **does** reach extension pages loaded in tabs — proven by `pdf_viewer.spec.ts`. So the context-menu and popup triggers work in the viewer the same as on any web page.
- Test harness pattern: `page.route(PDF_FETCH_URL, fulfill with fs.readFileSync(fixture.pdf))` lets the viewer fetch a fake URL while the bytes come from disk — sidesteps file:// access requirements in CI.

## What didn't work / pitfalls to remember
- The SW **cannot see `tab.url`** for a tab whose URL is `chrome-extension://...` (host_permissions `<all_urls>` doesn't cover the extension scheme; we don't request the `tabs` permission). The test originally tried `tabs.query({})` and filtered by url — failed. Fix: query `{active: true, lastFocusedWindow: true}` and use `tab.id`. In the real flow, background gets `tab.id` from the context-menu event, so this is test-only.
- For `file://` PDFs, the popup `chrome.tabs.query` returns an empty `url` unless "Allow access to file URLs" is enabled at `chrome://extensions`. The popup now shows that exact guidance when `url` is empty. **Not covered by an automated test** — Playwright can't toggle that switch. Requires manual confirmation from the user.
- The viewer's sticky top toolbar can overlap the ReadAloud player when `player_location: "up"`. Cosmetic; left alone.
- pdf.js reconcile note: server tokenizes "2.0" as ["2", "0"] but the text-layer span is "2.0"; thanks to the earlier server-word-indexed reconcile (`c4b0dcd`), unmatched server words leave a gap instead of misaligning. Don't undo that fix when touching reconcile code.

## Repo state notes
- Not a git repo per the environment header, but `git log` works — there is a repo; the environment flag is wrong. Commits are local.
- Untracked dirs: `.claude/`, `tmp/` — user hasn't gitignored them yet; harmless.
- Python venv at `.venv/`; FastAPI server starts via `.venv/bin/python -m uvicorn server.app:app --host 127.0.0.1 --port 8788`.
- Playwright tests live in `tests/e2e/`, run with `npx playwright test` from that directory; `retries: 1` configured.

---

## Next steps (when the user replies)

1. **Read their answer** to the three open questions above.
2. **If they want the PWA** (most likely): use the brainstorming skill to lock the design, then writing-plans to create an implementation plan, then build. Suggested PWA structure:
   - `pwa/` directory (or new repo, ask). Static HTML + JS + manifest + service worker.
   - Reuse as-is: `extension/content/highlighter.js`, `audio_queue.js`, `mp3.js`, `player.js`; the SSE-consumer parts of `content.js` (refactor the chrome.runtime port path into a direct `fetch` against the remote SSE endpoint — the extension uses the SW proxy only to dodge Private Network Access, which doesn't apply on the public internet).
   - Reuse `extension/pdfviewer/*` essentially verbatim (rename, drop the `chrome.runtime.getURL` for the worker → use a relative URL).
   - New: a small **Readability-based extractor endpoint** on the server (`/extract?url=`) that returns clean article HTML for the PWA to render. Python: `readability-lxml` works fine.
   - New: `manifest.webmanifest` with `share_target` for URL + file PDF.
   - New: MediaSession metadata + handlers wired into the player.
   - **Remote server:** put the existing FastAPI behind HTTPS (Caddy or Cloudflare Tunnel are the lowest-friction; ask user's preference), add a bearer-token check on `/tts/stream` and `/extract`. The token is configured in the PWA's settings page (mirrors the extension's options page).
3. **If they want the iOS Safari extension instead:** that's a separate, bigger track — Xcode project scaffolding + content-script porting + App Store / TestFlight signing. Don't start without explicit confirmation since it requires their Apple Developer account.
4. **If they want both:** PWA first (cross-platform, fastest payoff), Safari extension second.

## Key files to re-read first
- `extension/manifest.json` — for the host_permissions / web_accessible_resources patterns to mirror.
- `extension/content/content.js` — the orchestrator. The SSE-consumption + reconcile + start/append logic is the most reusable part; understand the chrome.runtime port indirection before transplanting to a direct-fetch model.
- `extension/pdfviewer/viewer.js` — already 90% PWA-ready; mostly drop the `chrome.*` calls.
- `server/app.py` — endpoints that need TLS + auth before going public.
- `userflow.md` — current product behavior, useful as the spec backbone for the PWA.
