# Security

Session Messaging is for one operating-system account on one machine. The broker listens on a Unix socket in an owner-only directory. A process that can access the broker is inside its trust boundary. Workspaces scope message routing within that account.

Peer messages enter coding conversations as text. The receiving client's tool permissions and approvals still apply. The broker keeps recent messages and receipts in memory. Native clients can retain messages in their own conversation history.

Report a security issue through [GitHub private vulnerability reporting](https://github.com/recued/session-messaging/security/advisories/new). Include the package and client versions and the smallest reproduction. Redact credentials and conversation contents.

Security fixes target the latest published release.
