#!/usr/bin/env python3
"""Run Folio's dependency-free local validation suite."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(command: list[str], label: str) -> None:
    print(f"\n==> {label}")
    print("    " + " ".join(command))
    completed = subprocess.run(command, cwd=ROOT, check=False)
    if completed.returncode:
        raise SystemExit(completed.returncode)


def main() -> int:
    node = shutil.which("node")
    if not node:
        print("Node.js 20 or newer is required to run JavaScript checks.", file=sys.stderr)
        return 2

    javascript_files = sorted((ROOT / "web").rglob("*.js")) + sorted((ROOT / "tests").glob("*.js")) + sorted((ROOT / "tools").glob("*.mjs"))
    for path in javascript_files:
        run([node, "--check", str(path.relative_to(ROOT))], f"JavaScript syntax: {path.relative_to(ROOT)}")

    run([node, "--test", "tests/*.test.js"], "JavaScript unit tests")
    run(
        [
            sys.executable, "-m", "compileall", "-q",
            "server.py", "folio_archive.py", "folio_project_store.py", "folio_project_api.py", "folio_kraken.py", "tools", "tests"
        ],
        "Python syntax",
    )
    run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"], "Python unit tests")
    print("\nAll Folio local checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
