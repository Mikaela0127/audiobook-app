"""Emotion vectors for many lines in one batch (stdlib only).

IndexTTS asks its Qwen emotion model about each line just before reading it: one small
LLM `generate` per line, about 2.5 s of mostly Python time, a fifth of a render (measured
2026-12-19). `Batched` wraps that model. `prepare(texts)` puts the same prompts through
one `generate` per BATCH lines and keeps the tokens each line was answered with;
`inference(text)`, which IndexTTS calls as before, then replays those tokens through the
model's own `inference`, so the parsing and everything after it is the model's code,
unchanged. Every line gets an answer of its own, used once: the same text twice is asked
twice, as it was line by line. A line that was not prepared, or whose answer did not
finish, is asked alone as before.

The model and tokenizer are only called, never imported, so the logic is tested without
them.
"""

BATCH = 16
BATCH_CHARS = 4000  # rows x the longest text in a batch: keeps a batch near 1 GB on the card
MAX_NEW_TOKENS = 160  # a finished answer is a JSON object of eight scores, about 60 tokens


def batches(texts):
    """The texts in groups of similar length (less padding), fewer rows when they are long."""
    batch = []
    for text in sorted(texts, key=len):
        if batch and (len(batch) == BATCH or (len(batch) + 1) * len(text) > BATCH_CHARS):
            yield batch
            batch = []
        batch.append(text)
    if batch:
        yield batch


class _Row(list):
    """Token ids that slice and convert like the tensor row `inference` reads."""

    def __getitem__(self, key):
        got = super().__getitem__(key)
        return _Row(got) if isinstance(key, slice) else got

    def tolist(self):
        return list(self)


class _Replay:
    """Stands in for the LLM during one `inference` call: it "generates" a known answer."""

    def __init__(self, model, answer):
        self.device = model.device
        self.answer = answer

    def generate(self, **inputs):
        prompt = inputs["input_ids"][0]
        return [_Row([0] * len(prompt) + self.answer)]  # `inference` drops the prompt part


class Batched:
    def __init__(self, inner):
        self.inner = inner  # the model's QwenEmotion
        self.ready = {}  # text -> the answers (token ids) not used yet, one per line

    def __getattr__(self, name):  # anything else the model reads from its QwenEmotion
        return getattr(self.inner, name)

    def prepare(self, texts):
        """Ask about every text, a batch at a time, replacing what was kept before.
        Returns how many answers are ready."""
        tok, model = self.inner.tokenizer, self.inner.model
        ends = model.generation_config.eos_token_id
        ends = set(ends if isinstance(ends, (list, tuple)) else [ends]) | {tok.eos_token_id}
        self.ready = {}
        side = tok.padding_side
        tok.padding_side = "left"  # every row must end where its answer starts
        try:
            for batch in batches([t for t in texts if isinstance(t, str) and t]):
                prompts = [tok.apply_chat_template(
                    [{"role": "system", "content": f"{self.inner.prompt}"},
                     {"role": "user", "content": f"{text}"}],
                    tokenize=False, add_generation_prompt=True, enable_thinking=False)
                    for text in batch]
                inputs = tok(prompts, return_tensors="pt", padding=True).to(model.device)
                rows = model.generate(**inputs, max_new_tokens=MAX_NEW_TOKENS,
                                      pad_token_id=tok.eos_token_id)
                width = len(inputs["input_ids"][0])
                for text, row in zip(batch, rows):
                    answer = row[width:].tolist()
                    end = next((n for n, token in enumerate(answer) if token in ends), None)
                    if end is not None:  # no end token: cut off mid-answer, ask alone later
                        self.ready.setdefault(text, []).append(answer[:end + 1])
        finally:
            tok.padding_side = side
        return sum(len(answers) for answers in self.ready.values())

    def inference(self, text):
        answers = self.ready.get(text)
        if not answers:
            return self.inner.inference(text)
        answer = answers.pop()
        real = self.inner.model
        self.inner.model = _Replay(real, answer)
        try:
            return self.inner.inference(text)
        finally:
            self.inner.model = real
