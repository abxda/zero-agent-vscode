#!/usr/bin/env python3
"""Deterministic OpenAI-compatible mock: scripted tool calls for testing the Zero VS Code plugin."""
import json, time, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = open(sys.argv[2] if len(sys.argv) > 2 else '/tmp/mock_openai.log', 'a')
def log(*a):
    print(*a, file=LOG, flush=True)

def script_step(messages, tools):
    # count tool results so far in this conversation
    n_tool_msgs = sum(1 for m in messages if m.get('role') == 'tool')
    names = [t['function']['name'] for t in tools or []]
    log('step', n_tool_msgs, 'tools:', names[:20])
    done = [m for m in messages if m.get('role') == 'assistant' and m.get('tool_calls')]
    called = [tc['function']['name'] for m in done for tc in m['tool_calls']]
    if 'write_file' not in names and 'request_permissions' in names and 'request_permissions' not in called:
        return ('tool', 'request_permissions', {'reason': 'Need to create and edit files', 'permissions': {'file_system': {'write': ['.']}}})
    if 'write_file' in names and 'write_file' not in called:
        return ('tool', 'write_file', {'path': 'hola.txt', 'content': 'hola mundo\n'})
    if 'edit_file' in names and 'edit_file' not in called:
        return ('tool', 'edit_file', {'path': 'hi.py', 'old_string': 'print("hi")', 'new_string': '# saludo\nprint("hi")'})
    if 'exec_command' in names and 'exec_command' not in called:
        return ('tool', 'exec_command', {'command': 'cat hola.txt'})
    if 'update_plan' in names and 'update_plan' not in called:
        return ('tool', 'update_plan', {'plan': [{'content': 'Crear hola.txt', 'status': 'completed'}, {'content': 'Editar hi.py', 'status': 'completed'}, {'content': 'Verificar', 'status': 'in_progress'}]})
    return ('text', "Listo ✅ He creado `hola.txt` y añadido un comentario a `hi.py`.\n\n```python\n# saludo\nprint(\"hi\")\n```\n\n- write_file → hola.txt\n- edit_file → hi.py\n", None)

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        if self.path.startswith('/v1/models'):
            return self._json(200, {'object': 'list', 'data': [{'id': 'mock-agent', 'object': 'model', 'owned_by': 'mock'}]})
        self._json(404, {'error': 'nf'})
    def do_POST(self):
        n = int(self.headers.get('Content-Length', '0'))
        body = json.loads(self.rfile.read(n) or b'{}')
        log('REQ', self.path, json.dumps({k: v for k, v in body.items() if k != 'tools'})[:1500])
        if not self.path.endswith('/chat/completions'):
            return self._json(404, {'error': 'nf'})
        kind, a, b = script_step(body.get('messages', []), body.get('tools'))
        stream = body.get('stream', False)
        cid = 'chatcmpl-mock'
        if kind == 'tool':
            tc = {'id': 'call_%d' % int(time.time()*1000 % 1e9), 'type': 'function', 'function': {'name': a, 'arguments': json.dumps(b)}}
            if not stream:
                return self._json(200, {'id': cid, 'object': 'chat.completion', 'model': 'mock-agent', 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': None, 'tool_calls': [tc]}, 'finish_reason': 'tool_calls'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
            self.send_response(200); self.send_header('Content-Type', 'text/event-stream'); self.end_headers()
            def ev(d): self.wfile.write(('data: ' + json.dumps(d) + '\n\n').encode()); self.wfile.flush()
            ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'reasoning_content': 'Voy a usar ' + a + '… '}, 'finish_reason': None}]})
            ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'id': tc['id'], 'type': 'function', 'function': {'name': a, 'arguments': ''}}]}, 'finish_reason': None}]})
            args = json.dumps(b)
            for i in range(0, len(args), 12):
                ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'function': {'arguments': args[i:i+12]}}]}, 'finish_reason': None}]})
                time.sleep(0.01)
            ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
            return
        text = a
        if not stream:
            return self._json(200, {'id': cid, 'object': 'chat.completion', 'model': 'mock-agent', 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': text}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
        self.send_response(200); self.send_header('Content-Type', 'text/event-stream'); self.end_headers()
        def ev(d): self.wfile.write(('data: ' + json.dumps(d) + '\n\n').encode()); self.wfile.flush()
        ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'reasoning_content': 'Todo hecho, resumo.'}, 'finish_reason': None}]})
        for i in range(0, len(text), 8):
            ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {'content': text[i:i+8]}, 'finish_reason': None}]})
            time.sleep(0.02)
        ev({'id': cid, 'object': 'chat.completion.chunk', 'model': 'mock-agent', 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
        self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()

port = int(sys.argv[1]) if len(sys.argv) > 1 else 18999
ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
