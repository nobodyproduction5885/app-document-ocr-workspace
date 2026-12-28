# Document OCR Workspace · Current scope

Review scanned pages and OCR output with browser-based and optional native recognition tools.

Browser OCR and PDF rendering can load code from jsDelivr. Optional native OCR requires a separate Tesseract installation. Use a fictional scan for evaluation.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../web/core/runtime.js). Compare the observed result with the expected behavior before relying on it.

Use Python for the local server. Read [runtime and licensing notes](../THIRD-PARTY-NOTICES.md) before opening a sensitive scan.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`tests/batch.test.js`](../tests/batch.test.js)
- [`tests/capture-bridge.test.js`](../tests/capture-bridge.test.js)
- [`tests/core.test.js`](../tests/core.test.js)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
