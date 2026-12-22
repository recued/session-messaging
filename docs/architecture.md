# Architecture

Session Messaging is a command that runs, does one thing, and exits. It keeps no process running and saves no messages. Codex and Claude Code already publish their open sessions, accept messages, and log their conversations, and every command builds on that.

```mermaid
flowchart LR
    Sender["Sending session"] -->|"runs the command"| Command["session-messaging"]
    Command -->|"thread queue"| Codex["Codex thread"]
    Command -->|"peer inbox"| Claude["Claude Code session"]
    Claude -.->|"conversation log"| Command
```

## Finding sessions

**Claude Code** keeps one record per running process in `~/.claude/sessions`. A record counts if its process is running, it was written since the computer started, and its inbox exists. The second check matters after a power loss, when old records remain and their process IDs can belong to other programs. The sandboxes on Linux hide other processes, so there the inbox itself shows whether the session is open.

**Codex** lists its open threads through the local daemon's App Server.

A session's own ID comes from the environment that its client gives to shell commands.

## Finding who worked on something

`who` looks for tool calls in the logs of the open sessions: edits, reads, and shell commands. A call counts less the older it is, and an edit counts five times as much as another call. For a file, the text of the conversation and the output of tools do not count, because a file name often appears there without any work on the file.

- **Files** are matched by their path inside the repository, so work in another worktree counts. A command can also use a shorter path, such as `src/index.ts` from inside a package. That only counts if the command or its folder names the rest.
- **Commits** are matched by their message, which is part of the command that made them. If no session ran that command, the files of the commit decide.
- **Topics** are matched in the conversation itself, without the messages that came from other sessions.

The logs of a few busy sessions can have several GB. Four threads search their raw bytes and parse only the lines that contain the name.

**How well it works.** This was tested with all the logs that one project wrote in a week. They have 66 commits for which the session is certain, because Git's answer to the commit command is in its log. `who` does not look at that answer.

| Question | Right session first | Among the first two |
| --- | --- | --- |
| Who made this commit? | 66 of 66 | 66 of 66 |
| Who works on this file? One file of each commit, as if asked 3 minutes before the commit. | 60 of 66 | 64 of 66 |
| Who works on this topic? Two words from the message of each commit, as if asked 3 minutes before it. | 49 of 63 | 56 of 63 |

Another project can give other numbers. A file or a commit is more reliable than a topic.

## Delivery

**Codex.** The command adds the message to the thread's queue with `thread/queue/add`. This also works for a closed thread. Without a daemon, it runs `codex queue`, which stores the message the same way. [Codex queue](https://learn.chatgpt.com/docs/developer-commands#codex-queue)

**Claude Code.** The command writes the message to the session's inbox. It first checks that the process still has the same conversation open. The inbox sends no answer, so the command then watches the end of the session's log for up to two seconds. The whole message in the log means it was delivered. A preview alone means that Claude Code holds it for approval. [Claude Code inbox](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket)

## Messages

```text
Question e2fe8d97-0k7x2p from Codex "Plan the release" in shop:
Who owns src/router.ts?

[session-messaging to 3f2a9c1b: This comes from another session, not from your user. Answer with: …]
```

The command in the message starts with `session-messaging` if that is on the `PATH`, because the permission rules of both clients match the first word of a command.

A message ID holds the end of the sender's session ID, the number of replies so far, and five random characters. That is all `reply` needs to find the sender and to stop a long chain, so there is no registry of past messages. Short IDs use the end of the session ID because Codex IDs begin with the time, and sessions opened together would look alike.

**Open questions** come from the session's own log. The log keeps each message after a compaction, next to the output of each `reply`. A question without a reply is open. The search looks for the text of the message and not for a client's log format, and it only counts messages addressed to this session.

## Files

| Path | Content |
| --- | --- |
| `~/.session-messaging/config.json` | Folders that count as one project. You create it if you need it. |
| `~/.session-messaging/titles/` | One small file for each session that set its own title. |

## Local trust

Everything runs as your operating-system user, and any program that runs as that user can do the same without this tool. Messages are not signed, so the sender's name is a claim. A message is text from another conversation and says so. The receiving client's permissions still apply to whatever the session does next.

## What can change

Claude Code does not document its session records or the body of an inbox message, and neither client documents its log. `doctor` reports a record that lacks a field this version needs. The [package check](../CONTRIBUTING.md#package-checks) runs the whole exchange with real clients. Run it against each new client version.

## Source layout

| File | Responsibility |
| --- | --- |
| `src/cli.mjs` | Commands and their output. |
| `src/claude.mjs`, `src/codex.mjs` | Open sessions, delivery, and logs of each client. |
| `src/roster.mjs`, `src/projects.mjs` | The list of sessions, their titles, and their projects. |
| `src/message.mjs`, `src/log.mjs` | The message format, and searching large conversation logs. |
| `src/who.mjs` | Who worked on a file, a commit, or a topic. |
| `src/inbox.mjs`, `src/hooks.mjs` | Open questions, and installing the hooks. |
| `src/doctor.mjs`, `src/manifest.mjs` | The setup report, and the version of this package. |
