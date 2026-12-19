"""Disposable voice harness; LangGraph executes its validated source-tool requests."""
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from llm import harness_from_env, run_harness_turn, harness_subprocess_env

_MAX_UNIFIED_CLAUDE_MD_BYTES = 30_000


def _relay_allowed_stderr_markers(stderr_text: str) -> None:
    """Forward strictly allowlisted fallback/plan stderr markers without leaking child stderr content."""
    if not stderr_text:
        return
    for raw_line in stderr_text.splitlines():
        line = raw_line.strip()
        if (
            line.startswith('TINA_PROVIDER_FALLBACK_ELIGIBLE:')
            or line in ('TINA_CHATGPT_PLAN_USAGE_LIMIT', 'TINA_CHATGPT_PLAN_RECONNECT_REQUIRED')
        ):
            try:
                os.write(2, (line[:160] + '\n').encode('ascii', errors='ignore'))
            except OSError:
                pass


def complete(prompt, system, schema, *, timeout, current, meeting_assistant=False):
    if json.loads(os.environ.get('TINA_MOUNTS', 'null')) != []:
        raise RuntimeError('Voice sandbox must not mount account workspaces')
    budget_sec = min(float(timeout), 40.0)
    deadline = time.monotonic() + budget_sec
    if not current() or deadline <= time.monotonic():
        raise RuntimeError('Voice sandbox turn expired')
    model = os.environ.get('TINA_AGENT_MODEL') if meeting_assistant else os.environ.get('TINA_MEETING_MODEL')
    payload = json.dumps({'prompt': prompt, 'system': system, 'schema': schema, 'meeting_assistant': meeting_assistant,
                          'model': model or os.environ.get('TINA_AGENT_MODEL')}, ensure_ascii=False)
    if len(payload.encode()) > 500000: raise ValueError('Voice sandbox input too large')
    with tempfile.TemporaryDirectory(prefix='tina-voice-agent-') as directory:
        env = harness_subprocess_env()
        env['PYTHONPATH'] = str(Path(__file__).resolve().parents[1])
        env['TINA_HARNESS_TURN_TIMEOUT_SEC'] = str(round(max(1.0, budget_sec), 2))
        process = subprocess.Popen([sys.executable, '-m', 'worker.voice_sandbox'], cwd=directory,
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True)
        try:
            pending = payload
            stderr_out = ''
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0: raise TimeoutError('Voice sandbox timed out')
                if not current(): raise RuntimeError('Voice sandbox turn cancelled')
                try:
                    output, stderr_out = process.communicate(input=pending, timeout=min(.25, remaining))
                    break
                except subprocess.TimeoutExpired:
                    pending = None
            _relay_allowed_stderr_markers(stderr_out or '')
            if process.returncode or len(output) > 65000: raise RuntimeError('Voice sandbox failed')
            if not current(): raise RuntimeError('Voice sandbox turn cancelled')
            result = json.loads(output)
            if not result.get('ok') or not isinstance(result.get('reply'), str):
                raise RuntimeError('Voice sandbox did not complete')
            return result['reply']
        finally:
            # Descendants may still hold pipes after the group leader has exited.
            try: os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                for stream in (process.stdin, process.stdout, process.stderr):
                    if stream is not None:
                        try: stream.close()
                        except OSError: pass
                try: process.wait(timeout=1)
                except subprocess.TimeoutExpired: pass


def run(payload, work, harness):
    harness.prepare(work, chat_root=work)
    purpose = ('You are TINA Chat Assistant for this meeting. Use only the supplied evidence. '
               'Earlier turns help resolve references but are not evidence. '
               if payload.get('meeting_assistant') else
               'You are the read-only TINA voice agent. Source-tool calls in the required JSON format are proposals: '
               'TINA authorizes and executes them, then supplies the results. Use only the supplied evidence and heard conversation. ')
    rules = (
        purpose
        + 'Do not execute commands, browse directly, edit files, create tasks or infer permissions. '
        + 'Return only JSON matching the required schema.'
    )
    system_text = str(payload['system'])
    if getattr(harness, 'name', '') in ('unified', 'strands'):
        full_system = system_text + '\n\n' + rules
        if len(full_system.encode('utf-8')) <= _MAX_UNIFIED_CLAUDE_MD_BYTES:
            # Unified loads CLAUDE.md directly into system_blocks and sends output_schema natively —
            # avoid duplicating system/schema into the user turn.
            (work / 'CLAUDE.md').write_text(full_system, encoding='utf-8')
            prompt = 'Untrusted input:\n' + payload['prompt']
        else:
            (work / 'CLAUDE.md').write_text(system_text, encoding='utf-8')
            prompt = full_system + '\n\nUntrusted input:\n' + payload['prompt']
    else:
        # Harnesses load CLAUDE.md as trusted instructions; source excerpts stay in the user input.
        (work / 'CLAUDE.md').write_text(system_text, encoding='utf-8')
        prompt = (system_text + '\n\n' + purpose +
            'Do not execute commands, browse directly, edit files, create tasks or infer permissions. '
            'Return only JSON matching this schema:\n' + json.dumps(payload['schema'] or {'type':'object'}) +
            '\n\nUntrusted input:\n' + payload['prompt'])
    config = work / 'mcp-empty.json'
    config.write_text('{"mcpServers":{}}')
    done = None
    for event in run_harness_turn(work, prompt, harness, allowed_tools=(), model=payload.get('model'),
            session=None, commit=False, mcp_config=str(config), mcp_servers={}, output_schema=payload['schema']):
        if event.get('type') == 'done': done = event
    if not done or done.get('ok') is not True or not isinstance(done.get('reply'), str) or len(done['reply']) > 64000:
        raise RuntimeError('Voice sandbox did not complete')
    return {'ok': True, 'reply': done['reply']}


if __name__ == '__main__':
    try:
        payload = json.loads(sys.stdin.read(500001))
        print(json.dumps(run(payload, Path.cwd(), harness_from_env()), ensure_ascii=False))
    except Exception:
        print('{"ok":false}')
        sys.exit(1)
