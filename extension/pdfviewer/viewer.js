// ReadAloud PDF viewer. Renders the PDF named by ?file=<url> with pdf.js,
// producing a real, selectable text layer per page. The ReadAloud engine
// (included as classic scripts in viewer.html) then treats the text layer like
// any other page: select text → right-click → Read aloud → word highlighting.

import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
  "vendor/pdfjs/pdf.worker.min.mjs"
);

const statusEl = document.getElementById("ra-pdf-status");
const titleEl = document.getElementById("ra-pdf-title");
const pagesEl = document.getElementById("ra-pdf-pages");

const SCALE = 1.5;

function setStatus(s) { statusEl.textContent = s; }

async function loadPdfData(fileUrl) {
  // Extension page fetch. http(s) works via host_permissions; file:// works
  // only if the user enabled "Allow access to file URLs" for the extension.
  const resp = await fetch(fileUrl);
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  return await resp.arrayBuffer();
}

async function renderPage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  const viewport = page.getViewport({ scale: SCALE });

  const pageDiv = document.createElement("div");
  pageDiv.className = "ra-pdf-page";
  pageDiv.style.width = Math.floor(viewport.width) + "px";
  pageDiv.style.height = Math.floor(viewport.height) + "px";

  const canvas = document.createElement("canvas");
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.floor(viewport.width * ratio);
  canvas.height = Math.floor(viewport.height * ratio);
  canvas.style.width = Math.floor(viewport.width) + "px";
  canvas.style.height = Math.floor(viewport.height) + "px";
  pageDiv.appendChild(canvas);

  const textLayerDiv = document.createElement("div");
  textLayerDiv.className = "textLayer";
  textLayerDiv.style.setProperty("--scale-factor", String(SCALE));
  pageDiv.appendChild(textLayerDiv);

  pagesEl.appendChild(pageDiv);

  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  await page.render({ canvasContext: ctx, viewport }).promise;

  const textContent = await page.getTextContent();
  const textLayer = new pdfjsLib.TextLayer({
    textContentSource: textContent,
    container: textLayerDiv,
    viewport,
  });
  await textLayer.render();
}

async function main() {
  const params = new URLSearchParams(location.search);
  const fileUrl = params.get("file");
  if (!fileUrl) { setStatus("No PDF specified."); return; }

  titleEl.textContent = (() => {
    try { return decodeURIComponent(fileUrl.split("/").pop().split("?")[0]) || "PDF"; }
    catch { return "PDF"; }
  })();

  setStatus("Loading…");
  let data;
  try {
    data = await loadPdfData(fileUrl);
  } catch (e) {
    console.warn("[readaloud pdf] load failed", e);
    if (fileUrl.startsWith("file:")) {
      setStatus("Couldn't open this local PDF. Enable “Allow access to file URLs” for ReadAloud at chrome://extensions, then reopen.");
    } else {
      setStatus("Couldn't load the PDF (" + (e?.message || e) + ").");
    }
    return;
  }

  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ data }).promise;
  } catch (e) {
    setStatus("Not a valid PDF (" + (e?.message || e) + ").");
    return;
  }

  setStatus("Rendering " + pdf.numPages + " page" + (pdf.numPages === 1 ? "" : "s") + "…");
  for (let n = 1; n <= pdf.numPages; n++) {
    try {
      await renderPage(pdf, n);
    } catch (e) {
      console.warn("[readaloud pdf] page", n, "failed", e);
    }
    setStatus("Page " + n + " / " + pdf.numPages);
  }
  setStatus(pdf.numPages + " page" + (pdf.numPages === 1 ? "" : "s") + " — select text to read");
  // Expose readiness for tests.
  document.documentElement.setAttribute("data-ra-pdf-ready", "1");
}

main();
