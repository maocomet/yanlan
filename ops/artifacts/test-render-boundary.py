"""Deterministic HTTP boundary failures; no process, network or model is invoked."""
import importlib.util,io,json,signal,subprocess,threading,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch
spec=importlib.util.spec_from_file_location('pdf_worker',Path(__file__).with_name('pdf-worker.py'))
guard=importlib.util.module_from_spec(spec);spec.loader.exec_module(guard)
class Boundary(unittest.TestCase):
    def handler(self,body=b'{"html":"<p>fictional</p>"}',size=None):
        h=guard.Handler.__new__(guard.Handler);h.path='/v1/render';h.rfile=io.BytesIO(body)
        h.headers={'Content-Length':str(len(body) if size is None else size)};h.connection=SimpleNamespace(settimeout=lambda n:None)
        h.responses=[];h.finish_response=lambda status,body,mime=None:h.responses.append((status,body))
        return h
    def setUp(self):guard.slots=threading.BoundedSemaphore(1)
    def test_timeout_kills_child_group_and_releases_slot(self):
        h=self.handler();process=Mock(pid=123456);process.communicate.side_effect=[subprocess.TimeoutExpired('fixed-worker',20),(None,None)]
        with patch.object(guard.subprocess,'Popen',return_value=process),patch.object(guard.os,'killpg') as kill:
            h.do_POST();kill.assert_called_once_with(123456,signal.SIGKILL)
        self.assertEqual(h.responses,[(504,b'{"error":"render_timeout"}')]);self.assertTrue(guard.slots.acquire(False))
    def test_busy_rejects_without_process_or_unbounded_queue(self):
        h=self.handler();guard.slots.acquire()
        with patch.object(guard.subprocess,'Popen') as process:
            h.do_POST();process.assert_not_called()
        self.assertEqual(h.responses[0][0],429)
    def test_oversized_request_never_launches_worker(self):
        h=self.handler(size=guard.MAX_REQUEST+1)
        with patch.object(guard.subprocess,'Popen') as process:
            h.do_POST();process.assert_not_called()
        self.assertEqual(h.responses[0][0],413);self.assertTrue(guard.slots.acquire(False))
    def test_child_error_is_a_static_category_not_exception_text(self):
        h=self.handler();process=Mock(pid=123456,returncode=3);process.communicate.return_value=(None,None)
        with patch.object(guard.subprocess,'Popen',return_value=process):h.do_POST()
        self.assertEqual(h.responses[0][0],422);self.assertEqual(json.loads(h.responses[0][1]),{'error':'pdf_invalid_css'})
if __name__=='__main__':unittest.main()
