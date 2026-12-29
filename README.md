# Document OCR Workspace

**Application** · Source under review

Review scanned pages and OCR output with browser-based and optional native recognition tools.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Notices](THIRD-PARTY-NOTICES.md)

## Try a small example

Start with [`web/core/runtime.js`](web/core/runtime.js).

Inspect the pinned runtime URLs first. Compare a synthetic scan with its known text. Browser downloads, native OCR and requests to external libraries have separate data paths.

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
