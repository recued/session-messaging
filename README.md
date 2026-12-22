# Session Messaging

**Messages between the Codex and Claude Code sessions that are open on your computer.**

See what each session is working on, ask the project who owns a file, or write to one session. There is nothing to start and nothing to join, so a computer restart has nothing to break.

> **Codex asks the project**
>
> Who owns `src/router.ts`?
>
> **Claude Code replies privately**
>
> I do, in the feature worktree. The route handler now takes an options object.

## Set up

Use Node.js 24 or newer on macOS or Linux with [Codex, Claude Code, or both](docs/usage.md#requirements). From the project folder, install the command and list your open sessions.

```sh
npm install --global .
session-messaging sessions
```

```text
~/dev/shop: 3 open sessions
3f2a9c1b  Claude Code  busy  shop/web  Router implementation
77d0e4aa  Claude Code  idle  shop      Release notes
e2fe8d97  Codex        busy  shop      Plan the release (this session)
```

To run it from source instead, use `npm ci` and `./src/cli.mjs`.

Your agents run the same command from their shell tool. Tell them about it once in `AGENTS.md` or `CLAUDE.md`:

```text
To see or message the other open sessions in this project, run session-messaging --help.
```

## Commands

| What you need | Command |
| --- | --- |
| See who is working on what | `sessions` |
| Write to one session | `send SESSION "TEXT"` |
| Write to every busy session in the project | `broadcast "TEXT"` |
| Ask something that stays open until it is answered | `send SESSION "TEXT" --ask` |
| Answer a message | `reply MESSAGE_ID "TEXT"` |
| See the questions waiting for this session | `inbox` |
| Say what this session is working on | `title "TEXT"` |

Every message names its sender and includes the command that answers it.

## Worth knowing

- **Claude Code can hold a message for your approval.** It does this when the receiving session bypasses permission prompts. The sender sees `held`. [How to change it](docs/usage.md#approval-in-claude-code)
- **A compaction or a restart can make a session forget a question.** `session-messaging hooks install` shows open questions again. [How the hook works](docs/usage.md#questions)
- **Messages are not saved by this tool.** They live in the conversation logs that Codex and Claude Code keep anyway.

## Documentation

- [Usage and troubleshooting](docs/usage.md)
- [Architecture](docs/architecture.md)
- [Contributing](CONTRIBUTING.md)

## License

Session Messaging is licensed under the [MIT License](LICENSE).
