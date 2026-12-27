#!/usr/bin/env python3
"""Explicit 1,000-page filesystem-store acceptance smoke.

This is intentionally separate from the normal unit-test gate because it performs
thousands of durable filesystem writes. It uses one tiny deduplicated source
asset so the test measures project decomposition/indexing rather than disk
capacity.
"""

from __future__ import annotations

import argparse
import json
import tempfile
import time
import tracemalloc
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from folio_project_store import FilesystemProjectStore

PNG = "data:image/png;base64,AA=="


def build_project(page_count: int) -> dict:
    return {
        "schemaVersion": 2,
        "id": "project-volume-smoke",
        "title": "Synthetic 1,000-page volume",
        "createdAt": "2026-09-08T00:00:00Z",
        "updatedAt": "2026-09-08T00:00:00Z",
        "settings": {"languages": ["eng"]},
        "metadata": {"description": "generated volume smoke"},
        "pages": [
            {
                "id": f"page-{index + 1:06d}",
                "label": f"Page {index + 1}",
                "source": {"kind": "synthetic", "pageNumber": index + 1},
                "image": {
                    "originalDataUrl": PNG,
                    "processedDataUrl": "",
                    "width": 100,
                    "height": 140,
                    "processedWidth": 0,
                    "processedHeight": 0,
                    "processedRotation": 0,
                },
                "regions": [{
                    "id": f"region-{index + 1:06d}",
                    "order": 1,
                    "type": "paragraph",
                    "text": f"Synthetic page {index + 1}",
                    "rawText": f"Synthetic page {index + 1}",
                    "bbox": {"x": 5, "y": 5, "w": 90, "h": 20},
                    "geometryProvenance": "manual",
                    "alternatives": [],
                    "evidenceRunIds": [],
                }],
                "canonicalRevisions": [],
                "ocrRuns": [],
                "rawOcr": None,
                "bhlOcrText": "",
                "bhlNames": [],
                "notes": "",
            }
            for index in range(page_count)
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Folio's filesystem volume smoke.")
    parser.add_argument("--pages", type=int, default=1000)
    args = parser.parse_args()
    if args.pages < 1 or args.pages > 10_000:
        parser.error("--pages must be between 1 and 10000")

    with tempfile.TemporaryDirectory(prefix="folio-volume-") as temporary:
        root = Path(temporary)
        store = FilesystemProjectStore(root)
        project = build_project(args.pages)
        tracemalloc.start()
        started = time.perf_counter()
        summary = store.save_project(project)
        save_seconds = time.perf_counter() - started
        _current, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()

        project_dir = store._project_dir(project["id"])
        manifest = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
        page_files = list((project_dir / "pages").glob("*.json"))
        source_files = list((project_dir / "sources").glob("*"))
        if summary["pages"] != args.pages or len(manifest["pageRefs"]) != args.pages or len(page_files) != args.pages:
            raise SystemExit("FAIL: page index/file count mismatch")
        if len(source_files) != 1:
            raise SystemExit("FAIL: content-addressed source asset was not deduplicated")
        if len((project_dir / "project.json").read_bytes()) > 2 * 1024 * 1024:
            raise SystemExit("FAIL: project manifest became unexpectedly monolithic")

        first = store.load_project(project["id"])["pages"][0]
        if first["regions"][0]["text"] != "Synthetic page 1":
            raise SystemExit("FAIL: project reload mismatch")

        print(
            f"PASS: pages={args.pages} manifest_bytes={(project_dir / 'project.json').stat().st_size} "
            f"page_files={len(page_files)} source_assets={len(source_files)} "
            f"save_seconds={save_seconds:.2f} peak_python_mib={peak / 1024 / 1024:.1f}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
