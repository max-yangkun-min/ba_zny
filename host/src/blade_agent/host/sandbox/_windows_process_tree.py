"""Windows Job Object helpers for local sandbox processes."""

from __future__ import annotations

import contextlib
from typing import Any


def create_windows_job(process_id: int) -> Any | None:
    """Assign a process to a retained Job Object while its leader is alive."""
    try:
        import win32api
        import win32con
        import win32job

        job = win32job.CreateJobObject(None, None)
        process_handle = win32api.OpenProcess(
            win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE,
            False,
            process_id,
        )
        try:
            win32job.AssignProcessToJobObject(job, process_handle)
        finally:
            win32api.CloseHandle(process_handle)
        return job
    except Exception:
        job = locals().get("job")
        if job is not None:
            with contextlib.suppress(Exception):
                win32api.CloseHandle(job)
        return None


def terminate_windows_job(job: Any) -> bool:
    if job is None:
        return False
    try:
        import win32job

        win32job.TerminateJobObject(job, 1)
        return True
    except Exception:
        return False


def close_windows_job(job: Any) -> None:
    if job is None:
        return
    with contextlib.suppress(Exception):
        import win32api

        win32api.CloseHandle(job)


def resume_windows_process(process_id: int) -> None:
    """Resume a CREATE_SUSPENDED process after it has joined its Job Object."""
    import ctypes
    from ctypes import wintypes

    process_suspend_resume = 0x0800
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll = ctypes.WinDLL("ntdll")
    open_process = kernel32.OpenProcess
    open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    open_process.restype = wintypes.HANDLE
    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [wintypes.HANDLE]
    close_handle.restype = wintypes.BOOL
    nt_resume_process = ntdll.NtResumeProcess
    nt_resume_process.argtypes = [wintypes.HANDLE]
    nt_resume_process.restype = wintypes.LONG

    process_handle = open_process(process_suspend_resume, False, process_id)
    if not process_handle:
        raise OSError(ctypes.get_last_error(), "OpenProcess(PROCESS_SUSPEND_RESUME)")
    try:
        status = int(nt_resume_process(process_handle))
        if status != 0:
            raise OSError(f"NtResumeProcess failed with NTSTATUS 0x{status & 0xFFFFFFFF:08x}")
    finally:
        close_handle(process_handle)
