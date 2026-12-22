"""Read an uploaded book file: EPUB, DOCX, HTML, Markdown or plain text -> Imported.

The format is decided by the content; the file name only tells HTML and Markdown from
plain text. Everything is parsed in memory: a name inside an archive is only ever looked
up in that archive, never used as a path on disk. XML that declares entities is refused,
members are read with caps on what they really unpack to, and whatever goes wrong inside a
damaged file reaches the caller as TextError.

EPUB, DOCX and HTML all become one flat list of marks (text, paragraph break, heading
level, anchor, link) that _document() turns into paragraphs.
"""

from __future__ import annotations

import codecs
import html
import io
import itertools
import posixpath
import re
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import unquote
from xml.sax.saxutils import escape

from .chapters import chapters_from_heads, split_chapters
from .shelf import MAX_AUTHOR, MAX_COVER_BYTES, image_type
from .textio import (
    _CONTROL_TABLE, MAX_PARAGRAPHS, TextError, clean_title, decode_bytes, decode_upload, normalise,
)

MiB = 1024 * 1024
MAX_TEXT_BYTES = 32 * MiB  # a file that is not an archive
MAX_ENTRIES = 20_000
MAX_DOCUMENT_BYTES = 16 * MiB  # one unpacked member
MAX_WORD_BYTES = 64 * MiB  # word/document.xml: a whole novel, with much markup around it
MAX_UNPACKED_BYTES = 128 * MiB  # all members read from one archive
MAX_TAGS = 4_000_000  # in all documents: dense markup costs seconds per million tags
MAX_ATTRIBUTES = 1_000_000  # in one document
MAX_NAME = 500  # of an archive member

CONTAINER = "META-INF/container.xml"
WORD_DOCUMENT = "word/document.xml"
# Encryption that only hides the embedded fonts: the text is readable.
FONT_OBFUSCATION = ("http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC")

_NO_TITLE = {"unknown", "untitled", "未知", "无标题", "無標題"}


@dataclass(frozen=True, slots=True)
class Imported:
    text: str  # normalised as textio.normalise returns it
    # (index into textio.paragraphs(text), chapter title), ascending; None: split_chapters
    heads: list[tuple[int, str]] | None = None
    title: str = ""
    author: str = ""
    cover: bytes | None = None  # PNG, JPEG or WebP of at most MAX_COVER_BYTES


def read_upload(data: bytes | bytearray, filename: str = "") -> Imported:
    """Bytes from the phone -> the book, or raise TextError."""
    if data.startswith(b"PK\x03\x04"):
        return _guarded(_read_zip, data)
    _refuse_binary(data)
    if len(data) > MAX_TEXT_BYTES:
        raise TextError("too_large", "the text file is too large")
    name = filename.lower()
    if data and (name.endswith((".html", ".htm", ".xhtml")) or _looks_like_html(data)):
        return _guarded(_read_html, data)
    text = decode_upload(data)
    return _read_markdown(text) if name.endswith((".md", ".markdown")) else Imported(text)


def _guarded(read, data: bytes | bytearray) -> Imported:
    """The zip, XML and HTML parsers raise many kinds of errors on a malformed file."""
    try:
        return read(data)
    except TextError:
        raise
    except Exception as exc:
        raise TextError("damaged", "the file is damaged") from exc


def _refuse_binary(data: bytes | bytearray) -> None:
    if re.search(rb"%PDF-\d", data[:1024]):
        raise TextError("pdf", "PDF files are not supported")
    if data[60:68] in (b"BOOKMOBI", b"TEXtREAd"):
        raise TextError("mobi", "Kindle files are not supported")
    # Old Word, RTF, RAR, 7z, gzip.
    if data.startswith((b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", b"{\\rtf", b"Rar!\x1a\x07",
                        b"7z\xbc\xaf\x27\x1c", b"\x1f\x8b")):
        raise TextError("unsupported", "this file format is not supported")


# --- marks to paragraphs --------------------------------------------------------------------

# A mark is (kind, value): TEXT with a string, BREAK (end of a paragraph), LINE (a line
# break, which inside a heading is only a space), HEADING with its level, ANCHOR with an
# id, LINK and LINK_END around the text of a link.
TEXT, BREAK, LINE, HEADING, ANCHOR, LINK, LINK_END = range(7)

_CJK = re.compile("[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\U00020000-\U0003ffff]")
_CJK_OR_QUOTE = re.compile("[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\U00020000-\U0003ffff“”‘’…—]")


# Zero-width space, word joiner, BOM, soft hyphen: a line of these alone is an empty line.
_INVISIBLE = dict.fromkeys((0x200B, 0x2060, 0xFEFF, 0xAD))


def _space(m: re.Match[str]) -> str:
    """One space, or none where the source only wraps a line between two CJK characters.
    A space typed within a line stays: 第三章 来信 is a heading, 第三章来信 is not."""
    text, start, end = m.string, m.start(), m.end()
    if "\n" in m.group() and 0 < start and end < len(text):
        a, b = text[start - 1], text[end]
        if (_CJK.match(a) and _CJK_OR_QUOTE.match(b)) or (_CJK_OR_QUOTE.match(a) and _CJK.match(b)):
            return ""
    return " "


def _tidy(raw: str) -> str:
    """One paragraph, clean enough that normalise() leaves it as it is."""
    text = raw.replace("\r", "\n").translate(_CONTROL_TABLE).translate(_INVISIBLE)
    return unicodedata.normalize("NFC", re.sub(r"\s+", _space, text).strip())


@dataclass(slots=True)
class _Document:
    paras: list[str] = field(default_factory=list)
    levels: list[int] = field(default_factory=list)  # heading level per paragraph, 0: none
    anchors: dict[str, int] = field(default_factory=dict)  # id -> paragraph index
    links: int = 0
    chars: int = 0  # non-space characters, in all and inside links
    link_chars: int = 0


def _document(marks: list[tuple[int, object]]) -> _Document:
    doc = _Document()
    parts: list[str] = []
    level = link_start = 0
    for kind, value in itertools.chain(marks, ((BREAK, None),)):
        if kind == LINE and level:
            kind, value = TEXT, " "
        if kind == TEXT:
            parts.append(value)
            doc.chars += len("".join(value.split()))
        elif kind == ANCHOR:
            doc.anchors.setdefault(value, len(doc.paras))
        elif kind == LINK:
            link_start = doc.chars
        elif kind == LINK_END:
            doc.links += 1
            doc.link_chars += doc.chars - link_start
        else:
            text = _tidy("".join(parts))
            parts.clear()
            if text:
                doc.paras.append(text)
                doc.levels.append(level)
                if len(doc.paras) > MAX_PARAGRAPHS:
                    raise TextError("too_many_lines", "the file has too many paragraphs")
                level = 0  # an unclosed heading is one paragraph, not the rest of the book
            if kind == HEADING:
                level = value
    return doc


def _heading_heads(paras: list[str], levels: list[int]) -> list[tuple[int, str]] | None:
    """The headings at the shallowest level that occurs at least twice, unless these are only
    the volumes of a book whose chapters split_chapters finds."""
    counts = Counter(level for level in levels if level)
    level = min((n for n, count in counts.items() if count >= 2), default=0)
    heads = [(i, paras[i]) for i, n in enumerate(levels) if n == level]
    return heads if level and not _only_volumes(paras, _chapter_count(paras, heads)) else None


def _chapter_count(paras: list[str], heads: list[tuple[int, str]]) -> int:
    return sum(c.kind == "chapter" for c in chapters_from_heads(paras, heads))


def _only_volumes(paras: list[str], found: int) -> bool:
    return sum(c.kind == "chapter" for c in split_chapters(paras)) > 2 * found


def _check_tags(count: int) -> None:
    if count > MAX_TAGS:
        raise TextError("too_large", "the file has too much markup")


def _imported(paras: list[str], heads: list[tuple[int, str]] | None, **meta) -> Imported:
    if not paras:
        raise TextError("no_text", "the file has no text")
    return Imported(normalise("\n".join(paras)), heads, **meta)


def _name(raw: str | None) -> str:
    """A title or author from the file's metadata, "" for a placeholder."""
    name = clean_title(raw)
    return "" if name.casefold() in _NO_TITLE else name


# --- HTML -----------------------------------------------------------------------------------

_BLOCKS = frozenset(
    "address article aside blockquote body caption center dd details dialog dir div dl dt "
    "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr legend li main menu nav "
    "ol p pre section summary table tbody td tfoot th thead tr ul".split()
)
_VOID = frozenset("area base br col embed hr img input link meta source track wbr".split())
_SKIPPED = frozenset("head title script style template svg math rt rp rtc".split())
_SKIPPED_TYPES = frozenset("noteref footnote endnote endnotes rearnote pagebreak".split())
_SKIPPED_ROLES = frozenset("doc-noteref doc-footnote doc-pagebreak".split())
# A link to elsewhere: another site, or a place on the same page (a note, "back to top").
_NO_CONTENTS_LINK = re.compile(r"\s*(?:[a-z][a-z0-9+.\-]*:|//|#)", re.IGNORECASE)
# Small elements: what is left open inside one really ends with it.
_CLOSERS = frozenset("a p li td th dt dd h1 h2 h3 h4 h5 h6 span ruby".split())


class _HtmlReader(HTMLParser):
    """Collects marks. What a skipped element holds is taken back when its end tag comes, so
    one that is never closed hides nothing."""

    CDATA_CONTENT_ELEMENTS = ("script", "style")
    RCDATA_CONTENT_ELEMENTS = ()  # differs between Python 3.12 releases

    def __init__(self, markup: str):
        super().__init__()
        self.marks: list[tuple[int, object]] = []
        self.images: list[str] = []
        self.title = ""
        self._open: list[tuple[str, int, bool, bool]] = []  # tag, len(marks), skipped, link
        self._count: Counter[str] = Counter()
        self._pre = 0
        self._lines = 0  # in all <pre> elements
        self._attributes = 0
        for tag in self.CDATA_CONTENT_ELEMENTS:
            markup = _drop_unclosed(markup, tag)
        self.feed(markup)
        self.close()

    def handle_starttag(self, tag, attrs):
        self._attributes += len(attrs)
        if self._attributes > MAX_ATTRIBUTES:
            raise TextError("too_large", "the file has too much markup")
        attrs = dict(attrs)
        if tag in ("img", "image"):
            src = attrs.get("src") or attrs.get("xlink:href") or attrs.get("href")
            if src:
                self.images.append(src)
        if tag == "body":
            self._close("head")
        elif tag in ("rb", "rt", "rp", "rtc"):  # the end tags of these may be left out
            self._close("rt")
            self._close("rp")
            if tag in ("rb", "rtc"):
                self._close("rtc")
        elif tag == "p" and self._open and self._open[-1][0] == "p":
            self._close("p")
        if tag == "br":
            self.marks.append((LINE, None))
        elif tag in ("h1", "h2", "h3"):
            self.marks.append((HEADING, int(tag[1])))
        elif tag in _BLOCKS:
            self.marks.append((BREAK, None))
        for anchor in (attrs.get("id"), attrs.get("xml:id"), attrs.get("name") if tag == "a" else None):
            if anchor:
                self.marks.append((ANCHOR, anchor))
        if tag in _VOID:
            return
        skipped = (
            tag in _SKIPPED
            or "hidden" in attrs
            or not _SKIPPED_TYPES.isdisjoint((attrs.get("epub:type") or "").split())
            or not _SKIPPED_ROLES.isdisjoint((attrs.get("role") or "").split())
        )
        link = tag == "a" and bool(attrs.get("href")) and not _NO_CONTENTS_LINK.match(attrs["href"])
        self._open.append((tag, len(self.marks), skipped, link))
        self._count[tag] += 1
        self._pre += tag == "pre"
        if link:
            self.marks.append((LINK, None))

    def handle_endtag(self, tag):
        if tag == "ruby":
            self._close("rt")
            self._close("rp")
            self._close("rtc")
        self._close(tag)
        if tag in ("h1", "h2", "h3"):
            self.marks.append((HEADING, 0))  # an empty one (a picture) must not mark what follows
        elif tag in _BLOCKS:
            self.marks.append((BREAK, None))

    def _close(self, tag: str) -> None:
        """End the innermost open `tag`, and with it whatever was left open inside."""
        if not self._count[tag]:
            return
        found = ""
        while found != tag:
            found, start, skipped, link = self._open.pop()
            self._count[found] -= 1
            self._pre -= found == "pre"
            if found != tag and tag in _CLOSERS:
                if skipped:
                    del self.marks[start:]
                elif link:
                    self.marks.append((LINK_END, None))
        if tag == "title" and not self.title and not self._count["svg"]:
            self.title = "".join(v for kind, v in self.marks[start:] if kind == TEXT)
        if skipped:
            del self.marks[start:]
        elif link:
            self.marks.append((LINK_END, None))

    def handle_data(self, data):
        if self._pre:
            data = re.sub(r"\n\s+", "\n", data)
            self._lines += data.count("\n")
            if self._lines > MAX_PARAGRAPHS:
                raise TextError("too_many_lines", "the file has too many lines")
            for line in data.split("\n"):
                self.marks += ((TEXT, line), (LINE, None))
            self.marks.pop()
        else:
            self.marks.append((TEXT, data))

    def unknown_decl(self, data):
        if data.startswith("CDATA["):
            self.handle_data(data[6:])


def _drop_unclosed(markup: str, tag: str) -> str:
    """Remove `tag` start tags that no end tag follows, with the raw text right after them:
    the parser would read everything up to the end of the file as their content."""
    tail = 0
    for m in re.finditer(rf"</{tag}\b", markup, re.IGNORECASE):
        tail = m.end()
    unclosed = re.compile(rf"<{tag}\b[^<>]*(?<!/)>[^<]*", re.IGNORECASE)
    return markup[:tail] + unclosed.sub("", markup[tail:])


_HTML_START = re.compile(
    r"(?>\s+|<\?.*?\?>|<!--.*?-->)*+<(?:!doctype\s+html|html)\b", re.IGNORECASE | re.DOTALL
)
_CHARSET = re.compile(rb"""(?:charset|encoding)\s*=\s*["']?\s*([\w.:\-]+)""", re.IGNORECASE)
_XML_ENCODING = re.compile(rb"""\A(?:\xef\xbb\xbf)?\s*<\?xml[^>]*?encoding\s*=\s*["']([\w.:\-]+)""")
_LATIN = ("iso8859-1", "iso8859-15", "cp1252")
# Python codecs that no book is written in; punycode takes quadratic time.
_NO_CHARSET = ("punycode", "idna", "unicode_escape", "raw_unicode_escape", "utf-7")
_BOMS = (b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff")


def _looks_like_html(data: bytes | bytearray) -> bool:
    head = bytes(data[: 64 * 1024])
    wide = head.startswith((b"\xff\xfe", b"\xfe\xff"))
    text = head.decode("utf-16" if wide else "utf-8", "ignore").lstrip("\ufeff")
    return _HTML_START.match(text) is not None


def _is_utf8(data: bytes | bytearray) -> bool:
    try:
        str(data, "utf-8")
    except ValueError:
        return False
    return True


def _decode_markup(data: bytes | bytearray, declared: re.Pattern[bytes]) -> str:
    """Text in the encoding the file declares when that reads all of it, else as decode_bytes
    finds it. A declaration found as ASCII bytes cannot truthfully say UTF-16, and Latin-1
    reads any bytes at all, so there UTF-8 goes first."""
    m = None if data.startswith(_BOMS) else declared.search(data[:4096])
    if m:
        name = m.group(1).decode("ascii", "replace").lower()
        if name in ("gb2312", "gbk"):
            name = "gb18030"
        try:
            codec = codecs.lookup(name).name
            if codec in _LATIN:
                name = "utf-8" if _is_utf8(data) else name
            if codec not in _NO_CHARSET and not codec.startswith("utf-16"):
                return str(data, name)
        except (LookupError, ValueError):
            pass
    return decode_bytes(data)


def _read_html(data: bytes | bytearray) -> Imported:
    markup = normalise(_decode_markup(data, _CHARSET))
    _check_tags(markup.count("<"))
    page = _HtmlReader(markup)
    doc = _document(page.marks)
    return _imported(doc.paras, _heading_heads(doc.paras, doc.levels), title=_name(page.title))


# --- Markdown -------------------------------------------------------------------------------

_FRONT_MATTER = re.compile(r"\A---\n(?=[A-Za-z_][A-Za-z0-9_\-]*[ \t]*:)(?:.*\n)*?(?:---|\.\.\.)\n")
_ATX = re.compile(r"(#{1,6})[ \t]+(.*)")
_MARKDOWN = (
    (re.compile(r"\A(?:>[ \t]*)+"), ""),
    (re.compile(r"!\[[^\[\]]*\]\([^()]*\)"), ""),
    (re.compile(r"\[([^\[\]]*)\]\([^()]*\)"), r"\1"),
    (re.compile(r"\*\*(?=[^\s*])([^*]+)(?<!\s)\*\*"), r"\1"),
    # Not between Latin letters or digits: 5*3*2 is no emphasis.
    (re.compile(r"(?<![*A-Za-z0-9])\*(?=[^\s*])([^*]+)(?<!\s)\*(?![*A-Za-z0-9])"), r"\1"),
)


def _read_markdown(text: str) -> Imported:
    if sum(map(bool, text.split("\n"))) > MAX_PARAGRAPHS:
        raise TextError("too_many_lines", "the file has too many paragraphs")
    lines, paras, levels = [], [], []
    for line in _FRONT_MATTER.sub("", text).split("\n"):
        line = line.strip()
        level = 0
        if m := _ATX.match(line):
            level, line = len(m.group(1)), m.group(2).strip()
            bare = line.rstrip("#")  # a closing ## counts only after a space
            if not bare or bare[-1].isspace():
                line = bare
        for pattern, replacement in _MARKDOWN:
            line = pattern.sub(replacement, line)
        line = line.strip()
        lines.append(line)
        if line:
            paras.append(line)
            levels.append(level)
    if not paras:
        raise TextError("empty", "the file has no text")
    return Imported(normalise("\n".join(lines)), _heading_heads(paras, levels))


# --- archives and XML -----------------------------------------------------------------------


class _Archive:
    def __init__(self, data: bytes | bytearray):
        # Counted before zipfile makes an object of each entry of the directory.
        if data.count(b"PK\x01\x02") > MAX_ENTRIES:
            raise TextError("too_large", "the archive has too many files")
        self._zip = zipfile.ZipFile(io.BytesIO(data))
        self._members = {name: info for info in self._zip.infolist()
                         if len(name := _member_name(info)) <= MAX_NAME}
        self._left = MAX_UNPACKED_BYTES
        self._tags = 0
        self.locked: set[str] = set()  # members under DRM

    def __contains__(self, name: str | None) -> bool:
        # A path that leaves the archive is a missing file, even if a member is named so.
        return name in self._members and not name.startswith(("../", "/"))

    def read(self, name: str, cap: int = MAX_DOCUMENT_BYTES) -> bytes:
        info = self._members[name] if name in self else None
        if info is None:
            raise TextError("damaged", "a file is missing from the archive")
        if info.flag_bits & 1 or name in self.locked:
            raise TextError("drm", "the book is encrypted")
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise TextError("damaged", "unusual compression")  # and no cap on what it unpacks to
        cap = min(cap, self._left)
        with self._zip.open(info) as member:
            data = member.read(cap + 1)
        self._left -= min(len(data), cap)
        if len(data) > cap:
            raise TextError("too_large", "the archive unpacks to too much")
        return data

    def markup(self, name: str) -> str:
        """An XML or XHTML member as text."""
        cap = MAX_WORD_BYTES if name == WORD_DOCUMENT else MAX_DOCUMENT_BYTES
        # Without control characters, which XML does not allow and which could split a word.
        text = _decode_markup(self.read(name, cap), _XML_ENCODING).replace("\r", "\n")
        text = text.translate(_CONTROL_TABLE).lstrip("\ufeff \t\n")
        if "<!ENTITY" in text:
            raise TextError("damaged", "the file declares XML entities")
        self._tags += text.count("<")
        _check_tags(self._tags)
        return text

    def xml(self, name: str) -> ET.Element:
        text = self.markup(name)
        _check_tags(text.count("="))  # attributes: the parser has no limit of its own
        try:
            return ET.fromstring(text)
        except ET.ParseError:
            return ET.fromstring(_AMPERSAND.sub(_repaired, text))

    def optional_xml(self, name: str | None) -> ET.Element | None:
        """None when the member is missing or not well-formed."""
        try:
            return self.xml(name) if name in self else None
        except ET.ParseError:
            return None


def _member_name(info: zipfile.ZipInfo) -> str:
    """zipfile reads a name without the UTF-8 flag as cp437; Chinese tools leave the flag
    out and write UTF-8 or GBK."""
    if not info.flag_bits & 0x800 and not info.filename.isascii():
        for encoding in ("utf-8", "gb18030"):
            try:
                return info.filename.encode("cp437").decode(encoding)
            except ValueError:
                pass
    return info.filename


_AMPERSAND = re.compile(r"&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)(?:[A-Za-z][A-Za-z0-9]{1,30};)?")


def _repaired(m: re.Match[str]) -> str:
    """HTML entities and bare ampersands, which XML does not allow but book tools write."""
    return escape(html.unescape(m.group()))


def _local(name: str) -> str:
    """A tag or attribute name without its namespace."""
    return name.rpartition("}")[2]


def _find(root: ET.Element | None, name: str) -> Iterator[ET.Element]:
    return (el for el in root.iter() if _local(el.tag) == name) if root is not None else iter(())


def _attr(el: ET.Element, name: str) -> str:
    return next((value for key, value in el.items() if _local(key) == name), "")


def _metadata(root: ET.Element | None) -> dict[str, str]:
    """Title and author from Dublin Core elements (EPUB package, DOCX core properties)."""
    titles = [_name(el.text) for el in _find(root, "title")]
    authors = [_name(el.text) for el in _find(root, "creator")]
    author = ""
    for name in dict.fromkeys(filter(None, authors)):
        joined = f"{author}、{name}" if author else name
        if len(joined) > MAX_AUTHOR:
            break  # whole names only
        author = joined
    return {"title": next(filter(None, titles), ""), "author": author}


def _read_zip(data: bytes | bytearray) -> Imported:
    archive = _Archive(data)
    if CONTAINER in archive:
        return _read_epub(archive)
    if WORD_DOCUMENT in archive:
        return _read_docx(archive)
    raise TextError("unsupported", "an archive that is neither EPUB nor DOCX")


# --- EPUB -----------------------------------------------------------------------------------


def _resolve(base: str, href: str) -> tuple[str, str]:
    """(archive member, fragment) of a link in the member `base`. A path that leaves the
    archive stays a "../" name, which no lookup finds."""
    path, _, fragment = href.strip().partition("#")
    if path:
        base = posixpath.normpath(posixpath.join(posixpath.dirname(base), unquote(path)))
    return base, unquote(fragment)


def _read_epub(archive: _Archive) -> Imported:
    rootfile = next(_find(archive.xml(CONTAINER), "rootfile"), None)
    if rootfile is None:
        raise TextError("damaged", "the EPUB names no package file")
    opf = rootfile.get("full-path", "")
    if opf not in archive:
        opf = _resolve("", opf)[0]
    encryption = archive.optional_xml("META-INF/encryption.xml")
    for item in encryption if encryption is not None else ():
        if _local(item.tag) != "EncryptedData":
            continue
        method = next(_find(item, "EncryptionMethod"), None)
        if method is None or _attr(method, "Algorithm") not in FONT_OBFUSCATION:
            archive.locked |= {_resolve("", _attr(ref, "URI").lstrip("/"))[0] for ref in _find(item, "CipherReference")}

    package = archive.xml(opf)
    manifest = {el.get("id"): el for el in _find(package, "item")}
    nav = next((_resolve(opf, el.get("href", ""))[0] for el in manifest.values()
                if "nav" in el.get("properties", "").split()), None)

    paras: list[str] = []
    levels: list[int] = []
    places: dict[str, tuple[int, dict[str, int]]] = {}  # member -> first paragraph, anchors
    seen: set[str] = set()
    for ref in _find(package, "itemref"):
        item = manifest.get(ref.get("idref"))
        if item is None or not item.get("href") or ref.get("linear") == "no":
            continue
        name = _resolve(opf, item.get("href", ""))[0]
        if name not in archive or name in seen:
            continue
        seen.add(name)
        if name == nav or item.get("media-type", "").startswith("image/"):
            continue
        doc = _document(_HtmlReader(archive.markup(name)).marks)
        if doc.links >= 5 and doc.link_chars >= 0.8 * doc.chars:
            continue  # a contents page
        # An anchor after the last paragraph would point into the next document.
        places[name] = (len(paras), {a: i for a, i in doc.anchors.items() if i < len(doc.paras)})
        paras += doc.paras
        levels += doc.levels
        if len(paras) > MAX_PARAGRAPHS:
            raise TextError("too_many_lines", "the book has too many paragraphs")
    if not seen:
        raise TextError("damaged", "the EPUB has none of its documents")

    entries = _nav_entries(archive, nav) if nav in archive else []
    if not entries:
        entries = _ncx_entries(archive, package, manifest, opf)
    paras, heads = _epub_heads(paras, levels, places, entries)
    return _imported(paras, heads, cover=_epub_cover(archive, package, manifest, opf),
                     **_metadata(next(_find(package, "metadata"), None)))


class _NavReader(HTMLParser):
    """The links in the EPUB 3 contents list (nav epub:type="toc")."""

    def __init__(self, markup: str):
        super().__init__()
        self.entries: list[tuple[str, str]] = []  # href, title
        self._attributes = 0
        self._navs: list[bool] = []  # the open nav elements: whether in the contents list
        self._skip = 0  # inside the reading over a word (ruby)
        self._href: str | None = None
        self._title: list[str] = []
        self.feed(markup)
        self.close()

    def handle_starttag(self, tag, attrs):
        self._attributes += len(attrs)
        if self._attributes > MAX_ATTRIBUTES:
            raise TextError("too_large", "the file has too much markup")
        attrs = dict(attrs)
        if tag == "nav":
            toc = ("toc" in (attrs.get("epub:type") or "").split()
                   or "doc-toc" in (attrs.get("role") or "").split())
            self._navs.append(toc or self._navs[-1:] == [True])
        elif tag == "a" and self._navs[-1:] == [True]:
            self._href, self._title = attrs.get("href"), []
        elif tag == "br":
            self._title.append(" ")
        elif tag in ("rt", "rp", "rtc"):
            self._skip = 1
        elif tag == "rb":
            self._skip = 0

    def handle_endtag(self, tag):
        if tag == "nav":
            del self._navs[-1:]
            self._href = None
        elif tag in ("rt", "rp", "rtc", "ruby"):
            self._skip = 0
        elif tag == "a" and self._href:
            self.entries.append((self._href, "".join(self._title)))
            self._href = None

    def handle_data(self, data):
        if not self._skip:
            self._title.append(data)


def _nav_entries(archive: _Archive, nav: str) -> list[tuple[str, str, str]]:
    """(member, fragment, title) of every entry, in order."""
    reader = _NavReader(archive.markup(nav))
    return [(*_resolve(nav, href), title) for href, title in reader.entries]


def _ncx_entries(archive: _Archive, package: ET.Element, manifest: dict,
                 opf: str) -> list[tuple[str, str, str]]:
    spine = next(_find(package, "spine"), None)
    item = manifest.get(spine.get("toc")) if spine is not None else None
    if item is None:
        item = next((el for el in manifest.values()
                     if el.get("media-type") == "application/x-dtbncx+xml"), None)
    if item is None:
        return []
    ncx = _resolve(opf, item.get("href", ""))[0]
    entries = []
    for point in _find(archive.optional_xml(ncx), "navPoint"):
        own = {_local(el.tag): el for el in point}  # not those of the entries nested in it
        if "content" in own and "navLabel" in own:
            title = next((el.text for el in own["navLabel"] if _local(el.tag) == "text"), "") or ""
            entries.append((*_resolve(ncx, own["content"].get("src", "")), title))
    return entries


def _epub_heads(paras: list[str], levels: list[int], places: dict[str, tuple[int, dict[str, int]]],
                entries: list[tuple[str, str, str]]) -> tuple[list[str], list[tuple[int, str]] | None]:
    """The paragraphs with the contents entries placed in them, and the chapter heads."""
    titles: dict[int, str] = {}  # paragraph the entry points at -> title
    settled: dict[int, int] = {}  # paragraphs whose title is printed there -> _printed()
    squeezed: dict[int, str] = {}
    pointed: set[str] = set()  # members some entry pointed at
    for name, fragment, raw in entries:
        title = _tidy(raw)
        if name not in places or not title:
            continue
        start, anchors = places[name]
        if fragment and fragment not in anchors and name in pointed:
            continue  # left out with its notes, or broken: not the start of the document
        pointed.add(name)
        at = start + anchors.get(fragment, 0)
        # Several entries at one paragraph (a volume and its first chapter): the last one,
        # unless an earlier one is the heading printed there.
        if at < len(paras) and at not in settled:
            titles[at] = title
            if printed := _printed(paras, at, title, squeezed):
                settled[at] = printed

    placed: list[str] = []
    heads: list[tuple[int, str]] = []
    i = 0
    while i < len(paras):
        if i in titles:
            heads.append((len(placed), titles[i]))
            placed.append(titles[i])
            printed = settled.get(i, 0)
            if printed == 2 and i + 1 in titles:
                printed = 1  # the second line is an entry of its own
            if printed:
                i += printed
                continue
        placed.append(paras[i])
        i += 1

    found = _chapter_count(placed, heads)
    if found < 2:
        return paras, _heading_heads(paras, levels)
    if _only_volumes(paras, found):
        return paras, None  # the contents list only the volumes
    return placed, heads


def _printed(paras: list[str], at: int, title: str, squeezed: dict[int, str]) -> int:
    """How many paragraphs from `at` on are the title itself: 1, 2 (第一章 / 雾港) or 0.
    `squeezed` keeps paragraphs without whitespace, as many entries can point at one."""
    for i in range(at, min(at + 2, len(paras))):
        if i not in squeezed:
            squeezed[i] = "".join(paras[i].split())
    want, first = "".join(title.split()), squeezed[at]
    if want == first:
        return 1
    if at + 1 < len(paras) and want.startswith(first) and want[len(first):] == squeezed[at + 1]:
        return 2
    return 0


def _epub_cover(archive: _Archive, package: ET.Element, manifest: dict, opf: str) -> bytes | None:
    """The cover picture, if the book names one that can be kept."""
    item = next((el for el in manifest.values()
                 if "cover-image" in el.get("properties", "").split()), None)
    if item is None:
        named = next((el for el in _find(package, "meta") if el.get("name") == "cover"), None)
        item = manifest.get(named.get("content")) if named is not None else None
    try:
        if item is not None:
            name = _resolve(opf, item.get("href", ""))[0]
        else:
            guide = next((el for el in _find(package, "reference")
                          if el.get("type", "").lower() == "cover"), None)
            if guide is None:
                return None
            name = _resolve(opf, guide.get("href", ""))[0]
            if name.lower().endswith((".xhtml", ".html", ".htm", ".xml")):
                images = _HtmlReader(archive.markup(name)).images
                if len(images) != 1:
                    return None
                name = _resolve(name, images[0])[0]
        data = archive.read(name, MAX_COVER_BYTES)
    except (TextError, zipfile.BadZipFile, zlib.error, EOFError):
        return None  # missing, too large or damaged: a book without a cover
    return data if image_type(data) else None


# --- DOCX -----------------------------------------------------------------------------------

# Deleted or moved-away text, the older copy Word keeps of a text box, the reading over a
# word (ruby), and paragraph properties (their tab stops are no text).
_WORD_SKIPPED = frozenset(("del", "moveFrom", "Fallback", "rt", "pPr"))
_CONTENTS = -1  # the level of a line in Word's own table of contents


def _paragraph_property(el: ET.Element, name: str) -> str:
    """A property set directly on a paragraph or a style: its value, "" if not set."""
    return next((_attr(prop, "val") for ppr in el if _local(ppr.tag) == "pPr"
                 for prop in ppr if _local(prop.tag) == name), "")


def _outline_level(el: ET.Element) -> int | None:
    """1 to 9, 0 for body text, None when not set."""
    value = _paragraph_property(el, "outlineLvl")
    return (int(value) + 1) % 10 if re.fullmatch("[0-9]", value) else None


def _style_levels(root: ET.Element | None) -> dict[str, int]:
    """styleId -> heading level. The id of "heading 1" depends on Word's language."""
    levels, bases = {}, {}
    for style in _find(root, "style"):
        style_id = _attr(style, "styleId")
        if not style_id or _attr(style, "type") not in ("", "paragraph"):
            continue
        name = next((_attr(el, "val") for el in style if _local(el.tag) == "name"), "")
        m = re.fullmatch(r"heading ([1-9])", name.strip(), re.IGNORECASE)
        level = int(m.group(1)) if m else _outline_level(style)
        if re.fullmatch(r"toc (?:[1-9]|heading)", name.strip(), re.IGNORECASE):
            level = _CONTENTS
        if level is None:  # as in the style it is based on
            bases[style_id] = next((_attr(el, "val") for el in style if _local(el.tag) == "basedOn"), "")
        else:
            levels[style_id] = level
    for style_id in bases:
        base = style_id
        for _ in range(20):  # deeper than real styles go; they could form a circle
            if base not in bases:
                break
            base = bases[base]
        levels.setdefault(style_id, max(levels.get(base, 0), 0))
    return levels


def _read_docx(archive: _Archive) -> Imported:
    levels = _style_levels(archive.optional_xml("word/styles.xml"))
    marks: list[tuple[int, object]] = []
    # Not recursive, since the file sets the depth: (children left, whether of a paragraph).
    stack = [(iter((archive.xml(WORD_DOCUMENT),)), False)]
    boxes: list[ET.Element] = []  # text boxes, read after the paragraph they hang on
    open_paragraphs = 0
    while stack:
        children, in_paragraph = stack[-1]
        el = next(children, None)
        if el is None:
            stack.pop()
            if in_paragraph:
                marks.append((BREAK, None))
                open_paragraphs -= 1
                if boxes and not open_paragraphs:
                    stack += [(iter(box), False) for box in reversed(boxes)]
                    boxes.clear()
            continue
        tag = _local(el.tag)
        if tag in _WORD_SKIPPED:
            continue
        if tag == "txbxContent" and open_paragraphs:
            boxes.append(el)
            continue
        if tag == "p":
            level = _outline_level(el)
            if level is None:
                level = levels.get(_paragraph_property(el, "pStyle"), 0)
            if level == _CONTENTS:
                continue
            marks.append((HEADING, level))
            open_paragraphs += 1
        elif tag == "t":
            marks.append((TEXT, el.text or ""))
        elif tag in ("tab", "ptab"):
            marks.append((TEXT, " "))
        elif tag == "noBreakHyphen":
            marks.append((TEXT, "-"))
        elif tag in ("br", "cr"):
            marks.append((LINE, None))
        stack.append((iter(el), tag == "p"))
    doc = _document(marks)
    return _imported(doc.paras, _heading_heads(doc.paras, doc.levels),
                     **_metadata(archive.optional_xml("docProps/core.xml")))
