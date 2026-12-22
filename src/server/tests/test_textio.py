"""Decoding and normalising uploads."""

import codecs
import time
import unicodedata

import pytest

from audiobook.textio import MAX_PARAGRAPH_CHARS, TextError, clean_title, decode_upload, split_long

SAMPLE = "第一章 开端\n他走进房间。\n"


@pytest.mark.parametrize(
    "data",
    [
        SAMPLE.encode("utf-8"),
        codecs.BOM_UTF8 + SAMPLE.encode("utf-8"),
        SAMPLE.encode("utf-16"),  # with BOM
        SAMPLE.encode("utf-16-be").join([codecs.BOM_UTF16_BE, b""]),
        SAMPLE.encode("gb18030"),
        SAMPLE.encode("gbk"),
        SAMPLE.replace("\n", "\r\n").encode("utf-8"),
    ],
)
def test_encodings_decode_to_same_text(data):
    assert decode_upload(data) == SAMPLE


# Fictional text. Big5 bytes also decode as GB18030 without an error (into nonsense), so
# these check that the decoder tells the two apart instead of taking the first that works.
TRADITIONAL = (
    "第一章 夜雨\n"
    "「明天還走嗎？」他問。她沒有回答，只把傘收起來，靠在門邊。遠處傳來更鼓，一下，又一下。\n"
    "屋裡的火盆快滅了，他添了兩塊炭，火光重新亮起來。\n"
)
SIMPLIFIED = (
    "第一章 夜雨\n"
    "“明天还走吗？”他问。她没有回答，只把伞收起来，靠在门边。远处传来更鼓，一下，又一下。\n"
    "屋里的火盆快灭了，他添了两块炭，火光重新亮起来。\n"
)
CANTONESE = "第二章\n「佢哋去咗邊度？」阿明問。「我都唔知，啲人講嘅嘢好亂。」\n"


@pytest.mark.parametrize("encoding", ["big5", "cp950"])
def test_big5_decodes_as_big5(encoding):
    assert decode_upload(TRADITIONAL.encode(encoding)) == TRADITIONAL


def test_hong_kong_big5_decodes():
    # 咗, 啲 and 嘅 exist only in Big5-HKSCS, not in cp950.
    assert decode_upload(CANTONESE.encode("big5hkscs")) == CANTONESE


def test_big5_with_an_undefined_character_keeps_the_rest():
    # A3C0 is reserved in Big5 and in HKSCS (a user-defined character, say): the rest of
    # the book is still read as Big5, with one replacement mark in its place.
    head, tail = TRADITIONAL.split("他問")
    data = head.encode("cp950") + b"\xa3\xc0" + ("他問" + tail).encode("cp950")
    assert decode_upload(data) == head + "\ufffd" + "他問" + tail


def test_simplified_gb_text_stays_gb18030():
    # These bytes also decode strictly as Big5, into nonsense.
    data = SIMPLIFIED.encode("gb18030")
    data.decode("cp950")  # does not raise: the decoder has to choose
    assert decode_upload(data) == SIMPLIFIED


def test_gb_text_with_a_few_kana_stays_gb18030():
    text = SIMPLIFIED * 20 + "她叫さくら。\n"
    assert decode_upload(text.encode("gb18030")) == text


@pytest.mark.parametrize(
    "text", ["第一章\n她叫さくら。\n", "第二章 α粒子\n他把β射线和γ射线分开。\n", "第三章 さくら\n"]
)
def test_short_gb_text_with_kana_or_greek_stays_gb18030(text):
    # Short texts also decode strictly as Big5; GB18030 keeps them unless Big5 reads
    # clearly cleaner.
    assert decode_upload(text.encode("gb18030")) == text


def test_hong_kong_big5_with_an_undefined_character():
    # Only the line with the bad pair is read leniently: the HKSCS-only characters of the
    # other lines survive.
    data = CANTONESE.encode("big5hkscs") * 20 + b"\xa3\xc0\n" + CANTONESE.encode("big5hkscs")
    assert decode_upload(data) == CANTONESE * 20 + "\ufffd\n" + CANTONESE


def test_big5_kana_use_the_eten_layout():
    # Taiwanese Big5 files keep kana in the ETEN layout (C6A1-C8FE), which Big5-HKSCS
    # follows and Python's cp950 does not.
    text = TRADITIONAL + "「さくら、まって！」她回頭。\n"
    assert decode_upload(text.encode("big5hkscs")) == text


def test_big5_kana_in_the_second_half_of_the_eten_block():
    # の is C755 and ア is C77C in the ETEN layout: a line with only these must not be
    # read with cp950, where C755 is another kana.
    text = TRADITIONAL + "「這是我の秘密。」她笑著說。\nアイ笑了。\n"
    assert decode_upload(text.encode("big5hkscs")) == text


def test_big5_kana_in_a_file_without_newlines():
    # Old Mac files end lines with CR only: the whole book is one line to the decoder.
    text = (TRADITIONAL + "「這是我の秘密。」\n") * 50
    data = text.replace("\n", "\r").encode("big5hkscs")
    assert decode_upload(data) == text


def test_big5_with_kana_names_and_an_undefined_character():
    text = (TRADITIONAL + "「サクラ！」她回頭。\n") * 10
    data = text.encode("big5hkscs") + b"\xa3\xc0\n"
    assert decode_upload(data) == text + "\ufffd\n"


def test_taiwan_user_defined_character_is_marked_not_guessed():
    # FA40 is a user-defined character in Taiwan's cp950 but an ordinary character in
    # Big5-HKSCS. A book with no Hong Kong text gets a mark there, not that character.
    head, tail = TRADITIONAL.split("他問")
    data = head.encode("cp950") + b"\xfa\x40" + ("他問" + tail).encode("cp950")
    assert decode_upload(data) == head + "\ufffd" + "他問" + tail


def test_big5_name_in_a_user_defined_character_is_not_refused():
    # 8241 is in the user-defined area: a name written with it repeats on every line.
    line = "「小".encode("cp950") + b"\x82\x41" + "，你先走。」他說。\n".encode("cp950")
    data = TRADITIONAL.encode("cp950") + line * 40
    assert decode_upload(data) == TRADITIONAL + "「小\ufffd，你先走。」他說。\n" * 40


def test_text_with_many_japanese_names_is_not_refused():
    # About one wide character in nine is kana: odd, but far from a wrong reading.
    line = "さくら说：“明天还走吗？”他问。\n"
    text = (line + SIMPLIFIED) * 30
    assert decode_upload(text.encode("gb18030")) == text
    trad = ("さくら說：「明天還走嗎？」他問。\n" + TRADITIONAL) * 30
    assert decode_upload(trad.encode("big5hkscs")) == trad


@pytest.mark.parametrize("encoding", ["gb18030", "big5"])
def test_text_punctuated_in_ascii(encoding):
    # No full-width punctuation to judge by: the odd characters decide.
    source = SIMPLIFIED if encoding == "gb18030" else TRADITIONAL
    text = source.translate(str.maketrans("，。？“”「」", ",.?\"\"\"\"")) * 10
    assert decode_upload(text.encode(encoding)) == text


def test_kana_heavy_gb_text_with_little_punctuation():
    # Kana make GB18030 look odder than its Big5 reading; the few quotes and question
    # marks left still decide.
    text = ("サクラとハルトは" + SIMPLIFIED.replace("，", " ").replace("。", "")) * 10
    assert decode_upload(text.encode("gb18030")) == text


@pytest.mark.parametrize("legacy", ["gb18030", "cp950"])
def test_a_utf8_chapter_in_a_legacy_file_is_refused(legacy):
    # Half the book would come out garbled; it is refused, as before Big5 was recognised.
    source = SIMPLIFIED if legacy == "gb18030" else TRADITIONAL
    data = (source * 2).encode("utf-8") + (source * 40).encode(legacy)
    with pytest.raises(TextError) as info:
        decode_upload(data)
    assert info.value.code == "encoding"


def test_big5_after_a_long_ascii_preface():
    preface = "This preface is long and plain.\n" * 10_000  # about 320,000 characters
    text = preface + TRADITIONAL
    assert decode_upload(text.encode("cp950")) == text


def test_big5_lead_byte_followed_by_a_non_trail_byte():
    # A4 cannot pair with A0; both go, and the next character is read as itself.
    head, tail = TRADITIONAL.split("他問")
    data = head.encode("cp950") + b"\xa4\xa0" + ("他問" + tail).encode("cp950")
    assert decode_upload(data) == head + "\ufffd" + "他問" + tail


def test_gb_text_cut_mid_character_keeps_the_rest():
    data = (SIMPLIFIED * 5).encode("gb18030")[:-2]  # drops the newline and half of the last 。
    assert decode_upload(data) == (SIMPLIFIED * 5)[:-2] + "\ufffd\n"



def test_nfc_normalisation():
    decomposed = "Café\n"
    assert decode_upload(decomposed.encode("utf-8")) == unicodedata.normalize("NFC", decomposed)


def test_trailing_space_bom_and_controls_removed():
    raw = "﻿第一章  \n他\x07走。\t\n\n\n"
    assert decode_upload(raw.encode("utf-8")) == "第一章\n他走。\n"


@pytest.mark.parametrize(
    "data, code",
    [
        (b"", "empty"),
        (b"\n\n   \n", "empty"),
        ("　\n".encode("utf-8"), "empty"),  # ideographic space only
        (b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR", "not_text"),
        (b"PK\x03\x04\x14\x00\x00\x00\x08\x00", "not_text"),
        (b"\xff\xfe\x00\x00a\x00\x00\x00", "encoding"),  # UTF-32
        (b"\x80\xff\xfe\x81\x30", "encoding"),
        ("x" * 1000 + "\x01" * 20, "not_text"),  # str on purpose: encoded below
    ],
)
def test_rejected(data, code):
    if isinstance(data, str):
        data = data.encode("utf-8")
    with pytest.raises(TextError) as info:
        decode_upload(data)
    assert info.value.code == code


def test_clean_title():
    assert clean_title(None) == ""
    assert clean_title("  我的\u202e书\n名\x00 ") == "我的 书 名"
    assert len(clean_title("长" * 500)) == 120


def test_too_many_lines_rejected_before_normalising(monkeypatch):
    from audiobook import textio

    monkeypatch.setattr(textio, "MAX_PARAGRAPHS", 2)
    monkeypatch.setattr(textio.unicodedata, "is_normalized", lambda *a: pytest.fail("NFC ran"))
    with pytest.raises(TextError) as info:
        decode_upload(b"a\r" * 10)  # CR-only line endings count too
    assert info.value.code == "too_many_lines"


SENTENCE = "雾很大，他没有回头，只是把灯放在了门口。"


def joined(parts):
    return "".join("".join(parts).split())


def test_ordinary_paragraphs_are_not_cut():
    paras = ["第一章", "雾" * MAX_PARAGRAPH_CHARS, SENTENCE]
    assert split_long(paras) == (paras, [0, 1, 2])


def test_a_book_without_line_breaks_is_cut_after_sentences():
    text = SENTENCE * 400
    parts, first = split_long(["序", text, "完"])
    assert (first[0], first[1], parts[first[2]]) == (0, 1, "完")
    assert "".join(parts[1:-1]) == text
    assert all(len(p) <= MAX_PARAGRAPH_CHARS and p.endswith("。") for p in parts[1:-1])


def test_joined_paragraphs_are_cut_at_their_indents():
    text = "\u3000\u3000".join(["第一章 雾港", SENTENCE * 60, "第二章 来信", SENTENCE * 60])
    assert split_long([text])[0][0] == "第一章 雾港"
    assert "第二章 来信" in split_long([text])[0]


def test_a_quote_is_not_cut_and_its_marks_stay_with_it():
    quote = "他说：“" + SENTENCE * 40 + "”"
    parts, _ = split_long([SENTENCE * 30 + quote + SENTENCE * 80])
    assert all(p.count("“") == p.count("”") for p in parts)
    assert joined(parts) == SENTENCE * 30 + quote + SENTENCE * 80


@pytest.mark.parametrize("text", [
    "雾" * 9000, "雾，" * 4500, "“" + SENTENCE * 400, "fog " * 3000 + ".", "……" * 4000, "\u3000 " * 5000 + "雾" * 3000 + "\u3000 " * 9])
def test_text_without_a_good_place_is_cut_all_the_same(text):
    parts, _ = split_long([text])
    assert joined(parts) == "".join(text.split())
    assert all(0 < len(p) <= MAX_PARAGRAPH_CHARS for p in parts)


def test_cutting_takes_time_in_proportion_to_the_text():
    start = time.perf_counter()
    split_long(["“" + "雾" * 1_000_000, "\u3000 " * 500_000 + "雾" * 1_000_000, "“雾。" * 400_000])
    assert time.perf_counter() - start < 10


def test_split_long_pieces_read_back_as_the_same_paragraphs():
    # Other Unicode spaces between two indents are no paragraph of their own: they would
    # vanish when the text is read back, and every later number would be off by one.
    line = "a" * 1000 + "\u3000\u3000\u2003\u3000\u3000" + "\u2003" + "b" * 1001
    out, first = split_long([line, "end"])
    assert out == [p.strip() for p in out if p.strip()]
    assert out[first[1]] == "end" and first[1] == 2
