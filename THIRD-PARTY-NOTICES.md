# Third-Party Notices

Folio OCR Workspace source code is distributed under the MIT License. The application can load the following independently licensed runtime projects from jsDelivr when their features are used:

| Project | Pinned version | Role | Upstream license |
|---|---:|---|---|
| Tesseract.js | 7.0.0 | Browser OCR | Apache-2.0 |
| PDF.js / `pdfjs-dist` | 6.2.108 | Browser PDF rendering | Apache-2.0 |

Runtime URLs and versions are defined in `web/core/runtime.js`.

Optional native OCR uses a separately installed Tesseract executable and language data. Those components are not bundled in this archive and retain their upstream licenses.

Biodiversity Heritage Library images, books, OCR, bibliographic data, and rights statements are not bundled as third-party application code. Each retrieved item can have its own public-domain, copyright, or license status. Folio preserves supplied source and rights metadata but does not grant reuse rights.

Upstream project locations:

- https://github.com/naptha/tesseract.js
- https://github.com/mozilla/pdf.js
- https://github.com/tesseract-ocr/tesseract
- https://www.biodiversitylibrary.org/
