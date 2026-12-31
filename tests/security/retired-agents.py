"""Retired agent entry points must refuse execution even in a writable directory."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import auditor_agent
import builder_agent
from agents import continuous_builder


class RetiredAgentTests(unittest.TestCase):
    def test_cli_refuses_and_leaves_no_workspace_state(self):
        for script in ("auditor_agent.py", "builder_agent.py", "agents/continuous_builder.py"):
            with self.subTest(script=script), tempfile.TemporaryDirectory() as folder:
                result = subprocess.run(
                    [sys.executable, "-I", "-B", str(ROOT / script)],
                    cwd=folder, stdin=subprocess.DEVNULL, capture_output=True,
                    timeout=5, text=True, check=False,
                )
                self.assertEqual(result.returncode, 1)
                self.assertIn("retired", result.stderr.lower())
                self.assertEqual(list(Path(folder).iterdir()), [])

    def test_imported_entry_points_and_providers_are_disabled(self):
        for entry in (auditor_agent.main, builder_agent.main, continuous_builder.main,
                      builder_agent._call_llm, continuous_builder.read_master_goal,
                      continuous_builder.generate_proposal):
            with self.subTest(entry=entry), self.assertRaisesRegex(SystemExit, "retired"):
                entry()

    def test_direct_cycle_cannot_emit_a_draft_with_default_bindings(self):
        mailbox = Mock()
        state = Mock(status="working", payload={"current_task": "Suggest a title"})
        with self.assertRaisesRegex(SystemExit, "retired"):
            builder_agent._execute_working_cycle(state, mailbox)
        self.assertEqual(state.status, "working")
        self.assertEqual(mailbox.mock_calls, [])


if __name__ == "__main__":
    unittest.main()
