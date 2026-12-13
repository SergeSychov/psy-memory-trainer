"""PDF и DOCX как текст лекции: распознавание формата и извлечение текста.

Без LLM и без OCR. PDF читает `pdftotext` (poppler-utils): subprocess без shell, фиксированный
argv, таймаут, лимит страниц, вывод режется по лимиту символов. DOCX читает python-docx,
но сначала архив проверяется на «ZIP-бомбу» (число записей, распакованный размер, вложенные
архивы). Скан без текстового слоя → SourceError("pdf_scanned"). Слишком длинный текст или слишком
много страниц → SourceError("too_long_text"). В лог не пишутся ни имена файлов, ни текст.

Лимиты задаются константами ниже; env SOURCE_DOC_MAX_BYTES, SOURCE_DOC_MAX_PAGES,
SOURCE_EXTRACT_MAX_SEC, SOURCE_EXTRACT_MAX_CONCURRENT их переопределяют (имена без значений
лежат в .env.example). TEXT_MAX_CHARS совпадает с LIMITS.text_max_chars в n8n.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import threading
import zipfile
from pathlib import Path

from safe_http import SourceError

log = logging.getLogger("psy.whisper.source")

MIB = 1024 * 1024
DOC_LINK_MAX_BYTES = 40 * MIB
DOC_MAX_PAGES = 300
TEXT_MAX_CHARS = 250_000
SCAN_MIN_CHARS_PER_PAGE = 40
EXTRACT_TIMEOUT_SEC = 120
EXTRACT_MAX_CONCURRENT = 2

PDFINFO_TIMEOUT_SEC = 15
HEAD_SCAN_BYTES = 8 * 1024
# Предохранители DOCX (zip-бомба).
DOCX_MAX_ENTRIES = 2000
DOCX_MAX_UNCOMPRESSED = 256 * MIB
DOCX_MAX_XML_BYTES = 64 * MIB
DOCX_MAX_RATIO = 200  # распакованное / сжатое для одной записи крупнее 4 МиБ
DOCX_RATIO_FROM_BYTES = 4 * MIB
TEXT_FILE_MAX_BYTES = TEXT_MAX_CHARS * 4 + 4

DOC_KINDS = ("pdf", "docx")
PDF_MIME = "application/pdf"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
GENERIC_MIME = frozenset({"", "application/octet-stream", "binary/octet-stream", "application/force-download"})
DOCX_ALT_MIME = frozenset({"application/zip", "application/x-zip-compressed"})
PDF_ALT_MIME = frozenset({"application/x-pdf"})

_PAGES_RE = re.compile(rb"^Pages:\s+(\d+)\s*$", re.MULTILINE)
_APP_PAGES_RE = re.compile(rb"<Pages>\s*(\d+)\s*</Pages>")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0e-\x1f\x7f]")
_BLANK_RUNS_RE = re.compile(r"\n{3,}")


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    try:
        value = int(raw) if raw else default
    except ValueError:
        return default
    return max(minimum, value)


def doc_max_bytes() -> int:
    return _env_int("SOURCE_DOC_MAX_BYTES", DOC_LINK_MAX_BYTES)


def doc_max_pages() -> int:
    return _env_int("SOURCE_DOC_MAX_PAGES", DOC_MAX_PAGES)


def extract_timeout_sec() -> int:
    return _env_int("SOURCE_EXTRACT_MAX_SEC", EXTRACT_TIMEOUT_SEC, minimum=1)


def extract_max_concurrent() -> int:
    return _env_int("SOURCE_EXTRACT_MAX_CONCURRENT", EXTRACT_MAX_CONCURRENT)


# --- распознавание формата -----------------------------------------------------------


def _ext(name: str | None) -> str:
    return name.rsplit(".", 1)[-1].lower() if name and "." in name else ""


def claimed_kind(mime: str | None, name: str | None) -> str | None:
    """pdf | docx по MIME и расширению (без проверки содержимого)."""
    mime = (mime or "").split(";", 1)[0].strip().lower()
    ext = _ext(name)
    if mime == PDF_MIME or mime in PDF_ALT_MIME:
        return "pdf"
    if mime == DOCX_MIME:
        return "docx"
    if mime in GENERIC_MIME:
        if ext == "pdf":
            return "pdf"
        if ext == "docx":
            return "docx"
    elif mime in DOCX_ALT_MIME and ext == "docx":
        return "docx"
    return None


def zip_has_document(path: Path) -> bool:
    try:
        with zipfile.ZipFile(path) as archive:
            return "word/document.xml" in archive.namelist()
    except (zipfile.BadZipFile, OSError, ValueError, NotImplementedError, RuntimeError):
        return False


def detect_document(
    *,
    head: bytes | None = None,
    mime: str | None = None,
    name: str | None = None,
    path: Path | None = None,
) -> str | None:
    """pdf | docx | None.

    С path: решает содержимое (`%PDF`; ZIP с word/document.xml), MIME и имя не нужны.
    С head (первые байты тела): PDF по `%PDF-`; ZIP (`PK`) считается docx, если в голове
    виден word/document.xml или MIME/имя называют docx (архив целиком ещё не скачан).
    Без head и path: только заявка MIME/имени (`claimed_kind`).
    Если заявлен документ, а магия не совпала, результат None.
    """
    claimed = claimed_kind(mime, name)
    if path is not None:
        try:
            with path.open("rb") as handle:
                head = handle.read(HEAD_SCAN_BYTES)
        except OSError:
            return None
        if head.startswith(b"PK\x03\x04"):
            return "docx" if zip_has_document(path) else None
    if head is None:
        return claimed
    if b"%PDF-" in head[:1024]:
        return "pdf"
    if head[:4] == b"PK\x03\x04" and (claimed == "docx" or b"word/document.xml" in head):
        return "docx"
    return None


# --- общие помощники -----------------------------------------------------------------


def _normalize(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\f", "\n\n")
    text = _CTRL_RE.sub("", text)
    text = "\n".join(line.rstrip() for line in text.split("\n"))
    return _BLANK_RUNS_RE.sub("\n\n", text).strip()


def _squashed_len(text: str) -> int:
    return len(" ".join(text.split()))


def _too_long(reason: str) -> SourceError:
    return SourceError("too_long_text", 400, reason)


def _check_pages(pages: int | None) -> None:
    if pages is not None and pages > doc_max_pages():
        raise _too_long("pages")


# --- PDF -----------------------------------------------------------------------------


def _tool_env() -> dict[str, str]:
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C.UTF-8", "HOME": "/tmp"}


def _arg_path(path: Path) -> str:
    text = str(path)
    return text if not text.startswith("-") else "./" + text


def pdf_pages(path: Path) -> int | None:
    """Число страниц через pdfinfo. None, если утилиты нет или файл не читается."""
    if shutil.which("pdfinfo") is None:
        return None
    try:
        proc = subprocess.run(
            ["pdfinfo", _arg_path(path)],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=PDFINFO_TIMEOUT_SEC,
            env=_tool_env(),
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0:
        return None
    match = _PAGES_RE.search(proc.stdout[:65536])
    return int(match.group(1)) if match else None


def extract_pdf(path: Path) -> tuple[str, int]:
    """(текст, число страниц). Скан/пусто → pdf_scanned; длинный → too_long_text."""
    if shutil.which("pdftotext") is None:
        raise SourceError("extract_unavailable", 503, "pdftotext_missing")
    max_pages = doc_max_pages()
    timeout = extract_timeout_sec()
    pages_info = pdf_pages(path)
    _check_pages(pages_info)
    # Читаем на одну страницу больше лимита: так видно превышение без pdfinfo.
    cmd = [
        "pdftotext",
        "-q",
        "-f",
        "1",
        "-l",
        str(max_pages + 1),
        "-enc",
        "UTF-8",
        "-eol",
        "unix",
        _arg_path(path),
        "-",
    ]
    cap = TEXT_MAX_CHARS * 4 + 1024
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_tool_env(),
            close_fds=True,
        )
    except OSError:
        raise SourceError("extract_unavailable", 503, "pdftotext_start") from None
    timed_out = threading.Event()

    def _kill() -> None:
        timed_out.set()
        try:
            proc.kill()
        except OSError:
            pass

    timer = threading.Timer(float(timeout), _kill)
    timer.daemon = True
    timer.start()
    chunks: list[bytes] = []
    total = 0
    overflow = False
    try:
        assert proc.stdout is not None
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            total += len(chunk)
            chunks.append(chunk)
            if total > cap:
                overflow = True
                proc.kill()
                break
        proc.wait()
    finally:
        timer.cancel()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        if proc.stdout is not None:
            proc.stdout.close()
    if timed_out.is_set():
        raise SourceError("timeout", 504, "pdftotext_timeout")
    if overflow:
        raise _too_long("chars")
    if proc.returncode != 0:
        raise SourceError("unsupported_format", 400, "pdf_unreadable")
    raw = b"".join(chunks).decode("utf-8", "replace")
    form_feeds = raw.count("\f")
    pages = pages_info if pages_info is not None else form_feeds
    _check_pages(pages)
    if form_feeds > max_pages:
        raise _too_long("pages")
    text = _normalize(raw)
    if len(text) > TEXT_MAX_CHARS:
        raise _too_long("chars")
    if pages < 1:
        raise SourceError("unsupported_format", 400, "pdf_no_pages")
    if _squashed_len(text) < SCAN_MIN_CHARS_PER_PAGE * pages:
        raise SourceError("pdf_scanned", 400, "no_text_layer")
    return text, pages


# --- DOCX ----------------------------------------------------------------------------


def _bomb(reason: str) -> SourceError:
    log.warning("source reject reason=%s", reason)
    return SourceError("unsupported_format", 400, reason)


def check_docx_archive(path: Path) -> int | None:
    """Проверка архива до python-docx. Возвращает число страниц из docProps/app.xml (если есть)."""
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError, ValueError, NotImplementedError):
        raise _bomb("docx_not_zip") from None
    with archive:
        infos = archive.infolist()
        if len(infos) > DOCX_MAX_ENTRIES:
            raise _bomb("zip_entries")
        names = {info.filename for info in infos}
        if "word/document.xml" not in names:
            raise _bomb("docx_no_document")
        total = 0
        for info in infos:
            if info.flag_bits & 0x1:
                raise _bomb("zip_encrypted")
            # Вложенные архивы не открываем и не принимаем (embeddings .xlsx/.bin остаются: их не читаем).
            if info.filename.lower().endswith((".zip", ".jar", ".docx")):
                raise _bomb("zip_nested")
            size = info.file_size
            total += size
            if total > DOCX_MAX_UNCOMPRESSED:
                raise _bomb("zip_uncompressed")
            if info.filename == "word/document.xml" and size > DOCX_MAX_XML_BYTES:
                raise _bomb("zip_document_xml")
            if size > DOCX_RATIO_FROM_BYTES and size > info.compress_size * DOCX_MAX_RATIO:
                raise _bomb("zip_ratio")
        pages = None
        if "docProps/app.xml" in names:
            info = archive.getinfo("docProps/app.xml")
            if info.file_size <= 65536:
                try:
                    match = _APP_PAGES_RE.search(archive.read(info))
                except (zipfile.BadZipFile, OSError, RuntimeError):
                    match = None
                if match:
                    pages = int(match.group(1))
    return pages


def _iter_docx_blocks(document):
    """Абзацы и таблицы тела документа по порядку."""
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    parent = document.element.body
    for child in parent.iterchildren():
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "p":
            yield Paragraph(child, document)
        elif tag == "tbl":
            yield Table(child, document)


def extract_docx(path: Path) -> tuple[str, int | None]:
    """(текст, страницы из метаданных или None)."""
    pages = check_docx_archive(path)
    _check_pages(pages)
    try:
        from docx import Document

        document = Document(str(path))
        parts: list[str] = []
        total = 0
        for block in _iter_docx_blocks(document):
            if hasattr(block, "rows"):
                lines = []
                for row in block.rows:
                    seen: list[str] = []
                    for cell in row.cells:
                        cell_text = " ".join(cell.text.split())
                        if cell_text and (not seen or seen[-1] != cell_text):
                            seen.append(cell_text)
                    if seen:
                        lines.append(" | ".join(seen))
                piece = "\n".join(lines)
            else:
                piece = block.text
            if not piece:
                continue
            total += len(piece) + 1
            if total > TEXT_MAX_CHARS + 2000:
                raise _too_long("chars")
            parts.append(piece)
    except SourceError:
        raise
    except Exception:  # noqa: BLE001 - любой сбой разбора = нечитаемый файл
        raise SourceError("unsupported_format", 400, "docx_unreadable") from None
    text = _normalize("\n".join(parts))
    if len(text) > TEXT_MAX_CHARS:
        raise _too_long("chars")
    return text, pages


# --- текстовый файл ------------------------------------------------------------------


# --- PPTX ---------------------------------------------------------------------------

_SLIDE_XML_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_A_T_RE = re.compile(r"<a:t(?:\s[^>]*)?>(.*?)</a:t>", re.DOTALL)
_TAG_RE = re.compile(r"<[^>]+>")
_XML_ESC = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}


def _xml_unescape(text: str) -> str:
    def repl(match: re.Match[str]) -> str:
        token = match.group(1)
        if token in _XML_ESC:
            return _XML_ESC[token]
        if token.startswith("#") and token[1:].isdigit():
            return chr(int(token[1:]))
        return match.group(0)

    return re.sub(r"&([^;]+);", repl, text)


def check_pptx_archive(path: Path) -> int | None:
    """Та же проверка zip, что у DOCX. Нужен хотя бы один ppt/slides/slideN.xml."""
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError, ValueError, NotImplementedError):
        raise _bomb("pptx_not_zip") from None
    slides = 0
    with archive:
        infos = archive.infolist()
        if len(infos) > DOCX_MAX_ENTRIES:
            raise _bomb("zip_entries")
        total = 0
        for info in infos:
            if info.flag_bits & 0x1:
                raise _bomb("zip_encrypted")
            if info.filename.lower().endswith((".zip", ".jar", ".docx", ".pptx")):
                raise _bomb("zip_nested")
            size = info.file_size
            total += size
            if total > DOCX_MAX_UNCOMPRESSED:
                raise _bomb("zip_uncompressed")
            if _SLIDE_XML_RE.match(info.filename):
                slides += 1
                if size > DOCX_MAX_XML_BYTES:
                    raise _bomb("zip_slide_xml")
            if size > DOCX_RATIO_FROM_BYTES and size > info.compress_size * DOCX_MAX_RATIO:
                raise _bomb("zip_ratio")
        if slides < 1:
            raise _bomb("pptx_no_slides")
        pages = None
        if "docProps/app.xml" in archive.namelist():
            info = archive.getinfo("docProps/app.xml")
            if info.file_size <= 65536:
                try:
                    match = _APP_PAGES_RE.search(archive.read(info))
                except (zipfile.BadZipFile, OSError, RuntimeError):
                    match = None
                if match:
                    pages = int(match.group(1))
    return pages if pages is not None else slides


def extract_pptx(path: Path) -> tuple[str, int | None, bool]:
    """Текст слайдов по порядку slide1, slide2, …. (текст, число слайдов, обрезан ли лимитом)."""
    pages = check_pptx_archive(path)
    _check_pages(pages)
    parts: list[str] = []
    total = 0
    truncated = False
    try:
        with zipfile.ZipFile(path) as archive:
            slides = sorted(
                (name for name in archive.namelist() if _SLIDE_XML_RE.match(name)),
                key=lambda name: int(_SLIDE_XML_RE.match(name).group(1)),  # type: ignore[union-attr]
            )
            for name in slides:
                raw = archive.read(name)
                chunks = [_xml_unescape(_TAG_RE.sub("", piece)) for piece in _A_T_RE.findall(raw.decode("utf-8", "replace"))]
                piece = " ".join(part.strip() for part in chunks if part.strip())
                if not piece:
                    continue
                if total + len(piece) + 1 > TEXT_MAX_CHARS:
                    room = TEXT_MAX_CHARS - total
                    if room > 0:
                        parts.append(piece[:room])
                    truncated = True
                    break
                parts.append(piece)
                total += len(piece) + 1
    except SourceError:
        raise
    except (zipfile.BadZipFile, OSError, RuntimeError, ValueError):
        raise SourceError("unsupported_format", 400, "pptx_unreadable") from None
    text = _normalize("\n".join(parts))
    if len(text) > TEXT_MAX_CHARS:
        text = text[:TEXT_MAX_CHARS].rstrip()
        truncated = True
    return text, pages, truncated


def extract_plain(path: Path) -> str:
    with path.open("rb") as handle:
        raw = handle.read(TEXT_FILE_MAX_BYTES + 1)
    if len(raw) > TEXT_FILE_MAX_BYTES:
        raise _too_long("chars")
    text = _normalize(raw.decode("utf-8-sig", "replace"))
    if len(text) > TEXT_MAX_CHARS:
        raise _too_long("chars")
    return text


def extract_file(path: Path, kind: str) -> dict[str, object]:
    """kind: pdf | docx | text. Возвращает {text, chars, pages}."""
    pages: int | None
    if kind == "pdf":
        text, pages = extract_pdf(path)
    elif kind == "docx":
        text, pages = extract_docx(path)
    elif kind == "pptx":
        text, pages, truncated = extract_pptx(path)
        return {"text": text, "chars": len(text), "pages": pages, "truncated": truncated}
    elif kind == "text":
        text, pages = extract_plain(path), None
    else:
        raise SourceError("unsupported_format", 400, "kind")
    return {"text": text, "chars": len(text), "pages": pages, "truncated": False}


__all__ = [
    "DOC_KINDS",
    "DOC_LINK_MAX_BYTES",
    "DOC_MAX_PAGES",
    "SCAN_MIN_CHARS_PER_PAGE",
    "TEXT_MAX_CHARS",
    "check_docx_archive",
    "claimed_kind",
    "detect_document",
    "doc_max_bytes",
    "doc_max_pages",
    "extract_docx",
    "extract_file",
    "extract_max_concurrent",
    "extract_pdf",
    "extract_plain",
    "extract_pptx",
    "extract_timeout_sec",
    "pdf_pages",
]
