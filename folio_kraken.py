"""Optional local Kraken OCR integration.

Kraken is never installed or configured by Folio. The operator must provide an
existing executable/model. Browser-facing status never exposes executable or
model paths.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

MAX_ALTO_BYTES = 32 * 1024 * 1024
MODEL_SUFFIXES = {".mlmodel", ".safetensors"}
VERSION_RE = re.compile(r"(\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9.]+)?)")


@dataclass(frozen=True)
class KrakenStatus:
    available: bool
    executable: str = ""
    version: str = ""
    model_path: str = ""
    model_id: str = ""
    error: str = ""


def _run_command(command: list[str], timeout: int = 300) -> subprocess.CompletedProcess[bytes]:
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


def _version_token(value: str) -> str:
    match = VERSION_RE.search(str(value or ""))
    return match.group(1) if match else ""


def _resolve_executable(value: str | os.PathLike[str] | None) -> str | None:
    if value:
        candidate = Path(value).expanduser()
        if candidate.is_file():
            return str(candidate.resolve())
        found = shutil.which(str(value))
        return found
    return shutil.which("kraken")


def _model_identity(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    safe_name = re.sub(r"[^A-Za-z0-9._+-]+", "-", path.name)[:100] or "model"
    return f"{safe_name}@sha256:{digest.hexdigest()[:24]}"


def detect_kraken(
    executable: str | os.PathLike[str] | None = None,
    model_path: str | os.PathLike[str] | None = None,
    *,
    runner: Callable[..., subprocess.CompletedProcess[bytes]] = _run_command,
) -> KrakenStatus:
    resolved = _resolve_executable(executable)
    if not resolved:
        return KrakenStatus(False, error="Kraken executable was not found.")
    version = ""
    try:
        result = runner([resolved, "--version"], timeout=15)
        output = (result.stdout or result.stderr or b"").decode("utf-8", errors="replace")
        version = _version_token(output)
        if result.returncode:
            return KrakenStatus(False, executable=resolved, version=version, error="Kraken could not report a usable version.")
    except (OSError, subprocess.SubprocessError):
        return KrakenStatus(False, executable=resolved, error="Kraken could not be started.")

    if not model_path:
        return KrakenStatus(False, executable=resolved, version=version, error="Kraken requires an explicitly configured local recognition model.")
    model = Path(model_path).expanduser()
    if not model.is_file() or model.suffix.lower() not in MODEL_SUFFIXES:
        return KrakenStatus(False, executable=resolved, version=version, error="The configured Kraken model is unavailable or unsupported.")
    try:
        model_id = _model_identity(model)
    except OSError:
        return KrakenStatus(False, executable=resolved, version=version, error="The configured Kraken model could not be read.")
    return KrakenStatus(True, executable=resolved, version=version, model_path=str(model.resolve()), model_id=model_id)


def public_kraken_status(status: KrakenStatus) -> dict:
    return {
        "available": bool(status.available),
        "version": status.version,
        "modelId": status.model_id,
        "error": "" if status.available else status.error,
    }


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _box(element: ET.Element) -> dict[str, float]:
    def number(name: str) -> float:
        try:
            return max(0.0, float(element.attrib.get(name, "0")))
        except ValueError:
            return 0.0
    return {"x": number("HPOS"), "y": number("VPOS"), "w": number("WIDTH"), "h": number("HEIGHT")}


def parse_kraken_alto(payload: bytes) -> tuple[list[dict], str]:
    if not payload or len(payload) > MAX_ALTO_BYTES:
        raise ValueError("Kraken ALTO output is empty or oversized.")
    if re.search(br"<!\s*(?:DOCTYPE|ENTITY)\b", payload, re.IGNORECASE):
        raise ValueError("Kraken ALTO output contains a forbidden document declaration.")
    try:
        root = ET.fromstring(payload)
    except ET.ParseError as exc:
        raise ValueError("Kraken ALTO output is malformed.") from exc

    lines: list[dict] = []
    for line in (element for element in root.iter() if _local_name(element.tag) == "TextLine"):
        parts: list[str] = []
        confidences: list[float] = []
        string_boxes: list[dict[str, float]] = []
        for child in line.iter():
            kind = _local_name(child.tag)
            if kind == "String":
                content = child.attrib.get("CONTENT", "")
                if content:
                    parts.append(content)
                try:
                    wc = float(child.attrib.get("WC", ""))
                    if 0 <= wc <= 1:
                        confidences.append(wc * 100)
                except ValueError:
                    pass
                string_boxes.append(_box(child))
            elif kind == "SP" and parts and not parts[-1].endswith(" "):
                parts.append(" ")
        text = "".join(parts).strip()
        if not text:
            continue
        bbox = _box(line)
        if not bbox["w"] or not bbox["h"]:
            useful = [box for box in string_boxes if box["w"] and box["h"]]
            if useful:
                left = min(box["x"] for box in useful)
                top = min(box["y"] for box in useful)
                right = max(box["x"] + box["w"] for box in useful)
                bottom = max(box["y"] + box["h"] for box in useful)
                bbox = {"x": left, "y": top, "w": right - left, "h": bottom - top}
        lines.append({
            "text": text,
            "confidence": sum(confidences) / len(confidences) if confidences else None,
            "bbox": bbox,
        })
    return lines, "\n".join(line["text"] for line in lines)


def run_kraken_ocr(
    image_bytes: bytes,
    extension: str,
    status: KrakenStatus,
    *,
    runner: Callable[..., subprocess.CompletedProcess[bytes]] = _run_command,
) -> dict:
    if not status.available or not status.executable or not status.model_path:
        raise RuntimeError(status.error or "Kraken OCR is unavailable.")
    if extension.lower() not in {"png", "jpg", "jpeg", "webp", "bmp", "tiff"}:
        raise ValueError("Kraken OCR received an unsupported image type.")
    with tempfile.TemporaryDirectory(prefix="folio-kraken-") as directory:
        source = Path(directory) / f"input.{extension.lower()}"
        output = Path(directory) / "output.xml"
        source.write_bytes(image_bytes)
        command = [
            status.executable, "-i", str(source), str(output), "--alto",
            "segment", "-bl", "ocr", "-m", status.model_path,
        ]
        try:
            process = runner(command, timeout=300)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("Kraken OCR exceeded the five-minute page timeout.") from exc
        except OSError as exc:
            raise RuntimeError("Kraken OCR could not be started.") from exc
        if process.returncode != 0 or not output.is_file():
            raise RuntimeError("Kraken OCR failed. Check the configured local model and installation.")
        if output.stat().st_size > MAX_ALTO_BYTES:
            raise RuntimeError("Kraken OCR output exceeds the Folio size limit.")
        lines, text = parse_kraken_alto(output.read_bytes())
        return {
            "engine": "kraken",
            "version": status.version,
            "modelId": status.model_id,
            "text": text,
            "lines": lines,
        }
