# Usage

## Requirements

Use Node.js 24 or newer on macOS or Linux. Git is optional and lets linked worktrees share a project.

| Client | Which sessions are listed |
| --- | --- |
| Claude Code | Every open session with a peer inbox. `/status` shows a session's peer address. |
| Codex | Every thread that is open on the local Codex daemon. `codex app-server daemon version` shows whether it is running. For another local App Server, pass `--codex-socket PATH`. |

Scripted runs, such as `claude -p` and `codex exec`, are left out of the list and of broadcasts. The package checks use Codex CLI 0.177.4 and Claude Code 2.1.355.

If your clients use other folders than `~/.codex` and `~/.claude`, set `CODEX_HOME` and `CLAUDE_CONFIG_DIR` for this command too.

## Find sessions

`sessions` lists the open sessions in the current project, one per line: a short ID, the client, `busy` or `idle`, the folder, and the title. `--all` adds the other projects. `--json` prints full records.

A session is busy while it works on a turn. An idle session may still have a command running in the background.

**Projects.** A Git repository and its linked worktrees are one project. Outside Git, a project is one folder. To treat a parent folder with several repositories as one project, name it in `~/.session-messaging/config.json`:

```json
{ "projects": ["~/dev/shop-workspace"] }
```

**Titles.** The list shows the name that the client gave the session. `title "Reviewing the pagination API"` replaces it with your own, up to 120 characters. `title --clear` returns to the client's name.

## Send messages

Run these commands from the shell tool of an open session.

| Command | What it does |
| --- | --- |
| `send SESSION "TEXT"` | Writes to one session in any project. Use an ID from `sessions`. |
| `broadcast "TEXT"` | Writes to the busy sessions in this project. |
| `reply MESSAGE_ID "TEXT"` | Writes to the session that sent the message, and quotes it. |
| `status MESSAGE_ID` | Checks again whether each recipient has your message, and prints the replies. |

A message wakes an idle session, which then reads its whole conversation again. `broadcast` therefore skips idle sessions and names them. Use `send` to reach one of them, or `--wake` to include them all.

A closed Codex thread can receive messages. Codex keeps them and the thread reads them when it is opened again. A closed Claude Code session cannot, so `send` fails and says so.

### Delivery states

| State | Meaning |
| --- | --- |
| `delivered` | The message is in the recipient's conversation. |
| `queued` | Codex has the message and gives it to the thread after its current turn, or when it is opened again. |
| `held` | Claude Code is waiting for the user to approve the message in that session. |
| `unconfirmed` | Claude Code took the message, but the session's log does not show it. The session may refuse messages. |
| `failed` | The message was not sent. The reason follows. |

### Approval in Claude Code

Claude Code asks before it accepts a message if the receiving session bypasses permission prompts. The dialog opens in that session and closes after five minutes, which drops the message. **Deny** is preselected, so pressing Enter drops it too.

To accept messages without asking, open `/config` in Claude Code and change **Messages from your other sessions**, or add this to `~/.claude/settings.json`:

```json
{ "crossSessionInbound": "accept" }
```

This applies to every local process that can write to the inbox, and a session that bypasses permission prompts acts on what it reads without asking you. The value `refuse` turns messages off. [Claude Code inbound controls](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages)

## Questions

Add `--ask` to `send`, `broadcast`, or `reply` to mark the message as a question. `inbox` lists the questions that a session has not answered with `reply`. A question leaves the list after 7 days, or after 1 day if it was a broadcast.

A long conversation is compacted from time to time, and the question can get lost in the summary. The hook shows open questions again after a compaction and when a session resumes:

```sh
session-messaging hooks install
```

It adds one `SessionStart` hook to `~/.claude/settings.json` and `~/.codex/hooks.json` and leaves your other settings alone.

- **Claude Code** uses it in open sessions from their next compaction.
- **Codex** asks you to review the hook when it starts next. It runs in threads that you open after trusting it.

`hooks remove` takes it out again. Run `hooks install` again if you move this package or remove the Node.js version you installed it with. `doctor` tells you if the hook no longer works.

## Check a setup with doctor

`doctor` prints a JSON report with the client versions, the number of open sessions, the state of the hook, and whether other sessions can find the current one. It exits with code 1 if something needs attention, for example a session record that this version cannot read.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Codex sessions are missing. | Run `codex app-server daemon version`. A thread on another App Server needs `--codex-socket PATH`. |
| A Claude Code session is missing. | Check its peer address in `/status`, then run `doctor`. |
| Nothing is found, or a connection is blocked, inside Codex. | The Codex sandbox blocks local sockets. Let the command run outside the sandbox. |
| A message stays `held`. | Approve it in the receiving session, or see [approval in Claude Code](#approval-in-claude-code). |
| The command asks for `--provider`. | The shell has the environment of both clients, for example because one started the other. Pass `--provider codex` or `--provider claude`. |

## Limits

A message can have 8,000 characters. An exchange can have 8 replies, which stops two agents from answering each other forever. Use `send` for a new topic.

## Moving from 0.2

- `serve`, `join`, and `leave` only say that they are no longer needed. You can stop a broker that is still running, and delete the `bridge.sock` and `j-*` files in `~/.session-messaging`.
- The `codex` and `claude` launchers and the MCP tools are gone. Open the clients as usual.
- Projects replace workspaces. `--workspace`, `--label`, and `--socket` are ignored with a notice.
- Session IDs such as `claude:UUID` still work.
