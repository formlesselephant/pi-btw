"""Isolated Pi transport + PTY smoke test. No real credentials or copied settings."""
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time

EXT = Path(__file__).resolve().parents[1] / 'extensions/btw.ts'
THEME = Path.home() / '.pi/agent/themes/quiet-dark.json'


def acceptance(root, padding, padding_only=False):
    requests = []
    traffic = []
    answer_gate = threading.Event()
    work = root / 'work'
    work.mkdir()
    agent = root / 'agent'
    agent.mkdir()
    (agent / 'settings.json').write_text(json.dumps({'editorPaddingX': padding}))

    class Endpoint(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            messages = data['messages']
            users = [str(m['content']) for m in messages if m['role'] == 'user']
            schema = {t['function']['name'] for t in data.get('tools', [])}
            requests.append((users, schema))
            recent = next((m['content'] for m in reversed(messages) if m['role'] == 'user'), '')
            if isinstance(recent, list):
                recent = ''.join(p.get('text', '') for p in recent if p.get('type') == 'text')
            last = max((i for i, m in enumerate(messages) if m['role'] == 'user'), default=-1)
            traffic.append((recent, data["model"], schema, data.get("reasoning_effort")))
            count = sum(m['role'] == 'tool' for m in messages[last+1:])
            call = None
            if recent == 'ASK_CHECK':
                if not count:
                    call = ('ls', {'path': '.'})
                reply = 'ASK_DONE'
            elif recent.startswith('MODEL_PROBE_'):
                reply = recent + '_DONE'
            elif recent == 'NORMAL_CHECK':
                if count == 0:
                    call = ('bash', {'command': 'printf BASH_%s OUTPUT'})
                elif count == 1:
                    call = ('write', {'path': str(work / 'out.txt'), 'content': 'write-proof'})
                reply = 'NORMAL_DONE'
            elif recent == 'BTW_DRAFT!\n中文草稿':
                assert any('NORMAL_CHECK' in u for u in users), users
                reply = 'FOLLOW_DONE'
            elif recent == 'MAIN_DRAFT':
                reply = 'FOCUS_MAIN_DONE'
            elif recent == 'CANCEL_CHECK':
                time.sleep(8)
                reply = 'TOO_LATE'
            else:
                reply = 'INJECT_REPLY' if 'Here is a side conversation' in recent else 'MAIN_DONE'
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            def send(delta, finish=None):
                data = {'id':'test', 'object':'chat.completion.chunk', 'created':1, 'model':'fixture',
                        'choices':[{'index':0, 'delta':delta, 'finish_reason':finish}]}
                self.wfile.write(('data: ' + json.dumps(data) + '\n\n').encode())
            try:
                send({'role':'assistant'})
                if call:
                    name, args = call
                    send({'tool_calls':[{'index':0, 'id':f'call_{len(requests)}', 'type':'function',
                                         'function':{'name':name, 'arguments':json.dumps(args)}}]})
                    send({}, 'tool_calls')
                else:
                    if reply == 'NORMAL_DONE':
                        send({'content': 'FIRST_ANSWER_FRAME '})
                        self.wfile.flush()
                        answer_gate.wait(8)
                    send({'content':reply})
                    send({}, 'stop')
                self.wfile.write(b'data: [DONE]\n\n')
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Endpoint)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    (agent / 'models.json').write_text(json.dumps({'providers': {'fixture': {
        'baseUrl': f'http://127.0.0.1:{server.server_port}/v1', 'api':'openai-completions',
        'apiKey':'local-fixture', 'models':[{'id': ident, 'name': ident, 'contextWindow': 32768,
                                          'maxTokens': 4096, 'reasoning': ident == 'fixture-a', 'input':['text'],
                                          'compat': {'supportsReasoningEffort': True}}
                                         for ident in ('fixture-a', 'fixture-b')]}, 'fixture-unavailable': {
        'baseUrl': f'http://127.0.0.1:{server.server_port}/v1', 'api':'openai-completions',
        'apiKey':'$BTW_TEST_MISSING_API_KEY', 'models':[{'id':'missing-key-model','name':'Missing key model',
            'contextWindow':32768,'maxTokens':4096,'reasoning':False,'input':['text']}]}}}))
    fd, tty = pty.openpty()
    def size(cols, rows=40):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    size(150)
    env = dict(os.environ, PI_CODING_AGENT_DIR=str(agent), TERM='xterm-256color', COLORTERM='truecolor',
               PI_BTW_FOCUS_KEYS='ctrl+alt+b', PI_OFFLINE='1')
    if padding_only:
        env.pop('PI_BTW_FOCUS_KEYS', None)
    focus_key = '\x1b[98;7u'
    for name in ('PI_CODING_AGENT_SESSION_DIR', 'PI_BTW_WORKSPACE', 'BTW_TEST_MISSING_API_KEY'):
        env.pop(name, None)
    cmd = ['pi', '-ne', '-e', str(EXT), '--provider', 'fixture', '--model', 'fixture-a', '--thinking', 'low', '--tui-mode', 'fullscreen']
    if THEME.is_file():
        cmd += ['--theme', str(THEME), '--use-theme', 'quiet-dark']
    proc = subprocess.Popen(cmd, cwd=work, env=env, stdin=tty, stdout=tty, stderr=tty, start_new_session=True)
    os.close(tty)
    os.set_blocking(fd, False)
    buf = b''

    def pump(timeout):
        nonlocal buf
        if select.select([fd], [], [], timeout)[0]:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                return False
            buf += data
            return bool(data)
        return False

    def wait(token, seconds=12):
        deadline = time.monotonic() + seconds
        while token.encode() not in buf and time.monotonic() < deadline:
            if proc.poll() is not None:
                break
            pump(.1)
        assert token.encode() in buf, (token, re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', buf)[-1100:].decode(errors='replace'), requests)

    def send(value):
        nonlocal buf
        for _ in range(32):
            if not pump(0):
                break
        buf = b''
        os.write(fd, value.encode())

    def screen_row(token):
        wait(token)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            rows = re.split(rb'\x1b\[(\d+);1H\x1b\[2K', buf)
            row = next((int(rows[i]) for i in range(len(rows) - 2, 0, -2) if token.encode() in rows[i+1]), None)
            if row is not None:
                return row
            pump(.08)
        raise AssertionError(('no positioned row', token, buf[-800:]))

    def click(row, x=26):
        send(f'\x1b[<0;{x};{row}M\x1b[<0;{x};{row}m')

    def expect_cursor(row, column=None):
        pattern = rb'\x1b\[' + str(row).encode() + rb';(\d+)H\x1b\[\?25[hl]'
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            matches = [int(col) for col in re.findall(pattern, buf)]
            if matches and (column is None or matches[-1] == column):
                return matches[-1]
            pump(.08)
        raise AssertionError(('missing native cursor position', row, column))

    try:
        wait('  btw.ts')
        send('/btw:width\r')
        wait('Medium · 70% (current)')
        send('\x1b')
        time.sleep(.15)
        send('/btw:ask ASK_CHECK\r')
        wait('ASK_DONE')
        if sys.platform == 'darwin':
            wait('⌘/ Focus' if padding_only else '⌃⌥B Focus')
            wait('⌃L Model')
        if padding == 2:
            assert ('╭' + '─' * 103 + '╮').encode() in buf
        assert '● BTW'.encode() in buf and b'streaming...' not in buf
        ask = [(u, t) for u, t in requests if any('ASK_CHECK' in line for line in u)]
        assert len(ask) == 2 and all(t == {'read', 'grep', 'find', 'ls'} for _, t in ask), ask
        assert not (work / 'out.txt').exists()
        print('PASS /btw:ask actual provider schemas: find grep ls read; ls round trip', flush=True)
        send('PAD_PROBE')
        row = screen_row('PAD_PROBE')
        painted = re.split(rb'\x1b\[(\d+);1H\x1b\[2K', buf)
        line = next(painted[i+1] for i in range(len(painted) - 2, 0, -2)
                    if int(painted[i]) == row and b'PAD_PROBE' in painted[i+1])
        plain = re.sub(rb'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)', b'', line).decode()
        at = plain.index('PAD_PROBE')
        assert plain[plain.rindex('│', 0, at)+1:at] == ' ' * padding, plain
        cursor = expect_cursor(row, at + len('PAD_PROBE') + 1)
        send('\x03')
        expect_cursor(row, cursor - len('PAD_PROBE'))
        print(f'PASS effective editorPaddingX={padding}: text and cursor columns; nonempty app.clear', flush=True)
        if padding_only:
            return
        send('\x0f')
        wait('Collapse · Run 1')
        click(screen_row('Collapse · Run 1'))
        wait('Run 1 · Completed')
        assert '▸'.encode() in buf
        print('PASS fullscreen overlay Ctrl+O and run click with only local BTW loaded', flush=True)
        send('/btw:width\r')
        wait('Medium · 70% (current)')
        send('\r')  # first option: Narrow
        wait('╭' + '─' * 73 + '╮')
        send('/btw:width wide\r')
        wait('╭' + '─' * 133 + '╮')
        send('/btw:width full\r')
        wait('─' * 150)
        send('/btw:width medium\r')
        wait('╭' + '─' * 103 + '╮')
        send('∑')
        wait('∑')
        send('\x03')  # clear symbol
        time.sleep(.1)
        send('\x03')  # empty + idle closes the overlay; the next command goes to Main
        time.sleep(.4)
        send('/btw --save NORMAL_CHECK\r')
        wait('FIRST_ANSWER_FRAME')
        text_frames = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', buf).decode(errors='replace')
        assert '▸ ● Run 1 · Working' in text_frames
        assert re.search(r'[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working', text_frames)
        send('/btw:width wide\r')
        wait('╭' + '─' * 133 + '╮')
        wait('FIRST_ANSWER_FRAME')
        send('/btw:width medium\r')
        wait('╭' + '─' * 103 + '╮')
        answer_gate.set()
        wait('NORMAL_DONE')
        assert (work / 'out.txt').read_text() == 'write-proof'
        normal = [(u, t) for u, t in requests if u and 'NORMAL_CHECK' in u[-1]]
        assert len(normal) == 3 and all({'bash','write'} <= t for _, t in normal), normal
        wait('2 tools')
        send('\x0f')
        wait('BASH_OUTPUT')
        print('PASS normal Bash → Write in temp cwd, two-tool summary, expanded result', flush=True)
        buf = b''
        size(74, 26)
        os.kill(proc.pid, signal.SIGWINCH)
        wait('fixture-a • low')
        wait('╭' + '─' * 49 + '╮')
        send('BTW_DRAFT')
        btw_row = screen_row('BTW_DRAFT')
        expect_cursor(btw_row)
        send(focus_key)
        wait('● Main')
        send('MAIN_DRAFT')
        main_row = screen_row('MAIN_DRAFT')
        expect_cursor(main_row)
        send(focus_key)
        wait('● BTW')
        send('!')
        wait('BTW_DRAFT!')
        send(focus_key)
        wait('● Main')
        send('\r')
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if any('FOCUS_MAIN_DONE' in p.read_text() for p in agent.rglob('*.jsonl')):
                break
            pump(.1)
        else:
            raise AssertionError(('main editor did not receive the focus probe', requests, buf[-1800:]))
        assert any(len(u) == 1 and 'MAIN_DRAFT' in u[-1] for u, _ in requests)
        send(focus_key)
        wait('● BTW')
        send('\x0a中文草稿')
        wait('中文草稿')
        send(focus_key)
        wait('● Main')
        send('/btw:width full\r')
        wait('中文草稿')
        wait('─' * 74)
        wait('● Main')
        send('/btw:width medium\r')
        wait('中文草稿')
        wait('● Main')
        send(focus_key)
        wait('● BTW')
        send('\r')
        wait('FOLLOW_DONE')
        send('CANCEL_CHECK\r')
        deadline = time.monotonic() + 4
        while not any(u and 'CANCEL_CHECK' in u[-1] for u, _ in requests) and time.monotonic() < deadline:
            pump(.1)
        assert any(u and 'CANCEL_CHECK' in u[-1] for u, _ in requests)
        send(focus_key)
        wait('● Main')
        wait(' Working')
        send(focus_key)
        wait('● BTW')
        send('/btw:thinking high\r')
        wait('Wait for BTW to finish before changing its thinking level')
        send('/btw:width wide\r')
        wait(' Working')
        send('/btw:width medium\r')
        wait(' Working')
        assert sum(p[0] == 'CANCEL_CHECK' for p in traffic) == 1
        send('\x0c')
        wait('Wait for BTW to finish')
        assert b'Inherit main' not in buf
        send('CLEAR_DURING_REQUEST')
        draft_row = screen_row('CLEAR_DURING_REQUEST')
        draft_cursor = expect_cursor(draft_row)
        send('\x03')
        expect_cursor(draft_row, draft_cursor - len('CLEAR_DURING_REQUEST'))
        wait(' Working')
        assert b'Cancelled' not in buf
        send('\x03')  # empty + running cancels without closing
        wait('Cancelled')
        send('AFTER_CANCEL_DRAFT')
        expect_cursor(screen_row('AFTER_CANCEL_DRAFT'))
        send('\x03')  # clear the probe without closing
        expect_cursor(draft_row)
        send('\x03')  # empty again closes
        time.sleep(.4)
        send('/btw:inject\r')
        wait('INJECT_REPLY')
        assert any(u and 'FOLLOW_DONE' in u[-1] for u, _ in requests), requests
        # Verify visible note and injected context in the isolated on-disk session.
        payload = '\n'.join(p.read_text() for p in agent.rglob('*.jsonl'))
        assert '"customType":"btw-note"' in payload and 'NORMAL_DONE' in payload, payload[-1200:]
        assert 'FOLLOW_DONE' in payload
        print('PASS keyboard focus, cursor positions, independent multiline drafts, active focus, cancel and isolated injection', flush=True)
        def probe(name, model, readonly=True, effort=None):
            send(name + '\r')
            wait(name + '_DONE')
            hit = next((entry for entry in traffic if entry[0] == name), None)
            assert hit and hit[1] == model, traffic
            if readonly:
                assert hit[2] == {'read', 'grep', 'find', 'ls'}, hit
            assert hit[3] == effort, hit
            print('PASS actual request', name, '→', model, 'reasoning_effort=', hit[3], flush=True)
        send('/btw:ask\r')
        wait('Ask a side question.')
        send('/btw:thinking\r')
        wait('BTW thinking')
        wait('Inherit main')
        send('\x1b[B' * 5 + '\r')
        wait('fixture-a • high')
        probe('MODEL_PROBE_THINKING_SELECTED', 'fixture-a', effort='high')
        send('/btw:width wide\r')
        footer = screen_row('fixture-a • high')
        click(footer, x=67)
        wait('BTW thinking')
        wait('Inherit main')
        send('\r')
        wait('fixture-a • low')
        probe('MODEL_PROBE_THINKING_INHERITED', 'fixture-a', effort='low')
        send('/btw:thinking high\r')
        wait('fixture-a • high')
        send('/btw:width medium\r')
        footer = screen_row('fixture-a • high')
        click(footer, x=56)
        wait('Inherit main')
        send('\x1b')
        wait('● BTW')
        send('SELECTOR_DRAFT')
        composer = screen_row('SELECTOR_DRAFT')
        send(focus_key)
        wait('● Main')
        click(composer, x=32)
        wait('● BTW')
        send('\x0c')
        wait('Inherit main')
        assert b'missing-key-model' not in buf
        send('fixture-b\r')
        wait('fixture-b • off')
        send('_KEPT')
        wait('SELECTOR_DRAFT_KEPT')
        send('\x03')
        send('/btw:thinking high\r')
        wait('Thinking level high is not supported')
        probe('MODEL_PROBE_OVERRIDE', 'fixture-b')
        send(focus_key)
        wait('● Main')
        probe('MODEL_PROBE_MAIN_UNCHANGED', 'fixture-a', readonly=False, effort='low')
        send(focus_key)
        wait('● BTW')
        send('\x0c')
        wait('Inherit main')
        send('\r')
        wait('fixture-a • high')
        probe('MODEL_PROBE_INHERITED', 'fixture-a', effort='high')
        send(focus_key)
        wait('● Main')
        send('\x0c')
        wait('Enter to select')
        assert b'Inherit main' not in buf
        send('fixture-b\r')
        wait('fixture-b • off')
        send(focus_key)
        wait('● BTW')
        probe('MODEL_PROBE_INHERITED_CHANGED', 'fixture-b')
        send('/btw:model fixture-unavailable missing-key-model openai-completions\r')
        wait('fixture-b • off')
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            entries = [json.loads(line) for p in agent.rglob('*.jsonl') for line in p.read_text().splitlines()]
            if any((e.get('data') or {}).get('provider') == 'fixture-unavailable' for e in entries if isinstance(e.get('data'), dict)):
                break
            pump(.05)
        else:
            raise AssertionError('Unavailable BTW model override was not recorded')
        probe('MODEL_PROBE_MISSING_KEY_FALLBACK', 'fixture-b')
        assert not any('/btw:width' in recent or '/btw:thinking' in recent for recent, *_ in traffic)
    finally:
        answer_gate.set()
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
        os.close(fd)
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=3)
        server.shutdown()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='btw-review-') as tmp:
        acceptance(Path(tmp), padding=2)
    with tempfile.TemporaryDirectory(prefix='btw-padding-') as tmp:
        acceptance(Path(tmp), padding=0, padding_only=True)
