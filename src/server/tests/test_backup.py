import errno
import json
import os
import threading

import pytest

from audiobook import backup, render, tray
from audiobook.backup import Backup, BackupError, safe_name

A, B = "a" * 12, "b" * 12


def add_book(root, book_id, title, chapters=("One", "Two")):
    book = root / book_id
    (book / "audio").mkdir(parents=True)
    (book / "state.json").write_text(json.dumps({"title": title}), "utf-8")
    (book / "chapters.json").write_text(json.dumps(
        {"split": "x", "chapters": [{"index": i, "title": t} for i, t in enumerate(chapters)]}), "utf-8")
    return book


def finish(book, index, signature="1" * 16, data=b"mp3", runs=True):
    if runs:
        render.chapter_mp3(book, index, signature).write_bytes(data)
    path = render.chapter_index(book, index)
    path.write_text(json.dumps({"signature": signature, "runs": [{}] if runs else []}), "utf-8")
    os.utime(path, ns=(1, int(signature[0], 16) + 1))  # a changed file always shows


@pytest.fixture
def env(tmp_path):
    root, folder = tmp_path / "books", tmp_path / "cloud"
    root.mkdir()
    folder.mkdir()
    return root, folder, Backup(root)


def files(folder):
    return {str(p.relative_to(folder)).replace(os.sep, "/"): p.read_bytes()
            for p in folder.rglob("*") if p.is_file()}


def test_off_until_a_folder_is_chosen(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.run_once()
    assert files(folder) == {}
    assert b.status()["on"] is False


def test_copies_finished_chapters_only(env):
    root, folder, b = env
    book = add_book(root, A, "Fog: Harbour?", ("第一章 开始", "Empty", "Later"))
    finish(book, 0, data=b"one")
    finish(book, 1, runs=False)  # nothing to read: no MP3
    b.set_folder(str(folder))
    b.run_once()
    assert files(folder) == {f"Audiobooks/Fog Harbour [{A}]/00000 第一章 开始.mp3": b"one"}
    s = b.status()
    assert (s["copied"], s["total"], s["running"], s["error"]) == (1, 1, False, None)


def test_nothing_is_written_again(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))
    b.run_once()
    target = folder / "Audiobooks" / f"Book [{A}]" / "00000 One.mp3"
    before = target.stat().st_ino
    b.run_once()
    b.set_folder(str(folder))  # the same folder again keeps the record
    b.run_once()
    again = Backup(root)  # and so does a restart
    again.run_once()
    assert target.stat().st_ino == before
    assert again.status()["copied"] == 1


def test_a_new_render_replaces_its_copy_and_a_lost_copy_comes_back(env):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0, data=b"old")
    b.set_folder(str(folder))
    b.run_once()
    name = f"Audiobooks/Book [{A}]/00000 One.mp3"
    finish(book, 0, signature="2" * 16, data=b"new")
    b.run_once()
    assert files(folder) == {name: b"new"}
    (folder / name).unlink()
    b.run_once()
    assert files(folder) == {name: b"new"}


def test_other_files_and_deleted_books_stay(env):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    (folder / "mine.txt").write_bytes(b"x")
    b.set_folder(str(folder))
    b.run_once()
    before = files(folder)
    book.rename(root / ".gone")
    b.run_once()
    assert files(folder) == before and "mine.txt" in before
    assert b.status()["total"] == 0


def test_a_new_title_does_not_start_another_folder(env):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    b.set_folder(str(folder))
    b.run_once()
    (root / "_server" / "shelf.json").write_text(json.dumps({"books": {A: {"title": "Shown"}, B: {"title": "Shown"}}}))
    finish(book, 1)
    finish(add_book(root, B, "Other"), 0)
    b.run_once()
    assert {p.name for p in (folder / "Audiobooks").iterdir()} == {f"Book [{A}]", f"Shown [{B}]"}


def test_a_missing_folder_is_never_created(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))
    folder.rmdir()
    b.run_once()
    assert b.status()["error"] == "folder_missing"
    assert not folder.exists()
    folder.mkdir()
    b.run_once()
    assert b.status()["error"] is None and len(files(folder)) == 1


@pytest.mark.parametrize("make", [lambda root, folder: root, lambda root, folder: root / "sub",
                                  lambda root, folder: folder / "no", lambda root, folder: "relative"])
def test_folders_that_are_refused(env, make):
    root, folder, b = env
    (root / "sub").mkdir()
    with pytest.raises(BackupError):
        b.set_folder(str(make(root, folder)))
    assert b.status()["on"] is False


@pytest.mark.parametrize("number,code", [(errno.ENOSPC, "folder_full"), (errno.EIO, "folder_error")])
def test_a_failed_write_leaves_nothing_behind(env, monkeypatch, number, code):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))

    def fail(fd):
        raise OSError(number, "x")

    monkeypatch.setattr(backup.os, "fsync", lambda fd, real=os.fsync: real(fd) if "tmp" not in names(fd) else fail(fd))
    b.run_once()
    assert b.status()["error"] == code
    assert files(folder) == {}
    assert b.status()["copied"] == 0


def names(fd):
    """"tmp" for the audio copy being written, told apart from the JSON record by size."""
    return "tmp" if os.fstat(fd).st_size == 3 else ""


def test_a_damaged_copy_is_not_kept(env, monkeypatch):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))
    monkeypatch.setattr(backup, "_digest", lambda p: "0")
    b.run_once()
    monkeypatch.undo()
    assert b.status()["error"] == "folder_error" and files(folder) == {}


def test_one_file_in_use_does_not_hold_the_others(env, monkeypatch):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    finish(book, 1)
    b.set_folder(str(folder))
    real = backup._retry_on_lock

    def busy(op, *args):
        if str(args[-1]).endswith("One.mp3"):
            raise PermissionError(errno.EACCES, "in use")
        return real(op, *args)

    monkeypatch.setattr(backup, "_retry_on_lock", busy)
    b.run_once()
    assert list(files(folder)) == [f"Audiobooks/Book [{A}]/00001 Two.mp3"]
    s = b.status()
    assert (s["copied"], s["total"], s["error"]) == (1, 2, "folder_refused")


def test_a_pass_ends_when_the_folder_changes(env, tmp_path, monkeypatch):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    finish(book, 1)
    other = tmp_path / "other"
    other.mkdir()
    b.set_folder(str(folder))
    real = backup._retry_on_lock

    def switch(op, *args):
        monkeypatch.setattr(backup, "_retry_on_lock", real)
        b.set_folder(str(other))
        return real(op, *args)

    monkeypatch.setattr(backup, "_retry_on_lock", switch)
    b.run_once()
    assert files(folder) == {}  # the copy under way is given up
    b.run_once()
    assert len(files(other)) == 2 and b.status()["copied"] == 2


def test_turning_off_stops_and_on_again_goes_on(env):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    b.set_folder(str(folder))
    b.run_once()
    b.turn_off()
    finish(book, 1)
    b.run_once()
    assert len(files(folder)) == 1
    b.turn_on()
    b.run_once()
    assert len(files(folder)) == 2


def test_a_damaged_record_means_off(env):
    root, folder, b = env
    (root / "_server").mkdir()
    for text in ("{", "[]", '{"on": true, "folder": 3, "books": {}}'):
        (root / "_server" / "backup.json").write_text(text)
        assert Backup(root).status()["on"] is False


def test_choosing(env):
    root, folder, _ = env
    release, asked = threading.Event(), []

    def pick(current):
        asked.append(current)
        release.wait(5)
        return answer[0]

    def settle():
        for t in threading.enumerate():
            if t.name == "backup-choose":
                t.join(5)

    b, answer = Backup(root, pick=pick), [None]
    assert b.choose() is True
    assert b.choose() is False and b.status()["choosing"]
    release.set()
    settle()  # cancelled
    assert b.status() == {"on": False, "folder": None, "choosing": False, "choose_error": None,
                          "running": False, "copied": None, "total": None, "error": None}
    answer[0] = str(root)
    b.choose()
    settle()
    assert b.status()["choose_error"] == "folder_inside" and not b.status()["on"]
    answer[0] = str(folder)
    b.choose()
    settle()
    s = b.status()
    assert s["on"] and s["folder"] == str(folder) and s["choose_error"] is None
    assert asked == [None, None, None]
    assert Backup(root).choose() is False  # no dialog on this system


def test_the_thread_copies_and_stops(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.start()
    b.set_folder(str(folder))
    for _ in range(100):
        if files(folder) and b.status()["copied"] == 1:
            break
        threading.Event().wait(0.05)
    b.stop()
    assert b.status()["copied"] == 1 and not b._thread.is_alive()


@pytest.mark.parametrize("text,name", [
    ("a/b\\c:d*e?f\"g<h>i|j", "a b c d e f g h i j"), ("  .x. ", "x"), ("", "F"), ("...", "F"),
    ("con", "_con"), ("COM1.x", "_COM1.x"), ("console", "console"), ("a\u202eb\x00c\nd", "abc d"),
    ("字" * 200, "字" * 60)])
def test_safe_names(text, name):
    assert safe_name(text, "F") == name


def test_the_folder_dialog_passes_paths_as_base64(monkeypatch):
    import base64

    calls = []

    class Done:
        returncode, stdout = 0, base64.b64encode("G:\\我的雲端硬碟".encode())

    monkeypatch.setattr(tray.subprocess, "run", lambda cmd, **kw: calls.append((cmd, kw)) or Done)
    assert tray.pick_folder("C:\\'; x") == "G:\\我的雲端硬碟"
    cmd, kw = calls[0]
    assert base64.b64decode(kw["env"]["AUDIOBOOK_START_FOLDER"]).decode() == "C:\\'; x"
    assert not any("; x" in part for part in cmd)
    Done.stdout = b""
    assert tray.pick_folder(None) is None
    Done.returncode = 1
    with pytest.raises(OSError):
        tray.pick_folder(None)


def test_the_folder_above_books_called_audiobooks_is_refused(tmp_path):
    root = tmp_path / "Audiobooks"
    root.mkdir()
    with pytest.raises(BackupError, match="folder_inside"):
        Backup(root).set_folder(str(tmp_path))


def test_paths_stay_under_the_windows_limit(env, tmp_path):
    root, _, b = env
    deep = tmp_path
    while backup._length(str(deep)) < 160:
        deep = deep / "deep folder"
    deep.mkdir(parents=True)
    finish(add_book(root, A, "\U0001f600" * 200, ("字" * 200,)), 0)
    b.set_folder(str(deep))
    b.run_once()
    b.run_once()
    (name,) = files(deep)
    assert backup._length(str(deep / name) + ".tmp") <= 259
    longer = deep / ("x" * 60)
    longer.mkdir()
    with pytest.raises(BackupError, match="folder_long"):
        b.set_folder(str(longer))


def test_an_unsaved_record_is_not_believed(env, monkeypatch):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))

    def fail(path, data):
        raise OSError(errno.ENOSPC, "x")

    with monkeypatch.context() as m:
        m.setattr(backup, "_write_json", fail)
        b.run_once()
        assert b.status()["error"] == "record_failed"
        with pytest.raises(BackupError, match="record_failed"):
            b.turn_off()
        assert b.status()["on"] is True
    b.run_once()
    assert (b.status()["error"], b.status()["copied"]) == (None, 1)


def test_turning_off_wins_over_a_slow_turning_on(env):
    root, folder, b = env
    b.set_folder(str(folder))
    generation = b._generation
    b.turn_off()
    b.set_folder(str(folder), generation)
    assert b.status()["on"] is False


def test_failing_passes_wait_longer(env, monkeypatch):
    root, folder, b = env
    b.poll = 1
    waits, errors = [], ["folder_full"] * 7 + ["folder_missing", None]

    class Wake:
        def clear(self): ...
        def set(self): ...

        def wait(self, seconds):
            waits.append(seconds)
            if len(waits) == 9:
                b._stop.set()
            return False

    b._wake = Wake()
    monkeypatch.setattr(b, "run_once", lambda: b._report(None, error=errors[len(waits)]))
    b._loop()
    assert waits == [2, 4, 8, 16, 32, 32, 32, 1, 1]


def test_malformed_books_in_the_record_are_dropped(env):
    root, folder, _ = env
    finish(add_book(root, A, "Book"), 0)
    (root / "_server").mkdir()
    for books in ({A: "x"}, {A: {"chapters": []}}, {A: {"chapters": {"0": 3}}}):
        (root / "_server" / "backup.json").write_text(json.dumps({"on": True, "folder": str(folder), "books": books}))
        b = Backup(root)
        b.run_once()
        assert b.status()["copied"] == 1
    (root / "_server" / "backup.json").write_text('{"on": true, "folder": "", "books": {}}')
    assert Backup(root).status()["on"] is False


def test_an_unreadable_book_is_said_not_hidden(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    book = add_book(root, B, "Other")
    finish(book, 0)
    good = (book / "state.json").read_text("utf-8")
    (book / "state.json").write_text("{", "utf-8")
    b.set_folder(str(folder))
    b.run_once()
    assert (b.status()["copied"], b.status()["error"]) == (1, "books_unread")
    (book / "state.json").write_text(good, "utf-8")
    b.run_once()
    assert (b.status()["copied"], b.status()["error"]) == (2, None)


def test_a_late_mp3_is_found(env):
    root, folder, b = env
    book = add_book(root, A, "Book")
    finish(book, 0)
    mp3 = backup.render.current_mp3(book, 0)
    mp3.rename(mp3.with_suffix(".later"))
    b.set_folder(str(folder))
    b.run_once()
    assert b.status()["total"] == 0
    mp3.with_suffix(".later").rename(mp3)
    b.run_once()
    assert b.status()["copied"] == 1


def test_stopping_during_a_copy_leaves_nothing(env, monkeypatch):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))
    real = backup._digest

    def digest(path):
        b.turn_off()
        return real(path)

    monkeypatch.setattr(backup, "_digest", digest)
    b.run_once()
    assert files(folder) == {}


def test_stopping_wins_over_a_folder_still_being_looked_at(env, monkeypatch):
    root, folder, b = env
    b.pick = lambda current: str(folder)
    real = backup.name_limit

    def slow(path):
        b.turn_off()
        return real(path)

    monkeypatch.setattr(backup, "name_limit", slow)
    b._choose(None)
    assert b.status()["on"] is False


def test_turning_on_without_the_folder_keeps_its_error(env):
    root, folder, b = env
    b.set_folder(str(folder))
    b.turn_off()
    folder.rename(folder.with_name("away"))
    with pytest.raises(BackupError, match="folder_missing"):
        b.turn_on()
    assert b.status()["choose_error"] == "folder_missing"
    folder.with_name("away").rename(folder)
    b.turn_on()
    assert b.status()["choose_error"] is None


def test_a_record_without_a_size_is_not_a_copy(env):
    root, folder, b = env
    finish(add_book(root, A, "Book"), 0)
    b.set_folder(str(folder))
    b.run_once()
    (name,) = files(folder)
    (folder / name).unlink()
    del b._state["books"][A]["chapters"]["0"]["size"]
    b.run_once()
    assert list(files(folder)) == [name]


def test_a_title_changed_in_case_only_is_copied_once(env, monkeypatch):
    root, folder, b = env
    finish(add_book(root, A, "Book", ("Prologue",)), 0)
    b.set_folder(str(folder))
    b.run_once()
    monkeypatch.setattr(backup.os.path, "normcase", lambda p: str(p).lower())
    (path,) = [p for p in folder.rglob("*.mp3")]
    path.rename(path.with_name(path.name.upper()))  # as Windows keeps the old spelling
    monkeypatch.setattr(b, "_copy", lambda *a: pytest.fail("copied again"))
    b.run_once()
    assert b.status()["copied"] == 1
