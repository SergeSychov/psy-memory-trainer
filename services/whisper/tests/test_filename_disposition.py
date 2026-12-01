"""Content-Disposition filename parsing: RFC 5987 + latin1→utf-8 mojibake repair."""

from __future__ import annotations

import urllib.parse

from safe_http import clean_filename, filename_from_disposition, fix_mojibake_filename


CYR = "3_Системные модели семьи.pdf"
MOJI = CYR.encode("utf-8").decode("latin-1")


def test_fix_mojibake_recovers_cyrillic():
    assert MOJI != CYR
    assert "Системные" not in MOJI
    assert fix_mojibake_filename(MOJI) == CYR


def test_fix_mojibake_leaves_ascii_and_real_unicode():
    assert fix_mojibake_filename("Lecture 01.pdf") == "Lecture 01.pdf"
    assert fix_mojibake_filename(CYR) == CYR  # already UTF-8 text


def test_filename_star_rfc5987_utf8():
    encoded = urllib.parse.quote(CYR, safe="")
    header = f"attachment; filename*=UTF-8''{encoded}"
    assert filename_from_disposition(header) == CYR


def test_filename_star_preferred_over_mojibake_plain():
    encoded = urllib.parse.quote(CYR, safe="")
    header = f'attachment; filename="{MOJI}"; filename*=UTF-8\'\'{encoded}'
    assert filename_from_disposition(header) == CYR


def test_plain_filename_mojibake_repaired():
    header = f'attachment; filename="{MOJI}"'
    assert filename_from_disposition(header) == CYR


def test_clean_filename_repairs_mojibake():
    assert clean_filename(MOJI) == CYR


def test_filename_star_lowercase_charset():
    encoded = urllib.parse.quote("лекция.pdf", safe="")
    header = f"attachment; filename*=utf-8''{encoded}"
    assert filename_from_disposition(header) == "лекция.pdf"
