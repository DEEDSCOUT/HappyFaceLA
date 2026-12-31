"""Retired auditor. Drafts always require human review."""


def MailboxProtocol():
    raise SystemExit("Auditor retired. Automatic signoff and workspace changes are disabled.")


def main():
    # The offline manual-review contract may supply a read-only mailbox.
    MailboxProtocol().read_builder()
    raise SystemExit(0)


if __name__ == "__main__":
    main()
