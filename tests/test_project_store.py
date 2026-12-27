import json
import os
import subprocess
import sys
import time
from unittest import mock
import tempfile
import unittest
from pathlib import Path

from folio_project_store import FilesystemProjectStore, ProjectFormatError, ProjectStoreLimits, member_token, ProjectConflictError, ProjectLockedError, default_projects_root


PNG = "data:image/png;base64,AA=="
DERIVED = "data:image/png;base64,AQ=="


def sample_project(page_count=2):
    pages = []
    for index in range(page_count):
        pages.append({
            "id": f"page-{index + 1}",
            "label": f"Page {index + 1}",
            "source": {"kind": "image", "fileName": f"page-{index + 1}.png"},
            "image": {
                "originalDataUrl": PNG,
                "processedDataUrl": DERIVED,
                "width": 100,
                "height": 200,
                "processedWidth": 100,
                "processedHeight": 200,
                "processedRotation": 0,
            },
            "regions": [{
                "id": f"region-{index + 1}", "order": 1, "type": "paragraph",
                "text": f"Text {index + 1}", "bbox": {"x": 1, "y": 2, "w": 30, "h": 10},
                "geometryProvenance": "ocr", "alternatives": [], "evidenceRunIds": [f"run-{index + 1}"],
            }],
            "canonicalRevisions": [],
            "ocrRuns": [{
                "id": f"run-{index + 1}", "engine": "fixture", "engineVersion": "1",
                "origin": "local", "languages": ["eng"], "pageSegmentationMode": "3",
                "text": f"Text {index + 1}", "regions": [], "preprocessing": {},
            }],
            "rawOcr": {"runId": f"run-{index + 1}", "text": f"Text {index + 1}"},
            "bhlOcrText": "", "bhlNames": [], "notes": "",
        })
    return {
        "schemaVersion": 2,
        "id": "project-volume-test",
        "title": "Volume test",
        "createdAt": "2026-09-08T00:00:00Z",
        "updatedAt": "2026-09-08T00:01:00Z",
        "settings": {"languages": ["eng"]},
        "metadata": {"description": "fixture"},
        "pages": pages,
    }


class FilesystemProjectStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = FilesystemProjectStore(self.root)

    def project_dir(self):
        return self.store._project_dir("project-volume-test")

    def test_project_is_decomposed_and_round_trips_without_absolute_paths(self):
        source = sample_project()
        summary = self.store.save_project(source)
        self.assertEqual(summary["pages"], 2)
        project_dir = self.project_dir()
        manifest = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
        self.assertNotIn("pages", manifest)
        self.assertEqual(manifest["storage"]["backend"], "filesystem")
        self.assertEqual(len(manifest["pageRefs"]), 2)
        self.assertFalse(any(str(self.root) in json.dumps(item) for item in manifest["pageRefs"]))

        page_record = json.loads((project_dir / self.store.load_manifest(source["id"])["pageRefs"][0]["path"]).read_text(encoding="utf-8"))
        self.assertNotIn("originalDataUrl", page_record["image"])
        self.assertNotIn("processedDataUrl", page_record["image"])
        self.assertTrue(page_record["image"]["originalAsset"]["path"].startswith("sources/"))
        self.assertTrue(page_record["image"]["processedAsset"]["path"].startswith("derived/"))
        self.assertNotIn("ocrRuns", page_record)
        self.assertEqual(page_record["ocrRunRefs"][0]["path"], f"evidence/{member_token('page-1')}/{member_token('run-1')}.json")
        self.assertTrue((project_dir / page_record["ocrRunRefs"][0]["path"]).is_file())

        loaded = self.store.load_project(source["id"])
        self.assertEqual(loaded, source)

    def test_ocr_engine_runtime_calibration_and_job_metadata_round_trip(self):
        source = sample_project(1)
        source["settings"].update({
            "ocrEngine": "browser",
            "ocrEngines": ["browser", "kraken"],
            "ocrCalibration": {
                "browser": {"scale": 1.0, "offset": 0, "minimum": 0, "maximum": 100},
                "kraken": {"scale": 0.95, "offset": 2, "minimum": 0, "maximum": 100},
            },
        })
        run = source["pages"][0]["ocrRuns"][0]
        run.update({
            "engineId": "kraken-local",
            "engineFamily": "kraken",
            "execution": "local-server",
            "models": ["catmus-print@sha256:fixture"],
            "runtime": {"name": "kraken", "version": "6.0.2", "source": "local-executable", "integrity": ""},
            "capabilities": {
                "progress": True, "cancellation": False, "layout": True, "confidence": True,
                "persistentSession": False, "languages": [], "segmentationModes": [], "models": ["catmus-print@sha256:fixture"],
            },
            "jobIdentity": "ocrjob:" + ("a" * 64),
        })
        self.store.save_project(source)
        loaded = self.store.load_project(source["id"])
        self.assertEqual(loaded, source)
        stored_run = loaded["pages"][0]["ocrRuns"][0]
        self.assertEqual(stored_run["engineId"], "kraken-local")
        self.assertEqual(stored_run["models"], ["catmus-print@sha256:fixture"])
        self.assertEqual(stored_run["jobIdentity"], "ocrjob:" + ("a" * 64))
        self.assertEqual(loaded["settings"]["ocrCalibration"]["kraken"]["offset"], 2)

    def test_content_addressed_assets_are_deduplicated_across_pages(self):
        self.store.save_project(sample_project(5))
        project_dir = self.project_dir()
        self.assertEqual(len(list((project_dir / "sources").glob("*"))), 1)
        self.assertEqual(len(list((project_dir / "derived").glob("*"))), 1)

    def test_checksum_tampering_is_detected(self):
        source = sample_project(1)
        self.store.save_project(source)
        project_dir = self.project_dir()
        page_record = json.loads((project_dir / self.store.load_manifest(source["id"])["pageRefs"][0]["path"]).read_text(encoding="utf-8"))
        asset_path = project_dir / page_record["image"]["originalAsset"]["path"]
        asset_path.write_bytes(b"tampered")
        with self.assertRaisesRegex(ProjectFormatError, "checksum"):
            self.store.load_project(source["id"])

    def test_manifest_traversal_is_rejected(self):
        source = sample_project(1)
        self.store.save_project(source)
        manifest_path = self.project_dir() / "project.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["pageRefs"][0]["path"] = "../escape.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ProjectFormatError, "unsafe relative path"):
            self.store.load_project(source["id"])

    def test_incomplete_job_and_temporary_member_are_recoverable_metadata(self):
        source = sample_project(1)
        self.store.save_project(source)
        job = self.store.save_job(source["id"], {
            "id": "job-1", "kind": "image-import", "state": "running",
            "cursor": 3, "completed": ["page-1"], "failed": []
        })
        self.assertEqual(job["schemaVersion"], 1)
        self.assertEqual(self.store.load_job(source["id"], "job-1")["cursor"], 3)
        stray = self.project_dir() / "recovery" / "interrupted.tmp"
        stray.parent.mkdir(parents=True, exist_ok=True)
        stray.write_text("partial", encoding="utf-8")
        scan = self.store.recovery_scan(source["id"])
        self.assertEqual(scan["temporaryMembers"], ["recovery/interrupted.tmp"])
        self.assertEqual([item["id"] for item in scan["incompleteJobs"]], ["job-1"])

    def test_completed_jobs_are_not_reported_as_incomplete(self):
        source = sample_project(1)
        self.store.save_project(source)
        self.store.save_job(source["id"], {"id": "job-done", "state": "completed"})
        self.assertEqual(self.store.recovery_scan(source["id"])["incompleteJobs"], [])

    def test_bounds_reject_oversized_page_and_job_counts(self):
        store = FilesystemProjectStore(self.root / "bounded", ProjectStoreLimits(max_pages=1, max_jobs=1))
        with self.assertRaisesRegex(ProjectFormatError, "page count"):
            store.save_project(sample_project(2))
        source = sample_project(1)
        store.save_project(source)
        store.save_job(source["id"], {"id": "job-1", "state": "running"})
        with self.assertRaisesRegex(ProjectFormatError, "too many"):
            store.save_job(source["id"], {"id": "job-2", "state": "running"})

    def test_job_item_bound_is_independent_from_page_bound(self):
        store = FilesystemProjectStore(self.root / "job-bound", ProjectStoreLimits(max_pages=1, max_job_items=3))
        source = sample_project(1)
        store.save_project(source)
        valid = {
            "id": "job-three", "kind": "ocr", "state": "paused", "cursor": 0,
            "sources": [{"identity": f"item-{index}"} for index in range(3)],
            "completed": [], "failed": [], "config": {"concurrency": 1, "chunkSize": 1},
        }
        store.save_job(source["id"], valid)
        oversized = {**valid, "id": "job-four", "sources": [{"identity": f"item-{index}"} for index in range(4)]}
        with self.assertRaisesRegex(ProjectFormatError, "checkpoint count"):
            store.save_job(source["id"], oversized)

    def test_stray_unreferenced_members_do_not_change_committed_project(self):
        source = sample_project(1)
        self.store.save_project(source)
        stray = self.project_dir() / "pages" / "orphan.json"
        stray.write_text('{"partial": true}', encoding="utf-8")
        self.assertEqual(self.store.load_project(source["id"]), source)


if __name__ == "__main__":
    unittest.main()


class IncrementalStoreTests(unittest.TestCase):
    setUp = FilesystemProjectStoreTests.setUp
    project_dir = FilesystemProjectStoreTests.project_dir

    def test_logical_ids_use_windows_safe_case_sensitive_tokens(self):
        source = sample_project(1)
        source["id"] = "CON:volume."
        source["pages"][0]["id"] = "page:CON."
        source["pages"][0]["ocrRuns"][0]["id"] = "run:NUL."
        self.store.save_project(source)
        self.assertEqual(self.store.load_project(source["id"]), source)
        job = {"id": "job:PRN.", "state": "paused"}
        self.store.save_job(source["id"], job)
        self.assertEqual(self.store.load_job(source["id"], job["id"])["id"], job["id"])
        self.assertNotEqual(member_token("A"), member_token("a"))
        for invalid in (" padded", "padded ", 123, None):
            with self.assertRaises(ProjectFormatError):
                member_token(invalid)
        self.assertFalse(any(":" in p.name for p in self.root.rglob("*")))

    def test_page_evidence_and_job_json_have_independent_smaller_limit(self):
        self.store.limits = ProjectStoreLimits(max_json_bytes=4096, max_asset_bytes=100_000)
        source = sample_project(1)
        self.store.save_project(source)
        for field in ("notes", "run"):
            page = json.loads(json.dumps(source["pages"][0]))
            if field == "run":
                page["ocrRuns"].append({"id": "new-run", "text": "x" * 5000})
            else:
                page["notes"] = "x" * 5000
            with self.assertRaisesRegex(ProjectFormatError, "limit"):
                self.store.commit_page(source["id"], page)
        with self.assertRaisesRegex(ProjectFormatError, "limit"):
            self.store.save_job(source["id"], {"id": "big-job", "state": "paused", "notes": "x" * 5000})
        self.assertEqual(self.store.load_project(source["id"]), source)

    def test_manifest_failure_keeps_old_page_and_other_pages_byte_identical(self):
        source = sample_project(3)
        self.store.save_project(source)
        original = self.store.load_manifest(source["id"])
        directory = self.store._project_dir(source["id"])
        before = {ref["path"]: (directory / ref["path"]).read_bytes() for ref in original["pageRefs"]}
        page = self.store.load_page(source["id"], "page-1")
        page["notes"] = "pending correction"
        write = self.store._atomic_write_json
        def fail_manifest(path, value):
            if path.name == "project.json":
                raise OSError("simulated interruption")
            return write(path, value)
        with mock.patch.object(self.store, "_atomic_write_json", side_effect=fail_manifest):
            with self.assertRaises(OSError):
                self.store.commit_page(source["id"], page)
        self.assertEqual(self.store.load_project(source["id"]), source)
        self.assertTrue(self.store.recovery_scan(source["id"])["orphanMembers"])
        self.store.commit_page(source["id"], page)
        after = self.store.load_manifest(source["id"])
        self.assertEqual(after["pageRefs"][1:], original["pageRefs"][1:])
        for name, payload in before.items():
            self.assertEqual((directory / name).read_bytes(), payload)

    def test_process_death_before_manifest_commit_preserves_committed_work(self):
        source = sample_project(2)
        self.store.save_project(source)
        script = """
import os, sys
from pathlib import Path
from folio_project_store import FilesystemProjectStore
store = FilesystemProjectStore(sys.argv[1])
page = store.load_page('project-volume-test', 'page-1')
page['notes'] = 'interrupted correction'
page['image']['processedDataUrl'] = 'data:image/png;base64,Ag=='
page['ocrRuns'].append({'id': 'interrupted-run', 'text': 'orphan evidence'})
write = store._atomic_write_json
def interrupted(path, value):
    if path.name == 'project.json':
        os._exit(73)
    return write(path, value)
store._atomic_write_json = interrupted
store.commit_page('project-volume-test', page)
"""
        child = subprocess.run([sys.executable, '-c', script, str(self.root)],
                               cwd=Path(__file__).resolve().parents[1], check=False, timeout=30)
        self.assertEqual(child.returncode, 73)
        self.assertEqual(self.store.load_project(source['id']), source)
        scan = self.store.recovery_scan(source['id'])
        for folder in ('pages/', 'evidence/', 'derived/'):
            self.assertTrue(any(member.startswith(folder) for member in scan['orphanMembers']))
        lock = self.project_dir() / '.folio.lock'
        self.assertTrue(lock.exists())
        old = time.time() - self.store.limits.stale_lock_seconds - 10
        os.utime(lock, (old, old))
        self.assertTrue(self.store.recovery_scan(source['id'])['staleLock'])
        self.store.commit_page(source['id'], source['pages'][0])
        self.assertFalse(lock.exists())
        self.assertEqual(self.store.load_project(source['id'])['pages'], source['pages'])

    def test_evidence_source_and_stale_revisions_cannot_be_replaced(self):
        source = sample_project(1)
        self.store.save_project(source)
        for mutation in (lambda p: p["ocrRuns"][0].update(text="rewritten"),
                         lambda p: p.update(ocrRuns=[]),
                         lambda p: p["image"].update(originalDataUrl=DERIVED),
                         lambda p: p["source"].update(fileName="other.png")):
            page = json.loads(json.dumps(source["pages"][0]))
            mutation(page)
            with self.assertRaises(ProjectConflictError):
                self.store.commit_page(source["id"], page)
        with self.assertRaises(ProjectConflictError):
            self.store.commit_page(source["id"], source["pages"][0], expected_revision=0)
        self.assertEqual(self.store.load_project(source["id"]), source)

    def test_stale_lock_recovers_but_live_writer_is_never_stolen(self):
        source = sample_project(1)
        self.store.save_project(source)
        lock = self.project_dir() / ".folio.lock"
        lock.write_text("interrupted")
        old = time.time() - 3600
        os.utime(lock, (old, old))
        self.assertTrue(self.store.recovery_scan(source["id"])["staleLock"])
        self.store.commit_page(source["id"], source["pages"][0])
        lock.write_text(f"pid={os.getpid()}")
        os.utime(lock, (old, old))
        with self.assertRaises(ProjectLockedError):
            self.store.commit_page(source["id"], source["pages"][0])
        lock.unlink()

    def test_malformed_manifest_can_restore_previous_without_deleting_work(self):
        source = sample_project(1)
        self.store.save_project(source)
        page = source["pages"][0]
        page["notes"] = "new"
        self.store.commit_page(source["id"], page)
        (self.project_dir() / "project.json").write_text("broken")
        scan = self.store.recovery_scan(source["id"])
        self.assertFalse(scan["manifestValid"])
        self.assertTrue(scan["previousAvailable"])
        self.store.recover_previous(source["id"])
        self.assertEqual(self.store.load_page(source["id"], page["id"])["notes"], "")
        self.assertTrue(list((self.project_dir() / "recovery").glob("damaged-*.json")))
        self.assertTrue(self.store.recovery_scan(source["id"])["orphanMembers"])

    def test_duplicate_ids_source_replay_and_private_metadata_are_rejected(self):
        source = sample_project(1)
        self.store.save_project(source)
        duplicate = sample_project(1)
        duplicate["pages"].append(duplicate["pages"][0])
        with self.assertRaises(ProjectFormatError):
            self.store.save_project(duplicate)
        with self.assertRaises(ProjectConflictError):
            self.store.save_project(source, create_only=True)
        with self.assertRaises(ProjectFormatError):
            self.store.commit_metadata(source["id"], {"metadata": {"projectsRoot": "private"}}, None)

    def test_ingestion_checkpoint_schema_and_queue_bounds(self):
        source = sample_project(1)
        self.store.save_project(source)
        job = {"id": "job-1", "kind": "images", "state": "paused", "sources": [{"identity": "image:a", "sha256": "a" * 64}],
               "cursor": 0, "completed": [], "failed": [], "config": {"concurrency": 1, "chunkSize": 1}}
        self.store.save_job(source["id"], job)
        for mutate in (lambda j: j.update(cursor=2), lambda j: j["sources"].append(j["sources"][0]),
                       lambda j: j["sources"][0].update(sha256="bad"), lambda j: j["config"].update(concurrency=1000),
                       lambda j: j.update(completed=[{"identity": "unknown", "pageId": "page-1"}]),
                       lambda j: j.update(failed=[{"identity": "image:a", "retries": -1}])):
            invalid = json.loads(json.dumps(job))
            mutate(invalid)
            with self.assertRaises(ProjectFormatError):
                self.store.save_job(source["id"], invalid)
        self.assertEqual(self.store.load_job(source["id"], job["id"])["sources"], job["sources"])
        summary = self.store.list_jobs(source["id"])[0]
        self.assertEqual(summary["sourceCount"], 1)
        self.assertNotIn("sources", summary)
        self.assertNotIn("completed", summary)

    def test_sources_checkpoints_rebuild_and_deliberate_deletion(self):
        source = sample_project(1)
        self.store.save_project(source)
        ref = self.store.stage_source(source["id"], b"pdf-fixture", "application/pdf")
        self.assertEqual(self.store.read_source(source["id"], ref["sha256"]), b"pdf-fixture")
        self.assertTrue(self.store.checkpoint(source["id"])["checkpoint"])
        self.assertEqual(len(self.store.rebuild_index(source["id"])["pageRefs"]), 1)
        with self.assertRaises(ProjectFormatError):
            self.store.delete_project(source["id"], "wrong")
        self.store.delete_project(source["id"], source["id"])
        self.assertEqual(self.store.list_projects(), [])
        self.assertTrue(list(self.root.glob("*.folio-trash")))

    def test_symlink_members_are_rejected_when_platform_supports_them(self):
        source = sample_project(1)
        self.store.save_project(source)
        target = self.root / "outside"
        target.mkdir()
        link = self.project_dir() / "linked"
        try:
            link.symlink_to(target, target_is_directory=True)
        except OSError:
            # Mocking the link predicate still checks the rejection on restricted Windows hosts.
            with mock.patch("folio_project_store._is_link", side_effect=lambda p: p.name == "linked"):
                with self.assertRaises(ProjectFormatError):
                    self.store._resolve_relative(self.project_dir(), "linked/member.json", must_exist=False)
        else:
            with self.assertRaises(ProjectFormatError):
                self.store._resolve_relative(self.project_dir(), "linked/member.json", must_exist=False)
            link.unlink()

    def test_platform_root_defaults_never_enter_projects(self):
        with mock.patch("folio_project_store.sys.platform", "win32"), mock.patch.dict(os.environ, {"LOCALAPPDATA": str(self.root)}):
            self.assertEqual(default_projects_root(), self.root / "FolioOCR" / "Projects")
        with mock.patch("folio_project_store.sys.platform", "linux"), mock.patch.dict(os.environ, {"XDG_DATA_HOME": "relative"}):
            self.assertTrue(default_projects_root().is_absolute())


class CanonicalCompatibilityTests(unittest.TestCase):
    def test_browser_and_bhl_raw_ocr_metadata_round_trips(self):
        with tempfile.TemporaryDirectory() as root:
            store = FilesystemProjectStore(root)
            project = sample_project(1)
            project["pages"][0]["rawOcr"]["languages"] = "eng+lat"
            project["pages"][0]["ocrRuns"][0]["pageSegmentationMode"] = ""
            store.save_project(project)
            self.assertEqual(store.load_project(project["id"]), project)
            project["pages"][0]["rawOcr"]["languages"] = "eng;unsafe"
            with self.assertRaisesRegex(ProjectFormatError, "languages"):
                store.save_project(project)

    def test_summary_review_normalization_matches_canonical_queue(self):
        with tempfile.TemporaryDirectory() as root:
            store = FilesystemProjectStore(root)
            project = sample_project(1)
            region = project["pages"][0]["regions"][0]
            region.update(text="FOLIO: café", verified=True, alternatives=[{"status": "open", "text": "folio cafe\u0301"}])
            store.save_project(project)
            self.assertEqual(store.load_manifest(project["id"])["pageRefs"][0]["review"], 0)
            region["alternatives"][0]["text"] = "material difference"
            store.commit_page(project["id"], project["pages"][0])
            self.assertEqual(store.load_manifest(project["id"])["pageRefs"][0]["review"], 1)
