import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildRows, buildTextIndex, chapterForPage, columnsFor, detectBookFormat, findInIndex,
  normalizePdfView, parseLocator, pickPdfTitle, positionForFraction, positionLocator,
  progressionFor, quoteForRange, rangeLocator, resolvePageInput, segmentsForRange
} from "../assets/js/pdf-core.js";
import { revives, validateBackup } from "../assets/js/backup.js";
import { normalizeReaderPreferences } from "../assets/js/db.js";
import { artifactToJournalRecord } from "../assets/js/journal-record.js";

const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");
const item = (str, hasEOL = false) => ({ str, hasEOL });

test("files are recognised by extension, then type, then signature", async () => {
  const file = (name, type, head) => ({ name, type, slice: (from, to) => new Blob([head]).slice(from, to) });
  assert.equal(await detectBookFormat(file("Book.PDF", "", "PK")), "pdf");
  assert.equal(await detectBookFormat(file("book.epub", "", "%PDF-")), "epub");
  assert.equal(await detectBookFormat(file("download", "application/pdf", "")), "pdf");
  assert.equal(await detectBookFormat(file("download", "", "%PDF-1.5")), "pdf");
  assert.equal(await detectBookFormat(file("download", "", "PK\u0003\u0004")), "epub");
});

test("leftover authoring titles fall back to the file name", () => {
  assert.equal(pickPdfTitle("A Garden Word Study", "x.pdf"), "A Garden Word Study");
  assert.equal(pickPdfTitle("", "한글 단어장.pdf"), "한글 단어장");
  assert.equal(pickPdfTitle("9-1234-GardenStudy-final", "Words.pdf"), "Words");
  assert.equal(pickPdfTitle("Microsoft Word - draft2", "Essay.pdf"), "Essay");
  assert.equal(pickPdfTitle("layout.qxd", "Atlas.pdf"), "Atlas");
});

test("locators round-trip and reject EPUB or malformed values", () => {
  assert.deepEqual(parseLocator(positionLocator(12, .25)), { page: 12, fraction: .25 });
  assert.deepEqual(parseLocator(rangeLocator(3, 10, 24)), { page: 3, start: 10, end: 24, fraction: 0 });
  for (const value of ["epubcfi(/6/4!/2)", "pdf:0@0", "pdf:2:9-9", "pdf:x", "", null, undefined]) {
    assert.equal(parseLocator(value), null);
  }
});

test("progress and positions agree at both ends of a book", () => {
  assert.equal(progressionFor(1, 0, 120), 0);
  assert.equal(progressionFor(120, 0, 120, true), 1);
  assert.deepEqual(positionForFraction(0, 120), { page: 1, fraction: 0 });
  assert.deepEqual(positionForFraction(1, 120), { page: 120, fraction: 0 });
  const position = positionForFraction(progressionFor(90, .5, 120), 120);
  assert.equal(position.page, 90);
  assert.ok(Math.abs(position.fraction - .5) < 1e-9);
});

test("go to page prefers the printed number and accepts # for the file position", () => {
  const labels = ["a", "i", "ii", "iii", "iv", "1", "2", "3"];
  assert.equal(resolvePageInput("1", labels, 8), 6);
  assert.equal(resolvePageInput("p. 2", labels, 8), 7);
  assert.equal(resolvePageInput("III", labels, 8), 4);
  assert.equal(resolvePageInput("#1", labels, 8), 1);
  assert.equal(resolvePageInput("8", labels, 8), 8);
  assert.equal(resolvePageInput("9", labels, 8), null);
  assert.equal(resolvePageInput("abc", null, 8), null);
});

test("two-page view keeps the cover alone and needs a wide screen", () => {
  assert.deepEqual(buildRows(5, 2), [[1], [2, 3], [4, 5]]);
  assert.deepEqual(buildRows(4, 2), [[1], [2, 3], [4]]);
  assert.deepEqual(buildRows(2, 1), [[1], [2]]);
  assert.equal(columnsFor("auto", 669, 900), 1);
  assert.equal(columnsFor("auto", 951, 560), 2);
  assert.equal(columnsFor("auto", 678, 350), 1);
  assert.equal(columnsFor("2", 466, 560), 1);
  assert.equal(columnsFor("1", 1440, 800), 1);
});

test("view settings are clamped and default to continuous fit-width", () => {
  assert.deepEqual(normalizePdfView(null), { flow: "scroll", fit: "width", spread: "auto", zoom: 1, paper: "paper" });
  assert.equal(normalizePdfView({ paper: "neon" }).paper, "paper");
  assert.equal(normalizePdfView({ zoom: 99 }).zoom, 4);
  assert.equal(normalizePdfView({ zoom: -1 }).zoom, 1);
  assert.equal(normalizePdfView({ flow: "x", fit: "y", spread: 2 }).flow, "scroll");
});

const index = buildTextIndex([
  item("The path to the pond was “quiet.” Gardener’s ", false),
  item("notes list quiet, calm, water-", true),
  item("fall,", false), item(" ", false), item("shaded", true),
  item("and green.", false),
  { type: "beginMarkedContent" }
]);

test("page text joins lines, mends hyphenated words and keeps raw offsets", () => {
  assert.match(index.text, /water-fall, shaded and green\.$/);
  assert.equal(index.starts.length, 6);
  for (let i = 0; i < index.text.length; i++) {
    if (index.text[i] !== " ") assert.equal(index.raw[index.map[i]], index.text[i]);
  }
});

test("search ignores case and curly quotes and returns raw ranges", () => {
  const matches = findInIndex(index, "gardener's");
  assert.equal(matches.length, 1);
  assert.equal(index.raw.slice(matches[0].start, matches[0].end), "Gardener’s");
  assert.equal(findInIndex(index, "QUIET").length, 2);
  assert.equal(findInIndex(index, "QUIET", 1).length, 1);
  assert.equal(findInIndex(index, "   ").length, 0);
  assert.equal(findInIndex(index, "shaded and").length, 1);
});

test("search finds a word split across two lines, also with an empty line-end item", () => {
  const split = buildTextIndex([item("calm, water-"), item("", true), item("fall and well-known "), item("a - ", true), item("b")]);
  assert.match(split.text, /water-fall and well-known a - b$/);
  const [match] = findInIndex(split, "waterfall");
  assert.equal(quoteForRange(split, match.start, match.end).exact, "water-fall");
  assert.equal(findInIndex(split, "water-fall").length, 1);
  assert.equal(findInIndex(split, "well-known").length, 1);
  assert.equal(findInIndex(split, "a").length, findInIndex(split, "a", 99).length);
});

test("quotes carry surrounding context and survive a range round-trip", () => {
  const [match] = findInIndex(index, "shaded and");
  const quote = quoteForRange(index, match.start, match.end);
  assert.equal(quote.exact, "shaded and");
  assert.match(quote.prefix, /water-fall,$/);
  assert.match(quote.suffix, /^green/);
  const segments = segmentsForRange(index.starts, index.raw.length, match.start, match.end);
  assert.equal(
    segments.map(part => index.raw.slice(index.starts[part.item] + part.from, index.starts[part.item] + part.to)).join(""),
    index.raw.slice(match.start, match.end)
  );
});

test("a page belongs to the nearest outline entry at or before it", () => {
  const outline = [{ label: "Cover", page: 1 }, { label: "Lesson", page: 6 }, { label: "Part", page: 6 }, { label: "Review", page: 24 }];
  assert.equal(chapterForPage(outline, 1), "Cover");
  assert.equal(chapterForPage(outline, 23), "Part");
  assert.equal(chapterForPage(outline, 24), "Review");
  assert.equal(chapterForPage([], 3), "");
});

test("backups with PDF books and highlights validate without a schema change", () => {
  const payload = {
    format: "petal-reader-backup", schemaVersion: 2,
    data: {
      books: [{ id: "b1", title: "Words", author: "A", format: "pdf", pageCount: 120, hasTextLayer: true }],
      readingStates: [{ bookId: "b1", locator: { cfi: "pdf:6@0.0000" }, progression: .03 }],
      readingSessions: [], bookmarks: [], vocabulary: [],
      annotations: [{ id: "a1", bookId: "b1", kind: "highlight", locator: { cfiRange: "pdf:6:0-7", pageLabel: "1" } }],
      preferences: normalizeReaderPreferences({})
    }
  };
  assert.equal(validateBackup(payload), true);
  assert.equal(payload.data.books[0].format, "pdf");
});

test("PDF locators stay out of the journal", () => {
  const record = artifactToJournalRecord("annotations", {
    id: "a1", kind: "highlight", createdAt: "2026-11-30T10:00:00Z", updatedAt: "2026-11-30T10:00:00Z",
    quote: "abandon", locator: { cfiRange: "pdf:6:0-7", chapterLabel: "LESSON 1", progression: .03 }
  }, { id: "b1", title: "Words" });
  assert.equal(JSON.stringify(record).includes("pdf:6"), false);
});

test("PDF.js ships with the app, is cached for offline use and is allowed by the CSP", async () => {
  const [sw, html, engine] = await Promise.all([
    read("service-worker.js"), read("index.html"), read("assets/js/pdf-engine.js")
  ]);
  const listed = [...sw.matchAll(/"\.\/(vendor\/pdfjs\/[^"]+)"/g)].map(match => match[1]);
  assert.ok(listed.includes("vendor/pdfjs/pdf.min.mjs"));
  assert.ok(listed.includes("vendor/pdfjs/pdf.worker.min.mjs"));
  await Promise.all(listed.map(path => access(new URL(path, root))));
  await access(new URL("vendor/pdfjs/cmaps/UniKS-UCS2-H.bcmap", root));
  await access(new URL("licenses/pdfjs-Apache-2.0.txt", root));
  assert.match(html, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(html, /accept="\.epub,\.pdf,application\/epub\+zip,application\/pdf"/);
  assert.doesNotMatch(engine, /https?:\/\//);
});

test("a restore revives the records of a deleted book, not single deletions", () => {
  const gone = { id: "a1", bookId: "b1", deletedAt: "2026-11-30T10:00:00Z" };
  const kept = { id: "a1", bookId: "b1" };
  assert.equal(revives(kept, gone, "annotations", new Set(["b1"])), true);
  assert.equal(revives(kept, gone, "annotations", new Set()), false);
  assert.equal(revives({ id: "b1" }, { id: "b1", deletedAt: gone.deletedAt }, "books", new Set(["b1"])), true);
  assert.equal(revives(gone, gone, "annotations", new Set(["b1"])), false);
});

test("exporting one book as Markdown does not count as a backup", async () => {
  const source = await read("assets/js/backup.js");
  assert.doesNotMatch(source.slice(source.indexOf("export async function exportBookMarkdown")), /lastSuccessfulBackupAt/);
});
