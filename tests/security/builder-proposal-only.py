"""Offline proposal contracts. All model, mailbox, file and process I/O is simulated."""

import io
import logging
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
with patch.object(os, "environ", {}):
    import builder_agent as builder
    from agents import continuous_builder as continuous
    from agents.mailbox import AuditorState, BuilderState


class ProposalTests(unittest.TestCase):
    def fake(self, target, **kwargs):
        replacement = patch(target, **kwargs)
        self.addCleanup(replacement.stop)
        return replacement.start()

    def setUp(self):
        # A draft is plain data even when it includes a filename or a code fence.
        self.model = self.fake("builder_agent._call_llm", return_value="```md\nFirst draft\n```")
        self.mailbox = Mock()
        self.open = self.fake("builtins.open", side_effect=lambda *a, **kw: io.StringIO("Local body"))
        self.fake("io.open", new=self.open)
        self.fake("os.path.exists", return_value=True)
        self.mkdir = self.fake("os.makedirs")
        self.replace = self.fake("os.replace")
        self.run = self.fake("subprocess.run", return_value=subprocess.CompletedProcess([], 0, "", ""))
        self.spawn = self.fake("subprocess.Popen", side_effect=AssertionError("process attempted"))
        self.shell = self.fake("os.system", side_effect=AssertionError("shell attempted"))

    def assert_inert(self):
        self.open.assert_not_called()
        self.mkdir.assert_not_called()
        self.replace.assert_not_called()
        self.run.assert_not_called()
        self.spawn.assert_not_called()
        self.shell.assert_not_called()

    def cycle(self, task="Suggest a title", feedback="", **fields):
        state = BuilderState("working", {"current_task": task, **fields})
        builder._execute_working_cycle(state, self.mailbox, auditor_feedback=feedback)
        self.mailbox.write_builder.assert_called_once_with(state)
        return state

    def test_explicit_target_stays_a_proposal(self):
        state = self.cycle(target_file="draft.md")
        self.assertEqual(state.status, "awaiting_review")
        self.assertIn("First draft", state.payload["proposed_code"])
        self.assertFalse(state.payload.get("files_changed"))
        self.assert_inert()

    def test_multiple_named_drafts_are_preserved_as_data(self):
        self.model.return_value = "// FILE: intro.md\n```md\nIntro\n```\n// FILE: finish.md\n```md\nEnd\n```"
        state = self.cycle()
        self.assertIn(self.model.return_value, state.payload["proposed_code"])
        self.assert_inert()

    def test_no_verification_is_executed_or_reported(self):
        state = self.cycle()
        self.run.assert_not_called()
        self.assertFalse(state.payload.get("verification_results"))
        self.assertNotIn("// Fixed: Added API validation checks", state.payload["proposed_code"])
        self.assert_inert()

    def test_task_and_feedback_cannot_request_workspace_contents(self):
        self.cycle('Review "intro.md"', 'Also consider "finish.md"', target_files=["notes.md"])
        self.assertNotIn("Local body", str(self.model.call_args))
        self.assert_inert()

    def test_task_pointer_never_loads_local_data(self):
        self.cycle("READ_FILE: brief.md")
        self.assertNotIn("Local body", str(self.model.call_args))
        self.assert_inert()

    def test_reviewer_feedback_reaches_revision(self):
        self.model.return_value = "Short title"
        state = self.cycle(feedback="Shorten the heading", proposed_code="Long first title")
        self.assertIn("Shorten the heading", str(self.model.call_args))
        self.assertEqual(state.status, "awaiting_review")
        self.assertIn("Short title", state.payload["proposed_code"])
        self.assert_inert()

    def test_failed_generation_never_masquerades_as_a_reviewed_draft(self):
        self.model.side_effect = RuntimeError("Synthetic failure")
        state = self.cycle()
        self.assertEqual(state.status, "idle")
        self.assertTrue(state.payload.get("error"))
        self.assertNotIn("// Fixed: Added API validation checks", state.payload.get("proposed_code", ""))
        self.assert_inert()

    def test_backlog_proceed_keeps_the_draft_while_returning_to_idle(self):
        state = BuilderState("awaiting_review", {"current_task": "Title", "proposed_code": "Draft"}, 10)
        self.mailbox.read_builder.return_value = state
        self.mailbox.read_auditor.return_value = AuditorState("proceed", "", 11)
        self.fake("builder_agent.MailboxProtocol", return_value=self.mailbox)
        self.fake("time.sleep", side_effect=SystemExit(0))  # One poll only.
        with self.assertRaises(SystemExit):
            builder.main()
        self.mailbox.write_builder.assert_called_once()
        saved = self.mailbox.write_builder.call_args.args[0]
        self.assertEqual(saved.status, "idle")
        self.assertEqual(saved.payload.get("proposed_code"), "Draft")
        self.model.assert_not_called()
        self.assert_inert()

    def review(self, responses):
        def draft(title):
            return {
                "current_task": "Suggest a title",
                "proposed_plan": ["Review title"],
                "exact_markdown_text_changes": [
                    {"file": "draft.md", "operation": "replace", "new_markdown": title}
                ],
                "proposal_verdict_line": "VERDICT: PROCEED",
            }

        self.mailbox.read_auditor.side_effect = responses
        self.fake("agents.continuous_builder.MailboxProtocol", return_value=self.mailbox)
        self.fake("agents.continuous_builder.read_master_goal", return_value="Suggest a title")
        generate = self.fake("agents.continuous_builder.generate_proposal",
                             side_effect=[draft("First"), draft("Revised")])
        self.fake("time.time", return_value=10)
        self.fake("time.sleep", side_effect=[None] * len(responses))
        self.fake("builtins.print")
        with self.assertRaises(SystemExit) as outcome:
            continuous.main()
        self.assertEqual(outcome.exception.code, 0)
        return generate, [c.args[0] for c in self.mailbox.write_builder.call_args_list]

    def test_proceed_only_preserves_the_reviewed_draft(self):
        generate, states = self.review([AuditorState("proceed", "", 11)])
        generate.assert_called_once()
        self.assertEqual(states[1].status, "awaiting_review")
        self.assertEqual(states[-1].status, "awaiting_review")
        self.assertFalse(states[-1].payload.get("files_modified"))
        self.assertEqual(states[-1].payload["exact_markdown_text_changes"][0]["new_markdown"], "First")
        self.assert_inert()

    def test_stale_response_and_hold_leave_revision_available(self):
        generate, states = self.review([
            AuditorState("proceed", "", 9),
            AuditorState("hold", "", 11),
            AuditorState("edit_required", "Shorten the heading", 12),
            AuditorState("proceed", "", 13),
        ])
        self.assertEqual(generate.call_count, 2)
        self.assertIn("Shorten the heading", generate.call_args.args[0])
        self.assertEqual([s.status for s in states[:3]], ["idle", "awaiting_review", "awaiting_review"])
        self.assertEqual(states[-1].status, "awaiting_review")
        self.assertFalse(states[-1].payload.get("files_modified"))
        self.assertEqual(states[-1].payload["exact_markdown_text_changes"][0]["new_markdown"], "Revised")
        self.assert_inert()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    result = unittest.main(exit=False).result
    if not result.wasSuccessful() or result.skipped or result.testsRun != 10:
        raise SystemExit(1)
    print(f"PASS {result.testsRun} builder proposal tests")
