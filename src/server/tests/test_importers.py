"""Book files to text, chapters and metadata. Every fixture is made up and built here."""

import io
import struct
import time
import zipfile

import pytest

from audiobook import importers
from audiobook.importers import read_upload
from audiobook.textio import TextError, decode_upload, normalise, paragraphs

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 20
CONTAINER = ('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
             '<rootfile full-path="OEBPS/book.opf"/></rootfiles></container>')


def archive(files: dict) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return out.getvalue()


def page(body: str) -> str:
    return ('<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html>'
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
            f"<head><title>x</title><style>p {{}}</style></head><body>{body}</body></html>")


def epub(pages: dict, toc=(), *, meta="", manifest="", guide="", files=None, ncx=False) -> bytes:
    """pages: name -> body; toc: (href, title) pairs, in a nav document or an NCX."""
    items = "".join(f'<item id="i{n}" href="{name}" media-type="application/xhtml+xml"/>'
                    for n, name in enumerate(pages))
    spine = "".join(f'<itemref idref="i{n}"/>' for n in range(len(pages)))
    built = {"mimetype": "application/epub+zip", "META-INF/container.xml": CONTAINER}
    if ncx:
        items += '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
        points = "".join(f'<navPoint><navLabel><text>{t}</text></navLabel><content src="{h}"/></navPoint>'
                         for h, t in toc)
        built["OEBPS/toc.ncx"] = f"<ncx><navMap>{points}</navMap></ncx>"
    elif toc:
        items += '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>'
        links = "".join(f'<li><a href="{h}">{t}</a></li>' for h, t in toc)
        built["OEBPS/nav.xhtml"] = page(f'<nav epub:type="toc"><ol>{links}</ol></nav>')
    built["OEBPS/book.opf"] = (
        '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f"<metadata>{meta}</metadata><manifest>{items}{manifest}</manifest>"
        f'<spine toc="ncx">{spine}</spine><guide>{guide}</guide></package>')
    built |= {f"OEBPS/{name}": page(body) for name, body in pages.items()}
    return archive(built | (files or {}))


def code(data: bytes, name: str = "") -> str:
    with pytest.raises(TextError) as caught:
        read_upload(data, name)
    return caught.value.code


def heads(book) -> list[str]:
    """The chapter titles, after checking that each head points at exactly its title."""
    paras = paragraphs(book.text)
    assert normalise(book.text) == book.text
    assert [paras[i] for i, _ in book.heads] == [title for _, title in book.heads]
    return [title for _, title in book.heads]


TWO = {"a.xhtml": "<h1>第一章 雾港</h1><p>雾很大。</p>", "b.xhtml": "<h1>第二章 来信</h1><p>信到了。</p>"}
TWO_TOC = [("a.xhtml", "第一章 雾港"), ("b.xhtml", "第二章 来信")]


# --- format -------------------------------------------------------------------------


@pytest.mark.parametrize("data, expected", [
    (b"%PDF-1.7\n...", "pdf"),
    (b"\0" * 60 + b"BOOKMOBI" + b"\0" * 20, "mobi"),
    (b"\0" * 60 + b"TEXtREAd", "mobi"),
    (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600, "unsupported"),
    (b"{\\rtf1 hello}", "unsupported"),
    (b"Rar!\x1a\x07\x00", "unsupported"),
    (b"7z\xbc\xaf\x27\x1c", "unsupported"),
    (b"\x1f\x8b\x08", "unsupported"),
    (archive({"a.txt": "x"}), "unsupported"),
    (b"PK\x03\x04 nothing more", "damaged"),
    (b"", "empty"),
])
def test_other_formats_are_named(data, expected):
    assert code(data) == expected


@pytest.mark.parametrize("data", ["第一章\n　　他说 <b>好</b>。\r\n".encode(), "第一章 雾港\n雨。".encode("gb18030")])
def test_plain_text_is_read_as_before(data):
    for name in ("", "book.txt", "book"):
        book = read_upload(data, name)
        assert (book.text, book.heads, book.title, book.author, book.cover) == (
            decode_upload(data), None, "", "", None)


def test_text_cap(monkeypatch):
    monkeypatch.setattr(importers, "MAX_TEXT_BYTES", 10)
    assert code(b"a" * 11) == "too_large"
    assert read_upload(b"a" * 10).text == "a" * 10 + "\n"


# --- EPUB ---------------------------------------------------------------------------


@pytest.mark.parametrize("ncx", [False, True])
def test_epub_contents_give_the_chapters(ncx):
    book = read_upload(epub(TWO, TWO_TOC, ncx=ncx,
                            meta="<dc:title>雾港纪事</dc:title><dc:creator>甲</dc:creator><dc:creator>乙</dc:creator>"))
    assert book.text == "第一章 雾港\n雾很大。\n第二章 来信\n信到了。\n"
    assert heads(book) == ["第一章 雾港", "第二章 来信"]
    assert (book.title, book.author) == ("雾港纪事", "甲、乙")


def test_epub_placeholder_metadata_counts_as_none():
    book = read_upload(epub(TWO, meta="<dc:title> </dc:title><dc:title>Untitled</dc:title><dc:creator>未知</dc:creator>"))
    assert (book.title, book.author) == ("", "")


def test_epub_title_is_merged_or_inserted():
    book = read_upload(epub({
        "a.xhtml": "<p>第一章</p><p>雾港</p><p>雾很大。</p>",
        "b.xhtml": '<p>信到了。</p><p id="c 3">灯灭了。</p>',
    }, [("a.xhtml", "第一章 雾港"), ("b.xhtml#gone", "来信"), ("b.xhtml#c%203", "灯塔")]))
    assert paragraphs(book.text) == ["第一章 雾港", "雾很大。", "来信", "信到了。", "灯塔", "灯灭了。"]
    assert heads(book) == ["第一章 雾港", "来信", "灯塔"]


def test_epub_two_entries_at_one_paragraph():
    toc = [("a.xhtml", "第一卷"), *TWO_TOC, ("b.xhtml", "附")]
    assert heads(read_upload(epub(TWO, toc))) == ["第一章 雾港", "第二章 来信"]


def test_epub_contents_of_volumes_only_are_not_used():
    chapters = "".join(f"<p>第{n}章 雾</p><p>雾很大。</p>" for n in "一二三四五六")
    assert read_upload(epub({"a.xhtml": chapters, "b.xhtml": chapters},
                            [("a.xhtml", "上卷"), ("b.xhtml", "下卷")])).heads is None


def test_epub_without_contents_uses_headings():
    assert heads(read_upload(epub(TWO))) == ["第一章 雾港", "第二章 来信"]
    assert read_upload(epub({"a.xhtml": "<h1>书</h1><p>雾很大。</p>"})).heads is None


def test_epub_contents_page_is_dropped():
    links = "".join(f'<p><a href="a.xhtml#{n}">第{n}章 雾</a></p>' for n in range(1, 7))
    book = read_upload(epub({"c.xhtml": "<p>目录</p>" + links, **TWO}, [("c.xhtml", "目录"), *TWO_TOC]))
    assert "目录" not in book.text and heads(book) == ["第一章 雾港", "第二章 来信"]


def test_epub_missing_and_outside_files():
    ref = '<item id="{0}" href="{1}" media-type="application/xhtml+xml"/>'
    data = epub(TWO, manifest=ref.format("i2", "../../a.xhtml"))
    assert read_upload(data).text.count("章") == 2
    bad = {"META-INF/container.xml": CONTAINER, "OEBPS/book.opf":
           f'<package><manifest>{ref.format("i", "../../x.xhtml")}</manifest><spine><itemref idref="i"/></spine></package>'}
    assert code(archive(bad)) == "damaged"
    assert code(archive({"META-INF/container.xml": CONTAINER})) == "damaged"


def test_epub_of_pictures_has_no_text():
    assert code(epub({"a.xhtml": '<img src="1.png" alt="x"/>'})) == "no_text"


COVER = '<item id="cv" href="c.png" media-type="image/png"{}/>'


@pytest.mark.parametrize("named", [
    {"manifest": COVER.format(' properties="cover-image"')},
    {"manifest": COVER.format(""), "meta": '<meta name="cover" content="cv"/>'},
    {"guide": '<reference type="cover" href="c.png"/>'},
    {"guide": '<reference type="cover" href="cover.xhtml"/>',
     "files": {"OEBPS/cover.xhtml": page('<svg><image xlink:href="c.png"/></svg>')}},
])
def test_epub_cover(named, monkeypatch):
    files = {"OEBPS/c.png": PNG, **named.pop("files", {})}
    data = epub(TWO, **named, files=files)
    assert read_upload(data).cover == PNG
    monkeypatch.setattr(importers, "MAX_COVER_BYTES", len(PNG) - 1)
    assert read_upload(data).cover is None


def test_epub_cover_of_another_type_is_left_out():
    data = epub(TWO, manifest=COVER.format(' properties="cover-image"'), files={"OEBPS/c.png": b"GIF89a"})
    assert read_upload(data).cover is None


def encryption(uri: str, algorithm: str) -> dict:
    return {"META-INF/encryption.xml": (
        '<encryption xmlns:e="http://www.w3.org/2001/04/xmlenc#"><e:EncryptedData>'
        f'<e:EncryptionMethod Algorithm="{algorithm}"/><e:CipherData><e:CipherReference URI="{uri}"/>'
        "</e:CipherData></e:EncryptedData></encryption>")}


def test_epub_drm():
    aes = "http://www.w3.org/2001/04/xmlenc#aes128-cbc"
    assert code(epub(TWO, files=encryption("OEBPS/b.xhtml", aes))) == "drm"
    assert code(epub(TWO, files=encryption("OEBPS/book.opf", aes))) == "drm"
    for fonts in importers.FONT_OBFUSCATION:
        assert read_upload(epub(TWO, files=encryption("OEBPS/f.otf", fonts))).heads


def test_encrypted_zip_member_is_drm():
    data = bytearray(epub(TWO))
    for signature, flags in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        at = data.find(signature)
        while at >= 0:
            data[at + flags] |= 1
            at = data.find(signature, at + 4)
    assert code(data) == "drm"


# --- limits -------------------------------------------------------------------------


def test_archive_limits(monkeypatch):
    data = epub(TWO)
    for name, value in (("MAX_ENTRIES", 3), ("MAX_UNPACKED_BYTES", 500)):
        with monkeypatch.context() as m:
            m.setattr(importers, name, value)
            assert code(data) == "too_large"
    assert code(epub({"a.xhtml": "<p>" + "雾" * (6 * 1024 * 1024) + "</p>"})) == "too_large"


def test_a_false_declared_size_does_not_get_past_the_cap():
    data = bytearray(archive({"META-INF/container.xml": "<a>" + " " * 50_000_000 + "</a>"}))
    at = data.rfind(b"PK\x01\x02")
    data[at + 24:at + 28] = struct.pack("<I", 100)
    assert code(data) == "damaged"


def test_xml_entities_are_refused():
    bomb = '<!DOCTYPE a [<!ENTITY x "xx">]>'
    assert code(archive({"META-INF/container.xml": bomb + CONTAINER})) == "damaged"
    assert code(epub(TWO, files={"OEBPS/a.xhtml": bomb + page("<p>&x;</p>")})) == "damaged"
    plain = '<!DOCTYPE container PUBLIC "-//X//DTD X//EN" "x.dtd">'
    assert read_upload(epub(TWO, files={"META-INF/container.xml": plain + CONTAINER})).heads


def test_deep_nesting_is_read():
    deep = 100_000
    book = read_upload(epub({"a.xhtml": "<div>" * deep + "雾" + "</div>" * deep}))
    assert book.text == "雾\n"
    body = "<w:x>" * deep + "<w:p><w:t>雾</w:t></w:p>" + "</w:x>" * deep
    assert read_upload(docx(body)).text == "雾\n"


@pytest.mark.parametrize("unit", ["<", "<p", "<a href='", "</", "<!--", "<b>", "<script>", "<rt>",
                                  "<div hidden>", "<p>雾</b>", "&#", "<![", "a \n"])
def test_repeated_broken_markup_is_quick(unit):
    started = time.monotonic()
    try:
        read_upload(b"<html>" + (unit * 100_000).encode())
    except TextError:
        pass
    assert time.monotonic() - started < 10


def test_every_cut_of_a_file_is_a_text_error_or_a_book():
    data = epub(TWO, TWO_TOC)
    for end in range(4, len(data), 37):
        assert code(data[:end]) == "damaged"
    for at in range(0, len(data), 23):
        broken = bytearray(data)
        broken[at] ^= 0xFF
        try:
            read_upload(broken)
        except TextError:
            pass


# --- HTML ---------------------------------------------------------------------------


def html(body: str) -> list[str]:
    return paragraphs(read_upload(f"<html>{body}".encode()).text)


def test_html_paragraphs():
    assert html("<p>他说：\n  “好。”</p><p>a\n b<br>c&nbsp;&amp; d</p>e<div>f<b>g</b></div>") == [
        "他说：“好。”", "a b", "c & d", "e", "fg"]
    assert html("<p>第三章 来信</p><pre>一\n二</pre>") == ["第三章 来信", "一", "二"]


def test_html_skipped_elements():
    assert html(
        "<head><title>t</title><script>if (a < b) '<p>'</script></head><body><p>雾<sup epub:type='noteref'>1</sup>"
        "<ruby>港<rp>(</rp><rt>gang</rt><rp>)</rp></ruby><ruby>口<rt>kou</ruby>。</p><p hidden>藏<p>见"
        "<aside epub:type='footnote'><p>注</p></aside><span role='doc-pagebreak'>12</span></p>"
        "<svg><title>s</title><text>图</text></svg><template><p>x</p></template>"
    ) == ["雾港口。", "见"]


@pytest.mark.parametrize("tag", ["<script>", "<style>", "<svg>", "<template>", "<aside hidden>", "<title>",
                                 "<rt>", "<span epub:type='pagebreak'>", "<head>"])
def test_an_unclosed_skipped_element_hides_nothing_after_it(tag):
    assert html(f"<body><p>一</p>{tag}<p>二</p><p>三</p></body></html>")[-2:] == ["二", "三"]


def test_html_heads_title_and_encoding():
    text = ("<!-- saved --><!DOCTYPE html><html><head><meta charset='gb2312'><title>雾港纪事</title></head>"
            "<h1>雾港纪事</h1><h2>一<br>雾</h2><p>雾很大。</p><h2>二 信</h2><p>信到了。</p>")
    book = read_upload(text.encode("gb18030"), "book.txt")
    assert (book.title, heads(book)) == ("雾港纪事", ["一 雾", "二 信"])
    assert read_upload(text.encode("utf-8")).title == "雾港纪事"  # a wrong declaration
    assert read_upload(text.encode("utf-16")).title == "雾港纪事"
    assert read_upload("<p>雾</p>".encode(), "a.HTM").text == "雾\n"


# --- Markdown -----------------------------------------------------------------------


def test_markdown():
    source = ("---\ntitle: x\n---\n# 雾港纪事\n\n## 第一章 雾港 ##\n> 他**真的***走*了。\n![图](a.png)\n"
              "见[此处](http://x)，5*3*2。\n### 小节\n雨。\n## 第二章\n信。\n")
    book = read_upload(source.encode(), "book.md")
    assert paragraphs(book.text) == ["雾港纪事", "第一章 雾港", "他真的走了。", "见此处，5*3*2。", "小节", "雨。",
                                     "第二章", "信。"]
    assert heads(book) == ["第一章 雾港", "第二章"]
    assert read_upload(source.encode(), "book.txt").text == source


def test_markdown_leaves_prose_alone():
    source = "---\n他说：好。\n---\n#1 是他。\n* 一\n* 二\n（注）【雾】*\n"
    assert read_upload(source.encode(), "a.markdown").text == source


# --- DOCX ---------------------------------------------------------------------------


def docx(body: str, **files) -> bytes:
    styles = ('<w:styles xmlns:w="w"><w:style w:styleId="a1"><w:name w:val="heading 1"/></w:style>'
              '<w:style w:styleId="a2"><w:name w:val="My"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style></w:styles>')
    core = ('<c:coreProperties xmlns:c="c" xmlns:dc="dc"><dc:title>雾港纪事</dc:title>'
            "<dc:creator>甲</dc:creator></c:coreProperties>")
    return archive({"word/styles.xml": styles, "docProps/core.xml": core, "word/document.xml":
                    f'<w:document xmlns:w="w" xmlns:mc="mc"><w:body>{body}</w:body></w:document>', **files})


def para(text: str, props: str = "") -> str:
    return f"<w:p><w:pPr>{props}</w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"


def test_docx():
    h2 = '<w:pStyle w:val="a2"/>'
    book = read_upload(docx(
        para("雾港纪事", '<w:pStyle w:val="a1"/>') + para("一 雾", h2)
        + "<w:p><w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>雾</w:t><w:tab/><w:t>大</w:t><w:br/><w:t>雨</w:t></w:r>"
          "<w:del><w:r><w:t>删</w:t></w:r></w:del><w:r><w:instrText>PAGE</w:instrText></w:r></w:p>"
        + f"<w:tbl><w:tr><w:tc>{para('格一')}</w:tc><w:tc>{para('格二')}</w:tc></w:tr></w:tbl>"
        + "<w:p><mc:AlternateContent><mc:Choice><w:t>框</w:t></mc:Choice><mc:Fallback><w:t>框</w:t></mc:Fallback>"
          "</mc:AlternateContent></w:p>"
        + para("二 信", '<w:outlineLvl w:val="1"/>') + para("信。")
        + para("正文", h2 + '<w:outlineLvl w:val="9"/>')))
    assert paragraphs(book.text) == ["雾港纪事", "一 雾", "雾 大", "雨", "格一", "格二", "框", "二 信", "信。", "正文"]
    assert heads(book) == ["一 雾", "二 信"]
    assert (book.title, book.author) == ("雾港纪事", "甲")


def test_docx_without_headings_or_text():
    assert read_upload(docx(para("第一章 雾港") + para("雾。"))).heads is None
    assert code(docx(para(""))) == "no_text"


# --- cases from trying to break the parser ----------------------------------------------------


def chapter_pages(count: int = 2) -> dict:
    return {f"c{n}.xhtml": f"<h2>第{n}章 雾{n}</h2><p>正文{n}。</p>" for n in range(1, count + 1)}


def test_picture_heading_does_not_mark_the_text_after_it():
    body = '<h1><img src="t.png"/></h1><p>题图之后。</p><h2>雾港</h2><p>一。</p><h2>灯塔</h2><p>二。</p>'
    book = read_upload(epub({"a.xhtml": body, "b.xhtml": '<h1><img src="u.png"/></h1><p>又一段。</p>'}))
    assert [t for _, t in book.heads] == ["雾港", "灯塔"]


def test_volume_headings_do_not_hide_the_chapters():
    body = "".join(f"<h1>第{v}卷</h1>" + "".join(f"<p>第{v * 10 + n}章</p><p>正文。</p>" for n in range(5))
                   for v in (1, 2))
    assert read_upload(epub({"a.xhtml": body})).heads is None


@pytest.mark.parametrize("encoding", ["utf-8", "gb18030"])
def test_chinese_member_names_without_the_utf8_flag(encoding, monkeypatch):
    # As old Windows and Chinese tools write them; Python's zipfile always sets the flag.
    monkeypatch.setattr(zipfile.ZipInfo, "_encodeFilenameFlags",
                        lambda info: (info.filename.encode(encoding), 0))
    data = epub({"c1.xhtml": "<p>开头。</p>", "第一章.html": "<p>正文。</p>"})
    monkeypatch.undo()
    assert paragraphs(read_upload(data).text) == ["开头。", "正文。"]


def test_package_with_html_entities_and_bare_ampersands():
    book = read_upload(epub(chapter_pages(), [("c1.xhtml", "雾&nbsp;港 A&B"), ("c2.xhtml", "灯塔")], ncx=True,
                            meta="<dc:title>雾 & 港&middot;上</dc:title>"))
    assert book.title == "雾 & 港·上"
    assert [t for _, t in book.heads] == ["雾 港 A&B", "灯塔"]


def test_latin1_declared_on_utf8_text():
    markup = '<html><head><meta charset="iso-8859-1"></head><body><p>雾港的夜。</p></body></html>'
    assert read_upload(markup.encode()).text == "雾港的夜。\n"
    assert read_upload(markup.replace("雾港的夜。", "Café").encode("latin-1")).text == "Café\n"


def test_word_contents_and_phonetic_guide_are_not_text():
    styles = ('<w:styles xmlns:w="w"><w:style w:styleId="T"><w:name w:val="toc 1"/></w:style>'
              '<w:style w:styleId="H"><w:name w:val="heading 1"/></w:style></w:styles>')
    def para(text, style):
        return f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>'
    ruby = "<w:p><w:ruby><w:rt><w:r><w:t>wu</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>雾</w:t></w:r></w:rubyBase></w:ruby></w:p>"
    body = para("雾港 1", "T") + para("雾港", "H") + ruby + para("灯塔", "H") + para("光。", "")
    book = read_upload(archive({"word/styles.xml": styles,
                                "word/document.xml": f'<w:document xmlns:w="w">{body}</w:document>'}))
    assert paragraphs(book.text) == ["雾港", "雾", "灯塔", "光。"]
    assert book.heads == [(0, "雾港"), (2, "灯塔")]


MIB = 1024 * 1024


def nested(tag: str, size: int) -> str:
    count = size // (2 * len(tag) + 5)
    return f"<{tag}>x" * count + f"</{tag}>" * count


def many_entries_at_one_paragraph() -> bytes:
    toc = [("c1.xhtml", "雾港")] * 100_000
    return epub({"c1.xhtml": "<p>" + "长" * (4 * MIB) + "</p>"}, toc, ncx=True)


HOSTILE = {
    "nested titles": lambda: epub(chapter_pages(), meta=nested("title", 8 * MIB)),
    "nested contents entries": lambda: epub(
        chapter_pages(), files={"OEBPS/toc.ncx": "<ncx>" + nested("navLabel", 8 * MIB) + "</ncx>"}, ncx=True),
    "nested encryption": lambda: epub(
        chapter_pages(), files={"META-INF/encryption.xml": nested("EncryptedData", 8 * MIB)}),
    "entries at one paragraph": many_entries_at_one_paragraph,
    "punycode": lambda: b'<html><meta charset="punycode"><p>' + b"a-" + b"b9" * (4 * MIB),
    "dense tags in many pages": lambda: epub({f"{n}.xhtml": "<b></b>" * (2 * MIB) for n in range(8)}),
    "dense lines in many pages": lambda: epub({f"{n}.xhtml": "<pre>" + "a\n" * (4 * MIB) for n in range(8)}),
    "attributes": lambda: epub({f"{n}.xhtml": "<a " + "x " * (4 * MIB) + ">" for n in range(8)}),
}


@pytest.mark.parametrize("make", HOSTILE.values(), ids=HOSTILE.keys())
def test_hostile_input_takes_seconds(make):
    data = make()
    start = time.perf_counter()
    try:
        read_upload(data)
    except TextError:
        pass
    assert time.perf_counter() - start < 15


def test_markdown_with_too_many_lines_is_refused_early():
    start = time.perf_counter()
    with pytest.raises(TextError) as caught:
        read_upload(b"a\n" * 1_500_000, "a.md")
    assert caught.value.code == "too_many_lines"
    assert time.perf_counter() - start < 5


def test_invisible_characters_make_no_paragraph():
    book = read_upload(epub({"a.xhtml": "<p>&#8203;</p><h2>第一章&#8203; 雾港</h2><p>一。</p>",
                             "b.xhtml": "<h2>第二章</h2><p>二。</p>"},
                            [("a.xhtml", "第一章 雾港"), ("b.xhtml", "第二章")]))
    assert paragraphs(book.text) == ["第一章 雾港", "一。", "第二章", "二。"]


def test_blank_line_before_the_xml_declaration():
    book = read_upload(epub(chapter_pages(), files={
        "META-INF/container.xml": '\n<?xml version="1.0" encoding="utf-8"?>' + CONTAINER}))
    assert len(book.heads) == 2


def test_docx_of_a_whole_novel_is_not_too_large():
    line = "<w:p><w:r><w:t>" + "雾" * 400 + "</w:t></w:r></w:p>"
    body = line * (17 * 1024 * 1024 // len(line.encode()))
    book = read_upload(docx(body))
    assert len(book.text) > 5_000_000


def test_elements_left_open_end_with_their_paragraph():
    book = read_upload("<html><p>甲<span hidden>密</p><p>乙<a epub:type='noteref' href='n.xhtml'>1</p><p>丙</p></html>".encode())
    assert paragraphs(book.text) == ["甲", "乙", "丙"]


def test_contents_page_with_unclosed_links_is_dropped_but_linked_prose_is_kept():
    toc = "".join(f'<li><a href="c{n}.xhtml">第{n}节</li>' for n in range(6))
    people = "".join(f'<p><a href="#top">人物{n}</a></p>' for n in range(6))
    book = read_upload(epub({"toc.xhtml": toc, "who.xhtml": people, "c0.xhtml": "<p>正文。</p>"}))
    assert paragraphs(book.text) == [f"人物{n}" for n in range(6)] + ["正文。"]


def test_two_line_heading_whose_second_line_is_an_entry_too():
    book = read_upload(epub({"a.xhtml": '<p>第一章</p><p id="s">雾港</p><p>一。</p>', "b.xhtml": "<p>二。</p>"},
                            [("a.xhtml", "第一章 雾港"), ("a.xhtml#s", "雾港"), ("b.xhtml", "第二章")]))
    assert paragraphs(book.text) == ["第一章 雾港", "雾港", "一。", "第二章", "二。"]


def test_anchor_after_the_last_paragraph_stays_in_its_document():
    book = read_upload(epub({"a.xhtml": '<p>一。</p><a id="end"></a>', "b.xhtml": "<p>二。</p>", "c.xhtml": "<p>三。</p>"},
                            [("a.xhtml#end", "甲"), ("b.xhtml", "乙"), ("c.xhtml", "丙")]))
    assert paragraphs(book.text) == ["甲", "一。", "乙", "二。", "丙", "三。"]


def test_nav_titles_without_ruby_readings_and_by_role():
    data = epub({"a.xhtml": "<p>一。</p>", "b.xhtml": "<p>二。</p>"},
                [("a.xhtml", "<ruby>第一章<rt>よみ</rt></ruby><br/>雾"), ("b.xhtml", "第二章")])
    assert heads(read_upload(data)) == ["第一章 雾", "第二章"]


def test_many_authors_are_cut_between_names():
    names = [f"作者{n}" + "名" * 30 for n in range(5)]
    book = read_upload(epub({"a.xhtml": "<p>一。</p>"}, meta="".join(f"<dc:creator>{n}</dc:creator>" for n in names)))
    assert book.author == "、".join(names[:2])


def test_docx_text_box_follows_its_paragraph():
    box = f"<w:drawing><w:txbxContent>{para('框')}</w:txbxContent></w:drawing>"
    body = f"<w:p><w:r><w:t>前</w:t></w:r><w:r>{box}</w:r><w:r><w:t>后</w:t><w:noBreakHyphen/><w:t>尾</w:t></w:r></w:p>" + para("末")
    assert paragraphs(read_upload(docx(body)).text) == ["前后-尾", "框", "末"]


def test_docx_heading_style_based_on_another():
    styles = ('<w:styles xmlns:w="w"><w:style w:type="paragraph" w:styleId="h"><w:name w:val="heading 1"/></w:style>'
              '<w:style w:type="paragraph" w:styleId="mine"><w:name w:val="章"/><w:basedOn w:val="h"/></w:style>'
              '<w:style w:type="paragraph" w:styleId="x"><w:name w:val="x"/><w:basedOn w:val="y"/></w:style>'
              '<w:style w:type="paragraph" w:styleId="y"><w:name w:val="y"/><w:basedOn w:val="x"/></w:style></w:styles>')
    mine = '<w:pStyle w:val="mine"/>'
    book = read_upload(docx(para("起", mine) + para("一。", '<w:pStyle w:val="x"/>') + para("承", mine) + para("二。"),
                            **{"word/styles.xml": styles}))
    assert heads(book) == ["起", "承"]


def test_markdown_quote_of_a_heading_is_prose():
    book = read_upload("## 起\n一。\n> # 引\n## 承\n二。\n".encode(), "a.md")
    assert heads(book) == ["起", "承"]


def test_page_title_without_a_head_element_is_not_text():
    book = read_upload("<!DOCTYPE html><meta charset='utf-8'><title>雾港往事</title><h1>第一章</h1><p>一。</p>".encode())
    assert (book.title, paragraphs(book.text)) == ("雾港往事", ["第一章", "一。"])


@pytest.mark.parametrize("ruby", [
    "<rb>漢<rt>hàn<rb>字<rt>zì", "<rb>漢</rb><rb>字</rb><rtc>hànzì</rtc>", "漢<rp>(</rp><rt>hàn</rt><rp>)</rp>字<rt>zì</rt>",
    "<rb>漢<rb>字<rtc><rt>hàn<rt>zì"])
def test_ruby_keeps_the_text_and_drops_the_reading(ruby):
    assert paragraphs(read_upload(f"<html><p>一<ruby>{ruby}</ruby>二</p></html>".encode()).text) == ["一漢字二"]


@pytest.mark.parametrize("make, want", [
    (lambda: b"<html>" + b"<title>" * 200_000 + b"<br>" * 200_000 + b"</title>" * 200_000, {"no_text"}),
    (lambda: b"<html><pre>" + b"a\n" * 8_000_000 + b"</pre>", {"too_many_lines"}),
    (lambda: archive({"word/document.xml": "<w " + " ".join(f'a{i}=""' for i in range(4_100_000)) + "/>"}), {"too_large"}),
    (lambda: archive({"word/document.xml": '<!DOCTYPE w [<!\x01ENTITY x "a">]><w><p><t>&x;</t></p></w>'}), {"damaged"}),
], ids=["titles", "pre", "attributes", "hidden entity"])
def test_more_hostile_input(make, want):
    data = make()
    start = time.perf_counter()
    assert code(data) in want
    assert time.perf_counter() - start < 10


def test_entry_for_a_dropped_part_does_not_rename_the_first_chapter():
    pages = {"a.xhtml": '<p>一。</p><h2 id="b">第二章</h2><p>二。</p><aside id="n" epub:type="endnotes">注</aside>'}
    book = read_upload(epub(pages, [("a.xhtml", "第一章"), ("a.xhtml#b", "第二章"), ("a.xhtml#n", "注释")]))
    assert heads(book) == ["第一章", "第二章"]
