#!/usr/bin/env python3
"""Print a compact, dependency-free Folio environment diagnostic."""

from __future__ import annotations

import json
import platform
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


def main() -> int:
    status = server.detect_native_tesseract(force=True)
    report = {
        "application": server.APP_NAME,
        "applicationRoot": str(ROOT),
        "python": sys.version.split()[0],
        "pythonSupported": sys.version_info >= (3, 10),
        "platform": platform.platform(),
        "webRootExists": (ROOT / "web" / "index.html").is_file(),
        "launchers": {
            "windowsBatch": (ROOT / "START-WINDOWS.bat").is_file(),
            "powershell": (ROOT / "Start-Folio.ps1").is_file(),
            "posix": (ROOT / "START-LINUX-MAC.sh").is_file(),
        },
        "node": shutil.which("node"),
        "nativeTesseract": {
            "available": status.available,
            "path": status.path,
            "version": status.version,
            "languageCount": len(status.languages),
            "sampleLanguages": list(status.languages[:24]),
            "error": status.error,
        },
        "defaultUrl": "http://127.0.0.1:4318/",
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["pythonSupported"] and report["webRootExists"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
