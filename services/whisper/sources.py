"""Источники лекции по ссылке: проба и скачивание в /data.

Виды: yandex_public (публичная ссылка Яндекс Диска), gdrive_public («доступ по ссылке»
в Google Drive, без OAuth), direct_url (прямой https). Всё сетевое идёт через safe_http
(SSRF-защита, пиннинг IP, ручные редиректы). Ни URL, ни имена файлов в лог не пишутся.

Длительность для пробы берётся так: первые байты тела уходят в ffprobe через stdin.
ffprobe сам в сеть не ходит (иначе он обошёл бы пиннинг), поэтому у файла с moov в конце
длительность может остаться неизвестной, это штатно (`duration_sec: null`).
"""

from __future__ import annotations

import json
import logging
import mimetypes
import os
import re
import shutil
import subprocess
import time
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import documents
import safe_http
from safe_http import HTML_TYPES, Policy, SafeResponse, SourceError

log = logging.getLogger("psy.whisper.source")

KINDS = ("yandex_public", "gdrive_public", "direct_url")
# Hyphen first: `_` and `-` are literals in the character class.
GDRIVE_ID = re.compile(r"^[-A-Za-z0-9_]{10,200}$")
YANDEX_HOSTS = frozenset({"disk.yandex.ru", "disk.yandex.com", "yadi.sk"})
YANDEX_PATH = re.compile(r"^/[di]/[^/\s]{4,200}(/.*)?$")
GENERIC_MIME = frozenset({"", "application/octet-stream", "binary/octet-stream", "application/force-download"})
TEXT_MIME = frozenset({"text/plain", "text/markdown", "text/x-markdown"})
AUDIO_EXT = frozenset({"mp3", "m4a", "wav", "ogg", "oga", "opus", "flac", "aac", "wma", "amr", "aiff"})
VIDEO_EXT = frozenset({"mp4", "mkv", "webm", "mov", "avi", "m4v", "mpeg", "mpg", "3gp", "wmv", "flv", "ts"})
TEXT_EXT = frozenset({"txt", "md"})
# Не документы курса: старый Word, таблицы, презентации. Отдельный отказ unsupported_format.
OFFICE_OTHER_EXT = frozenset({"doc", "dot", "rtf", "odt", "ppt", "pptx", "pps", "xls", "xlsx", "ods", "odp", "pages"})
OFFICE_OTHER_MIME = frozenset(
    {
        "application/msword",
        "application/rtf",
        "text/rtf",
        "application/vnd.ms-powerpoint",
        "application/vnd.ms-excel",
        "application/vnd.oasis.opendocument.text",
        "application/vnd.oasis.opendocument.spreadsheet",
        "application/vnd.oasis.opendocument.presentation",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }
)
DOC_HEAD_BYTES = 1024 * 1024  # для pdf/docx голову читаем меньше, чем для медиа
PROBE_HEAD_BYTES = 8 * 1024 * 1024
FFPROBE_TIMEOUT_SEC = 15
CHUNK = 1024 * 1024
DISK_RECHECK_EVERY = 64  # чанков
DEFAULT_FETCH_MAX_SEC = 3300
DEFAULT_MIN_BYTES_PER_MIN = 64 * 1024
SPEED_WINDOW_SEC = 60.0
# MIME/контейнеры плейлистов и «картинка как видео» — не скачиваем как лекцию.
PLAYLIST_MIME_MARKERS = ("mpegurl", "scpls", "asx", "dash+xml")
UNSAFE_FORMAT_NAMES = frozenset({"hls", "concat", "sdp", "dash", "image2"})


@dataclass(frozen=True)
class SourceConfig:
    timeout_sec: float = 30.0
    probe_timeout_sec: float = 30.0
    fetch_max_sec: float = float(DEFAULT_FETCH_MAX_SEC)
    min_bytes_per_min: int = DEFAULT_MIN_BYTES_PER_MIN
    yandex_api_base: str = "https://cloud-api.yandex.net"
    gdrive_base: str = "https://drive.google.com"
    # Export host for docs.google.com/document/d/<id>/export (overridden in tests).
    gdocs_base: str = "https://docs.google.com"
    min_free_mb: int = 3072
    head_bytes: int = PROBE_HEAD_BYTES


@dataclass
class Opened:
    resp: SafeResponse
    name: str | None = None
    size: int | None = None
    mime: str | None = None
    kind_hint: str | None = None  # audio|video по метаданным провайдера


def _bad_link(reason: str) -> SourceError:
    log.warning("source reject reason=%s", reason)
    return SourceError("unsupported_link", 400, reason)


def gdrive_file_id(url: str) -> str:
    parts = urllib.parse.urlsplit(url.strip())
    host = (parts.hostname or "").lower()
    if parts.scheme.lower() != "https" or host != "drive.google.com":
        raise _bad_link("gdrive_host")
    match = re.match(r"^/file/(?:u/\d+/)?d/([^/?#]+)", parts.path)
    if match:
        file_id = match.group(1)
    elif parts.path in ("/open", "/uc"):
        ids = urllib.parse.parse_qs(parts.query).get("id") or []
        file_id = ids[0] if ids else ""
    else:
        raise _bad_link("gdrive_path")  # папки, docs и прочее
    if not GDRIVE_ID.match(file_id):
        raise _bad_link("gdrive_id")
    return file_id


def gdocs_document_id(url: str) -> str | None:
    """Id из https://docs.google.com/document/d/<id>/…; иначе None (не Docs-документ).

    Путь /document/u/N/d/<id>/… тоже принимается. Id — та же проверка, что у Drive.
    """
    parts = urllib.parse.urlsplit(url.strip())
    host = (parts.hostname or "").lower()
    if parts.scheme.lower() != "https" or host != "docs.google.com":
        return None
    match = re.match(r"^/document/(?:u/\d+/)?d/([^/?#]+)", parts.path or "")
    if not match:
        return None
    file_id = match.group(1)
    if not GDRIVE_ID.match(file_id):
        raise _bad_link("gdocs_id")
    return file_id


_GDOCS_TITLE_SUFFIX = re.compile(
    r"\s*[-–—]\s*(?:Google Docs|Документы Google)\s*$",
    re.IGNORECASE,
)
_GDOCS_GENERIC_NAMES = frozenset(
    {
        "document",
        "document.txt",
        "document.docx",
        "export",
        "export.txt",
        "export.docx",
        "untitled",
        "без названия",
        "google docs",
        "документы google",
    }
)
_OG_TITLE_RE = re.compile(
    rb'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']',
    re.I,
)
_OG_TITLE_RE_ALT = re.compile(
    rb'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:title["\']',
    re.I,
)
_HTML_TITLE_RE = re.compile(rb"<title[^>]*>([^<]*)</title>", re.I)
_GDOCS_TITLE_MAX = 80


def clean_gdocs_title(name: str | None) -> str | None:
    """Strip « - Google Docs» / «- Документы Google»; drop generic export names.

    Docs suffix is matched on the basename without export extension (suffix often
    sits before `.txt`). Plain Drive/direct names like `x.pdf` keep the extension.
    """
    if not name or not isinstance(name, str):
        return None
    stem = name.rsplit("/", 1)[-1].strip()
    if not stem:
        return None
    lower = stem.lower()
    base = stem
    for ext in (".txt", ".docx", ".doc", ".pdf"):
        if lower.endswith(ext):
            base = stem[: -len(ext)].rstrip()
            break
    had_docs_suffix = bool(_GDOCS_TITLE_SUFFIX.search(base))
    base = _GDOCS_TITLE_SUFFIX.sub("", base).strip()
    base_l = base.lower()
    if not base or base_l in _GDOCS_GENERIC_NAMES or lower in _GDOCS_GENERIC_NAMES:
        return None
    # Docs-suffixed export → title without extension; otherwise keep original stem.
    out = base if had_docs_suffix else stem
    cleaned = safe_http.clean_filename(out)
    if not cleaned or cleaned.lower() in _GDOCS_GENERIC_NAMES:
        return None
    return cleaned[:_GDOCS_TITLE_MAX]


def title_from_text(text: str | None, limit: int = _GDOCS_TITLE_MAX) -> str | None:
    if not text:
        return None
    for line in str(text).splitlines():
        s = line.strip()
        if s:
            return s[:limit].rstrip()
    return None


def gdocs_title_from_html(html: bytes) -> str | None:
    if not html:
        return None
    for pattern in (_OG_TITLE_RE, _OG_TITLE_RE_ALT, _HTML_TITLE_RE):
        match = pattern.search(html)
        if not match:
            continue
        raw = match.group(1)
        try:
            title = raw.decode("utf-8", "replace")
        except Exception:
            title = raw.decode("latin-1", "replace")
        title = (
            title.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&#39;", "'")
            .replace("&quot;", '"')
        )
        cleaned = clean_gdocs_title(title)
        if cleaned:
            return cleaned
    return None


def improve_doc_name(name: str | None, text: str | None = None) -> str | None:
    cleaned = clean_gdocs_title(name)
    if cleaned:
        return cleaned
    fallback = title_from_text(text)
    if fallback:
        return safe_http.clean_filename(fallback)[:_GDOCS_TITLE_MAX] or fallback[:_GDOCS_TITLE_MAX]
    return name


def _fetch_gdocs_html_title(
    doc_id: str, cfg: SourceConfig, policy: Policy, deadline: float | None
) -> str | None:
    """Best-effort title from /edit HTML (og:title / <title>). Never follows page links."""
    url = f"{cfg.gdocs_base}/document/d/{urllib.parse.quote(doc_id)}/edit"
    try:
        resp = safe_http.open_url(url, policy, timeout=cfg.timeout_sec, deadline=deadline)
    except SourceError:
        return None
    try:
        head = _read_head(resp, 64 * 1024)
    finally:
        resp.close()
    return gdocs_title_from_html(head)


def yandex_public_key(url: str) -> str:
    parts = urllib.parse.urlsplit(url.strip())
    host = (parts.hostname or "").lower()
    if (
        parts.scheme.lower() != "https"
        or host not in YANDEX_HOSTS
        or parts.username
        or parts.port not in (None, 443)
        or not YANDEX_PATH.match(parts.path)
    ):
        raise _bad_link("yandex_link")
    return urllib.parse.urlunsplit(("https", host, parts.path, "", ""))


def classify_media(mime: str | None, name: str | None, head: bytes | None = None) -> str | None:
    """audio | video | text | pdf | docx по MIME, расширению и (если есть) первым байтам. None — не понять.

    Плейлистные MIME (mpegurl / scpls / asx / dash+xml) — SourceError unsupported_type.
    Старый Word/Excel/PowerPoint — unsupported_format, документы Google — google_doc / folder.
    pdf/docx: MIME, имя (в том числе из Content-Disposition при octet-stream) или магия:
    `%PDF` / ZIP с word/document.xml. Если передан head, содержимое решает окончательно.
    """
    mime = (mime or "").split(";", 1)[0].strip().lower()
    if mime and any(marker in mime for marker in PLAYLIST_MIME_MARKERS):
        raise SourceError("unsupported_type", 400, "playlist_mime")
    if mime == "application/vnd.google-apps.folder":
        raise SourceError("folder", 400, "google_folder")
    if mime.startswith("application/vnd.google-apps."):
        raise SourceError("google_doc", 400, "google_native")
    ext = (name or "").rsplit(".", 1)[-1].lower() if name and "." in name else ""
    if mime in OFFICE_OTHER_MIME or (mime in GENERIC_MIME and ext in OFFICE_OTHER_EXT):
        raise SourceError("unsupported_format", 400, "office_other")
    if mime.startswith("audio/"):
        return "audio"
    if mime.startswith("video/"):
        return "video"
    doc = documents.detect_document(head=head, mime=mime, name=name)
    if doc:
        return doc
    if mime in TEXT_MIME:
        return "text"
    if mime in GENERIC_MIME or mime in ("application/ogg", "application/mp4"):
        if ext in AUDIO_EXT:
            return "audio"
        if ext in VIDEO_EXT:
            return "video"
        if ext in TEXT_EXT:
            return "text"
    return None


def reject_unsafe_container(path: Path | None = None, info: dict | None = None) -> None:
    """Отклоняет hls/concat/sdp/dash/image2 по format_name ffprobe."""
    payload = info if info is not None else (ffprobe_json(path=path) if path is not None else None)
    if not payload:
        return
    raw = ((payload.get("format") or {}).get("format_name") or "")
    names = {part.strip().lower() for part in str(raw).split(",") if part.strip()}
    bad = names & UNSAFE_FORMAT_NAMES
    if bad:
        raise SourceError("unsupported_type", 400, "unsafe_format")


def _name_from_url(url: str) -> str | None:
    last = urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1]
    return safe_http.clean_filename(urllib.parse.unquote(last)) if last else None


def _total_size(resp: SafeResponse) -> int | None:
    if resp.status == 206:
        rng = resp.headers.get("Content-Range") or ""
        match = re.search(r"/(\d+)$", rng.strip())
        return int(match.group(1)) if match else None
    return resp.content_length


def _open_media(url: str, cfg: SourceConfig, policy: Policy, deadline: float | None) -> SafeResponse:
    resp = safe_http.open_url(url, policy, timeout=cfg.timeout_sec, deadline=deadline)
    if resp.content_type in HTML_TYPES:
        resp.close()
        raise SourceError("not_public", 403, "html_instead_of_file")
    return resp


def _open_gdrive(url: str, cfg: SourceConfig, policy: Policy, deadline: float | None) -> SafeResponse:
    file_id = gdrive_file_id(url)
    base = f"{cfg.gdrive_base}/uc?export=download&id={urllib.parse.quote(file_id)}"
    resp = safe_http.open_url(base, policy, timeout=cfg.timeout_sec, deadline=deadline)
    if resp.content_type not in HTML_TYPES:
        return resp
    resp.close()
    # Единственный разрешённый шаг по HTML: подтверждение большого файла.
    # Ссылку строим сами с confirm=t, ссылки из страницы не читаем и не открываем.
    resp = safe_http.open_url(base + "&confirm=t", policy, timeout=cfg.timeout_sec, deadline=deadline)
    if resp.content_type in HTML_TYPES:
        resp.close()
        raise SourceError("not_public", 403, "html_instead_of_file")
    return resp


def _open_gdocs(doc_id: str, cfg: SourceConfig, policy: Policy, deadline: float | None) -> Opened:
    """Export Docs (и Office, открытых в Docs): сначала txt, затем docx.

    URL собираем сами: только /document/d/<id>/export?format=… на cfg.gdocs_base.
    Приватный / HTML / 403 → not_public (не unsupported_link).
    Имя: Content-Disposition → HTML title/og:title → запасной document.txt|docx.
    """
    base = f"{cfg.gdocs_base}/document/d/{urllib.parse.quote(doc_id)}/export"
    last_not_public: SourceError | None = None
    html_title: str | None | bool = False  # False = not tried yet
    for fmt, fallback_name, kind_hint, mime_hint in (
        ("txt", "document.txt", "text", "text/plain"),
        ("docx", "document.docx", None, documents.DOCX_MIME),
    ):
        export_url = f"{base}?format={fmt}"
        try:
            resp = safe_http.open_url(export_url, policy, timeout=cfg.timeout_sec, deadline=deadline)
        except SourceError as exc:
            if exc.code == "not_public" or exc.status in (401, 403, 404):
                last_not_public = (
                    exc if exc.code == "not_public" else SourceError("not_public", 403, exc.reason)
                )
                continue
            raise
        if resp.content_type in HTML_TYPES:
            resp.close()
            last_not_public = SourceError("not_public", 403, "gdocs_html")
            continue
        title = clean_gdocs_title(resp.filename())
        if not title:
            if html_title is False:
                html_title = _fetch_gdocs_html_title(doc_id, cfg, policy, deadline)
            title = html_title if isinstance(html_title, str) else None
        # Export always appends .txt/.docx; strip that once even for Office-named Docs
        # (e.g. disposition «FACES-III.doc.txt» → «FACES-III.doc»).
        if title:
            export_ext = f".{fmt}"
            if title.lower().endswith(export_ext) and len(title) > len(export_ext):
                title = title[: -len(export_ext)].rstrip() or title
        return Opened(resp, name=title or fallback_name, mime=mime_hint, kind_hint=kind_hint)
    if last_not_public is not None:
        raise last_not_public
    raise SourceError("not_public", 403, "gdocs_export_denied")


def _yandex_query(public_key: str, item_path: str | None) -> str:
    q = f"public_key={public_key}"
    if item_path:
        q += "&path=" + urllib.parse.quote(item_path, safe="")
    return q


def _open_yandex(
    url: str, cfg: SourceConfig, policy: Policy, deadline: float | None, item_path: str | None = None
) -> Opened:
    key = urllib.parse.quote(yandex_public_key(url), safe="")
    api = f"{cfg.yandex_api_base}/v1/disk/public/resources"
    meta = safe_http.read_json(
        f"{api}?{_yandex_query(key, item_path)}", policy, timeout=cfg.timeout_sec, deadline=deadline
    )
    if meta.get("type") != "file":
        log.warning("source reject reason=yandex_not_file")
        raise SourceError("folder", 400, "yandex_not_file")
    href = safe_http.read_json(
        f"{api}/download?{_yandex_query(key, item_path)}", policy, timeout=cfg.timeout_sec, deadline=deadline
    ).get("href")
    if not isinstance(href, str) or not href:
        raise SourceError("download_failed", 502, "yandex_no_href")
    size = meta.get("size")
    media_type = meta.get("media_type")
    mime = meta.get("mime_type") if isinstance(meta.get("mime_type"), str) else None
    resp = _open_media(href, cfg, policy, deadline)
    return Opened(
        resp,
        name=safe_http.clean_filename(meta["name"]) if isinstance(meta.get("name"), str) else None,
        size=size if isinstance(size, int) and size >= 0 else None,
        mime=mime,
        kind_hint=media_type if media_type in ("audio", "video") else None,
    )


# One past the product cap (60) so the card can say the folder is too big. No file bodies.
LIST_FILE_CAP = 61


def list_yandex_public_folder(url: str, cfg: SourceConfig, policy: Policy) -> dict[str, object]:
    """Public Yandex folder listing. No API key: the same public resources API as a single file."""
    key = urllib.parse.quote(yandex_public_key(url), safe="")
    api = f"{cfg.yandex_api_base}/v1/disk/public/resources"
    deadline = time.monotonic() + max(float(cfg.probe_timeout_sec), 5.0) * 8
    state = {"n": 0, "truncated": False}

    def load(path: str | None, offset: int) -> dict:
        query = f"{api}?public_key={key}&limit=100&offset={offset}"
        if path:
            query += "&path=" + urllib.parse.quote(path, safe="")
        return safe_http.read_json(query, policy, timeout=cfg.timeout_sec, deadline=deadline)

    def children(path: str | None, *, nested: bool) -> list:
        out: list = []
        offset = 0
        while state["n"] <= LIST_FILE_CAP:
            payload = load(path, offset)
            embedded = payload.get("_embedded") if isinstance(payload.get("_embedded"), dict) else {}
            batch = embedded.get("items") if isinstance(embedded, dict) else None
            batch = batch if isinstance(batch, list) else []
            for item in batch:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "dir":
                    name = str(item.get("name") or "")
                    child = item.get("path") if isinstance(item.get("path"), str) else None
                    if nested or name.startswith("_") or not child:
                        continue
                    out.append({**item, "_embedded": {"items": children(child, nested=True)}})
                    continue
                if item.get("type") != "file":
                    continue
                state["n"] += 1
                if state["n"] > LIST_FILE_CAP:
                    state["truncated"] = True
                    return out
                out.append(item)
            total = embedded.get("total") if isinstance(embedded, dict) else None
            offset += len(batch)
            if not batch or (isinstance(total, int) and offset >= total) or len(batch) < 100:
                break
        return out

    root = load(None, 0)
    if root.get("type") == "file":
        raise SourceError("folder", 400, "yandex_not_dir")
    if root.get("type") != "dir":
        raise SourceError("not_public", 403, "yandex_not_dir")
    # `load` already counted nothing; rebuild the first page through `children` (one extra request).
    listed = children(None, nested=False)
    return {"type": "dir", "name": root.get("name") if isinstance(root.get("name"), str) else "", "_embedded": {"items": listed}, "truncated": state["truncated"]}


def open_source(
    kind: str,
    url: str,
    cfg: SourceConfig,
    policy: Policy,
    deadline: float | None,
    item_path: str | None = None,
) -> Opened:
    if kind == "yandex_public":
        return _open_yandex(url, cfg, policy, deadline, item_path=item_path)
    if kind == "gdrive_public":
        doc_id = gdocs_document_id(url)
        if doc_id is not None:
            return _open_gdocs(doc_id, cfg, policy, deadline)
        return Opened(_open_gdrive(url, cfg, policy, deadline))
    if kind == "direct_url":
        try:
            return Opened(_open_media(url, cfg, policy, deadline))
        except SourceError as exc:
            # У прямой ссылки 404/410 — «файл пропал / битая ссылка», не «не публично».
            if exc.code == "not_public" and exc.reason in ("http_404", "http_410"):
                raise SourceError("download_failed", 502, exc.reason) from None
            raise
    raise _bad_link("kind")


def describe(opened: Opened) -> dict[str, object]:
    resp = opened.resp
    # Prefer opened.name (Docs sets a cleaned title in _open_gdocs); do not strip
    # extensions from Drive/direct files here — that would turn x.pdf into x.
    name = opened.name or resp.filename() or _name_from_url(resp.url)
    header_mime = resp.content_type
    mime = header_mime if header_mime not in GENERIC_MIME else (opened.mime or header_mime)
    size = opened.size if opened.size is not None else _total_size(resp)
    return {"name": name, "size_bytes": size, "mime": mime or None}


def ffprobe_ready() -> bool:
    return shutil.which("ffprobe") is not None


def ffprobe_json(*, data: bytes | None = None, path: Path | None = None) -> dict | None:
    """Метаданные через ffprobe. Байты идут в stdin, сеть ffprobe закрыта whitelist'ом."""
    if not ffprobe_ready():
        return None
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ]
    if path is not None:
        cmd += ["-i", str(path)]
    else:
        cmd += ["-i", "pipe:0"]
    try:
        proc = subprocess.run(
            cmd,
            input=data if path is None else None,
            capture_output=True,
            check=False,
            timeout=FFPROBE_TIMEOUT_SEC,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0 or not proc.stdout:
        return None
    try:
        payload = json.loads(proc.stdout.decode("utf-8", "replace"))
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def _kind_from_streams(info: dict | None) -> str | None:
    if not info:
        return None
    kinds = set()
    for stream in info.get("streams") or []:
        if stream.get("codec_type") == "video" and not (stream.get("disposition") or {}).get("attached_pic"):
            kinds.add("video")
        elif stream.get("codec_type") == "audio":
            kinds.add("audio")
    return "video" if "video" in kinds else ("audio" if "audio" in kinds else None)


def _duration(info: dict | None, size: int | None) -> float | None:
    if not info:
        return None
    fmt = info.get("format") or {}
    for raw in (fmt.get("duration"),):
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if value > 0:
            return round(value, 3)
    try:
        bit_rate = float(fmt.get("bit_rate") or 0)
    except (TypeError, ValueError):
        bit_rate = 0.0
    if size and bit_rate > 0:
        return round(size * 8 / bit_rate, 3)
    return None


def _read_head(resp: SafeResponse, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while total < limit:
        chunk = resp.read(min(CHUNK, limit - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    return b"".join(chunks)


def probe_url(kind: str, url: str, cfg: SourceConfig, policy: Policy) -> dict[str, object]:
    """Лёгкая проба: заголовки + первые байты в ffprobe. Общий дедлайн cfg.probe_timeout_sec.

    PDF/DOCX определяются по MIME/имени/магии и ffprobe не трогают; для них проверяется лимит
    размера документа по ссылке (DOC_LINK_MAX_BYTES). Текст документа проба не читает.
    """
    started = time.monotonic()
    deadline = started + cfg.probe_timeout_sec
    opened = open_source(kind, url, cfg, policy, deadline)
    try:
        meta = describe(opened)
        resolved = classify_media(str(meta["mime"] or ""), meta["name"]) or opened.kind_hint  # type: ignore[arg-type]
        info = None
        if resolved != "text":
            limit = DOC_HEAD_BYTES if resolved in documents.DOC_KINDS else cfg.head_bytes
            head = _read_head(opened.resp, limit)
            doc = documents.detect_document(head=head, mime=str(meta["mime"] or ""), name=meta["name"])  # type: ignore[arg-type]
            if doc:
                resolved = doc
            elif resolved in documents.DOC_KINDS:
                raise SourceError("unsupported_format", 400, "doc_magic_mismatch")
            else:
                info = ffprobe_json(data=head)
                if resolved is None:
                    resolved = _kind_from_streams(info)
    finally:
        opened.resp.close()
    if resolved is None:
        raise SourceError("unsupported_type", 400, "unknown_media_type")
    is_doc = resolved in documents.DOC_KINDS
    size = meta["size_bytes"]
    if is_doc and size is not None and size > documents.doc_max_bytes():  # type: ignore[operator]
        raise SourceError("too_large", 413, "doc_declared_size")
    duration = None if (resolved == "text" or is_doc) else _duration(info, size)  # type: ignore[arg-type]
    log.info(
        "source probe tag=%s kind=%s size=%s elapsed=%.3f",
        safe_http.url_tag(url),
        kind,
        meta["size_bytes"],
        time.monotonic() - started,
    )
    result = {**meta, "duration_sec": duration, "resolved_kind": resolved}
    if is_doc:
        result["pages"] = None  # страницы узнаём при извлечении текста
    return result


def probe_file(path: Path) -> dict[str, object]:
    size = path.stat().st_size
    name = path.name
    mime = mimetypes.guess_type(name)[0]
    resolved = classify_media(mime or "", name)
    info = None
    pages = None
    if resolved != "text":
        # Документ по содержимому файла (имя в inbox может быть любым).
        doc = documents.detect_document(path=path, mime=mime, name=name)
        if doc:
            resolved = doc
            pages = documents.pdf_pages(path) if doc == "pdf" else None
        elif resolved in documents.DOC_KINDS:
            raise SourceError("unsupported_format", 400, "doc_magic_mismatch")
        else:
            info = ffprobe_json(path=path)
            if resolved is None:
                resolved = _kind_from_streams(info)
    if resolved is None:
        raise SourceError("unsupported_type", 400, "unknown_media_type")
    is_doc = resolved in documents.DOC_KINDS
    duration = None if (resolved == "text" or is_doc) else _duration(info, size)
    log.info("source probe-file tag=%s size=%s", safe_http.url_tag(str(path)), size)
    result = {
        "name": name,
        "size_bytes": size,
        "mime": mime,
        "duration_sec": duration,
        "resolved_kind": resolved,
    }
    if is_doc:
        result["pages"] = pages
    return result


def fetch_url(
    kind: str,
    url: str,
    dst: Path,
    max_bytes: int,
    cfg: SourceConfig,
    policy: Policy,
    *,
    disk_free_mb: Callable[[Path], int],
    touch: Callable[[], None],
    item_path: str | None = None,
    declared_kind: str | None = None,
) -> dict[str, object]:
    """Стрим в <dst>.part, жёсткий max_bytes, общий дедлайн и мин. скорость. Под job-lock."""
    started = time.perf_counter()
    deadline = time.monotonic() + float(cfg.fetch_max_sec)
    opened = open_source(kind, url, cfg, policy, deadline, item_path=item_path)
    part = dst.with_name(dst.name + ".part")
    try:
        meta = describe(opened)
        # MIME плейлиста отсекаем до записи на диск.
        # pptx одиночная ссылка по-прежнему отклоняет (OFFICE_OTHER). Папка передаёт declared_kind.
        if declared_kind == "pptx":
            claimed = "pptx"
        else:
            claimed = classify_media(str(meta["mime"] or ""), meta["name"])  # type: ignore[arg-type]
        doc_kind: str | None = None
        if claimed in documents.DOC_KINDS or claimed in ("pptx", "text"):
            # Документ по ссылке: потолок 40 МБ (не 4 ГиБ медиа).
            max_bytes = min(max_bytes, documents.doc_max_bytes())
        size = meta["size_bytes"]
        if size is not None and size > max_bytes:  # type: ignore[operator]
            raise SourceError("too_large", 413, "declared_size")
        dst.parent.mkdir(parents=True, exist_ok=True)
        need = (int(size) // (1024 * 1024) if size else 0) + cfg.min_free_mb  # type: ignore[arg-type]
        if disk_free_mb(dst.parent) < need:
            raise SourceError("not enough disk space", 507, "disk_space")
        written = 0
        chunks = 0
        window_start = time.monotonic()
        window_bytes = 0
        with part.open("wb") as out:
            while True:
                if time.monotonic() > deadline:
                    raise SourceError("timeout", 504, "deadline")
                chunk = opened.resp.read(CHUNK)
                if not chunk:
                    break
                if written == 0:
                    # Первые байты: магия PDF/DOCX даёт документу его лимит, даже если MIME общий.
                    if declared_kind == "pptx":
                        doc_kind = "pptx" if chunk.startswith(b"PK") else None
                        if doc_kind is None:
                            raise SourceError("unsupported_format", 400, "pptx_magic")
                    else:
                        doc_kind = documents.detect_document(
                            head=chunk, mime=str(meta["mime"] or ""), name=meta["name"]  # type: ignore[arg-type]
                        )
                    if doc_kind:
                        max_bytes = min(max_bytes, documents.doc_max_bytes())
                    elif claimed in documents.DOC_KINDS:
                        raise SourceError("unsupported_format", 400, "doc_magic_mismatch")
                written += len(chunk)
                window_bytes += len(chunk)
                if written > max_bytes:
                    raise SourceError("too_large", 413, "actual_size")
                out.write(chunk)
                chunks += 1
                touch()
                now = time.monotonic()
                if now - window_start >= SPEED_WINDOW_SEC:
                    if window_bytes < int(cfg.min_bytes_per_min):
                        raise SourceError("timeout", 504, "too_slow")
                    window_start = now
                    window_bytes = 0
                if chunks % DISK_RECHECK_EVERY == 0 and disk_free_mb(dst.parent) < max(256, cfg.min_free_mb // 4):
                    raise SourceError("not enough disk space", 507, "disk_space_during")
        declared = opened.resp.content_length if opened.resp.status == 200 else None
        if declared is not None and written != declared:
            raise SourceError("download_failed", 502, "size_mismatch")
        if written == 0:
            raise SourceError("download_failed", 502, "empty_body")
        os.replace(part, dst)
        try:
            if not doc_kind:
                reject_unsafe_container(dst)
        except SourceError:
            # После rename отказ по format_name не должен оставлять файл в inbox.
            dst.unlink(missing_ok=True)
            raise
    except OSError:
        raise SourceError("download_failed", 502, "write_failed") from None
    finally:
        opened.resp.close()
        part.unlink(missing_ok=True)
    elapsed = round(time.perf_counter() - started, 3)
    if declared_kind == "pptx":
        resolved = "pptx"
    else:
        resolved = doc_kind or classify_media(str(meta["mime"] or ""), meta["name"]) or opened.kind_hint  # type: ignore[arg-type]
    log.info(
        "source fetch tag=%s kind=%s bytes=%s elapsed=%.3f",
        safe_http.url_tag(str(dst)),
        kind,
        written,
        elapsed,
    )
    return {
        "output_path": str(dst),
        "size_bytes": written,
        "name": meta["name"],
        "mime": meta["mime"],
        "resolved_kind": resolved,
        "elapsed_sec": elapsed,
    }
