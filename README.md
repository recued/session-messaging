# Session Messaging

**Messages between the Codex and Claude Code sessions that are open on your computer.**

Find the session that worked on a file, ask it a question, and get the answer back. There is nothing to start and nothing to join, so a computer restart has nothing to break.

> **Codex asks the session that edited `src/router.ts`**
>
> Does the route handler still take three arguments?
>
> **Claude Code answers**
>
> No, it now takes an options object. The change is in the feature worktree.

## Set up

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
