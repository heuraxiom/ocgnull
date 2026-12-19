"""Bound the lifetime of a single CLI test and its private server."""

import ctypes
import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path


def _adopt_servers():
    # The standalone server starts its own session. Killing just the shell's
    # process group on timeout would leave that server running on Linux.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "cannot supervise fixture children")


def _reap_servers(mock_pid):
    # This interpreter hosts one fixture. Its only other child is the mock.
    children = Path("/proc/thread-self/children")
    while True:
        pids = set(map(int, children.read_text().split())) - {mock_pid}
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


def _watcher_diagnostic():
    # Check at timeout, without reserving any watches during the test.
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd >= 0:
        os.close(fd)
        return ""
    code = errno.errorcode.get(ctypes.get_errno(), "unknown")
    return f" (inotify_init1 failed with {code} at timeout)"


def run_fixture(command, env, cwd, mock_pid, timeout=30):
    linux = sys.platform == "linux"
    if linux:
        _adopt_servers()
    with subprocess.Popen(command, env=env, cwd=cwd, start_new_session=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
        try:
            out, err = proc.communicate(timeout=timeout)
            return {"rc": proc.returncode, "stdout": out[-4000:], "stderr": err[-4000:]}
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            if linux:
                _reap_servers(mock_pid)
            detail = _watcher_diagnostic() if linux else ""
            return {"rc": 124, "stdout": "", "stderr": f"fixture timed out after {timeout}s{detail}"}


ANSI_RE = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")


def strip_ansi(data):
    return ANSI_RE.sub(b"", data)


# Markers rendered by the split-footer composer: the normal/mono placeholder and the
# statusline command hint shown once the placeholder is suppressed on resumed sessions.
COMPOSER_MARKERS = (b"Ask anything, / for commands", b"ctrl+p menu")
ALTERNATE_SCREEN_DECSET = re.compile(rb"\x1b\[\?([0-9;:]*)h")


def enters_alternate_screen(data):
    for match in ALTERNATE_SCREEN_DECSET.finditer(data):
        if any(part in (b"47", b"1047", b"1049") for part in re.split(rb"[;:]", match.group(1))):
            return True
    return False


def check_terminal(command, startup=10, hold=5, readiness="canvas"):
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        proc = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)
    try:
        # A slow launch must not consume the observation interval.
        deadline = time.monotonic() + startup
        ready = False
        buf = b""
        tail = b""
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"TUI exited prematurely with rc={proc.returncode}")
            if not select.select([master], [], [], 0.1)[0]:
                continue
            try:
                data = os.read(master, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""
            if not data:
                raise RuntimeError("TUI closed its terminal prematurely")
            if readiness == "inline":
                detect = tail + data
                if enters_alternate_screen(detect):
                    raise RuntimeError("Inline TUI entered the alternate screen")
                tail = detect[-64:]
            if not ready:
                buf += data
                if readiness == "inline":
                    clean = strip_ansi(buf)
                    ready_now = any(marker in clean for marker in COMPOSER_MARKERS)
                else:
                    ready_now = b"\x1b]11;#000000\x07" in buf and b"\x1b[2 q" in buf
                if ready_now:
                    ready = True
                    deadline = time.monotonic() + hold
        if proc.poll() is not None:
            raise RuntimeError(f"TUI exited prematurely with rc={proc.returncode}")
        if not ready:
            if readiness == "inline":
                raise RuntimeError("Inline TUI did not render its prompt")
            raise RuntimeError("TUI did not emit OSC 11 canvas takeover and solid block cursor")
    finally:
        os.close(master)
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        proc.wait()


if __name__ == "__main__":
    args = sys.argv[1:]
    readiness = "canvas"
    if args[:1] == ["--inline-ready"]:
        readiness = "inline"
        args = args[1:]
    check_terminal(args, readiness=readiness)
