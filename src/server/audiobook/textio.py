"""Decode and normalise uploaded book text.

Uploads are parsed as text only. The bytes are decoded as UTF-8 (with or without a
BOM), UTF-16 with a BOM, GB18030 (a superset of GBK/GB2312, common for Simplified Chinese
TXT files) or Big5 (cp950 or Big5-HKSCS, common for Traditional Chinese TXT files).
Anything else is rejected. The result is NFC-normalised with "\n" line endings and no
control characters other than tab and newline.

Known limits: a file that mixes GB18030 and Big5 parts is read as one of them, so the
other part comes out garbled; a text with many kana and no full-width punctuation can be
taken for Big5; Big5 kana and Cyrillic are read in the ETEN layout that Big5-HKSCS and web
browsers use, so a file in the Big5-2003 layout gets the wrong kana; other legacy encodings
(Shift-JIS, EUC-KR, Latin-1) can pass as GB18030, as they did before Big5 was recognised.
"""

from __future__ import annotations

import codecs
import re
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


# GB18030 and Big5 share their byte ranges, so each usually decodes the other without an
# error, into nonsense. The surest sign of the right reading is full-width punctuation,
# which a Chinese novel uses on every line (one character in eight or so): a wrong reading
# has almost none, since GB18030 punctuation read as Big5 lands on other symbols and Big5
# punctuation read as GB18030 on rare or private-use characters.
_PUNCT = re.compile("[，。、！？：；「」『』“”‘’…（）《》—]")
_PUNCT_SHARE = 0.02  # a reading with less has no punctuation to judge by
# Without it (a file punctuated in ASCII, a few lines), nonsense still shows as characters
# a Chinese novel hardly uses: kana, Greek, Cyrillic, Hangul, bopomofo, pinyin and IPA
# letters, Kangxi radicals, private-use code points, small and vertical punctuation forms.
# Their share among the wide (non-ASCII, non-space) characters tells a right reading (near
# 0; a few percent with Japanese names) from a wrong one (Big5 read as GB18030: 0.24 or
# more; GB18030 read as Big5: 0.1 or more, since punctuation lands there).
_ODD = re.compile(
    "[\u0100-\u02ff\u0370-\u04ff\u1100-\u11ff\u2e80-\u2fdf\u3040-\u312f\u3130-\u318f"
    "\u31f0-\u31ff\uac00-\ud7af\ue000-\uf8ff\ufe30-\ufe6f\uff61-\uff9f]"
)
_PLAIN = re.compile(r"[\x00-\x7f\s]")
_MARK = "\ufffd"  # where a lenient reading met a byte sequence it could not read
_ODD_CLEAN = 0.02  # a GB18030 reading this clean is taken without comparing
_ODD_CEILING = 0.20  # a reading odder than this is never taken: the upload is refused
_MARK_SHARE = 0.01  # marks a reading may have when oddness decides (at least one)
_FEW = 50  # below this many wide characters the shares say little


def _count(pattern: re.Pattern[str], text: str) -> int:
    """How many characters of text the one-character pattern matches. One copy of the text,
    where findall would make an object per match (millions in a 32 MiB upload)."""
    return len(text) - len(pattern.sub("", text))


class _Reading:
    """A decoding of the upload, with what its characters say about it."""

    def __init__(self, text: str):
        self.text = text
        self.wide = max(1, len(_PLAIN.sub("", text)))
        self.marks = text.count(_MARK)
        self.odd = _count(_ODD, text) / self.wide
        self.punct = _count(_PUNCT, text) / self.wide

    def few_marks(self) -> bool:
        return self.marks <= max(1, _MARK_SHARE * self.wide)


def _skip_pair(error: UnicodeDecodeError) -> tuple[str, int]:
    """Replace a Big5 byte pair no table knows by one mark and go on after the pair.

    The standard "replace" handler skips only the lead byte, so the trail byte would pair
    with the next character's lead byte and garble everything after it. A byte that can be
    neither a trail nor the start of a pair here (0x80 to 0xA0 after a lead) goes with it.
    """
    data, at = error.object, error.start
    if 0x81 <= data[at] <= 0xFE and at + 1 < len(data):
        trail = data[at + 1]
        if 0x40 <= trail <= 0x7E or 0x80 <= trail <= 0xFE:
            return _MARK, at + 2
    return _MARK, at + 1


codecs.register_error("audiobook-big5-pair", _skip_pair)

def _eten_block() -> re.Pattern[str]:
    """The characters Big5-HKSCS reads only from the ETEN block (C6A1-C6FE, C740-C8FE:
    kana, Cyrillic, circled numbers). Big5-HKSCS reads that block as Taiwanese Big5 files
    use it; Python's cp950 does not. Elsewhere cp950 is kept, since it differs from HKSCS
    in 12 punctuation marks (for example A1E3 is "～" in cp950 and "∼" in HKSCS)."""
    inside: set[str] = set()
    outside: set[str] = set()
    for lead in range(0x81, 0xFF):
        for trail in (*range(0x40, 0x7F), *range(0xA1, 0xFF)):
            try:
                char = bytes((lead, trail)).decode("big5hkscs")
            except UnicodeDecodeError:
                continue
            eten = (lead == 0xC6 and trail >= 0xA1) or lead in (0xC7, 0xC8)
            (inside if eten else outside).add(char)
    return re.compile("[" + "".join(re.escape(c) for c in sorted(inside - outside) if len(c) == 1) + "]")


# Searched in the Big5-HKSCS reading of a line: a character class, so the time is linear
# in the line, which can be the whole upload when it has no newline.
_ETEN = _eten_block()


def _strict(data: bytes | bytearray, encoding: str) -> str | None:
    try:
        return str(data, encoding, errors="strict")
    except UnicodeDecodeError:
        return None


# Characters only Big5-HKSCS has that written Cantonese uses all the time. Without them the
# book is taken to be Taiwanese, where a pair outside cp950 is a user-defined character
# (造字): it gets a mark, not the unrelated Hong Kong character HKSCS has at that place.
_CANTONESE = re.compile("[咗啲嘅喺嘢哋嚟嗰嘥]")


def _big5_line(line: bytes, hong_kong: bool, eten: bool) -> str:
    """One line as Big5: the table that reads all of it, else the one with fewer marks."""
    if eten:
        tables: tuple[str, ...] = ("big5hkscs", "cp950")
    elif hong_kong:
        tables = ("cp950", "big5hkscs")
    else:
        tables = ("cp950",)
    for table in tables:
        text = _strict(line, table)
        if text is not None:
            return text
    readings = [str(line, table, errors="audiobook-big5-pair") for table in tables]
    return min(readings, key=lambda text: text.count(_MARK))


def _big5(data: bytes | bytearray) -> str:
    """The upload read as Big5, line by line, so a bad pair or a Hong Kong character
    affects only its own line. A newline byte cannot be part of a Big5 pair."""
    data = bytes(data)
    # The pair handler keeps every newline byte, so this reading has the same lines.
    hkscs = str(data, "big5hkscs", errors="audiobook-big5-pair")
    hong_kong = _CANTONESE.search(hkscs) is not None
    return "\n".join(
        _big5_line(line, hong_kong, _ETEN.search(text) is not None)
        for line, text in zip(data.split(b"\n"), hkscs.split("\n"), strict=True)
    )


def _partly_utf8(data: bytes | bytearray) -> bool:
    """Whether part of the file is UTF-8 (chapters pasted together from different sources).

    Read as GB18030 or Big5 that part would come out garbled, so such a file is refused, as
    it was before Big5 was recognised. The sign is UTF-8 punctuation: its three-byte forms
    turn up in GB18030 or Big5 text only by chance, a few times in a million characters.
    """
    found = _count(_PUNCT, str(data, "utf-8", errors="replace"))
    return found >= max(10, len(data) // 10_000)


def _chinese(data: bytes | bytearray) -> str | None:
    """GB18030 or Big5, whichever reads as Chinese; None when neither does."""
    strict_gb = _strict(data, "gb18030")
    gb = _Reading(strict_gb if strict_gb is not None else str(data, "gb18030", errors="replace"))
    if strict_gb is not None and gb.odd <= _ODD_CLEAN:
        return gb.text
    big5 = _Reading(_big5(data))
    # Punctuation decides when one reading has it and the other hardly any, even with
    # marks, as long as there are fewer marks than punctuation: a name written with a
    # user-defined character (造字) can repeat all through a book. Both readings having
    # punctuation means a file that mixes the two encodings; then oddness picks one.
    best, other = sorted((gb, big5), key=lambda reading: reading.punct, reverse=True)
    if (
        best.punct >= _PUNCT_SHARE
        and other.punct * 4 <= best.punct
        and best.marks < best.punct * best.wide
    ):
        return best.text
    readings = [reading for reading in (gb, big5) if reading.few_marks()]
    if not readings:
        return None
    if big5.wide < _FEW:
        # A few lines: the shares are rough. Big5 only when it reads clean and GB18030
        # does not; otherwise GB18030, as before Big5 was recognised.
        if big5.marks == 0 and big5.odd <= _ODD_CLEAN:
            return big5.text
        if strict_gb is not None:
            return gb.text
    usable = [reading for reading in readings if reading.odd <= _ODD_CEILING]
    if not usable:
        return None
    return min(usable, key=lambda reading: reading.odd + reading.marks / reading.wide).text


def decode_bytes(data: bytes | bytearray) -> str:
    """Decode uploaded bytes to str, or raise TextError("encoding")."""
    if data.startswith(codecs.BOM_UTF8):
        text = _strict(data, "utf-8-sig")
    elif data.startswith(codecs.BOM_UTF32_LE) or data.startswith(codecs.BOM_UTF32_BE):
        raise TextError("encoding", "UTF-32 text is not supported")
    elif data.startswith(codecs.BOM_UTF16_LE) or data.startswith(codecs.BOM_UTF16_BE):
        text = _strict(data, "utf-16")
    else:
        text = _strict(data, "utf-8")
        if text is None and not _partly_utf8(data):
            text = _chinese(data)
    if text is None:
        raise TextError("encoding", "the file is not UTF-8, UTF-16, GB18030 or Big5 text")
    return text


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


# A paragraph longer than this is cut (see split_long). Real paragraphs stay far below it;
# files without line breaks have one paragraph for the whole book, which no screen can draw
# and which is too long to send for speaker labels.
MAX_PARAGRAPH_CHARS = 2000
_PIECE_CHARS = 500  # a cut comes at the first good place after this many characters
_SPACES = re.compile("[ \t\u3000\u00a0]{2,}")
_QUOTES = {"“": "”", "「": "」"}  # the pairs quotes.quote_spans knows
_ENDS = frozenset("。！？!?…")
_CLOSERS = frozenset("”」』’）)")
_WEAK = frozenset("，、；：,; ")


def _at_gaps(line: str) -> list[str]:
    """The line cut where paragraphs were joined with their indents: two or more
    full-width spaces, or four or more of any kind."""
    parts, start = [], 0
    for m in _SPACES.finditer(line):
        if len(m.group()) >= 4 or m.group().count("\u3000") >= 2:
            parts.append(line[start:m.start()])
            start = m.end()
    parts.append(line[start:])
    # Stripped as when the text is read back: a piece of other spaces is no paragraph.
    return [p for p in (part.strip() for part in parts) if p]


def _at_sentences(line: str) -> list[str]:
    """The line cut after sentences outside quotes. Only where MAX_PARAGRAPH_CHARS pass
    without one is it cut inside a quote, at a comma, or anywhere."""
    parts: list[str] = []
    start = i = inside = weak = 0
    closer = None
    ended = False
    while i < len(line):
        c = line[i]
        i += 1
        if closer is None:
            closer = _QUOTES.get(c)
        elif c == closer:
            closer = None
        ended = c in _ENDS or (ended and c in _CLOSERS) or (c == "." and line[i:i + 1] == " ")
        cut = 0
        if ended and line[i:i + 1] not in _ENDS | _CLOSERS:
            if closer is None and i - start >= _PIECE_CHARS:
                cut = i
            inside = i
        elif c in _WEAK:
            weak = i
        if not cut and i - start >= MAX_PARAGRAPH_CHARS:
            cut = inside or weak or i
        if cut:
            parts.append(line[start:cut])
            start = i = cut
            inside = weak = 0
            closer, ended = None, False
    parts.append(line[start:])
    return [p for p in (part.strip() for part in parts) if p]


def split_long(paras: list[str]) -> tuple[list[str], list[int]]:
    """The paragraphs with those over MAX_PARAGRAPH_CHARS cut, and where each one starts in
    the new list. Only spaces at the cuts are lost. For new books only: places, bookmarks
    and audio refer to paragraph numbers."""
    out: list[str] = []
    first: list[int] = []
    for para in paras:
        first.append(len(out))
        if len(para) <= MAX_PARAGRAPH_CHARS:
            out.append(para)
            continue
        for part in _at_gaps(para):
            out.extend([part] if len(part) <= MAX_PARAGRAPH_CHARS else _at_sentences(part))
    return out, first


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
