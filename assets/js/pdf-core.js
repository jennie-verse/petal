// Pure helpers for the PDF reader: text indexing, locators, layout math and the
// device-local view settings. No DOM, no PDF.js — everything here runs in Node tests.

export const PDF_VIEW_KEY = "petal.pdfView.v1";
export const PDF_ZOOM_MIN = 0.5;
export const PDF_ZOOM_MAX = 4;
export const PDF_VIEW_DEFAULTS = Object.freeze({ flow: "scroll", fit: "width", spread: "auto", zoom: 1, paper: "paper" });
export const PDF_PAPERS = ["paper", "rose", "mint", "sky", "lavender", "beige"];

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function normalizePdfView(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const zoom = Number(source.zoom);
  return {
    flow: ["scroll", "paged"].includes(source.flow) ? source.flow : PDF_VIEW_DEFAULTS.flow,
    fit: ["width", "page"].includes(source.fit) ? source.fit : PDF_VIEW_DEFAULTS.fit,
    spread: ["auto", "1", "2"].includes(source.spread) ? source.spread : PDF_VIEW_DEFAULTS.spread,
    paper: PDF_PAPERS.includes(source.paper) ? source.paper : PDF_VIEW_DEFAULTS.paper,
    zoom: Number.isFinite(zoom) && zoom > 0 ? clamp(zoom, PDF_ZOOM_MIN, PDF_ZOOM_MAX) : PDF_VIEW_DEFAULTS.zoom
  };
}

// Same extension-or-signature idea as the EPUB check: iOS Files sometimes hands
// over a file without a useful name or MIME type.
export async function detectBookFormat(file) {
  const name = String(file?.name || "").toLowerCase();
  if (name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".epub")) return "epub";
  if (file?.type === "application/pdf") return "pdf";
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  return String.fromCharCode(...head) === "%PDF-" ? "pdf" : "epub";
}

// PDF metadata titles are often leftovers of the authoring tool. Fall back to the
// file name when the title is clearly not something a person wrote.
export function pickPdfTitle(metadataTitle, fileName) {
  const stem = String(fileName || "").replace(/\.pdf$/i, "").trim() || "Untitled PDF";
  const title = String(metadataTitle || "").replace(/\s+/g, " ").trim();
  if (!title || title.length > 300) return stem;
  const junk = /^(untitled|microsoft (word|powerpoint) - )/i.test(title)
    || /\.(qxd|qxp|indd|docx?|pptx?|pdf|tex|dvi|ps)$/i.test(title)
    || (!/\s/.test(title) && /\d/.test(title) && /[-_]/.test(title));
  return junk ? stem : title;
}

// ---------------------------------------------------------------------------
// Locators. A position is "pdf:<page>@<fraction down the page>", a text range is
// "pdf:<page>:<start>-<end>" with offsets into the page's raw text items.
// ---------------------------------------------------------------------------

export const positionLocator = (page, fraction = 0) =>
  `pdf:${page}@${clamp(Number(fraction) || 0, 0, 1).toFixed(4)}`;

export const rangeLocator = (page, start, end) => `pdf:${page}:${start}-${end}`;

export function parseLocator(value) {
  if (typeof value !== "string") return null;
  let match = value.match(/^pdf:(\d+):(\d+)-(\d+)$/);
  if (match) {
    const [page, start, end] = match.slice(1).map(Number);
    return page >= 1 && end > start ? { page, start, end, fraction: 0 } : null;
  }
  match = value.match(/^pdf:(\d+)(?:@(\d(?:\.\d+)?))?$/);
  if (!match) return null;
  const page = Number(match[1]);
  return page >= 1 ? { page, fraction: clamp(Number(match[2] || 0), 0, 1) } : null;
}

// Progress is "how far through the pages": 0 on the first page, 1 once the end of
// the document is on screen.
export function progressionFor(page, fraction, pageCount, atEnd = false) {
  if (atEnd) return 1;
  if (pageCount <= 1) return clamp(fraction, 0, 1);
  return clamp((page - 1 + clamp(fraction, 0, 1)) / pageCount, 0, 1);
}

export function positionForFraction(value, pageCount) {
  const target = clamp(Number(value) || 0, 0, 1) * pageCount;
  const page = clamp(Math.floor(target) + 1, 1, pageCount);
  return { page, fraction: value >= 1 ? 0 : clamp(target - (page - 1), 0, 1) };
}

// "Go to page" accepts the number printed on the page (the PDF's own page label)
// first, and the plain position in the file second. "#12" forces the position.
export function resolvePageInput(input, labels, pageCount) {
  const text = String(input || "").trim().toLowerCase().replace(/^(page|p\.)\s*/, "");
  if (!text) return null;
  const forced = text.match(/^#\s*(\d+)$/);
  if (!forced && Array.isArray(labels)) {
    const index = labels.findIndex(label => String(label).toLowerCase() === text);
    if (index >= 0) return index + 1;
  }
  const number = Number(forced ? forced[1] : text);
  return Number.isInteger(number) && number >= 1 && number <= pageCount ? number : null;
}

// ---------------------------------------------------------------------------
// Spreads
// ---------------------------------------------------------------------------

export function columnsFor(spread, width, height) {
  if (spread === "1") return 1;
  if (spread === "2") return width >= 600 ? 2 : 1;
  return width >= 880 && width > height ? 2 : 1;
}

// With two columns the first page (the cover) stands alone, like a printed book.
export function buildRows(pageCount, columns) {
  const rows = [];
  if (columns < 2) {
    for (let page = 1; page <= pageCount; page++) rows.push([page]);
    return rows;
  }
  if (pageCount >= 1) rows.push([1]);
  for (let page = 2; page <= pageCount; page += 2) {
    rows.push(page + 1 <= pageCount ? [page, page + 1] : [page]);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Page text
// ---------------------------------------------------------------------------

const isSpace = char => /\s/.test(char);
// Hyphen-minus, Unicode hyphen (8208) and soft hyphen (173).
const isHyphen = char => Boolean(char) && [45, 8208, 173].includes(char.charCodeAt(0));

// Builds the readable text of a page from PDF.js text items. `raw` is the plain
// concatenation of item strings (the coordinate system locators use, identical to
// what the on-screen text layer holds); `text` is the readable version with line
// breaks turned into single spaces; `map[i]` is the raw offset of `text[i]`.
export function buildTextIndex(items) {
  const parts = [];
  const text = [];
  const map = [];
  const starts = [];
  // Positions in `text` of hyphens that split a word across two lines.
  const hyphens = [];
  let offset = 0;
  let pendingSpace = -1;
  for (const item of items || []) {
    if (typeof item?.str !== "string") continue;
    starts.push(offset);
    const value = item.str;
    for (let i = 0; i < value.length; i++) {
      const char = value[i];
      if (isSpace(char)) {
        if (text.length && pendingSpace < 0) pendingSpace = offset + i;
        continue;
      }
      if (pendingSpace >= 0) {
        text.push(" ");
        map.push(pendingSpace);
        pendingSpace = -1;
      }
      text.push(char);
      map.push(offset + i);
    }
    parts.push(value);
    offset += value.length;
    // A hyphen at the end of a line joins its two halves ("water-" + "fall"). The
    // line break is sometimes reported on an empty item after the hyphen.
    if (item.hasEOL && text.length && pendingSpace < 0) {
      const last = text.length - 1;
      if (isHyphen(text[last]) && last > 0 && text[last - 1] !== " ") hyphens.push(last);
      else pendingSpace = offset;
    }
  }
  return { raw: parts.join(""), text: text.join(""), map, starts, hyphens };
}

// First text index whose raw offset is >= value (map is non-decreasing).
function lowerBound(map, value) {
  let low = 0;
  let high = map.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (map[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function quoteForRange(index, start, end) {
  const from = lowerBound(index.map, start);
  const to = lowerBound(index.map, end);
  return {
    exact: index.text.slice(from, to).trim(),
    prefix: index.text.slice(Math.max(0, from - 64), from).trimEnd().slice(-64),
    suffix: index.text.slice(to, to + 64).trimStart()
  };
}

// One character in, one character out, so match positions stay valid.
function fold(value) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === "‘" || char === "’") out += "'";
    else if (char === "“" || char === "”") out += "\"";
    else {
      const lower = char.toLowerCase();
      out += lower.length === 1 ? lower : char;
    }
  }
  return out;
}

export const normalizeQuery = value => String(value || "").replace(/\s+/g, " ").trim();

export function findInIndex(index, query, limit = Infinity) {
  const needle = fold(normalizeQuery(query));
  if (!needle) return [];
  const folded = fold(index.text);
  const spans = new Map();
  const scan = (haystack, positionOf) => {
    let found = 0;
    let from = haystack.indexOf(needle);
    while (from >= 0 && found < limit) {
      const start = positionOf(from);
      if (!spans.has(start)) spans.set(start, positionOf(from + needle.length - 1) + 1);
      found++;
      from = haystack.indexOf(needle, from + needle.length);
    }
  };
  scan(folded, position => position);
  // A second pass reads split words as one ("water-fall" matches "waterfall").
  if (index.hyphens?.length) {
    const skipped = new Set(index.hyphens);
    const kept = [];
    for (let i = 0; i < folded.length; i++) if (!skipped.has(i)) kept.push(i);
    scan(kept.map(i => folded[i]).join(""), position => kept[position]);
  }
  return [...spans].sort((a, b) => a[0] - b[0]).slice(0, limit).map(([from, to]) => ({
    start: index.map[from],
    end: index.map[to - 1] + 1,
    excerpt: `${from > 48 ? "…" : ""}${index.text.slice(Math.max(0, from - 48), to + 64)}${to + 64 < index.text.length ? "…" : ""}`
  }));
}

// Raw offset range [start, end) split into per-item pieces for DOM ranges.
export function segmentsForRange(starts, rawLength, start, end) {
  const segments = [];
  for (let item = 0; item < starts.length; item++) {
    const from = starts[item];
    const to = item + 1 < starts.length ? starts[item + 1] : rawLength;
    if (to <= start || to === from) continue;
    if (from >= end) break;
    segments.push({ item, from: Math.max(0, start - from), to: Math.min(to, end) - from });
  }
  return segments;
}

// Outline entries -> the title of the section a page belongs to.
export function chapterForPage(flatOutline, page) {
  let label = "";
  let best = 0;
  for (const entry of flatOutline || []) {
    if (entry.page <= page && entry.page >= best) {
      best = entry.page;
      label = entry.label;
    }
  }
  return label;
}
