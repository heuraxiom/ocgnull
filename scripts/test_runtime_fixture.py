"""Regression tests for the terminal and timeout assertions."""

import os
import runpy
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


fixture = runpy.run_path(str(Path(__file__).with_name("runtime_fixture.py")))
check_terminal = fixture["check_terminal"]
run_fixture = fixture["run_fixture"]
python = [sys.executable, "-I", "-c"]
ready = r'print("\x1b]11;#000000\x07\x1b[2 q", flush=True)'


class FixtureTests(unittest.TestCase):
    def test_observation_starts_after_render(self):
        start = time.monotonic()
        check_terminal(python + [f"import time; time.sleep(.2); {ready}; time.sleep(10)"],
                       startup=2, hold=.25)
        self.assertGreaterEqual(time.monotonic() - start, .45)

    def test_early_exit_after_render_fails(self):
        with self.assertRaisesRegex(RuntimeError, "prematurely"):
            check_terminal(python + [ready], startup=2, hold=.25)

    def test_missing_cursor_fails(self):
        with self.assertRaisesRegex(RuntimeError, "solid block cursor"):
            check_terminal(python + [r'import time; print("\x1b]11;#000000\x07", flush=True); time.sleep(10)'],
                           startup=.3, hold=.1)

    def test_inline_readiness_waits_for_prompt(self):
        start = time.monotonic()
        check_terminal(python + [r'import time; time.sleep(.2); print("Ask anything, / for commands", flush=True); time.sleep(10)'],
                       startup=2, hold=.25, readiness="inline")
        self.assertGreaterEqual(time.monotonic() - start, .45)

    def test_missing_inline_prompt_fails(self):
        with self.assertRaisesRegex(RuntimeError, "Inline TUI did not render its prompt"):
            check_terminal(python + [r'import time; print("starting", flush=True); time.sleep(10)'],
                           startup=.3, hold=.1, readiness="inline")

    def test_inline_alternate_screen_fails(self):
        with self.assertRaisesRegex(RuntimeError, "alternate screen"):
            check_terminal(python + [r'import time; print("\x1b[?1049hAsk anything", end="", flush=True); time.sleep(10)'],
                           startup=1, hold=.1, readiness="inline")

    def test_inline_alternate_screen_after_prompt_fails(self):
        with self.assertRaisesRegex(RuntimeError, "alternate screen"):
            check_terminal(
                python + [r'import time; print("Ask anything, / for commands", end="", flush=True); time.sleep(.15); print("\x1b[?1049h", end="", flush=True); time.sleep(10)'],
                startup=1, hold=.8, readiness="inline")

    def test_inline_alternate_screen_split_across_reads_fails(self):
        with self.assertRaisesRegex(RuntimeError, "alternate screen"):
            check_terminal(
                python + [r'import time; print("Ask anything, / for commands", end="", flush=True); time.sleep(.05); print("\x1b[?10", end="", flush=True); time.sleep(.05); print("49h", flush=True); time.sleep(10)'],
                startup=1, hold=.8, readiness="inline")

    def test_inline_alternate_screen_variants_fail(self):
        for modes in ["47", "1047", "1;1047;1049"]:
            script = (
                r'import time; print("Ask anything, / for commands\x1b[?'
                + modes
                + r'h x", end="", flush=True); time.sleep(10)'
            )
            with self.assertRaisesRegex(RuntimeError, "alternate screen"):
                check_terminal(python + [script], startup=1, hold=.1, readiness="inline")

    def test_inline_menu_diagnostic_is_not_prompt_readiness(self):
        with self.assertRaisesRegex(RuntimeError, "Inline TUI did not render its prompt"):
            check_terminal(python + [r'import time; print("menu unavailable", flush=True); time.sleep(10)'],
                           startup=.3, hold=.1, readiness="inline")
        with self.assertRaisesRegex(RuntimeError, "Inline TUI did not render its prompt"):
            check_terminal(python + [r'import time; print("Ask anything", flush=True); time.sleep(10)'],
                           startup=.3, hold=.1, readiness="inline")

    def test_inline_mono_and_status_hint_composer_markers_ready(self):
        for marker in [
            "Ask anything, / for commands, @ for context...",
            "Default · Default model · ctrl+p menu",
        ]:
            start = time.monotonic()
            check_terminal(python + [f'import time; time.sleep(.15); print({marker!r}, flush=True); time.sleep(10)'],
                           startup=2, hold=.2, readiness="inline")
            self.assertGreaterEqual(time.monotonic() - start, .35)

    def test_nonzero_exit_propagates(self):
        result = run_fixture(python + ["raise SystemExit(7)"], {}, ".", None)
        self.assertEqual(result["rc"], 7)

    @unittest.skipUnless(sys.platform == "linux", "Linux child adoption")
    def test_timeout_reaps_detached_server_and_preserves_mock(self):
        with tempfile.TemporaryDirectory() as directory:
            with subprocess.Popen(python + ["import time; time.sleep(10)"]) as mock:
                try:
                    script = """
import subprocess, sys, time
from pathlib import Path
server = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(10)"],
                          start_new_session=True)
Path("pid").write_text(str(server.pid))
time.sleep(10)
"""
                    result = run_fixture(python + [script], {}, directory, mock.pid, timeout=1)
                    self.assertEqual(result["rc"], 124)
                    self.assertIn("timed out", result["stderr"])
                    self.assertIsNone(mock.poll())
                    with self.assertRaises(ProcessLookupError):
                        os.kill(int(Path(directory, "pid").read_text()), 0)
                finally:
                    mock.terminate()


if __name__ == "__main__":
    unittest.main()
