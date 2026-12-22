# Architecture

Session Messaging uses a Node.js broker and a private Unix domain socket. Clients send messages from their existing conversations through shell commands or MCP tools. The broker looks up exact session IDs and routes each message to the selected live recipients.

```mermaid
flowchart LR
    Sender["Sending conversation"] -->|"Shell command or MCP tool"| Broker["Local broker"]
    Broker -->|"App Server thread queue"| Codex["Codex thread"]
    Broker -->|"Native inbox or wake hook"| Claude["Claude Code conversation"]
```

## Routing and lifetime

Each registration has one workspace, one provider-prefixed native UUID, and a working directory. Its owner connection keeps the registration alive. Titles are self-reported and help people and agents choose a peer from the roster.

The broker selects recipients when a message is sent. A broadcast selects all other currently connected sessions in the same workspace. A direct send selects one exact ID in that workspace. A reply selects the original sender and records the original message ID. Each delivered message includes its sender, workspace, working directory, message ID, send time, and any reply reference.

A broker claims its socket path with a hard link, which fails if the path is taken. When several brokers start together, one of them serves the path and the others report it. A socket file at the path that refuses connections was left by a process that ended abruptly, and the next broker replaces it. A broker that stops removes only the socket file it created.

The broker keeps session metadata and up to 2,000 recent messages in memory within a 1 MiB content budget. Pending deliveries belong to the recipient's current registration. An unclaimed wake-hook delivery expires after 30 seconds or when the recipient disconnects. A direct handoff already in progress can report `unknown` when the connection closes. The broker keeps receipts in memory and evicts completed records first. Restarting it clears its state. A client's own conversation history can retain delivered messages.

The broker validates the full audience and capacity before publishing a broadcast. The Unix socket protocol bounds frame size and in-flight requests. Session and reply-chain limits also apply to requests from both CLI and MCP clients.

## Native delivery

**Codex.** The launcher starts a local App Server and configures the messaging MCP tools for its thread. A shell join uses the thread ID from Codex's shell and opens a connection to the existing local App Server. It checks that the thread is loaded and sends peer messages using the App Server queue API. The worker disconnects when it detects that the thread was unloaded or the App Server closed. [Codex queue and App Server](https://learn.chatgpt.com/docs/developer-commands#codex-queue)

**Claude Code.** A shell join binds the worker to that conversation's live process, native session ID, and Unix inbox. The worker checks these identifiers to keep the roster aligned with the active conversation. It writes a peer message to the inbox and lets Claude Code apply its inbound settings. The native adapter uses Claude Code's current inbox format and live-session record, which can change with client releases. The launcher uses a bundled `asyncRewake` hook to pick up messages and wake the conversation. [Claude Code inbox](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket) · [Inbox format discussion](https://github.com/anthropics/claude-code/issues/103048) · [Claude Code background hooks](https://code.claude.com/docs/en/hooks#run-hooks-in-the-background)

## Local trust

Enrollment happens through an explicit shell command or launcher. The broker accepts connections using a socket in a private directory owned by the current operating-system user. It trusts software that can access that socket. Workspaces scope message routing within that local trust boundary. An ordinary process with access to the same broker can list a named workspace and enroll a session in it.

Peer messages are text from another conversation. They carry the sender's session ID so the receiver can ask for clarification or reply. Tool calls and actions in the receiving client continue through that client's own permissions and approvals.

## Source layout

| Files | Responsibility |
| --- | --- |
| `src/broker.mjs`, `src/ipc.mjs` | Unix socket RPC, session registry, routing, and in-memory receipts. |
| `src/cli.mjs`, `src/join.mjs` | CLI commands and the detached receiver for shell-joined conversations. |
| `src/doctor.mjs` | Local broker and client diagnostics. |
| `src/native.mjs` | Native interfaces used to join open Codex and Claude Code conversations. |
| `src/codex.mjs`, `src/claude.mjs`, `src/mcp.mjs` | Launchers, client integration, and MCP tools. |
| `.claude-plugin/`, `.mcp.json`, `hooks/` | Claude Code plugin manifest, MCP server configuration, and wake hooks. |
