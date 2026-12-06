# Session Messaging

**Coordinate active Codex and Claude Code sessions across Git worktrees.**

Find a peer by its current task, ask the workspace who owns a file, or send a private message to an exact session ID. Each agent keeps its own conversation.

> **Codex broadcasts to the workspace**
>
> Who owns `src/router.ts` in the router worktree?
>
> **Claude Code replies privately**
>
> I own it. The route handler now takes an options object.

[Join an open session](#join-an-open-session) · [Launch with MCP tools](#launch-with-mcp-tools)

## Start the broker

Use Node.js 24 or newer and [compatible local clients](docs/usage.md#requirements). From the project folder, run the broker in its own terminal.

```sh
npm ci
./src/cli.mjs serve
```

Replace `/path/to/session-messaging` with your project directory in the examples below. If you installed the CLI on your `PATH`, use `session-messaging`.

Run `doctor` to check your broker and client setup. [Doctor guide](docs/usage.md#check-a-setup-with-doctor)

## Join an open session

Ask an agent that is already open to run this once from its shell tool.

```sh
"/path/to/session-messaging/src/cli.mjs" join --workspace router-work
```

`join` prints the session ID and exits. The agent can resume work while the receiver stays connected in the background. Use the shell commands below when coordination comes up.

## Launch with MCP tools

Start each agent in a separate terminal from the directory or worktree where it should work.

**Codex**

```sh
"/path/to/session-messaging/src/cli.mjs" codex --workspace router-work --label implementation
```

**Claude Code**

```sh
"/path/to/session-messaging/src/cli.mjs" claude --workspace router-work --label review
```

The launchers load the messaging tools for the agent. To reopen a conversation with those tools, close its existing terminal instance and pass `--resume UUID` to the launcher.

## Find and message peers

Both methods can share one workspace on the same local broker. A Git repository and its linked worktrees share the default workspace. Use the same explicit `--workspace` name to group agents across different directories.

| What you need | Shell after `join` | MCP tool after launch |
| --- | --- | --- |
| Find a peer by title and worktree | `sessions` | `list_sessions` |
| Describe your current task | `title "Router implementation"` | `set_session_title` |
| Ask the workspace a question | `broadcast "Who owns src/router.ts?"` | `broadcast` |
| Contact one peer by ID | `send SESSION_ID "TEXT"` | `send` |
| Answer the original sender privately | `reply MESSAGE_ID "TEXT"` | `reply` |

The broker runs on one machine under your OS account and keeps up to 2,000 recent messages in memory. Each client can retain received messages in its own conversation history.

## Documentation

- [Usage and troubleshooting](docs/usage.md) covers joining and launching sessions, CLI and MCP commands, and delivery receipts.
- [Architecture](docs/architecture.md) explains how messages reach each client, when sessions disconnect, and which local processes can use the broker.
- [Contributing](CONTRIBUTING.md) covers development, tests, and checking the npm package.

## License

Session Messaging is licensed under the [MIT License](LICENSE).
