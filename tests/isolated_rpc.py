"""RPC regressions for BTW commands that open a picker only in the TUI."""
import json
import os
from pathlib import Path
import select
import subprocess
import tempfile
import time

EXT = Path(__file__).resolve().parents[1] / 'extensions/btw.ts'


def main():
    with tempfile.TemporaryDirectory(prefix='btw-rpc-') as tmp:
        root = Path(tmp)
        agent = root / 'agent'
        work = root / 'work'
        agent.mkdir()
        work.mkdir()
        env = dict(os.environ, PI_CODING_AGENT_DIR=str(agent), PI_OFFLINE='1')
        cmd = ['pi', '-ne', '-e', str(EXT), '--no-session', '--mode', 'rpc', '--thinking', 'off']
        with subprocess.Popen(cmd, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            try:
                buffered = b''

                def query(index, command, expected=None):
                    nonlocal buffered
                    request_id = str(index)
                    proc.stdin.write((json.dumps({'type': 'prompt', 'id': request_id, 'message': command}) + '\n').encode())
                    proc.stdin.flush()
                    events = []
                    deadline = time.monotonic() + 8
                    while time.monotonic() < deadline:
                        if b'\n' not in buffered:
                            if select.select([proc.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                                chunk = os.read(proc.stdout.fileno(), 65536)
                                if not chunk:
                                    break
                                buffered += chunk
                            continue
                        line, buffered = buffered.split(b'\n', 1)
                        event = json.loads(line)
                        events.append(event)
                        assert event.get('method') not in {'select', 'input', 'custom'}, events
                        if event.get('type') == 'response' and event.get('id') == request_id:
                            assert event['success'], events
                            assert expected is None or any(e.get('method') == 'notify' and expected in e.get('message', '') for e in events), events
                            return
                    raise AssertionError((command, events, buffered))

                query(1, '/btw:thinking', 'BTW thinking: off (inherits main thread).')
                query(2, '/btw:width', 'BTW width: Medium · 70%.')
                query(3, '/btw:width wide')
                query(4, '/btw:width', 'BTW width: Wide · 90%.')
                query(5, '/btw:copy', 'No BTW answer to copy yet.')
                query(6, '/btw:copy --all', 'No BTW thread to copy.')
                query(7, '/btw:compact', 'No BTW thread to compact.')
                print('PASS RPC thinking query, width query, explicit width change, copy and compact empty-thread checks')
            finally:
                if proc.poll() is None:
                    proc.kill()


if __name__ == '__main__':
    main()
