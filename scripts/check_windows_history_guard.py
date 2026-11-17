#!/usr/bin/env python3
"""Native Windows/Python/Go lock check, without importing the server stack.

Build ba/internal/host/sessions/testdata/history_guard and pass --probe PATH.
Only pywin32 and the Python standard library are required.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "host/src/blade_agent/host/sessions/history_guard_windows.py"
spec = importlib.util.spec_from_file_location("history_guard_windows", MODULE)
assert spec is not None and spec.loader is not None
guard_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard_module)
PROBE: Path


class HistoryGuardInterop(unittest.TestCase):
    def test_pywin32_file_api_exports(self):
        import ntsecuritycon
        import pywintypes
        import win32con
        import win32file

        # These constants intentionally come from different pywin32 modules.
        self.assertEqual(ntsecuritycon.FILE_READ_ATTRIBUTES, 0x80)
        self.assertEqual(win32file.FILE_FLAG_OPEN_REPARSE_POINT, 0x00200000)
        self.assertEqual(win32con.FILE_FLAG_BACKUP_SEMANTICS, 0x02000000)
        self.assertEqual(win32con.LOCKFILE_EXCLUSIVE_LOCK | win32con.LOCKFILE_FAIL_IMMEDIATELY, 3)
        for name in (
            "CreateFile", "CreateDirectory", "GetFileInformationByHandle",
            "GetFileType", "LockFileEx", "UnlockFileEx",
        ):
            self.assertTrue(callable(getattr(win32file, name)), name)
        self.assertEqual((pywintypes.OVERLAPPED().Offset, pywintypes.OVERLAPPED().OffsetHigh), (0, 0))

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="history-guard-")
        self.addCleanup(temporary.cleanup)
        self.workspace = Path(temporary.name) / "中文"
        self.session = self.workspace / "s1"
        (self.session / "workspace").mkdir(parents=True)
        self.history = self.session / ".blade/history/session.jsonl"
        self.history.parent.mkdir(parents=True)
        self.sidecar = self.history.with_name(".session.jsonl.lock")

    def probe(self):
        result = subprocess.run(
            [str(PROBE), str(self.workspace), "s1", "try"],
            check=True, capture_output=True, text=True, timeout=15,
        )
        return result.stdout.strip()

    def start_holder(self):
        process = subprocess.Popen(
            [str(PROBE), str(self.workspace), "s1", "hold"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True,
        )

        def cleanup():
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=15)

        self.addCleanup(cleanup)
        with ThreadPoolExecutor(max_workers=1) as reader:
            pending = reader.submit(process.stdout.readline)
            try:
                self.assertEqual(pending.result(timeout=15).strip(), "acquired")
            except BaseException:
                process.kill()
                raise
        return process

    def test_python_holder_blocks_go_then_releases(self):
        with guard_module.try_history_guard(self.history) as acquired:
            self.assertTrue(acquired)
            self.assertEqual(self.probe(), "busy")
            self.assertEqual(self.sidecar.stat().st_size, 0)
            with guard_module.try_history_guard(self.history) as repeated:
                self.assertFalse(repeated)
        self.assertEqual(self.probe(), "acquired")

    def test_lock_covers_only_the_first_byte(self):
        import pywintypes
        import win32con
        import win32file

        with guard_module.try_history_guard(self.history) as acquired:
            self.assertTrue(acquired)
            other = win32file.CreateFile(
                str(self.sidecar), win32con.GENERIC_READ | win32con.GENERIC_WRITE,
                win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE | win32con.FILE_SHARE_DELETE,
                None, win32con.OPEN_EXISTING, 0, None,
            )
            overlap = pywintypes.OVERLAPPED()
            overlap.Offset = 1
            try:
                win32file.LockFileEx(
                    other, win32con.LOCKFILE_EXCLUSIVE_LOCK | win32con.LOCKFILE_FAIL_IMMEDIATELY,
                    1, 0, overlap,
                )
                win32file.UnlockFileEx(other, 1, 0, overlap)
            finally:
                other.Close()

    def test_go_holder_blocks_python_on_empty_sidecar_then_releases(self):
        process = self.start_holder()
        with guard_module.try_history_guard(self.history) as acquired:
            self.assertFalse(acquired)
        self.assertEqual(self.sidecar.stat().st_size, 0)
        output, error = process.communicate(timeout=15)
        self.assertEqual(process.returncode, 0, (output, error))
        with guard_module.try_history_guard(self.history) as acquired:
            self.assertTrue(acquired)

    def test_process_exit_releases_go_lock(self):
        process = self.start_holder()
        process.kill()
        process.communicate(timeout=15)
        with guard_module.try_history_guard(self.history) as acquired:
            self.assertTrue(acquired)

    def test_cleanup_and_exception_keep_lock_until_body_finishes(self):
        artifact = self.history.parent / "artifact"
        artifact.mkdir()
        (artifact / "data").write_text("temporary", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "body"):
            with guard_module.try_history_guard(self.history) as acquired:
                self.assertTrue(acquired)
                (artifact / "data").unlink()
                artifact.rmdir()
                self.assertEqual(self.probe(), "busy")
                raise RuntimeError("body")
        self.assertEqual(self.probe(), "acquired")

    def test_existing_asset_read_does_not_create_or_lock_files(self):
        asset = self.history.parent / "run-spec-fields/field.json"
        asset.parent.mkdir()
        asset.write_bytes(b'"frozen prompt"')
        self.assertEqual(guard_module.read_history_file(asset), b'"frozen prompt"')
        self.assertFalse(asset.with_name(".field.json.lock").exists())

    def test_new_directories_are_created_and_junctions_are_rejected(self):
        fresh = self.workspace / "fresh/.blade/history/session.jsonl"
        with guard_module.try_history_guard(fresh) as acquired:
            self.assertTrue(acquired)
        outside = self.workspace / "outside"
        outside.mkdir()
        link = self.workspace / "junction"
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
            check=True, capture_output=True, text=True, timeout=15,
        )
        try:
            with self.assertRaisesRegex(ValueError, "reparse"):
                with guard_module.try_history_guard(link / "session.jsonl"):
                    self.fail("junction accepted")
            self.assertFalse((outside / ".session.jsonl.lock").exists())
            with self.assertRaisesRegex(ValueError, "reparse"):
                guard_module.read_history_file(link / "asset.json")
        finally:
            link.rmdir()


if __name__ == "__main__":
    if os.name != "nt":
        raise SystemExit("This check requires native Windows; cross-compilation is not execution.")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", required=True, type=Path)
    arguments, remaining = parser.parse_known_args()
    PROBE = arguments.probe.resolve(strict=True)
    unittest.main(argv=[sys.argv[0], *remaining])
