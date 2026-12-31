"""Retired backlog builder. Only the offline proposal contract remains.

No runtime model, mailbox, task queue, command runner or file writer is bound.
"""


def _retired(*args, **kwargs):
    raise SystemExit("Builder retired. Model calls and workspace changes are disabled.")


MailboxProtocol = _call_llm = _retired


def _execute_working_cycle(builder_state, mailbox, auditor_feedback=""):
    """Represent a draft as plain data with explicitly supplied offline adapters."""
    task = builder_state.payload.get("current_task", "")
    try:
        draft = _call_llm("Draft for manual review", f"{task}\n{auditor_feedback}")
        if not isinstance(draft, str) or not draft.strip():
            raise ValueError("Empty draft")
    except Exception:
        builder_state.status = "idle"
        builder_state.payload = {"current_task": task, "error": "Draft unavailable"}
    else:
        builder_state.status = "awaiting_review"
        builder_state.payload = {"current_task": task, "proposed_code": draft, "proposal_only": True}
    mailbox.write_builder(builder_state)


def main():
    mailbox = MailboxProtocol()
    state = mailbox.read_builder()
    review = mailbox.read_auditor()
    if (state.status == "awaiting_review" and review.directive == "proceed"
            and review.timestamp > state.timestamp):
        state.status = "idle"
        mailbox.write_builder(state)
    raise SystemExit(0)


if __name__ == "__main__":
    main()
