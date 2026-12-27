#!/usr/bin/env python3
"""Folio OCR Workspace local server.

Serves the static application, proxies fixed Biodiversity Heritage Library
endpoints, and optionally exposes an installed Tesseract CLI as a local OCR
engine. The server binds to 127.0.0.1 by default.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import csv
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from dataclasses import dataclass
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from folio_project_store import FilesystemProjectStore, default_projects_root
from folio_project_api import handle_filesystem_request
from folio_kraken import detect_kraken, public_kraken_status, run_kraken_ocr

from folio_archive import (
    ArchiveLimits,
    unpack_project_archive as secure_unpack_project_archive,
    validate_content_type,
)

APP_NAME = "Folio OCR Workspace"
APP_VERSION = "0.1.0"
ROOT = Path(__file__).resolve().parent
WEB_ROOT = ROOT / "web"
MAX_POST_BYTES = 55 * 1024 * 1024
MAX_ARCHIVE_REQUEST_BYTES = 160 * 1024 * 1024
MAX_ARCHIVE_UNCOMPRESSED_BYTES = 500 * 1024 * 1024
MAX_ARCHIVE_ENTRIES = 5000
REMOTE_TIMEOUT_SECONDS = 45
MAX_REMOTE_RESPONSE_BYTES = 55 * 1024 * 1024
BHL_API = "https://www.biodiversitylibrary.org/api3"
ALLOWED_PSM = {str(value) for value in range(14)}
LANGUAGE_RE = re.compile(r"^[A-Za-z0-9_]+$")
BHL_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,256}$")
SENSITIVE_QUERY_RE = re.compile(r"(?i)([?&](?:api[_-]?key|token|secret|password)=[^&\s]*)")
PAGE_ROUTE_RE = re.compile(r"^/api/bhl/page/(\d+)/(image|thumb|text|metadata)$")
ITEM_ROUTE_RE = re.compile(r"^/api/bhl/item/(\d+)/metadata$")
DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp|bmp|tiff);base64,(.+)$", re.IGNORECASE | re.DOTALL)
ARCHIVE_DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp|bmp|tiff|svg\+xml);base64,(.+)$", re.IGNORECASE | re.DOTALL)

ARCHIVE_LIMITS = ArchiveLimits(
    max_archive_bytes=MAX_ARCHIVE_REQUEST_BYTES,
    max_entries=MAX_ARCHIVE_ENTRIES,
    max_member_bytes=MAX_ARCHIVE_REQUEST_BYTES,
    max_total_uncompressed_bytes=MAX_ARCHIVE_UNCOMPRESSED_BYTES,
)

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")


@dataclass(frozen=True)
class NativeTesseractStatus:
    available: bool
    path: str = ""
    version: str = ""
    languages: tuple[str, ...] = ()
    error: str = ""


def public_native_version(value: str) -> str:
    # A version token is sufficient; arbitrary stdout/stderr may contain paths.
    match = re.fullmatch(r"(?:tesseract\s+)?(\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9.]+)?)", str(value).strip(), re.IGNORECASE)
    return match.group(1) if match else ""


def public_native_diagnostic(value: str) -> str:
    # Do not attempt to enumerate every platform's path/command syntax.
    return "Native OCR reported a diagnostic. Check the local installation and language data." if value else ""


class RemoteResponseError(RuntimeError):
    """An upstream response violated Folio's bounded media contract."""


class UnsupportedContentType(ValueError):
    """Request media type did not match the endpoint contract."""


_status_cache: tuple[float, NativeTesseractStatus] | None = None
_status_lock = threading.Lock()


def find_tesseract() -> str | None:
    """Return a usable Tesseract executable path, including common Windows installs."""
    detected = shutil.which("tesseract")
    if detected:
        return detected
    candidates: list[Path] = []
    if os.name == "nt":
        program_files = [os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")]
        for base in filter(None, program_files):
            candidates.extend([
                Path(base) / "Tesseract-OCR" / "tesseract.exe",
                Path(base) / "Programs" / "Tesseract-OCR" / "tesseract.exe",
            ])
    return next((str(path) for path in candidates if path.is_file()), None)


def _run_command(command: list[str], timeout: int = 20) -> subprocess.CompletedProcess[bytes]:
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW") else 0
    return subprocess.run(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        timeout=timeout,
        creationflags=creationflags,
        shell=False,
    )


def detect_native_tesseract(force: bool = False) -> NativeTesseractStatus:
    global _status_cache
    with _status_lock:
        now = time.time()
        if not force and _status_cache and now - _status_cache[0] < 60:
            return _status_cache[1]
        executable = find_tesseract()
        if not executable:
            result = NativeTesseractStatus(available=False, error="Tesseract executable was not found.")
            _status_cache = (now, result)
            return result
        try:
            version_process = _run_command([executable, "--version"], timeout=10)
            version_output = (version_process.stdout or version_process.stderr).decode("utf-8", errors="replace")
            version = public_native_version(version_output.splitlines()[0]) if version_output else ""
            language_process = _run_command([executable, "--list-langs"], timeout=20)
            language_output = language_process.stdout.decode("utf-8", errors="replace")
            languages = tuple(line.strip() for line in language_output.splitlines()[1:] if line.strip() and LANGUAGE_RE.fullmatch(line.strip()))
            result = NativeTesseractStatus(
                available=version_process.returncode == 0,
                path=executable,
                version=version,
                languages=languages,
                error="Native Tesseract could not report its version." if version_process.returncode else "",
            )
        except (OSError, subprocess.SubprocessError) as exc:
            result = NativeTesseractStatus(available=False, path=executable, error="Native Tesseract could not be started.")
        _status_cache = (now, result)
        return result


def validate_languages(value: Any) -> list[str]:
    if not isinstance(value, list) or not value:
        raise ValueError("At least one OCR language is required.")
    if len(value) > 8:
        raise ValueError("No more than eight OCR languages may be selected at once.")
    languages = []
    for entry in value:
        language = str(entry).strip()
        if not LANGUAGE_RE.fullmatch(language):
            raise ValueError("Invalid OCR language code.")
        languages.append(language)
    return languages


def validate_bhl_api_key(value: Any) -> str:
    key = str(value or "").strip()
    if not BHL_KEY_RE.fullmatch(key):
        raise ValueError("A valid BHL API key is required for metadata.")
    return key


def redact_sensitive_values(value: str) -> str:
    return SENSITIVE_QUERY_RE.sub(lambda match: match.group(1).split("=", 1)[0] + "=[redacted]", value)


def is_api_route(path: str) -> bool:
    return urllib.parse.urlsplit(path).path.startswith("/api/")


def parse_image_data_url(value: Any) -> tuple[str, bytes]:
    if not isinstance(value, str):
        raise ValueError("imageDataUrl must be a base64 image data URL.")
    match = DATA_URL_RE.fullmatch(value)
    if not match:
        raise ValueError("Unsupported or malformed image data URL.")
    extension = "jpg" if match.group(1).lower() in {"jpeg", "jpg"} else match.group(1).lower()
    try:
        payload = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("The image payload is not valid base64 data.") from exc
    if not payload:
        raise ValueError("The image payload is empty.")
    if len(payload) > MAX_POST_BYTES:
        raise ValueError("The decoded image exceeds the 55 MB local OCR limit.")
    return extension, payload


def parse_archive_image_data_url(value: Any) -> tuple[str, bytes]:
    """Decode an embedded project image, including the built-in SVG demonstration page."""
    if not isinstance(value, str):
        raise ValueError("Archived image data must be a base64 image data URL.")
    match = ARCHIVE_DATA_URL_RE.fullmatch(value)
    if not match:
        raise ValueError("Unsupported or malformed archived image data URL.")
    media_type = match.group(1).lower()
    extension = "jpg" if media_type in {"jpeg", "jpg"} else "svg" if media_type == "svg+xml" else media_type
    try:
        payload = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("The archived image payload is not valid base64 data.") from exc
    if not payload:
        raise ValueError("The archived image payload is empty.")
    if len(payload) > MAX_POST_BYTES:
        raise ValueError("An embedded image exceeds the 55 MB per-image archive limit.")
    return extension, payload


def parse_tsv(tsv_text: str) -> tuple[list[dict[str, Any]], str]:
    """Parse Tesseract TSV into word records and reconstructed line text."""
    reader = csv.DictReader(io.StringIO(tsv_text.lstrip("\ufeff")), delimiter="\t")
    words: list[dict[str, Any]] = []
    lines: dict[tuple[int, int, int, int], list[str]] = {}
    for row in reader:
        text = (row.get("text") or "").strip()
        try:
            level = int(row.get("level") or 0)
        except ValueError:
            level = 0
        if level != 5 or not text:
            continue
        try:
            confidence = float(row.get("conf") or -1)
            word = {
                "text": text,
                "confidence": confidence,
                "left": int(row.get("left") or 0),
                "top": int(row.get("top") or 0),
                "width": int(row.get("width") or 0),
                "height": int(row.get("height") or 0),
                "page_num": int(row.get("page_num") or 1),
                "block_num": int(row.get("block_num") or 0),
                "par_num": int(row.get("par_num") or 0),
                "line_num": int(row.get("line_num") or 0),
                "word_num": int(row.get("word_num") or 0),
            }
        except ValueError:
            continue
        words.append(word)
        key = (word["page_num"], word["block_num"], word["par_num"], word["line_num"])
        lines.setdefault(key, []).append(text)
    reconstructed = "\n".join(" ".join(parts) for parts in lines.values())
    return words, reconstructed


def run_native_ocr(payload: dict[str, Any]) -> dict[str, Any]:
    status = detect_native_tesseract()
    if not status.available or not status.path:
        raise RuntimeError("Native Tesseract is not installed or available.")
    extension, image_bytes = parse_image_data_url(payload.get("imageDataUrl"))
    languages = validate_languages(payload.get("languages"))
    psm = str(payload.get("psm", "3"))
    if psm not in ALLOWED_PSM:
        raise ValueError("Unsupported page segmentation mode.")
    installed = set(status.languages)
    missing = [language for language in languages if installed and language not in installed]
    if missing:
        raise ValueError(f"Native Tesseract is missing language data for: {', '.join(missing)}")

    with tempfile.TemporaryDirectory(prefix="folio-ocr-") as temp_directory:
        image_path = Path(temp_directory) / f"input.{extension}"
        image_path.write_bytes(image_bytes)
        command = [status.path, str(image_path), "stdout", "-l", "+".join(languages), "--psm", psm, "tsv"]
        try:
            process = _run_command(command, timeout=240)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("Native Tesseract exceeded the four-minute page timeout.") from exc
        stderr = process.stderr.decode("utf-8", errors="replace").strip()
        if process.returncode != 0:
            raise RuntimeError("Native OCR failed. Check the local installation and selected language data.")
        words, text = parse_tsv(process.stdout.decode("utf-8", errors="replace"))
        return {
            "engine": "native-tesseract",
            "version": public_native_version(status.version),
            "languages": languages,
            "text": text,
            "words": words,
            "stderr": public_native_diagnostic(stderr),
        }



def sanitize_archive_base(value: Any) -> str:
    """Return a conservative ASCII base name suitable for a download header."""
    candidate = str(value or "transcription").strip().lower()
    candidate = re.sub(r"[^a-z0-9._-]+", "-", candidate)
    candidate = re.sub(r"-{2,}", "-", candidate).strip("-._")
    return candidate[:80] or "transcription"


def _write_zip_entry(archive: zipfile.ZipFile, name: str, payload: str | bytes) -> None:
    info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    archive.writestr(info, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)


def build_project_archive(payload: dict[str, Any]) -> tuple[str, bytes]:
    """Build a portable Folio project archive entirely with the Python standard library."""
    project = payload.get("project")
    if not isinstance(project, dict):
        raise ValueError("The archive request must include a project object.")
    pages = project.get("pages", [])
    if not isinstance(pages, list):
        raise ValueError("The project pages field must be an array.")
    if len(pages) > 1000:
        raise ValueError("A single project archive cannot contain more than 1,000 pages.")

    base_name = sanitize_archive_base(payload.get("baseName") or project.get("title"))
    export_values = {
        f"exports/{base_name}.md": payload.get("markdown", ""),
        f"exports/{base_name}.txt": payload.get("text", ""),
        f"exports/{base_name}.html": payload.get("html", ""),
    }
    for name, value in export_values.items():
        if not isinstance(value, str):
            raise ValueError(f"Archive entry {name!r} must be text.")

    project_json = json.dumps(project, ensure_ascii=False, indent=2) + "\n"
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        _write_zip_entry(archive, "project.json", project_json)
        for name, value in export_values.items():
            _write_zip_entry(archive, name, value)

        for index, page in enumerate(pages, start=1):
            if not isinstance(page, dict):
                continue
            image = page.get("image")
            if not isinstance(image, dict):
                continue
            page_number = str(index).zfill(4)
            original = image.get("originalDataUrl")
            if original:
                extension, image_bytes = parse_archive_image_data_url(original)
                _write_zip_entry(archive, f"sources/page-{page_number}.{extension}", image_bytes)
            processed = image.get("processedDataUrl")
            if processed:
                extension, image_bytes = parse_archive_image_data_url(processed)
                _write_zip_entry(archive, f"derived/page-{page_number}-processed.{extension}", image_bytes)

    archive_bytes = buffer.getvalue()
    if len(archive_bytes) > MAX_ARCHIVE_REQUEST_BYTES:
        raise ValueError("The generated project ZIP exceeds the 160 MB archive limit.")
    return f"{base_name}-project.zip", archive_bytes


def remote_request(url: str, accept: str = "*/*") -> Any:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": f"FolioOCR/{APP_VERSION} (local transcription workspace)", "Accept": accept},
        method="GET",
    )
    return urllib.request.urlopen(request, timeout=REMOTE_TIMEOUT_SECONDS)


class FolioHandler(SimpleHTTPRequestHandler):
    server_version = f"FolioOCR/{APP_VERSION}"
    timeout = 30

    def log_message(self, format_string: str, *args: Any) -> None:
        message = redact_sensitive_values(format_string % args)
        sys.stdout.write(f"[{self.log_date_time_string()}] {self.address_string()} {message}\n")

    def end_headers(self) -> None:
        if not is_api_route(self.path):
            self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; "
            "script-src 'self' https://cdn.jsdelivr.net 'wasm-unsafe-eval'; "
            "worker-src 'self' blob: https://cdn.jsdelivr.net; "
            "connect-src 'self' blob: data: https://cdn.jsdelivr.net https://*.jsdelivr.net https://tessdata.projectnaptha.com https://*.projectnaptha.com https://www.biodiversitylibrary.org; "
            "img-src 'self' data: blob: https://www.biodiversitylibrary.org; "
            "style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
        )
        super().end_headers()

    def send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
        encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.finish_payload(encoded)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json({"error": message, "status": status}, status)
        # Closing with an unread small POST body can reset TCP on Windows and
        # hide the structured rejection. Discard only a bounded body, after the
        # response, without interpreting an unsupported media type.
        if not getattr(self, "_request_body_consumed", False):
            raw_length = self.headers.get("Content-Length", "")
            if raw_length.isdecimal() and 0 < int(raw_length) <= 64 * 1024 and not self.headers.get("Transfer-Encoding"):
                previous_timeout = self.connection.gettimeout()
                try:
                    self.connection.settimeout(0.2)
                    self.rfile.read(int(raw_length))
                except OSError:
                    pass
                finally:
                    self.connection.settimeout(previous_timeout)

    def send_binary(self, payload: bytes, content_type: str, file_name: str | None = None) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        if file_name:
            safe_name = sanitize_archive_base(file_name.removesuffix(".zip")) + ".zip"
            self.send_header("Content-Disposition", f'attachment; filename="{safe_name}"')
        self.finish_payload(payload)

    def finish_payload(self, payload: bytes) -> None:
        try:
            self.end_headers()
            self.wfile.write(payload)
        except (ConnectionError, TimeoutError):
            # Navigation/offline mode can disconnect an otherwise valid reply.
            # Do not attempt a second error reply or print a profile-bearing traceback.
            self.close_connection = True

    def require_content_type(self, allowed: set[str] | frozenset[str], label: str) -> str:
        try:
            return validate_content_type(self.headers.get("Content-Type"), allowed, label)
        except ValueError as exc:
            raise UnsupportedContentType(str(exc)) from exc

    def read_request_body(self, maximum_bytes: int, label: str) -> bytes:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ValueError("Content-Length is required.")
        try:
            content_length = int(raw_length)
        except ValueError as exc:
            raise ValueError("Content-Length is invalid.") from exc
        if content_length <= 0 or content_length > maximum_bytes:
            raise ValueError(f"Request body is empty or exceeds the {label} size limit.")
        body = self.rfile.read(content_length)
        self._request_body_consumed = True
        if len(body) != content_length:
            raise ValueError("The request body ended before Content-Length bytes were received.")
        return body

    def do_DELETE(self) -> None:  # noqa: N802
        if not handle_filesystem_request(self, "DELETE"):
            self.send_error_json(404, "Unknown API endpoint.")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Allow", "GET, POST, DELETE, OPTIONS")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if handle_filesystem_request(self, "GET"):
            return
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        try:
            if path == "/api/health":
                self.send_json({"status": "ok", "application": APP_NAME, "version": APP_VERSION})
                return
            if path == "/api/status":
                native = detect_native_tesseract()
                kraken = getattr(self.server, "kraken_status", None)
                self.send_json({
                    "application": f"{APP_NAME} {APP_VERSION}",
                    "python": sys.version.split()[0],
                    "nativeTesseract": {
                        "available": native.available,
                        "version": public_native_version(native.version),
                        "languages": list(native.languages),
                        "error": public_native_diagnostic(native.error),
                    },
                    "kraken": public_kraken_status(kraken) if kraken is not None else {
                        "available": False, "version": "", "modelId": "", "error": "Kraken is not configured."
                    },
                })
                return
            page_match = PAGE_ROUTE_RE.fullmatch(path)
            if page_match:
                page_id, operation = page_match.groups()
                if operation == "metadata":
                    self.send_error_json(HTTPStatus.METHOD_NOT_ALLOWED, "BHL metadata requires a POST request with the API key in the request body.")
                    return
                self.handle_bhl_page(page_id, operation)
                return
            item_match = ITEM_ROUTE_RE.fullmatch(path)
            if item_match:
                self.send_error_json(HTTPStatus.METHOD_NOT_ALLOWED, "BHL metadata requires a POST request with the API key in the request body.")
                return
            super().do_GET()
        except urllib.error.HTTPError as exc:
            exc.close()
            self.send_error_json(HTTPStatus.BAD_GATEWAY, f"Remote service returned HTTP {exc.code}.")
        except urllib.error.URLError as exc:
            self.send_remote_network_error(exc)
        except TimeoutError:
            self.send_error_json(HTTPStatus.GATEWAY_TIMEOUT, "The remote service timed out.")
        except RemoteResponseError as exc:
            self.send_error_json(HTTPStatus.BAD_GATEWAY, str(exc))
        except (ValueError, RuntimeError) as exc:
            self.send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
        except ConnectionError:
            self.close_connection = True
        except Exception:  # defensive local server boundary
            self.log_error("Unhandled GET operation failed.")
            self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "The local server encountered an unexpected error.")

    def handle_bhl_page(self, page_id: str, operation: str, api_key: str = "") -> None:
        if operation == "image":
            self.proxy_binary(f"https://www.biodiversitylibrary.org/pageimage/{page_id}", expected_prefix="image/")
            return
        if operation == "thumb":
            try:
                self.proxy_binary(f"https://www.biodiversitylibrary.org/pagethumb/{page_id},120,170", expected_prefix="image/")
            except urllib.error.HTTPError:
                self.proxy_binary(f"https://www.biodiversitylibrary.org/pageimage/{page_id}", expected_prefix="image/")
            return
        if operation == "text":
            self.proxy_binary(f"https://www.biodiversitylibrary.org/pagetext/{page_id}", expected_prefix="text/")
            return
        api_key = validate_bhl_api_key(api_key)
        params = urllib.parse.urlencode({"op": "GetPageMetadata", "pageid": page_id, "ocr": "t", "names": "t", "format": "json", "apikey": api_key})
        self.proxy_binary(f"{BHL_API}?{params}", expected_prefix="application/json")

    def handle_bhl_item(self, item_id: str, api_key: str) -> None:
        api_key = validate_bhl_api_key(api_key)
        params = urllib.parse.urlencode({"op": "GetItemMetadata", "id": item_id, "idtype": "bhl", "pages": "t", "ocr": "f", "parts": "t", "format": "json", "apikey": api_key})
        self.proxy_binary(f"{BHL_API}?{params}", expected_prefix="application/json")

    def proxy_binary(self, url: str, expected_prefix: str) -> None:
        with remote_request(url, expected_prefix) as response:
            content_type = response.headers.get_content_type()
            if expected_prefix == "application/json":
                valid = content_type in {"application/json", "text/json", "text/plain"}
            elif expected_prefix == "text/":
                valid = content_type.startswith("text/") or content_type == "application/octet-stream"
            else:
                valid = content_type.startswith(expected_prefix)
            if not valid:
                raise RemoteResponseError("The remote service returned an unexpected content type.")
            content_length = response.headers.get("Content-Length")
            if content_length and (not content_length.isdecimal() or int(content_length) > MAX_REMOTE_RESPONSE_BYTES):
                raise RemoteResponseError("The remote response exceeds the Folio size limit.")
            chunks = []
            total = 0
            while True:
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_REMOTE_RESPONSE_BYTES:
                    raise RemoteResponseError("The remote response exceeds the Folio size limit.")
                chunks.append(chunk)
            self.send_binary(b"".join(chunks), response.headers.get("Content-Type", content_type))

    def send_remote_network_error(self, error: urllib.error.URLError) -> None:
        if isinstance(error.reason, TimeoutError):
            self.send_error_json(HTTPStatus.GATEWAY_TIMEOUT, "The remote service timed out.")
        else:
            self.send_error_json(HTTPStatus.BAD_GATEWAY, "Unable to reach the remote service.")

    def do_POST(self) -> None:  # noqa: N802
        if handle_filesystem_request(self, "POST"):
            return
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        try:
            page_match = PAGE_ROUTE_RE.fullmatch(path)
            if page_match and page_match.group(2) == "metadata":
                self.require_content_type({"application/json"}, "BHL page metadata")
                body = self.read_request_body(16 * 1024, "BHL metadata")
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The metadata request must be a JSON object.")
                self.handle_bhl_page(page_match.group(1), "metadata", validate_bhl_api_key(payload.get("apiKey")))
                return
            item_match = ITEM_ROUTE_RE.fullmatch(path)
            if item_match:
                self.require_content_type({"application/json"}, "BHL item metadata")
                body = self.read_request_body(16 * 1024, "BHL metadata")
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The metadata request must be a JSON object.")
                self.handle_bhl_item(item_match.group(1), validate_bhl_api_key(payload.get("apiKey")))
                return
            if path == "/api/ocr/native":
                self.require_content_type({"application/json"}, "Native OCR")
                body = self.read_request_body(MAX_POST_BYTES * 2, "local OCR")
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The OCR request must be a JSON object.")
                self.send_json(run_native_ocr(payload))
                return
            if path == "/api/ocr/kraken":
                self.require_content_type({"application/json"}, "Kraken OCR")
                body = self.read_request_body(MAX_POST_BYTES * 2, "Kraken OCR")
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The OCR request must be a JSON object.")
                status = getattr(self.server, "kraken_status", None)
                if status is None:
                    raise ValueError("Kraken OCR is not configured.")
                extension, image_bytes = parse_image_data_url(payload.get("imageDataUrl"))
                self.send_json(run_kraken_ocr(image_bytes, extension, status))
                return
            if path == "/api/project/archive":
                self.require_content_type({"application/json"}, "Project archive creation")
                body = self.read_request_body(MAX_ARCHIVE_REQUEST_BYTES, "project archive")
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The archive request must be a JSON object.")
                file_name, archive_bytes = build_project_archive(payload)
                self.send_binary(archive_bytes, "application/zip", file_name)
                return
            if path == "/api/project/unpack":
                self.require_content_type({"application/zip", "application/x-zip-compressed"}, "Project ZIP unpack")
                archive_bytes = self.read_request_body(MAX_ARCHIVE_REQUEST_BYTES, "project ZIP import")
                self.send_json({"project": secure_unpack_project_archive(archive_bytes, ARCHIVE_LIMITS)})
                return
            self.send_error_json(HTTPStatus.NOT_FOUND, "Unknown API endpoint.")
        except urllib.error.HTTPError as exc:
            exc.close()
            self.send_error_json(HTTPStatus.BAD_GATEWAY, f"Remote service returned HTTP {exc.code}.")
        except urllib.error.URLError as exc:
            self.send_remote_network_error(exc)
        except TimeoutError:
            self.send_error_json(HTTPStatus.GATEWAY_TIMEOUT, "The remote service timed out.")
        except RemoteResponseError as exc:
            self.send_error_json(HTTPStatus.BAD_GATEWAY, str(exc))
        except OSError:
            self.send_error_json(HTTPStatus.BAD_GATEWAY if path.startswith("/api/bhl/") else HTTPStatus.INTERNAL_SERVER_ERROR,
                                 "The remote connection failed." if path.startswith("/api/bhl/") else "The local operation could not access its required resources.")
        except UnicodeDecodeError:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "The request body is not UTF-8 text.")
        except json.JSONDecodeError:
            self.send_error_json(HTTPStatus.BAD_REQUEST, "The request body is not valid JSON.")
        except UnsupportedContentType as exc:
            self.send_error_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, str(exc))
        except (ValueError, RuntimeError) as exc:
            self.send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
        except Exception as exc:
            self.log_error("Unhandled POST operation failed.")
            self.send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "The local operation failed unexpectedly.")


class FolioServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        # socketserver's default traceback exposes local source/profile paths.
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            print("A local request failed unexpectedly.", file=sys.stderr)


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=f"Run {APP_NAME} locally.")
    parser.add_argument("--host", default="127.0.0.1", help="Address to bind (default: 127.0.0.1).")
    parser.add_argument("--port", type=int, default=4318, help="Port to bind (default: 4318).")
    parser.add_argument("--projects-root", type=Path, default=default_projects_root(), help="Server-owned projects directory.")
    parser.add_argument("--kraken-executable", type=Path, default=None, help="Optional existing Kraken executable. Folio never installs Kraken.")
    parser.add_argument("--kraken-model", type=Path, default=None, help="Optional existing Kraken recognition model (.mlmodel or .safetensors).")
    parser.add_argument("--no-browser", action="store_true", help="Do not open the browser automatically.")
    return parser.parse_args()


def main() -> int:
    args = parse_arguments()
    if not WEB_ROOT.is_dir():
        print(f"Application files are missing: {WEB_ROOT}", file=sys.stderr)
        return 2
    handler = partial(FolioHandler, directory=str(WEB_ROOT))
    try:
        project_store = FilesystemProjectStore(args.projects_root)
        server = FolioServer((args.host, args.port), handler)
        server.project_store = project_store
        server.kraken_status = detect_kraken(args.kraken_executable, args.kraken_model)
    except OSError as exc:
        print(f"Unable to start {APP_NAME} on {args.host}:{args.port}: {exc}", file=sys.stderr)
        return 1
    browser_host = "127.0.0.1" if args.host in {"0.0.0.0", "::"} else args.host
    url = f"http://{browser_host}:{args.port}/"
    print(f"{APP_NAME} {APP_VERSION}")
    print(f"Open: {url}")
    print("Press Ctrl+C in this window to stop the local server.")
    native = detect_native_tesseract()
    if native.available:
        print(f"Native Tesseract detected: {public_native_version(native.version) or 'version unavailable'} ({len(native.languages)} languages)")
    else:
        print("Native Tesseract not detected; browser OCR remains available.")
    kraken = server.kraken_status
    if kraken.available:
        print(f"Kraken detected: {kraken.version or 'version unavailable'} ({kraken.model_id or 'configured model'})")
    elif args.kraken_executable or args.kraken_model:
        print(f"Kraken unavailable: {kraken.error}")
    if not args.no_browser:
        threading.Timer(0.65, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        print("\nStopping Folio OCR Workspace…")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
