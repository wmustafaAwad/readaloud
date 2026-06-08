// StreamSequencer: reorders concurrently-streamed append blocks back into
// COMMAND order. These are deterministic unit tests — they drive the sequencer
// synchronously with a recording sink (no audio, no RAF, no real server), so
// the exact interleavings that cause the rare production race are reproduced
// on demand.
//
// Background: "Read aloud" is block 0; each "Append read aloud" opens its own
// SSE stream (block 1, 2, …) that generates CONCURRENTLY. Sentences therefore
// arrive interleaved; without reordering, an appended block's sentence splices
// into the middle of the previous block's audio and scrambles the word indices.

import { test, expect, chromium } from "@playwright/test";
import { launchBrowser, launchExtensionContext } from "./launch";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO = path.resolve(__dirname, "../..");
const SEQ_JS = path.join(REPO, "extension/content/stream_sequencer.js");

async function withSequencer() {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  await page.setContent("<html><body></body></html>");
  await page.addScriptTag({ path: SEQ_JS });
  return { browser, page };
}

test("Test 1: out-of-order arrival is released in command order; later blocks buffer (not released early)", async () => {
  const { browser, page } = await withSequencer();
  const r = await page.evaluate(() => {
    const released: string[] = [];
    const seq = new (window as any).__ReadAloud.StreamSequencer((p: any) => released.push(p.tag));

    // Block 0 (A) = 3 sentences, block 1 (B) = 2. Deliver out of order: B0 and
    // B1 race ahead of A's last sentence (A2 arrives late).
    seq.addSentence(0, 0, { tag: "A0" });
    seq.addSentence(0, 1, { tag: "A1" });
    seq.addSentence(1, 0, { tag: "B0" }); // B0 arrives before A2 — must buffer
    const afterB0 = [...released];
    seq.addSentence(1, 1, { tag: "B1" }); // B1 too — must buffer
    const afterB1 = [...released];
    seq.addSentence(0, 2, { tag: "A2" }); // A's last finally arrives
    const afterA2 = [...released];
    seq.endBlock(0);
    seq.endBlock(1);
    return { afterB0, afterB1, afterA2, final: released, drained: seq.drained };
  });
  await browser.close();

  // Interim: while A is incomplete, B's sentences are HELD, not released —
  // this kills a "buffer everything then sort at the end" false-pass too,
  // because A0/A1 must already be out while B0/B1 are still withheld.
  expect(r.afterB0).toEqual(["A0", "A1"]);
  expect(r.afterB1).toEqual(["A0", "A1"]);
  // As soon as A2 arrives, the current block flushes it immediately (low latency).
  expect(r.afterA2).toEqual(["A0", "A1", "A2"]);
  // Final release order is strict command order, regardless of arrival order.
  expect(r.final).toEqual(["A0", "A1", "A2", "B0", "B1"]);
  expect(r.drained).toBe(true);
});

test("Test 2: three blocks, interleaved arrivals AND interleaved 'done' (B done before A)", async () => {
  const { browser, page } = await withSequencer();
  const r = await page.evaluate(() => {
    const released: string[] = [];
    const seq = new (window as any).__ReadAloud.StreamSequencer((p: any) => released.push(p.tag));

    seq.addSentence(0, 0, { tag: "A0" }); // releases immediately (current block)
    seq.addSentence(2, 0, { tag: "C0" }); // far-future block — buffer
    seq.addSentence(1, 0, { tag: "B0" }); // future block — buffer
    const afterFutures = [...released]; // expect only ["A0"]

    seq.addSentence(0, 1, { tag: "A1" }); // current block flushes
    seq.endBlock(1); // B's stream finishes BEFORE A's (interleaved done)
    const afterBDone = [...released]; // B must NOT be promoted while A is current
    seq.endBlock(0); // A done → cascade: flush B0, then C0
    const afterADone = [...released];
    seq.addSentence(2, 1, { tag: "C1" }); // C's tail
    seq.endBlock(2);
    return { afterFutures, afterBDone, afterADone, final: released, drained: seq.drained };
  });
  await browser.close();

  expect(r.afterFutures).toEqual(["A0"]); // C0/B0 buffered, not released
  expect(r.afterBDone).toEqual(["A0", "A1"]); // B's early "done" did not jump the queue
  expect(r.afterADone).toEqual(["A0", "A1", "B0", "C0"]); // A done cascades B then C
  expect(r.final).toEqual(["A0", "A1", "B0", "C0", "C1"]); // strict command order
  expect(r.drained).toBe(true);
});

test("Test 3: abnormal termination and empty blocks never deadlock the gate", async () => {
  const { browser, page } = await withSequencer();
  const r = await page.evaluate(() => {
    const SS = (window as any).__ReadAloud.StreamSequencer;

    // (a) Block 0's stream ERRORS after one sentence (no clean 'done', no A1).
    // endBlock is the only terminal signal — block 1 must still flush.
    const relA: string[] = [];
    const a = new SS((p: any) => relA.push(p.tag));
    a.addSentence(0, 0, { tag: "A0" });
    a.addSentence(1, 0, { tag: "B0" }); // buffered behind block 0
    const aBeforeEnd = [...relA];
    a.endBlock(0); // block 0 terminated abnormally (A1 never came)
    a.endBlock(1);
    const aFinal = [...relA];

    // (b) Block 0 produces ZERO sentences then ends. Block 1 must not be pinned.
    const relB: string[] = [];
    const b = new SS((p: any) => relB.push(p.tag));
    b.endBlock(0); // empty block
    b.addSentence(1, 0, { tag: "B0" });
    b.endBlock(1);
    const bFinal = [...relB];

    // (c) drained reflects buffered state (used to gate global end-of-stream).
    const c = new SS((_p: any) => {});
    c.addSentence(0, 0, { tag: "A0" }); // released → empty
    const drainedAfterA0 = c.drained;
    c.addSentence(1, 0, { tag: "B0" }); // buffered (block 0 not ended) → not drained
    const drainedWhileBuffered = c.drained;
    c.endBlock(0); // flush B0 → empty again
    const drainedAfterEnd = c.drained;

    return { aBeforeEnd, aFinal, bFinal, drainedAfterA0, drainedWhileBuffered, drainedAfterEnd };
  });
  await browser.close();

  // (a) B0 was withheld until block 0 ended, then flushed despite the error.
  expect(r.aBeforeEnd).toEqual(["A0"]);
  expect(r.aFinal).toEqual(["A0", "B0"]);
  // (b) empty block 0 did not deadlock block 1.
  expect(r.bFinal).toEqual(["B0"]);
  // (c) drained tracks the pending buffer.
  expect(r.drainedAfterA0).toBe(true);
  expect(r.drainedWhileBuffered).toBe(false);
  expect(r.drainedAfterEnd).toBe(true);
});
