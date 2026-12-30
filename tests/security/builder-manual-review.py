"""Check the real auditor's response to drafts using a one-poll fake mailbox."""

import logging
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import auditor_agent
from agents.mailbox import AuditorState, BuilderState


class ManualReviewTests(unittest.TestCase):
    def check_draft(self, **fields):
        mailbox = Mock()
        state = BuilderState("awaiting_review", {"proposal_only": True, **fields}, 10)
        mailbox.read_builder.return_value = state
        mailbox.read_auditor.return_value = AuditorState("hold", "Manual review", 9)
        with patch.object(auditor_agent, "MailboxProtocol", return_value=mailbox), \
                patch("time.sleep", side_effect=SystemExit(0)), self.assertRaises(SystemExit):
            auditor_agent.main()
        mailbox.read_builder.assert_called_once()
        mailbox.write_builder.assert_not_called()
        mailbox.write_auditor.assert_not_called()
        self.assertEqual(mailbox.read_auditor.return_value.directive, "hold")

    def test_plain_draft_does_not_start_an_automatic_revision_loop(self):
        self.check_draft(proposed_code="Proposed summary")

    def test_marker_is_text_not_signoff(self):
        self.check_draft(proposed_code="// Fixed: Added API validation checks")

    def test_continuous_draft_waits_for_a_person(self):
        self.check_draft(exact_markdown_text_changes=[
            {"file": "draft.md", "operation": "replace", "new_markdown": "Summary"}
        ])


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    result = unittest.main(exit=False).result
    if not result.wasSuccessful() or result.skipped or result.testsRun != 3:
        raise SystemExit(1)
    print(f"PASS {result.testsRun} builder manual review tests")
