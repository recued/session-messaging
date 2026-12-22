# Session Messaging

**Let your open Codex and Claude Code sessions ask each other.**

When several coding agents work on the same project, one of them often needs something that only another one knows. The code shows what changed. The session that changed it also knows why, and what comes next. Session Messaging finds that session, asks it, and brings back the answer, so you don't have to carry text from one window to the other.

> **Codex asks the session that edited `src/router.ts`**
>
> Does the route handler still take three arguments?
>
> **Claude Code answers**
>
> No, it now takes an options object. The change is in the feature worktree.

## Why not just use Claude Code's own messages?

Claude Code can already [message your other Claude Code sessions](https://code.claude.com/docs/en/cross-session-messaging). That is enough if you only use Claude Code and know which session to ask.

| | Claude Code's own messages | Session Messaging |
| --- | --- | --- |
| Sessions it reaches | Claude Code | Claude Code and Codex, in both directions |
| How to find the right one | By name, folder, and state | Also by a file, a commit, or a topic that it worked on |
| Unanswered questions | Not tracked | Listed, and with the hooks shown again after a compaction |
| Other computers and the cloud | Yes, with Remote Control | No |

**Asking the right session saves usage.** Every message is a prompt for the session that gets it, and it wakes a session that is idle. If you know which one to ask, one message is enough, and the others can go on with their work. The search itself uses no model: `who` only reads the logs on your computer.

**It usually finds the right one.** In a test on one project, the right session came first for all 66 commits, for 60 of 66 files, and for 49 of 63 topics. [How this was tested](docs/architecture.md#finding-who-worked-on-something)

You can use both. The [hooks](docs/usage.md#hooks) add the open Codex sessions to Claude's own list and tell Claude how to find the right session.

## Set up

There is no server to start, and sessions don't have to join anything.

You need Node.js 22 or newer on macOS or Linux, and [a recent version of Codex, Claude Code, or both](docs/usage.md#requirements).

```sh
npm install --global session-messaging
```

Open a few sessions as usual, and list them from the project folder:

```sh
session-messaging sessions
```

```text
~/dev/shop: 3 open sessions
3f2a9c1b  Claude Code  busy  shop/web  Router implementation
77d0e4aa  Claude Code  idle  shop      Release notes
e2fe8d97  Codex        busy  shop      Plan the release
```

To find out which one to ask, name a file, a commit, or a topic:

```sh
session-messaging who src/router.ts
```

```text
3f2a9c1b  Claude Code  Router implementation  edited it 12 minutes ago
e2fe8d97  Codex        Plan the release       read it 26 hours ago
Ask with: session-messaging send 3f2a9c1b 'TEXT' --ask
```

Your agents run the same commands from their shell tool. Tell them about it once in `AGENTS.md` or `CLAUDE.md`:

```text
To find the open session that worked on something, or to write to one, run session-messaging --help.
```

The first time, Codex and Claude Code ask whether they may run it. [How to allow it for good](docs/usage.md#permissions-and-sandboxes)

## Commands

| What you need | Command |
| --- | --- |
| See the open sessions | `sessions` |
| Find out which session to ask | `who PATH`, `who COMMIT`, or `who WORDS` |
| Write to one session | `send SESSION 'TEXT'` |
| Write to every busy session in the project | `broadcast 'TEXT'` |
| Ask something that stays open until it is answered | `send SESSION 'TEXT' --ask` |
| Answer a message | `reply MESSAGE_ID 'TEXT'` |
| See the questions waiting for this session | `inbox` |
| Say what this session is working on | `title 'TEXT'` |

Every message names its sender and includes the command that answers it.

## Worth knowing

- **Claude Code can hold a message for your approval.** It does this when the receiving session bypasses permission prompts. The sender sees `held`. [How to change it](docs/usage.md#approval-in-claude-code)
- **A compaction or a restart can make a session forget a question.** `session-messaging hooks install` shows open questions again. In Claude Code, it also adds the open Codex sessions to Claude's own list of sessions. [What the hooks do](docs/usage.md#hooks)
- **There is no server, and this tool does not save messages.** A message becomes part of the receiving conversation, so that client logs it and sends it to its model provider like everything else in the conversation. [Security](SECURITY.md)

## Documentation

- [Usage and troubleshooting](docs/usage.md)
- [Architecture](docs/architecture.md)
- [Security](SECURITY.md)
- [Contributing](CONTRIBUTING.md)

## License

Session Messaging is licensed under the [MIT License](LICENSE).
