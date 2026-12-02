from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'bin'))
import timelordctl as ctl  # noqa: E402

SESSION = '11111111-test'
UNDER_WINE = bool(os.environ.get('UNDER_WINE'))
NO_COMMAND_LINES = 'Wine 6 does not report command lines (ProcessCommandLineInformation); Windows 8.1 and later do'
# One script plays every process of a fake session; each counts in a file of its own, so a frozen one stops counting.
TICKER = r"""
import os, subprocess, sys, time
role = sys.argv[1]
if role == 'claude':
    snapshot = '/x/.claude/shell-snapshots/snapshot-bash-t.sh'
    shell = subprocess.Popen([sys.executable, __file__, 'shell', 'source', snapshot])
    server = subprocess.Popen([sys.executable, __file__, 'server'])
    print(shell.pid, server.pid, flush=True)
if role == 'shell':
    subprocess.Popen([sys.executable, __file__, 'tool'])
count = 0
while True:
    count += 1
    with open(os.path.join(os.environ['TICK_DIR'], f'{os.getpid()}.count'), 'w') as tally:
        tally.write(str(count))
    time.sleep(0.05)
"""


class FakeSessionTest(unittest.TestCase):
    """A fake claude process with a tool shell (and the shell's own child) and a server child, registered as live."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()  # not enterContext: that needs Python 3.11
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.ticks = self.dir / 'ticks'
        self.ticks.mkdir()
        ticker = self.dir / 'ticker.py'
        ticker.write_text(TICKER)
        environment = mock.patch.dict(os.environ, {'TIMELORD_DIR': str(self.dir), 'TICK_DIR': str(self.ticks)})
        environment.start()
        self.addCleanup(environment.stop)
        fake = subprocess.Popen([sys.executable, str(ticker), 'claude'], stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.end_session, fake)
        self.shell, self.server = (int(pid) for pid in fake.stdout.readline().split())
        self.claude = fake.pid
        deadline = time.time() + 10
        while time.time() < deadline and not (self.tool() and self.is_counting(self.tool())):
            time.sleep(0.1)
        state = {'sessionId': SESSION, 'pid': fake.pid, 'pidStart': ctl.start_time(fake.pid), 'flag': 'play'}
        ctl.write_json(self.dir / 'sessions' / f'{SESSION}.json', state)

    def tool(self) -> int | None:
        return next(iter(ctl.descendants(self.shell, ctl.children_by_parent())), None)

    def count_of(self, pid: int) -> int:
        with contextlib.suppress(OSError, ValueError):
            return int((self.ticks / f'{pid}.count').read_text())
        return 0

    def is_counting(self, pid: int, within: float = 0.5) -> bool:
        """Whether the process counts up within `within` seconds; a slow runner may take a while to resume one."""
        before, deadline = self.count_of(pid), time.monotonic() + within
        while time.monotonic() < deadline:
            time.sleep(0.25)
            if self.count_of(pid) > before:
                return True
        return False

    def end_session(self, fake):
        ctl.thaw_record(SESSION, 'freeze')
        ctl.thaw_record(SESSION, 'tools')
        # The whole tree: a child left running keeps the test run's output open.
        for pid in [*ctl.descendants(fake.pid, ctl.children_by_parent()), fake.pid]:
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGTERM if ctl.IS_WINDOWS else signal.SIGKILL)
        fake.wait()
        fake.stdout.close()

    def run_helper(self, *args: str) -> None:
        subprocess.run([sys.executable, ctl.__file__, *args], env={**os.environ}, check=True, timeout=10)

    @unittest.skipIf(UNDER_WINE, NO_COMMAND_LINES)
    def test_pause_tools_suspends_tool_shells_only(self):
        tool = self.tool()
        ctl.pause_tools(SESSION)
        counting = [self.is_counting(pid) for pid in (self.shell, tool, self.server, self.claude)]
        self.assertEqual(counting, [False, False, True, True])
        ctl.thaw_record(SESSION, 'tools')
        self.assertTrue(self.is_counting(self.shell, within=5) and self.is_counting(tool, within=5))

    def test_freeze_suspends_the_tree_then_thaws_into_hold(self):
        tree = (self.claude, self.shell, self.server)
        self.run_helper('freeze', '--session', SESSION, '--until', str(time.time() + 3))
        time.sleep(0.7)
        self.assertFalse(any(self.is_counting(pid) for pid in tree))
        time.sleep(2.5)
        self.assertTrue(all(self.is_counting(pid, within=5) for pid in tree))
        control = json.loads((self.dir / 'control' / f'{SESSION}.json').read_text())
        self.assertEqual((control['flag'], control['by']), ('hold', 'auto-thaw'))

    def test_thaw_from_the_command_line_ends_a_freeze(self):
        self.run_helper('freeze', '--session', SESSION, '--until', str(time.time() + 30))
        time.sleep(0.7)
        self.assertFalse(self.is_counting(self.claude))
        self.run_helper('thaw', SESSION[:8])
        self.assertTrue(all(self.is_counting(pid, within=5) for pid in (self.claude, self.shell, self.server)))
        self.assertFalse(ctl.frozen_path(SESSION, 'freeze').exists())
        self.assertEqual(json.loads((self.dir / 'control' / f'{SESSION}.json').read_text())['flag'], 'hold')

    def test_set_flag_thaws_a_frozen_session_first(self):
        members = [[self.claude, ctl.start_time(self.claude)]]
        ctl.write_json(ctl.frozen_path(SESSION, 'freeze'), {'members': members})
        ctl.act_on_each(members, ctl.suspend)
        self.assertFalse(self.is_counting(self.claude))
        ctl.set_flag(SESSION, 'play')
        self.assertTrue(self.is_counting(self.claude, within=5))
        self.assertEqual(json.loads((self.dir / 'control' / f'{SESSION}.json').read_text())['flag'], 'play')

    def test_refuses_a_pid_whose_start_time_changed(self):
        state = {'sessionId': SESSION, 'pid': self.claude, 'pidStart': '1', 'flag': 'play'}
        ctl.write_json(self.dir / 'sessions' / f'{SESSION}.json', state)
        with self.assertRaises(SystemExit):
            ctl.pause_tools(SESSION)

    @unittest.skipIf(ctl.IS_WINDOWS, 'Windows has no SIGCONT: a frozen session is thawed with timelordctl thaw')
    def test_a_manual_continue_of_claude_thaws_the_rest(self):
        self.run_helper('freeze', '--session', SESSION, '--until', str(time.time() + 30))
        time.sleep(0.7)
        os.kill(self.claude, signal.SIGCONT)
        time.sleep(1.5)
        self.assertTrue(all(self.is_counting(pid, within=5) for pid in (self.claude, self.shell, self.server)))
        self.assertFalse(ctl.frozen_path(SESSION, 'freeze').exists())


class ToolShellTest(unittest.TestCase):
    @unittest.skipIf(UNDER_WINE, NO_COMMAND_LINES)
    def test_reads_another_process_command_line(self):
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)', 'shell-snapshots/snapshot-x'])
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        time.sleep(0.5)
        self.assertTrue(ctl.is_tool_shell(child.pid))

    def test_a_bash_tool_call_is_known_by_its_snapshot_on_either_system(self):
        linux = '/bin/bash -c source /home/c/.claude/shell-snapshots/snapshot-bash-1764-abc.sh 2>/dev/null || true'
        windows = r'"C:\Program Files\Git\bin\bash.exe" -c "source C:\Users\C\.claude\shell-snapshots\snapshot-1.sh'
        self.assertTrue(ctl.is_tool_shell_line(linux))
        self.assertTrue(ctl.is_tool_shell_line(windows))
        self.assertFalse(ctl.is_tool_shell_line('node /usr/lib/mcp-server.js --stdio'))

    def test_a_powershell_tool_call_is_known_by_its_launcher_on_windows(self):
        # As Claude Code 2.1.332 starts the PowerShell tool on windows-latest (seen in CI).
        launcher = (
            '-Command "$__claudeCodeScript = $env:CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT; '
            'Invoke-Expression -Command $__claudeCodeScript"'
        )
        pwsh = r'"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile'
        wrapper = rf'C:\Windows\System32\cmd.exe /d /s /c ""chcp.com" 65001 >nul & "pwsh.exe" {launcher}'
        self.assertTrue(ctl.is_tool_shell_line(f'{pwsh} {launcher}'))
        self.assertTrue(ctl.is_tool_shell_line(wrapper))
        self.assertFalse(ctl.is_tool_shell_line(f'{pwsh} -Command Get-Date'))


class FileWorkTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def test_append_keeps_each_line_and_its_accents(self):
        notes = self.dir / 'notes' / 'n.txt'
        ctl.append_lines(notes, ['usa lo staging', 'perché no'])
        ctl.append_lines(notes, ['ancora'])
        self.assertEqual(notes.read_bytes().decode('utf-8'), 'usa lo staging\nperché no\nancora\n')

    def test_a_line_that_starts_with_a_dash_is_appended_as_text(self):
        notes = self.dir / 'n.txt'
        subprocess.run([sys.executable, ctl.__file__, 'append', str(notes), '--', '-y', '--help'], check=True)
        self.assertEqual(notes.read_text(encoding='utf-8'), '-y\n--help\n')

    def test_move_and_remove_ignore_a_missing_file(self):
        source, target = self.dir / 'a', self.dir / 'b'
        source.write_text('x')
        ctl.move(str(source), str(target))
        ctl.move(str(source), str(target))
        self.assertEqual(target.read_text(), 'x')
        ctl.remove([str(target), str(source)])
        self.assertFalse(target.exists())

    def test_the_hold_wait_ends_when_the_file_goes(self):
        held = self.dir / 'held'
        held.write_text('1')
        waiter = subprocess.Popen([sys.executable, ctl.__file__, 'wait-held', '--path', str(held), '--seconds', '30'])
        time.sleep(0.5)
        held.unlink()
        self.assertEqual(waiter.wait(timeout=5), 0)


class RingTest(unittest.TestCase):
    def test_ring_writes_a_control_file_and_no_note(self):
        with tempfile.TemporaryDirectory() as folder:
            sessions = Path(folder) / 'sessions'
            sessions.mkdir()
            (sessions / f'{SESSION}.json').write_text('{}')
            env = {**os.environ, 'TIMELORD_DIR': folder}
            subprocess.run([sys.executable, ctl.__file__, 'ring', SESSION[:8]], env=env, check=True, timeout=10)
            control = json.loads((Path(folder) / 'control' / f'{SESSION}.json').read_text())
            self.assertEqual((control['flag'], control['by']), ('ring', 'cli'))
            self.assertFalse((Path(folder) / 'notes').exists())

    def test_a_frozen_session_cannot_ring_and_nothing_is_written(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {'TIMELORD_DIR': folder}):
            ctl.write_json(ctl.frozen_path(SESSION, 'freeze'), {'members': []})
            with self.assertRaises(SystemExit):
                ctl.ring(SESSION)
            self.assertFalse((Path(folder) / 'control' / f'{SESSION}.json').exists())


if __name__ == '__main__':
    unittest.main()
