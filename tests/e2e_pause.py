"""End to end, with no tokens: `claude -p` runs this plugin against a fake API that asks for one long shell command.
Pause (through timelordctl) must stop the command's processes and Play must start them again.
Usage: python tests/e2e_pause.py [Bash|PowerShell]; `claude` and this Python on the PATH. It prints the session's
process tree with command lines while paused, so a run on a new system shows how its tool shells look."""

from __future__ import annotations

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN / 'bin'))
import timelordctl as ctl  # noqa: E402

COUNTER = """import sys, time
for count in range(1, 1200):
    with open(sys.argv[1], 'w') as tally:
        tally.write(str(count))
    time.sleep(0.05)
"""


def reply(body: dict, tool: str, command: str) -> dict:
    last = body['messages'][-1]['content']
    blocks = [{'type': 'text', 'text': last}] if isinstance(last, str) else last
    names = {each.get('name') for each in body.get('tools', [])}
    if any(block.get('type') == 'tool_result' for block in blocks) or tool not in names:
        return {'type': 'text', 'text': 'done.'}
    return {'type': 'tool_use', 'id': f'toolu_{uuid.uuid4().hex[:20]}', 'name': tool, 'input': {'command': command}}


def serve(tool: str, command: str, seen: list[str]) -> int:
    """A fake Messages API on a free port; `seen` collects the tool names each request offered."""

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.end_headers()

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
            seen.append(','.join(sorted(each.get('name', '') for each in body.get('tools', []))))
            block = reply(body, tool, command)
            start = {**block, 'input': {}} if block['type'] == 'tool_use' else {'type': 'text', 'text': ''}
            delta = (
                {'type': 'input_json_delta', 'partial_json': json.dumps(block['input'])}
                if block['type'] == 'tool_use'
                else {'type': 'text_delta', 'text': block['text']}
            )
            message = {'id': 'msg_1', 'type': 'message', 'role': 'assistant', 'model': body.get('model', 'fake'),
                       'content': [], 'stop_reason': None, 'stop_sequence': None,
                       'usage': {'input_tokens': 10, 'output_tokens': 1}}  # fmt: skip
            stop = 'tool_use' if block['type'] == 'tool_use' else 'end_turn'
            events = [
                {'type': 'message_start', 'message': message},
                {'type': 'content_block_start', 'index': 0, 'content_block': start},
                {'type': 'content_block_delta', 'index': 0, 'delta': delta},
                {'type': 'content_block_stop', 'index': 0},
                {'type': 'message_delta', 'delta': {'stop_reason': stop}, 'usage': {'output_tokens': 5}},
                {'type': 'message_stop'},
            ]
            payload = ''.join(f'event: {e["type"]}\ndata: {json.dumps(e)}\n\n' for e in events).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_address[1]


def count(path: Path) -> int:
    try:
        return int(path.read_text() or 0)
    except (OSError, ValueError):
        return 0


def is_counting(path: Path) -> bool:
    before = count(path)
    time.sleep(1)
    return count(path) > before


def wait_for(check, seconds: float) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if check():
            return True
        time.sleep(0.2)
    return False


def tree_lines(root: int) -> list[str]:
    children = ctl.children_by_parent()
    return [f'{pid} tool_shell={ctl.is_tool_shell(pid)} {ctl.cmdline(pid)}' for pid in ctl.descendants(root, children)]


def main() -> int:
    tool = sys.argv[1] if len(sys.argv) > 1 else 'Bash'
    work = Path(tempfile.mkdtemp())
    counter, tally = work / 'counter.py', work / 'tally.txt'
    counter.write_text(COUNTER)
    command = f'"{Path(sys.executable).as_posix()}" "{counter.as_posix()}" "{tally.as_posix()}"'
    if tool == 'PowerShell':
        command = '& ' + command
    seen: list[str] = []
    port = serve(tool, command, seen)
    env = {**os.environ, 'ANTHROPIC_BASE_URL': f'http://127.0.0.1:{port}', 'ANTHROPIC_AUTH_TOKEN': 'x',
           'CLAUDE_CONFIG_DIR': str(work / 'config'), 'TIMELORD_DIR': str(work / 'timelord')}  # fmt: skip
    if tool == 'PowerShell':
        env['CLAUDE_CODE_USE_POWERSHELL_TOOL'] = '1'
    os.environ['TIMELORD_DIR'] = env['TIMELORD_DIR']
    argv = [shutil.which('claude') or 'claude', '-p', 'RUN_TOOL', '--plugin-dir', str(PLUGIN), '--allowedTools', tool]
    claude = subprocess.Popen(
        argv,
        env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )  # fmt: skip
    failures, session = [], None
    try:
        if not wait_for(lambda: count(tally) > 0, 60):
            failures.append(f'the {tool} command never started; tools offered: {seen[-1:] or "no request"}')
            return report(failures, claude)
        sessions = list((work / 'timelord' / 'sessions').glob('*.json'))
        if not sessions:
            failures.append('Timelord wrote no session state: the mod did not load')
            return report(failures, claude)
        state = json.loads(sessions[0].read_text(encoding='utf-8'))
        session = state['sessionId']
        subprocess.run([sys.executable, ctl.__file__, 'set', session, 'pause'], check=True, env=env)
        wait_for(lambda: (work / 'timelord' / 'frozen' / f'{session}.tools.json').exists(), 5)
        time.sleep(1.5)
        print(f'process tree of claude ({state["pid"]}) while paused:', *tree_lines(state['pid']), sep='\n  ')
        if is_counting(tally):
            failures.append(f'Pause did not stop the {tool} command')
        subprocess.run([sys.executable, ctl.__file__, 'set', session, 'play'], check=True, env=env)
        if not wait_for(lambda: is_counting(tally), 10):
            failures.append(f'Play did not start the {tool} command again')
    finally:
        if session:
            ctl.thaw_record(session, 'tools')
    return report(failures, claude)


def end_tree(process: subprocess.Popen) -> None:
    # On Windows claude may run under a .cmd shim, and killing the shim would leave claude holding the output open.
    if os.name == 'nt':
        subprocess.run(['taskkill', '/T', '/F', '/PID', str(process.pid)], capture_output=True)
    process.kill()


def report(failures: list[str], claude: subprocess.Popen) -> int:
    end_tree(claude)
    try:
        output = claude.communicate(timeout=30)[0]
    except subprocess.TimeoutExpired:
        output = '(claude did not end within 30 s)'
    for line in failures:
        print('FAIL:', line)
    if failures:
        print('claude output:', output[-2000:], sep='\n')
        return 1
    print('OK: Pause stopped the command and Play started it again')
    return 0


if __name__ == '__main__':
    sys.exit(main())
