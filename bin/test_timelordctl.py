import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import timelordctl as ctl  # noqa: E402

SESSION = "11111111-test"
FAKE_CLAUDE = """
import subprocess, sys, time
shell = subprocess.Popen(["/bin/bash", "-c", "source /x/.claude/shell-snapshots/snapshot-bash-t.sh 2>/dev/null; sleep 60; true"])
server = subprocess.Popen(["sleep", "60"])
print(shell.pid, server.pid, flush=True)
time.sleep(60)
"""


@pytest.fixture
def fake_session(tmp_path, monkeypatch):
    monkeypatch.setenv("TIMELORD_DIR", str(tmp_path))
    claude = subprocess.Popen([sys.executable, "-c", FAKE_CLAUDE], stdout=subprocess.PIPE, text=True)
    shell, server = (int(pid) for pid in claude.stdout.readline().split())
    time.sleep(0.3)
    state = {"sessionId": SESSION, "pid": claude.pid, "pidStart": ctl.start_time(claude.pid), "flag": "play"}
    ctl.write_json(tmp_path / "sessions" / f"{SESSION}.json", state)
    yield claude.pid, shell, server
    ctl.thaw_record(SESSION, "freeze")
    ctl.thaw_record(SESSION, "tools")
    subprocess.run(["pkill", "-KILL", "-P", str(claude.pid)], check=False)
    claude.kill()


def is_stopped(pid: int) -> bool:
    return ctl.proc_state(pid) == "T"


def test_pause_tools_stops_tool_shells_only(fake_session):
    claude, shell, server = fake_session
    ctl.pause_tools(SESSION)
    sleeper = ctl.descendants(shell, ctl.children_by_parent())[0]
    assert [is_stopped(shell), is_stopped(sleeper), is_stopped(server), is_stopped(claude)] == [True, True, False, False]
    ctl.thaw_record(SESSION, "tools")
    assert not is_stopped(shell) and not is_stopped(sleeper)


def test_freeze_stops_the_tree_then_thaws_into_hold(fake_session, tmp_path):
    claude, shell, server = fake_session
    helper = Path(ctl.__file__)
    env = {"TIMELORD_DIR": str(tmp_path), "PATH": "/usr/bin:/bin"}
    subprocess.run([sys.executable, str(helper), "freeze", "--session", SESSION, "--until", str(time.time() + 2)], env=env, check=True, timeout=10)
    time.sleep(0.5)
    assert all(is_stopped(pid) for pid in (claude, shell, server))
    time.sleep(2.5)
    assert not any(is_stopped(pid) for pid in (claude, shell, server))
    control = json.loads((tmp_path / "control" / f"{SESSION}.json").read_text())
    assert (control["flag"], control["by"]) == ("hold", "auto-thaw")


def test_set_flag_thaws_a_frozen_session_first(fake_session, tmp_path):
    claude, _, _ = fake_session
    members = [[claude, ctl.start_time(claude)]]
    ctl.write_json(ctl.frozen_path(SESSION, "freeze"), {"members": members})
    ctl.signal_each(members, ctl.signal.SIGSTOP)
    ctl.set_flag(SESSION, "play")
    assert not is_stopped(claude)
    assert json.loads((tmp_path / "control" / f"{SESSION}.json").read_text())["flag"] == "play"


def test_refuses_a_pid_whose_start_time_changed(fake_session, tmp_path):
    claude, _, _ = fake_session
    state = {"sessionId": SESSION, "pid": claude, "pidStart": "1", "flag": "play"}
    ctl.write_json(tmp_path / "sessions" / f"{SESSION}.json", state)
    with pytest.raises(SystemExit):
        ctl.pause_tools(SESSION)


def test_a_manual_continue_of_claude_thaws_the_rest(fake_session, tmp_path):
    claude, shell, server = fake_session
    helper = Path(ctl.__file__)
    env = {"TIMELORD_DIR": str(tmp_path), "PATH": "/usr/bin:/bin"}
    subprocess.run([sys.executable, str(helper), "freeze", "--session", SESSION, "--until", str(time.time() + 30)], env=env, check=True, timeout=10)
    time.sleep(0.5)
    ctl.os.kill(claude, ctl.signal.SIGCONT)
    time.sleep(1.5)
    assert not any(is_stopped(pid) for pid in (claude, shell, server))
    assert not ctl.frozen_path(SESSION, "freeze").exists()
