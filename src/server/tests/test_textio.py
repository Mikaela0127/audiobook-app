"""Decoding and normalising uploads."""

import codecs
import unicodedata

import pytest

from audiobook.textio import TextError, clean_title, decode_upload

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
    assert clean_title("  我的‮书\n名\x00 ") == "我的 书 名"
    assert len(clean_title("长" * 500)) == 120


def test_too_many_lines_rejected_before_normalising(monkeypatch):
    from audiobook import textio

    monkeypatch.setattr(textio, "MAX_PARAGRAPHS", 2)
    monkeypatch.setattr(textio.unicodedata, "is_normalized", lambda *a: pytest.fail("NFC ran"))
    with pytest.raises(TextError) as info:
        decode_upload(b"a\r" * 10)  # CR-only line endings count too
    assert info.value.code == "too_many_lines"
