"""Retired continuous builder. The offline review protocol cannot apply drafts."""


def _retired(*args, **kwargs):
    raise SystemExit("Continuous builder retired. Models, commands and workspace changes are disabled.")


MailboxProtocol = read_master_goal = generate_proposal = _retired


def main():
    mailbox = MailboxProtocol()
    goal = read_master_goal(".")

    # Only offline adapters can reach the draft protocol. No runtime mailbox
    # is constructed and no proposal field is interpreted as a command.
    import time
    from agents.mailbox import BuilderState

    def draft(prompt):
        proposal = generate_proposal(prompt)
        payload = {key: proposal[key] for key in (
            "current_task", "proposed_plan", "exact_markdown_text_changes"
        )}
        payload.update(proposal_only=True, proposal_verdict_line="DRAFT FOR REVIEW")
        state = BuilderState("awaiting_review", payload, time.time())
        mailbox.write_builder(state)
        return state.timestamp

    mailbox.write_builder(BuilderState("idle", {}))
    submitted = draft(goal)
    for review in iter(mailbox.read_auditor, None):
        if review.timestamp <= submitted or review.directive == "hold":
            continue
        if review.directive != "edit_required":
            break
        submitted = max(review.timestamp, draft(f"{goal}\n{review.feedback}"))
    raise SystemExit(0)


if __name__ == "__main__":
    main()
