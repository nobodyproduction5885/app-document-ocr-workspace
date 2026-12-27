"""Strict, extraction-free validation for Folio project ZIP archives."""

from __future__ import annotations

import io
import json
import re
import stat
import zipfile
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any

_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_SUPPORTED_COMPRESSION = {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}


@dataclass(frozen=True)
class ArchiveLimits:
    max_archive_bytes: int = 160 * 1024 * 1024
    max_entries: int = 5000
    max_member_bytes: int = 160 * 1024 * 1024
    max_total_uncompressed_bytes: int = 500 * 1024 * 1024
    max_compression_ratio: float = 200.0
    compression_ratio_min_bytes: int = 1024 * 1024


def validate_content_type(value: str | None, allowed: set[str] | frozenset[str], label: str) -> str:
    media_type = str(value or "").split(";", 1)[0].strip().lower()
    if media_type not in allowed:
        expected = ", ".join(sorted(allowed))
        raise ValueError(f"{label} requires Content-Type {expected}.")
    return media_type


def normalize_archive_path(name: str) -> str:
    if not isinstance(name, str) or not name or "\x00" in name:
        raise ValueError("The ZIP contains an empty or malformed path.")
    if "\\" in name:
        raise ValueError(f"The ZIP contains a backslash path: {name!r}.")
    if name.startswith("/") or name.startswith("//") or _WINDOWS_DRIVE_RE.match(name):
        raise ValueError(f"The ZIP contains an absolute path: {name!r}.")

    path = PurePosixPath(name)
    parts = path.parts
    if not parts or any(part in {"", ".", ".."} for part in parts):
        raise ValueError(f"The ZIP contains an unsafe path: {name!r}.")
    if any(part.rstrip(" .") != part for part in parts):
        raise ValueError(f"The ZIP contains a platform-ambiguous path: {name!r}.")
    return "/".join(parts)


def _is_symlink(entry: zipfile.ZipInfo) -> bool:
    mode = (entry.external_attr >> 16) & 0xFFFF
    return bool(mode and stat.S_ISLNK(mode))


def validate_zip_entries(archive: zipfile.ZipFile, limits: ArchiveLimits = ArchiveLimits()) -> list[tuple[zipfile.ZipInfo, str]]:
    entries = archive.infolist()
    if not entries:
        raise ValueError("The ZIP archive is empty.")
    if len(entries) > limits.max_entries:
        raise ValueError(f"The ZIP contains more than {limits.max_entries:,} entries.")

    validated: list[tuple[zipfile.ZipInfo, str]] = []
    names: set[str] = set()
    total_size = 0

    for entry in entries:
        # zipfile normalizes backslashes into OS separators on Windows. Preserve
        # the central-directory spelling so an ambiguous archive cannot bypass
        # the cross-platform path policy before normalization.
        normalized_name = normalize_archive_path(getattr(entry, "orig_filename", entry.filename))
        folded_name = normalized_name.casefold()
        if folded_name in names:
            raise ValueError(f"The ZIP contains a duplicate or case-colliding entry: {normalized_name!r}.")
        names.add(folded_name)

        if entry.flag_bits & 0x1:
            raise ValueError("Encrypted ZIP archives are not supported.")
        if _is_symlink(entry):
            raise ValueError(f"The ZIP contains a symbolic link: {normalized_name!r}.")
        if entry.compress_type not in _SUPPORTED_COMPRESSION:
            raise ValueError(f"The ZIP uses unsupported compression for {normalized_name!r}.")
        if entry.file_size < 0 or entry.compress_size < 0:
            raise ValueError(f"The ZIP contains invalid size metadata for {normalized_name!r}.")
        if entry.file_size > limits.max_member_bytes:
            raise ValueError(f"The ZIP member {normalized_name!r} exceeds the per-file safety limit.")

        total_size += entry.file_size
        if total_size > limits.max_total_uncompressed_bytes:
            raise ValueError("The ZIP expands beyond the total uncompressed safety limit.")

        if not entry.is_dir() and entry.file_size >= limits.compression_ratio_min_bytes:
            if entry.compress_size == 0:
                raise ValueError(f"The ZIP member {normalized_name!r} has a suspicious compression ratio.")
            ratio = entry.file_size / entry.compress_size
            if ratio > limits.max_compression_ratio:
                raise ValueError(f"The ZIP member {normalized_name!r} has a suspicious compression ratio.")

        validated.append((entry, normalized_name))

    return validated


def unpack_project_archive(archive_bytes: bytes, limits: ArchiveLimits = ArchiveLimits()) -> dict[str, Any]:
    if not isinstance(archive_bytes, (bytes, bytearray, memoryview)) or not archive_bytes:
        raise ValueError("The ZIP archive is empty.")
    payload = bytes(archive_bytes)
    if len(payload) > limits.max_archive_bytes:
        raise ValueError("The ZIP exceeds the compressed archive safety limit.")

    try:
        with zipfile.ZipFile(io.BytesIO(payload), mode="r") as archive:
            validated = validate_zip_entries(archive, limits)
            project_entries = [
                (entry, normalized_name)
                for entry, normalized_name in validated
                if not entry.is_dir() and PurePosixPath(normalized_name).name.casefold() == "project.json"
            ]
            if not project_entries:
                raise ValueError("The ZIP does not contain a Folio project.json file.")
            if len(project_entries) != 1:
                raise ValueError("The ZIP contains multiple project.json candidates.")

            project_entry, _ = project_entries[0]
            try:
                project = json.loads(archive.read(project_entry).decode("utf-8"))
            except UnicodeDecodeError as exc:
                raise ValueError("The archived project.json is not UTF-8 text.") from exc
            except json.JSONDecodeError as exc:
                raise ValueError("The archived project.json is not valid JSON.") from exc
    except zipfile.BadZipFile as exc:
        raise ValueError("The selected file is not a valid ZIP archive.") from exc

    if not isinstance(project, dict):
        raise ValueError("The archived project.json must contain a JSON object.")
    return project
