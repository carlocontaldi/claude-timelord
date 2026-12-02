#!/usr/bin/env python3
"""Timelord for Claude Code sessions (Linux, Windows): a command line for people and the process helper of the mod."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from contextlib import contextmanager
from pathlib import Path

# An embedded Python, or PYTHONSAFEPATH, leaves the script's own folder off the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from timelord_procs import (  # noqa: E402
    IS_WINDOWS,
    children_by_parent,
    cmdline,
    descendants,
    is_same_process,
    is_suspended,
    lock_file,
    resume,
    run_detached,
    start_time,
    suspend,
    unlock_file,
)

FLAG_NAMES = {'play': '▶️ Play', 'hold': '⏳ Hold', 'pause': '⏸️ Pause', 'freeze': '❄️ Freeze', 'stop': '⏹️ Stop'}
# Each call of the Bash tool first sources a snapshot of the shell setup, kept in this folder of the config directory.
TOOL_SHELL_MARK = 'shell-snapshots/snapshot-'
# On Windows the PowerShell tool runs a script handed over in this variable, named on its command line.
POWERSHELL_TOOL_MARK = 'claude_code_shell_launcher_script'
FREEZE_POLL_S = 0.5
STOP_SETTLE_S = 2
SHARING_RETRIES = 5  # Windows refuses to move or delete a file another process has open for a moment


def timelord_dir() -> Path:
    return Path(os.environ.get('TIMELORD_DIR') or Path.home() / '.claude' / 'timelord')


def is_tool_shell_line(line: str) -> bool:
    line = line.replace('\\', '/').lower()
    return TOOL_SHELL_MARK in line or POWERSHELL_TOOL_MARK in line


def is_tool_shell(pid: int) -> bool:
    return is_tool_shell_line(cmdline(pid))


def act_on_each(members: list[list], action) -> int:
    """Suspend or resume each recorded process that is still the one recorded; return how many it reached."""
    return sum(1 for pid, start in members if is_same_process(pid, start) and action(pid))


def read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def with_retries(work):
    for attempt in range(SHARING_RETRIES):
        try:
            return work()
        except PermissionError:
            if attempt == SHARING_RETRIES - 1:
                raise
            time.sleep(0.05)


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value), encoding='utf-8')
    with_retries(lambda: temporary.replace(path))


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
    with path.open('a') as handle:
        lock_file(handle)
        try:
            yield
        finally:
            unlock_file(handle)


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
    act_on_each(new, suspend)
    write_json(record_path, {'members': record + new})
    return len(new)


def thaw_record(session_id: str, kind: str) -> int:
    with session_lock(session_id):
        record_path = frozen_path(session_id, kind)
        members = (read_json(record_path) or {}).get('members', [])
        with_retries(lambda: record_path.unlink(missing_ok=True))
        return act_on_each(list(reversed(members)), resume)


def freeze_session(session_id: str, until: float) -> None:
    """Start a detached worker that freezes the whole session tree, thaws it at `until` and leaves it in Hold."""
    session_state(session_id)  # a session that is gone fails here, where the mod reads the exit code
    run_detached([sys.executable, __file__, 'freeze-worker', '--session', session_id, '--until', str(until)])


def freeze_worker(session_id: str, until: float) -> None:
    state = session_state(session_id)
    claude = state['pid']
    control_path = timelord_dir() / 'control' / f'{session_id}.json'
    seq_before = (read_json(control_path) or {}).get('seq')
    try:
        tree = [pid for pid in [claude, *descendants(claude, children_by_parent())] if pid != os.getpid()]
        members = [[pid, start] for pid in tree if (start := start_time(pid))]
        with session_lock(session_id):  # a thaw arriving now must see the record and the stop together
            write_json(frozen_path(session_id, 'freeze'), {'members': members, 'until': until, 'daemon': os.getpid()})
            act_on_each(members, suspend)
        # SIGSTOP lands asynchronously on a multi-threaded process: wait for it before watching for a manual thaw.
        deadline = time.time() + STOP_SETTLE_S
        while is_suspended(claude) is False and time.time() < deadline:
            time.sleep(0.01)
        record = frozen_path(session_id, 'freeze')
        is_alive = lambda: is_same_process(claude, state['pidStart'])  # noqa: E731
        # Windows cannot see a manual resume; a claude that died must still release the rest of the tree.
        while time.time() < until and is_suspended(claude) is not False and record.exists() and is_alive():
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
    if is_watching and IS_WINDOWS:
        os.system('')  # turns on the console's escape codes, which the screen refresh uses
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


def ring(session_id: str) -> None:
    if frozen_path(session_id, 'freeze').exists():
        sys.exit(f'timelord: session {session_id} is frozen and cannot ring; run `timelordctl thaw {session_id[:8]}`')
    write_control(session_id, 'ring', 'cli')


def add_note(session_id: str, text: str) -> None:
    append_lines(timelord_dir() / 'notes' / f'{session_id}.txt', [text.rstrip('\n')])


def append_lines(path: Path, lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8', newline='\n') as file:
        file.writelines(f'{line}\n' for line in lines)


def remove(paths: list[str]) -> None:
    for path in paths:
        with_retries(lambda path=path: Path(path).unlink(missing_ok=True))


def move(source: str, target: str) -> None:
    if Path(source).exists():
        with_retries(lambda: os.replace(source, target))


def wait_while_exists(path: Path, seconds: float) -> None:
    """Return once `path` is gone or `seconds` have passed: the mod holds a step inside this wait."""
    deadline = time.time() + seconds
    while path.exists() and time.time() < deadline:
        time.sleep(1)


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
    commands.add_parser('ring').add_argument('session', help='session id or a unique prefix')
    commands.add_parser('register').add_argument('--pid', type=int, required=True)
    for name in ('pause-tools', 'resume-tools', 'freeze', 'freeze-worker'):
        sub = commands.add_parser(name)
        sub.add_argument('--session', required=True)
        if name.startswith('freeze'):
            sub.add_argument('--until', type=float, required=True, help='epoch seconds')
    # File work for the mod, which has no shell to count on.
    commands.add_parser('rm').add_argument('paths', nargs='+')
    sub = commands.add_parser('mv')
    sub.add_argument('source')
    sub.add_argument('target')
    sub = commands.add_parser('append')
    sub.add_argument('path')
    sub.add_argument('lines', nargs='*')
    sub = commands.add_parser('wait-held')
    sub.add_argument('--path', required=True)
    sub.add_argument('--seconds', type=float, required=True)
    sys.stdout.reconfigure(errors='replace')  # a Windows pipe may not take the state emoji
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
    elif args.command == 'freeze-worker':
        freeze_worker(args.session, args.until)
    elif args.command == 'rm':
        remove(args.paths)
    elif args.command == 'mv':
        move(args.source, args.target)
    elif args.command == 'append':
        append_lines(Path(args.path), args.lines)
    elif args.command == 'wait-held':
        wait_while_exists(Path(args.path), args.seconds)
    elif args.command == 'set':
        set_flag(resolve_session(args.session), args.flag)
    elif args.command == 'thaw':
        thaw(resolve_session(args.session), args.flag)
    elif args.command == 'ring':
        ring(resolve_session(args.session))
    else:
        add_note(resolve_session(args.session), args.text)


if __name__ == '__main__':
    main()
