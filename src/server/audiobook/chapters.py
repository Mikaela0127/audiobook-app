"""Split normalised book text into chapters.

A heading is a whole paragraph (line) that looks like a chapter title:
- `第N章 title` and the same with 回/节/節/卷/集/部/篇/幕/话/話, N in Arabic,
  full-width or Chinese numerals, with optional spaces (`第 12 章`) and an optional
  Markdown `#` prefix;
- a fixed opener or closer: 序章, 楔子, 引子, 序言, 前言, 尾声, 后记, 终章, 番外...;
- `Chapter N` in English;
- a line that is a number (`1`, `２.`, `十二`) or a number, a separator and a short
  title (`一·雾港`, `12、归来`, `3. Home`), but only when such lines, in one style, count
  up from 1 in order: 1, 2, 3 ... (see _number_sequence_heads for the guards against
  lists, countdowns and contents pages). In a book that also has 第N章 / Chapter N
  headings these are usually sub-sections, so the sequence is used only when it is
  longer than the named headings.
Heading lines are at most MAX_HEADING_CHARS long, so a sentence that happens to begin
with 第三回 is not taken as a heading.

Sections with no body (a table of contents at the top of the file, or a volume heading
directly followed by its first chapter) are dropped. Text before the first heading
becomes a "preamble" section. A book with no headings is one "whole" section.

Some files print each heading twice, as "154.第154章 雾港" and "第154章 雾港" on the next line.
The first line is then left out of every section, so that it is not read aloud.

A file that says itself where its chapters start (EPUB, DOCX ...) is split by
chapters_from_heads instead, with the same rules for sections.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .textio import MAX_TITLE_CHARS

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
    r"(?:(?P<suffix>[.．、]?)$|(?P<sep>\s*[·•・.．、:：\-—_]\s*|\s+)(?P<title>\S.*))"
)
# A title that ends like a sentence is prose that starts with a number (三天后，他走了。).
_SENTENCE_END = "。，；,;"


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
_CN_DIGITS = {c: i for i, c in enumerate("零一二三四五六七八九")} | {"〇": 0}


def _chinese_value(n: str, lenient: bool) -> int:
    """A Chinese numeral's value, or 0. When lenient (a number with a title after it),
    two forms common in headings count too: 十 without 一 after 百/千 (二百十一 = 211)
    and digit by digit (一〇五 = 105). A bare 一二 or 一零 is not taken as a number."""
    n = n.replace("〇", "零")
    if n in _CN_NUMERALS or not lenient:
        return _CN_NUMERALS.get(n, 0)
    fixed = re.sub(r"(?<=[百千零])十", "一十", n)
    if fixed in _CN_NUMERALS:
        return _CN_NUMERALS[fixed]
    if 2 <= len(n) <= 4 and all(c in _CN_DIGITS for c in n) and n[0] != "零":
        return int("".join(str(_CN_DIGITS[c]) for c in n))
    return 0


def _number_and_style(paragraph: str) -> tuple[int, tuple[str, str, bool]] | None:
    """(value, style) of a line that is only a number, else None. The style (Arabic,
    full-width or Chinese; trailing mark; Markdown #) must be the same across a sequence."""
    text = paragraph.strip()
    m = _BARE_NUMBER_RE.match(text)
    if not m or len(text) > MAX_HEADING_CHARS:
        return None
    title = m.group("title")
    if title is not None and title.rstrip()[-1] in _SENTENCE_END:
        return None
    n = m.group("n")
    if n[0] in "0123456789":
        value, kind = int(n), "arabic"
    elif n[0] in "０１２３４５６７８９":
        value, kind = int(n), "fullwidth"  # int() reads full-width digits
    else:
        value, kind = _chinese_value(n, lenient=title is not None), "chinese"
    if value == 0:
        return None
    if title is None:
        mark = m.group("suffix")
    else:  # 一·title and 一 · title are one style; 一、title is another
        sep = m.group("sep").strip()
        mark = "title" + (sep if sep in "-—_" else sep.replace("•", "·").replace("・", "·"))
    return value, (kind, mark, bool(m.group("hash")))


def bare_number(paragraph: str) -> int | None:
    """The value of a line that is only a number, else None."""
    found = _number_and_style(paragraph)
    return found[0] if found and not found[1][1].startswith("title") else None


# Share of a style's number lines that must belong to the 1, 2, 3 ... sequence.
_MIN_SEQUENCE_SHARE = 0.8
# Largest step from one heading number to the next: books skip or misnumber a few.
_MAX_SEQUENCE_STEP = 10


def _number_sequence_heads(paragraphs: list[str]) -> list[int]:
    """Indexes of number-only lines that count 1, 2, 3 ... in order, in one style.

    A number line next to another number line (a table of contents, a countdown
    三/二/一) is skipped, except a 1 right after a run that reached 3 or more: the first
    part after a contents page. The sequence starts at 1 and each next head is larger
    than the last by at most _MAX_SEQUENCE_STEP (a few chapters may be missing, misnumbered
    or written oddly). It must hold at least two lines and at least 80% of that style's
    remaining number lines, so a book whose number lines are mostly something else
    (lists, dialogue) is not split on a few of them.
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
        heads = _longest_chain(lines)
        long_enough = len(heads) >= 2 and len(heads) > len(best)
        if long_enough and len(heads) >= _MIN_SEQUENCE_SHARE * len(lines):
            best = heads
    return best


def _longest_chain(lines: list[tuple[int, int]]) -> list[int]:
    """Indexes of the longest run of lines, in order, whose values start at 1 and rise
    by 1 to _MAX_SEQUENCE_STEP each time (so a stray 7 between 1 and 2 is left out).
    best[v] is the longest chain so far ending at value v: O(lines x step)."""
    best: dict[int, tuple[int, int]] = {}  # value -> (length, position in lines)
    parent: list[int] = []
    end = (0, -1)
    for pos, (_, value) in enumerate(lines):
        if value == 1:
            here, prev = 1, -1
        else:
            options = [best[v] for v in range(max(1, value - _MAX_SEQUENCE_STEP), value) if v in best]
            if not options:
                parent.append(-1)
                continue
            length, prev = max(options)
            here = length + 1
        parent.append(prev)
        if here > best.get(value, (0, -1))[0]:
            best[value] = (here, pos)
        if here > end[0]:
            end = (here, pos)
    chain, pos = [], end[1]
    while pos >= 0:
        chain.append(lines[pos][0])
        pos = parent[pos]
    return chain[::-1]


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


# A numbered heading that may have the bare chapter number in front of it: 154.第154章 雾港.
_REPEATED_RE = re.compile(
    rf"^(?:[0-9０-９]{{1,5}}\s*[.．、:：]?\s*)?第\s*(?P<n>{_NUM})\s*(?P<unit>{_UNIT})"
    rf"{_NOT_HEADING_AFTER_UNIT}{_SEP}(?P<rest>.*)$"
)


_PROSE_RE = re.compile("[！？!?，,…”」]")
_NUMBER_PREFIX_RE = re.compile(r"^[0-9０-９]+\s*[.．、:：]?\s*(?=第)")


def _repeated(first: str, second: str) -> str | None:
    """Whether two lines in a row are one heading printed twice: "first" or "second", the
    one to keep, else None."""
    if len(first) > MAX_HEADING_CHARS or not is_heading(second):
        return None
    if "".join(first.split()) == "".join(second.split()):
        return "second"
    a, b = _REPEATED_RE.match(first), _NUMBERED_RE.match(second) and _REPEATED_RE.match(second)
    if not a or not b or (a["n"], a["unit"]) != (b["n"], b["unit"]):
        return None
    names = ["".join(m["rest"].split()) for m in (a, b)]
    twice_numbered = _NUMBER_PREFIX_RE.match(first)  # 154.第154章: this file prints both
    if _PROSE_RE.search(second) and names[1] not in names[0] and not twice_numbered:
        return None  # 第一章？他愣住了！ under a heading is what somebody says
    return "first" if names[0] and not names[1] else "second"


def _numbered_heading(text: str) -> bool:
    return bool(_NUMBERED_RE.match(text) or _ENGLISH_RE.match(text))


def is_heading(paragraph: str) -> bool:
    """A named heading (第N章, 番外, Chapter N ...); number-only lines are handled apart."""
    text = paragraph.strip()
    if not text or len(text) > MAX_HEADING_CHARS or "。" in text:
        return False  # a full stop means a sentence that starts like a heading
    return bool(_numbered_heading(text) or _SPECIAL_RE.match(text))


def heading_title(paragraph: str) -> str:
    return _MARKDOWN_PREFIX_RE.sub("", paragraph.strip()).strip()


def split_chapters(paragraphs: list[str]) -> list[Chapter]:
    """Chapters over `paragraphs` (the non-empty lines from textio.paragraphs)."""
    heads = [i for i, p in enumerate(paragraphs) if is_heading(p)]
    numbered = sum(1 for i in heads if _numbered_heading(paragraphs[i].strip()))
    sequence = _number_sequence_heads(paragraphs)
    if len(sequence) > numbered:
        # The book is numbered 1, 2, 3 ...: a few 第N章 lines in it are prose or quotes.
        specials = [i for i in heads if not _numbered_heading(paragraphs[i].strip())]
        heads = sorted(set(specials) | set(sequence))

    return _sections(paragraphs, [(i, heading_title(paragraphs[i])) for i in heads])


def chapters_from_heads(paragraphs: list[str], heads: list[tuple[int, str]]) -> list[Chapter]:
    """Chapters where the file itself says they start: (heading paragraph, title), ascending."""
    return _sections(paragraphs, [(i, title[:MAX_TITLE_CHARS]) for i, title in heads])


def _sections(paragraphs: list[str], heads: list[tuple[int, str]]) -> list[Chapter]:
    raw: list[tuple[str, str, int | None, int, int]] = []
    if not heads:
        if paragraphs:
            raw.append(("", "whole", None, 0, len(paragraphs)))
    else:
        def end_before(h: int, start: int) -> int:
            """Where the text before the heading `h` ends: without a first print of it."""
            return h - 1 if h > start and _repeated(paragraphs[h - 1], paragraphs[h]) else h

        if heads[0][0] > 0:
            raw.append(("", "preamble", None, 0, end_before(heads[0][0], 0)))
        body = 0  # where the text of the section before starts
        for n, (h, title) in enumerate(heads):
            start = h + 1
            nxt = heads[n + 1][0] if n + 1 < len(heads) else len(paragraphs)
            keep = _repeated(paragraphs[h], paragraphs[start]) if start < nxt else None
            if keep == "second":
                h, title = start, heading_title(paragraphs[start])
            elif h > body and _repeated(paragraphs[h - 1], paragraphs[h]) == "first":
                h -= 1
                title = _NUMBER_PREFIX_RE.sub("", heading_title(paragraphs[h]))
            start += keep is not None
            body = start
            raw.append((title, "chapter", h, start, end_before(nxt, start) if nxt < len(paragraphs) else nxt))

    chapters: list[Chapter] = []
    for title, kind, heading, start, end in raw:
        if end <= start:
            continue  # table-of-contents entry or a volume heading with no text
        chapters.append(
            Chapter(len(chapters), title, kind, heading, start, end,
                    sum(len(p) for p in paragraphs[start:end]))
        )
    return chapters
