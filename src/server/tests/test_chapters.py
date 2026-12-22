"""Chapter splitting. Synthetic text only; the private test book is used if present."""

import json
from pathlib import Path

import pytest

from audiobook.chapters import chapters_from_heads, is_heading, split_chapters
from audiobook.textio import decode_upload, paragraphs

REPO = Path(__file__).resolve().parents[3]
# The made-up sample story: examples/ in the public copy, public/examples/ here.
SAMPLE = next((p for p in (REPO / "examples" / "fog-harbour.txt",
                           REPO / "public" / "examples" / "fog-harbour.txt") if p.exists()), None)
# Local only, never committed: see test_attribution.py.
REFERENCE = REPO / "data" / "private" / "quote-reference.json"


def split(text: str):
    return split_chapters(paragraphs(text))


@pytest.mark.parametrize(
    "line",
    [
        "第1章 开端",
        "第一章 开端",
        "第一百五十四章　风起",
        "第 154 章“标题，带引号”",
        "# 第 155 章 标题",
        "第１２章：全角数字",
        "第三回 宴席",
        "第二卷 江湖",
        "第十节",
        "序章",
        "楔子",
        "尾声 再见",
        "番外一 春日",
        "番外篇",
        "Chapter 3",
        "CHAPTER XII The End",
    ],
)
def test_headings(line):
    assert is_heading(line)


@pytest.mark.parametrize(
    "line",
    [
        "他说第一章写得不好。",
        "第三回合，他终于赢了。",
        "第二部分的内容很长。",
        "第一次见面的时候，她还很小。",
        "序幕拉开了。",
        "前言不搭后语。",
        "第一章" + "很长" * 40,  # too long to be a heading
        "",
    ],
)
def test_not_headings(line):
    assert not is_heading(line)


def test_basic_split_and_ranges():
    text = "书名\n作者\n\n第一章 开端\n他走进房间。\n\n她抬起头。\n第二章 转折\n雨下了一夜。\n"
    chapters = split(text)
    assert [(c.kind, c.title) for c in chapters] == [
        ("preamble", ""),
        ("chapter", "第一章 开端"),
        ("chapter", "第二章 转折"),
    ]
    paras = paragraphs(text)
    first = chapters[1]
    assert paras[first.heading] == "第一章 开端"
    assert paras[first.start:first.end] == ["他走进房间。", "她抬起头。"]
    assert first.chars == len("他走进房间。") + len("她抬起头。")
    assert [c.index for c in chapters] == [0, 1, 2]


def test_table_of_contents_and_empty_volume_headings_are_dropped():
    text = (
        "目录\n第一章 开端\n第二章 转折\n"
        "第一卷 少年\n第一章 开端\n他走进房间。\n第二章 转折\n雨下了一夜。\n"
    )
    chapters = split(text)
    assert [c.title for c in chapters] == ["", "第一章 开端", "第二章 转折"]
    assert chapters[0].kind == "preamble"  # the word 目录 itself
    assert chapters[1].chars == len("他走进房间。")


def test_no_headings_is_one_whole_chapter():
    chapters = split("只有一段。\n又一段。\n")
    assert len(chapters) == 1
    assert chapters[0].kind == "whole"
    assert (chapters[0].start, chapters[0].end) == (0, 2)


def test_no_preamble_when_text_starts_with_heading():
    chapters = split("序章\n很久以前。\n第一章 开端\n后来。\n")
    assert [c.title for c in chapters] == ["序章", "第一章 开端"]


def test_ranges_cover_every_body_paragraph_once():
    text = "前文\n第一章 甲\n一\n二\n第二章 乙\n三\n尾声\n四\n"
    chapters = split(text)
    paras = paragraphs(text)
    covered = [i for c in chapters for i in range(c.start, c.end)]
    headings = {c.heading for c in chapters if c.heading is not None}
    assert sorted(covered + list(headings)) == list(range(len(paras)))


@pytest.mark.skipif(SAMPLE is None, reason="sample story not present")
def test_sample_story():
    chapters = split(decode_upload(SAMPLE.read_bytes()))
    assert [c.kind for c in chapters] == ["preamble", "chapter", "chapter", "chapter"]
    assert [c.title for c in chapters[1:]] == ["第一章 灯塔", "第二章 旧信", "第三章 铁盒"]


@pytest.mark.skipif(not REFERENCE.exists(), reason="no local reference book")
def test_reference_chapters_joined_as_one_upload():
    """The chapters of the local reference cut, joined as one upload."""
    manifest = json.loads(REFERENCE.read_text("utf-8"))
    numbers = [int(n) for n in manifest["chapters"]]
    data = b"\n".join((REFERENCE.parent / f).read_bytes() for f in manifest["chapters"].values())
    chapters = split(decode_upload(data))
    assert [c.kind for c in chapters] == ["chapter"] * len(numbers)
    for c, n in zip(chapters, numbers):
        assert c.title.startswith(f"第 {n} 章")
    assert all(c.chars > 3000 for c in chapters)
    # The same text as GB18030 (a common encoding for Chinese TXT files) splits the same.
    gbk = decode_upload(decode_upload(data).encode("gb18030"))
    assert [c.title for c in split(gbk)] == [c.title for c in chapters]


# --- number-only lines -------------------------------------------------------------


def test_number_lines_counting_from_one_are_headings():
    text = "书名\n1\n甲。\n2\n乙。\n3\n丙。\n番外1：后来\n丁。\n"
    chapters = split(text)
    assert [(c.kind, c.title) for c in chapters] == [
        ("preamble", ""), ("chapter", "1"), ("chapter", "2"), ("chapter", "3"),
        ("chapter", "番外1：后来"),
    ]


@pytest.mark.parametrize("marks", [["１", "２"], ["一", "二"], ["1.", "2."], ["一、", "二、"], ["# 1", "# 2"]])
def test_number_line_forms(marks):
    first, second = marks
    titles = [c.title for c in split(f"{first}\n甲。\n{second}\n乙。\n")]
    assert titles == [t.lstrip("# ") for t in (first, second)]


def test_chinese_numbers_past_ten():
    lines = [f"{n}\n文。" for n in ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一"]]
    assert len(split("\n".join(lines) + "\n")) == 11


def test_stray_number_stays_text():
    # 1..4 are headings; the lone 7 breaks the sequence but 4 of 5 lines still follow it.
    text = "1\n甲。\n7\n乙。\n2\n丙。\n3\n丁。\n4\n戊。\n"
    chapters = split(text)
    assert [c.title for c in chapters] == ["1", "2", "3", "4"]
    paras = paragraphs(text)
    assert paras[chapters[0].start:chapters[0].end] == ["甲。", "7", "乙。"]


def test_mostly_other_numbers_means_no_split():
    # Only 2 of 5 number lines follow 1, 2: these numbers are something else.
    text = "1\n甲。\n5\n乙。\n2\n丙。\n9\n丁。\n4\n戊。\n"
    assert split(text)[0].kind == "whole"


@pytest.mark.parametrize("second", ["三\n二\n一", "三\n二", "二\n一"])
def test_countdowns_are_not_chapters(second):
    text = f"他数着。\n三\n二\n一\n门开了。\n又一次。\n{second}\n停！\n"
    assert split(text)[0].kind == "whole"


def test_prologue_countdown_does_not_take_part_one():
    parts = "".join(f"{n}\n正文{n}。\n" for n in "一二三四五")
    chapters = split("楔子\n三\n二\n一\n开始。\n" + parts)
    assert [c.title for c in chapters] == ["楔子", "一", "二", "三", "四", "五"]


def test_contents_page_then_a_line_then_parts():
    text = "目录\n1\n2\n3\n正文\n1\n甲。\n2\n乙。\n3\n丙。\n"
    assert [c.title for c in split(text)] == ["", "1", "2", "3"]


def test_zero_lines_do_not_dilute_the_sequence():
    text = "0\n序。\n1\n甲。\n2\n乙。\n3\n丙。\n"
    assert [c.title for c in split(text)] == ["", "1", "2", "3"]


def test_contents_page_then_numbered_parts():
    text = "目录\n1\n2\n3\n1\n甲。\n2\n乙。\n3\n丙。\n"
    chapters = split(text)
    assert [c.title for c in chapters] == ["", "1", "2", "3"]
    assert chapters[0].kind == "preamble"


def test_styles_do_not_mix():
    # Arabic 1 and Chinese 二 do not make a sequence.
    assert split("1\n甲。\n二\n乙。\n")[0].kind == "whole"


def test_numbers_ignored_with_english_chapters():
    text = "Chapter 1\n1\n甲。\n2\n乙。\nChapter 2\n丙。\n"
    assert [c.title for c in split(text)] == ["Chapter 1", "Chapter 2"]


def test_single_number_line_is_not_a_heading():
    assert split("1\n甲。\n乙。\n")[0].kind == "whole"


def test_numbers_ignored_when_book_has_numbered_chapters():
    text = "第一章 开端\n1\n甲。\n2\n乙。\n第二章 转折\n1\n丙。\n"
    assert [c.title for c in split(text)] == ["第一章 开端", "第二章 转折"]


@pytest.mark.parametrize("text, value", [("1", 1), ("１２", 12), ("十二", 12), ("二十", 20),
                                         ("一百零五", 105), ("一百一十", 110), ("一千零一十", 1010),
                                         ("两千", 2000), ("兩百零二", 202), ("九千九百九十九", 9999), ("一百〇五", 105),
                                         ("7.", 7), ("# 3", 3)])
def test_bare_number_values(text, value):
    from audiobook.chapters import bare_number

    assert bare_number(text) == value


@pytest.mark.parametrize("text", ["一二", "12345", "1a", "第1", "", "十二点", "十十", "十百", "一零",
                                  "零一", "零", "十两", "两", "一百五", "百", "千", "二十两", "0", "０", "〇"])
def test_not_bare_numbers(text):
    from audiobook.chapters import bare_number

    assert bare_number(text) is None


def _book(*heads, body=("雾从海上漫过来。", "灯塔还亮着。")):
    lines = ["雾港来信", "作者：某人"]
    for h in heads:
        lines += [h, *body]
    return lines


def test_numbered_titles_with_a_middle_dot():
    paras = _book("一·雾港", "二·来信", "三·灯塔守", "四·归航")
    chapters = split_chapters(paras)
    assert [c.kind for c in chapters] == ["preamble", "chapter", "chapter", "chapter", "chapter"]
    assert [c.title for c in chapters[1:]] == ["一·雾港", "二·来信", "三·灯塔守", "四·归航"]


@pytest.mark.parametrize("fmt", ["{}、{}", "{}. {}", "{} {}", "{}：{}", "{} · {}"])
def test_other_title_separators(fmt):
    heads = [fmt.format(n, t) for n, t in zip(("1", "2", "3"), ("雾港", "来信", "归航"))]
    assert [c.kind for c in split_chapters(_book(*heads))].count("chapter") == 3


def test_long_numbered_titles_count_up():
    from audiobook.chapters import _CN_NUMERALS

    names = {v: k for k, v in _CN_NUMERALS.items() if not k.startswith(("两", "兩"))}
    heads = [f"{names[n]}·第{n}夜" for n in range(1, 131)]
    chapters = split_chapters(_book(*heads))
    assert len([c for c in chapters if c.kind == "chapter"]) == 130
    assert chapters[-1].title == "一百三十·第130夜"


def test_sentences_starting_with_a_number_are_not_titles():
    paras = ["序", "三天后，他回到港口。", "二人沉默。", "一·雾港", "正文。", "二·来信", "正文。",
             "三天以后，雾散了；"]
    chapters = split_chapters(paras)
    assert [c.title for c in chapters if c.kind == "chapter"] == ["一·雾港", "二·来信"]


def test_a_few_named_headings_do_not_hide_the_numbered_sequence():
    paras = _book("一·雾港", "二·来信", "三·灯塔守", "四·归航")
    paras.insert(5, "第三章")  # a quoted line inside the text, not a heading
    chapters = split_chapters(paras)
    assert [c.title for c in chapters if c.kind == "chapter"] == ["一·雾港", "二·来信", "三·灯塔守", "四·归航"]


def test_named_chapters_keep_their_numbered_sub_sections():
    paras = []
    for ch in ("第一章 雾港", "第二章 来信", "第三章 归航"):
        paras += [ch, "1·清晨", "正文。", "2·黄昏", "正文。"]
    chapters = split_chapters(paras)
    assert [c.title for c in chapters] == ["第一章 雾港", "第二章 来信", "第三章 归航"]


def test_a_titled_contents_page_is_dropped():
    toc = ["目录", "一·雾港", "二·来信", "三·归航"]
    chapters = split_chapters(toc + ["一·雾港", "正文。", "二·来信", "正文。", "三·归航", "正文。"])
    assert [c.title for c in chapters if c.kind == "chapter"] == ["一·雾港", "二·来信", "三·归航"]
    assert all(c.chars > 0 for c in chapters)


def test_a_numbered_sequence_survives_gaps_and_odd_numerals():
    heads = ["一·雾港", "二·来信", "三·灯塔守", "五·归航", "六·海鸟", "六·重复", "十六·远行",
             "十七·风", "十八·雨", "十九·晴", "三十·太远"]
    titles = [c.title for c in split_chapters(_book(*heads)) if c.kind == "chapter"]
    # 6 twice: the second is body text of chapter 6; 30 is more than 10 past 19
    assert titles == ["一·雾港", "二·来信", "三·灯塔守", "五·归航", "六·海鸟", "十六·远行",
                      "十七·风", "十八·雨", "十九·晴"]


@pytest.mark.parametrize("numeral,value", [("二百十一", 211), ("一〇五", 105), ("一一", 11),
                                           ("三千零十", 3010)])
def test_heading_numerals_in_common_odd_forms(numeral, value):
    from audiobook.chapters import _number_and_style

    assert _number_and_style(numeral + "·题")[0] == value


def test_a_sentence_like_a_named_heading_is_not_one():
    assert not is_heading("第一部，他想了很久。终于走了”")
    assert is_heading("第一部 雾港")


def test_chapters_from_heads():
    paras = ["题记", "上卷", "雾" * 130, "雾很大。", "信", "信到了。", "终"]
    chapters = chapters_from_heads(paras, [(1, "上卷"), (2, paras[2]), (4, "信"), (6, "终")])
    # the volume title and the last head have no text of their own
    assert [(c.index, c.title, c.kind, c.heading, c.start, c.end, c.chars) for c in chapters] == [
        (0, "", "preamble", None, 0, 1, 2),
        (1, "雾" * 120, "chapter", 2, 3, 4, 4),
        (2, "信", "chapter", 4, 5, 6, 4),
    ]


def test_a_book_whose_heads_hold_no_text_is_split_by_its_lines(tmp_path):
    from audiobook.library import Library

    library = Library(tmp_path)
    book_id = library.create("第一章\n雾。\n终\n", "书", [(2, "终")])
    assert [c.title for c in library.chapters(book_id)] == ["第一章"]


# --- a heading printed twice ---------------------------------------------------------------


def outline(paras, chapters):
    return [(paras[c.heading] if c.heading is not None else None, c.title, paras[c.start:c.end]) for c in chapters]


TWICE = ["书名", "1.第1章 雾", "第1章 雾", "一。", "二。", "2.第2章 港（求票）", "第2章 港", "三。"]


def test_heading_printed_twice_in_a_plain_text():
    assert outline(TWICE, split_chapters(TWICE)) == [
        (None, "", ["书名"]), ("第1章 雾", "第1章 雾", ["一。", "二。"]), ("第2章 港", "第2章 港", ["三。"])]


def test_heading_printed_twice_after_the_place_the_file_names():
    heads = [(1, TWICE[1]), (5, TWICE[5])]
    assert outline(TWICE, chapters_from_heads(TWICE, heads)) == outline(TWICE, split_chapters(TWICE))


def test_the_heading_with_a_name_is_kept():
    paras = ["第1章 雾", "第1章", "一。", "后记", "后记", "二。"]
    assert outline(paras, chapters_from_heads(paras, [(0, "第1章 雾"), (3, "后记")])) == [
        ("第1章 雾", "第1章 雾", ["一。"]), ("后记", "后记", ["二。"])]


@pytest.mark.parametrize("line", ["第2章 港", "第1节 雾", "第1章他来了。", "第1回合开始", "1.第1个人", "一。"])
def test_other_lines_under_a_heading_stay(line):
    paras = ["1.第1章 雾", line, "一。"]
    assert outline(paras, chapters_from_heads(paras, [(0, paras[0])])) == [(paras[0], paras[0], [line, "一。"])]


def test_two_entries_with_one_number_stay_two_chapters():
    paras = ["第1章 上", "一。", "第1章 下", "二。"]
    assert [c.title for c in chapters_from_heads(paras, [(0, "第1章 上"), (2, "第1章 下")])] == ["第1章 上", "第1章 下"]


def test_text_equal_to_a_title_that_is_no_numbered_heading_stays():
    paras = ["回家", "回家", "一。", "雾港", "雾港", "二。", "终", "终"]
    assert [x[2] for x in outline(paras, chapters_from_heads(paras, [(0, "回家"), (4, "雾港"), (6, "终")]))] == [
        ["回家", "一。", "雾港"], ["二。"], ["终"]]


@pytest.mark.parametrize("line", ["第一章？他愣住了！", "第一章：究竟写了什么？"])
def test_speech_that_starts_with_the_chapter_number_stays(line):
    paras = ["第一章 雾港", line, "一。"]
    assert outline(paras, chapters_from_heads(paras, [(0, paras[0])]))[0][2] == [line, "一。"]


def test_repeated_heading_with_a_question_mark():
    paras = ["7.第7章 谁来啦（求票）", "第7章 谁来了？", "一。"]
    assert outline(paras, split_chapters(paras)) == [("第7章 谁来了？", "第7章 谁来了？", ["一。"])]


def test_name_only_in_the_first_print():
    paras = ["第1章 雾", "一。", "2.第2章 港", "第2章", "二。"]
    assert [(c.title, paras[c.start:c.end]) for c in split_chapters(paras)] == [("第1章 雾", ["一。"]), ("第2章 港", ["二。"])]


def test_a_new_book_without_line_breaks_gets_paragraphs(tmp_path):
    from audiobook.library import Library

    long = "雾很大，他没有回头。" * 400
    library = Library(tmp_path)
    book_id = library.create(f"第一章 雾\n{long}\n第二章 港\n一。\n", "书", [(0, "第一章 雾"), (2, "第二章 港")])
    chapters = library.chapters(book_id)
    assert [c.title for c in chapters] == ["第一章 雾", "第二章 港"]
    paras = paragraphs((library.folder(book_id) / "source.txt").read_text("utf-8"))
    assert "".join(paras[chapters[0].start:chapters[0].end]) == long
    assert max(map(len, paras)) <= 2000 and paras[chapters[1].start:chapters[1].end] == ["一。"]
