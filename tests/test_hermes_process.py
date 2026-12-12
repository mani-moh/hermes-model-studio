import json
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "hermes-model-studio"))


class ProcessTests(unittest.TestCase):
    def test_private_job_uses_stdin_and_output_is_parsed(self):
        from studio.process import run_json_process
        script = "import json,sys; job=json.load(sys.stdin); print(json.dumps({'args':sys.argv[1:],'value':job['secret']}))"
        result = run_json_process([sys.executable, "-c", script], {"secret": "private-value"}, timeout=3)
        self.assertEqual(result, {"args": [], "value": "private-value"})

    def test_timeout_kills_owned_process_without_returning_stderr(self):
        from studio.process import run_json_process
        from studio.errors import StudioError
        started = time.monotonic()
        with self.assertRaises(StudioError) as caught:
            run_json_process([sys.executable, "-c", "import sys,time; print('private-key',file=sys.stderr); time.sleep(20)"], {}, timeout=0.15)
        self.assertEqual(caught.exception.code, "timeout")
        self.assertNotIn("private-key", str(caught.exception))
        self.assertLess(time.monotonic() - started, 4)

    def test_cancellation_stops_execution_promptly(self):
        from studio.process import run_json_process
        from studio.errors import StudioError
        event = threading.Event()
        timer = threading.Timer(0.15, event.set)
        timer.start()
        self.addCleanup(timer.cancel)
        with self.assertRaises(StudioError) as caught:
            run_json_process([sys.executable, "-c", "import time; time.sleep(20)"], {}, timeout=5, cancel=event)
        self.assertEqual(caught.exception.code, "cancelled")

    def _fake_worker(self, script, *, max_output=None):
        from studio.process import PersistentNodeCore
        kwargs = {} if max_output is None else {"max_output": max_output}
        worker = PersistentNodeCore(sys.executable, "-c", **kwargs)
        worker.argv = [sys.executable, "-c", script]
        self.addCleanup(worker.close)
        return worker

    def test_worker_oversized_line_fails_closed(self):
        from studio.errors import StudioError
        script = "import sys\nfor line in sys.stdin:\n    print('x'*10000, flush=True)\n"
        worker = self._fake_worker(script, max_output=512)
        with self.assertRaises(StudioError) as caught:
            worker.run({"method": "x", "input": {}}, timeout=3)
        self.assertEqual(caught.exception.code, "invalid_output")

    def test_worker_malformed_output_kills_and_respawns(self):
        from studio.errors import StudioError
        script = ("import json,sys\n"
                  "for line in sys.stdin:\n"
                  "    job=json.loads(line)\n"
                  "    if job.get('garbage'): print('not-json', flush=True); continue\n"
                  "    print(json.dumps({'result':job.get('n'),'state':{}}),flush=True)\n")
        worker = self._fake_worker(script)
        with self.assertRaises(StudioError) as caught:
            worker.run({"garbage": True, "state": {}}, timeout=3)
        self.assertEqual(caught.exception.code, "invalid_output")
        self.assertIsNone(worker._process)
        self.assertEqual(worker.run({"n": 7, "state": {}}, timeout=3)["result"], 7)

    def test_worker_two_jobs_same_process_and_eof_exit(self):
        script = ("import json,sys\n"
                  "seen=[]\n"
                  "for line in sys.stdin:\n"
                  "    seen.append(json.loads(line).get('n'))\n"
                  "    print(json.dumps({'result':seen[-1],'state':{},'seen':seen}),flush=True)\n")
        worker = self._fake_worker(script)
        self.assertEqual(worker.run({"n": 1, "state": {}}, timeout=3)["seen"], [1])
        self.assertEqual(worker.run({"n": 2, "state": {}}, timeout=3)["seen"], [1, 2])
        worker.close()
        self.assertIsNone(worker._process)

    def test_worker_timeout_cancel_and_death_respawn(self):
        from studio.errors import StudioError
        script = ("import json,sys,time\n"
                  "for line in sys.stdin:\n"
                  "    job=json.loads(line)\n"
                  "    if job.get('die'): sys.exit(3)\n"
                  "    if job.get('slow'): time.sleep(20)\n"
                  "    print(json.dumps({'result':job.get('n'),'state':{}}),flush=True)\n")
        worker = self._fake_worker(script)
        first_pid = None
        with self.assertRaises(StudioError) as caught:
            worker.run({"n": 1, "state": {}, "slow": True}, timeout=0.3)
        self.assertEqual(caught.exception.code, "timeout")
        self.assertIsNone(worker._process)
        self.assertEqual(worker.run({"n": 2, "state": {}}, timeout=3)["result"], 2)
        event = threading.Event()
        timer = threading.Timer(0.15, event.set)
        timer.start()
        self.addCleanup(timer.cancel)
        with self.assertRaises(StudioError) as caught:
            worker.run({"n": 3, "state": {}, "slow": True}, timeout=5, cancel=event)
        self.assertEqual(caught.exception.code, "cancelled")
        with self.assertRaises(StudioError):
            worker.run({"state": {}, "die": True}, timeout=3)
        self.assertEqual(worker.run({"n": 4, "state": {}}, timeout=3)["result"], 4)

    def test_worker_bad_line_then_good_line_same_process(self):
        # Malformed NDJSON input is answered by core-cli with an {error} line
        # (verified directly against the bundle); here the fake mirrors that.
        script = ("import json,sys\n"
                  "for line in sys.stdin:\n"
                  "    try: job=json.loads(line)\n"
                  "    except Exception:\n"
                  "        print(json.dumps({'error':{'code':'operation_failed'}}),flush=True); continue\n"
                  "    print(json.dumps({'result':job.get('n'),'state':{}}),flush=True)\n")
        worker = self._fake_worker(script)
        self.assertEqual(worker.run({"n": 9, "state": {}}, timeout=3)["result"], 9)

    def test_output_limit_and_duplicate_json_fail_closed(self):
        from studio.process import run_json_process
        from studio.errors import StudioError
        for script in ("print('x'*10000)", "print('{\"a\":1,\"a\":2}')"):
            with self.subTest(script=script), self.assertRaises(StudioError):
                run_json_process([sys.executable, "-c", script], {}, timeout=3, max_output=512)


if __name__ == "__main__":
    unittest.main()
