# Cast file format, version `cast/0.1`

A cast file tells a reader app who speaks each piece of a book, so the app can
give each character their own voice. It is written by a large model (the server's
attribution step) and kept next to the book. It holds **no book
text**: segments point into the book by chapter, paragraph and character offset,
and every paragraph carries a hash so the app can tell whether the cast file
matches the book it was made for.

One JSON file per book (UTF-8), extension `.cast.json`.

## Paragraphs and offsets

The app and the attribution step must cut the book the same way, so the rules are fixed:

1. A chapter is the text between two chapter headings, as the server's chapter
   splitter finds them (`src/server/audiobook/chapters.py`).
2. Normalise the chapter to Unicode NFC and split it on `\n`.
3. Strip each line of surrounding whitespace; drop empty lines. What is left,
   in order, are the paragraphs, numbered from 0. Paragraph 0 is usually the
   chapter heading.
4. Offsets are Unicode code points into the stripped paragraph, `start`
   inclusive, `end` exclusive.
5. `hash` is the first 16 hex digits of SHA-256 over the stripped paragraph's
   UTF-8 bytes. A chapter's `hash` is the same over its paragraphs joined by
   `\n`.

If a paragraph hash does not match, the app falls back to one narrator for that
paragraph and keeps going; it never guesses offsets in changed text.

## Segmentation (`quote-split/1`)

Inside a paragraph, text between `“` and the matching `”` is a quote; everything
else is narration. A `“` with no closing `”` runs to the end of the paragraph
(Chinese prose opens each paragraph of a long speech with `“` and closes only
the last). Headings are never split. Quote spans include their marks;
the app drops the marks before synthesis. `「」` is handled the same way when a
book uses it instead.

The model never changes the cut. It only labels each quote.

## Top level

```json
{
  "format": "cast/0.1",
  "book": { "id": "fog-harbour", "title": "雾港来信", "language": "zh-Hans" },
  "segmenter": "quote-split/1",
  "generated": { "by": "audiobook-app attribution", "model": "deepseek-flash", "date": "2026-12-01" },
  "characters": [ ... ],
  "chapters": [ ... ]
}
```

## `characters`

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Stable kebab-case id, unique in the file. `narrator` is reserved. |
| `name` | string | Main name as written in the book. |
| `aliases` | string[] | Every other name, title or form of address used for them. |
| `gender` | `male` \| `female` \| `unknown` | For default voice choice. |
| `age_band` | `child` \| `teen` \| `young-adult` \| `adult` \| `middle-aged` \| `elderly` \| `unknown` | Same. |
| `voice` | string | One line on how they should sound (pitch, pace, temperament). |
| `minor` | bool | True for walk-ons (a servant, "a guard"); apps may give these a shared voice. |

## `chapters`

```json
{
  "chapter": 2, "file": "ch-002.txt", "hash": "9f2c…", "paragraph_count": 41,
  "paragraphs": [
    { "p": 11, "hash": "a41e…", "segments": [
      { "start": 0, "end": 4,  "kind": "narration" },
      { "start": 4, "end": 15, "kind": "speech", "speaker": "harbour-master" }
    ] }
  ]
}
```

`chapter` is the number in the book's heading, not the file number. Every
paragraph is listed; segments cover the paragraph from 0 to its length with no
gaps or overlaps.

Segment `kind`:

| kind | Read by | Use |
|---|---|---|
| `narration` | narrator | Text outside quotes, and headings. |
| `speech` | `speaker` | Spoken aloud. |
| `thought` | `speaker` | Inner voice in quotes; apps may soften it. |
| `written` | `speaker` | A letter, edict or note in quotes, voiced by its author. |
| `other` | narrator | A quoted term, title or name, not anyone's words. |

Optional on any quote segment: `emotion` (free word, e.g. `angry`), and
`confidence` (`high` \| `low`); `low` marks lines the model was unsure of, for
a human to check first.

## Voice choice is not in the cast file

Which TTS voice plays which character is the listener's choice and lives in the
app. The cast file only describes how a character should sound.
