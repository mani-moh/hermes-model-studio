"""Bounded one-job processes; private input travels exclusively over stdin."""
from __future__ import annotations

import os
import queue
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

import copy

from .errors import StudioError
from .storage import MAX_STATE_BYTES, json_bytes, parse_json

_NODE_CACHE = {}
_CONTRACT_CACHE = {}


def process_env():
    allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"}
    return {key: value for key, value in os.environ.items() if key.upper() in allowed}


def _stop(process):
    if process.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3, check=False)
        else:
            os.killpg(process.pid, signal.SIGKILL)
    except (OSError, subprocess.TimeoutExpired):
        process.kill()


def run_json_process(argv, job, *, timeout=60, cancel=None, max_output=MAX_STATE_BYTES, env=None, cwd=None):
    if cancel is not None and cancel.is_set():
        raise StudioError("cancelled", "Model Studio operation cancelled.")
    payload = json_bytes(job) + b"\n"
    options = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    try:
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=process_env() if env is None else env, cwd=cwd, **options)
    except OSError:
        raise StudioError("runtime_unavailable", "Model Studio could not start its local runtime. Check the configured executable.") from None
    chunks = []
    overflow = threading.Event()
    write_failed = threading.Event()

    def write():
        try:
            process.stdin.write(payload)
            process.stdin.close()
        except (OSError, ValueError):
            write_failed.set()

    def read():
        size = 0
        try:
            while True:
                chunk = process.stdout.read(65536)
                if not chunk:
                    return
                size += len(chunk)
                if size > max_output:
                    overflow.set()
                    return
                chunks.append(chunk)
        except (OSError, ValueError):
            overflow.set()

    writer = threading.Thread(target=write, daemon=True)
    reader = threading.Thread(target=read, daemon=True)
    deadline = time.monotonic() + timeout
    writer.start()
    reader.start()
    try:
        while process.poll() is None:
            if cancel is not None and cancel.is_set():
                raise StudioError("cancelled", "Model Studio operation cancelled.")
            if time.monotonic() >= deadline:
                raise StudioError("timeout", "Model Studio operation timed out.")
            if overflow.is_set():
                raise StudioError("invalid_output", "Model Studio runtime exceeded the output limit.")
            time.sleep(0.02)
        reader.join(timeout=1)
        writer.join(timeout=1)
        if reader.is_alive() or writer.is_alive() or overflow.is_set() or write_failed.is_set():
            raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.")
        if cancel is not None and cancel.is_set():
            raise StudioError("cancelled", "Model Studio operation cancelled.")
        try:
            value = parse_json(b"".join(chunks))
        except (ValueError, UnicodeError, RecursionError):
            raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.") from None
        if not isinstance(value, dict):
            raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.")
        if process.returncode and "error" not in value:
            raise StudioError("operation_failed", "Model Studio runtime could not complete the request.")
        return value
    finally:
        _stop(process)
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)
        writer.join(timeout=1)
        reader.join(timeout=1)
        process.stdout.close()
        if not process.stdin.closed:
            process.stdin.close()


def node_executable(ctx=None):
    configured = ctx.get_config("node", "") if ctx is not None else ""
    configured = configured or os.environ.get("HERMES_MODEL_STUDIO_NODE", "")
    cache_key = configured or "<auto>"
    if cache_key in _NODE_CACHE:
        return _NODE_CACHE[cache_key]
    candidates = [configured] if configured else [shutil.which("node")]
    if not configured:
        candidates += sorted((Path.home() / ".nvm" / "versions" / "node").glob("*/bin/node"), reverse=True)
    for candidate in candidates:
        if not candidate:
            continue
        resolved = shutil.which(str(candidate)) or str(Path(candidate).expanduser())
        if not Path(resolved).is_file():
            continue
        try:
            version = subprocess.run([resolved, "--version"], env=process_env(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True).stdout.decode("ascii").strip()
            if version.startswith("v") and int(version[1:].split(".")[0]) >= 20:
                _NODE_CACHE[cache_key] = resolved
                return resolved
        except (OSError, ValueError, UnicodeError, subprocess.SubprocessError):
            pass
    raise StudioError("node_required", "Model Studio requires Node.js 20 or newer. Set HERMES_MODEL_STUDIO_NODE or the plugin node setting to its executable.")


class PersistentNodeCore:
    """Long-lived NDJSON worker; serialized under one lock, respawned lazily after death."""

    def __init__(self, node, entry, *, max_output=MAX_STATE_BYTES):
        self.argv = [node, str(entry), "--worker"]
        self.max_output = max_output
        self._lock = threading.Lock()
        self._process = None
        self._queue = None
        self._reader = None

    def _spawn(self):
        options = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        try:
            process = subprocess.Popen(self.argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=process_env(), **options)
        except OSError:
            raise StudioError("runtime_unavailable", "Model Studio could not start its local runtime. Check the configured executable.") from None
        lines = queue.Queue()

        def read():
            try:
                while True:
                    line = process.stdout.readline()
                    if not line:
                        break
                    lines.put(line)
            except (OSError, ValueError):
                pass
            finally:
                lines.put(None)

        reader = threading.Thread(target=read, daemon=True)
        self._process, self._queue, self._reader = process, lines, reader
        reader.start()

    def _stop(self):
        process, self._process, self._queue, self._reader = self._process, None, None, None
        if process is None:
            return
        _stop(process)
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)
        except (OSError, ValueError):
            pass
        for stream in (process.stdin, process.stdout):
            try:
                if stream is not None and not stream.closed:
                    stream.close()
            except (OSError, ValueError):
                pass

    def close(self):
        with self._lock:
            self._stop()

    def run(self, job, *, timeout=60, cancel=None):
        with self._lock:
            return self._run(job, timeout=timeout, cancel=cancel)

    def _run(self, job, *, timeout=60, cancel=None):
        if cancel is not None and cancel.is_set():
            raise StudioError("cancelled", "Model Studio operation cancelled.")
        payload = json_bytes(job) + b"\n"
        if self._process is None or self._process.poll() is not None:
            self._stop()
            self._spawn()
        process, lines = self._process, self._queue
        try:
            try:
                process.stdin.write(payload)
                process.stdin.flush()
            except (OSError, ValueError):
                raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.") from None
            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise StudioError("timeout", "Model Studio operation timed out.")
                try:
                    line = lines.get(timeout=min(0.05, remaining))
                except queue.Empty:
                    if cancel is not None and cancel.is_set():
                        raise StudioError("cancelled", "Model Studio operation cancelled.")
                    continue
                break
            if cancel is not None and cancel.is_set():
                raise StudioError("cancelled", "Model Studio operation cancelled.")
            if line is None:
                raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.")
            if len(line) > self.max_output and line.rstrip(b"\r\n") != line[: self.max_output]:
                raise StudioError("invalid_output", "Model Studio runtime exceeded the output limit.")
            try:
                value = parse_json(line)
            except (ValueError, UnicodeError, RecursionError):
                raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.") from None
            if not isinstance(value, dict):
                raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.")
            return value
        except StudioError:
            if self._process is process:
                self._stop()
            raise
        except Exception:
            if self._process is process:
                self._stop()
            raise StudioError("invalid_output", "Model Studio runtime returned an invalid response.") from None


class NodeCore:
    def __init__(self, ctx=None, *, executable=None, directory=None):
        self.ctx = ctx
        self.executable = executable
        self.directory = Path(directory) if directory else Path(__file__).resolve().parents[1] / "dist"
        self._worker = None
        self._worker_lock = threading.Lock()

    def contract(self):
        path = self.directory / "contract.json"
        try:
            info = path.stat()
            key = (str(path), info.st_mtime_ns, info.st_size)
        except OSError:
            try:
                contract = parse_json(path.read_bytes())
            except (OSError, ValueError):
                raise StudioError("runtime_unavailable", "Model Studio contract is missing or invalid. Reinstall the complete plugin package.") from None
            if not isinstance(contract, dict):
                raise StudioError("runtime_unavailable", "Model Studio contract is missing or invalid. Reinstall the complete plugin package.")
            return contract
        if key in _CONTRACT_CACHE:
            return copy.deepcopy(_CONTRACT_CACHE[key])
        try:
            contract = parse_json(path.read_bytes())
            if not isinstance(contract, dict):
                raise ValueError()
        except (OSError, ValueError):
            raise StudioError("runtime_unavailable", "Model Studio contract is missing or invalid. Reinstall the complete plugin package.") from None
        _CONTRACT_CACHE.clear()
        _CONTRACT_CACHE[key] = copy.deepcopy(contract)
        return contract

    def run(self, job, *, cancel=None):
        node = self.executable or node_executable(self.ctx)
        entry = self.directory / "core.mjs"
        if not entry.is_file():
            raise StudioError("runtime_unavailable", "Model Studio core is missing. Reinstall the complete plugin package.")
        # shortcut: stdio text pipes are line-buffered; kill-on-error keeps pairing sane.
        timeout = 105 if job["method"] in ("discover", "providerTest") else 60
        if os.environ.get("HERMES_MODEL_STUDIO_WORKER", "1") == "0":
            output = run_json_process([node, str(entry)], job, timeout=timeout, cancel=cancel)
        else:
            with self._worker_lock:
                if self._worker is None:
                    self._worker = PersistentNodeCore(node, entry)
            output = self._worker.run(job, timeout=timeout, cancel=cancel)
        if "error" in output:
            code = output["error"].get("code") if isinstance(output["error"], dict) else None
            raise StudioError("invalid" if code == "invalid_input" else "operation_failed", "Model Studio could not complete the request.")
        if "result" not in output or not isinstance(output.get("state"), dict):
            raise StudioError("invalid_output", "Model Studio core returned an invalid response.")
        return output
