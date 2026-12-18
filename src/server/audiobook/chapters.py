"""Split normalised book text into chapters.

A heading is a whole paragraph (line) that looks like a chapter title:
- `第N章 title` and the same with 回/节/節/卷/集/部/篇/幕/话/話, N in Arabic,
  full-width or Chinese numerals, with optional spaces (`第 12 章`) and an optional
  Markdown `#` prefix;
- a fixed opener or closer: 序章, 楔子, 引子, 序言, 前言, 尾声, 后记, 终章, 番外...;
- `Chapter N` in English;
- a line that is only a number (`1`, `２.`, `十二`), but only in books without
  numbered headings (第N章 / Chapter N, where such lines are sub-sections), and only
  when such lines, in one style, count up from 1 in order: 1, 2, 3 ... (see
  _number_sequence_heads for the guards against lists, countdowns and contents pages).
Heading lines are at most MAX_HEADING_CHARS long, so a sentence that happens to begin
with 第三回 is not taken as a heading.

Sections with no body (a table of contents at the top of the file, or a volume heading
directly followed by its first chapter) are dropped. Text before the first heading
becomes a "preamble" section. A book with no headings is one "whole" section.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

MAX_HEADING_CHARS = 60

_NUM = r"[0-9０-９零〇一二三四五六七八九十百千万萬两兩]+"
_UNIT = r"[章回节節卷集部篇幕话話]"
# Words that start with a unit character but are ordinary prose: 第三回合, 第二部分 ...
_NOT_HEADING_AFTER_UNIT = r"(?!合|家|来|來|去|到|头|頭|课|課|分|门|門|团|團|入)"
_SEP = r"[\s:：、.．·•\-—_]*"

_NUMBERED_RE = re.compile(
    rf"^(?:#{{1,6}}\s*)?第\s*{_NUM}\s*{_UNIT}{_NOT_HEADING_AFTER_UNIT}{_SEP}(?P<rest>.*)$"
)
_SPECIAL_RE = re.compile(
    r"^(?:#{1,6}\s*)?(?:序章|序言|楔子|引子|前言|尾声|尾聲|后记|後記|终章|終章|"
    r"番外(?:篇|" + _NUM + r")?)(?:[\s:：、.．·•\-—_]+.*)?$"
)
_ENGLISH_RE = re.compile(r"^(?:#{1,6}\s*)?chapter\s+(?:\d+|[ivxlcdm]+)\b.*$", re.IGNORECASE)
_MARKDOWN_PREFIX_RE = re.compile(r"^#{1,6}\s*")
_BARE_NUMBER_RE = re.compile(
    r"^(?P<hash>#{1,6}\s*)?(?P<n>[0-9]{1,4}|[０-９]{1,4}|[一二三四五六七八九十百千零〇两兩]{1,10})"
    r"(?P<suffix>[.．、]?)$"
)


def _chinese_numerals() -> dict[str, int]:
    """Standard Chinese numerals 1-9999 (十二, 二十, 一百零五, 一千零一十, 两千 ...).

    A lookup table instead of a parser, so that only the standard forms count:
    colloquial 一百五 (150), 十两 (ten taels), 百, 零一 are not numerals here.
    """
    digits = "零一二三四五六七八九"
    table: dict[str, int] = {}
    for n in range(1, 10000):
        if n < 10:
            text = digits[n]
        elif n < 20:
            text = "十" + (digits[n % 10] if n % 10 else "")
        else:
            parts, started, gap = [], False, False
            for value, unit in ((1000, "千"), (100, "百"), (10, "十"), (1, "")):
                d = n // value % 10
                if d:
                    if gap:
                        parts.append("零")
                    parts.append(digits[d] + unit)
                    started, gap = True, False
                elif started:
                    gap = True
            text = "".join(parts)
        table[text] = n
        if text.startswith(("二百", "二千")):  # 两百, 两千 are as common as 二百, 二千
            for two in ("两", "兩"):
                table[two + text[1:]] = n
    return table


_CN_NUMERALS = _chinese_numerals()


def _number_and_style(paragraph: str) -> tuple[int, tuple[str, str, bool]] | None:
    """(value, style) of a line that is only a number, else None. The style (Arabic,
    full-width or Chinese; trailing mark; Markdown #) must be the same across a sequence."""
    m = _BARE_NUMBER_RE.match(paragraph.strip())
    if not m:
        return None
    n = m.group("n")
    if n[0] in "0123456789":
        value, kind = int(n), "arabic"
    elif n[0] in "０１２３４５６７８９":
        value, kind = int(n), "fullwidth"  # int() reads full-width digits
    else:
        value, kind = _CN_NUMERALS.get(n.replace("〇", "零"), 0), "chinese"
    if value == 0:
        return None
    return value, (kind, m.group("suffix"), bool(m.group("hash")))


def bare_number(paragraph: str) -> int | None:
    """The value of a line that is only a number, else None."""
    found = _number_and_style(paragraph)
    return found[0] if found else None


# Share of a style's number lines that must belong to the 1, 2, 3 ... sequence.
_MIN_SEQUENCE_SHARE = 0.8


def _number_sequence_heads(paragraphs: list[str]) -> list[int]:
    """Indexes of number-only lines that count 1, 2, 3 ... in order, in one style.

    A number line next to another number line (a table of contents, a countdown
    三/二/一) is skipped, except a 1 right after a run that reached 3 or more: the first
    part after a contents page. The sequence must hold at least two lines and at
    least 80% of that style's remaining number lines, so a book whose number lines are
    mostly something else (lists, dialogue) is not split on a few of them.
    """
    numbers = [_number_and_style(p) for p in paragraphs]
    candidates: dict[tuple, list[tuple[int, int]]] = {}
    for i, found in enumerate(numbers):
        if found is None:
            continue
        before = numbers[i - 1] if i > 0 else None
        after = numbers[i + 1] if i + 1 < len(numbers) else None
        if after is not None:
            continue
        if before is not None and not (found[0] == 1 and before[0] > 2):
            continue
        value, style = found
        candidates.setdefault(style, []).append((i, value))

    best: list[int] = []
    for lines in candidates.values():
        heads, expected = [], 1
        for i, value in lines:
            if value == expected:
                heads.append(i)
                expected += 1
        long_enough = len(heads) >= 2 and len(heads) > len(best)
        if long_enough and len(heads) >= _MIN_SEQUENCE_SHARE * len(lines):
            best = heads
    return best


@dataclass(frozen=True, slots=True)
class Chapter:
    index: int
    title: str
    kind: str  # "preamble" | "chapter" | "whole"
    heading: int | None  # paragraph index of the heading line, if any
    start: int  # first body paragraph (inclusive)
    end: int  # last body paragraph (exclusive)
    chars: int  # characters in the body paragraphs

    def to_json(self) -> dict:
        return {
            "index": self.index,
            "title": self.title,
            "kind": self.kind,
            "heading": self.heading,
            "start": self.start,
            "end": self.end,
            "chars": self.chars,
        }


def _numbered_heading(text: str) -> bool:
    return bool(_NUMBERED_RE.match(text) or _ENGLISH_RE.match(text))


def is_heading(paragraph: str) -> bool:
    """A named heading (第N章, 番外, Chapter N ...); number-only lines are handled apart."""
    text = paragraph.strip()
    if not text or len(text) > MAX_HEADING_CHARS:
        return False
    return bool(_numbered_heading(text) or _SPECIAL_RE.match(text))


def heading_title(paragraph: str) -> str:
    return _MARKDOWN_PREFIX_RE.sub("", paragraph.strip()).strip()


def split_chapters(paragraphs: list[str]) -> list[Chapter]:
    """Chapters over `paragraphs` (the non-empty lines from textio.paragraphs)."""
    heads = [i for i, p in enumerate(paragraphs) if is_heading(p)]
    has_numbered = any(_numbered_heading(paragraphs[i].strip()) for i in heads)
    if not has_numbered:
        heads = sorted(set(heads) | set(_number_sequence_heads(paragraphs)))

    def chars(start: int, end: int) -> int:
        return sum(len(p) for p in paragraphs[start:end])

    raw: list[tuple[str, str, int | None, int, int]] = []
    if not heads:
        if paragraphs:
            raw.append(("", "whole", None, 0, len(paragraphs)))
    else:
        if heads[0] > 0:
            raw.append(("", "preamble", None, 0, heads[0]))
        bounds = heads + [len(paragraphs)]
        for h, nxt in zip(bounds, bounds[1:]):
            raw.append((heading_title(paragraphs[h]), "chapter", h, h + 1, nxt))

    chapters: list[Chapter] = []
    for title, kind, heading, start, end in raw:
        if end <= start:
            continue  # table-of-contents entry or a volume heading with no text
        chapters.append(
            Chapter(len(chapters), title, kind, heading, start, end, chars(start, end))
        )
    return chapters
