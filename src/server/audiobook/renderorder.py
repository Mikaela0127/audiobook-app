"""The order a book's chapters render in after approval: ahead of the reading place.

Pure rules (tested in tests/test_render_order.py); the queue applies them with
JobQueue.reorder and JobQueue.move_to_front, and app.py decides when.

Priorities of render jobs (the worker takes the highest first, then the oldest):
a flag's re-render 8, the trial chapter 5, "render this next" 4, read-ahead 0. Voice
auditions share the GPU: a new description 10, a batch of rounds 0.
"""

from __future__ import annotations

AHEAD = 0  # the chapters queued after approval, re-ordered as the reading place moves
# "render this next": before every book's read-ahead, after a flag and after any book's
# waiting trial chapter (a trial is one chapter per book and the user waits to approve it).
NEXT = 4
# A reading place that moves more chapters than this re-orders the queue. A smaller move
# (reading on, or back a little) leaves it: the order from the last place is still right.
FAR_CHAPTERS = 3


def reading_order(chapters: list[int], reading: int | None) -> list[int]:
    """The book's chapters (given in book order) in the order to render them: the reading
    place's chapter, the ones after it, then the ones before it. Without a reading place,
    or with one the book does not have, book order."""
    if reading not in chapters:
        return list(chapters)
    at = chapters.index(reading)
    return chapters[at:] + chapters[:at]


def ranks(chapters: list[int], reading: int | None) -> dict[int, int]:
    """Chapter -> its place in reading_order (0 renders first)."""
    return {index: n for n, index in enumerate(reading_order(chapters, reading))}


def moved_far(chapters: list[int], before: int | None, after: int, waiting: set[int]) -> bool:
    """Whether a move of the reading place from `before` to `after` re-orders the queue:
    a move to a chapter whose job is still waiting (it should come first now), or one of
    more than FAR_CHAPTERS chapters. A first place (before None) counts as far."""
    if after == before:
        return False
    if after in waiting:
        return True
    if before not in chapters or after not in chapters:
        return True
    return abs(chapters.index(after) - chapters.index(before)) > FAR_CHAPTERS
