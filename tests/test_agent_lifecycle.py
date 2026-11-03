import os
import pathlib
import sys
import tempfile

_test_data = tempfile.TemporaryDirectory(prefix="bc-agent-test-")
os.environ["CONSOLE_AGENT_DATA_DIR"] = _test_data.name
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "agent"))
import asyncio
import json
import subprocess
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import websockets
import agent

RUNNING = {"status": "running", "pid": 100, "external": False, "message": None}
STOPPED = {"status": "stopped", "pid": None, "external": False, "message": None}

class WS:
    def __init__(self): self.events = []
    async def send(self, raw): self.events.append(json.loads(raw))

class AgentTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.s = agent.AgentSession(SimpleNamespace())
        self.s.loop = asyncio.get_running_loop()
        self.s._send_lock = asyncio.Lock()
        self.p = SimpleNamespace(id='p', host='ailab', cwd='.', start='x', autostart=True,
                                 manage='own', restart='on-failure', restart_backoff=[0.03],
                                 restart_max=5, restart_window=600, health={}, depends_on=[])
        self.s.projects = {'p': self.p}
        self.status = STOPPED.copy()
        self.starts = []
        def check(project): return self.status.copy()
        def start(project, on_log, on_exit):
            self.starts.append((on_log, on_exit))
            self.status = RUNNING.copy()
            return self.status.copy()
        def stop(project):
            self.status = STOPPED.copy()
            return self.status.copy()
        self.patches = [patch.object(agent.procman, 'check_status', check),
                        patch.object(agent.procman, 'start', start),
                        patch.object(agent.procman, 'stop', stop)]
        for p in self.patches: p.start()

    async def wait_until(self, predicate):
        async def wait():
            while not predicate(): await asyncio.sleep(.01)
        await asyncio.wait_for(wait(), timeout=3)

    async def asyncTearDown(self):
        for p in self.patches: p.stop()

    async def test_old_callback_uses_current_connection(self):
        old, new = WS(), WS()
        self.s._current_ws = old
        log, exit = self.s._make_callbacks()
        self.s._current_ws = new
        self.s._last_known_status['p'] = RUNNING.copy()
        await asyncio.to_thread(log, 'p', 'line')
        await asyncio.to_thread(exit, 'p', 1)
        await self.wait_until(lambda: len(new.events) >= 2)
        self.assertEqual(old.events, [])
        self.assertEqual([e['type'] for e in new.events], ['log', 'event'])
        self.assertEqual(new.events[-1]['status'], 'stopped')
        await self.wait_until(lambda: len(self.starts) == 1)

    async def test_retry_works_during_disconnect_and_snapshot_after_reconnect(self):
        self.s._current_ws = None
        self.s._last_known_status['p'] = RUNNING.copy()
        await self.s._handle_exit('p', 1)
        await self.wait_until(lambda: len(self.starts) == 1)
        new = WS(); self.s._current_ws = new
        await self.s._send_snapshot(new)
        self.assertEqual(new.events[-1]['state']['p']['status'], 'running')

    async def test_retry_crosses_connection_change(self):
        old, new = WS(), WS()
        self.s._current_ws = old
        await self.s._handle_exit('p', 1)
        self.s._current_ws = new
        await self.wait_until(lambda: len(self.starts) == 1)
        await self.wait_until(lambda: bool(new.events))
        self.assertEqual(new.events[-1]['status'], 'running')

    async def test_manual_stop_blocks_retry_and_reconnect_autostart(self):
        ws = WS(); self.s._current_ws = ws
        self.status = RUNNING.copy()
        await self.s._handle_cmd(ws, {'action':'stop','project_id':'p','request_id':'1'})
        await self.s._handle_exit('p', 0)
        await self.s._poll_one(ws, self.p)
        await self.s._start_autostart(ws)
        await asyncio.sleep(.2)
        self.assertEqual(len(self.starts), 0)
        self.assertEqual(self.status['status'], 'stopped')
        await self.s._handle_cmd(ws, {'action':'start','project_id':'p','request_id':'2'})
        self.assertEqual(len(self.starts), 1)

    async def test_manual_stop_cancels_queued_restart_even_after_start(self):
        ws = WS(); self.s._current_ws = ws
        await self.s._handle_exit('p', 1)
        await self.s._handle_cmd(ws, {'action':'stop','project_id':'p','request_id':'1'})
        await self.s._handle_cmd(ws, {'action':'start','project_id':'p','request_id':'2'})
        self.status = STOPPED.copy()
        await asyncio.sleep(.2)
        self.assertEqual(len(self.starts), 1)

    async def test_stop_waits_for_inflight_restart_then_stops_it(self):
        entered, release = threading.Event(), threading.Event()
        def slow_start(project, on_log, on_exit):
            entered.set()
            if not release.wait(3): raise RuntimeError("test timed out")
            self.starts.append((on_log, on_exit))
            self.status = RUNNING.copy()
            return self.status.copy()
        with patch.object(agent.procman, 'start', slow_start):
            ws = WS(); self.s._current_ws = ws
            retry = asyncio.create_task(self.s._delayed_restart('p', 0, 0))
            self.assertTrue(await asyncio.to_thread(entered.wait, 2))
            stop = asyncio.create_task(self.s._handle_cmd(ws, {'action':'stop','project_id':'p','request_id':'1'}))
            await asyncio.sleep(.02)
            release.set()
            await asyncio.wait_for(asyncio.gather(retry, stop), timeout=3)
            self.assertEqual(self.status['status'], 'stopped')
            self.assertEqual(len(self.starts), 1)
            self.assertIn('p', self.s._manually_stopped)

    async def test_real_closed_websocket_does_not_block_restart(self):
        async def close_immediately(ws):
            await ws.close()
        async with websockets.serve(close_immediately, '127.0.0.1', 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with websockets.connect(f'ws://127.0.0.1:{port}') as ws:
                await ws.wait_closed()
                self.s._current_ws = ws
                self.s._last_known_status['p'] = RUNNING.copy()
                await self.s._handle_exit('p', 1)
                await self.wait_until(lambda: len(self.starts) == 1)
                self.assertEqual(self.status['status'], 'running')

    async def test_failed_send_does_not_hide_status_from_next_poll(self):
        class BrokenWS:
            async def send(self, value): raise OSError('connection lost')
        self.s._current_ws = BrokenWS()
        self.p.restart = 'no'
        self.s._last_known_status['p'] = RUNNING.copy()
        await self.s._handle_exit('p', 1)
        new = WS(); self.s._current_ws = new
        await self.s._poll_one(new, self.p)
        self.assertEqual(new.events[-1]['status'], 'stopped')

    async def test_stale_exit_after_manual_restart_does_not_mark_running_as_stopped(self):
        ws = WS(); self.s._current_ws = ws
        self.status = RUNNING.copy()
        await self.s._handle_cmd(ws, {'action':'restart','project_id':'p','request_id':'1'})
        await self.s._handle_exit('p', 0)
        self.assertEqual(self.s._last_known_status['p']['status'], 'running')
        self.assertFalse(any(e.get('type') == 'event' and e.get('status') == 'stopped' for e in ws.events))
        await self.wait_until(lambda: len(self.starts) == 1)

class DirectLoggingTests(unittest.TestCase):
    def test_child_output_is_written_and_exit_is_observed(self):
        with tempfile.TemporaryDirectory(prefix="bc-direct-log-") as root:
            data = pathlib.Path(root)
            logs = data / "logs"
            project = SimpleNamespace(id="fixture", cwd=root, port=None, direct_file_logging=True,
                                      start=subprocess.list2cmdline([sys.executable, "-u", "-c", "import time; print('fixture output', flush=True); time.sleep(.3)"]))
            lines = []
            exited = threading.Event()
            with patch.object(agent.procman, "LOG_DIR", logs), patch.object(agent.procman, "STATE_PATH", data / "state.json"):
                result = agent.procman.start(project, lambda _id, line: lines.append(line), lambda _id, _rc: exited.set())
                self.assertEqual(result["status"], "running")
                self.assertTrue(exited.wait(5))
                self.assertIn("fixture output", lines)
                self.assertIn("fixture output", (logs / "fixture.log").read_text(encoding="utf-8"))


if __name__ == '__main__': unittest.main()
