"""Filesystem-backed Folio project persistence.

This module owns the durable project-directory format for volume-scale work. It
never serializes machine-specific absolute paths into Folio project data. A
project is rooted below one server-configured workspace root and is decomposed
into a small manifest, page records, content-addressed source/derived assets,
and immutable OCR evidence files.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import sys
import uuid
import unicodedata
import urllib.parse
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Iterator

STORE_SCHEMA_VERSION = 1
PAGE_SCHEMA_VERSION = 1
JOB_SCHEMA_VERSION = 1
SAFE_COMPONENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$")
DATA_URL_RE = re.compile(
    r"^data:image/(png|jpeg|jpg|webp|bmp|tiff|svg\+xml);base64,(.+)$",
    re.IGNORECASE | re.DOTALL,
)
MEDIA_EXTENSIONS = {
    "png": "png",
    "jpeg": "jpg",
    "jpg": "jpg",
    "webp": "webp",
    "bmp": "bmp",
    "tiff": "tiff",
    "svg+xml": "svg",
}
EXTENSION_MEDIA = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "bmp": "image/bmp",
    "tiff": "image/tiff",
    "svg": "image/svg+xml",
}


class ProjectStoreError(RuntimeError):
    """Base filesystem-project error safe to surface locally."""


class ProjectLockedError(ProjectStoreError):
    """Another writer currently owns a project directory."""


class ProjectFormatError(ProjectStoreError):
    """A project directory violated the bounded Folio storage contract."""


@dataclass(frozen=True)
class ProjectStoreLimits:
    max_pages: int = 10_000
    max_runs_per_page: int = 100
    max_json_bytes: int = 32 * 1024 * 1024
    max_asset_bytes: int = 160 * 1024 * 1024
    max_job_items: int = 40_000
    max_jobs: int = 500
    stale_lock_seconds: int = 30 * 60


def _json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")


def _sha256(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _safe_component(value: Any, label: str) -> str:
    if not isinstance(value, str) or not SAFE_COMPONENT_RE.fullmatch(value):
        raise ProjectFormatError(f"Invalid {label} identifier.")
    return value


def _decode_image_data_url(value: Any, maximum_bytes: int) -> tuple[str, str, bytes]:
    if not isinstance(value, str):
        raise ProjectFormatError("Embedded image data must be a base64 image data URL.")
    match = DATA_URL_RE.fullmatch(value)
    if not match:
        raise ProjectFormatError("Unsupported embedded image data URL.")
    if len(match.group(2)) > ((maximum_bytes + 2) // 3) * 4:
        raise ProjectFormatError("Embedded image exceeds the filesystem-project asset limit.")
    media_suffix = match.group(1).lower()
    try:
        payload = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ProjectFormatError("Embedded image data is not valid base64.") from exc
    if not payload or len(payload) > maximum_bytes:
        raise ProjectFormatError("Embedded image exceeds the filesystem-project asset limit.")
    extension = MEDIA_EXTENSIONS[media_suffix]
    media_type = "image/svg+xml" if media_suffix == "svg+xml" else f"image/{'jpeg' if media_suffix in {'jpg', 'jpeg'} else media_suffix}"
    return extension, media_type, payload


def member_token(value: Any, label: str = "member") -> str:
    """Logical IDs never become Windows device names, case collisions or ADS paths."""
    return hashlib.sha256(_safe_component(value, label).encode("utf-8")).hexdigest()


def default_projects_root() -> Path:
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "FolioOCR" / "Projects"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "FolioOCR" / "Projects"
    xdg = os.environ.get("XDG_DATA_HOME", "")
    base = Path(xdg) if xdg and Path(xdg).is_absolute() else Path.home() / ".local" / "share"
    return base / "folio-ocr-workspace" / "projects"


def _now() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


def _is_link(path: Path) -> bool:
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def _validate_portable(value: Any, depth: int = 0) -> None:
    # Transcription text remains unrestricted; private runtime metadata does not.
    if depth > 50:
        raise ProjectFormatError("Project nesting exceeds the configured limit.")
    if isinstance(value, dict):
        for key, entry in value.items():
            if str(key).lower() in {"projectsroot", "absolutepath", "localpath", "filesystempath", "apikey", "bhlapikey", "password", "token"}:
                raise ProjectFormatError("Project data contains private runtime metadata.")
            if key == "languages":
                languages = entry.split("+") if isinstance(entry, str) and entry else [] if entry == "" else entry
                if not isinstance(languages, list) or len(languages) > 8 or any(not isinstance(language, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,80}", language) for language in languages):
                    raise ProjectFormatError("Invalid OCR languages.")
            if key == "pageSegmentationMode" and entry != "" and str(entry) not in {str(i) for i in range(14)}:
                raise ProjectFormatError("Invalid page segmentation mode.")
            if key == "fileName" and isinstance(entry, str) and ("\\" in entry or "/" in entry or ":" in entry):
                raise ProjectFormatError("Source filenames must not contain machine paths.")
            if key == "originalUrl" and entry:
                url = urllib.parse.urlsplit(str(entry))
                if url.scheme not in {"http", "https"} or url.username or url.password or any(re.search(r"api.?key|token|secret|password", k, re.I) for k in urllib.parse.parse_qs(url.query)):
                    raise ProjectFormatError("Source URLs must not contain credentials or local paths.")
            _validate_portable(entry, depth + 1)
    elif isinstance(value, list):
        for entry in value:
            _validate_portable(entry, depth + 1)


def _comparable_text(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    text = re.sub("[\u00ad\u200b-\u200d\ufeff]", "", text)
    return " ".join("".join(char if unicodedata.category(char)[0] in "LN" else " " for char in text).split())


class ProjectConflictError(ProjectStoreError):
    """The caller must reopen or rescue its edits before replacing newer work."""


class FilesystemProjectStore:
    """Single-writer, manifest-last storage; committed members are never overwritten."""

    def __init__(self, root: str | os.PathLike[str], limits: ProjectStoreLimits | None = None) -> None:
        supplied = Path(root).expanduser().absolute()
        if any(_is_link(part) for part in [supplied, *supplied.parents]):
            raise ProjectFormatError("The projects root may not traverse symbolic links.")
        self.root = supplied.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.limits = limits or ProjectStoreLimits()
        self._locks = [threading.RLock() for _ in range(64)]

    def _thread_lock(self, project_id: str) -> threading.RLock:
        return self._locks[int(member_token(project_id)[:8], 16) % len(self._locks)]

    def _project_dir(self, project_id: Any) -> Path:
        logical = _safe_component(project_id, "project")
        path = self.root / f"{member_token(logical)}.folio"
        # Read portable directories written by the original connector foundation.
        if re.fullmatch(r"[A-Za-z0-9_-]{1,160}", logical):
            legacy = self.root / f"{logical}.folio"
            if legacy.exists() and not path.exists():
                path = legacy
        if _is_link(path):
            raise ProjectFormatError("Project directory may not be a symbolic link.")
        return path

    def _resolve_relative(self, project_dir: Path, relative: Any, *, must_exist: bool = True) -> Path:
        text = str(relative or "")
        parts = text.split("/")
        if not text or "\\" in text or ":" in text or any(part in {"", ".", ".."} for part in parts):
            raise ProjectFormatError("Project record contains an unsafe relative path.")
        if any(not re.fullmatch(r"[A-Za-z0-9_.-]+", part) or part.endswith((".", " ")) for part in parts):
            raise ProjectFormatError("Project record contains an unsafe relative path.")
        cursor = project_dir
        if _is_link(cursor):
            raise ProjectFormatError("Project directory may not be a symbolic link.")
        for part in parts:
            cursor = cursor / part
            if _is_link(cursor):
                raise ProjectFormatError("Project record may not traverse symbolic links.")
        if project_dir.resolve() not in cursor.resolve().parents:
            raise ProjectFormatError("Project member escaped its directory.")
        if must_exist and not cursor.is_file():
            raise ProjectFormatError("Required project member is missing.")
        return cursor

    def _read_bytes(self, path: Path, maximum: int) -> bytes:
        if _is_link(path):
            raise ProjectFormatError("Project member may not be a symbolic link.")
        size = path.stat().st_size
        if size <= 0 or size > maximum:
            raise ProjectFormatError("Project member is empty or oversized.")
        with path.open("rb") as handle:
            payload = handle.read(size + 1)
        if not payload or len(payload) > maximum:
            raise ProjectFormatError("Project member is empty or oversized.")
        return payload

    def _atomic_write_bytes(self, destination: Path, payload: bytes) -> None:
        maximum = self.limits.max_json_bytes if destination.suffix == ".json" else self.limits.max_asset_bytes
        if len(payload) > maximum:
            raise ProjectFormatError("Project member exceeds the configured limit.")
        if any(_is_link(part) for part in [destination, *destination.parents]):
            raise ProjectFormatError("Project write may not traverse symbolic links.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        # Keep staging names short even when the destination is a content hash.
        temp = destination.with_name(f".{uuid.uuid4().hex}.tmp")
        handle = temp.open("xb")  # Only clean up a file we created.
        try:
            with handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, destination)
            if os.name != "nt":
                descriptor = os.open(destination.parent, os.O_RDONLY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        finally:
            temp.unlink(missing_ok=True)

    def _atomic_write_json(self, destination: Path, value: Any) -> None:
        self._atomic_write_bytes(destination, _json_bytes(value))

    def _read_json(self, path: Path) -> Any:
        try:
            return json.loads(self._read_bytes(path, self.limits.max_json_bytes).decode("utf-8"),
                              parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        except (UnicodeDecodeError, ValueError) as exc:
            raise ProjectFormatError("Project JSON member is malformed.") from exc

    def _lock_is_stale(self, path: Path) -> bool:
        if _is_link(path):
            raise ProjectFormatError("Project lock may not be a symbolic link.")
        if time.time() - path.stat().st_mtime <= self.limits.stale_lock_seconds:
            return False
        if path.stat().st_size == 0:
            return True
        text = self._read_bytes(path, 1024).decode("ascii", errors="ignore")
        match = re.search(r"pid=(\d+)", text)
        if not match:
            return True
        pid = int(match.group(1))
        if pid == os.getpid():
            return False
        if os.name == "nt":
            import ctypes
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
            kernel.OpenProcess.restype = ctypes.c_void_p
            kernel.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            if not 0 < pid <= 0xffffffff:
                return True
            handle = kernel.OpenProcess(0x1000 | 0x100000, False, pid)
            if handle:
                try:
                    # Exited processes can retain handles; only a signaled process is dead.
                    return kernel.WaitForSingleObject(handle, 0) == 0
                finally:
                    kernel.CloseHandle(handle)
            return ctypes.get_last_error() == 87
        try:
            os.kill(pid, 0)
            return False
        except ProcessLookupError:
            return True
        except PermissionError:
            return False

    @contextmanager
    def _project_write_lock(self, project_id: str) -> Iterator[None]:
        with self._thread_lock(project_id):
            directory = self._project_dir(project_id)
            directory.mkdir(parents=True, exist_ok=True)
            lock = directory / ".folio.lock"
            if lock.exists() or _is_link(lock):
                if self._lock_is_stale(lock):
                    lock.unlink()
                else:
                    raise ProjectLockedError("The project is already open for writing.")
            try:
                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError as exc:
                raise ProjectLockedError("The project is already open for writing.") from exc
            try:
                os.write(fd, f"pid={os.getpid()}\ntime={time.time()}\n".encode("ascii"))
                os.fsync(fd)
            finally:
                os.close(fd)
            try:
                yield
            finally:
                lock.unlink(missing_ok=True)

    def _store_asset(self, directory: Path, kind: str, data_url: Any) -> dict | None:
        if not data_url:
            return None
        extension, media_type, payload = _decode_image_data_url(data_url, self.limits.max_asset_bytes)
        digest = _sha256(payload)
        relative = f"{kind}/{digest}.{extension}"
        destination = self._resolve_relative(directory, relative, must_exist=False)
        self._immutable_bytes(destination, payload, self.limits.max_asset_bytes)
        return {"path": relative, "sha256": digest, "mediaType": media_type, "bytes": str(len(payload))}

    def _immutable_bytes(self, destination: Path, payload: bytes, maximum: int) -> None:
        if len(payload) > maximum:
            raise ProjectFormatError("Project member exceeds the configured limit.")
        if destination.exists():
            if self._read_bytes(destination, maximum) != payload:
                raise ProjectConflictError("Immutable project evidence or asset differs from the saved member.")
        else:
            self._atomic_write_bytes(destination, payload)

    def _referenced_bytes(self, directory: Path, reference: Any, maximum: int) -> bytes:
        if not isinstance(reference, dict) or not re.fullmatch(r"[0-9a-f]{64}", str(reference.get("sha256", ""))):
            raise ProjectFormatError("Project member requires a checksum.")
        path = self._resolve_relative(directory, reference.get("path"))
        payload = self._read_bytes(path, maximum)
        if _sha256(payload) != reference["sha256"]:
            raise ProjectFormatError("Project member checksum mismatch.")
        return payload

    def _referenced_json(self, directory: Path, reference: dict) -> dict:
        try:
            value = json.loads(self._referenced_bytes(directory, reference, self.limits.max_json_bytes))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ProjectFormatError("Project JSON member is malformed.") from exc
        if not isinstance(value, dict):
            raise ProjectFormatError("Project JSON member must be an object.")
        return value

    def _load_asset(self, directory: Path, reference: dict | None) -> str:
        if not reference:
            return ""
        payload = self._referenced_bytes(directory, reference, self.limits.max_asset_bytes)
        media = reference.get("mediaType")
        if media not in EXTENSION_MEDIA.values():
            raise ProjectFormatError("Project asset has an unsupported media type.")
        return f"data:{media};base64,{base64.b64encode(payload).decode('ascii')}"

    def _stage_run(self, directory: Path, page_id: str, run: dict) -> dict:
        if not isinstance(run, dict):
            raise ProjectFormatError("OCR evidence must be an object.")
        _validate_portable(run)
        run_id = _safe_component(run.get("id"), "run")
        relative = f"evidence/{member_token(page_id)}/{member_token(run_id)}.json"
        payload = _json_bytes(run)
        self._immutable_bytes(self._resolve_relative(directory, relative, must_exist=False), payload, self.limits.max_json_bytes)
        return {"id": run_id, "path": relative, "sha256": _sha256(payload)}

    def _stage_page(self, directory: Path, source: dict, previous: dict | None = None) -> dict:
        if not isinstance(source, dict):
            raise ProjectFormatError("Page must be an object.")
        _validate_portable(source)
        page = json.loads(json.dumps(source, ensure_ascii=False, allow_nan=False))
        page_id = _safe_component(page.get("id"), "page")
        image = page.get("image")
        if not isinstance(image, dict) or not isinstance(page.get("regions"), list):
            raise ProjectFormatError("Page image and regions are required.")
        if len(page["regions"]) > 10000 or not isinstance(page.get("source", {}), dict):
            raise ProjectFormatError("Page regions or provenance are invalid or oversized.")
        revisions = page.get("canonicalRevisions", [])
        if not isinstance(revisions, list) or len(revisions) > 100:
            raise ProjectFormatError("Page canonical revision history is invalid or oversized.")
        old = self._referenced_json(directory, previous) if previous else None
        original = self._store_asset(directory, "sources", image.pop("originalDataUrl", ""))
        if old and old.get("source") != page.get("source"):
            raise ProjectConflictError("Source provenance is immutable.")
        if old and old["image"].get("originalAsset") != original:
            raise ProjectConflictError("Original source images are immutable.")
        image["originalAsset"] = original
        image["processedAsset"] = self._store_asset(directory, "derived", image.pop("processedDataUrl", ""))
        runs = page.pop("ocrRuns", [])
        if not isinstance(runs, list) or len(runs) > self.limits.max_runs_per_page:
            raise ProjectFormatError("Page evidence count is invalid or oversized.")
        refs = [self._stage_run(directory, page_id, run) for run in runs]
        if len({ref["id"] for ref in refs}) != len(refs):
            raise ProjectFormatError("Duplicate evidence identifier.")
        if old and any(not any(new["id"] == ref["id"] and new["sha256"] == ref["sha256"] for new in refs) for ref in old.get("ocrRunRefs", [])):
            raise ProjectConflictError("A page commit cannot erase prior OCR evidence.")
        page["ocrRunRefs"] = refs
        page["storageSchemaVersion"] = PAGE_SCHEMA_VERSION
        payload = _json_bytes(page)
        digest = _sha256(payload)
        relative = f"pages/{member_token(page_id)}-{digest}.json"
        self._immutable_bytes(self._resolve_relative(directory, relative, must_exist=False), payload, self.limits.max_json_bytes)
        regions = page["regions"]
        if any(not isinstance(region, dict) for region in regions):
            raise ProjectFormatError("Invalid region record.")
        # Every unverified region is already a review target regardless of threshold.
        review = sum(bool(not r.get("ignored") and (not r.get("verified") or not str(r.get("text", "")).strip()
                     or r.get("type") == "unknown" or any(a.get("status") == "open" and _comparable_text(a.get("text")) != _comparable_text(r.get("text"))
                     for a in r.get("alternatives", []) if isinstance(a, dict)))) for r in regions)
        return {"id": page_id, "label": str(page.get("label", ""))[:500], "path": relative, "sha256": digest,
                "regions": len(regions), "verified": sum(bool(r.get("verified")) for r in regions), "review": review,
                "ocrRuns": len(refs), "sourceIdentity": str(page.get("source", {}).get("importIdentity", ""))[:500]}

    def load_manifest(self, project_id: str) -> dict:
        directory = self._project_dir(project_id)
        manifest = self._read_json(self._resolve_relative(directory, "project.json"))
        if not isinstance(manifest, dict) or manifest.get("id") != project_id:
            raise ProjectFormatError("Project manifest identity is invalid.")
        if manifest.get("storage", {}).get("schemaVersion") != STORE_SCHEMA_VERSION:
            raise ProjectFormatError("Unsupported filesystem-project schema.")
        refs = manifest.get("pageRefs")
        if not isinstance(refs, list) or len(refs) > self.limits.max_pages:
            raise ProjectFormatError("Project page index is invalid or oversized.")
        seen = set()
        for ref in refs:
            if not isinstance(ref, dict):
                raise ProjectFormatError("Invalid page reference.")
            page_id = _safe_component(ref.get("id"), "page")
            if page_id in seen:
                raise ProjectFormatError("Duplicate page identifier.")
            seen.add(page_id)
            relative = str(ref.get("path", ""))
            if not re.fullmatch(r"pages/[A-Za-z0-9_.-]+[.]json", relative) or ".." in relative:
                raise ProjectFormatError("Project record contains an unsafe relative path.")
            if not re.fullmatch(r"[0-9a-f]{64}", str(ref.get("sha256", ""))):
                raise ProjectFormatError("Page reference requires a checksum.")
        _validate_portable(manifest)
        return manifest

    def _read_page(self, project_id: str, ref: dict) -> dict:
        directory = self._project_dir(project_id)
        page = self._referenced_json(directory, ref)
        if page.get("id") != ref["id"]:
            raise ProjectFormatError("Page identity mismatch.")
        image = page.get("image", {})
        image["originalDataUrl"] = self._load_asset(directory, image.pop("originalAsset", None))
        image["processedDataUrl"] = self._load_asset(directory, image.pop("processedAsset", None))
        refs = page.pop("ocrRunRefs", [])
        if not isinstance(refs, list) or len(refs) > self.limits.max_runs_per_page:
            raise ProjectFormatError("Page evidence index is invalid or oversized.")
        page["ocrRuns"] = [self._referenced_json(directory, ref) for ref in refs]
        if any(run.get("id") != ref.get("id") for run, ref in zip(page["ocrRuns"], refs)):
            raise ProjectFormatError("Evidence identity mismatch.")
        page.pop("storageSchemaVersion", None)
        return page

    def load_page(self, project_id: str, page_id: str) -> dict:
        _safe_component(page_id, "page")
        ref = next((ref for ref in self.load_manifest(project_id)["pageRefs"] if ref["id"] == page_id), None)
        if ref is None:
            raise ProjectFormatError("The page is not in the committed project.")
        return self._read_page(project_id, ref)

    @staticmethod
    def summary(manifest: dict) -> dict:
        return {"id": manifest["id"], "projectId": manifest["id"], "title": manifest.get("title", "Untitled transcription"),
                "updatedAt": manifest.get("updatedAt", ""), "pages": len(manifest["pageRefs"]),
                "ocrRuns": sum(ref.get("ocrRuns", 0) for ref in manifest["pageRefs"]), "backend": "filesystem"}

    def _commit_manifest(self, project_id: str, manifest: dict, previous: dict | None = None) -> dict:
        directory = self._project_dir(project_id)
        manifest["storage"] = {"backend": "filesystem", "schemaVersion": STORE_SCHEMA_VERSION,
                               "pageSchemaVersion": PAGE_SCHEMA_VERSION, "revision": (previous or {}).get("storage", {}).get("revision", 0) + 1}
        if len(_json_bytes(manifest)) > self.limits.max_json_bytes:
            raise ProjectFormatError("Project manifest exceeds the configured limit.")
        if previous:
            self._atomic_write_json(self._resolve_relative(directory, "recovery/previous.json", must_exist=False), previous)
        self._atomic_write_json(self._resolve_relative(directory, "project.json", must_exist=False), manifest)
        # Index is a rebuildable cache, never a second commit point.
        try:
            self._atomic_write_json(self._resolve_relative(directory, "indexes/summary.json", must_exist=False), self.summary(manifest))
        except OSError:
            pass
        return manifest

    def _check_revision(self, manifest: dict, expected: Any) -> None:
        if expected is not None and expected != manifest["storage"].get("revision", 0):
            raise ProjectConflictError("The project has newer committed changes. Export a rescue copy and reopen it.")

    def save_project(self, project: dict, *, create_only: bool = False) -> dict:
        if not isinstance(project, dict):
            raise ProjectFormatError("A Folio project object is required.")
        _validate_portable(project)
        project_id = _safe_component(project.get("id"), "project")
        if not isinstance(project.get("title", ""), str) or not isinstance(project.get("settings", {}), dict) or not isinstance(project.get("metadata", {}), dict):
            raise ProjectFormatError("Project metadata is invalid.")
        pages = project.get("pages")
        if not isinstance(pages, list) or len(pages) > self.limits.max_pages:
            raise ProjectFormatError("Project page count is invalid or oversized.")
        if len({_safe_component(page.get("id"), "page") for page in pages if isinstance(page, dict)}) != len(pages):
            raise ProjectFormatError("Duplicate or invalid page identifier.")
        with self._project_write_lock(project_id):
            directory = self._project_dir(project_id)
            previous = self.load_manifest(project_id) if (directory / "project.json").exists() else None
            if previous and create_only:
                raise ProjectConflictError("A project with this identity already exists.")
            old_refs = {ref["id"]: ref for ref in (previous or {}).get("pageRefs", [])}
            refs = [self._stage_page(directory, page, old_refs.get(page["id"])) for page in pages]
            manifest = {key: value for key, value in project.items() if key not in {"pages", "storage", "pageRefs"}}
            manifest["pageRefs"] = refs
            return self.summary(self._commit_manifest(project_id, manifest, previous))

    def create_project(self, metadata: dict) -> dict:
        self.save_project({**metadata, "pages": []}, create_only=True)
        return self.load_manifest(metadata["id"])

    def load_project(self, project_id: str) -> dict:
        manifest = self.load_manifest(project_id)
        project = {key: value for key, value in manifest.items() if key not in {"storage", "pageRefs"}}
        project["pages"] = [self._read_page(project_id, ref) for ref in manifest["pageRefs"]]
        return project

    def commit_page(self, project_id: str, page: dict, expected_revision: int | None = None) -> dict:
        with self._project_write_lock(project_id):
            previous = self.load_manifest(project_id)
            self._check_revision(previous, expected_revision)
            manifest = json.loads(json.dumps(previous))
            index = next((i for i, ref in enumerate(manifest["pageRefs"]) if ref["id"] == page.get("id")), None)
            if index is None and len(manifest["pageRefs"]) >= self.limits.max_pages:
                raise ProjectFormatError("Project page count exceeds the configured limit.")
            old = manifest["pageRefs"][index] if index is not None else None
            ref = self._stage_page(self._project_dir(project_id), page, old)
            identity = ref.get("sourceIdentity")
            duplicate = next((r for r in manifest["pageRefs"] if identity and r.get("sourceIdentity") == identity and r["id"] != ref["id"]), None)
            if duplicate:
                raise ProjectConflictError("This source is already committed to the project.")
            if index is None:
                manifest["pageRefs"].append(ref)
            else:
                manifest["pageRefs"][index] = ref
            manifest["updatedAt"] = _now()
            self._commit_manifest(project_id, manifest, previous)
            return {"pageRef": ref, "revision": manifest["storage"]["revision"], "updatedAt": manifest["updatedAt"]}

    def commit_metadata(self, project_id: str, metadata: dict, order: list | None, expected_revision: int | None = None) -> dict:
        if not isinstance(metadata, dict) or any(key in metadata and not isinstance(metadata[key], dict) for key in ("settings", "metadata")) or ("title" in metadata and not isinstance(metadata["title"], str)):
            raise ProjectFormatError("Project metadata is invalid.")
        _validate_portable(metadata)
        with self._project_write_lock(project_id):
            previous = self.load_manifest(project_id)
            self._check_revision(previous, expected_revision)
            manifest = json.loads(json.dumps(previous))
            for key in ("title", "settings", "metadata", "captureBridge"):
                if key in metadata:
                    manifest[key] = metadata[key]
            if order is not None:
                refs = {ref["id"]: ref for ref in manifest["pageRefs"]}
                if not isinstance(order, list) or len(order) != len(set(order)) or any(id not in refs for id in order):
                    raise ProjectFormatError("Page order must contain unique committed page identifiers.")
                manifest["pageRefs"] = [refs[id] for id in order]
            manifest["updatedAt"] = _now()
            return self._commit_manifest(project_id, manifest, previous)

    def write_evidence(self, project_id: str, page_id: str, run: dict) -> dict:
        with self._project_write_lock(project_id):
            self.load_manifest(project_id)
            return self._stage_run(self._project_dir(project_id), _safe_component(page_id, "page"), run)

    def list_projects(self) -> list[dict]:
        summaries = []
        for directory in sorted(self.root.glob("*.folio"))[:1000]:
            if _is_link(directory) or not directory.is_dir():
                continue
            try:
                raw = self._read_json(self._resolve_relative(directory, "project.json"))
                manifest = self.load_manifest(raw.get("id"))
                summary = self.summary(manifest)
                summary["incompleteJobs"] = sum(j.get("state") not in {"completed", "canceled"} for j in self.list_jobs(manifest["id"]))
                summary["recoveryRequired"] = False
                summaries.append(summary)
            except (OSError, ProjectStoreError, ValueError, AttributeError):
                recovery_id = ""
                try:
                    checkpoint = self._read_json(self._resolve_relative(directory, "recovery/previous.json"))
                    candidate = _safe_component(checkpoint.get("id"), "project")
                    if self._project_dir(candidate) == directory:
                        recovery_id = candidate
                except (OSError, ProjectStoreError, ValueError, AttributeError):
                    pass
                summaries.append({"id": recovery_id, "recoveryHandle": directory.name[:-6], "title": "Project needs recovery",
                                  "backend": "filesystem", "pages": 0, "recoveryRequired": True, "updatedAt": ""})
        return sorted(summaries, key=lambda item: str(item.get("updatedAt", "")), reverse=True)

    def save_job(self, project_id: str, job: dict) -> dict:
        if not isinstance(job, dict):
            raise ProjectFormatError("Ingestion job must be an object.")
        _validate_portable(job)
        job_id = _safe_component(job.get("id"), "job")
        if job.get("state") not in {"queued", "running", "paused", "failed", "completed", "canceled", "rolled-back"}:
            raise ProjectFormatError("Invalid ingestion job state.")
        for field in ("sources", "completed", "failed"):
            if field in job and (not isinstance(job[field], list) or len(job[field]) > self.limits.max_job_items):
                raise ProjectFormatError("Job source or checkpoint count exceeds the configured limit.")
        if "sources" in job:
            sources = job["sources"]
            identities = []
            for source in sources:
                if not isinstance(source, dict) or not isinstance(source.get("identity"), str) or not 0 < len(source["identity"]) <= 1024:
                    raise ProjectFormatError("Invalid ingestion source identity.")
                identities.append(source["identity"])
                if "sha256" in source and not re.fullmatch(r"[0-9a-f]{64}", str(source["sha256"])):
                    raise ProjectFormatError("Invalid ingestion source fingerprint.")
            identity_set = set(identities)
            if len(identity_set) != len(identities):
                raise ProjectFormatError("Duplicate ingestion source identities.")
            if type(job.get("cursor", 0)) is not int or not 0 <= job.get("cursor", 0) <= len(sources):
                raise ProjectFormatError("Invalid ingestion checkpoint cursor.")
            for field in ("completed", "failed"):
                checkpoints = job.get(field, [])
                seen = set()
                for entry in checkpoints:
                    if not isinstance(entry, dict) or entry.get("identity") not in identity_set or entry["identity"] in seen:
                        raise ProjectFormatError("Invalid ingestion checkpoint identity.")
                    seen.add(entry["identity"])
                    if field == "completed":
                        _safe_component(entry.get("pageId"), "page")
                    elif type(entry.get("retries", 0)) is not int or not 0 <= entry.get("retries", 0) <= 1_000_000:
                        raise ProjectFormatError("Invalid ingestion retry count.")
            config = job.get("config", {})
            if not isinstance(config, dict) or config.get("concurrency", 1) != 1 or config.get("chunkSize", 1) != 1:
                raise ProjectFormatError("Ingestion requires one bounded producer and checkpoint at a time.")
        record = {**job, "schemaVersion": JOB_SCHEMA_VERSION, "projectId": project_id, "updatedAt": _now()}
        directory = self._project_dir(project_id)
        with self._project_write_lock(project_id):
            self.load_manifest(project_id)
            destination = self._resolve_relative(directory, f"recovery/jobs/{member_token(job_id)}.json", must_exist=False)
            if not destination.exists() and len(self.list_jobs(project_id)) >= self.limits.max_jobs:
                raise ProjectFormatError("Project has too many retained ingestion jobs.")
            self._atomic_write_json(destination, record)
        return record

    def load_job(self, project_id: str, job_id: str) -> dict:
        directory = self._project_dir(project_id)
        path = self._resolve_relative(directory, f"recovery/jobs/{member_token(job_id)}.json")
        record = self._read_json(path)
        if not isinstance(record, dict) or record.get("id") != job_id or record.get("schemaVersion") != JOB_SCHEMA_VERSION:
            raise ProjectFormatError("Unsupported ingestion-job record.")
        return record

    def list_jobs(self, project_id: str) -> list[dict]:
        directory = self._project_dir(project_id)
        jobs_dir = self._resolve_relative(directory, "recovery/jobs/placeholder", must_exist=False).parent
        result = []
        for path in sorted(jobs_dir.glob("*.json"))[:self.limits.max_jobs]:
            record = self._read_json(path)
            if isinstance(record, dict) and record.get("schemaVersion") == JOB_SCHEMA_VERSION:
                sources = record.get("sources", [])
                failures = record.get("failed", [])
                result.append({key: record.get(key) for key in ("id", "kind", "state", "cursor", "createdAt", "updatedAt", "cancellation")} | {
                    "completedCount": len(record.get("completed", [])), "sourceCount": len(sources),
                    "failureCount": len(failures), "lastError": str(record.get("lastError", ""))[:500],
                    "failed": [{"identity": str(entry.get("identity", ""))[:1024], "retries": entry.get("retries", 0),
                                "message": str(entry.get("message", ""))[:300]} for entry in failures[:20] if isinstance(entry, dict)]})
        return result

    def stage_source(self, project_id: str, payload: bytes, media: str) -> dict:
        if media not in {"application/pdf", "image/png", "image/jpeg", "image/webp", "image/bmp", "image/tiff", "image/svg+xml"}:
            raise ProjectFormatError("Unsupported ingestion source media type.")
        if not payload or len(payload) > self.limits.max_asset_bytes:
            raise ProjectFormatError("Ingestion source is empty or oversized.")
        digest = _sha256(payload)
        with self._project_write_lock(project_id):
            self.load_manifest(project_id)
            destination = self._resolve_relative(self._project_dir(project_id), f"recovery/sources/{digest}.blob", must_exist=False)
            self._immutable_bytes(destination, payload, self.limits.max_asset_bytes)
        return {"sha256": digest, "bytes": len(payload), "mediaType": media}

    def read_source(self, project_id: str, digest: str) -> bytes:
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ProjectFormatError("Invalid ingestion source fingerprint.")
        return self._referenced_bytes(self._project_dir(project_id), {"path": f"recovery/sources/{digest}.blob", "sha256": digest}, self.limits.max_asset_bytes)

    def checkpoint(self, project_id: str) -> dict:
        with self._project_write_lock(project_id):
            manifest = self.load_manifest(project_id)
            digest = _sha256(_json_bytes(manifest))
            self._atomic_write_json(self._resolve_relative(self._project_dir(project_id), f"recovery/checkpoints/{digest}.json", must_exist=False), manifest)
            return {"checkpoint": digest}

    def rebuild_index(self, project_id: str) -> dict:
        with self._project_write_lock(project_id):
            manifest = self.load_manifest(project_id)
            refs = []
            for ref in manifest["pageRefs"]:
                page = self._read_page(project_id, ref)
                refs.append(self._stage_page(self._project_dir(project_id), page, ref))
            rebuilt = {**manifest, "pageRefs": refs}
            self._commit_manifest(project_id, rebuilt, manifest)
            return rebuilt

    def recovery_scan(self, project_id: str) -> dict:
        directory = self._project_dir(project_id)
        report = {"temporaryMembers": [], "orphanMembers": [], "corruptMembers": [], "incompleteJobs": [],
                  "manifestValid": False, "previousAvailable": False, "staleLock": False}
        referenced = {"project.json", "indexes/summary.json", ".folio.lock"}
        try:
            manifest = self.load_manifest(project_id)
            report["manifestValid"] = True
            for ref in manifest["pageRefs"]:
                referenced.add(ref["path"])
                try:
                    page = self._referenced_json(directory, ref)
                    for asset in (page.get("image", {}).get("originalAsset"), page.get("image", {}).get("processedAsset")):
                        if asset:
                            referenced.add(asset["path"])
                            self._referenced_bytes(directory, asset, self.limits.max_asset_bytes)
                    for run in page.get("ocrRunRefs", []):
                        referenced.add(run["path"])
                        self._referenced_json(directory, run)
                except (OSError, ProjectStoreError, ValueError, KeyError):
                    report["corruptMembers"].append(ref["id"])
        except (OSError, ProjectStoreError, ValueError, KeyError):
            pass
        try:
            previous = self._read_json(self._resolve_relative(directory, "recovery/previous.json"))
            report["previousAvailable"] = previous.get("id") == project_id
        except (OSError, ProjectStoreError, ValueError, AttributeError):
            pass
        lock = directory / ".folio.lock"
        if lock.exists():
            report["staleLock"] = self._lock_is_stale(lock)
        for parent, directories, files in os.walk(directory, followlinks=False):
            directories[:] = [name for name in directories if not _is_link(Path(parent) / name)]
            for name in files:
                path = Path(parent) / name
                if _is_link(path):
                    continue
                relative = path.relative_to(directory).as_posix()
                key = "temporaryMembers" if name.endswith(".tmp") else "orphanMembers"
                if (key == "temporaryMembers" or (relative not in referenced and not relative.startswith("recovery/"))) and len(report[key]) < 1000:
                    report[key].append(relative)
        try:
            report["incompleteJobs"] = [j for j in self.list_jobs(project_id) if j.get("state") not in {"completed", "canceled", "rolled-back"}]
        except (OSError, ProjectStoreError):
            report["corruptMembers"].append("ingestion-job")
        return report

    def recover_previous(self, project_id: str) -> dict:
        with self._project_write_lock(project_id):
            directory = self._project_dir(project_id)
            previous = self._read_json(self._resolve_relative(directory, "recovery/previous.json"))
            if previous.get("id") != project_id:
                raise ProjectFormatError("Recovery checkpoint identity mismatch.")
            for ref in previous.get("pageRefs", []):
                self._read_page(project_id, ref)
            current = directory / "project.json"
            if current.exists():
                payload = self._read_bytes(current, self.limits.max_json_bytes)
                self._atomic_write_bytes(directory / "recovery" / f"damaged-{uuid.uuid4().hex}.json", payload)
            self._atomic_write_json(current, previous)
            return self.load_manifest(project_id)

    def delete_project(self, project_id: str, confirmation: str) -> dict:
        if confirmation != project_id:
            raise ProjectFormatError("Deletion requires the exact project identity as confirmation.")
        # Deliberate deletion quarantines the directory; it never recursively purges.
        with self._thread_lock(project_id):
            directory = self._project_dir(project_id)
            with self._project_write_lock(project_id):
                self.load_manifest(project_id)
                tombstone = self.root / f"deleted-{uuid.uuid4().hex}.folio-trash"
                os.replace(directory, tombstone)
                (tombstone / ".folio.lock").unlink()
        return {"deleted": True, "recoverable": True}
