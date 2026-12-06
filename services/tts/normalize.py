"""Text normalization for Russian TTS (Piper).

Pure functions, no I/O: easy to unit-test. Keeps the same rules that were used
for the approved voice samples (abbreviations spelled out, numbers with % and №).
"""
from __future__ import annotations

import re

# (pattern, replacement); order matters: longer forms first.
RULES: list[tuple[str, str]] = [
    (r"\bPSY\s*2\.0\b", "пси два ноль"),
    (r"\bПСИ\s*2\.0\b", "пси два ноль"),
    (r"\bPSY\s*2\b", "пси два"),
    (r"\bГНМ\b", "гэ эн эм"),
    (r"\bСБП\b", "эс бэ пэ"),
    (r"\bВПФ\b", "вэ пэ эф"),
    (r"\bи\s+т\.\s*д\.", "и так далее"),
    (r"\bи\s+т\.\s*п\.", "и тому подобное"),
    (r"\bт\.\s*е\.", "то есть"),
    (r"\bт\.\s*д\.", "так далее"),
    (r"\bт\.\s*п\.", "тому подобное"),
    (r"№\s*(\d+)", r"номер \1"),
    (r"(\d+)\s*%", r"\1 процентов"),
]

_MARKDOWN = [
    (r"\*\*|__|`", ""),           # bold / code marks
    (r"^\s{0,3}#{1,6}\s*", ""),   # headings
    (r"^\s*[-*•–—]\s+", ""),      # bullets
    (r"<[^>]{1,40}>", ""),        # stray HTML tags (parse_mode HTML)
]


def normalize(text: str) -> str:
    """Return text ready for synthesis. Empty input -> empty string."""
    if not text:
        return ""
    s = str(text).replace("\r\n", "\n").replace("\r", "\n")
    s = s.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
    lines = []
    for line in s.split("\n"):
        for pat, rep in _MARKDOWN:
            line = re.sub(pat, rep, line)
        line = line.strip()
        if not line:
            continue
        # a line without final punctuation gets a period so Piper makes a pause
        if line[-1] not in ".!?…:;,":
            line += "."
        lines.append(line)
    s = " ".join(lines)
    for pat, rep in RULES:
        s = re.sub(pat, rep, s, flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def split_chunks(text: str, max_len: int = 350) -> list[str]:
    """Split by sentences into chunks of at most ~max_len chars (never empty)."""
    s = text.strip()
    if not s:
        return []
    parts = re.split(r"(?<=[.!?…])\s+", s)
    out: list[str] = []
    cur = ""
    for p in parts:
        if not p:
            continue
        while len(p) > max_len:  # very long sentence: cut at a comma or space
            cut = p.rfind(",", 0, max_len)
            if cut < max_len // 3:
                cut = p.rfind(" ", 0, max_len)
            if cut <= 0:
                cut = max_len
            head, p = p[: cut + 1].strip(), p[cut + 1 :].strip()
            if cur:
                out.append(cur)
                cur = ""
            out.append(head)
        if cur and len(cur) + 1 + len(p) > max_len:
            out.append(cur)
            cur = p
        else:
            cur = f"{cur} {p}".strip()
    if cur:
        out.append(cur)
    return out
