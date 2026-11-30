# Third-party notices

## foliate-js

- Upstream: `johnfactotum/foliate-js`
- Pinned commit: `78914aef4466eb960965702401634c2cb348e9b1`
- License: MIT
- Local patches:
  - paginator swipe handlers require an explicit `swipe` attribute
  - transient iframe teardown during rapid layout changes skips styling a missing document element
- Files: `vendor/foliate-js/`
- License copy: `licenses/foliate-js-MIT.txt`

## zip.js

- Upstream: `gildas-lormeau/zip.js`
- Used through foliate-js vendored `vendor/foliate-js/vendor/zip.js`
- License: BSD-3-Clause
- License copy: `licenses/zipjs-BSD-3-Clause.txt`

## PDF.js

- Upstream: `mozilla/pdf.js` (`pdfjs-dist` 6.2.108)
- License: Apache-2.0
- Files: `vendor/pdfjs/` (unmodified; the sandbox that runs a PDF's own scripts is not shipped)
- License copy: `licenses/pdfjs-Apache-2.0.txt`
- Bundled data with their own licenses beside them: `standard_fonts/` (Foxit, Liberation), `wasm/` (OpenJPEG, JBIG2, qcms), `iccs/`
- The text layer styles in `assets/css/app.css` are trimmed from PDF.js `web/pdf_viewer.css`.

## Open English WordNet 2025

- Dataset commit: `dc343f2683279ecbb13fab4e2fd778d7b162d287`
- Generated local chunks: `dictionary/oewn-2025-dc343f2/`
- Dataset notice: CC BY 4.0 and WordNet license terms
- License copies:
  - `licenses/open-english-wordnet-CC-BY-4.0.md`
  - `licenses/wordnet-license.txt`

## Fonts

- Lexend: SIL Open Font License 1.1
- Atkinson Hyperlegible: SIL Open Font License 1.1
- OpenDyslexic: SIL Open Font License 1.1
- Comic Neue: SIL Open Font License 1.1
- License copies:
  - `licenses/Lexend-OFL.txt`
  - `licenses/AtkinsonHyperlegible-OFL.txt`
  - `licenses/OpenDyslexic-OFL.txt`
  - `licenses/ComicNeue-OFL.txt`

Georgia와 Verdana는 iOS·macOS·Windows에 기본 탑재된 시스템 폰트로, 번들하지 않고 이름으로만 지정합니다.

Literata는 v1.1.0에서 제거되었습니다 (폰트 목록에서 빠져 사용처가 없어짐).

모든 라이선스 파일은 저장소의 `licenses/`에 포함됩니다.
