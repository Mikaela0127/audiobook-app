"""Uploads as real tools write them, and hostile ones: an independent corpus for read_upload
and Library.create with heads. Every file is built here in code from made-up text, and what
is expected comes from the import spec, not from the importer's source.
"""

import io
import random
import re
import time
import unicodedata
import zipfile
from html import escape
from urllib.parse import quote

import pytest

from audiobook import shelf
from audiobook.importers import Imported, read_upload
from audiobook.library import Library
from audiobook.textio import TextError, decode_upload, normalise, paragraphs

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x40\x00\x00\x00WEBPVP8 " + b"\x00" * 64
NAMES = ["雾港", "灯塔", "旧信", "归来", "潮声", "远航"]
NUMERALS = "一二三四五六"
CHAPTERS = [f"第{n}章 {name}" for n, name in zip(NUMERALS, NAMES)]
TOO_BIG = {"too_large", "damaged"}  # the spec names no code for a zip over its limits
MIB = 1024 * 1024


def prose(name: str) -> str:
    return f"{name}那天夜里起了大雾，他提着灯走下石阶。"


def more(name: str) -> str:
    return f"{name}的第二段，她在门口等了很久。"


# --- Checks ---------------------------------------------------------------------------


def squeeze(text: str) -> str:
    return "".join(text.split())


def check(book: Imported) -> Imported:
    """The invariant for every accepted file."""
    assert isinstance(book, Imported)
    assert book.text.strip() and normalise(book.text) == book.text
    paras = paragraphs(book.text)
    if book.heads is not None:
        indexes = [i for i, _ in book.heads]
        assert indexes == sorted(set(indexes))
        for i, title in book.heads:
            assert 0 <= i < len(paras)
            assert paras[i] == title
    assert isinstance(book.title, str) and isinstance(book.author, str)
    if book.cover is not None:
        assert shelf.image_type(book.cover) and len(book.cover) <= shelf.MAX_COVER_BYTES
    return book


def accept(data: bytes, filename: str = "") -> Imported:
    return check(read_upload(data, filename))


def refuse(data: bytes, *codes: str, filename: str = "") -> None:
    with pytest.raises(TextError) as caught:
        read_upload(data, filename)
    assert caught.value.code in codes


def survive(data: bytes, filename: str = "") -> Imported | None:
    """Accepted and valid, or refused with a TextError: nothing else may come out."""
    try:
        book = read_upload(data, filename)
    except TextError:
        return None
    return check(book)


def titles(book: Imported) -> list[str]:
    """Without whitespace: a space between two CJK characters may go when XHTML is read."""
    assert book.heads is not None
    return [squeeze(title) for _, title in book.heads]


def squeezed(book: Imported) -> list[str]:
    return [squeeze(p) for p in paragraphs(book.text)]


WANT = [squeeze(t) for t in CHAPTERS]


# --- Builders -------------------------------------------------------------------------


def make_zip(files: dict[str, bytes | str], store: tuple[str, ...] = ("mimetype",)) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in files.items():
            kind = zipfile.ZIP_STORED if name in store else zipfile.ZIP_DEFLATED
            z.writestr(zipfile.ZipInfo(name), body, compress_type=kind)
    return out.getvalue()


def container(opf: str = "OEBPS/content.opf") -> str:
    return (
        '<?xml version="1.0"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
        f'<rootfiles><rootfile full-path="{opf}" media-type="application/oebps-package+xml"/>'
        "</rootfiles></container>"
    )


def xhtml(body: str, title: str = "", head: str = "") -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">\n'
        f"<head><title>{title}</title>{head}</head>\n<body>\n{body}\n</body></html>"
    )


def chapter(title: str, tag: str = "h2", attrs: str = "") -> str:
    return xhtml(f"<{tag}{attrs}>{title}</{tag}>\n<p>{prose(title)}</p>\n<p>{more(title)}</p>", title)


def media(href: str) -> str:
    ext = href.rsplit(".", 1)[-1].lower()
    return {
        "png": "image/png", "jpg": "image/jpeg", "webp": "image/webp", "gif": "image/gif",
        "ncx": "application/x-dtbncx+xml", "css": "text/css",
    }.get(ext, "application/xhtml+xml")


def opf(
    spine: list[str],
    extra: str = "",
    meta: str = "<dc:title>海边的书</dc:title><dc:creator>某人</dc:creator>",
    itemrefs: str = "",
    version: str = "3.0",
    after: str = "",
    spine_attr: str = "",
) -> str:
    """`spine` are hrefs as written in the file; `extra` is more manifest items."""
    items = "".join(
        f'<item id="s{i}" href="{href}" media-type="{media(href)}"/>' for i, href in enumerate(spine)
    )
    refs = itemrefs or "".join(f'<itemref idref="s{i}"/>' for i in range(len(spine)))
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        f'<package xmlns="http://www.idpf.org/2007/opf" version="{version}" unique-identifier="id">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" '
        f'xmlns:opf="http://www.idpf.org/2007/opf"><dc:identifier id="id">x</dc:identifier>{meta}'
        f"</metadata><manifest>{items}{extra}</manifest><spine{spine_attr}>{refs}</spine>{after}</package>"
    )


NAV_ITEM = '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
NCX_ITEM = '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'


def nav(entries: list[tuple[str, str]], more_navs: str = "") -> str:
    lis = "".join(f'<li><a href="{escape(h)}">{t}</a></li>' for t, h in entries)
    return xhtml(f'<nav epub:type="toc" id="toc"><h1>目录</h1><ol>{lis}</ol></nav>{more_navs}')


def ncx(points: str) -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" '
        '"http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">\n'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">'
        f"<head/><docTitle><text>海边的书</text></docTitle><navMap>{points}</navMap></ncx>"
    )


def point(title: str, src: str, inner: str = "") -> str:
    return (
        f"<navPoint><navLabel><text>{title}</text></navLabel>"
        f'<content src="{src}"/>{inner}</navPoint>'
    )


def epub(
    docs: dict[str, str | bytes],
    toc: list[tuple[str, str]] | None = None,
    files: dict[str, str | bytes] | None = None,
    **package,
) -> bytes:
    """An EPUB 3 in OEBPS/ with these spine documents and, if given, a nav.xhtml."""
    if toc is not None:
        package["extra"] = package.get("extra", "") + NAV_ITEM
    out: dict[str, str | bytes] = {
        "mimetype": "application/epub+zip",
        "META-INF/container.xml": container(),
        "OEBPS/content.opf": opf(list(docs), **package),
    }
    out |= {f"OEBPS/{name}": body for name, body in docs.items()}
    if toc is not None:
        out["OEBPS/nav.xhtml"] = nav(toc)
    return make_zip(out | (files or {}))


def simple(count: int = 3, **kw) -> bytes:
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(count)}
    return epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in range(count)], **kw)


def one_doc(body: str, toc: list[tuple[str, str]] | None = None) -> bytes:
    return epub({"text.xhtml": xhtml(body)}, toc)


def swap(data: bytes, name: str, body: bytes | str | None) -> bytes:
    """The archive with one member replaced, or removed."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        files: dict[str, bytes | str] = {n: z.read(n) for n in z.namelist()}
    files.pop(name, None)
    return make_zip(files if body is None else files | {name: body})


def patch_headers(data: bytes, name: str, local: tuple[int, bytes], central: tuple[int, bytes]) -> bytes:
    """Overwrite bytes at an offset in one member's local and central headers."""
    raw, encoded = bytearray(data), name.encode()
    done = 0
    for magic, fixed, (offset, value) in ((b"PK\x03\x04", 30, local), (b"PK\x01\x02", 46, central)):
        at = raw.find(magic)
        while at >= 0:
            if raw[at + fixed : at + fixed + len(encoded)] == encoded:
                raw[at + offset : at + offset + len(value)] = value
                done += 1
                break
            at = raw.find(magic, at + 1)
    assert done == 2
    return bytes(raw)


# --- EPUB files as tools write them ---------------------------------------------------


def calibre() -> bytes:
    """Calibre's EPUB 2: OPF in the root, a title page, split files, nested navPoints."""

    def page(body: str) -> str:
        return (
            "<?xml version='1.0' encoding='utf-8'?>\n"
            '<html xmlns="http://www.w3.org/1999/xhtml" lang="zh" xml:lang="zh">\n  <head>\n'
            "    <title>海边的书</title>\n"
            '    <link rel="stylesheet" type="text/css" href="stylesheet.css"/>\n'
            f'  </head>\n  <body class="calibre">\n{body}\n</body></html>'
        )

    files: dict[str, bytes | str] = {
        "mimetype": "application/epub+zip",
        "META-INF/container.xml": container("content.opf"),
        "titlepage.xhtml": (
            "<?xml version='1.0' encoding='utf-8'?>\n"
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title>'
            '<style type="text/css">@page {padding: 0pt}</style></head><body><div>'
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
            '<image width="600" height="800" xlink:href="cover.jpeg"/></svg></div></body></html>'
        ),
        "cover.jpeg": JPEG,
        "stylesheet.css": ".calibre { display: block }",
    }
    spine, points, at = ["titlepage.xhtml"], "", 0
    for volume, first in (("第一卷 雾", 0), ("第二卷 潮", 3)):
        name = f"index_split_{at:03}.html"
        files[name] = page(f'<h1 class="calibre1" id="calibre_pb_{at}">{volume}</h1>')
        spine.append(name)
        volume_src, inner = f"{name}#calibre_pb_{at}", ""
        at += 1
        for title in CHAPTERS[first : first + 3]:
            name = f"index_split_{at:03}.html"
            files[name] = page(
                f'<h2 class="calibre2" id="calibre_pb_{at}"><span class="bold">{title}</span></h2>\n'
                f'<p class="calibre3">　　{prose(title)}</p>\n<p class="calibre3">　　{more(title)}</p>\n'
                '<div class="mbp_pagebreak"></div>'
            )
            spine.append(name)
            inner += point(title, f"{name}#calibre_pb_{at}")
            at += 1
        points += point(volume, volume_src, inner)
    files["toc.ncx"] = ncx(points)
    files["content.opf"] = opf(
        spine,
        extra=NCX_ITEM + '<item id="cover" href="cover.jpeg" media-type="image/jpeg"/>',
        meta='<dc:title>海边的书</dc:title><dc:creator opf:role="aut" opf:file-as="某人">某人</dc:creator>'
        '<meta name="cover" content="cover"/><meta name="calibre:timestamp" content="2026"/>',
        version="2.0",
        spine_attr=' toc="ncx"',
        after='<guide><reference type="cover" href="titlepage.xhtml" title="Cover"/></guide>',
    )
    return make_zip(files)


def sigil() -> bytes:
    """Sigil's EPUB 3: folders, a nav in the spine with landmarks, and an NCX beside it."""
    docs = {f"Text/Section{i:04}.xhtml": chapter(t, "h1") for i, t in enumerate(CHAPTERS[:4], 1)}
    entries = [(t, f"Section{i:04}.xhtml") for i, t in enumerate(CHAPTERS[:4], 1)]
    landmarks = (
        '<nav epub:type="landmarks" id="landmarks" hidden=""><h2>Landmarks</h2><ol>'
        '<li><a epub:type="bodymatter" href="Section0002.xhtml">开始</a></li></ol></nav>'
        '<nav epub:type="page-list"><ol><li><a href="Section0003.xhtml">99</a></li></ol></nav>'
    )
    return make_zip(
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container(),
            "OEBPS/content.opf": opf(
                list(docs) + ["Text/nav.xhtml"],
                extra='<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
                '<item id="img" href="Images/cover.png" media-type="image/png" properties="cover-image"/>',
                spine_attr=' toc="ncx"',
            ).replace('id="s4" href', 'id="s4" properties="nav" href'),
            "OEBPS/toc.ncx": ncx(point("旧目录", "Text/Section0001.xhtml")),
            "OEBPS/Images/cover.png": PNG,
            **{f"OEBPS/{n}": b for n, b in docs.items()},
            "OEBPS/Text/nav.xhtml": nav(entries, landmarks),
        }
    )


def web_novel() -> bytes:
    """A web-novel exporter: a contents page first, one Chinese-named file per chapter."""
    names = [f"第{i}章_{n}.html" for i, n in enumerate(NAMES, 1)]
    links = "".join(f'<li><a href="{quote(n)}">{t}</a></li>' for n, t in zip(names, CHAPTERS))
    docs: dict[str, str] = {"mulu.html": xhtml(f"<h2>目录</h2><ul>{links}</ul>", "目录")}
    files = {n: chapter(t) for n, t in zip(names, CHAPTERS)}
    points = point("目录", "mulu.html") + "".join(point(t, quote(n)) for n, t in zip(names, CHAPTERS))
    return make_zip(
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": container(),
            "OEBPS/content.opf": opf(
                ["mulu.html", *map(quote, names)], extra=NCX_ITEM, version="2.0", spine_attr=' toc="ncx"'
            ),
            "OEBPS/toc.ncx": ncx(points),
            **{f"OEBPS/{n}": b for n, b in (docs | files).items()},
        }
    )


def test_calibre_epub2():
    # The most common converter: nested TOC levels are flattened, the svg title page is silent.
    book = accept(calibre(), "book.epub")
    assert titles(book) == ["第一卷雾", *WANT[:3], "第二卷潮", *WANT[3:]]
    assert squeezed(book)[0] == "第一卷雾"
    assert (book.title, book.author, book.cover) == ("海边的书", "某人", JPEG)
    assert "Cover" not in book.text and "padding" not in book.text


def test_sigil_epub3():
    # nav.xhtml wins over the NCX; landmarks and page-list are no chapters; hrefs are relative to the nav.
    book = accept(sigil(), "book.epub")
    assert titles(book) == WANT[:4]
    assert book.cover == PNG
    assert not any(word in book.text for word in ("目录", "Landmarks", "开始", "旧目录", "99"))


def test_web_novel_exporter():
    # The contents page would read out every title and add empty chapters; it is dropped.
    book = accept(web_novel(), "book.epub")
    assert titles(book) == WANT
    assert "目录" not in book.text
    assert [squeezed(book).count(t) for t in WANT] == [1] * 6


@pytest.mark.parametrize("make", [calibre, sigil, web_novel])
def test_tool_books_into_the_library(make, tmp_path):
    # End to end: volume pages have no text and vanish, each chapter keeps its own two paragraphs.
    book = accept(make())
    lib = Library(tmp_path)
    book_id = lib.create(book.text, "书", book.heads)
    chapters = lib.chapters(book_id)
    assert [squeeze(c.title) for c in chapters] == WANT[: len(chapters)]
    assert len(chapters) == (4 if make is sigil else 6)
    assert all(c.kind == "chapter" and c.end - c.start == 2 for c in chapters)
    assert lib.get(book_id)["split"] == "headings"


def test_format_ignores_the_file_name():
    # Phones hand over names like "document.txt" or none at all: the content decides.
    for name in ("", "book.txt", "book.html", "book.md", "../../x.pdf"):
        assert titles(accept(simple(), name)) == WANT[:3]


def test_bytearray_upload():
    # The upload route collects the body in a bytearray.
    assert titles(check(read_upload(bytearray(simple()), "book.epub"))) == WANT[:3]


def test_opf_in_root_and_deep_folder():
    # Hrefs are relative to the OPF, wherever it is.
    for folder in ("", "a/b/c/"):
        files = {
            "META-INF/container.xml": container(f"{folder}book.opf"),
            f"{folder}book.opf": opf(["t/c0.xhtml", "t/c1.xhtml"], extra=NAV_ITEM),
            f"{folder}nav.xhtml": nav([(CHAPTERS[i], f"t/c{i}.xhtml") for i in (0, 1)]),
            **{f"{folder}t/c{i}.xhtml": chapter(CHAPTERS[i]) for i in (0, 1)},
        }
        assert titles(accept(make_zip(files))) == WANT[:2]


def test_dot_segments_in_hrefs():
    # "../Text/x" and "./x" are normal output of several editors.
    data = simple(2)
    data = swap(data, "OEBPS/content.opf", opf(["./c0.xhtml", "../OEBPS/x/../c1.xhtml"], extra=NAV_ITEM))
    assert titles(accept(data)) == WANT[:2]


def test_namespace_prefixes():
    # Some generators write <opf:package> and <odc:container>: only local names count.
    data = simple(2)
    package = re.sub(r"<(/?)(package|metadata|manifest|item|spine|itemref)\b", r"<\1o:\2",
                     opf(["c0.xhtml", "c1.xhtml"], extra=NAV_ITEM))
    package = package.replace('xmlns="http://www.idpf', 'xmlns:o="http://www.idpf')
    odc = re.sub(r"<(/?)(container|rootfiles?)\b", r"<\1c:\2", container()).replace("xmlns=", "xmlns:c=")
    book = accept(swap(swap(data, "OEBPS/content.opf", package), "META-INF/container.xml", odc))
    assert titles(book) == WANT[:2]
    assert book.title == "海边的书"


def test_percent_encoded_hrefs():
    # Spaces and Chinese names are encoded in hrefs but not in the archive.
    names = ["第 1 章.xhtml", "a+b & c.xhtml"]
    data = make_zip(
        {
            "META-INF/container.xml": container(),
            "OEBPS/content.opf": opf([quote(n) for n in names], extra=NAV_ITEM),
            "OEBPS/nav.xhtml": nav([(t, quote(n)) for t, n in zip(CHAPTERS, names)]),
            **{f"OEBPS/{n}": chapter(t) for t, n in zip(CHAPTERS, names)},
        }
    )
    assert titles(accept(data)) == WANT[:2]


def test_gbk_file_names():
    # Old Windows exporters write GBK names without the UTF-8 flag, and hrefs with GBK escapes.
    real = "第一章.html".encode("gbk")
    stand_in = "x" * (len(real) - 5) + ".html"
    href = quote(real)
    data = make_zip(
        {
            "META-INF/container.xml": container(),
            "OEBPS/content.opf": opf([href, "c1.xhtml", "c2.xhtml"]),
            f"OEBPS/{stand_in}": chapter(CHAPTERS[0]),
            "OEBPS/c1.xhtml": chapter(CHAPTERS[1]),
            "OEBPS/c2.xhtml": chapter(CHAPTERS[2]),
        }
    ).replace(f"OEBPS/{stand_in}".encode(), b"OEBPS/" + real)
    # Finding the file is a bonus; the others must be read either way.
    assert titles(accept(data))[-2:] == WANT[1:3]


@pytest.mark.parametrize("name", ["OEBPS/C1.XHTML", "OEBPS/gone.xhtml"])
def test_wrong_case_or_missing_file(name):
    # One bad manifest entry costs at most that file, never the book.
    data = simple(4)
    data = swap(swap(data, "OEBPS/c1.xhtml", None), name, chapter(CHAPTERS[1]))
    found = titles(accept(data))
    assert [t for t in found if t != WANT[1]] == [WANT[0], WANT[2], WANT[3]]


def test_missing_nav_file():
    # A manifest that promises a TOC the zip lacks: the h2 fallback finds the chapters.
    assert titles(accept(swap(simple(), "OEBPS/nav.xhtml", None))) == WANT[:3]


def test_non_linear_and_repeated_items():
    # linear="no" pop-ups are not read; a document listed twice is read once.
    refs = '<itemref idref="s0"/><itemref idref="s2" linear="no"/><itemref idref="s1"/><itemref idref="s0"/>'
    book = accept(simple(3, itemrefs=refs))
    assert titles(book) == WANT[:2]
    assert squeezed(book).count(WANT[0]) == 1 and "旧信" not in book.text


def test_dangling_itemref():
    # An itemref whose id is not in the manifest is skipped.
    refs = '<itemref idref="nope"/><itemref/><itemref idref="s0"/><itemref idref="s1"/>'
    assert titles(accept(simple(2, itemrefs=refs))) == WANT[:2]


# --- EPUB metadata and cover ----------------------------------------------------------


def test_authors_joined():
    # Co-authors, or author and translator.
    meta = "<dc:title>  海边\n 的书 </dc:title><dc:creator>某人</dc:creator><dc:creator>另一人</dc:creator>"
    book = accept(simple(meta=meta))
    assert squeeze(book.title) == "海边的书" and "\n" not in book.title
    assert book.author == "某人、另一人"


@pytest.mark.parametrize("word", ["Unknown", "Untitled", "未知", "无标题", "無標題", "", "  "])
def test_placeholder_metadata(word):
    # Calibre and others fill in "Unknown": the phone's file name is better than that.
    book = accept(simple(meta=f"<dc:title>{word}</dc:title><dc:creator>{word}</dc:creator>"))
    assert (book.title, book.author) == ("", "")


def test_no_metadata():
    # Metadata is optional for reading.
    book = accept(simple(meta=""))
    assert (book.title, book.author, book.cover) == ("", "", None)


def test_first_non_empty_title():
    # An empty dc:title before the real one is common in converted files.
    assert accept(simple(meta="<dc:title/><dc:title>海边的书</dc:title>")).title == "海边的书"


def test_hostile_title_is_one_clean_line():
    # Bidi overrides and huge titles must not reach the shelf.
    title = accept(simple(meta=f"<dc:title>海\u202e边{'长' * 5000}</dc:title>")).title
    assert title.startswith("海") and "\u202e" not in title and len(title) <= 120


COVER_ITEM = '<item id="pic" href="cover.{}" media-type="{}"{}/>'


@pytest.mark.parametrize("ext,kind,body", [("png", "image/png", PNG), ("webp", "image/webp", WEBP)])
def test_cover_image_property(ext, kind, body):
    # The EPUB 3 way to name the cover; properties is a space-separated list.
    item = COVER_ITEM.format(ext, kind, ' properties="svg cover-image"')
    assert accept(simple(extra=item, files={f"OEBPS/cover.{ext}": body})).cover == body


def test_cover_from_meta():
    # The EPUB 2 way.
    item = COVER_ITEM.format("jpg", "image/jpeg", "")
    book = accept(simple(extra=item, meta='<meta name="cover" content="pic"/>',
                         files={"OEBPS/cover.jpg": JPEG}))
    assert book.cover == JPEG


@pytest.mark.parametrize("page", [False, True])
def test_cover_from_guide(page):
    # The oldest way: the guide names the picture, or a page that holds only the picture.
    href = "cover.xhtml" if page else "pic/cover.jpg"
    guide = f'<guide><reference type="cover" href="{href}"/></guide>'
    files = {"OEBPS/pic/cover.jpg": JPEG,
             "OEBPS/cover.xhtml": xhtml('<div><img src="pic/cover.jpg" alt=""/></div>')}
    item = '<item id="pic" href="pic/cover.jpg" media-type="image/jpeg"/>'
    assert accept(simple(extra=item, after=guide, files=files)).cover == JPEG


@pytest.mark.parametrize(
    "body",
    [b"GIF89a" + b"\x00" * 64, b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"", None,
     PNG + b"\x00" * shelf.MAX_COVER_BYTES],
    ids=["gif", "svg", "empty", "missing", "too-big"],
)
def test_unusable_cover_is_no_cover(body):
    # A cover the shelf cannot show costs the cover, not the upload.
    item = COVER_ITEM.format("png", "image/png", ' properties="cover-image"')
    book = accept(simple(extra=item, files={} if body is None else {"OEBPS/cover.png": body}))
    assert book.cover is None and titles(book) == WANT[:3]


# --- EPUB chapters --------------------------------------------------------------------

BIG = "".join(
    f'<div class="ch"><h2 id="c{i}">{t}</h2><p>{prose(t)}</p><p>{more(t)}</p></div>'
    for i, t in enumerate(CHAPTERS[:4])
)


def test_fragments_in_one_big_file():
    # Pandoc and old converters put the whole book in one file.
    book = accept(one_doc(BIG, [(t, f"text.xhtml#c{i}") for i, t in enumerate(CHAPTERS[:4])]))
    assert titles(book) == WANT[:4]


@pytest.mark.parametrize("anchor", ['<a id="{}"></a>', '<a name="{}"></a>', '<a id="{}"/>', '<p id="{}"></p>'])
def test_fragment_on_an_empty_anchor(anchor):
    # Older files mark a chapter with an empty anchor before its heading.
    body = "".join(anchor.format(f"c{i}") + f"<p>{t}</p><p>{prose(t)}</p>" for i, t in enumerate(CHAPTERS[:3]))
    book = accept(one_doc(body, [(t, f"text.xhtml#c{i}") for i, t in enumerate(CHAPTERS[:3])]))
    assert titles(book) == WANT[:3]
    assert len(paragraphs(book.text)) == 6


def test_chinese_fragment():
    # Fragments are percent-encoded in hrefs like any other part of a URL.
    body = "".join(f'<h2 id="{n}">{t}</h2><p>{prose(t)}</p>' for n, t in zip(NAMES, CHAPTERS[:3]))
    toc = [(t, f"text.xhtml#{quote(n)}") for n, t in zip(NAMES, CHAPTERS[:3])]
    assert titles(accept(one_doc(body, toc))) == WANT[:3]


def test_unknown_fragments_fall_back_to_headings():
    # Every entry lands on the file's start, which leaves one head: h2 is used instead.
    book = accept(one_doc(BIG, [(t, f"text.xhtml#gone{i}") for i, t in enumerate(CHAPTERS[:4])]))
    assert titles(book) == WANT[:4]


def test_volume_only_toc(tmp_path):
    # A TOC of two volumes over ten chapters: the chapters matter, so the text is split instead.
    docs, n = {}, 0
    for v in range(2):
        body = f"<h1>第{NUMERALS[v]}卷</h1>"
        for _ in range(5):
            n += 1
            body += f"<p>第{n}章 {NAMES[n % 6]}</p><p>{prose(str(n))}</p>"
        docs[f"v{v}.xhtml"] = xhtml(body)
    book = accept(epub(docs, [("第一卷", "v0.xhtml"), ("第二卷", "v1.xhtml")]))
    assert book.heads is None
    lib = Library(tmp_path)
    chapters = lib.chapters(lib.create(book.text, "书", book.heads))
    assert sum(c.title.startswith("第") and "章" in c.title for c in chapters) == 10


def test_full_toc_is_kept_when_the_text_agrees():
    # The volume rule must not fire when the TOC has every chapter.
    assert accept(simple(6)).heads is not None


def test_toc_title_not_in_the_text(tmp_path):
    # Books whose chapter names exist only in the TOC get them as paragraphs of their own.
    docs = {f"c{i}.xhtml": xhtml(f"<p>{prose(n)}</p>") for i, n in enumerate(NAMES[:3])}
    book = accept(epub(docs, [(n, f"c{i}.xhtml") for i, n in enumerate(NAMES[:3])]))
    assert squeezed(book) == [x for n in NAMES[:3] for x in (n, squeeze(prose(n)))]
    assert [i for i, _ in book.heads] == [0, 2, 4]
    lib = Library(tmp_path)
    assert [c.title for c in lib.chapters(lib.create(book.text, "书", book.heads))] == NAMES[:3]


@pytest.mark.parametrize(
    "form",
    [
        '<p class="num">{0}</p><p class="name">{1}</p>',
        "<h2>{0}<br/>{1}</h2>",
        "<div><h3>{0}</h3><h2>{1}</h2></div>",
    ],
)
def test_title_split_over_two_elements(form):
    # Number and name on two lines would read as an empty chapter and a stray line: they are merged.
    docs = {
        f"c{i}.xhtml": xhtml(form.format(f"第{NUMERALS[i]}章", NAMES[i]) + f"<p>{prose(NAMES[i])}</p>")
        for i in range(3)
    }
    book = accept(epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in range(3)]))
    assert titles(book) == WANT[:3]
    assert len(paragraphs(book.text)) == 6


def test_only_half_of_the_title_in_the_text():
    # The next paragraph is prose, not the rest of the title, so nothing may be merged away.
    docs = {f"c{i}.xhtml": xhtml(f"<p>第{NUMERALS[i]}章</p><p>{prose(NAMES[i])}</p>") for i in range(3)}
    book = accept(epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in range(3)]))
    assert titles(book) == WANT[:3]
    assert all(squeeze(prose(n)) in squeezed(book) for n in NAMES[:3])


def test_volume_and_chapter_at_one_paragraph():
    # Both entries point at the file's start; the title that stands there is kept.
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(3)}
    inner = point(CHAPTERS[0], "c0.xhtml") + point(CHAPTERS[1], "c1.xhtml")
    points = point("上册", "c0.xhtml", inner) + point(CHAPTERS[2], "c2.xhtml")
    data = epub(docs, files={"OEBPS/toc.ncx": ncx(points)}, extra=NCX_ITEM, spine_attr=' toc="ncx"')
    book = accept(data)
    assert titles(book) == WANT[:3] and "上册" not in book.text


def test_ncx_without_a_spine_toc_attribute():
    # Broken but frequent: the media type still tells which file it is.
    docs = {f"c{i}.xhtml": xhtml(f"<p>{prose(n)}</p>") for i, n in enumerate(NAMES[:2])}
    points = "".join(point(n, f"c{i}.xhtml") for i, n in enumerate(NAMES[:2]))
    assert titles(accept(epub(docs, files={"OEBPS/toc.ncx": ncx(points)}, extra=NCX_ITEM))) == NAMES[:2]


def test_nested_nav_with_plain_span():
    # EPUB 3 lets a volume be a <span> without a link: it has no place in the text.
    items = "".join(f'<li><a href="c{i}.xhtml"><b>{CHAPTERS[i]}</b></a></li>' for i in range(3))
    page = xhtml(f'<nav epub:type="toc"><ol><li><span>上册</span><ol>{items}</ol></li></ol></nav>')
    book = accept(swap(simple(), "OEBPS/nav.xhtml", page))
    assert titles(book) == WANT[:3] and "上册" not in book.text


def test_toc_out_of_reading_order():
    # Heads must ascend whatever order the TOC lists them in.
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(4)}
    assert titles(accept(epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in (2, 0, 3, 1)]))) == WANT[:4]


def test_toc_with_dead_and_outside_links():
    # Entries for missing files or web pages are no chapters.
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(2)}
    toc = [("官网", "https://example.com/c0.xhtml"), (CHAPTERS[0], "c0.xhtml"), ("没有", "gone.xhtml"),
           ("空", ""), (CHAPTERS[1], "c1.xhtml"), ("坏", "http://[bad"), ("本机", "file:///etc/hosts")]
    assert {*WANT[:2]} <= {*titles(accept(epub(docs, toc)))} <= {*WANT[:2], "空"}


@pytest.mark.parametrize("toc", [None, [], [(CHAPTERS[0], "c0.xhtml")]])
def test_heading_fallback(toc):
    # No TOC, an empty one, or one entry: the shallowest heading level that repeats is used.
    docs = {"t.xhtml": xhtml("<h1>海边的书</h1><p>作者的话。</p>")}
    docs |= {
        f"c{i}.xhtml": xhtml(f"<h2>{n}</h2><p>{prose(n)}</p><h3>其一</h3><p>{more(n)}</p>")
        for i, n in enumerate(NAMES[:3])
    }
    assert titles(accept(epub(docs, toc))) == NAMES[:3]


def test_no_toc_and_no_headings():
    # Nothing structural to go by: split_chapters decides, as for a TXT file.
    docs = {f"c{i}.xhtml": xhtml(f"<p>{t}</p><p>{prose(t)}</p>") for i, t in enumerate(CHAPTERS[:3])}
    assert accept(epub(docs)).heads is None


def test_empty_headings_do_not_count():
    # Decorative headings hold only a picture; they are neither heads nor a level that repeats.
    docs = {
        f"c{i}.xhtml": xhtml(f'<h1><img src="x.png" alt=""/></h1><h2>{n}</h2><p>{prose(n)}</p>')
        for i, n in enumerate(NAMES[:3])
    }
    assert titles(accept(epub(docs))) == NAMES[:3]


def test_awkward_toc_titles():
    # Titles meet the same clean-up as the text, or the head would not equal its paragraph.
    odd = [
        "Cafe\u0301 之夜", "\ufeff旧信", "灯塔\u2028", "a\tb  c", "归\n来", "潮\x7f声",
        "\u3000远航\u3000", "长" * 5000, "\u200b",
    ]
    docs = {f"c{i}.xhtml": xhtml(f"<p>{prose(str(i))}</p>") for i in range(len(odd))}
    book = accept(epub(docs, [(t, f"c{i}.xhtml") for i, t in enumerate(odd)]))
    assert len(book.heads) >= len(odd) - 1
    assert unicodedata.normalize("NFC", "Cafe\u0301 之夜") in [t for _, t in book.heads]


def test_paragraphs_that_vanish_when_normalised():
    # A paragraph of only a BOM or a control character is gone after normalise: indexes must not shift.
    junk = "<p>\ufeff</p><p>\x7f</p><p>&nbsp;</p><p>\u3000</p><p>&#xFEFF;</p><p>\x0c</p>"
    docs = {
        f"c{i}.xhtml": xhtml(f"{junk if i == 1 else '<p>&#xFEFF;</p>'}<h2>\ufeff{t}</h2><p>{prose(t)}</p>")
        for i, t in enumerate(CHAPTERS[:4])
    }
    book = accept(epub(docs, [(t, f"c{i}.xhtml") for i, t in enumerate(CHAPTERS[:4])]))
    assert titles(book) == WANT[:4]
    assert len(paragraphs(book.text)) == 8


def test_heading_equal_but_for_the_space():
    # The TOC says "第一章 雾港" and the page "第一章　雾港" or none: still one heading, not two.
    docs = {f"c{i}.xhtml": chapter(t.replace(" ", s)) for i, (t, s) in enumerate(zip(CHAPTERS, ["　", "", "&nbsp; "]))}
    book = accept(epub(docs, [(t, f"c{i}.xhtml") for i, t in enumerate(CHAPTERS[:3])]))
    assert titles(book) == WANT[:3] and len(paragraphs(book.text)) == 9


def test_chapter_with_many_notes_is_not_a_contents_page():
    # Links alone do not make a contents page: they must hold most of the characters.
    links = "".join(f'{prose(str(i))}<a href="c1.xhtml#n{i}">注{i}</a>' for i in range(8))
    docs = {"c0.xhtml": xhtml(f"<h2>{CHAPTERS[0]}</h2><p>{links}</p>"), "c1.xhtml": chapter(CHAPTERS[1])}
    assert titles(accept(epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in (0, 1)]))) == WANT[:2]


def test_thousands_of_chapters():
    # A long web novel: the work must not grow with chapters times TOC entries.
    count = 3000
    docs = {f"c{i}.xhtml": chapter(f"第{i + 1}章 潮声") for i in range(count)}
    data = epub(docs, [(f"第{i + 1}章 潮声", f"c{i}.xhtml") for i in range(count)])
    start = time.monotonic()
    assert len(accept(data).heads) == count
    assert time.monotonic() - start < 30


def test_thousands_of_fragments():
    # The same in one file, where a search per fragment would be quadratic.
    count = 5000
    body = "".join(f'<h2 id="c{i}">第{i + 1}章</h2><p>{prose(str(i))}</p>' for i in range(count))
    data = one_doc(body, [(f"第{i + 1}章", f"text.xhtml#c{i}") for i in range(count)])
    start = time.monotonic()
    assert len(accept(data).heads) == count
    assert time.monotonic() - start < 30


# --- XHTML to paragraphs --------------------------------------------------------------


def lines(body: str) -> list[str]:
    return paragraphs(accept(one_doc(body)).text)


@pytest.mark.parametrize(
    "body,want",
    [
        # Ruby readings would be spoken after the word they explain.
        ("<p><ruby>雾<rp>(</rp><rt>wù</rt><rp>)</rp></ruby>港很静</p>", ["雾港很静"]),
        # HTML allows leaving </rt> out; it ends with the ruby.
        ("<p><ruby>雾<rt>wù</ruby>港很静</p>", ["雾港很静"]),
        # Prose with <br> only, the commonest web-novel layout.
        ("<div>他走了<br/><br/>　　她没走<br>雾来了</div>", ["他走了", "她没走", "雾来了"]),
        # A line break in the source is not a space in Chinese, but is one in English.
        ("<p>他走了\n   很远</p><p>two\n  words</p>", ["他走了很远", "two words"]),
        # Entities, named and numeric, in both forms.
        ("<p>A&amp;B &lt;x&gt; &hellip;&mdash;&#38632;&#x96FE;</p>", ["A&B <x> …—雨雾"]),
        # Text between blocks and nested blocks keeps its order.
        ("<div>甲<div>乙</div>丙<blockquote><p>丁</p></blockquote></div>", ["甲", "乙", "丙", "丁"]),
        # Inline tags do not break a paragraph.
        ("<p>他<b>走</b><i>了</i><span>很</span>远</p>", ["他走了很远"]),
        # Lists and tables are read in order.
        ("<ul><li>甲</li><li>乙</li></ul>", ["甲", "乙"]),
        # Upper-case tags from old HTML.
        ("<P>甲</P><DIV>乙<BR>丙</DIV><SCRIPT>x()</SCRIPT>", ["甲", "乙", "丙"]),
        # Unclosed paragraphs and stray end tags.
        ("<p>甲<p>乙</div></span><p>丙", ["甲", "乙", "丙"]),
        # Code, styles, drawings and formulas are not prose.
        ("<p>甲</p><script>var a='<p>x</p>';</script><style>p{}</style><svg><text>x</text></svg>"
         "<template><p>x</p></template><math><mi>x</mi></math><p>乙</p>", ["甲", "乙"]),
        # Self-closed skip elements are valid XHTML and hold nothing.
        ('<p>甲</p><script src="a.js"/><style/><template/><p hidden="hidden"/><p>乙</p>', ["甲", "乙"]),
        # Hidden text is not on the page.
        ('<p>甲</p><p hidden="">x</p><div hidden="hidden"><p>x</p><p>x</p></div><p>乙</p>', ["甲", "乙"]),
        # Comments and processing instructions.
        ("<p>甲<!-- <p>x</p> -->乙<?pi x?></p>", ["甲乙"]),
    ],
)
def test_xhtml_paragraphs(body, want):
    assert lines(body) == want


@pytest.mark.parametrize(
    "note",
    [
        '<aside epub:type="footnote" id="n"><p>注文</p></aside>',
        '<section epub:type="endnotes"><h2>注释</h2><p>注文</p></section>',
        '<div epub:type="bodymatter rearnote"><p>注文</p></div>',
        '<div role="doc-footnote"><div>注文</div></div>',
        '<ol><li epub:type="endnote">注文</li></ol>',
        '<span epub:type="pagebreak" title="12">12注</span>',
        '<span role="doc-pagebreak">12注</span>',
    ],
)
def test_notes_and_page_numbers_are_skipped(note):
    # Notes and print page numbers would interrupt the narration.
    ref = '<a epub:type="noteref" href="#n">1</a><sup><a role="doc-noteref" href="#n">2</a></sup>'
    assert lines(f"<p>他走了{ref}很远</p>{note}<p>她没走</p>") == ["他走了很远", "她没走"]


@pytest.mark.parametrize("open_tag", ["title", "script", "style", "svg", "template", "math"])
def test_unclosed_skip_element_does_not_swallow_the_book(open_tag):
    # A missing end tag in the head must not lose the text after it, here or in the next file.
    bad = f"<html><head><{open_tag}>雾</head><body><h2>{CHAPTERS[0]}</h2><p>{prose('甲')}</p></body></html>"
    docs = {"c0.xhtml": bad, "c1.xhtml": chapter(CHAPTERS[1]), "c2.xhtml": chapter(CHAPTERS[2])}
    book = accept(epub(docs, [(CHAPTERS[i], f"c{i}.xhtml") for i in range(3)]))
    assert titles(book) == WANT[:3]
    assert squeeze(prose("甲")) in squeezed(book)


def test_unclosed_note_does_not_swallow_the_next_file():
    # Whatever an open note costs in its own file, the next file starts afresh.
    docs = {"c0.xhtml": xhtml('<p>甲</p><aside epub:type="footnote"><p>x</p>'), "c1.xhtml": xhtml("<p>乙</p>")}
    paras = paragraphs(accept(epub(docs)).text)
    assert paras[0] == "甲" and paras[-1] == "乙"


def test_self_closed_title():
    # <title/> is what many generators write for an empty title.
    doc = xhtml("<p>甲</p><p>乙</p>").replace("<title></title>", "<title/>")
    assert paragraphs(accept(epub({"c.xhtml": doc})).text) == ["甲", "乙"]


@pytest.mark.parametrize(
    "declared,encoded",
    [("gbk", "gbk"), ("GB2312", "gb18030"), ("big5", "big5"), ("utf-16", "utf-16"), ("utf-8", "utf-8-sig"),
     ("x-foo", "utf-8"), ("hex", "utf-8"), ("undefined", "utf-8"), ("utf-8", "gb18030")],
)
def test_document_encodings(declared, encoded):
    # Declared encodings are honoured; unknown or wrong ones fall back instead of failing.
    text = "“明天還走嗎？”他問，她沒有回答，只把傘收起來。"
    if encoded == "gb18030":
        text += "囍㐀"  # not in GB2312
    doc = xhtml(f"<p>{text}</p>").replace('encoding="utf-8"', f'encoding="{declared}"')
    assert paragraphs(accept(epub({"c.xhtml": doc.encode(encoded)})).text) == [text]


def test_utf8_document_declared_utf16():
    # .NET's StringWriter declares utf-16 and the file is saved as UTF-8.
    doc = xhtml("<p>他走了很远。</p>").replace('encoding="utf-8"', 'encoding="utf-16"')
    assert "他走了很远。" in accept(epub({"c.xhtml": doc})).text


def test_opf_encodings():
    # expat reads UTF-16, and raises a plain ValueError for multi-byte encodings such as GBK.
    package = opf(["c0.xhtml", "c1.xhtml"], extra=NAV_ITEM)
    wide = package.replace('encoding="utf-8"', 'encoding="utf-16"').encode("utf-16")
    assert titles(accept(swap(simple(2), "OEBPS/content.opf", wide))) == WANT[:2]
    survive(swap(simple(2), "OEBPS/content.opf", package.replace("utf-8", "gbk", 1).encode("gbk")))
    survive(swap(simple(2), "OEBPS/content.opf", package.replace("utf-8", "x-foo", 1)))


# --- EPUB: DRM and damage -------------------------------------------------------------

AES = "http://www.w3.org/2001/04/xmlenc#aes128-cbc"
FONT = '<item id="f" href="f.otf" media-type="application/vnd.ms-opentype"/>'


def encryption(*entries: tuple[str, str]) -> str:
    body = "".join(
        '<enc:EncryptedData xmlns:enc="http://www.w3.org/2001/04/xmlenc#">'
        f'<enc:EncryptionMethod Algorithm="{algorithm}"/><enc:CipherData>'
        f'<enc:CipherReference URI="{uri}"/></enc:CipherData></enc:EncryptedData>'
        for uri, algorithm in entries
    )
    return f'<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">{body}</encryption>'


@pytest.mark.parametrize("uri", ["OEBPS/c1.xhtml", "OEBPS/content.opf", "OEBPS/%631.xhtml"])
def test_drm(uri):
    # A bought book: say so, rather than read out noise.
    files = {"META-INF/encryption.xml": encryption(("OEBPS/f.otf", "http://www.idpf.org/2008/embedding"), (uri, AES))}
    refuse(simple(files=files), "drm")


def test_drm_with_really_encrypted_documents():
    # The documents are noise: the answer is still "drm", not "encoding" or "damaged".
    noise = random.Random(1).randbytes(4000)
    files = {"META-INF/encryption.xml": encryption(*((f"OEBPS/c{i}.xhtml", AES) for i in range(3)))}
    data = simple(files=files)
    for i in range(3):
        data = swap(data, f"OEBPS/c{i}.xhtml", noise)
    refuse(data, "drm")


@pytest.mark.parametrize("algorithm", ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"])
def test_font_obfuscation_is_not_drm(algorithm):
    # InDesign and Sigil scramble embedded fonts in free books too.
    files = {"META-INF/encryption.xml": encryption(("OEBPS/f.otf", algorithm)), "OEBPS/f.otf": b"\x01" * 99}
    assert titles(accept(simple(extra=FONT, files=files))) == WANT[:3]


def test_encrypted_picture_is_not_drm():
    # Only the text and the OPF matter.
    files = {"META-INF/encryption.xml": encryption(("OEBPS/p.png", AES)), "OEBPS/p.png": b"x"}
    assert titles(accept(simple(files=files))) == WANT[:3]


def test_password_protected_zip_member():
    # zipfile raises RuntimeError for these.
    refuse(patch_headers(simple(), "OEBPS/c1.xhtml", (6, b"\x01\x00"), (8, b"\x01\x00")), "drm")


def test_unknown_compression_method():
    # zipfile raises NotImplementedError for these (99 is WinZip AES).
    survive(patch_headers(simple(), "OEBPS/c1.xhtml", (8, b"\x63\x00"), (10, b"\x63\x00")))
    refuse(patch_headers(simple(), "OEBPS/content.opf", (8, b"\x63\x00"), (10, b"\x63\x00")),
           "damaged", "drm", "unsupported")


@pytest.mark.parametrize("keep", [0.1, 0.5, 0.9, 0.99])
def test_truncated_zip(keep):
    # An interrupted download: the central directory at the end is missing.
    data = calibre()
    refuse(data[: int(len(data) * keep)], "damaged")


@pytest.mark.parametrize(
    "name,body",
    [
        ("META-INF/container.xml", "<container"),
        ("META-INF/container.xml", "<container/>"),
        ("META-INF/container.xml", b""),
        ("META-INF/container.xml", container("gone.opf")),
        ("META-INF/container.xml", container("../../content.opf")),
        ("OEBPS/content.opf", "<package>"),
        ("OEBPS/content.opf", "<package/>"),
        ("OEBPS/content.opf", None),
        ("OEBPS/content.opf", opf(["gone1.xhtml", "gone2.xhtml"])),
    ],
)
def test_broken_epub(name, body):
    # What the reader needs is absent or unreadable.
    refuse(swap(simple(), name, body), "damaged")


def test_broken_toc_costs_only_the_toc():
    # A malformed NCX beside a good text: the headings still give the chapters.
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(3)}
    data = epub(docs, files={"OEBPS/toc.ncx": "<ncx><navMap><navPoint>"}, extra=NCX_ITEM, spine_attr=' toc="ncx"')
    assert titles(accept(data)) == WANT[:3]


def test_bad_checksum():
    # zipfile raises BadZipFile only while reading, after the archive opened fine.
    data = patch_headers(simple(), "OEBPS/content.opf", (14, b"\0\0\0\0"), (16, b"\0\0\0\0"))
    refuse(data, "damaged")


@pytest.mark.parametrize("toc", [None, [("第1话", "p0.xhtml"), ("第2话", "p1.xhtml")]])
def test_picture_only_book(toc):
    # A scan or a comic: TOC titles alone are no text to read.
    docs = {f"p{i}.xhtml": xhtml(f'<div><img src="{i}.png" alt="插图"/></div>', "页") for i in range(2)}
    refuse(epub(docs, toc, files={"OEBPS/0.png": PNG, "OEBPS/1.png": PNG}), "no_text")


# --- Hostile archives and markup ------------------------------------------------------


def test_zip_bomb_in_one_document():
    # 40 MiB of text in 40 KB: over the limit for one document.
    refuse(simple(files={"OEBPS/c1.xhtml": xhtml("<p>" + "a" * (40 * MIB) + "</p>")}), *TOO_BIG)


def test_zip_bomb_in_total():
    # Each document is within its limit; together they are not.
    filler = xhtml("<p>甲</p><!--" + "a" * (15 * MIB) + "-->")
    docs = {f"b{i}.xhtml": filler for i in range(10)}
    refuse(epub(docs), *TOO_BIG)


def test_bomb_in_opf_and_docx():
    # The limit holds for the XML parts too.
    pad = "<!--" + "a" * (20 * MIB) + "-->"
    refuse(swap(simple(), "OEBPS/content.opf", opf(["c0.xhtml"]) + pad), *TOO_BIG)
    # A DOCX keeps the whole novel in this one part, so there the limit is 64 MiB.
    pad = "<!--" + "a" * (65 * MIB) + "-->"
    refuse(make_zip({"[Content_Types].xml": "<Types/>", "word/document.xml": document(para("甲")) + pad}), *TOO_BIG)


def test_big_pictures_are_not_a_bomb():
    # An illustrated book is mostly pictures nobody reads: only what is read counts.
    files = {f"OEBPS/p{i}.png": PNG + b"\0" * (20 * MIB) for i in range(8)}
    assert titles(accept(simple(files=files))) == WANT[:3]


def test_too_many_entries():
    # Over 20,000 entries the archive is refused before its members are looked at.
    refuse(simple(files={f"x/{i}": b"" for i in range(20_001)}), *TOO_BIG)


@pytest.mark.parametrize("size", [1, 0xFFFFFFF0])
def test_lying_sizes(size):
    # A declared size is only a claim: small ones hide a bomb, huge ones ask for the memory.
    value = size.to_bytes(4, "little")
    small = patch_headers(simple(), "OEBPS/c1.xhtml", (22, value), (24, value))
    survive(small)
    bomb = simple(files={"OEBPS/c1.xhtml": xhtml("<p>" + "a" * (40 * MIB) + "</p>")})
    book = survive(patch_headers(bomb, "OEBPS/c1.xhtml", (22, value), (24, value)))
    assert book is None or len(book.text) < 17 * MIB


def test_path_traversal(tmp_path, monkeypatch):
    # Member names are only looked up in the archive: nothing is written, nothing outside is read.
    monkeypatch.chdir(tmp_path)
    (tmp_path / "secret.xhtml").write_text(xhtml("<p>机密</p>"), encoding="utf-8")
    outside = ["../../secret.xhtml", "../../../../../../etc/hosts", "/etc/hosts", "file:///etc/hosts",
               (tmp_path / "secret.xhtml").as_uri(), "%2e%2e/%2e%2e/secret.xhtml", "..\\..\\secret.xhtml"]
    data = make_zip(
        {
            "META-INF/container.xml": container(),
            "OEBPS/content.opf": opf(["c0.xhtml", *outside, "c1.xhtml"]),
            "OEBPS/c0.xhtml": chapter(CHAPTERS[0]),
            "OEBPS/c1.xhtml": chapter(CHAPTERS[1]),
            "../secret.xhtml": xhtml("<p>机密</p>"),
            "../../evil.txt": b"x",
            "/abs.txt": b"x",
        }
    )
    book = accept(data)
    assert titles(book) == WANT[:2]
    assert "机密" not in book.text and "localhost" not in book.text
    assert [p.name for p in tmp_path.iterdir()] == ["secret.xhtml"]
    assert not (tmp_path.parent / "evil.txt").exists()


LAUGHS = (
    '<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa">'
    + "".join(f'<!ENTITY {b} "{f"&{a};" * 10}">' for a, b in zip("abcdefgh", "bcdefghi"))
    + "]>"
)
XXE = '<!DOCTYPE x [<!ENTITY i SYSTEM "file:///etc/hosts">]>'


def with_doctype(xml: str, doctype: str, entity: str = "&i;") -> str:
    head, rest = xml.split("?>", 1) if xml.startswith("<?xml") else ("<?xml version='1.0'", xml)
    return f"{head}?>{doctype}{rest}".replace("海边的书", entity)


@pytest.mark.parametrize("doctype", [LAUGHS, XXE, "<!DOCTYPE x [\n<!ENTITY % p 'x'> %p;]>"])
@pytest.mark.parametrize("encoding", ["utf-8", "utf-16"])
def test_entity_declarations_refused(doctype, encoding):
    # Billion laughs and external entities, also in UTF-16 where a byte search finds nothing.
    xml = with_doctype(opf(["c0.xhtml", "c1.xhtml"]), doctype)
    xml = xml.replace('encoding="utf-8"', f'encoding="{encoding}"')
    refuse(swap(simple(2), "OEBPS/content.opf", xml.encode(encoding)), "damaged")


def test_entity_declarations_in_other_parts():
    # The same check guards every XML part.
    refuse(swap(simple(2), "META-INF/container.xml", with_doctype(container(), LAUGHS)), "damaged")
    refuse(docx(para("甲") + para("乙"), wrap=lambda x: with_doctype(x, LAUGHS)), "damaged")
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(2)}
    toc = with_doctype(ncx(point("海边的书", "c0.xhtml")), LAUGHS).replace(
        '<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">', "")
    book = survive(epub(docs, files={"OEBPS/toc.ncx": toc}, extra=NCX_ITEM, spine_attr=' toc="ncx"'))
    assert book is None or "aaaaaaaaaa" not in book.text


def test_plain_doctype_is_fine():
    # Old OPF and NCX files carry one; it declares nothing.
    plain = '<!DOCTYPE package PUBLIC "+//ISBN 0-9673008-1-9//DTD OEB 1.2 Package//EN" "http://x.invalid/a.dtd">'
    xml = with_doctype(opf(["c0.xhtml", "c1.xhtml"]), plain, "海边的书")
    assert accept(swap(simple(2), "OEBPS/content.opf", xml)).title == "海边的书"


DEEP = 100_000


@pytest.mark.parametrize("tag", ["div", "span", "ruby", "svg", "ul", "blockquote"])
def test_deeply_nested_xhtml(tag):
    # A recursive walk would end in RecursionError, or crash the interpreter.
    survive(one_doc(f"<p>甲</p>{f'<{tag}>' * DEEP}乙{f'</{tag}>' * DEEP}<p>丙</p>"))
    survive(one_doc(f"<p>甲</p>{f'<{tag}>' * DEEP}乙"))


def test_deeply_nested_html_keeps_its_text():
    # Depth alone is no reason to lose the prose.
    book = accept(f"<html><body>{'<div>' * DEEP}{prose('甲')}{'</div>' * DEEP}</body></html>".encode(), "a.html")
    assert paragraphs(book.text) == [prose("甲")]


def test_deeply_nested_xml():
    # The same for each XML part: OPF, container, NCX and DOCX.
    deep = "<x>" * DEEP + "</x>" * DEEP
    survive(swap(simple(2), "OEBPS/content.opf", opf(["c0.xhtml", "c1.xhtml"], after=deep)))
    survive(swap(simple(2), "META-INF/container.xml", container().replace("<rootfiles>", deep + "<rootfiles>")))
    head = '<navPoint><navLabel><text>甲</text></navLabel><content src="c0.xhtml"/>'
    points = head * DEEP + "</navPoint>" * DEEP
    docs = {f"c{i}.xhtml": chapter(CHAPTERS[i]) for i in range(2)}
    survive(epub(docs, files={"OEBPS/toc.ncx": ncx(points)}, extra=NCX_ITEM, spine_attr=' toc="ncx"'))
    survive(swap(simple(2), "OEBPS/nav.xhtml", xhtml('<nav epub:type="toc">' + "<ol><li>" * DEEP + "</nav>")))
    cell = "<w:tbl><w:tr><w:tc>"
    survive(docx(cell * DEEP + para("甲") + "</w:tc></w:tr></w:tbl>" * DEEP))


@pytest.mark.parametrize("piece", ["<", "<a ", "<!--", "</", "&", "<![CDATA[", "<p x='", " ", "<br>"])
def test_repeated_fragments_of_markup(piece):
    # Unfinished constructs repeated many times are the classic way to make a parser quadratic.
    start = time.monotonic()
    survive(("<html><body><p>甲</p>" + piece * 60_000).encode(), "a.html")
    assert time.monotonic() - start < 30


def test_nul_in_a_document():
    # NUL is refused by normalise; whatever the importer does, it must be a TextError.
    survive(one_doc("<p>甲\x00乙</p>"))


@pytest.mark.parametrize("make", [calibre, sigil, web_novel, lambda: word()], ids=["calibre", "sigil", "web", "word"])
def test_random_damage(make):
    # Flipped bytes reach every error path of zipfile and zlib; only TextError may come out.
    rng, data = random.Random(7), make()
    for _ in range(150):
        broken = bytearray(data)
        for _ in range(rng.randint(1, 8)):
            broken[rng.randrange(4, len(broken))] = rng.randrange(256)
        survive(bytes(broken))


# --- DOCX -----------------------------------------------------------------------------

W = (
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'
)


def run(text: str) -> str:
    return f'<w:r><w:rPr><w:rFonts w:hint="eastAsia"/></w:rPr><w:t xml:space="preserve">{text}</w:t></w:r>'


def para(text: str, style: str = "", props: str = "") -> str:
    style = f'<w:pStyle w:val="{style}"/>' if style else ""
    return f"<w:p><w:pPr>{style}{props}</w:pPr>{run(text)}</w:p>"


def document(body: str) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f"<w:document {W}><w:body>{body}<w:sectPr/></w:body></w:document>"
    )


def styles(entries: dict[str, str]) -> str:
    body = "".join(
        f'<w:style w:type="paragraph" w:styleId="{i}"><w:name w:val="{n}"/></w:style>' for i, n in entries.items()
    )
    return f"<w:styles {W}>{body}</w:styles>"


def core(title: str, author: str) -> str:
    return (
        "<cp:coreProperties "
        'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        f'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title>'
        f"<dc:creator>{author}</dc:creator></cp:coreProperties>"
    )


def docx(body: str, named: dict[str, str] | None = None, props: str | None = None, wrap=lambda x: x) -> bytes:
    files: dict[str, bytes | str] = {"[Content_Types].xml": "<Types/>", "word/document.xml": wrap(document(body))}
    if named is not None:
        files["word/styles.xml"] = styles(named)
    if props is not None:
        files["docProps/core.xml"] = props
    return make_zip(files)


def word() -> bytes:
    """English Word: a title, one Heading 1 for the book and Heading 2 for each chapter."""
    body = para("海边的书", "Title") + para("上册", "Heading1")
    for t in CHAPTERS[:3]:
        body += para(t, "Heading2") + para(prose(t)) + para(more(t), "Normal")
    names = {"Normal": "Normal", "Title": "Title", "Heading1": "heading 1", "Heading2": "heading 2"}
    return docx(body, names, core("海边的书", "某人"))


def wps() -> bytes:
    """WPS and Chinese Word: style ids are bare numbers and letters, names are in styles.xml."""
    body = para("海边的书", "a3")
    for t in NAMES[:3]:
        body += para(t, "1") + para(prose(t), "a") + para(more(t), "2")
    return docx(body, {"a": "Normal", "a3": "Title", "1": "heading 1", "2": "Body Text"}, core("Untitled", ""))


def test_word_docx():
    # One Heading 1 is the book, so the chapters are the Heading 2 paragraphs.
    book = accept(word(), "book.docx")
    assert titles(book) == WANT[:3]
    assert (book.title, book.author, book.cover) == ("海边的书", "某人", None)
    assert len(paragraphs(book.text)) == 11


def test_wps_docx():
    # Style id "2" is body text here: only the name says what a style is.
    book = accept(wps(), "book.docx")
    assert titles(book) == NAMES[:3]
    assert (book.title, book.author) == ("", "")


def test_docx_into_the_library(tmp_path):
    # Chapters named without 第N章 come only from the styles.
    book = accept(wps())
    lib = Library(tmp_path)
    chapters = lib.chapters(lib.create(book.text, "书", book.heads))
    assert [(c.kind, c.title) for c in chapters] == [("preamble", ""), *(("chapter", n) for n in NAMES[:3])]


def test_docx_outline_level():
    # Headings made in outline view or by a custom style; level 9 means body text.
    direct = "".join(
        para(n, props='<w:outlineLvl w:val="0"/>') + para(prose(n), props='<w:outlineLvl w:val="9"/>')
        for n in NAMES[:3]
    )
    assert titles(accept(docx(direct))) == NAMES[:3]
    styled = "".join(para(n, "af1") + para(prose(n), "a") for n in NAMES[:3])
    data = docx(styled, {"a": "Normal"})
    data = swap(data, "word/styles.xml", styles({"a": "Normal"}).replace(
        "</w:styles>", '<w:style w:styleId="af1"><w:name w:val="我的标题"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr>'
        "</w:style></w:styles>"))
    assert titles(accept(data)) == NAMES[:3]


def test_docx_without_headings():
    # Most typed novels: 第N章 as plain text, left to split_chapters.
    body = "".join(para(t) + para(prose(t)) for t in CHAPTERS[:3])
    book = accept(docx(body))
    assert book.heads is None
    assert paragraphs(book.text) == [x for t in CHAPTERS[:3] for x in (t, prose(t))]


def test_docx_tracked_changes():
    # Insertions are part of the text, deletions are not.
    body = (
        f'<w:p>{run("他走了")}<w:del w:id="1" w:author="x"><w:r><w:delText>不远</w:delText></w:r></w:del>'
        f'<w:del w:id="2" w:author="x">{run("删掉")}</w:del>'
        f'<w:ins w:id="3" w:author="x">{run("很远")}</w:ins></w:p>'
    )
    assert paragraphs(accept(docx(body)).text) == ["他走了很远"]


def test_docx_tables_in_reading_order():
    # Cell by cell, row by row, between the paragraphs around the table.
    rows = "".join(
        "<w:tr>" + "".join(f"<w:tc>{para(c)}</w:tc>" for c in row) + "</w:tr>" for row in ("甲乙", "丙丁")
    )
    data = docx(para("前") + f"<w:tbl>{rows}</w:tbl>" + para("后"))
    assert "".join(squeezed(accept(data))) == "前甲乙丙丁后"


def test_docx_runs_breaks_and_fields():
    # Runs join, w:br ends a paragraph, tabs separate, field codes and note marks are silent.
    body = (
        f"<w:p>{run('他')}{run('走了')}<w:r><w:br/></w:r>{run('她')}<w:hyperlink>{run('没走')}</w:hyperlink></w:p>"
        '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGEREF _Toc1</w:instrText></w:r>'
        f'{run("a")}<w:r><w:tab/></w:r>{run("b")}<w:r><w:footnoteReference w:id="2"/></w:r></w:p>'
    )
    assert paragraphs(accept(docx(body)).text) == ["他走了", "她没走", "a b"]


def test_docx_text_box_once():
    # Word stores a text box twice, for new and old versions.
    box = f"<w:txbxContent>{para('盒中字')}</w:txbxContent>"
    body = para("甲") + (
        f'<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><wps:txbx>{box}</wps:txbx></mc:Choice>'
        f"<mc:Fallback><w:pict>{box}</w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>"
    ) + para("乙")
    text = accept(docx(body)).text
    assert text.count("盒中字") == 1 and "甲" in text and "乙" in text


def test_docx_heading_with_a_line_break():
    # Number and name in one heading paragraph, split by Shift+Enter: heads must still match.
    body = "".join(
        f'<w:p><w:pPr><w:pStyle w:val="1"/></w:pPr>{run(f"第{NUMERALS[i]}章")}<w:r><w:br/></w:r>{run(NAMES[i])}</w:p>'
        + para(prose(NAMES[i]))
        for i in range(3)
    )
    book = accept(docx(body, {"1": "heading 1"}))
    assert book.heads is not None and len(book.heads) == 3


def test_docx_empty_headings():
    # Blank lines left in a heading style are no chapters.
    body = "".join(para(n, "1") + para("", "1") + para(prose(n)) for n in NAMES[:3])
    assert titles(accept(docx(body, {"1": "heading 1"}))) == NAMES[:3]


def test_docx_damage():
    # Cut off, malformed, and without any text.
    refuse(word()[:-200], "damaged")
    refuse(swap(word(), "word/document.xml", "<w:document>"), "damaged")
    refuse(docx(para("") + "<w:p/>"), "no_text", "empty")


# --- HTML -----------------------------------------------------------------------------


def page(charset: str = '<meta charset="utf-8">', heads: str = "h2") -> str:
    body = "".join(f"<{heads}>{n}</{heads}>\n<p>{prose(n)}</p>\n<p>{more(n)}</p>" for n in NAMES[:3])
    return f"<html><head>{charset}<title>海边的书</title></head><body><h1>海边的书</h1>{body}</body></html>"


@pytest.mark.parametrize(
    "charset",
    ['<meta charset="gb2312">', "<META CHARSET=GBK>",
     '<meta http-equiv="Content-Type" content="text/html; charset=gb2312">'],
)
def test_html_in_gb18030(charset):
    # Saved Chinese web pages say gb2312 and use characters beyond it.
    data = page(charset).replace("石阶", "石阶囍㐀").encode("gb18030")
    book = accept(data, "book.html")
    assert titles(book) == NAMES[:3]
    assert (book.title, book.author, book.cover) == ("海边的书", "", None)
    assert "囍㐀" in book.text


@pytest.mark.parametrize(
    "data",
    [
        page().encode("utf-8-sig"),
        page('<meta charset="gb2312">').encode("utf-8-sig"),  # the BOM wins
        page('<meta charset="utf-8">').encode("gb18030"),  # does not decode strictly
        page('<meta charset="x-foo">').encode(),
        page('<meta charset="undefined">').encode(),
        page("").encode("utf-16"),
        page("").encode("gb18030"),
    ],
)
def test_html_encodings(data):
    # A wrong or missing charset is settled as for a TXT file.
    book = accept(data, "book.htm")
    assert titles(book) == NAMES[:3] and book.title == "海边的书"


@pytest.mark.parametrize(
    "start",
    ["", "<!DOCTYPE html>", "\ufeff\n  <!doctype HTML>\n", '<?xml version="1.0"?>\n<!-- saved -->\n',
     "<!-- a -->\n<!-- b --> <!DOCTYPE html>"],
)
@pytest.mark.parametrize("name", ["", "book.txt"])
def test_html_by_content(start, name):
    # A page saved as .txt or without a name is still read as a page.
    assert titles(accept((start + page()).encode(), name)) == NAMES[:3]


@pytest.mark.parametrize("name", ["a.html", "A.HTM", "a.b.xhtml"])
def test_html_by_name(name):
    # A fragment without <html> is a page only if its name says so.
    data = "<p>甲</p><p>乙&amp;丙</p>".encode()
    assert paragraphs(accept(data, name).text) == ["甲", "乙&丙"]
    assert accept(data, "a.txt").text == decode_upload(data)


def test_html_unclosed_title_and_script():
    # In a single file the text after an unclosed tag is the whole book.
    for tag in ("title", "script"):
        data = f"<html><head><{tag}>雾</head><body><p>甲</p><p>{prose('乙')}</p></body></html>"
        assert prose("乙") in paragraphs(accept(data.encode(), "a.html").text)


def test_html_without_text():
    # A page of scripts and pictures.
    refuse(b"<html><head><title>x</title></head><body><script>x()</script><img alt=''></body></html>",
           "no_text", "empty", filename="a.html")


# --- Markdown and plain text ----------------------------------------------------------


def test_markdown_novel():
    # Front matter goes, the repeated level gives the chapters, light markup is cleaned.
    text = (
        "---\ntitle: 海边的书\ntags: [雾]\n---\n\n# 海边的书\n\n"
        "## 雾港\n\n他**走**了*很*远。\n\n> 信上写着字。\n\n### 其一\n\n![图](a.png)\n\n"
        "## 灯塔 ##\n\n见[这里](https://example.com/a)。\n\n## 旧信\n\n完。\n"
    )
    for name in ("a.md", "A.MARKDOWN"):
        book = accept(text.encode(), name)
        paras = paragraphs(book.text)
        assert titles(book) == NAMES[:3]
        assert "tags" not in book.text and "a.png" not in book.text and "example.com" not in book.text
        assert "他走了很远。" in paras and "信上写着字。" in paras and "见这里。" in paras


def test_markdown_leaves_prose_alone():
    # Lone asterisks, underscores, dashes and hash signs are what the author wrote.
    odd = ["- 你来了", "5 * 3 * 2 = 30", "a_b_c", "＊＊＊", "#话题#他说", "[他没有说话]", "“——”"]
    text = "\n\n".join(odd) + "\n"
    assert paragraphs(accept(text.encode(), "a.md").text) == odd


def test_markdown_rule_at_the_top_is_not_front_matter():
    # Without a closing line nothing may be dropped.
    book = accept(f"---\n\n{prose('甲')}\n\n{more('乙')}\n".encode(), "a.md")
    assert prose("甲") in book.text and more("乙") in book.text


def test_markdown_without_repeated_headings():
    # One heading is the book's title.
    assert accept("# 海边的书\n\n第一段。\n".encode(), "a.md").heads is None


PLAIN = "\n".join(f"{t}\n　　{prose(t)}\n\n　　{more(t)}" for t in CHAPTERS[:3]) + "\n"


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "utf-16", "gb18030"])
@pytest.mark.parametrize("name", ["", "a.txt", "a.bin"])
def test_plain_text_is_unchanged(encoding, name):
    # TXT uploads must give exactly what they gave before importers existed.
    data = PLAIN.encode(encoding)
    assert accept(data, name) == Imported(text=decode_upload(data))


@pytest.mark.parametrize(
    "text",
    [
        "# 雾港\n\n**甲**\n\n# 灯塔\n\n乙\n",  # Markdown marks in a TXT file are plain text
        "他写下 <html> 和 <p> 两个词。\n",  # tags in prose do not make a page
        "PK 赛开始了。\n",  # "PK" alone is no zip
        "雾" * 5000 + "\n%PDF-1.7 是文件头。\n",  # far from the start
        "BOOKMOBI 是一种格式，" + "雾" * 40 + "\n",  # not at byte 60
        "---\ntitle: x\n---\n甲\n",  # front matter only means something in Markdown
    ],
)
def test_plain_text_that_looks_like_something_else(text):
    # Content sniffing must not catch ordinary novels.
    assert accept(text.encode(), "a.txt") == Imported(text=decode_upload(text.encode()))


@pytest.mark.parametrize("data", [b"", b"  \n", "甲\x00乙".encode(), b"\xff\xfe\x00\x00a\0\0\0"])
def test_plain_text_errors_are_unchanged(data):
    # Clients already show these codes.
    with pytest.raises(TextError) as before:
        decode_upload(data)
    refuse(data, before.value.code, filename="a.txt")


def test_text_over_the_cap():
    # The upload limit grew for zip files; text keeps a cap of 32 MiB.
    refuse(b"a line of text\n" * (33 * MIB // 15), "too_large", filename="a.txt")
    refuse(b"<html>" + b"<p>line</p>" * (33 * MIB // 11), "too_large", filename="a.html")


# --- Formats that are refused ---------------------------------------------------------


@pytest.mark.parametrize(
    "data,code",
    [
        (b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n", "pdf"),
        (b"\r\n%PDF-1.4\n1 0 obj\n", "pdf"),  # leading bytes are legal
        (b"book".ljust(60, b"\0") + b"BOOKMOBI" + b"\0" * 200, "mobi"),
        (b"book".ljust(60, b"\0") + b"TEXtREAd" + b"\0" * 200, "mobi"),
        (bytes.fromhex("D0CF11E0A1B11AE1") + b"\0" * 600, "unsupported"),
        (rb"{\rtf1\ansi\ansicpg936 \'ce\'ed\par}", "unsupported"),
        (b"Rar!\x1a\x07\x01\x00" + b"\0" * 50, "unsupported"),
        (b"7z\xbc\xaf\x27\x1c" + b"\0" * 50, "unsupported"),
        (b"\x1f\x8b\x08\x00" + b"\0" * 50, "unsupported"),
        (make_zip({"book.txt": PLAIN}), "unsupported"),
        (make_zip({"[Content_Types].xml": "<Types/>", "xl/workbook.xml": "<workbook/>"}), "unsupported"),
        (b"PK\x03\x04" + b"\0" * 100, "damaged"),
    ],
    ids=["pdf", "pdf-late", "mobi", "prc", "doc", "rtf", "rar", "7z", "gzip", "zipped-txt", "xlsx", "bad-zip"],
)
@pytest.mark.parametrize("name", ["", "book.epub", "book.txt", "book.html", "book.md"])
def test_refused_formats(data, code, name):
    # Each gets the message that tells the user what to do, whatever the file is called.
    refuse(data, code, filename=name)


def test_empty_zip():
    # No local header, only the end record.
    refuse(make_zip({}), "unsupported", "damaged", "not_text")


# --- Library.create with heads --------------------------------------------------------


def create(tmp_path, paras: list[str], heads):
    lib = Library(tmp_path)
    book_id = lib.create(normalise("\n".join(paras)), "书", heads)
    return lib.get(book_id), lib.chapters(book_id)


def test_heads_rule_over_the_text(tmp_path):
    # Given heads win: 第N章 lines that are not heads stay in the body.
    paras = ["题记", "雾港", "甲", "第一章 假", "乙", "灯塔", "丙丙"]
    book, chapters = create(tmp_path, paras, [(1, "雾港"), (5, "灯塔")])
    assert [(c.index, c.kind, c.title, c.heading, c.start, c.end, c.chars) for c in chapters] == [
        (0, "preamble", "", None, 0, 1, 2),
        (1, "chapter", "雾港", 1, 2, 5, 1 + len("第一章 假") + 1),
        (2, "chapter", "灯塔", 5, 6, 7, 2),
    ]
    assert book["split"] == "headings"


def test_sections_without_a_body_are_dropped(tmp_path):
    # Volume headings and a last heading with nothing after it, as in split_chapters.
    heads = [(0, "上册"), (1, "雾港"), (3, "完")]
    _, chapters = create(tmp_path, ["上册", "雾港", "甲", "完"], heads)
    assert [(c.index, c.title, c.start, c.end) for c in chapters] == [(0, "雾港", 2, 3)]


def test_long_heading_is_cut_in_the_title_only(tmp_path):
    # The list shows 120 characters; the text keeps the whole line.
    long = "长" * 300
    _, chapters = create(tmp_path, [long, "甲", "灯塔", "乙"], [(0, long), (2, "灯塔")])
    assert chapters[0].title == "长" * 120
    assert long in (next(tmp_path.glob("*/source.txt"))).read_text(encoding="utf-8")


def test_heads_that_leave_no_section(tmp_path):
    # Only headings: split_chapters makes one whole section, so the book is not empty.
    _, chapters = create(tmp_path, NAMES[:2], [(0, NAMES[0]), (1, NAMES[1])])
    assert [(c.kind, c.start, c.end) for c in chapters] == [("whole", 0, 2)]


def test_too_many_heads(tmp_path):
    # The chapter cap holds for heads from a file, and leaves nothing behind.
    count = 20_001
    paras = [x for i in range(count) for x in (f"h{i}", "a")]
    with pytest.raises(TextError) as caught:
        create(tmp_path, paras, [(2 * i, f"h{i}") for i in range(count)])
    assert caught.value.code == "too_many_chapters"
    assert not list(tmp_path.glob("*/source.txt"))


def test_create_without_heads_is_unchanged(tmp_path):
    # TXT books and old callers.
    lib = Library(tmp_path)
    for book_id in (lib.create(PLAIN, "书"), lib.create(PLAIN, "书", None)):
        assert [c.title for c in lib.chapters(book_id)] == CHAPTERS[:3]
