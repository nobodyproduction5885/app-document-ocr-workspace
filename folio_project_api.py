"""Bounded same-origin loopback routes for server-owned Folio project sessions."""
from __future__ import annotations

import ipaddress
import json
import shutil
import tempfile
import threading
import urllib.parse
import zipfile
from http import HTTPStatus

from folio_project_store import ProjectStoreError, ProjectConflictError, ProjectLockedError, ProjectFormatError

PREFIX = "/api/projects/fs"
JSON_LIMIT = 32 * 1024 * 1024
PAGE_REQUEST_LIMIT = 110 * 1024 * 1024
EXPORT_LIMIT = 160 * 1024 * 1024
SOURCE_TYPES = {"application/pdf", "image/png", "image/jpeg", "image/webp", "image/bmp", "image/tiff", "image/svg+xml"}
_SLOTS = threading.BoundedSemaphore(2)


def public_manifest(manifest):
    # Relative member names are useful for integrity inspection; root never enters here.
    return {**manifest, "locationLabel": "Folio projects on this device"}


def _require_local(handler):
    if not ipaddress.ip_address(handler.client_address[0]).is_loopback:
        raise PermissionError()
    host = handler.headers.get("Host", "")
    parsed = urllib.parse.urlsplit("http://" + host)
    if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise PermissionError()
    origin = handler.headers.get("Origin")
    if origin and origin != "http://" + host:
        raise PermissionError()
    if handler.headers.get("Sec-Fetch-Site") not in {None, "same-origin", "none"}:
        raise PermissionError()


def _body(handler, limit=JSON_LIMIT):
    handler.require_content_type({"application/json"}, "Filesystem project")
    value = json.loads(handler.read_request_body(limit, "filesystem project").decode("utf-8"))
    if not isinstance(value, dict):
        raise ProjectFormatError("A JSON object is required.")
    return value


def _revision(body):
    value = body.get("revision")
    if type(value) is not int or value < 0:
        raise ProjectFormatError("A committed project revision is required.")
    return value


def _export(handler, store, project_id, body):
    manifest = store.load_manifest(project_id)
    metadata = {key: value for key, value in manifest.items() if key not in {"pageRefs", "storage"}}
    overrides = body.get("overrides", [])
    if not isinstance(overrides, list) or len(overrides) > 8:
        raise ProjectFormatError("Rescue export accepts at most eight cached pages.")
    replacements = {page["id"]: page for page in overrides if isinstance(page, dict)}
    refs = {ref["id"]: ref for ref in manifest["pageRefs"]}
    order = body.get("order", list(refs))
    if not isinstance(order, list) or len(order) > store.limits.max_pages or len(order) != len(set(order)):
        raise ProjectFormatError("Export page order is invalid.")
    if any(id not in refs and id not in replacements for id in order):
        raise ProjectFormatError("Export contains an unknown page.")
    for key in ("title", "metadata", "settings", "captureBridge"):
        if key in body.get("metadata", {}):
            metadata[key] = body["metadata"][key]
    from folio_project_store import _validate_portable
    _validate_portable(metadata)
    _validate_portable(overrides)
    format = body.get("format", "json")
    if format not in {"json", "zip"}:
        raise ProjectFormatError("Unsupported rescue format.")
    # Spool to disk with a fixed bound. Only one rehydrated page exists at a time.
    with tempfile.TemporaryFile() as project_file, tempfile.TemporaryFile() as archive_file:
        header = json.dumps(metadata, ensure_ascii=False).encode("utf-8")
        project_file.write(header[:-1] + b', "pages":[')
        for index, page_id in enumerate(order):
            page = replacements.get(page_id)
            if page is None:
                page = store._read_page(project_id, refs[page_id])
            payload = json.dumps(page, ensure_ascii=False, allow_nan=False).encode("utf-8")
            if project_file.tell() + len(payload) + 3 > EXPORT_LIMIT:
                raise ProjectFormatError("Rescue export exceeds the 160 MiB portable archive limit.")
            project_file.write((b"," if index else b"") + payload)
        project_file.write(b"]}")
        project_file.seek(0)
        output = project_file
        if format == "zip":
            # Stored compression keeps even synthetic repetitive exports within import ratio limits.
            with zipfile.ZipFile(archive_file, "w", compression=zipfile.ZIP_STORED) as archive:
                with archive.open("project.json", "w", force_zip64=True) as target:
                    shutil.copyfileobj(project_file, target, 1024 * 1024)
            output = archive_file
        length = output.seek(0, 2)
        output.seek(0)
        handler.send_response(HTTPStatus.OK)
        handler.send_header("Content-Type", "application/zip" if format == "zip" else "application/json")
        handler.send_header("Content-Length", str(length))
        handler.send_header("Content-Disposition", 'attachment; filename="folio-rescue.' + ("zip" if format == "zip" else "json") + '"')
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        shutil.copyfileobj(output, handler.wfile, 1024 * 1024)


def handle_filesystem_request(handler, method):
    parsed = urllib.parse.urlsplit(handler.path)
    if not parsed.path.startswith(PREFIX + "/"):
        return False
    if not _SLOTS.acquire(blocking=False):
        handler.send_error_json(503, "Filesystem operations are busy. Retry shortly.")
        return True
    try:
        _require_local(handler)
        if parsed.query or handler.headers.get("Transfer-Encoding"):
            raise ProjectFormatError("Filesystem requests do not accept query credentials or transfer encodings.")
        store = handler.server.project_store
        parts = [urllib.parse.unquote(part) for part in parsed.path[len(PREFIX) + 1:].split("/")]
        if parts == ["projects"] and method == "GET":
            handler.send_json({"projects": store.list_projects(), "backend": "filesystem", "locationLabel": "Folio projects on this device"})
        elif parts == ["create"] and method == "POST":
            body = _body(handler)
            handler.send_json({"manifest": public_manifest(store.create_project(body.get("project", {})))}, 201)
        elif parts == ["save"] and method == "POST":
            # Compatibility migration helper never overwrites an existing identity.
            body = _body(handler, PAGE_REQUEST_LIMIT)
            handler.send_json(store.save_project(body.get("project"), create_only=True), 201)
        elif len(parts) >= 2 and parts[0] == "project":
            project_id = parts[1]
            tail = parts[2:]
            if tail in ([], ["manifest"], ["summary"]) and method == "GET":
                manifest = store.load_manifest(project_id)
                handler.send_json({"manifest": public_manifest(manifest), "summary": store.summary(manifest)})
            elif tail == ["metadata"] and method == "POST":
                body = _body(handler)
                handler.send_json({"manifest": public_manifest(store.commit_metadata(project_id, body.get("metadata", {}), body.get("order"), _revision(body)))})
            elif len(tail) == 2 and tail[0] == "page" and method == "GET":
                handler.send_json({"page": store.load_page(project_id, tail[1])})
            elif len(tail) == 2 and tail[0] == "page" and method == "POST":
                body = _body(handler, PAGE_REQUEST_LIMIT)
                page = body.get("page")
                if not isinstance(page, dict) or page.get("id") != tail[1]:
                    raise ProjectFormatError("Page request identity mismatch.")
                handler.send_json(store.commit_page(project_id, page, _revision(body)))
            elif len(tail) == 3 and tail[0] == "page" and tail[2] == "evidence" and method == "POST":
                body = _body(handler)
                handler.send_json({"evidence": store.write_evidence(project_id, tail[1], body.get("run"))})
            elif tail == ["jobs"] and method == "GET":
                handler.send_json({"jobs": store.list_jobs(project_id)})
            elif tail == ["jobs"] and method == "POST":
                handler.send_json({"job": store.save_job(project_id, _body(handler).get("job"))})
            elif len(tail) == 2 and tail[0] == "job" and method == "GET":
                handler.send_json({"job": store.load_job(project_id, tail[1])})
            elif tail == ["source"] and method == "POST":
                media = handler.require_content_type(SOURCE_TYPES, "Ingestion source")
                handler.send_json({"source": store.stage_source(project_id, handler.read_request_body(store.limits.max_asset_bytes, "ingestion source"), media)})
            elif len(tail) == 2 and tail[0] == "source" and method == "GET":
                handler.send_binary(store.read_source(project_id, tail[1]), "application/octet-stream")
            elif tail == ["recovery"] and method == "GET":
                handler.send_json(store.recovery_scan(project_id))
            elif tail == ["recover"] and method == "POST":
                if _body(handler).get("confirmation") != project_id:
                    raise ProjectFormatError("Recovery requires the exact project identity.")
                handler.send_json({"manifest": public_manifest(store.recover_previous(project_id))})
            elif tail == ["checkpoint"] and method == "POST":
                _body(handler)
                handler.send_json(store.checkpoint(project_id))
            elif tail == ["rebuild"] and method == "POST":
                _body(handler)
                handler.send_json({"manifest": public_manifest(store.rebuild_index(project_id))})
            elif tail == ["export"] and method == "POST":
                _export(handler, store, project_id, _body(handler, PAGE_REQUEST_LIMIT))
            elif not tail and method == "DELETE":
                handler.send_json(store.delete_project(project_id, _body(handler).get("confirmation")))
            else:
                handler.send_error_json(404, "Unknown filesystem project operation.")
        else:
            handler.send_error_json(404, "Unknown filesystem project operation.")
    except PermissionError:
        handler.send_error_json(403, "Filesystem projects require a same-origin loopback request.")
    except (ProjectLockedError, ProjectConflictError) as error:
        handler.send_error_json(409, str(error))
    except ProjectStoreError as error:
        handler.send_error_json(400, str(error))
    except (ConnectionError, TimeoutError):
        handler.close_connection = True
    except Exception as error:
        if type(error).__name__ == "UnsupportedContentType":
            handler.send_error_json(415, "Unsupported filesystem request content type.")
        elif isinstance(error, (ValueError, TypeError, KeyError, UnicodeError, RecursionError)):
            handler.send_error_json(400, "The filesystem request contains invalid or oversized data.")
        else:
            handler.send_error_json(500, "The filesystem operation could not access its required resources.")
    finally:
        _SLOTS.release()
    return True
