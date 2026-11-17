"""Offline Win32 API contracts; native interoperability has a separate check."""

from pathlib import Path, PureWindowsPath
import sys
from types import SimpleNamespace

import pytest

from blade_agent.host.sessions import history_guard_windows as windows_guard


@pytest.fixture
def win32_api(monkeypatch):
    class WindowsError(Exception):
        def __init__(self, code):
            self.winerror = code

    # Match pywin32's module exports; these two flags are not in win32con.
    constants = SimpleNamespace(
        FILE_FLAG_BACKUP_SEMANTICS=0x02000000,
        FILE_SHARE_READ=1, FILE_SHARE_WRITE=2, FILE_SHARE_DELETE=4,
        OPEN_EXISTING=3, OPEN_ALWAYS=4,
        FILE_ATTRIBUTE_REPARSE_POINT=0x400, FILE_ATTRIBUTE_DIRECTORY=0x10,
        GENERIC_READ=0x80000000, GENERIC_WRITE=0x40000000,
        LOCKFILE_EXCLUSIVE_LOCK=2, LOCKFILE_FAIL_IMMEDIATELY=1,
    )
    state = SimpleNamespace(calls=[], handles=[], attributes={}, missing=set(), error=None)

    def create_file(path, access, share, security, disposition, flags, template):
        state.calls.append(("open", path, access, share, disposition, flags))
        if path in state.missing:
            raise WindowsError(2)
        assert all(not handle.closed for handle in state.handles)
        handle = SimpleNamespace(path=path, closed=False)

        def close():
            assert not handle.closed
            handle.closed = True
            state.calls.append(("close", path))

        handle.Close = close
        state.handles.append(handle)
        return handle

    def mkdir(path, security):
        state.calls.append(("mkdir", path))
        state.missing.remove(path)

    def attributes(handle):
        default = 0 if handle.path.endswith(".lock") else constants.FILE_ATTRIBUTE_DIRECTORY
        return (state.attributes.get(handle.path, default),)

    def lock(*args):
        state.calls.append(("lock", *args))
        if state.error is not None:
            raise WindowsError(state.error)

    api = SimpleNamespace(
        FILE_FLAG_OPEN_REPARSE_POINT=0x00200000,
        CreateFile=create_file, CreateDirectory=mkdir,
        GetFileInformationByHandle=attributes,
        GetFileType=lambda _: 1, FILE_TYPE_DISK=1,
        LockFileEx=lock,
        UnlockFileEx=lambda *args: state.calls.append(("unlock", *args)),
    )
    monkeypatch.setitem(sys.modules, "pywintypes", SimpleNamespace(
        error=WindowsError, OVERLAPPED=lambda: SimpleNamespace(Offset=0, OffsetHigh=0),
    ))
    monkeypatch.setitem(sys.modules, "win32con", constants)
    monkeypatch.setitem(sys.modules, "win32file", api)
    monkeypatch.setitem(sys.modules, "ntsecuritycon", SimpleNamespace(FILE_READ_ATTRIBUTES=0x80))
    monkeypatch.setitem(sys.modules, "winerror", SimpleNamespace(
        ERROR_FILE_NOT_FOUND=2, ERROR_PATH_NOT_FOUND=3,
        ERROR_ALREADY_EXISTS=183, ERROR_LOCK_VIOLATION=33,
    ))
    state.WindowsError = WindowsError
    state.constants = constants
    return state


def test_windows_opener_pins_no_follow_parents_then_releases_them(win32_api):
    path = PureWindowsPath("C:/work/中文/.blade/history/session.jsonl")
    win32_api.missing.add(str(path.parent))
    leaf = windows_guard._open_history_lock(path)
    opens = [call for call in win32_api.calls if call[0] == "open"]
    for call in opens[:-1]:
        assert call[2:6] == (0x80, 1, 3, 0x02200000)
    assert opens[-1][1:] == (
        str(path.with_name(".session.jsonl.lock")), 0xC0000000, 7, 4, 0x00200000,
    )
    assert ("mkdir", str(path.parent)) in win32_api.calls
    assert all(handle.closed for handle in win32_api.handles[:-1])
    assert not leaf.closed
    leaf.Close()


@pytest.mark.parametrize("target", ["parent", "leaf"])
def test_windows_opener_rejects_reparse_points_and_closes_handles(win32_api, target):
    path = PureWindowsPath("C:/work/session.jsonl")
    bad_path = path.parent if target == "parent" else path.with_name(".session.jsonl.lock")
    win32_api.attributes[str(bad_path)] = 0x400
    with pytest.raises(ValueError, match="reparse"):
        windows_guard._open_history_lock(path)
    assert all(handle.closed for handle in win32_api.handles)
    if target == "parent":
        assert all(not call[1].endswith(".lock") for call in win32_api.calls if call[0] == "open")


@pytest.mark.parametrize("target", ["parent", "leaf"])
def test_windows_opener_rejects_wrong_file_type(win32_api, target):
    path = PureWindowsPath("C:/work/session.jsonl")
    bad_path = path.parent if target == "parent" else path.with_name(".session.jsonl.lock")
    win32_api.attributes[str(bad_path)] = 0 if target == "parent" else 0x10
    with pytest.raises(ValueError, match="directory|regular"):
        windows_guard._open_history_lock(path)
    assert all(handle.closed for handle in win32_api.handles)


@pytest.mark.parametrize("error", [None, 33, 5, 6], ids=["acquired", "busy", "access", "invalid-handle"])
def test_windows_guard_uses_go_byte_range_and_only_lock_conflict_is_busy(monkeypatch, win32_api, error):
    handle = SimpleNamespace(Close=lambda: win32_api.calls.append(("close",)))
    monkeypatch.setattr(windows_guard, "_open_history_lock", lambda _: handle)
    win32_api.error = error

    def acquire():
        with windows_guard.try_history_guard(Path("session.jsonl")) as acquired:
            assert acquired is (error is None)

    if error in (None, 33):
        acquire()
    else:
        with pytest.raises(win32_api.WindowsError) as caught:
            acquire()
        assert caught.value.winerror == error
    lock = win32_api.calls[0]
    # pywin32 omits Win32's reserved parameter: the two integers are low/high.
    assert lock[:5] == ("lock", handle, 3, 1, 0)
    assert (lock[5].Offset, lock[5].OffsetHigh) == (0, 0)
    if error is None:
        assert win32_api.calls[1] == ("unlock", handle, 1, 0, lock[5])
    assert [call[0] for call in win32_api.calls] == (
        ["lock", "unlock", "close"] if error is None else ["lock", "close"]
    )


def test_windows_guard_unlocks_on_body_error(monkeypatch, win32_api):
    handle = SimpleNamespace(Close=lambda: win32_api.calls.append(("close",)))
    monkeypatch.setattr(windows_guard, "_open_history_lock", lambda _: handle)
    with pytest.raises(RuntimeError, match="body"):
        with windows_guard.try_history_guard(Path("session.jsonl")) as acquired:
            assert acquired
            raise RuntimeError("body")
    assert [call[0] for call in win32_api.calls] == ["lock", "unlock", "close"]


def test_windows_asset_read_uses_existing_no_reparse_handle(monkeypatch, win32_api):
    path = PureWindowsPath("C:/work/中文/.blade/history/run-spec-fields/field.json")
    win32_api.attributes[str(path)] = 0
    api = sys.modules["win32file"]
    monkeypatch.setattr(api, "GetFileSize", lambda _: 8, raising=False)

    def read(handle, length):
        assert handle.path == str(path)
        assert all(parent.closed for parent in win32_api.handles[:-1])
        return 0, b'"frozen"'

    monkeypatch.setattr(api, "ReadFile", read, raising=False)
    assert windows_guard.read_history_file(path) == b'"frozen"'
    opens = [call for call in win32_api.calls if call[0] == "open"]
    assert opens[-1][1:] == (str(path), 0x80000000, 7, 3, 0x00200000)
    assert all(handle.closed for handle in win32_api.handles)
    assert not any(call[0] == "mkdir" for call in win32_api.calls)


@pytest.mark.parametrize("target", ["parent", "leaf"])
def test_windows_asset_read_rejects_reparse_without_creating_paths(win32_api, target):
    path = PureWindowsPath("C:/work/history/run-spec-fields/field.json")
    win32_api.attributes[str(path)] = 0
    win32_api.attributes[str(path.parent if target == "parent" else path)] = 0x400
    with pytest.raises(ValueError, match="reparse"):
        windows_guard.read_history_file(path)
    assert all(handle.closed for handle in win32_api.handles)
