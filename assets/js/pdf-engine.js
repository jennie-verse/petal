// PDF reading. PdfReaderAdapter exposes the same methods and events as the EPUB
// ReaderEngineAdapter, so the app treats both kinds of book the same way. Pages
// are drawn exactly as printed (canvas) with PDF.js's transparent text layer on
// top for selection, search, highlights and the dictionary.

import { COLOR_MAP } from "./reader-colors.js";
import {
  PDF_ZOOM_MAX, PDF_ZOOM_MIN, buildRows, buildTextIndex, chapterForPage, clamp, columnsFor,
  findInIndex, normalizePdfView, parseLocator, pickPdfTitle, positionForFraction, positionLocator,
  progressionFor, quoteForRange, rangeLocator, resolvePageInput, segmentsForRange
} from "./pdf-core.js";

const VENDOR = new URL("../../vendor/pdfjs/", import.meta.url).href;
// Without cmaps a CJK PDF renders as boxes, without standard_fonts non-embedded
// fonts shift the page, without wasm scanned (JBIG2/JPEG2000) images do not
// decode. PDF.js requires the trailing slash on each.
const ASSET_OPTIONS = {
  cMapUrl: `${VENDOR}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${VENDOR}standard_fonts/`,
  wasmUrl: `${VENDOR}wasm/`,
  iccUrl: `${VENDOR}iccs/`,
  enableXfa: false
};
export const MAX_PDF_BYTES = 300 * 1024 * 1024;
// iOS Safari refuses canvases much beyond this many pixels.
const MAX_CANVAS_PIXELS = 9_000_000;
const PAGE_GAP = 8;
const EDGE_PADDING = 4;
const SEARCH_LIMIT = 400;
const THEMES = {
  paper: "#fffcf7", rose: "#fff0f4", mint: "#eef8f3",
  sky: "#f0f7fb", lavender: "#f7f2fb", beige: "#f4eadc"
};

let libraryPromise = null;
function loadPdfjs() {
  libraryPromise ||= import(`${VENDOR}pdf.min.mjs`).then(library => {
    library.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.min.mjs`;
    return library;
  }).catch(error => {
    libraryPromise = null;
    throw error;
  });
  return libraryPromise;
}

async function openDocument(blob) {
  const library = await loadPdfjs();
  const data = new Uint8Array(await blob.arrayBuffer());
  // The loading task, not the document, owns teardown.
  const task = library.getDocument({ data, ...ASSET_OPTIONS });
  try {
    return { library, task, pdf: await task.promise };
  } catch (error) {
    task.destroy().catch(() => {});
    if (error?.name === "PasswordException") {
      throw new Error("This PDF is password-protected. Petal Reader cannot open encrypted files.");
    }
    throw new Error("This PDF could not be read. It may be damaged or incomplete.");
  }
}

async function renderCover(pdf) {
  try {
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 360 / base.width });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(Math.min(viewport.height, 720));
    await page.render({ canvas, viewport }).promise;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", .85));
    canvas.width = canvas.height = 0;
    return blob;
  } catch (error) {
    console.warn("PDF cover could not be drawn.", error);
    return null;
  }
}

export async function inspectPdf(file) {
  if (file.size > MAX_PDF_BYTES) throw new Error("This PDF is larger than the 300 MB safety limit.");
  const head = new TextDecoder("latin1").decode(await file.slice(0, 1024).arrayBuffer());
  if (!head.includes("%PDF-")) throw new Error("This file is not a valid PDF.");
  const { task, pdf } = await openDocument(file);
  try {
    const info = (await pdf.getMetadata().catch(() => null))?.info || {};
    // A scanned book often has a text-free cover, so sample pages across the file.
    let hasTextLayer = false;
    const samples = new Set();
    for (let i = 0; i < 12; i++) samples.add(1 + Math.floor((i * (pdf.numPages - 1)) / 11));
    for (const number of samples) {
      const content = await (await pdf.getPage(number)).getTextContent();
      if (content.items.some(item => item.str?.trim())) {
        hasTextLayer = true;
        break;
      }
    }
    return {
      metadata: {
        title: pickPdfTitle(info.Title, file.name),
        // Backups reject book metadata over 1,000 characters.
        author: String(info.Author || "").replace(/\s+/g, " ").trim().slice(0, 300),
        language: String(info.Language || ""),
        identifier: null,
        format: "pdf",
        pageCount: pdf.numPages,
        hasTextLayer
      },
      coverBlob: await renderCover(pdf)
    };
  } finally {
    await task.destroy().catch(() => {});
  }
}

const element = (tag, className) => Object.assign(document.createElement(tag), { className });

export class PdfReaderAdapter extends EventTarget {
  constructor(host, viewSettings) {
    super();
    this.kind = "pdf";
    this.host = host;
    this.settings = normalizePdfView(viewSettings);
    this.pdf = null;
    this.task = null;
    this.library = null;
    this.pageCount = 0;
    this.sizes = [];
    this.labels = null;
    this.toc = [];
    this.flatOutline = [];
    this.annotations = new Map();
    this.textCache = new Map();
    this.slots = new Map();
    this.rows = [];
    this.rowIndex = 0;
    this.columns = 1;
    this.anchor = { page: 1, fraction: 0 };
    this.cleanups = [];
    this.closed = false;
    this.ready = false;
    this.generation = 0;
    this.currentSelection = null;
    this.hasText = true;
    this.flashRange = null;
    this.pointers = new Set();
    this.previousRange = null;
    this.restored = null;
    this.lastScrollAt = -1000;
    this.laidOut = { width: 0, height: 0 };
  }

  // -------------------------------------------------------------------- open

  async open(fileRecord, initialLocator, preferences, annotations = []) {
    const loading = element("div", "pdf-loading");
    loading.setAttribute("role", "status");
    loading.textContent = "Opening PDF…";
    this.host.replaceChildren(loading);
    const opened = await openDocument(fileRecord.epubBlob);
    if (this.closed) {
      opened.task.destroy().catch(() => {});
      return;
    }
    Object.assign(this, { library: opened.library, task: opened.task, pdf: opened.pdf, pageCount: opened.pdf.numPages });
    for (const annotation of annotations) {
      if (!annotation.deletedAt) this.annotations.set(annotation.id, annotation);
    }

    let start = parseLocator(initialLocator?.cfi);
    if (!start || start.page > this.pageCount) {
      start = Number.isFinite(initialLocator?.progression)
        ? positionForFraction(initialLocator.progression, this.pageCount)
        : { page: 1, fraction: 0 };
      if (initialLocator?.cfi) {
        this.dispatchEvent(new CustomEvent("location-warning", {
          detail: new Error("The saved reading position could not be restored exactly.")
        }));
      }
    }
    this.anchor = { page: start.page, fraction: start.fraction || 0 };

    const first = await this.pdf.getPage(this.anchor.page);
    const base = first.getViewport({ scale: 1 });
    this.sizes = Array.from({ length: this.pageCount }, () => ({ width: base.width, height: base.height }));
    this.labels = await this.pdf.getPageLabels().catch(() => null);
    await this.#loadOutline();
    if (this.closed) return;

    this.#buildDom();
    this.#applyTheme();
    this.#bindEvents();
    this.ready = true;
    this.#layout();
    // Both run in the background; neither may delay the first page.
    this.#loadPageSizes().catch(error => console.warn("PDF page sizes", error));
    this.#checkAnnotations().catch(error => console.warn("PDF annotation check", error));
  }

  async #loadOutline() {
    const flat = [];
    const resolvePage = async dest => {
      try {
        const target = typeof dest === "string" ? await this.pdf.getDestination(dest) : dest;
        if (!Array.isArray(target)) return null;
        const reference = target[0];
        const index = typeof reference === "number" ? reference : await this.pdf.getPageIndex(reference);
        return index >= 0 && index < this.pageCount ? index + 1 : null;
      } catch {
        return null;
      }
    };
    let count = 0;
    const walk = async (items, depth) => {
      const result = [];
      for (const item of items || []) {
        if (++count > 1500) break;
        const page = await resolvePage(item.dest);
        const subitems = depth < 5 ? await walk(item.items, depth + 1) : [];
        const label = String(item.title || "").replace(/\s+/g, " ").trim() || "Untitled section";
        if (page) flat.push({ label, page });
        if (page || subitems.length) {
          result.push({ label, href: positionLocator(page || 1), subitems });
        }
      }
      return result;
    };
    this.toc = await walk(await this.pdf.getOutline().catch(() => null), 0);
    this.flatOutline = flat;
  }

  async #loadPageSizes() {
    let changed = false;
    for (let number = 1; number <= this.pageCount; number++) {
      if (this.closed) return;
      const page = await this.pdf.getPage(number);
      const viewport = page.getViewport({ scale: 1 });
      const size = this.sizes[number - 1];
      if (Math.abs(size.width - viewport.width) > .5 || Math.abs(size.height - viewport.height) > .5) {
        this.sizes[number - 1] = { width: viewport.width, height: viewport.height };
        changed = true;
      }
      // Yield so a very long book does not stall scrolling.
      if (number % 40 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (changed && !this.closed) this.#layout();
  }

  #buildDom() {
    this.scroller = element("div", "pdf-scroller");
    this.scroller.tabIndex = -1;
    this.pagesEl = element("div", "pdf-pages");
    this.scroller.append(this.pagesEl);
    this.host.replaceChildren(this.scroller);
  }

  // ------------------------------------------------------------------ layout

  #viewportSize() {
    const style = getComputedStyle(this.pagesEl);
    const horizontal = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    return {
      width: Math.max(120, this.scroller.clientWidth - (horizontal || EDGE_PADDING * 2)),
      height: Math.max(120, this.scroller.clientHeight - EDGE_PADDING * 2)
    };
  }

  // The outer box: unlike clientWidth it does not change when a scrollbar comes
  // and goes, so it cannot start a relayout loop.
  #boxSize() {
    return { width: this.scroller.offsetWidth, height: this.scroller.offsetHeight };
  }

  #sizeChanged() {
    const box = this.#boxSize();
    return box.width !== this.laidOut.width || box.height !== this.laidOut.height;
  }

  #rowScale(row, available) {
    const width = row.reduce((total, page) => total + this.sizes[page - 1].width, 0);
    const height = Math.max(...row.map(page => this.sizes[page - 1].height));
    // The lone cover of a two-column spread stays one column wide.
    const columnWidth = this.columns === 2 && row.length === 1 ? width * 2 : width;
    const gaps = PAGE_GAP * (this.columns - 1);
    let scale = (available.width - gaps) / columnWidth;
    if (this.settings.fit === "page") scale = Math.min(scale, available.height / height);
    return Math.max(.05, scale * this.settings.zoom);
  }

  #layout() {
    if (!this.ready || this.closed) return;
    // A hidden or collapsed host has no size to lay out against.
    if (!this.scroller.clientWidth || !this.scroller.clientHeight) return;
    const anchor = { ...this.anchor };
    const horizontal = this.#horizontalCentre();
    this.columns = columnsFor(this.settings.spread, this.scroller.clientWidth, this.scroller.clientHeight);
    this.rows = buildRows(this.pageCount, this.columns);
    this.rowIndex = this.#rowOfPage(anchor.page);
    this.scroller.classList.toggle("paged", this.settings.flow === "paged");
    const available = this.#viewportSize();
    this.laidOut = this.#boxSize();

    const visibleRows = this.settings.flow === "paged" ? [this.rows[this.rowIndex]] : this.rows;
    const wanted = new Set(visibleRows.flat());
    for (const [page, slot] of this.slots) {
      if (!wanted.has(page)) {
        this.#release(slot);
        this.slots.delete(page);
      }
    }
    const fragment = document.createDocumentFragment();
    for (const row of visibleRows) {
      const scale = this.#rowScale(row, available);
      const rowEl = element("div", "pdf-row");
      for (const page of row) {
        let slot = this.slots.get(page);
        if (!slot) {
          const node = element("div", "pdf-page");
          node.dataset.page = String(page);
          node.setAttribute("aria-label", `Page ${this.pageLabel(page)}`);
          node.setAttribute("role", "group");
          slot = { page, node, scale: 0, renderedScale: 0, task: null, textLayer: null, version: 0 };
          this.slots.set(page, slot);
        }
        const rescaled = slot.scale && Math.abs(slot.scale - scale) > .0001;
        slot.scale = scale;
        // The old text layer and marks belong to the old scale. The old bitmap
        // stays, stretched, until the sharp one is ready.
        if (rescaled) this.#invalidate(slot);
        const size = this.sizes[page - 1];
        slot.node.style.width = `${Math.floor(size.width * scale)}px`;
        slot.node.style.height = `${Math.floor(size.height * scale)}px`;
        slot.node.style.setProperty("--total-scale-factor", String(scale));
        rowEl.append(slot.node);
      }
      fragment.append(rowEl);
    }
    this.pagesEl.replaceChildren(fragment);
    // With nothing to pan sideways, leave horizontal drags to the page turn.
    this.scroller.classList.toggle("swipe",
      this.settings.flow === "paged" && this.scroller.scrollWidth <= this.scroller.clientWidth + 2);
    this.#restore(anchor, horizontal);
    this.#update();
  }

  #rowOfPage(page) {
    if (this.columns < 2) return page - 1;
    return page <= 1 ? 0 : Math.floor((page - 2) / 2) + 1;
  }

  #horizontalCentre() {
    const range = this.scroller ? this.scroller.scrollWidth - this.scroller.clientWidth : 0;
    return range > 1 ? this.scroller.scrollLeft / range : .5;
  }

  // Offsets relative to the scrolled content, independent of the current scroll.
  #offsetOf(node) {
    const outer = this.scroller.getBoundingClientRect();
    const inner = node.getBoundingClientRect();
    return {
      top: inner.top - outer.top + this.scroller.scrollTop,
      left: inner.left - outer.left + this.scroller.scrollLeft,
      height: inner.height,
      width: inner.width
    };
  }

  #restore(anchor, horizontal = .5) {
    const slot = this.slots.get(anchor.page);
    if (!slot) return;
    const box = this.#offsetOf(slot.node);
    this.scroller.scrollTop = anchor.fraction > 0 ? box.top + anchor.fraction * box.height : box.top - EDGE_PADDING;
    const range = this.scroller.scrollWidth - this.scroller.clientWidth;
    if (range > 1) this.scroller.scrollLeft = range * horizontal;
    this.anchor = { ...anchor };
    // The scroll event this causes must not re-read (and so move) the position:
    // in a spread, or near the end, the screen cannot show it at the very top.
    this.restored = { top: this.scroller.scrollTop, left: this.scroller.scrollLeft };
  }

  #readAnchor() {
    const top = this.scroller.scrollTop;
    const candidates = this.settings.flow === "paged" ? this.rows[this.rowIndex] : null;
    let page = candidates?.[0];
    if (!page) {
      // First row whose bottom edge is below the top of the viewport.
      let low = 0;
      let high = this.rows.length - 1;
      while (low < high) {
        const middle = (low + high) >> 1;
        const node = this.slots.get(this.rows[middle][0])?.node;
        const box = this.#offsetOf(node);
        if (box.top + box.height <= top + 1) low = middle + 1;
        else high = middle;
      }
      page = this.rows[low][0];
    }
    const box = this.#offsetOf(this.slots.get(page).node);
    return { page, fraction: clamp((top - box.top) / Math.max(1, box.height), 0, 1) };
  }

  // The page the reader would call "the current one": the one filling the most of
  // the screen, which is not necessarily the one touching the top edge.
  #dominantPage() {
    if (this.settings.flow === "paged") return this.rows[this.rowIndex][0];
    const view = this.scroller.getBoundingClientRect();
    let best = this.anchor.page;
    let bestVisible = 0;
    for (let row = this.#rowOfPage(this.anchor.page); row < this.rows.length; row++) {
      const rect = this.slots.get(this.rows[row][0]).node.getBoundingClientRect();
      if (rect.top >= view.bottom) break;
      const visible = Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top);
      if (visible > bestVisible + 1) {
        best = this.rows[row][0];
        bestVisible = visible;
      }
    }
    return best;
  }

  #atEnd() {
    const lastRow = this.settings.flow !== "paged" || this.rowIndex === this.rows.length - 1;
    return lastRow && this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - 2;
  }

  #update() {
    if (!this.ready || this.closed) return;
    this.#renderVisible();
    this.#emitLocation();
  }

  #emitLocation() {
    // Opening a very short document that fits on screen is not "finished".
    const atEnd = this.#atEnd()
      && (this.pageCount === 1 || this.anchor.page > 1 || this.settings.flow === "paged");
    // At the very end the last page may be too short to "fill" the screen.
    const page = atEnd ? this.rows[this.rows.length - 1][0] : this.#dominantPage();
    const row = this.rows[this.#rowOfPage(page)];
    const progression = progressionFor(this.anchor.page, this.anchor.fraction, this.pageCount, atEnd);
    const label = this.pageLabel(page);
    const position = this.columns === 2 && row.length === 2 ? `${row[0]}–${row[1]}` : String(page);
    const locationLabel = label === String(page)
      ? `${position} / ${this.pageCount}`
      : `p. ${label} · ${position} / ${this.pageCount}`;
    this.currentPage = page;
    this.dispatchEvent(new CustomEvent("relocate", {
      detail: {
        cfi: positionLocator(this.anchor.page, this.anchor.fraction),
        spineIndex: this.anchor.page - 1,
        spineHref: "",
        chapterLabel: chapterForPage(this.flatOutline, page) || `Page ${label}`,
        progression,
        pageLabel: label,
        locationLabel,
        locationCurrent: page - 1,
        locationTotal: this.pageCount
      }
    }));
  }

  pageLabel(page) {
    return String(this.labels?.[page - 1] || page);
  }

  // --------------------------------------------------------------- rendering

  #renderVisible() {
    const view = this.scroller.getBoundingClientRect();
    const margin = view.height;
    const near = [];
    for (const slot of this.slots.values()) {
      const rect = slot.node.getBoundingClientRect();
      const distance = rect.bottom < view.top ? view.top - rect.bottom
        : rect.top > view.bottom ? rect.top - view.bottom : 0;
      if (distance <= margin) near.push({ slot, distance });
      else if (distance > margin * 1.5) this.#release(slot);
    }
    near.sort((a, b) => a.distance - b.distance || a.slot.page - b.slot.page);
    for (const { slot } of near) this.#render(slot);
  }

  #invalidate(slot) {
    slot.version++;
    slot.task?.cancel();
    slot.task = null;
    slot.textLayer?.cancel();
    slot.textLayer = null;
    slot.renderedScale = 0;
    slot.pendingScale = 0;
    slot.text = null;
    slot.hits = [];
    slot.node.querySelector(".textLayer")?.remove();
    slot.node.querySelector(".pdf-marks")?.replaceChildren();
  }

  #release(slot) {
    const { proxy, drawing } = slot;
    slot.proxy = null;
    slot.drawing = null;
    this.#invalidate(slot);
    // Shrinking the canvas returns its memory at once; iOS is strict about this.
    for (const canvas of slot.node.querySelectorAll("canvas")) canvas.width = canvas.height = 0;
    slot.node.replaceChildren();
    if (!proxy) return;
    // PDF.js keeps a page's decoded images until cleanup(); a scanned book would
    // otherwise grow by many megabytes per page read.
    Promise.resolve(drawing).catch(() => {}).then(() => {
      if (!this.closed && !this.slots.get(slot.page)?.proxy) proxy.cleanup();
    });
  }

  async #render(slot) {
    const scale = slot.scale;
    if (slot.renderedScale === scale || slot.pendingScale === scale) return;
    slot.pendingScale = scale;
    const version = ++slot.version;
    slot.task?.cancel();
    slot.textLayer?.cancel();
    const stale = () => this.closed || version !== slot.version;
    let canvas = null;
    try {
      const page = await this.pdf.getPage(slot.page);
      if (stale()) return;
      slot.proxy = page;
      const viewport = page.getViewport({ scale });
      const density = Math.min(
        window.devicePixelRatio || 1, 3,
        Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height))
      );
      canvas = element("canvas");
      canvas.setAttribute("aria-hidden", "true");
      canvas.width = Math.max(1, Math.floor(viewport.width * density));
      canvas.height = Math.max(1, Math.floor(viewport.height * density));
      slot.task = page.render({
        canvas, viewport,
        transform: density === 1 ? null : [density, 0, 0, density, 0, 0]
      });
      slot.drawing = slot.task.promise;
      await slot.drawing;
      slot.task = null;
      if (stale()) {
        canvas.width = canvas.height = 0;
        return;
      }
      // Swap only when the new bitmap is ready, so zooming never flashes blank.
      for (const old of slot.node.querySelectorAll("canvas")) old.width = old.height = 0;
      const marks = element("div", "pdf-marks");
      marks.setAttribute("aria-hidden", "true");
      slot.node.replaceChildren(canvas, marks);

      const content = await page.getTextContent();
      if (stale()) return;
      const layer = element("div", "textLayer");
      slot.node.append(layer);
      const textLayer = new this.library.TextLayer({ textContentSource: content, container: layer, viewport });
      slot.textLayer = textLayer;
      await textLayer.render();
      if (stale()) return;
      const end = element("div", "endOfContent");
      layer.append(end);
      slot.text = { index: this.#remember(slot.page, content), divs: textLayer.textDivs, layer };
      slot.renderedScale = scale;
      slot.pendingScale = 0;
      this.#drawMarks(slot);
    } catch (error) {
      if (canvas && !canvas.isConnected) canvas.width = canvas.height = 0;
      if (error?.name === "RenderingCancelledException" || error?.name === "AbortException" || stale()) return;
      console.warn("PDF page could not be drawn.", slot.page, error);
      slot.pendingScale = 0;
      // Remember the failed scale so scrolling does not retry it in a loop.
      slot.renderedScale = scale;
      if (!slot.node.querySelector("canvas")) {
        const message = element("p", "pdf-page-error");
        message.textContent = `Page ${this.pageLabel(slot.page)} could not be displayed.`;
        slot.node.replaceChildren(message);
      }
    }
  }

  #remember(page, content) {
    let index = this.textCache.get(page);
    if (!index) {
      index = buildTextIndex(content.items);
      this.textCache.set(page, index);
    }
    return index;
  }

  async textIndex(page) {
    return this.textCache.get(page)
      || this.#remember(page, await (await this.pdf.getPage(page)).getTextContent());
  }

  // ------------------------------------------------------------------- marks

  // Page-relative rectangles (0..1) for a raw text range on a rendered page.
  #rectsFor(slot, start, end) {
    if (!slot.text) return [];
    const { index, divs } = slot.text;
    const bounds = slot.node.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return [];
    const rects = [];
    for (const segment of segmentsForRange(index.starts, index.raw.length, start, end)) {
      const node = divs[segment.item]?.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) continue;
      const range = document.createRange();
      range.setStart(node, Math.min(segment.from, node.length));
      range.setEnd(node, Math.min(segment.to, node.length));
      for (const rect of range.getClientRects()) {
        if (rect.width < .5 || rect.height < .5) continue;
        rects.push({
          x: (rect.left - bounds.left) / bounds.width,
          y: (rect.top - bounds.top) / bounds.height,
          w: rect.width / bounds.width,
          h: rect.height / bounds.height
        });
      }
    }
    return rects;
  }

  #drawMarks(slot) {
    const marks = slot.node.querySelector(".pdf-marks");
    if (!marks || !slot.text) return;
    marks.replaceChildren();
    slot.hits = [];
    const draw = (rects, color, className) => {
      const group = element("div", className);
      for (const rect of rects) {
        const box = element("i", "");
        box.style.cssText = `left:${rect.x * 100}%;top:${rect.y * 100}%;width:${rect.w * 100}%;height:${rect.h * 100}%`;
        group.append(box);
      }
      group.style.setProperty("--mark", color);
      marks.append(group);
    };
    for (const annotation of this.annotations.values()) {
      const target = parseLocator(annotation.locator?.cfiRange);
      if (!target?.end || target.page !== slot.page || annotation.unresolved) continue;
      const rects = this.#rectsFor(slot, target.start, target.end);
      if (!rects.length) continue;
      draw(rects, COLOR_MAP[annotation.semanticColor] || COLOR_MAP.core, "pdf-mark");
      slot.hits.push({ value: annotation.locator.cfiRange, rects });
    }
    if (this.flashRange?.page === slot.page) {
      draw(this.#rectsFor(slot, this.flashRange.start, this.flashRange.end), "#f3c64f", "pdf-mark flash");
    }
  }

  // Saved highlights point at character offsets. If the file was replaced by a
  // different edition, move each one to the same quotation or report it.
  async #checkAnnotations() {
    for (const annotation of [...this.annotations.values()]) {
      if (this.closed) return;
      const target = parseLocator(annotation.locator?.cfiRange);
      const exact = annotation.locator?.textQuote?.exact;
      if (!exact) continue;
      if (target?.end && target.page <= this.pageCount) {
        const found = quoteForRange(await this.textIndex(target.page), target.start, target.end).exact;
        if (found === exact) {
          if (annotation.unresolved) this.#recover(annotation, annotation.locator.cfiRange);
          continue;
        }
      }
      const matches = [];
      if (exact.length >= 8) {
        for (let page = 1; page <= this.pageCount && matches.length < 2; page++) {
          if (this.closed) return;
          for (const match of findInIndex(await this.textIndex(page), exact, 2)) {
            matches.push(rangeLocator(page, match.start, match.end));
          }
        }
      }
      if (this.closed) return;
      if (matches.length === 1) this.#recover(annotation, matches[0]);
      else if (!annotation.unresolved) {
        this.annotations.set(annotation.id, { ...annotation, unresolved: true });
        this.dispatchEvent(new CustomEvent("annotation-warning", { detail: { annotationId: annotation.id } }));
        this.#redraw();
      }
    }
  }

  #recover(annotation, cfiRange) {
    const page = parseLocator(cfiRange).page;
    const replacement = {
      ...annotation,
      unresolved: false,
      locator: { ...annotation.locator, cfiRange, spineIndex: page - 1, pageLabel: this.pageLabel(page) }
    };
    this.annotations.set(annotation.id, replacement);
    this.dispatchEvent(new CustomEvent("annotation-recovered", { detail: replacement }));
    this.#redraw();
  }

  #redraw() {
    for (const slot of this.slots.values()) this.#drawMarks(slot);
  }

  async addAnnotation(annotation) {
    this.annotations.set(annotation.id, annotation);
    this.#redraw();
  }

  async removeAnnotation(annotation) {
    this.annotations.delete(annotation.id);
    this.#redraw();
  }

  // ------------------------------------------------------------------ events

  #listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this.cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  #bindEvents() {
    let frame = 0;
    this.#listen(this.scroller, "scroll", () => {
      this.lastScrollAt = performance.now();
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (this.closed) return;
        // A scroll caused by the screen changing size must not overwrite the
        // reading position before the new layout has restored it.
        if (this.#sizeChanged()) return;
        const kept = this.restored
          && Math.abs(this.scroller.scrollTop - this.restored.top) <= 1
          && Math.abs(this.scroller.scrollLeft - this.restored.left) <= 1;
        if (!kept) {
          this.restored = null;
          this.anchor = this.#readAnchor();
        }
        this.#update();
      });
    }, { passive: true });

    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        this.setLayout();
      });
    });
    observer.observe(this.scroller, { box: "border-box" });
    this.cleanups.push(() => observer.disconnect(), () => cancelAnimationFrame(frame), () => cancelAnimationFrame(resizeFrame));

    this.#bindTaps();
    this.#bindZoomGestures();
    this.#bindSelection();
  }

  #bindTaps() {
    let start = null;
    this.#listen(this.scroller, "pointerdown", event => {
      // A primary pointer starts a new gesture, even if an earlier release was
      // swallowed (by a context menu, for example).
      if (event.isPrimary) this.pointers.clear();
      this.pointers.add(event.pointerId);
      this.scroller.querySelectorAll(".textLayer").forEach(layer => layer.classList.add("selecting"));
      // A touch that stops a momentum scroll is not a tap.
      if (event.pointerType === "touch" && performance.now() - (this.lastScrollAt || -1000) < 120) {
        start = null;
        return;
      }
      start = this.pointers.size === 1 && event.button === 0 ? {
        x: event.clientX, y: event.clientY, time: performance.now(),
        top: this.scroller.scrollTop, left: this.scroller.scrollLeft,
        // The tap that dismisses a selection must not also turn the page.
        hadSelection: Boolean(this.currentSelection)
      } : null;
    });
    const release = event => {
      this.pointers.delete(event.pointerId);
      this.#guardSelection();
    };
    this.#listen(window, "pointercancel", event => { release(event); start = null; });
    this.#listen(window, "pointerup", event => {
      release(event);
      const from = start;
      start = null;
      if (!from || !this.scroller.contains(event.target)) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      if (from.hadSelection) return;
      const dx = event.clientX - from.x;
      const dy = event.clientY - from.y;
      const elapsed = performance.now() - from.time;
      const sideways = this.scroller.scrollWidth > this.scroller.clientWidth + 2;
      if (this.settings.flow === "paged" && !sideways && event.pointerType !== "mouse"
          && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5 && elapsed < 800) {
        this.#turn(dx < 0 ? 1 : -1, true);
        return;
      }
      if (Math.hypot(dx, dy) > 24 || elapsed > 500) return;
      if (Math.abs(this.scroller.scrollTop - from.top) > 4 || Math.abs(this.scroller.scrollLeft - from.left) > 4) return;

      const slot = this.slots.get(Number(event.target.closest?.(".pdf-page")?.dataset.page));
      if (slot?.hits?.length) {
        const bounds = slot.node.getBoundingClientRect();
        const x = (event.clientX - bounds.left) / bounds.width;
        const y = (event.clientY - bounds.top) / bounds.height;
        const hit = slot.hits.find(item => item.rects.some(rect =>
          x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h));
        if (hit) {
          this.dispatchEvent(new CustomEvent("annotation-activate", { detail: { value: hit.value } }));
          return;
        }
      }
      const rect = this.scroller.getBoundingClientRect();
      const fx = (event.clientX - rect.left) / Math.max(1, rect.width);
      const fy = (event.clientY - rect.top) / Math.max(1, rect.height);
      const zone = (fx < .3 || fy < .3) ? "previous" : (fx > .7 || fy > .7) ? "next" : "center";
      this.dispatchEvent(new CustomEvent("page-tap", { detail: { zone, index: -1 } }));
    });
  }

  #bindZoomGestures() {
    // Pinch zooms the pages (and re-draws them sharply) instead of magnifying the
    // whole app. The preview is a cheap CSS transform until the fingers lift.
    let pinch = null;
    const preview = (ratio, x, y) => {
      if (!pinch) {
        const bounds = this.pagesEl.getBoundingClientRect();
        pinch = { x, y, originX: x - bounds.left, originY: y - bounds.top, ratio: 1 };
        this.pagesEl.style.transformOrigin = `${pinch.originX}px ${pinch.originY}px`;
      }
      pinch.ratio = clamp(this.settings.zoom * ratio, PDF_ZOOM_MIN, PDF_ZOOM_MAX) / this.settings.zoom;
      this.pagesEl.style.transform = `scale(${pinch.ratio})`;
    };
    const commit = () => {
      if (!pinch) return;
      const { ratio, x, y } = pinch;
      pinch = null;
      this.pagesEl.style.transform = "";
      this.setZoom(this.settings.zoom * ratio, { x, y });
      this.dispatchEvent(new CustomEvent("view-change", { detail: { ...this.settings } }));
    };

    let startDistance = 0;
    const distance = touches => Math.hypot(
      touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY
    );
    this.#listen(this.scroller, "touchstart", event => {
      if (event.touches.length === 2) startDistance = distance(event.touches);
    }, { passive: true });
    this.#listen(this.scroller, "touchmove", event => {
      if (event.touches.length !== 2 || !startDistance) return;
      event.preventDefault();
      preview(
        distance(event.touches) / startDistance,
        (event.touches[0].clientX + event.touches[1].clientX) / 2,
        (event.touches[0].clientY + event.touches[1].clientY) / 2
      );
    }, { passive: false });
    const endTouch = event => {
      if (event.touches.length >= 2) return;
      startDistance = 0;
      commit();
    };
    this.#listen(this.scroller, "touchend", endTouch);
    this.#listen(this.scroller, "touchcancel", endTouch);

    // Mac Safari reports a trackpad pinch as gesture events, Chrome as ctrl+wheel.
    this.#listen(this.scroller, "gesturestart", event => event.preventDefault(), { passive: false });
    this.#listen(this.scroller, "gesturechange", event => {
      event.preventDefault();
      if (!startDistance) preview(event.scale, event.clientX, event.clientY);
    }, { passive: false });
    this.#listen(this.scroller, "gestureend", event => {
      event.preventDefault();
      if (!startDistance) commit();
    }, { passive: false });

    let wheelRatio = 1;
    let wheelTimer = 0;
    this.#listen(this.scroller, "wheel", event => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      wheelRatio *= Math.exp(-event.deltaY / 300);
      preview(wheelRatio, event.clientX, event.clientY);
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        wheelRatio = 1;
        commit();
      }, 180);
    }, { passive: false });
    this.cleanups.push(() => clearTimeout(wheelTimer));
  }

  // The invisible "endOfContent" block stops a drag over blank space from
  // selecting half the page. As in PDF.js's viewer it stays active while there is
  // a selection (iOS selection handles send no pointer events) and follows the end
  // being dragged.
  #guardSelection() {
    const selection = window.getSelection();
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
    for (const layer of this.scroller.querySelectorAll(".textLayer")) {
      const active = Boolean(range) && range.intersectsNode(layer);
      layer.classList.toggle("selecting", active || (this.pointers.size > 0 && layer.classList.contains("selecting")));
      const end = layer.querySelector(".endOfContent");
      if (!active && end && end !== layer.lastChild && !this.pointers.size) layer.append(end);
    }
    if (!range) {
      this.previousRange = null;
      return;
    }
    const previous = this.previousRange;
    const movingStart = previous && (range.compareBoundaryPoints(Range.END_TO_END, previous) === 0
      || range.compareBoundaryPoints(Range.START_TO_END, previous) === 0);
    this.previousRange = range.cloneRange();
    let node = movingStart ? range.startContainer : range.endContainer;
    if (node.nodeType === Node.TEXT_NODE) node = node.parentNode;
    const layer = node?.parentElement?.closest(".textLayer");
    const end = layer?.querySelector(".endOfContent");
    if (!end || node === end || !this.scroller.contains(layer)) return;
    node.parentElement.insertBefore(end, movingStart ? node : node.nextSibling);
  }

  #bindSelection() {
    let timer = 0;
    // Only a touch on the page itself may dismiss a selection. Tapping the action
    // bar collapses the browser selection on iOS, and the bar must survive that.
    let lastPointerInside = true;
    this.#listen(document, "pointerdown", event => {
      lastPointerInside = this.scroller.contains(event.target);
    }, true);
    this.#listen(document, "selectionchange", () => {
      this.#guardSelection();
      clearTimeout(timer);
      timer = setTimeout(() => this.#readSelection(lastPointerInside), 120);
    });
    this.cleanups.push(() => clearTimeout(timer));
  }

  #readSelection(mayDismiss) {
    if (this.closed) return;
    const selection = window.getSelection();
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
    let found = null;
    if (range && this.scroller.contains(range.commonAncestorContainer)) {
      // A selection reaching onto a second page is clipped to the first one.
      for (const slot of [...this.slots.values()].sort((a, b) => a.page - b.page)) {
        if (!slot.text || !range.intersectsNode(slot.text.layer)) continue;
        const { index, divs } = slot.text;
        let start = null;
        let end = null;
        for (let item = 0; item < divs.length; item++) {
          const node = divs[item]?.firstChild;
          if (!node || node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) continue;
          const from = range.startContainer === node ? range.startOffset : 0;
          const to = range.endContainer === node ? range.endOffset : node.length;
          if (to <= from) continue;
          start ??= index.starts[item] + from;
          end = index.starts[item] + to;
        }
        if (start === null) continue;
        const quote = quoteForRange(index, start, end);
        if (!quote.exact) continue;
        found = { slot, start, end, quote };
        break;
      }
    }
    if (!found) {
      if (this.currentSelection && mayDismiss) {
        this.currentSelection = null;
        this.dispatchEvent(new CustomEvent("selection", { detail: null }));
      }
      return;
    }
    const page = found.slot.page;
    const box = found.slot.node.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    this.currentSelection = {
      ...found.quote,
      cfiRange: rangeLocator(page, found.start, found.end),
      spineIndex: page - 1,
      spineHref: "",
      pageLabel: this.pageLabel(page),
      chapterLabel: chapterForPage(this.flatOutline, page) || `Page ${this.pageLabel(page)}`,
      progression: progressionFor(page, clamp((rect.top - box.top) / Math.max(1, box.height), 0, 1), this.pageCount)
    };
    this.dispatchEvent(new CustomEvent("selection", { detail: this.currentSelection }));
  }

  deselect() {
    const selection = window.getSelection();
    if (selection?.rangeCount && this.scroller?.contains(selection.anchorNode)) selection.removeAllRanges();
    this.currentSelection = null;
  }

  // -------------------------------------------------------------- navigation

  #showRow(rowIndex, fraction = 0) {
    this.rowIndex = clamp(rowIndex, 0, this.rows.length - 1);
    this.anchor = { page: this.rows[this.rowIndex][0], fraction };
    if (this.settings.flow === "paged") {
      this.#layout();
      return;
    }
    this.#restore(this.anchor, this.#horizontalCentre());
    this.#update();
  }

  // Page mode: finish the visible page (it may be taller than the screen) before
  // turning. Scroll mode: move by most of a screen.
  #turn(direction, wholePage = false) {
    if (!this.ready) return;
    const step = this.scroller.clientHeight * .9;
    const top = this.scroller.scrollTop;
    const limit = this.scroller.scrollHeight - this.scroller.clientHeight;
    const roomLeft = direction > 0 ? limit - top : top;
    if (this.settings.flow !== "paged" || (!wholePage && roomLeft > EDGE_PADDING * 2 + 2)) {
      this.scroller.scrollBy({ top: direction * Math.min(step, Math.max(roomLeft, 0)) });
      return;
    }
    const target = this.rowIndex + direction;
    if (target < 0 || target >= this.rows.length) return;
    this.#showRow(target);
    if (direction < 0 && !wholePage) {
      this.scroller.scrollTop = this.scroller.scrollHeight;
      this.anchor = this.#readAnchor();
      this.#update();
    }
  }

  async next() { this.#turn(1); }
  async previous() { this.#turn(-1); }

  // Returns true when the key was used.
  handleKey(event) {
    if (!this.ready || event.metaKey || event.ctrlKey || event.altKey) return false;
    const key = event.key;
    if (key === "+" || key === "=") this.zoomBy(1.2);
    else if (key === "-" || key === "_") this.zoomBy(1 / 1.2);
    else if (key === "0") this.setZoom(1);
    else if (key === "ArrowDown" || key === "ArrowUp") {
      const direction = key === "ArrowDown" ? 1 : -1;
      const limit = this.scroller.scrollHeight - this.scroller.clientHeight;
      const atEdge = direction > 0 ? this.scroller.scrollTop >= limit - 1 : this.scroller.scrollTop <= 1;
      if (this.settings.flow === "paged" && atEdge) this.#turn(direction);
      else this.scroller.scrollBy({ top: direction * 60 });
    } else if (key === "ArrowRight" || key === "ArrowLeft") {
      const direction = key === "ArrowRight" ? 1 : -1;
      if (this.scroller.scrollWidth > this.scroller.clientWidth + 2) this.scroller.scrollBy({ left: direction * 60 });
      else this.#showRow(this.#rowOfPage(this.anchor.page) + direction);
    } else if (key === "PageDown" || (key === " " && !event.shiftKey)) this.#turn(1);
    else if (key === "PageUp" || (key === " " && event.shiftKey)) this.#turn(-1);
    else if (key === "Home") this.#showRow(0);
    else if (key === "End") this.#showRow(this.rows.length - 1);
    else return false;
    if (["+", "=", "-", "_", "0"].includes(key)) {
      this.dispatchEvent(new CustomEvent("view-change", { detail: { ...this.settings } }));
    }
    return true;
  }

  async goTo(target) {
    const parsed = parseLocator(target?.cfiRange || target?.cfi || target);
    if (!parsed || !this.ready || parsed.page > this.pageCount) {
      this.dispatchEvent(new CustomEvent("location-warning", { detail: new Error("That location is not in this PDF.") }));
      return;
    }
    if (!parsed.end) {
      this.#showRow(this.#rowOfPage(parsed.page), 0);
      if (parsed.fraction || this.anchor.page !== parsed.page) this.#restore(parsed, this.#horizontalCentre());
      this.#update();
      return;
    }
    // A text range: show its page, draw it, then bring it to the upper third.
    this.flashRange = parsed;
    clearTimeout(this.flashTimer);
    this.#showRow(this.#rowOfPage(parsed.page), 0);
    this.#restore({ page: parsed.page, fraction: 0 });
    const slot = this.slots.get(parsed.page);
    await this.#render(slot);
    for (let wait = 0; wait < 100 && !slot.text && !this.closed; wait++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (this.closed) return;
    this.#drawMarks(slot);
    const [rect] = this.#rectsFor(slot, parsed.start, parsed.end);
    if (rect) {
      const box = this.#offsetOf(slot.node);
      this.scroller.scrollTop = box.top + rect.y * box.height - this.scroller.clientHeight * .3;
      if (this.scroller.scrollWidth > this.scroller.clientWidth + 2) {
        this.scroller.scrollLeft = box.left + (rect.x + rect.w / 2) * box.width - this.scroller.clientWidth / 2;
      }
      this.anchor = this.#readAnchor();
      this.#update();
    }
    this.flashTimer = setTimeout(() => {
      this.flashRange = null;
      this.#redraw();
    }, 2600);
  }

  async goToFraction(fraction) {
    if (!this.ready) return;
    const target = positionForFraction(fraction, this.pageCount);
    if (fraction >= 1) {
      this.#showRow(this.rows.length - 1);
      return;
    }
    this.#showRow(this.#rowOfPage(target.page));
  }

  // Accepts a printed page number or a position in the file. False if unknown.
  async goToPageInput(input) {
    const page = resolvePageInput(input, this.labels, this.pageCount);
    if (!page) return false;
    await this.goTo(positionLocator(page));
    return true;
  }

  // -------------------------------------------------------------------- view

  getViewSettings() { return { ...this.settings }; }

  setView(patch) {
    const before = this.settings;
    this.settings = normalizePdfView({ ...before, ...patch });
    if (this.ready && patch.flow && patch.flow !== before.flow) {
      for (const slot of this.slots.values()) this.#release(slot);
      this.slots.clear();
    }
    this.#applyTheme();
    this.#layout();
  }

  // Zooms while keeping the given screen point (or the middle) over the same spot.
  setZoom(zoom, point) {
    const next = clamp(zoom, PDF_ZOOM_MIN, PDF_ZOOM_MAX);
    if (!this.ready || Math.abs(next - this.settings.zoom) < .001) return;
    const view = this.scroller.getBoundingClientRect();
    const x = point?.x ?? view.left + view.width / 2;
    const y = point?.y ?? view.top;
    let target = null;
    for (const slot of this.slots.values()) {
      const rect = slot.node.getBoundingClientRect();
      const gap = Math.max(rect.top - y, y - rect.bottom, 0) + Math.max(rect.left - x, x - rect.right, 0);
      if (!target || gap < target.gap) target = { gap, slot, fx: (x - rect.left) / rect.width, fy: (y - rect.top) / rect.height };
    }
    this.settings = { ...this.settings, zoom: next };
    this.#layout();
    const rect = target && this.slots.get(target.slot.page)?.node.getBoundingClientRect();
    if (rect) {
      this.scroller.scrollLeft += rect.left + target.fx * rect.width - x;
      this.scroller.scrollTop += rect.top + target.fy * rect.height - y;
      this.anchor = this.#readAnchor();
      this.#update();
    }
  }

  zoomBy(factor) { this.setZoom(this.settings.zoom * factor); }

  // Called on resizes and fold/unfold. Only relays out when the box changed.
  setLayout() {
    if (!this.ready || this.closed) return;
    if (this.#sizeChanged()) this.#layout();
  }

  // EPUB typography preferences do not apply to a printed page.
  setStyles() {}

  #applyTheme() {
    this.host.style.setProperty("--pdf-paper", THEMES[this.settings.paper] || THEMES.paper);
  }

  getTOC() { return this.toc; }
  getMetadata() { return {}; }

  async *search(query, signal) {
    if (!this.ready || !query) return;
    let found = 0;
    for (let page = 1; page <= this.pageCount && found < SEARCH_LIMIT; page++) {
      if (signal?.aborted || this.closed) return;
      const matches = findInIndex(await this.textIndex(page), query, SEARCH_LIMIT - found);
      if (signal?.aborted || this.closed) return;
      found += matches.length;
      if (matches.length) {
        const chapter = chapterForPage(this.flatOutline, page);
        yield {
          progress: page / this.pageCount,
          label: `Page ${this.pageLabel(page)}${chapter ? ` · ${chapter}` : ""}`,
          subitems: matches.map(match => ({ cfi: rangeLocator(page, match.start, match.end), excerpt: match.excerpt }))
        };
      } else if (page % 5 === 0 || page === this.pageCount) {
        yield { progress: page / this.pageCount };
      }
    }
    if (found >= SEARCH_LIMIT) yield { limit: SEARCH_LIMIT };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearTimeout(this.flashTimer);
    this.cleanups.splice(0).forEach(cleanup => cleanup());
    for (const slot of this.slots.values()) this.#release(slot);
    this.slots.clear();
    this.textCache.clear();
    this.currentSelection = null;
    this.host?.style.removeProperty("--pdf-paper");
    this.host?.replaceChildren();
    await this.task?.destroy().catch(() => {});
    this.task = null;
    this.pdf = null;
  }
}
