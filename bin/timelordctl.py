#!/usr/bin/env python3
"""Timelord for Claude Code sessions (Linux): a command line for people and the process helper of the mod."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import sys
import time
from contextlib import contextmanager
from pathlib import Path

FLAG_NAMES = {'play': '▶️ Play', 'hold': '⏳ Hold', 'pause': '⏸️ Pause', 'freeze': '❄️ Freeze', 'stop': '⏹️ Stop'}
TOOL_SHELL_PREFIX = '/bin/bash -c source '
TOOL_SHELL_MARK = '/.claude/shell-snapshots/snapshot-bash-'
FREEZE_POLL_S = 0.5
STOP_SETTLE_S = 2
STARTTIME_FIELD = 19  # /proc/<pid>/stat field 22, counted after the command name


def timelord_dir() -> Path:
    return Path(os.environ.get('TIMELORD_DIR') or Path.home() / '.claude' / 'timelord')


def stat_fields(pid: int) -> list[str] | None:
    try:
        raw = Path(f'/proc/{pid}/stat').read_text()
    except OSError:
        return None
    return raw[raw.rindex(')') + 2 :].split()


def start_time(pid: int) -> str | None:
    fields = stat_fields(pid)
    return fields[STARTTIME_FIELD] if fields else None


def proc_state(pid: int) -> str | None:
    fields = stat_fields(pid)
    return fields[0] if fields else None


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
        if entry.name.isdigit() and (fields := stat_fields(int(entry.name))):
            table.setdefault(int(fields[1]), []).append(int(entry.name))
    return table


def descendants(pid: int, children: dict[int, list[int]]) -> list[int]:
    found, stack = [], list(children.get(pid, []))
    while stack:
        child = stack.pop()
        found.append(child)
        stack.extend(children.get(child, []))
    return found


def cmdline(pid: int) -> str:
    try:
        return Path(f'/proc/{pid}/cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace')
    except OSError:
        return ''


def is_tool_shell(pid: int) -> bool:
    line = cmdline(pid)
    return line.startswith(TOOL_SHELL_PREFIX) and TOOL_SHELL_MARK in line


def signal_each(members: list[list], sig: int) -> int:
    sent = 0
    for pid, start in members:
        if is_same_process(pid, start):
            try:
                os.kill(pid, sig)
                sent += 1
            except ProcessLookupError:
                pass
    return sent


def read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def session_state(session_id: str) -> dict:
    state = read_json(timelord_dir() / 'sessions' / f'{session_id}.json')
    if not state:
        sys.exit(f'timelord: no state for session {session_id}')
    if not is_same_process(state['pid'], state['pidStart']):
        sys.exit(f'timelord: session {session_id} has no live claude process (pid {state["pid"]})')
    return state


def resolve_session(prefix: str) -> str:
    # A frozen record outlives its session, so a dead session can still be thawed.
    live = {p.stem for p in (timelord_dir() / 'sessions').glob(f'{prefix}*.json')}
    frozen = {p.name.split('.')[0] for p in (timelord_dir() / 'frozen').glob(f'{prefix}*.json')}
    matches = sorted(live | frozen)
    if len(matches) != 1:
        sys.exit(f'timelord: {len(matches)} sessions match {prefix!r}; run `timelordctl status`')
    return matches[0]


@contextmanager
def session_lock(session_id: str):
    """Serialise freezes and thaws of one session's processes across processes."""
    path = timelord_dir() / 'frozen' / f'{session_id}.lock'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('w') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def frozen_path(session_id: str, kind: str) -> Path:
    return timelord_dir() / 'frozen' / f'{session_id}.{kind}.json'


def write_control(session_id: str, flag: str, by: str) -> None:
    write_json(timelord_dir() / 'control' / f'{session_id}.json', {'flag': flag, 'seq': str(time.time_ns()), 'by': by})


def pause_tools(session_id: str) -> int:
    state = session_state(session_id)
    with session_lock(session_id):
        return _pause_new_tool_shells(session_id, state['pid'])


def _pause_new_tool_shells(session_id: str, claude: int) -> int:
    children = children_by_parent()
    shells = [c for c in children.get(claude, []) if is_tool_shell(c)]
    record_path = frozen_path(session_id, 'tools')
    record = (read_json(record_path) or {}).get('members', [])
    known = {pid for pid, _ in record}
    new = [[pid, start] for shell in shells for pid in [shell, *descendants(shell, children)]
           if pid not in known and (start := start_time(pid))]  # fmt: skip
    signal_each(new, signal.SIGSTOP)
    write_json(record_path, {'members': record + new})
    return len(new)


def thaw_record(session_id: str, kind: str) -> int:
    with session_lock(session_id):
        record_path = frozen_path(session_id, kind)
        members = (read_json(record_path) or {}).get('members', [])
        record_path.unlink(missing_ok=True)
        return signal_each(list(reversed(members)), signal.SIGCONT)


def daemonize() -> None:
    if os.fork() > 0:
        os._exit(0)
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    devnull = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(devnull, fd)


def freeze_session(session_id: str, until: float) -> None:
    """Freeze the whole session tree, then thaw it at `until` and leave the session in Hold."""
    state = session_state(session_id)
    daemonize()
    claude = state['pid']
    control_path = timelord_dir() / 'control' / f'{session_id}.json'
    seq_before = (read_json(control_path) or {}).get('seq')
    try:
        tree = [pid for pid in [claude, *descendants(claude, children_by_parent())] if pid != os.getpid()]
        members = [[pid, start] for pid in tree if (start := start_time(pid))]
        with session_lock(session_id):  # a thaw arriving now must see the record and the stop together
            write_json(frozen_path(session_id, 'freeze'), {'members': members, 'until': until, 'daemon': os.getpid()})
            signal_each(members, signal.SIGSTOP)
        # SIGSTOP lands asynchronously on a multi-threaded process: wait for it before watching for a manual thaw.
        deadline = time.time() + STOP_SETTLE_S
        while proc_state(claude) != 'T' and time.time() < deadline:
            time.sleep(0.01)
        while time.time() < until and proc_state(claude) == 'T':
            time.sleep(FREEZE_POLL_S)
    finally:
        # Every exit thaws the rest of the tree, a manual `kill -CONT` of claude alone included.
        thaw_record(session_id, 'freeze')
        if (read_json(control_path) or {}).get('seq') == seq_before:
            write_control(session_id, 'hold', 'auto-thaw')


def describe(state: dict, now_ms: float) -> str:
    flag = state.get('flag', '?')
    ends = state.get('windowEndsAtMs')
    seconds = None if ends is None else max(0, int((ends - now_ms) / 1000))
    left = '' if seconds is None else f'{seconds // 60}:{seconds % 60:02d} left'
    frozen = ' FROZEN' if frozen_path(state['sessionId'], 'freeze').exists() else ''
    label = state.get('windowLabel', '')
    head = f'{state["sessionId"][:8]}  {FLAG_NAMES.get(flag, flag):12s}{frozen}  {left:>10s}  {label}'
    return f'{head}  notes {state.get("notes", 0)}  {state.get("costText", "")}  {state.get("cwd", "")}'


def status(is_watching: bool) -> None:
    while True:
        lines = []
        for path in sorted((timelord_dir() / 'sessions').glob('*.json')):
            state = read_json(path)
            if state and is_same_process(state['pid'], state['pidStart']):
                lines.append(describe(state, time.time() * 1000))
        output = '\n'.join(lines) or 'timelord: no live sessions'
        if not is_watching:
            print(output)
            return
        print('\033[H\033[J' + time.strftime('%H:%M:%S') + '  (Ctrl+C to quit)\n' + output, flush=True)
        time.sleep(1)


def thaw(session_id: str, flag: str) -> None:
    thawed = thaw_record(session_id, 'freeze') + thaw_record(session_id, 'tools')
    write_control(session_id, flag, 'cli')
    print(f'timelord: thawed {thawed} processes. The session is now on {FLAG_NAMES.get(flag, flag)}.')


def set_flag(session_id: str, flag: str) -> None:
    if flag != 'freeze' and frozen_path(session_id, 'freeze').exists():
        thaw_record(session_id, 'freeze')  # a frozen session cannot read its control file
    write_control(session_id, flag, 'cli')


def add_note(session_id: str, text: str) -> None:
    path = timelord_dir() / 'notes' / f'{session_id}.txt'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as notes:
        notes.write(text.rstrip('\n') + '\n')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('status').add_argument('--watch', action='store_true')
    for name in ('set', 'thaw', 'note'):
        sub = commands.add_parser(name)
        sub.add_argument('session', help='session id or a unique prefix')
        if name == 'set':
            sub.add_argument('flag', choices=FLAG_NAMES)
        elif name == 'thaw':
            sub.add_argument('--flag', choices=FLAG_NAMES, default='hold')
        else:
            sub.add_argument('text')
    commands.add_parser('register').add_argument('--pid', type=int, required=True)
    for name in ('pause-tools', 'resume-tools', 'freeze'):
        sub = commands.add_parser(name)
        sub.add_argument('--session', required=True)
        if name == 'freeze':
            sub.add_argument('--until', type=float, required=True, help='epoch seconds')
    args = parser.parse_args()
    if args.command == 'status':
        status(args.watch)
    elif args.command == 'register':
        print(start_time(args.pid) or '')
    elif args.command == 'pause-tools':
        print(pause_tools(args.session))
    elif args.command == 'resume-tools':
        print(thaw_record(args.session, 'tools'))
    elif args.command == 'freeze':
        freeze_session(args.session, args.until)
    elif args.command == 'set':
        set_flag(resolve_session(args.session), args.flag)
    elif args.command == 'thaw':
        thaw(resolve_session(args.session), args.flag)
    else:
        add_note(resolve_session(args.session), args.text)


if __name__ == '__main__':
    main()
