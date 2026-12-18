"""Decode and normalise uploaded book text.

Uploads are parsed as text only. The bytes are decoded as UTF-8 (with or without a
BOM), UTF-16 with a BOM, or GB18030 (a superset of GBK/GB2312, common for Chinese TXT
files). Anything else is rejected. The result is NFC-normalised with "\n" line endings
and no control characters other than tab and newline.
"""

from __future__ import annotations

import codecs
import unicodedata


class TextError(ValueError):
    """The upload is not usable book text. `code` is stable and shown to the client."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# C0/C1 control characters except tab (\x09) and newline (\x0a); \r is handled first.
_CONTROL_TABLE = dict.fromkeys([*range(0x00, 0x09), *range(0x0B, 0x20), *range(0x7F, 0xA0)])
# More control characters than both of these means binary data, not text: a few stray
# ones (a BEL in an old TXT file) are only removed.
_MAX_CONTROL_COUNT = 8
_MAX_CONTROL_SHARE = 0.001

# Far above any real novel (a 5M-character book has about 200,000 paragraphs and a few
# thousand chapters); they keep a crafted file from inflating memory and chapters.json.
MAX_PARAGRAPHS = 1_000_000
MAX_CHAPTERS = 20_000


def decode_bytes(data: bytes | bytearray) -> str:
    """Decode uploaded bytes to str, or raise TextError("encoding")."""
    if data.startswith(codecs.BOM_UTF8):
        candidates = [("utf-8-sig", data)]
    elif data.startswith(codecs.BOM_UTF32_LE) or data.startswith(codecs.BOM_UTF32_BE):
        raise TextError("encoding", "UTF-32 text is not supported")
    elif data.startswith(codecs.BOM_UTF16_LE) or data.startswith(codecs.BOM_UTF16_BE):
        candidates = [("utf-16", data)]
    else:
        candidates = [("utf-8", data), ("gb18030", data)]
    for encoding, payload in candidates:
        try:
            return str(payload, encoding, errors="strict")
        except UnicodeDecodeError:
            continue
    raise TextError("encoding", "the file is not UTF-8, UTF-16 or GB18030 text")


def normalise(text: str) -> str:
    """NFC, "\n" line endings, no stray BOMs or control characters, no trailing spaces."""
    if "\x00" in text:
        raise TextError("not_text", "the file contains NUL characters")
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\ufeff", "")
    # Cheap shape check before the costly steps (translate, NFC, split).
    if text.count("\n") > 2 * MAX_PARAGRAPHS:
        raise TextError("too_many_lines", "the file has too many lines")
    cleaned = text.translate(_CONTROL_TABLE)
    controls = len(text) - len(cleaned)
    if controls > _MAX_CONTROL_COUNT and controls / len(text) > _MAX_CONTROL_SHARE:
        raise TextError("not_text", "the file contains too many control characters")
    text = cleaned
    if not unicodedata.is_normalized("NFC", text):
        text = unicodedata.normalize("NFC", text)
    lines = [line.rstrip() for line in text.split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines) + "\n" if lines else ""


def paragraphs(text: str) -> list[str]:
    """Non-empty lines of normalised text, stripped. Chapter ranges index into this list."""
    return [p for p in (line.strip() for line in text.split("\n")) if p]


def decode_upload(data: bytes | bytearray) -> str:
    """Bytes from the phone -> normalised text, or raise TextError."""
    if not data:
        raise TextError("empty", "the file is empty")
    text = normalise(decode_bytes(data))
    if not text.strip():
        raise TextError("empty", "the file has no text")
    return text


_TITLE_DROP = {"Cc", "Cf", "Co", "Cs", "Zl", "Zp"}
MAX_TITLE_CHARS = 120


def clean_title(raw: str | None) -> str:
    """A display title from client input: NFC, no control/format chars, one line, capped.

    The title is only ever displayed (as text, never HTML) and never used in a path.
    """
    if not raw:
        return ""
    text = unicodedata.normalize("NFC", raw)
    text = "".join(" " if unicodedata.category(c) in _TITLE_DROP else c for c in text)
    text = " ".join(text.split())
    return text[:MAX_TITLE_CHARS]
