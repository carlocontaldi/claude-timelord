"""The processes Timelord reads, suspends and resumes: /proc and signals on Linux, the Win32 and NT calls on Windows."""

from __future__ import annotations

import contextlib
import os
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from typing import IO

IS_WINDOWS = os.name == 'nt'

if IS_WINDOWS:
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    _advapi32 = ctypes.WinDLL('advapi32', use_last_error=True)
    _ntdll = ctypes.WinDLL('ntdll')
    _QUERY = 0x1000  # PROCESS_QUERY_LIMITED_INFORMATION
    _SUSPEND_RESUME = 0x0800
    _TOKEN_QUERY = 0x0008
    _TOKEN_USER = 1
    _SNAPSHOT_PROCESSES = 0x2
    _COMMAND_LINE = 60  # ProcessCommandLineInformation, Windows 8.1 and later
    _INVALID_HANDLE = wintypes.HANDLE(-1).value
    # msvcrt locks are mandatory: lock a byte past the content so that other processes can still read the file.
    _LOCK_OFFSET = 1 << 30
    _DETACHED = 0x00000008 | 0x00000200  # DETACHED_PROCESS, CREATE_NEW_PROCESS_GROUP
    _BREAKAWAY = 0x01000000  # CREATE_BREAKAWAY_FROM_JOB

    class _ProcessEntry(ctypes.Structure):
        _fields_ = [
            ('dwSize', wintypes.DWORD), ('cntUsage', wintypes.DWORD), ('th32ProcessID', wintypes.DWORD),
            ('th32DefaultHeapID', ctypes.c_size_t), ('th32ModuleID', wintypes.DWORD), ('cntThreads', wintypes.DWORD),
            ('th32ParentProcessID', wintypes.DWORD), ('pcPriClassBase', ctypes.c_long), ('dwFlags', wintypes.DWORD),
            ('szExeFile', ctypes.c_wchar * 260),
        ]  # fmt: skip

    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    _kernel32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    _kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    _kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry)]
    _kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry)]
    _kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    _ntdll.NtSuspendProcess.argtypes = [wintypes.HANDLE]
    _ntdll.NtSuspendProcess.restype = ctypes.c_long
    _ntdll.NtResumeProcess.argtypes = [wintypes.HANDLE]
    _ntdll.NtResumeProcess.restype = ctypes.c_long
    _ntdll.NtQueryInformationProcess.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG),
    ]  # fmt: skip
    _ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    _advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    _advapi32.GetTokenInformation.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
    ]  # fmt: skip
    _advapi32.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]

    @contextlib.contextmanager
    def _opened(pid: int, access: int) -> Iterator[int | None]:
        handle = _kernel32.OpenProcess(access, False, pid)
        try:
            yield handle or None
        finally:
            if handle:
                _kernel32.CloseHandle(handle)

    def _created(handle: int) -> str | None:
        times = [wintypes.FILETIME() for _ in range(4)]
        if not _kernel32.GetProcessTimes(handle, *(ctypes.byref(each) for each in times)):
            return None
        return str(times[0].dwHighDateTime << 32 | times[0].dwLowDateTime)

    def _user_sid(handle: int) -> str | None:
        token = wintypes.HANDLE()
        if not _advapi32.OpenProcessToken(handle, _TOKEN_QUERY, ctypes.byref(token)):
            return None
        try:
            size = wintypes.DWORD()
            _advapi32.GetTokenInformation(token, _TOKEN_USER, None, 0, ctypes.byref(size))
            buffer = ctypes.create_string_buffer(size.value)
            filled = size.value and _advapi32.GetTokenInformation(token, _TOKEN_USER, buffer, size, ctypes.byref(size))
            if not filled:
                return None
            sid = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0]  # TOKEN_USER opens with the SID's address
            text = ctypes.c_void_p()
            if not _advapi32.ConvertSidToStringSidW(sid, ctypes.byref(text)):
                return None
            try:
                return ctypes.wstring_at(text.value)
            finally:
                _kernel32.LocalFree(text)
        finally:
            _kernel32.CloseHandle(token)

    def start_time(pid: int) -> str | None:
        with _opened(pid, _QUERY) as handle:
            return _created(handle) if handle else None

    def is_same_process(pid: int, start: str) -> bool:
        """True only for a live process of this user that started when the record says (guards pid reuse)."""
        with _opened(pid, _QUERY) as handle:
            own = _user_sid(_kernel32.GetCurrentProcess())
            return bool(handle) and _created(handle) == start and own is not None and _user_sid(handle) == own

    def _process_entries() -> list[tuple[int, int]]:
        snapshot = _kernel32.CreateToolhelp32Snapshot(_SNAPSHOT_PROCESSES, 0)
        if snapshot == _INVALID_HANDLE:
            return []
        try:
            entry = _ProcessEntry()
            entry.dwSize = ctypes.sizeof(entry)
            found = []
            more = _kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
            while more:
                found.append((entry.th32ProcessID, entry.th32ParentProcessID))
                more = _kernel32.Process32NextW(snapshot, ctypes.byref(entry))
            return found
        finally:
            _kernel32.CloseHandle(snapshot)

    def children_by_parent() -> dict[int, list[int]]:
        entries = _process_entries()
        created = {pid: start_time(pid) for pid, _ in entries}
        table: dict[int, list[int]] = {}
        for pid, parent in entries:
            child_start, parent_start = created.get(pid), created.get(parent)
            # Windows hands a dead parent's pid to new processes: a child older than that pid's holder is not its child.
            if child_start and parent_start and int(child_start) < int(parent_start):
                continue
            table.setdefault(parent, []).append(pid)
        return table

    def cmdline(pid: int) -> str:
        with _opened(pid, _QUERY) as handle:
            if not handle:
                return ''
            size = wintypes.ULONG()
            _ntdll.NtQueryInformationProcess(handle, _COMMAND_LINE, None, 0, ctypes.byref(size))
            if not size.value:
                return ''
            buffer = ctypes.create_string_buffer(size.value)
            if _ntdll.NtQueryInformationProcess(handle, _COMMAND_LINE, buffer, size, ctypes.byref(size)) != 0:
                return ''
            # A UNICODE_STRING: its length in bytes, then the address of the text, at pointer alignment.
            length = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ushort))[0]
            address = ctypes.c_void_p.from_buffer(buffer, ctypes.sizeof(ctypes.c_void_p)).value
            return ctypes.wstring_at(address, length // 2) if address else ''

    def _suspend_or_resume(pid: int, call) -> bool:
        with _opened(pid, _SUSPEND_RESUME) as handle:
            return bool(handle) and call(handle) == 0

    def suspend(pid: int) -> bool:
        return _suspend_or_resume(pid, _ntdll.NtSuspendProcess)

    def resume(pid: int) -> bool:
        return _suspend_or_resume(pid, _ntdll.NtResumeProcess)

    def is_suspended(pid: int) -> bool | None:
        return None  # no cheap check: a thaw by hand goes through `timelordctl thaw`, which removes the record

    def lock_file(handle: IO) -> None:
        fd = handle.fileno()
        while True:
            os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                time.sleep(0.05)
            finally:
                os.lseek(fd, 0, os.SEEK_SET)

    def unlock_file(handle: IO) -> None:
        fd = handle.fileno()
        with contextlib.suppress(OSError):
            os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)

    def run_detached(argv: list[str]) -> None:
        """Start `argv` outside this process's console and job, so it outlives the claude tree it freezes."""
        quiet = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
        try:
            subprocess.Popen(argv, creationflags=_DETACHED | _BREAKAWAY, close_fds=True, **quiet)
        except OSError:  # a job that forbids breaking away: the helper then stays in it, which a freeze survives
            subprocess.Popen(argv, creationflags=_DETACHED, close_fds=True, **quiet)

else:
    import fcntl
    import signal

    STARTTIME_FIELD = 19  # /proc/<pid>/stat field 22, counted after the command name

    def _stat_fields(pid: int) -> list[str] | None:
        try:
            raw = Path(f'/proc/{pid}/stat').read_text()
        except OSError:
            return None
        return raw[raw.rindex(')') + 2 :].split()

    def start_time(pid: int) -> str | None:
        fields = _stat_fields(pid)
        return fields[STARTTIME_FIELD] if fields else None

    def is_same_process(pid: int, start: str) -> bool:
        """True only for a live process of this user that started when the record says (guards pid reuse)."""
        try:
            uid = Path(f'/proc/{pid}').stat().st_uid
        except OSError:
            return False
        return uid == os.getuid() and start_time(pid) == start

    def children_by_parent() -> dict[int, list[int]]:
        table: dict[int, list[int]] = {}
        for entry in Path('/proc').iterdir():
            if entry.name.isdigit() and (fields := _stat_fields(int(entry.name))):
                table.setdefault(int(fields[1]), []).append(int(entry.name))
        return table

    def cmdline(pid: int) -> str:
        try:
            return Path(f'/proc/{pid}/cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace')
        except OSError:
            return ''

    def _signal(pid: int, sig: int) -> bool:
        try:
            os.kill(pid, sig)
            return True
        except ProcessLookupError:
            return False

    def suspend(pid: int) -> bool:
        return _signal(pid, signal.SIGSTOP)

    def resume(pid: int) -> bool:
        return _signal(pid, signal.SIGCONT)

    def is_suspended(pid: int) -> bool | None:
        fields = _stat_fields(pid)
        return fields is not None and fields[0] == 'T'

    def lock_file(handle: IO) -> None:
        fcntl.flock(handle, fcntl.LOCK_EX)

    def unlock_file(handle: IO) -> None:
        with contextlib.suppress(OSError):
            fcntl.flock(handle, fcntl.LOCK_UN)

    def run_detached(argv: list[str]) -> None:
        """Start `argv` in a session of its own, so it outlives the claude tree it freezes."""
        quiet = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
        subprocess.Popen(argv, start_new_session=True, close_fds=True, **quiet)


def descendants(pid: int, children: dict[int, list[int]]) -> list[int]:
    found, stack = [], list(children.get(pid, []))
    while stack:
        child = stack.pop()
        found.append(child)
        stack.extend(children.get(child, []))
    return found
