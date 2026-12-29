# Document OCR Workspace

Check a transcription against the original page, one region at a time. The workspace keeps the scan, reading order and editable text side by side.

**Nobody Production** · Travis William Jones · Application under review

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Notices](THIRD-PARTY-NOTICES.md) · [License](LICENSE)

![Folioâ€™s botanical sample with numbered page regions and matching transcription fields](docs/portfolio/preview.png)

*The bundled Flora Texana demo includes a prepared transcription and sample confidence scores. These scores illustrate the review process.*

## Review a page in the built-in demo

1. Run `python server.py` from the repository root and open the local workspace. Choose **Open structured demo**.
2. On **Page 37**, select region **2**. Compare the title on the page with **FLORA TEXANA** in the Document panel.
3. Switch to **Page 38** and compare the region count and confidence. Decide which page needs closer review before export.

Inspect the [sample page](web/assets/demo-page.svg) and [runtime loader](web/core/runtime.js) before testing recognition on a new document.

## Scope and data

Browser OCR and PDF rendering can load code from jsDelivr. Optional native OCR requires a separate Tesseract installation. Use a fictional scan for evaluation.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the full command list. Start in a clean checkout at the repository root.

```sh
npm run test:js
python -m unittest discover -s tests
```

Use Python for the local server. Read [runtime and licensing notes](THIRD-PARTY-NOTICES.md) before opening a sensitive scan.

The JavaScript and Python checks above cover separate parts of OCR. The `accept:multi-ocr` command expects a browser acceptance file absent from this checkout. Check each OCR engine with a synthetic page before processing private documents.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[MIT](LICENSE) applies to the original project material. Third-party components retain their own terms.
