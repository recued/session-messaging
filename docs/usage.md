# Usage

## Requirements

Use Node.js 22 or newer on macOS or Linux. Git is optional and lets linked worktrees share a project.

| Client | Version | Which sessions are listed |
| --- | --- | --- |
| Claude Code | 2.1.248 or newer | Every open session with a peer inbox. `/status` shows a session's peer address. |
| Codex | 0.157.0 or newer | Every session on the local Codex daemon, which the Codex CLI starts by itself. For another local App Server, pass `--codex-socket PATH`. |

Scripted runs, such as `claude -p` and `codex exec`, are left out of the list and of broadcasts. All sessions have to run on the same computer and under the same user account. A container counts as another computer.

If your clients use other folders than `~/.codex` and `~/.claude`, set `CODEX_HOME` and `CLAUDE_CONFIG_DIR` for this command too.

## Permissions and sandboxes

An agent runs `session-messaging` through its shell tool, so the client's permissions apply. These settings let your sessions message each other without asking you each time.

**Codex** blocks local connections in its sandbox and asks before it runs a command outside it. If it offers **Yes, and don't ask again for commands that start with `session-messaging`**, choose that. To allow it ahead of time, add this line to `~/.codex/rules/default.rules` and restart Codex. [Codex rules](https://learn.chatgpt.com/docs/agent-configuration/rules)

```python
prefix_rule(pattern = ["session-messaging"], decision = "allow")
```

**Claude Code** needs a permission rule in `~/.claude/settings.json`. The `sandbox` part only matters if you turned the sandbox on. [Claude Code permissions](https://code.claude.com/docs/en/permissions)

```json
{
  "permissions": { "allow": ["Bash(session-messaging *)"] },
  "sandbox": { "excludedCommands": ["session-messaging *"] }
}
```

With its sandbox on, Claude Code can keep a message with backticks inside the sandbox. Claude can then retry the command outside it, and the permission rule covers that retry.

The rules of both clients match a plain `session-messaging` command. They do not match a pipe, a redirection, or a source checkout that is run by its path. The Codex rule also does not match text with an escaped apostrophe, such as `'don'\''t'`.

## Find sessions

`sessions` lists the open sessions in the current project, one per line: a short ID, the client, `busy` or `idle`, the folder, and the title. `--all` adds the other projects. `--json` prints full records.

A session is busy while it works on a turn. An idle session may still have a command running in the background.

**Projects.** A Git repository and its linked worktrees are one project. Outside Git, a project is one folder. To treat a parent folder with several repositories as one project, name it in `~/.session-messaging/config.json`:

```json
{ "projects": ["~/dev/shop-workspace"] }
```

**Titles.** The list shows the name that the client gave the session. `title 'Reviewing the pagination API'` replaces it with your own, up to 120 characters. `title --clear` returns to the client's name.

### Find the right session

`who` names the open sessions that worked on something, so that you can ask one of them and leave the others alone. The last line is the command that asks the first one.

```sh
session-messaging who src/router.ts
```

```text
3f2a9c1b  Claude Code  Router implementation  edited it 12 minutes ago
e2fe8d97  Codex        Plan the release       read it 26 hours ago
Ask with: session-messaging send 3f2a9c1b 'TEXT' --ask
```

| What you have | Example | What counts |
| --- | --- | --- |
| Files or folders | `who src/router.ts` | Edits, reads, and commands that name them, in any worktree. |
| A commit | `who 1a2b3c4`, `who HEAD` | The command that made the commit. If no open session ran it, earlier work on the files in the commit. |
| A topic | `who release notes` | Prompts, answers, and commands that contain all the words. |

The order is an estimate from how often and how recently each session worked on it. `who` reads this from the conversation logs, including those of subagents. It cannot see a file that a script changed without the command naming it.

It searches the open sessions in the current project and says so if none of them worked on it. `--all` adds the other projects.

## Send messages

Run these commands from the shell tool of an open session.

| Command | What it does |
| --- | --- |
| `send SESSION 'TEXT'` | Writes to one session in any project. Use an ID from `sessions`. |
| `broadcast 'TEXT'` | Writes to the busy sessions in this project. |
| `reply MESSAGE_ID 'TEXT'` | Writes to the session that sent the message, and quotes it. |
| `status MESSAGE_ID` | Checks again whether each recipient has your message, and prints the replies. |

Put the text in single quotes. In double quotes, the shell runs what is between backticks and replaces words that start with `$`. Text with neither of those can go in double quotes, which is easier if it has an apostrophe. For longer text, `-` reads the message from standard input:

```sh
session-messaging send 3f2a9c1b - < notes.md
```

The [permission settings](#permissions-and-sandboxes) do not cover a redirection, so expect the client to ask before it runs that command.

A message wakes an idle session, which then reads its whole conversation again. `broadcast` therefore skips idle sessions and names them. Use `send` to reach one of them, or `--wake` to include them all.

A closed Codex session can receive messages. Codex keeps them, and the session reads them when it is opened again. A closed Claude Code session cannot, so `send` fails and says so.

### Delivery states

| State | Meaning |
| --- | --- |
| `delivered` | The message is in the recipient's conversation. |
| `queued` | Codex has the message and gives it to the session after its current turn, or when it is opened again. |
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

A long conversation is compacted from time to time, and the question can get lost in the summary. The [hooks](#hooks) show open questions again.

## Hooks

```sh
session-messaging hooks install
```

This adds hooks to `~/.claude/settings.json` and `~/.codex/hooks.json` and leaves your other settings alone.

| Client | When | What the hook adds to the conversation |
| --- | --- | --- |
| Both | A session resumes, or the client compacts it. | The questions that the session has not answered. |
| Claude Code | Claude looks at its own list of sessions with `ListAgents`. | The open Codex sessions in the project, which that list leaves out, and how to find the right session with `who`. |

- **Claude Code** uses them in open sessions without a restart.
- **Codex** asks you to review its hook when it starts next, and again whenever the hook changes. It runs in sessions that you open after trusting it. In a session that is already open, `/hooks` can still show the hook from before the change.

`hooks remove` takes them out again. Without the package, they do nothing. Run `hooks install` again if you move this package or remove the Node.js version you installed it with. `doctor` tells you if a hook is missing or no longer works.

## Check a setup with doctor

`doctor` prints a JSON report with the client versions, the number of open sessions, the state of the hooks, and whether other sessions can find the current one. It exits with code 1 if something needs attention, for example a session record that this version cannot read.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Codex sessions are missing. | Update Codex, then see whether `codex app-server daemon version` shows a running daemon. Sessions that run on another App Server need `--codex-socket PATH`. |
| A Claude Code session is missing. | Update Claude Code and reopen the session. `/status` shows its peer address, or why it has none. |
| The sandbox blocks the connection. | See [permissions and sandboxes](#permissions-and-sandboxes). |
| The client asks every time. | See [permissions and sandboxes](#permissions-and-sandboxes). |
| A message stays `held`. | Approve it in the receiving session, or see [approval in Claude Code](#approval-in-claude-code). |
| The command asks for `--provider`. | The shell has the environment of both clients, for example because one started the other. Pass `--provider codex` or `--provider claude`. |

## Limits

A message can have 8,000 characters. An exchange can have 8 replies, which stops two agents from answering each other forever. Use `send` for a new topic.

## Update or uninstall

`npm install --global session-messaging@latest` updates the command. If you use the hooks, run `session-messaging hooks install` afterwards, because a new version can add one.

To uninstall, remove the hooks first:

```sh
session-messaging hooks remove
npm uninstall --global session-messaging
```

Your titles and `config.json` stay in `~/.session-messaging`. You can delete that folder.

## Moving from 0.2

- `serve`, `join`, and `leave` only say that they are no longer needed. You can stop a broker that is still running, and delete the `bridge.sock` and `j-*` files in `~/.session-messaging`.
- The `codex` and `claude` launchers and the MCP tools are gone. Open the clients as usual.
- Projects replace workspaces. `--workspace`, `--label`, and `--socket` are ignored with a notice.
- Session IDs such as `claude:UUID` still work.
