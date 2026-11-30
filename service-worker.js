const VERSION = "petal-reader-v1.0.0-2026.11.30-pdfbooks1";
// Character maps fetched on demand are tied to the PDF.js version, not to the app
// build, so an app update keeps them available offline. Rename with vendor/pdfjs.
const PDF_ASSETS = "petal-reader-pdfjs-6.2.108";
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./assets/css/app.css",
  "./assets/js/app.js",
  "./assets/js/db.js",
  "./assets/js/journal.js",
  "./assets/js/journal-record.js",
  "./assets/js/fonts.js",
  "./assets/js/reader-engine.js",
  "./assets/js/reader-colors.js",
  "./assets/js/pdf-engine.js",
  "./assets/js/pdf-core.js",
  "./assets/js/dictionary.js",
  "./assets/js/backup.js",
  "./assets/js/icons.js",
  "./assets/js/version.js",
  "./assets/js/hash-worker.js",
  "../shared/v1/sync.js",
  "../shared/v2/journal.js",
  "./assets/images/empty-library.png",
  // secret-garden-cover.png is deliberately NOT precached: it is only ever shown in
  // demo mode (?demo / #demo), so every real install would download it for nothing.
  // The fetch handler still caches it on demand if demo mode is opened.
  "./assets/icons/icon-180.png",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  // Keep in sync with BUNDLED_FONT_FACES in assets/js/fonts.js.
  "./assets/fonts/Lexend-Variable.woff2",
  "./assets/fonts/AtkinsonHyperlegible-Regular.ttf",
  "./assets/fonts/AtkinsonHyperlegible-Bold.ttf",
  "./vendor/foliate-js/view.js",
  "./vendor/foliate-js/epub.js",
  "./vendor/foliate-js/epubcfi.js",
  "./vendor/foliate-js/footnotes.js",
  "./vendor/foliate-js/overlayer.js",
  "./vendor/foliate-js/paginator.js",
  "./vendor/foliate-js/progress.js",
  "./vendor/foliate-js/search.js",
  "./vendor/foliate-js/text-walker.js",
  "./vendor/foliate-js/vendor/zip.js",
  "./vendor/pdfjs/pdf.min.mjs",
  "./vendor/pdfjs/pdf.worker.min.mjs"
];

// Font files that may not be present yet. cache.addAll() rejects the whole
// install if any single entry 404s, so these are cached individually and a
// missing file simply falls back to the next font in the CSS stack.
const OPTIONAL_SHELL = [
  "./assets/fonts/OpenDyslexic-Regular.woff2",
  "./assets/fonts/OpenDyslexic-Bold.woff2",
  "./assets/fonts/ComicNeue-Regular.woff2",
  "./assets/fonts/ComicNeue-Bold.woff2",
  // PDF.js decoders for scanned pages and the substitutes for fonts a PDF does
  // not embed. Character maps (CJK) are cached the first time a file needs them.
  "./vendor/pdfjs/wasm/jbig2.wasm",
  "./vendor/pdfjs/wasm/openjpeg.wasm",
  "./vendor/pdfjs/wasm/qcms_bg.wasm",
  "./vendor/pdfjs/wasm/jbig2_nowasm_fallback.js",
  "./vendor/pdfjs/wasm/openjpeg_nowasm_fallback.js",
  "./vendor/pdfjs/iccs/CGATS001Compat-v2-micro.icc",
  "./vendor/pdfjs/standard_fonts/FoxitDingbats.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitFixed.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitFixedBold.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitFixedBoldItalic.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitFixedItalic.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitSerif.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitSerifBold.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitSerifBoldItalic.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitSerifItalic.pfb",
  "./vendor/pdfjs/standard_fonts/FoxitSymbol.pfb",
  "./vendor/pdfjs/standard_fonts/LiberationSans-Bold.ttf",
  "./vendor/pdfjs/standard_fonts/LiberationSans-BoldItalic.ttf",
  "./vendor/pdfjs/standard_fonts/LiberationSans-Italic.ttf",
  "./vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf"
];

// cache: 'reload' bypasses the browser's own HTTP cache — without it, a
// recently-visited asset can still be HTTP-cache-fresh and get copied
// straight into the new versioned cache unchanged, silently defeating a
// VERSION bump.
async function fillShell(cache) {
  await Promise.all(SHELL.map(async (url) => {
    const response = await fetch(new Request(url, { cache: "reload" }));
    if (!response.ok) throw new Error(`Could not cache ${url}: ${response.status}`);
    await cache.put(url, response);
  }));
  await Promise.all(OPTIONAL_SHELL.map(url => fetch(new Request(url, { cache: "reload" }))
    .then(response => (response.ok ? cache.put(url, response) : null))
    .catch(() => {})));
}

self.addEventListener("install", event => {
  event.waitUntil(caches.open(VERSION).then(fillShell));
});

// Old-cache cleanup belongs here, not in a message from the page. Earlier versions
// posted CLEAN_OLD_CACHES right after register(), which reaches the OUTGOING worker
// — it then deletes every cache that is not its own VERSION, including the one this
// version is filling at that same moment. Doing it in activate() runs after install
// has finished and after the old worker is gone, so there is nothing to race with.
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // Repairs an install whose cache was dropped by that race on an earlier upgrade.
    if ((await cache.keys()).length < SHELL.length) await fillShell(cache).catch(() => {});

    const keys = await caches.keys();
    await Promise.all(
      keys.filter(key => key.startsWith("petal-reader-") && key !== VERSION && key !== PDF_ASSETS)
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes("/dictionary/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request).catch(() => caches.match("./index.html")))
    );
  } else if (url.pathname.includes("/vendor/pdfjs/cmaps/")) {
    // Keep whatever a PDF needed (for example a character map) for offline use.
    event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(PDF_ASSETS).then(cache => cache.put(request, copy)).catch(() => {}));
      }
      return response;
    })));
  } else {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
  }
});
