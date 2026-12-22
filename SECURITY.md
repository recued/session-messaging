# Security

Session Messaging is for one operating-system account on one computer. It has no server and opens no port. It reads the session lists and conversation logs of Codex and Claude Code, and writes to the local queue and inbox of each client. Any program that runs as the same user can already do this.

`who` searches the logs of your other open sessions. It prints which session worked on something and when, and no other content of those logs.

Peer messages enter coding conversations as text. They are not signed, so the sender's name is a claim. The receiving client's tool permissions and approvals still apply. Claude Code can hold or refuse messages from other sessions. [Approval in Claude Code](docs/usage.md#approval-in-claude-code)

This tool does not save messages. A message becomes part of the recipient's conversation, so that client logs it and sends it to its model provider. When Codex writes to Claude Code, the text therefore reaches the providers of both.

Report a security issue through [GitHub private vulnerability reporting](https://github.com/recued/session-messaging/security/advisories/new). Include the package and client versions and the smallest reproduction. Redact credentials and conversation contents.

Security fixes target the latest published release.
