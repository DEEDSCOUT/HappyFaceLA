#!/usr/bin/env python3
"""Generate mailbox drafts from the fixed tasks.json queue.

Supply the complete, non-sensitive request in current_task. Filenames are
text only. No task, reviewer or model selects a workspace file to read or
write. Applying and validating a proposal require separate human action.
"""

import json
import logging
import os
import time

from agents.mailbox import BuilderState, MailboxProtocol


logging.basicConfig(
    level=logging.INFO,
    format="[Builder %(asctime)s] %(message)s",
    datefmt="%H:%M:%S",
)

WORKSPACE_ROOT = os.path.dirname(os.path.abspath(__file__))
TASKS_FILE = os.path.join(WORKSPACE_ROOT, "tasks.json")
STANDBY_HEARTBEAT_SECONDS = 5.0
IO_RETRY_ATTEMPTS = 5


def _call_llm(system_prompt: str, user_prompt: str):
    """Ask the configured OpenAI-compatible provider for a text draft."""
    import openai

    client = openai.OpenAI(
        api_key=os.environ.get("BUILDER_API_KEY", "ollama"),
        base_url=os.environ.get("BUILDER_API_BASE_URL", "http://localhost:11434/v1"),
    )
    response = client.chat.completions.create(
        model=os.environ.get("BUILDER_MODEL_NAME", "deepseek-r1"),
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        temperature=0.2,
    )
    return response.choices[0].message.content.strip()


def _execute_working_cycle(builder_state, mailbox, auditor_feedback: str = ""):
    """Submit an inert draft for review. Never interpret output as instructions."""
    task = builder_state.payload.get("current_task")
    payload = {
        "current_task": task,
        "proposal_only": True,
        "files_changed": [],
        "verification_results": [],
    }
    try:
        if not isinstance(task, str) or not task.strip() or task.lstrip().upper().startswith("READ_FILE:"):
            raise ValueError("Supply an inline task")
        prompt = task
        if auditor_feedback:
            prompt += "\n\n[AUDITOR CORRECTION CONSTRAINT]: " + auditor_feedback
        draft = _call_llm(
            "Draft a change for human review using only the supplied task. "
            "Identify assumptions and missing context. No changes or tests have been run.",
            prompt,
        )
        if not isinstance(draft, str) or not draft.strip():
            raise ValueError("Empty proposal")
    except Exception:
        # Provider exceptions can include request details. Keep diagnostics local and generic.
        payload["error"] = "Proposal unavailable. Check the inline task and model configuration."
        builder_state.status = "idle"
        logging.warning("No proposal generated. Returning to idle.")
    else:
        payload["proposed_code"] = draft
        builder_state.status = "awaiting_review"
        logging.info("Draft awaiting review. No files changed or verification run.")

    builder_state.payload = payload
    mailbox.write_builder(builder_state)


# ---------------------------------------------------------------------------
# tasks.json I/O — atomic, lock-resilient, shape-preserving
# ---------------------------------------------------------------------------
def _read_tasks(tasks_file: str):
    """
    Safely read the backlog with retry/backoff for cross-process resilience.

    Accepts two on-disk shapes so a human can drop in whichever is convenient:
      * a bare JSON array:          [ {..task..}, {..task..} ]
      * a wrapper object:           { "tasks": [ {..task..} ] }

    Returns a tuple ``(kind, tasks)`` where ``kind`` is "list" or "dict" so the
    original shape can be preserved on write-back. A missing, empty, or
    transiently unreadable file is treated as an empty backlog: ``("list", [])``.
    """
    if not os.path.exists(tasks_file):
        return "list", []

    for attempt in range(IO_RETRY_ATTEMPTS):
        try:
            with open(tasks_file, "r", encoding="utf-8") as f:
                content = f.read().strip()
            if not content:
                return "list", []

            data = json.loads(content)
            if isinstance(data, dict):
                tasks = data.get("tasks", [])
                return "dict", list(tasks) if isinstance(tasks, list) else []
            if isinstance(data, list):
                return "list", list(data)
            # Unexpected scalar/other — treat as empty backlog.
            return "list", []
        except (PermissionError, IOError, json.JSONDecodeError):
            # File is locked or being mid-written by a manual editor — back off.
            time.sleep(0.05 * (2 ** attempt))

    # Could not read cleanly after retries; treat as empty for THIS cycle only.
    logging.warning("tasks.json unreadable after retries — treating as empty this cycle.")
    return "list", []


def _write_tasks(tasks_file: str, kind: str, tasks: list) -> bool:
    """
    Atomically persist the remaining tasks using the .tmp-swap protocol with
    retry/backoff. Preserves the original on-disk shape (bare list vs wrapper
    object). Returns True on success, False if it could not persist after
    retries (caller must then NOT consider the popped task consumed).
    """
    payload = {"tasks": tasks} if kind == "dict" else tasks
    tmp_file = f"{tasks_file}.tmp"

    for attempt in range(IO_RETRY_ATTEMPTS):
        try:
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp_file, tasks_file)
            return True
        except (PermissionError, IOError):
            time.sleep(0.05 * (2 ** attempt))

    # Best-effort cleanup of a stranded temp file.
    try:
        if os.path.exists(tmp_file):
            os.remove(tmp_file)
    except OSError:
        pass
    return False


def _normalise_task(task) -> dict:
    """
    Coerce a backlog entry into the dict payload shape the state machine expects
    (``current_task`` / ``proposed_code``). Strings or malformed entries are
    wrapped so downstream ``payload.get(...)`` calls never crash.
    """
    if isinstance(task, dict):
        return task
    return {"current_task": str(task), "proposed_code": ""}


def main() -> None:
    """Main builder state-machine loop."""
    mailbox = MailboxProtocol()

    logging.info("Builder agent started. Backlog file: %s", TASKS_FILE)

    # Ensure a clean starting state. If we restart mid-cycle, preserve it.
    builder_state = mailbox.read_builder()
    if builder_state.status == "idle":
        logging.info("Builder ready for a proposal.")
    elif builder_state.status != "tasks_completed_awaiting_final_signoff":
        logging.warning("Builder restarting in non-idle state: %s", builder_state.status)
    else:
        builder_state = BuilderState(status="idle", payload={})
        mailbox.write_builder(builder_state)
        logging.info("Builder initialized to idle.")

    # Heartbeat throttle for the standby state. 0.0 forces an immediate first
    # heartbeat the moment the backlog is found empty.
    last_standby_log = 0.0

    while True:
        try:
            # -----------------------------------------------------------------
            # Read current states from mailbox
            # -----------------------------------------------------------------
            builder_state = mailbox.read_builder()
            auditor_state = mailbox.read_auditor()

            status = builder_state.status

            # =================================================================
            # IF status == "idle" — dynamic ingestion from tasks.json
            # =================================================================
            if status == "idle":
                kind, tasks = _read_tasks(TASKS_FILE)

                if tasks:
                    next_task = _normalise_task(tasks[0])
                    remaining = tasks[1:]

                    # Persist the pop FIRST. Only consume the task if the
                    # backlog was durably updated — otherwise defer to the next
                    # cycle so a write failure never loses or double-runs a task.
                    if _write_tasks(TASKS_FILE, kind, remaining):
                        builder_state.status = "working"
                        builder_state.payload = next_task
                        mailbox.write_builder(builder_state)
                        last_standby_log = 0.0  # re-arm heartbeat for next idle gap
                        logging.info(
                            "Ingested task from tasks.json: %s  (remaining in backlog: %d)",
                            next_task.get("current_task", "<unknown>"),
                            len(remaining),
                        )
                    else:
                        logging.error(
                            "Could not persist tasks.json after pop — deferring task to next cycle."
                        )
                else:
                    # Empty/missing backlog — stay alive and heartbeat.
                    now = time.time()
                    if now - last_standby_log >= STANDBY_HEARTBEAT_SECONDS:
                        logging.info("Standby: Awaiting tasks...")
                        last_standby_log = now

            # =================================================================
            # IF status == "working" — prepare a proposal.
            # =================================================================
            elif status == "working":
                _execute_working_cycle(builder_state, mailbox)

            # =================================================================
            # IF status == "awaiting_review"
            # =================================================================
            elif status == "awaiting_review":
                # Only react when the auditor has written a FRESH response.
                if auditor_state.timestamp <= builder_state.timestamp:
                    # Auditor has not yet responded — keep idling.
                    pass
                else:
                    directive = auditor_state.directive
                    if directive == "proceed":
                        # Retain the latest proposal until another task is ingested.
                        builder_state.status = "idle"
                        mailbox.write_builder(builder_state)
                        logging.info("Draft retained for manual review. Returning to idle.")

                    elif directive == "edit_required":
                        logging.info(
                            "Audit EDIT REQUIRED for: %s — Feedback: %s",
                            builder_state.payload.get("current_task", "<unknown>"),
                            auditor_state.feedback,
                        )
                        # Re-propose using the reviewer's correction.
                        builder_state.status = "working"
                        mailbox.write_builder(builder_state)
                        _execute_working_cycle(
                            builder_state,
                            mailbox,
                            auditor_feedback=auditor_state.feedback,
                        )
                        logging.info("Processed revision feedback.")

                    elif directive == "hold":
                        logging.info("Auditor issued HOLD. Remaining in awaiting_review.")
                        # Do nothing — keep polling.

                    else:
                        logging.warning(
                            "Unknown auditor directive: '%s'. Ignoring.", directive
                        )

            # =================================================================
            # Any other / stale status — recover to idle so the loop keeps
            # serving the live backlog rather than getting stuck or exiting.
            # =================================================================
            else:
                logging.warning(
                    "Unrecognised builder status: '%s'. Recovering to idle.", status
                )
                builder_state.status = "idle"
                builder_state.payload = {}
                mailbox.write_builder(builder_state)

        except Exception as exc:
            logging.error("Unhandled exception in builder loop: %s", exc, exc_info=True)
            # Do NOT terminate — keep the loop alive for resilience.
            time.sleep(1)

        # Main loop cadence
        time.sleep(1)


if __name__ == "__main__":
    main()
