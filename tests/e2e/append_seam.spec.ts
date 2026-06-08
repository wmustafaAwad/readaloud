// Seam test: the highlighter's word indices must stay LOCKED to the audio
// queue's word indices, even when append blocks arrive out of order. This is
// the invariant the reorder fix must protect — both subsystems advance their
// word counter from the sequencer's single release callback, so for every
// global index i, the word the audio plays (queue.alignment[i].text) must be
// the word the highlighter lights (setActive(i)).
//
// We wire StreamSequencer + Highlighter + AudioQueue together exactly as
// content.js does (release = reconcile THEN enqueue), feed two blocks of
// sentences in a deliberately interleaved order, and check the two index spaces
// agree. No queue.start() → no real <audio>/RAF, so it's fully deterministic.

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const HIGHLIGHTER_JS = path.join(REPO, "extension/content/highlighter.js");
const AUDIO_QUEUE_JS = path.join(REPO, "extension/content/audio_queue.js");
const SEQ_JS = path.join(REPO, "extension/content/stream_sequencer.js");

test("seam: highlight index stays locked to audio index across an out-of-order append", async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  // Block A is one paragraph, block B another — wrapped in command order.
  await page.setContent(`
<html><body>
  <p id="a">alpha beta</p>
  <p id="b">gamma delta</p>
</body></html>`);
  await page.addScriptTag({ path: HIGHLIGHTER_JS });
  await page.addScriptTag({ path: AUDIO_QUEUE_JS });
  await page.addScriptTag({ path: SEQ_JS });

  const r = await page.evaluate(() => {
    const NS = (window as any).__ReadAloud;
    const h = new NS.Highlighter();
    h.setStyles({ enabled: false }, { enabled: true, color: "#fff176", opacity: 0.8 });
    const q = new NS.AudioQueue();

    // Wrap block A, then append-wrap block B (command order in the DOM).
    const ra = document.createRange();
    ra.selectNodeContents(document.getElementById("a")!);
    h.wrapRange(ra);
    const rb = document.createRange();
    rb.selectNodeContents(document.getElementById("b")!);
    h.appendRange(rb);

    // Exactly the content.js release callback: reconcile then enqueue, together.
    const seq = new NS.StreamSequencer((p: any) => {
      h.reconcileWithServerWords(p.words);
      q.enqueueSentence(p.audio, p.sampleRate, p.words, p.idx);
    });

    const pcm = () => new Float32Array(2400); // 0.1s @ 24k — never played
    const sent = (words: string[]) => ({
      audio: pcm(),
      sampleRate: 24000,
      idx: 0,
      words: words.map((t, i) => ({ text: t, start: i * 0.1, end: (i + 1) * 0.1 })),
    });

    // Interleaved: block B (block 1) arrives BEFORE block A (block 0) finishes.
    seq.addSentence(1, 0, sent(["gamma", "delta"])); // B first on the wire…
    seq.addSentence(0, 0, sent(["alpha", "beta"]));  // …A second
    seq.endBlock(0);
    seq.endBlock(1);

    // queue.alignment is in media (playback) order. For each global index,
    // light it in the highlighter and compare the lit DOM text to the audio's.
    const norm = (s: string) => (s || "").toLowerCase().replace(/[^a-z0-9']/g, "");
    const rows = q.alignment.map((al: any) => {
      h.setActive(al.globalIdx);
      const hl = (window as any).CSS.highlights.get("ra-active-word");
      const ranges = Array.from(hl || []) as Range[];
      return {
        idx: al.globalIdx,
        audio: norm(al.text),
        lit: ranges.length === 1 ? norm(ranges[0].toString()) : "(none)",
      };
    });
    return { rows, alignText: q.alignment.map((a: any) => a.text) };
  });
  await browser.close();

  // Audio plays in command order despite B arriving first on the wire.
  expect(r.alignText).toEqual(["alpha", "beta", "gamma", "delta"]);
  // And every index lights the SAME word the audio speaks — no desync.
  for (const row of r.rows) {
    expect(row.lit, `index ${row.idx}: audio="${row.audio}" lit="${row.lit}"`).toBe(row.audio);
  }
});
