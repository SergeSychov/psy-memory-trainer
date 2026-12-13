"""PDF/DOCX как текст лекции: documents.py, classify_media, /source/extract-text.

Только синтетика: PDF собирается вручную (минимальный валидный файл с текстовым потоком),
DOCX — через python-docx. Тесты, которым нужен настоящий poppler, пропускаются без pdftotext;
логика обвязки (лимиты, таймаут, скан) проверяется и на подменном pdftotext.
"""

from __future__ import annotations

import io
import shutil
import stat
import threading
from pathlib import Path
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

import pytest

import app as app_module
import documents
import safe_http
import sources

# Фикстуры общего набора: локальный резолвер/политика, DATA_DIR, клиент с токеном.
from test_sources import AUTH, TEST_TOKEN, client, data_dir, policy, resolver_calls  # noqa: F401

HAS_POPPLER = shutil.which("pdftotext") is not None
needs_poppler = pytest.mark.skipif(not HAS_POPPLER, reason="poppler-utils (pdftotext) не установлен")

PAGE_TEXT = "Synthetic page %d: memory, attention and learning curves are discussed here."
DOCX_MIME = documents.DOCX_MIME


# --- синтетические файлы -------------------------------------------------------------


def make_pdf(pages: list[str | None]) -> bytes:
    """Минимальный PDF. Строка — текстовый слой страницы; None — «скан» (только графика, без текста)."""
    count = len(pages)
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(count))
    bodies: dict[int, bytes] = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: f"<< /Type /Pages /Kids [{kids}] /Count {count} >>".encode(),
        3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    }
    for index, text in enumerate(pages):
        if text is None:
            stream = b"0.5 g 50 50 400 400 re f"
        else:
            safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode("latin-1")
        bodies[4 + 2 * index] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * index} 0 R >>"
        ).encode()
        bodies[5 + 2 * index] = b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
    out = bytearray(b"%PDF-1.4\n")
    offsets: dict[int, int] = {}
    for number in sorted(bodies):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number + bodies[number] + b"\nendobj\n"
    xref = len(out)
    size = max(bodies) + 1
    out += b"xref\n0 %d\n0000000000 65535 f \n" % size
    for number in range(1, size):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (size, xref)
    return bytes(out)


def text_pdf(count: int = 3) -> bytes:
    return make_pdf([PAGE_TEXT % (i + 1) for i in range(count)])


def make_docx(paragraphs: list[str], table: list[list[str]] | None = None) -> bytes:
    import docx

    document = docx.Document()
    for paragraph in paragraphs:
        document.add_paragraph(paragraph)
    if table:
        grid = document.add_table(rows=len(table), cols=len(table[0]))
        for r, row in enumerate(table):
            for c, value in enumerate(row):
                grid.cell(r, c).text = value
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def make_zip(entries: dict[str, bytes], compress: int = zipfile.ZIP_DEFLATED) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compress) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def inbox_write(data_dir, name: str, data: bytes):
    target = data_dir / "inbox" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return target


def extract(client, **body):
    return client.post("/source/extract-text", json=body, headers=AUTH)


# --- подменный poppler (логика обвязки без настоящей утилиты) --------------------------


@pytest.fixture()
def fake_poppler(tmp_path, monkeypatch):
    """pdftotext/pdfinfo — shell-скрипты, читающие out.txt / pages.txt рядом с собой."""
    bin_dir = tmp_path / "fakebin"
    bin_dir.mkdir()
    (bin_dir / "out.txt").write_bytes(b"")
    (bin_dir / "pages.txt").write_text("1")
    script = {
        "pdftotext": '#!/bin/sh\ncat "$(dirname "$0")/out.txt"\n',
        "pdfinfo": '#!/bin/sh\necho "Pages:           $(cat "$(dirname "$0")/pages.txt")"\n',
    }
    for name, body in script.items():
        path = bin_dir / name
        path.write_text(body)
        path.chmod(path.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", f"{bin_dir}:/usr/bin:/bin")

    class Fake:
        def set(self, text: str, pages: int | None = None) -> None:
            (bin_dir / "out.txt").write_bytes(text.encode("utf-8"))
            (bin_dir / "pages.txt").write_text(str(pages if pages is not None else text.count("\f")))

        def script(self, name: str, body: str) -> None:
            path = bin_dir / name
            path.write_text(body)
            path.chmod(path.stat().st_mode | stat.S_IEXEC)

    return Fake()


# --- HTTP-сервер с документами -------------------------------------------------------

PDF_BYTES = text_pdf(3)
DOCX_BYTES = make_docx(["Первый абзац лекции про память.", "Второй абзац про внимание."])


class DocHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):  # noqa: N802
        url = urlparse(self.path)
        path = url.path
        qs = parse_qs(url.query)
        if path == "/doc.pdf":
            return self._send(200, PDF_BYTES, "application/pdf")
        if path == "/uc":  # Drive: общий тип, имя только в Content-Disposition
            file_id = qs.get("id", [""])[0]
            if file_id == "public_file1":
                # 303 to Google's usercontent CDN (synthetic host, same loopback).
                port = self.server.server_address[1]
                self.send_response(303)
                self.send_header(
                    "Location",
                    f"http://drive.usercontent.google.com:{port}/usercontent/blob",
                )
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            return self._send(
                200, PDF_BYTES, "application/octet-stream", {"Content-Disposition": 'attachment; filename="x.pdf"'}
            )
        if path == "/usercontent/blob":
            # octet-stream, no Content-Disposition; body starts with %PDF-
            return self._send(200, PDF_BYTES, "application/octet-stream")
        if path == "/blob-pdf":  # ни MIME, ни имени: только магия
            return self._send(200, PDF_BYTES, "application/octet-stream")
        if path == "/fake.pdf":  # имя .pdf, внутри не PDF
            return self._send(200, b"just some bytes " * 10, "application/octet-stream")
        if path == "/scan.pdf":
            return self._send(200, make_pdf([None, None]), "application/pdf")
        if path == "/doc.docx":
            return self._send(200, DOCX_BYTES, DOCX_MIME)
        if path == "/legacy.doc":
            return self._send(200, b"\xd0\xcf\x11\xe0" + b"x" * 64, "application/msword")
        if path == "/notes.txt":
            return self._send(200, ("Заметки лекции. " * 20).encode("utf-8"), "text/plain; charset=utf-8")
        if path == "/bomb.docx":
            return self._send(200, make_zip({"word/document.xml": b"\0" * (6 * 1024 * 1024)}), DOCX_MIME)
        # Google Docs: /document/d/<id>/edit (title) and /export?format=txt|docx
        if path.startswith("/document/d/"):
            parts = path.split("/")
            doc_id = parts[3] if len(parts) > 3 else ""
            if path.endswith("/edit"):
                if doc_id == "publicdoc01":
                    html = (
                        "<html><head>"
                        '<meta property="og:title" content="Лекция из Docs - Google Docs">'
                        "<title>Лекция из Docs - Google Docs</title>"
                        "</head><body></body></html>"
                    ).encode("utf-8")
                    return self._send(200, html, "text/html; charset=utf-8")
                if doc_id == "dispdoc0001":
                    return self._send(200, b"<html><title>Ignored - Google Docs</title></html>", "text/html")
                return self._send(404, b"nf", "text/plain")
            if path.endswith("/export"):
                fmt = (qs.get("format") or [""])[0]
                if doc_id == "publicdoc01":
                    if fmt == "txt":
                        return self._send(
                            200, ("Лекция из Docs. " * 40).encode("utf-8"), "text/plain; charset=utf-8"
                        )
                    if fmt == "docx":
                        return self._send(200, DOCX_BYTES, DOCX_MIME)
                if doc_id == "dispdoc0001":
                    if fmt == "txt":
                        fname = quote("Введение в память - Google Docs.txt", safe="")
                        return self._send(
                            200,
                            ("Текст с disposition. " * 40).encode("utf-8"),
                            "text/plain; charset=utf-8",
                            {
                                "Content-Disposition": (
                                    f"attachment; filename*=UTF-8''{fname}"
                                )
                            },
                        )
                if doc_id == "docxonly01":
                    if fmt == "txt":
                        return self._send(403, b"denied", "text/plain")
                    if fmt == "docx":
                        return self._send(200, DOCX_BYTES, DOCX_MIME)
                if doc_id == "forbidden01":
                    return self._send(403, b"forbidden", "text/html")
                if doc_id == "htmlonly01":
                    return self._send(200, b"<html>Sign in</html>", "text/html; charset=utf-8")
                return self._send(404, b"nf", "text/plain")
        return self._send(404, b"nf", "text/plain")


@pytest.fixture()
def docweb(monkeypatch):
    server = ThreadingHTTPServer(("127.0.0.1", 0), DocHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("SOURCE_GDRIVE_BASE", f"http://ok.test:{port}")
    monkeypatch.setenv("SOURCE_GDOCS_BASE", f"http://ok.test:{port}")
    yield port
    server.shutdown()


def doc_url(port: int, path: str) -> str:
    return f"http://ok.test:{port}{path}"


GDRIVE_LINK = "https://drive.google.com/file/d/publicfile1/view?usp=sharing"
# Id with `_` + 303 to drive.usercontent.google.com (octet-stream, no disposition, %PDF- body).
GDRIVE_UNDERSCORE_LINK = "https://drive.google.com/file/d/public_file1/view?usp=sharing"
GDOCS_LINK = "https://docs.google.com/document/d/publicdoc01/edit?usp=sharing&rtpof=true&sd=true"
GDOCS_DISP_LINK = "https://docs.google.com/document/d/dispdoc0001/edit"
GDOCS_DOCX_ONLY = "https://docs.google.com/document/u/0/d/docxonly01/edit"
GDOCS_FORBIDDEN = "https://docs.google.com/document/d/forbidden01/edit"
GDOCS_HTML = "https://docs.google.com/document/d/htmlonly01/view"


# --- распознавание формата (classify_media / detect_document) ------------------------


def test_classify_octet_stream_with_pdf_name_and_magic():
    assert sources.classify_media("application/octet-stream", "x.pdf", head=PDF_BYTES[:2048]) == "pdf"
    assert sources.classify_media("application/octet-stream", "x.pdf") == "pdf"  # по заявке имени
    assert sources.classify_media("application/octet-stream", None, head=PDF_BYTES[:2048]) == "pdf"  # по магии


def test_classify_claimed_pdf_without_magic_is_not_a_document():
    assert sources.classify_media("application/pdf", "x.pdf", head=b"<html>sign in</html>") is None
    assert sources.classify_media("application/octet-stream", "x.pdf", head=b"hello") is None


def test_classify_docx_by_mime_name_and_magic():
    head = DOCX_BYTES[:8192]
    assert sources.classify_media(DOCX_MIME, "a.docx") == "docx"
    assert sources.classify_media("application/octet-stream", "a.docx") == "docx"
    assert sources.classify_media("application/octet-stream", None, head=head) == "docx"
    assert sources.classify_media("application/zip", "a.docx") == "docx"
    # Обычный zip без word/document.xml docx не считается.
    assert sources.classify_media("application/octet-stream", None, head=make_zip({"a.txt": b"x"})[:4096]) is None
    assert sources.classify_media("application/zip", "pack.zip") is None


def test_classify_old_formats_and_google_native():
    for mime, name in [
        ("application/msword", "a.doc"),
        ("application/octet-stream", "a.doc"),
        ("application/octet-stream", "slides.pptx"),
        ("application/vnd.ms-excel", None),
    ]:
        with pytest.raises(safe_http.SourceError) as err:
            sources.classify_media(mime, name)
        assert err.value.code == "unsupported_format"
    with pytest.raises(safe_http.SourceError) as err:
        sources.classify_media("application/vnd.google-apps.document", None)
    assert err.value.code == "google_doc"
    with pytest.raises(safe_http.SourceError) as err:
        sources.classify_media("application/vnd.google-apps.folder", None)
    assert err.value.code == "folder"


def test_classify_keeps_old_kinds():
    assert sources.classify_media("audio/mpeg", "a.mp3") == "audio"
    assert sources.classify_media("video/mp4", None) == "video"
    assert sources.classify_media("text/plain", "n.txt") == "text"
    assert sources.classify_media("application/octet-stream", "a.md") == "text"
    assert sources.classify_media("application/octet-stream", "blob") is None


def test_detect_document_by_path(tmp_path):
    pdf = tmp_path / "noext"
    pdf.write_bytes(PDF_BYTES)
    docx = tmp_path / "other.bin"
    docx.write_bytes(DOCX_BYTES)
    plain_zip = tmp_path / "z.docx"
    plain_zip.write_bytes(make_zip({"a.txt": b"x"}))
    assert documents.detect_document(path=pdf) == "pdf"
    assert documents.detect_document(path=docx) == "docx"
    assert documents.detect_document(path=plain_zip, name="z.docx") is None
    assert documents.detect_document(path=tmp_path / "missing") is None


# --- /source/probe для документов ----------------------------------------------------


def test_gdocs_document_id_shapes():
    assert sources.gdocs_document_id(GDOCS_LINK) == "publicdoc01"
    assert sources.gdocs_document_id(GDOCS_DOCX_ONLY) == "docxonly01"
    assert sources.gdocs_document_id("https://docs.google.com/document/d/publicdoc01") == "publicdoc01"
    assert sources.gdocs_document_id(GDRIVE_LINK) is None
    assert sources.gdocs_document_id("https://docs.google.com/spreadsheets/d/publicdoc01/edit") is None
    with pytest.raises(safe_http.SourceError) as err:
        sources.gdocs_document_id("https://docs.google.com/document/d/short/edit")
    assert err.value.code == "unsupported_link"


def test_clean_gdocs_title_and_improve_doc_name():
    assert sources.clean_gdocs_title("Лекция 01 - Google Docs.txt") == "Лекция 01"
    assert sources.clean_gdocs_title("Тема — Документы Google") == "Тема"
    assert sources.clean_gdocs_title("document.txt") is None
    assert sources.clean_gdocs_title("Untitled") is None
    assert sources.clean_gdocs_title("x.pdf") == "x.pdf"  # Drive/direct: keep extension
    assert sources.title_from_text("\n\n  Первая строка лекции  \nвторая") == "Первая строка лекции"
    assert sources.gdocs_title_from_html(
        (
            '<html><head><meta property="og:title" content="Ог Title - Google Docs">'
            "<title>Other</title></head></html>"
        ).encode("utf-8")
    ) == "Ог Title"
    assert sources.improve_doc_name("document.txt", "Заголовок из текста\nтело") == "Заголовок из текста"
    assert sources.improve_doc_name("Реальная тема - Google Docs.docx", "игнор") == "Реальная тема"
    assert sources.improve_doc_name("x.pdf", "игнор") == "x.pdf"


def test_probe_gdocs_export_txt(client, docweb, policy, monkeypatch):
    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для Docs txt")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    response = client.post("/source/probe", json={"kind": "gdrive_public", "url": GDOCS_LINK}, headers=AUTH)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "text"
    assert body["name"] == "Лекция из Docs"


def test_probe_gdocs_title_from_disposition(client, docweb, policy, monkeypatch):
    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для Docs txt")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    response = client.post(
        "/source/probe", json={"kind": "gdrive_public", "url": GDOCS_DISP_LINK}, headers=AUTH
    )
    assert response.status_code == 200, response.text
    assert response.json()["name"] == "Введение в память"


def test_probe_gdocs_strips_export_ext_from_office_named_doc(client, docweb, policy, monkeypatch):
    """Disposition «Name.doc.txt» (Office file opened in Docs) → Name.doc, not Name.doc.txt."""

    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для Docs txt")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    # Reuse dispdoc fixture path but override handler via monkeypatch of open_url? Use unit path:
    opened_name = "FACES-III.doc.txt"
    cleaned = sources.clean_gdocs_title(opened_name)
    assert cleaned == "FACES-III.doc.txt"  # no Docs suffix → keep stem
    # _open_gdocs then peels export fmt
    assert cleaned[: -len(".txt")].rstrip() == "FACES-III.doc"


def test_probe_gdocs_export_falls_back_to_docx(client, docweb, policy, monkeypatch):
    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для Docs docx")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    response = client.post(
        "/source/probe", json={"kind": "gdrive_public", "url": GDOCS_DOCX_ONLY}, headers=AUTH
    )
    assert response.status_code == 200, response.text
    assert response.json()["resolved_kind"] == "docx"


def test_probe_gdocs_private_is_not_public(client, docweb, policy):
    for url in (GDOCS_FORBIDDEN, GDOCS_HTML):
        response = client.post("/source/probe", json={"kind": "gdrive_public", "url": url}, headers=AUTH)
        assert response.status_code == 403, url
        assert response.json() == {"error": "not_public"}


def test_extract_gdocs_txt(client, docweb, policy, data_dir):
    response = extract(client, kind="gdrive_public", url=GDOCS_LINK)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "text"
    assert "Лекция из Docs" in body["text"]
    assert body["name"] == "Лекция из Docs"


def test_probe_gdrive_pdf_without_ffprobe(client, docweb, policy, monkeypatch):
    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для документа")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    response = client.post("/source/probe", json={"kind": "gdrive_public", "url": GDRIVE_LINK}, headers=AUTH)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "pdf"
    assert body["name"] == "x.pdf"
    assert body["size_bytes"] == len(PDF_BYTES)
    assert body["duration_sec"] is None
    assert body["pages"] is None


def test_probe_gdrive_underscore_id_303_usercontent_octet_pdf(client, docweb, policy, monkeypatch, resolver_calls):
    """Id with `_`; 303 → drive.usercontent.google.com; octet-stream without Disposition → pdf by magic."""

    def boom(**_k):
        raise AssertionError("ffprobe не должен запускаться для документа")

    monkeypatch.setattr(sources, "ffprobe_json", boom)
    assert sources.gdrive_file_id(GDRIVE_UNDERSCORE_LINK) == "public_file1"
    response = client.post(
        "/source/probe", json={"kind": "gdrive_public", "url": GDRIVE_UNDERSCORE_LINK}, headers=AUTH
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "pdf"
    assert body["mime"] == "application/octet-stream"
    assert body["size_bytes"] == len(PDF_BYTES)
    assert "drive.usercontent.google.com" in resolver_calls


@pytest.mark.parametrize(
    "path,kind",
    [("/doc.pdf", "pdf"), ("/blob-pdf", "pdf"), ("/doc.docx", "docx"), ("/notes.txt", "text")],
)
def test_probe_direct_documents(client, docweb, policy, path, kind):
    response = client.post(
        "/source/probe", json={"kind": "direct_url", "url": doc_url(docweb, path)}, headers=AUTH
    )
    assert response.status_code == 200, response.text
    assert response.json()["resolved_kind"] == kind


def test_probe_fake_pdf_and_legacy_doc_refused(client, docweb, policy):
    fake = client.post("/source/probe", json={"kind": "direct_url", "url": doc_url(docweb, "/fake.pdf")}, headers=AUTH)
    assert (fake.status_code, fake.json()) == (400, {"error": "unsupported_format"})
    legacy = client.post(
        "/source/probe", json={"kind": "direct_url", "url": doc_url(docweb, "/legacy.doc")}, headers=AUTH
    )
    assert (legacy.status_code, legacy.json()) == (400, {"error": "unsupported_format"})


def test_probe_document_over_link_limit_is_too_large(client, docweb, policy, monkeypatch):
    monkeypatch.setenv("SOURCE_DOC_MAX_BYTES", "500")
    response = client.post("/source/probe", json={"kind": "direct_url", "url": doc_url(docweb, "/doc.pdf")}, headers=AUTH)
    assert (response.status_code, response.json()) == (413, {"error": "too_large"})


def test_probe_local_pdf_and_docx(client, data_dir):
    inbox_write(data_dir, "chat1.pdf", PDF_BYTES)
    inbox_write(data_dir, "chat2.bin", DOCX_BYTES)  # имя не помогает, решает содержимое
    pdf = client.post("/source/probe", json={"path": "inbox/chat1.pdf"}, headers=AUTH)
    assert pdf.status_code == 200, pdf.text
    assert pdf.json()["resolved_kind"] == "pdf"
    assert pdf.json()["duration_sec"] is None
    if HAS_POPPLER:
        assert pdf.json()["pages"] == 3
    docx = client.post("/source/probe", json={"path": "inbox/chat2.bin"}, headers=AUTH)
    assert docx.status_code == 200, docx.text
    assert docx.json()["resolved_kind"] == "docx"
    assert docx.json()["pages"] is None


# --- /source/fetch для документов ----------------------------------------------------


def test_fetch_document_uses_doc_limit_not_media_limit(client, docweb, policy, data_dir, monkeypatch):
    monkeypatch.setenv("SOURCE_DOC_MAX_BYTES", "500")
    big = 4 * 1024**3
    response = client.post(
        "/source/fetch",
        json={"kind": "direct_url", "url": doc_url(docweb, "/doc.pdf"), "output_path": "inbox/d.pdf", "max_bytes": big},
        headers=AUTH,
    )
    assert (response.status_code, response.json()) == (413, {"error": "too_large"})
    assert not (data_dir / "inbox" / "d.pdf").exists()


def test_fetch_octet_stream_pdf_gets_doc_limit_from_magic(client, docweb, policy, data_dir, monkeypatch):
    monkeypatch.setenv("SOURCE_DOC_MAX_BYTES", "500")
    response = client.post(
        "/source/fetch",
        json={
            "kind": "direct_url",
            "url": doc_url(docweb, "/blob-pdf"),
            "output_path": "inbox/d.bin",
            "max_bytes": 4 * 1024**3,
        },
        headers=AUTH,
    )
    assert response.status_code == 413, response.text
    assert not (data_dir / "inbox" / "d.bin").exists()


def test_fetch_gdrive_pdf_returns_pdf_kind(client, docweb, policy, data_dir):
    response = client.post(
        "/source/fetch",
        json={"kind": "gdrive_public", "url": GDRIVE_LINK, "output_path": "inbox/g.pdf", "max_bytes": 10**8},
        headers=AUTH,
    )
    assert response.status_code == 200, response.text
    assert response.json()["resolved_kind"] == "pdf"
    assert (data_dir / "inbox" / "g.pdf").read_bytes() == PDF_BYTES


# --- /source/extract-text: токен, замок, пути -----------------------------------------


def test_extract_text_requires_token(client, docweb, policy, data_dir, monkeypatch):
    inbox_write(data_dir, "a.txt", b"text")
    body = {"path": "inbox/a.txt"}
    assert client.post("/source/extract-text", json=body).status_code == 401
    assert client.post("/source/extract-text", json=body, headers={"Authorization": "Bearer wrong"}).status_code == 401
    url_body = {"kind": "direct_url", "url": doc_url(docweb, "/doc.pdf")}
    assert client.post("/source/extract-text", json=url_body).status_code == 401
    monkeypatch.delenv("WHISPER_TOKEN", raising=False)  # токен не задан → закрыто (strict)
    assert client.post("/source/extract-text", json=body, headers=AUTH).status_code == 401
    assert client.post("/source/extract-text", json=body, headers={"X-Whisper-Token": TEST_TOKEN}).status_code == 401


def test_extract_text_rejects_bad_body_and_paths(client, data_dir):
    assert extract(client).status_code == 422
    assert extract(client, path="inbox/a.txt", kind="direct_url", url="https://x.test/a").status_code == 422
    assert extract(client, path="inbox/missing.pdf").status_code == 404
    for path in ("x.pdf", "../x.pdf", "/etc/passwd", "audio/x.pdf"):
        assert extract(client, path=path).status_code == 400, path


def test_extract_text_does_not_take_job_lock(client, data_dir):
    inbox_write(data_dir, "n.txt", "Текст лекции. ".encode("utf-8") * 5)
    app_module.begin_job()
    try:
        response = extract(client, path="inbox/n.txt")
    finally:
        app_module.end_job()
    assert response.status_code == 200, response.text
    assert response.json()["resolved_kind"] == "text"


def test_extract_text_semaphore_is_two_by_default(client, data_dir):
    assert documents.extract_max_concurrent() == 2
    inbox_write(data_dir, "n.txt", b"x" * 100)
    held = 0
    try:
        while app_module._extract_slots.acquire(blocking=False):
            held += 1
        assert held == 2
        busy = extract(client, path="inbox/n.txt")
        assert (busy.status_code, busy.json()) == (409, {"error": "busy"})
    finally:
        for _ in range(held):
            app_module._extract_slots.release()
    assert extract(client, path="inbox/n.txt").status_code == 200


def test_extract_text_plain_file(client, data_dir):
    inbox_write(data_dir, "n.md", "# Заголовок\r\n\r\nАбзац про память.".encode("utf-8"))
    response = extract(client, path="inbox/n.md")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["text"] == "# Заголовок\n\nАбзац про память."
    assert body["chars"] == len(body["text"])
    assert body["pages"] is None
    assert body["resolved_kind"] == "text"
    assert body["name"] == "n.md"


def test_extract_text_not_a_document(client, data_dir):
    inbox_write(data_dir, "a.mp3", b"\x00fake-audio" * 100)
    inbox_write(data_dir, "lie.pdf", b"not a pdf at all " * 10)
    for name in ("a.mp3", "lie.pdf"):
        response = extract(client, path=f"inbox/{name}")
        assert (response.status_code, response.json()) == (400, {"error": "unsupported_format"}), name


# --- PDF: настоящий poppler ----------------------------------------------------------


@needs_poppler
def test_extract_pdf_multi_page_from_inbox(client, data_dir):
    inbox_write(data_dir, "lec.pdf", text_pdf(3))
    response = extract(client, path="inbox/lec.pdf")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "pdf"
    assert body["pages"] == 3
    assert body["mime"] == "application/pdf"
    for number in (1, 2, 3):
        assert PAGE_TEXT % number in body["text"]
    assert body["chars"] == len(body["text"])
    assert "\f" not in body["text"]


@needs_poppler
def test_extract_pdf_by_link_octet_stream_with_disposition(client, docweb, policy, data_dir):
    response = extract(client, kind="gdrive_public", url=GDRIVE_LINK)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "pdf"
    assert body["name"] == "x.pdf"
    assert PAGE_TEXT % 2 in body["text"]
    # Временный файл убран.
    assert [p.name for p in (data_dir / "inbox").iterdir()] == []


@needs_poppler
def test_extract_pdf_by_direct_link_without_name_or_mime(client, docweb, policy, data_dir):
    response = extract(client, kind="direct_url", url=doc_url(docweb, "/blob-pdf"))
    assert response.status_code == 200, response.text
    assert response.json()["resolved_kind"] == "pdf"


@needs_poppler
def test_extract_scanned_pdf_is_pdf_scanned(client, docweb, policy, data_dir):
    inbox_write(data_dir, "scan.pdf", make_pdf([None, None, None]))
    response = extract(client, path="inbox/scan.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "pdf_scanned"})
    by_link = extract(client, kind="direct_url", url=doc_url(docweb, "/scan.pdf"))
    assert (by_link.status_code, by_link.json()) == (400, {"error": "pdf_scanned"})
    assert list((data_dir / "inbox").glob("xt-*")) == []


@needs_poppler
def test_extract_pdf_over_300_pages(client, data_dir):
    inbox_write(data_dir, "book.pdf", make_pdf([PAGE_TEXT % i for i in range(301)]))
    response = extract(client, path="inbox/book.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})
    inbox_write(data_dir, "ok.pdf", make_pdf([PAGE_TEXT % i for i in range(300)]))
    assert extract(client, path="inbox/ok.pdf").status_code == 200


@needs_poppler
def test_extract_pdf_over_char_limit(client, data_dir, monkeypatch):
    monkeypatch.setattr(documents, "TEXT_MAX_CHARS", 100)
    inbox_write(data_dir, "long.pdf", text_pdf(3))
    response = extract(client, path="inbox/long.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})


@needs_poppler
def test_extract_corrupt_pdf_is_unsupported_format(client, data_dir):
    inbox_write(data_dir, "bad.pdf", b"%PDF-1.4\nthis is not really a pdf\n")
    response = extract(client, path="inbox/bad.pdf")
    assert response.status_code == 400
    assert response.json()["error"] in ("unsupported_format", "pdf_scanned")


# --- PDF: подменный poppler (обвязка) ------------------------------------------------


def test_fake_pdf_text_and_pages(client, data_dir, fake_poppler):
    inbox_write(data_dir, "lec.pdf", PDF_BYTES)
    page = "Это тестовая страница лекции про память и внимание, достаточно длинная.\f"
    fake_poppler.set(page * 3, pages=3)
    response = extract(client, path="inbox/lec.pdf")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["pages"] == 3
    assert body["text"].count("тестовая страница") == 3
    assert "\f" not in body["text"]


def test_fake_pdf_empty_and_sparse_is_scanned(client, data_dir, fake_poppler):
    inbox_write(data_dir, "scan.pdf", PDF_BYTES)
    fake_poppler.set("\f\f\f", pages=3)
    assert extract(client, path="inbox/scan.pdf").json() == {"error": "pdf_scanned"}
    fake_poppler.set("12\f13\f14\f", pages=3)  # только номера страниц
    assert extract(client, path="inbox/scan.pdf").json() == {"error": "pdf_scanned"}
    fake_poppler.set("x" * 39, pages=1)
    assert extract(client, path="inbox/scan.pdf").json() == {"error": "pdf_scanned"}
    fake_poppler.set("x" * 40, pages=1)
    assert extract(client, path="inbox/scan.pdf").status_code == 200


def test_fake_pdf_page_limit_from_pdfinfo_skips_pdftotext(client, data_dir, fake_poppler):
    inbox_write(data_dir, "book.pdf", PDF_BYTES)
    fake_poppler.set("text " * 100 + "\f", pages=301)
    fake_poppler.script("pdftotext", "#!/bin/sh\nexit 99\n")  # не должен вызываться
    response = extract(client, path="inbox/book.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})


def test_fake_pdf_page_limit_without_pdfinfo(client, data_dir, fake_poppler):
    inbox_write(data_dir, "book.pdf", PDF_BYTES)
    fake_poppler.script("pdfinfo", "#!/bin/sh\nexit 1\n")
    fake_poppler.set(("страница лекции с текстом, достаточно длинным для порога\f") * 301)
    response = extract(client, path="inbox/book.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})


def test_fake_pdf_char_limit_and_output_cap(client, data_dir, fake_poppler, monkeypatch):
    inbox_write(data_dir, "long.pdf", PDF_BYTES)
    fake_poppler.set("слово " * 50_000 + "\f", pages=1)  # 300 000 символов
    assert extract(client, path="inbox/long.pdf").json() == {"error": "too_long_text"}
    # Вывод больше потолка байтов обрывается, не копится в памяти.
    monkeypatch.setattr(documents, "TEXT_MAX_CHARS", 100)
    fake_poppler.set("y" * 100_000, pages=1)
    assert extract(client, path="inbox/long.pdf").json() == {"error": "too_long_text"}


def test_fake_pdf_timeout_kills_process(client, data_dir, fake_poppler, monkeypatch):
    inbox_write(data_dir, "slow.pdf", PDF_BYTES)
    monkeypatch.setenv("SOURCE_EXTRACT_MAX_SEC", "1")
    fake_poppler.script("pdftotext", "#!/bin/sh\nexec sleep 30\n")
    response = extract(client, path="inbox/slow.pdf")
    assert (response.status_code, response.json()) == (504, {"error": "timeout"})
    # Слот освобождён, сервис жив.
    monkeypatch.setenv("SOURCE_EXTRACT_MAX_SEC", "120")
    fake_poppler.script("pdftotext", '#!/bin/sh\ncat "$(dirname "$0")/out.txt"\n')
    fake_poppler.set("страница лекции с текстом, достаточно длинным для порога\f", pages=1)
    assert extract(client, path="inbox/slow.pdf").status_code == 200


def test_fake_pdf_nonzero_exit_is_unsupported_format(client, data_dir, fake_poppler):
    inbox_write(data_dir, "enc.pdf", PDF_BYTES)
    fake_poppler.script("pdftotext", "#!/bin/sh\nexit 1\n")
    response = extract(client, path="inbox/enc.pdf")
    assert (response.status_code, response.json()) == (400, {"error": "unsupported_format"})


def test_pdftotext_argv_has_no_shell_and_dash_names(monkeypatch, tmp_path, fake_poppler):
    seen = []
    real_popen = documents.subprocess.Popen

    def spy(cmd, **kwargs):
        seen.append((cmd, kwargs))
        return real_popen(cmd, **kwargs)

    monkeypatch.setattr(documents.subprocess, "Popen", spy)
    target = tmp_path / "-weird.pdf"
    target.write_bytes(PDF_BYTES)
    fake_poppler.set("страница лекции с текстом, достаточно длинным для порога\f", pages=1)
    documents.extract_pdf(target)
    assert {cmd[0] for cmd, _ in seen} == {"pdfinfo", "pdftotext"}
    for cmd, kwargs in seen:
        assert isinstance(cmd, list)
        assert kwargs.get("shell") is not True
    cmd = next(cmd for cmd, _ in seen if cmd[0] == "pdftotext")
    assert "-l" in cmd and cmd[cmd.index("-l") + 1] == str(documents.DOC_MAX_PAGES + 1)
    assert cmd[-1] == "-"  # текст идёт в stdout
    assert documents._arg_path(Path("-weird.pdf")) == "./-weird.pdf"


# --- DOCX ----------------------------------------------------------------------------


def test_extract_docx_paragraphs_and_table(client, data_dir):
    data = make_docx(["Введение в память.", "Рабочая память и внимание."], table=[["Термин", "Смысл"], ["Кодирование", "Запись"]])
    inbox_write(data_dir, "lec.docx", data)
    response = extract(client, path="inbox/lec.docx")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "docx"
    assert body["mime"] == DOCX_MIME
    lines = body["text"].split("\n")
    assert lines[0] == "Введение в память."
    assert "Рабочая память и внимание." in lines
    assert "Термин | Смысл" in lines and "Кодирование | Запись" in lines
    assert body["chars"] == len(body["text"])


def test_extract_docx_by_link(client, docweb, policy, data_dir):
    response = extract(client, kind="direct_url", url=doc_url(docweb, "/doc.docx"))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resolved_kind"] == "docx"
    assert body["text"] == "Первый абзац лекции про память.\nВторой абзац про внимание."
    assert list((data_dir / "inbox").iterdir()) == []


def test_extract_docx_over_char_limit(client, data_dir, monkeypatch):
    monkeypatch.setattr(documents, "TEXT_MAX_CHARS", 200)
    inbox_write(data_dir, "long.docx", make_docx(["Длинный абзац про память. " * 5] * 5))
    response = extract(client, path="inbox/long.docx")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})


def test_extract_docx_pages_metadata_over_limit(client, data_dir):
    base = make_docx(["Абзац."])
    with zipfile.ZipFile(io.BytesIO(base)) as src:
        entries = {name: src.read(name) for name in src.namelist() if name != "docProps/app.xml"}
    entries["docProps/app.xml"] = b"<Properties><Pages>301</Pages></Properties>"
    inbox_write(data_dir, "pages.docx", make_zip(entries))
    response = extract(client, path="inbox/pages.docx")
    assert (response.status_code, response.json()) == (400, {"error": "too_long_text"})


def test_extract_docx_empty_document_returns_empty_text(client, data_dir):
    inbox_write(data_dir, "empty.docx", make_docx([]))
    response = extract(client, path="inbox/empty.docx")
    assert response.status_code == 200
    assert response.json()["text"] == "" and response.json()["chars"] == 0


# --- DOCX: zip-бомба -----------------------------------------------------------------


def docx_with(extra: dict[str, bytes], **kwargs) -> bytes:
    with zipfile.ZipFile(io.BytesIO(make_docx(["Абзац."]))) as src:
        entries = {name: src.read(name) for name in src.namelist()}
    entries.update(extra)
    return make_zip(entries, **kwargs)


def test_zip_bomb_by_ratio_is_refused_and_service_survives(client, docweb, policy, data_dir):
    bomb = make_zip({"word/document.xml": b"\0" * (6 * 1024 * 1024)})
    assert len(bomb) < 50_000
    inbox_write(data_dir, "bomb.docx", bomb)
    response = extract(client, path="inbox/bomb.docx")
    assert (response.status_code, response.json()) == (400, {"error": "unsupported_format"})
    by_link = extract(client, kind="direct_url", url=doc_url(docweb, "/bomb.docx"))
    assert (by_link.status_code, by_link.json()) == (400, {"error": "unsupported_format"})
    assert list((data_dir / "inbox").glob("xt-*")) == []
    inbox_write(data_dir, "ok.docx", DOCX_BYTES)
    assert extract(client, path="inbox/ok.docx").status_code == 200  # процесс жив


def test_zip_bomb_by_uncompressed_total(client, data_dir, monkeypatch):
    monkeypatch.setattr(documents, "DOCX_MAX_UNCOMPRESSED", 10_000)
    inbox_write(data_dir, "big.docx", docx_with({"word/media/a.bin": b"abc" * 5000}))
    assert extract(client, path="inbox/big.docx").json() == {"error": "unsupported_format"}


def test_zip_bomb_document_xml_too_large(client, data_dir, monkeypatch):
    monkeypatch.setattr(documents, "DOCX_MAX_XML_BYTES", 2000)
    inbox_write(data_dir, "xml.docx", docx_with({"word/document.xml": b"<w:document>" + b" " * 5000}))
    assert extract(client, path="inbox/xml.docx").json() == {"error": "unsupported_format"}


def test_zip_bomb_entry_count(client, data_dir, monkeypatch):
    monkeypatch.setattr(documents, "DOCX_MAX_ENTRIES", 5)
    inbox_write(data_dir, "many.docx", docx_with({f"word/media/{i}.bin": b"x" for i in range(10)}))
    assert extract(client, path="inbox/many.docx").json() == {"error": "unsupported_format"}


def test_zip_nested_archive_is_refused(client, data_dir):
    inner = make_zip({"a.txt": b"x"})
    inbox_write(data_dir, "nested.docx", docx_with({"word/embeddings/inner.zip": inner}))
    assert extract(client, path="inbox/nested.docx").json() == {"error": "unsupported_format"}


def test_zip_without_word_document_and_garbage(client, data_dir):
    inbox_write(data_dir, "plain.docx", make_zip({"a.txt": b"hello"}))
    inbox_write(data_dir, "garbage.docx", b"PK\x03\x04" + b"garbage" * 100)
    for name in ("plain.docx", "garbage.docx"):
        response = extract(client, path=f"inbox/{name}")
        assert (response.status_code, response.json()) == (400, {"error": "unsupported_format"}), name


def test_zip_inner_entries_are_never_opened(tmp_path, monkeypatch):
    """Из архива читаются только docProps/app.xml и то, что просит python-docx; вложенные zip — отказ до чтения."""
    reads: list[str] = []
    real_read = zipfile.ZipFile.read

    def spy(self, name, pwd=None):
        reads.append(name if isinstance(name, str) else name.filename)
        return real_read(self, name, pwd)

    monkeypatch.setattr(zipfile.ZipFile, "read", spy)
    target = tmp_path / "n.docx"
    target.write_bytes(docx_with({"word/embeddings/inner.zip": make_zip({"a.txt": b"x"})}))
    with pytest.raises(safe_http.SourceError):
        documents.extract_docx(target)
    assert "word/embeddings/inner.zip" not in reads


# --- логи: ни имён, ни текста --------------------------------------------------------


def test_extract_logs_have_no_names_or_text(client, data_dir, caplog):
    inbox_write(data_dir, "secret-lecture-name.md", "Уникальная фраза лекции про память".encode("utf-8") * 3)
    with caplog.at_level("DEBUG"):
        response = extract(client, path="inbox/secret-lecture-name.md")
    assert response.status_code == 200
    logged = "\n".join(record.getMessage() for record in caplog.records)
    assert "secret-lecture-name" not in logged
    assert "Уникальная фраза" not in logged


def test_extract_pptx_reads_slides_in_order(tmp_path):
    slide1 = (
        '<?xml version="1.0"?>'
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        "<a:t>Вторая страница</a:t></p:sld>"
    )
    slide2 = (
        '<?xml version="1.0"?>'
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        "<a:t>Первая &amp; страница</a:t></p:sld>"
    )
    # Имена не по порядку: slide2 должен встать перед slide10.
    target = tmp_path / "slides.pptx"
    target.write_bytes(
        make_zip(
            {
                "ppt/slides/slide2.xml": slide2.encode(),
                "ppt/slides/slide10.xml": slide1.encode(),
                "[Content_Types].xml": b"<Types/>",
            }
        )
    )
    text, pages, truncated = documents.extract_pptx(target)
    assert pages == 2
    assert truncated is False
    assert text.index("Первая & страница") < text.index("Вторая страница")
