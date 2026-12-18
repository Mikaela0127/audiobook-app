"""Quote segmentation, `quote-split/1` (docs/cast-format.md).

Inside a paragraph, text between an opening mark and its closing mark is a quote;
everything else is narration. `“…”` and `「…」` are both recognised. An opening mark
with no closing mark runs to the end of the paragraph (Chinese prose opens each
paragraph of a long speech and closes only the last). A closing mark with no opener
is narration. Quote spans include their marks. Chapter headings are never split.

The attribution model only labels the quotes found here; it never changes the cut.
"""

from __future__ import annotations

import hashlib

SEGMENTER = "quote-split/1"
_PAIRS = {"“": "”", "「": "」"}


def quote_spans(paragraph: str) -> list[tuple[int, int]]:
    """(start, end) of every quote, code point offsets, end exclusive."""
    spans: list[tuple[int, int]] = []
    closer = None
    start = 0
    for i, c in enumerate(paragraph):
        if closer is None:
            if c in _PAIRS:
                closer, start = _PAIRS[c], i
        elif c == closer:
            spans.append((start, i + 1))
            closer = None
    if closer is not None:
        spans.append((start, len(paragraph)))
    return spans


def text_hash(text: str) -> str:
    """First 16 hex digits of SHA-256 over the UTF-8 bytes."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
