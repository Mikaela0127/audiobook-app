"""The batched emotion model wrapper (src/server/gpu/emotions.py), with stand-ins that
are called the way IndexTTS's QwenEmotion calls its tokenizer and LLM."""

import importlib.util
import json
from pathlib import Path

import pytest

# Loaded from its file, so the gpu folder never joins sys.path for the other tests.
_spec = importlib.util.spec_from_file_location(
    "gpu_emotions", Path(__file__).resolve().parents[1] / "gpu" / "emotions.py")
emotions = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(emotions)

PAD, THINK_END, EOS = 0, 1, 2
SYSTEM = "rate the feelings in the line"
LONG = "这一句的回答太长"  # the stand-in LLM answers this line with more than MAX_NEW_TOKENS
THINKS = "这一句先想一想"  # ... and this one with a thinking part before the answer


def ids(text):
    return [ord(ch) + 10 for ch in text]


def answer_for(text, nth=0):
    if text == LONG:
        return json.dumps({"calm": 0.5, "note": "x" * (emotions.MAX_NEW_TOKENS + 40)})
    if text == "坏回答":
        return "not json {"
    return json.dumps({"happy": len(text) % 7 / 10, "calm": 1.0, "nth": nth})


class Row(list):  # slices and converts like a tensor row
    def __getitem__(self, key):
        got = super().__getitem__(key)
        return Row(got) if isinstance(key, slice) else got

    def tolist(self):
        return list(self)


class Encoding(dict):
    @property
    def input_ids(self):
        return self["input_ids"]

    def to(self, device):
        return self


class Tok:
    eos_token_id = EOS
    padding_side = "right"

    def apply_chat_template(self, messages, tokenize, add_generation_prompt, enable_thinking):
        assert tokenize is False and add_generation_prompt is True and enable_thinking is False
        return f"S:{messages[0]['content']}|U:{messages[1]['content']}|A:"

    def __call__(self, texts, return_tensors, padding=False):
        rows = [ids(t) for t in texts]
        width = max(len(r) for r in rows)
        if padding:
            rows = [[PAD] * (width - len(r)) + r if self.padding_side == "left"
                    else r + [PAD] * (width - len(r)) for r in rows]
        return Encoding(input_ids=[Row(r) for r in rows],
                        attention_mask=[[int(t != PAD) for t in r] for r in rows])

    def decode(self, tokens, skip_special_tokens):
        return "".join(chr(t - 10) for t in tokens if t > EOS)


class Llm:
    device = "cpu"

    def __init__(self, tok, eos=(EOS, 99)):
        self.tok = tok
        self.calls = []  # the texts of each generate call
        self.asked = {}  # text -> times asked: every ask gets an answer of its own
        self.generation_config = type("Config", (), {"eos_token_id": eos})

    def generate(self, input_ids, attention_mask, max_new_tokens, pad_token_id):
        out, texts = [], []
        for row, mask in zip(input_ids, attention_mask):
            assert row[-1] != PAD, "a row must end where its answer starts (left padding)"
            assert mask == [int(t != PAD) for t in row], "the mask must hide exactly the padding"
            prompt = self.tok.decode(row, True)
            assert prompt.startswith(f"S:{SYSTEM}|U:") and prompt.endswith("|A:")
            text = prompt[len(f"S:{SYSTEM}|U:"):-3]
            nth = self.asked[text] = self.asked.get(text, 0) + 1
            think = ids("想一想") + [THINK_END] if text == THINKS else []
            new = (think + ids(answer_for(text, nth)) + [EOS])[:max_new_tokens]
            out.append(list(row) + new)
            texts.append(text)
        self.calls.append(texts)
        width = max(len(r) for r in out)
        return [Row(r + [pad_token_id] * (width - len(r))) for r in out]


class Emotion:
    """Its inference() reads the LLM's answer the way IndexTTS's QwenEmotion does."""
    prompt = SYSTEM

    def __init__(self, eos=(EOS, 99)):
        self.tokenizer = Tok()
        self.model = Llm(self.tokenizer, eos)

    def inference(self, text_input):
        text = self.tokenizer.apply_chat_template(
            [{"role": "system", "content": f"{self.prompt}"},
             {"role": "user", "content": f"{text_input}"}],
            tokenize=False, add_generation_prompt=True, enable_thinking=False)
        model_inputs = self.tokenizer([text], return_tensors="pt").to(self.model.device)
        generated_ids = self.model.generate(**model_inputs, max_new_tokens=32768,
                                            pad_token_id=self.tokenizer.eos_token_id)
        output_ids = generated_ids[0][len(model_inputs.input_ids[0]):].tolist()
        try:
            index = len(output_ids) - output_ids[::-1].index(THINK_END)
        except ValueError:
            index = 0
        return json.loads(self.tokenizer.decode(output_ids[index:], skip_special_tokens=True))


LINES = [f"第{n}句" + "话" * n for n in range(19)] + [THINKS]


@pytest.mark.parametrize("eos", [(EOS, 99), [EOS], EOS, None])
def test_prepared_lines_are_answered_without_asking_again(eos):
    inner = Emotion(eos)
    alone = {text: inner.inference(text) for text in LINES}
    llm = inner.model
    llm.calls.clear()
    llm.asked.clear()
    batched = emotions.Batched(inner)
    assert batched.prepare(LINES) == 20
    assert [len(c) for c in llm.calls] == [16, 4] and inner.tokenizer.padding_side == "right"
    assert llm.calls[0] == sorted(LINES, key=len)[:16]  # similar lengths share a batch
    assert {text: batched.inference(text) for text in LINES} == alone
    assert len(llm.calls) == 2 and inner.model is llm
    assert batched.prompt == inner.prompt


def test_the_same_text_twice_gets_two_answers_each_used_once():
    inner = Emotion()
    batched = emotions.Batched(inner)
    assert batched.prepare(["好。", "天亮了。", "好。"]) == 3
    assert inner.model.calls == [["好。", "好。", "天亮了。"]]
    assert sorted(batched.inference("好。")["nth"] for _ in range(2)) == [1, 2]
    assert batched.inference("好。")["nth"] == 3  # a third line, or a new take: asked alone
    assert inner.model.calls[-1] == ["好。"]


def test_a_line_not_prepared_or_cut_off_is_asked_alone():
    inner = Emotion()
    batched = emotions.Batched(inner)
    assert batched.prepare(["早上好", LONG, "", None]) == 1  # the long answer has no end token
    calls = len(inner.model.calls)
    assert batched.inference(LONG)["calm"] == 0.5 and len(inner.model.calls) == calls + 1
    assert batched.inference("没准备过的一句")["calm"] == 1.0
    assert len(inner.model.calls) == calls + 2
    assert batched.prepare(["晚安"]) == 1 and "早上好" not in batched.ready  # a new batch replaces the old


def test_long_texts_share_a_batch_with_fewer_rows():
    short, long_ = ["短" * 10] * 20, ["长" * 900] * 5
    sizes = [len(b) for b in emotions.batches(long_ + short)]
    assert sizes == [16, 4, 4, 1]  # 4 rows of 900 characters stay under BATCH_CHARS, 5 do not
    assert [len(b) for b in emotions.batches(["巨" * 9000] * 2)] == [1, 1]
    assert list(emotions.batches([])) == []


def test_the_llm_is_put_back_when_the_replayed_answer_cannot_be_read():
    inner = Emotion()
    llm = inner.model
    batched = emotions.Batched(inner)
    assert batched.prepare(["坏回答"]) == 1
    with pytest.raises(ValueError):
        batched.inference("坏回答")
    assert inner.model is llm


def test_the_padding_side_is_put_back_when_the_llm_fails():
    inner = Emotion()
    inner.model.generate = lambda **kw: 1 / 0
    with pytest.raises(ZeroDivisionError):
        emotions.Batched(inner).prepare(["早上好"])
    assert inner.tokenizer.padding_side == "right"
