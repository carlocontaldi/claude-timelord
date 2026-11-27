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
FAKE_CLAUDE = """
import subprocess, sys, time
shell = subprocess.Popen(
    ["/bin/bash", "-c", "source /x/.claude/shell-snapshots/snapshot-bash-t.sh 2>/dev/null; sleep 60; true"]
)
server = subprocess.Popen(["sleep", "60"])
print(shell.pid, server.pid, flush=True)
time.sleep(60)
"""


def is_stopped(pid: int) -> bool:
    return ctl.proc_state(pid) == 'T'


class FakeSessionTest(unittest.TestCase):
    """A fake claude process with a tool shell and a server child, registered as a live session."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()  # not enterContext: that needs Python 3.11
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        environment = mock.patch.dict(os.environ, {'TIMELORD_DIR': str(self.dir)})
        environment.start()
        self.addCleanup(environment.stop)
        fake = subprocess.Popen([sys.executable, '-c', FAKE_CLAUDE], stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.end_session, fake)
        self.shell, self.server = (int(pid) for pid in fake.stdout.readline().split())
        self.claude = fake.pid
        time.sleep(0.3)
        state = {'sessionId': SESSION, 'pid': fake.pid, 'pidStart': ctl.start_time(fake.pid), 'flag': 'play'}
        ctl.write_json(self.dir / 'sessions' / f'{SESSION}.json', state)

    def end_session(self, fake):
        ctl.thaw_record(SESSION, 'freeze')
        ctl.thaw_record(SESSION, 'tools')
        # The whole tree: a tool shell's own child left running keeps the test run's output open for a minute.
        for pid in ctl.descendants(fake.pid, ctl.children_by_parent()):
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
        fake.kill()
        fake.wait()
        fake.stdout.close()

    def run_helper(self, *args: str) -> None:
        env = {'TIMELORD_DIR': str(self.dir), 'PATH': '/usr/bin:/bin'}
        subprocess.run([sys.executable, ctl.__file__, *args], env=env, check=True, timeout=10)

    def test_pause_tools_stops_tool_shells_only(self):
        ctl.pause_tools(SESSION)
        sleeper = ctl.descendants(self.shell, ctl.children_by_parent())[0]
        stopped = [is_stopped(self.shell), is_stopped(sleeper), is_stopped(self.server), is_stopped(self.claude)]
        self.assertEqual(stopped, [True, True, False, False])
        ctl.thaw_record(SESSION, 'tools')
        self.assertFalse(is_stopped(self.shell) or is_stopped(sleeper))

    def test_freeze_stops_the_tree_then_thaws_into_hold(self):
        tree = (self.claude, self.shell, self.server)
        self.run_helper('freeze', '--session', SESSION, '--until', str(time.time() + 2))
        time.sleep(0.5)
        self.assertTrue(all(is_stopped(pid) for pid in tree))
        time.sleep(2.5)
        self.assertFalse(any(is_stopped(pid) for pid in tree))
        control = json.loads((self.dir / 'control' / f'{SESSION}.json').read_text())
        self.assertEqual((control['flag'], control['by']), ('hold', 'auto-thaw'))

    def test_set_flag_thaws_a_frozen_session_first(self):
        members = [[self.claude, ctl.start_time(self.claude)]]
        ctl.write_json(ctl.frozen_path(SESSION, 'freeze'), {'members': members})
        ctl.signal_each(members, ctl.signal.SIGSTOP)
        ctl.set_flag(SESSION, 'play')
        self.assertFalse(is_stopped(self.claude))
        self.assertEqual(json.loads((self.dir / 'control' / f'{SESSION}.json').read_text())['flag'], 'play')

    def test_refuses_a_pid_whose_start_time_changed(self):
        state = {'sessionId': SESSION, 'pid': self.claude, 'pidStart': '1', 'flag': 'play'}
        ctl.write_json(self.dir / 'sessions' / f'{SESSION}.json', state)
        with self.assertRaises(SystemExit):
            ctl.pause_tools(SESSION)

    def test_a_manual_continue_of_claude_thaws_the_rest(self):
        self.run_helper('freeze', '--session', SESSION, '--until', str(time.time() + 30))
        time.sleep(0.5)
        os.kill(self.claude, ctl.signal.SIGCONT)
        time.sleep(1.5)
        self.assertFalse(any(is_stopped(pid) for pid in (self.claude, self.shell, self.server)))
        self.assertFalse(ctl.frozen_path(SESSION, 'freeze').exists())


if __name__ == '__main__':
    unittest.main()
