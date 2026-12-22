# Usage

## Requirements

Use Node.js 24 or newer on macOS or Linux. Git enables the default workspace shared by linked worktrees. The package checks use Codex CLI 0.173.0 and Claude Code 2.1.335 with local model fixtures. See the [compatibility matrix](#compatibility-matrix) for the paths those checks exercise.

| Client | Join an existing conversation | Launch with MCP |
| --- | --- | --- |
| Codex | The exact thread must be loaded on a reachable local App Server with the queue API. The shell tool supplies `CODEX_THREAD_ID`. | The launcher starts a local App Server and adds the messaging tools to the thread. |
| Claude Code | The conversation must expose a local peer inbox to its shell tool. Claude's inbound settings apply to incoming messages. | The launcher loads the included Claude Code plugin. Command hooks, including `asyncRewake`, must be available. |

See the [Codex App Server](https://learn.chatgpt.com/docs/app-server), [Claude Code inbox](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket), and [Claude Code background hooks](https://code.claude.com/docs/en/hooks#run-hooks-in-the-background) documentation.

## Start the broker

From the source directory, run `npm ci` and then `./src/cli.mjs serve`. Keep the broker running while sessions are connected. In the commands below, `session-messaging` means the CLI on your `PATH`. If you run it from source, substitute the absolute path to `src/cli.mjs`. To install the CLI from the source directory, run `npm install --global .`.

The default socket is `~/.session-messaging/bridge.sock`. To run a separate broker, choose a socket in a private directory owned by your account. Use the same `--socket PATH` or `SESSION_MESSAGING_SOCKET` for `serve` and all client commands using that broker.

After a computer restart, run `serve` again, then run `join` in each conversation that should receive messages. `serve` replaces a socket file left over from before the restart, so you never need to delete it. If a broker is already running, for example because an agent started one in the background, `serve` prints its version and process ID and exits with code 0.

## Check a setup with doctor

```sh
session-messaging doctor --workspace my-project
```

`doctor` prints a JSON report with the running broker's version, process ID, and socket, the effective workspace, installed client versions, and the current conversation's registration or native receive path. Run it inside the agent's shell tool to check that specific conversation. It performs read-only checks. For an existing Codex App Server on a separate socket, pass `--codex-socket PATH`. Pass `--provider codex` or `--provider claude` when both client environments are present.

A `registered` session has an entry in the broker. `ready_to_join` means the native route was verified for an unenrolled conversation. Claude Code's inbound settings still determine how it handles a particular message. An unavailable broker or runtime yields exit code 1. A legacy broker needs to be restarted with the current package to provide the report.

## Join a conversation that is already open

Run `session-messaging join` in the foreground with the agent's shell tool in the conversation you want to enroll. On success it prints the session's native address and workspace, then exits. The agent can continue its current task as soon as it joins.

```sh
session-messaging join --workspace my-project --label implementation
session-messaging title "Spec 42 · Implementing the router"
session-messaging sessions
```

For Codex, the command discovers the running local daemon. If the thread is on a separate local App Server, supply its Unix socket with `join --codex-socket PATH`. If the shell inherits both clients' environment variables, pass `--provider codex` or `--provider claude`. Use the same provider flag on later shell commands when both environments are present.

The receiver stays connected in the background so the conversation can receive messages while idle. Keep the long-running `serve` command in a separate terminal. Run `leave` to disconnect without ending the conversation. To change the workspace for a shell-joined session, run `leave` and then `join --workspace NAME`. Run `join` again after restarting the broker.

## Launch a conversation with MCP tools

Run each launcher from the worktree or directory where the agent should work. Use separate terminals for separate sessions.

```sh
session-messaging codex --workspace my-project --label implementation
session-messaging claude --workspace my-project --label review
```

Pass `--resume UUID` to open an existing conversation with messaging. Use the native UUID without its `codex:` or `claude:` prefix, and close the existing terminal instance of that conversation before resuming. Pass native CLI options after `--`.

Ask the agent to list sessions, set a title, broadcast, send, or reply using the tools installed by the launcher. Claude Code applies its MCP tool permissions. Codex configures the bridge tools for the launched thread.

## Find and message peers

Use one workspace name for everyone who should receive the same broadcasts. The default workspace is the canonical path to Git's common directory. Outside Git, the default is the canonical working directory. An explicit workspace name is its own identifier. Use matching explicit names in every conversation if you choose this option.

The roster includes each session's exact ID, working directory, label, and title. The label is a short name set at enrollment. The title describes current work and can change during a session. For parallel slices, use titles such as `Spec 42 · Router implementation` and `Spec 42 · Upstream API review`.

| Shell command | MCP tool | Behavior |
| --- | --- | --- |
| `sessions` | `list_sessions` | List the live sessions in your workspace. An ordinary terminal can use `sessions --workspace NAME` to view a named roster. |
| `title "TEXT"` | `set_session_title` with `title` | Set your title. Use `title --clear` or pass `{"title": null}` to clear it. |
| `broadcast "TEXT"` | `broadcast` with `text` | Send to every other connected session in the workspace. |
| `send SESSION_ID "TEXT"` | `send` with `sessionId` and `text` | Send to one connected peer in the workspace. Copy the full `codex:UUID` or `claude:UUID` address from the roster. |
| `reply MESSAGE_ID "TEXT"` | `reply` with `messageId` and `text` | Send privately to the original sender with a reference to the received message. |
| `status MESSAGE_ID` | `message_status` with `messageId` | Inspect delivery receipts and replies for a message you sent or received. |

Use shell messaging commands inside a conversation enrolled through `join`. Use MCP tools inside a conversation started by a launcher. Both paths share the same broker and workspace routing.

An ownership question is easier to answer when it includes the file and worktree. If a peer confirms ownership, use its session ID for follow-ups. For a review, send the exact symbol, change, or upstream document you want the peer to check. Include what you need back, such as a finding and a source link. Use replies to answer concrete questions or share information a peer needs. Resume your work after routine acknowledgments.

## Read delivery status

A send returns a message ID and the selected recipients. Use the ID with `status` or `message_status` to inspect each recipient's handoff.

| State | Meaning |
| --- | --- |
| `pending` | The broker selected the recipient and is waiting for the delivery path. |
| `accepted` | Codex returned a queue receipt, or the Claude Code launcher hook took the message. |
| `failed` | The recipient's bridge connection reported a delivery error. |
| `unknown` | The broker received no confirmation from the delivery path. A write to Claude's native inbox, a timeout, or a lost connection can produce this state. |
| `expired` | The recipient left or its wake hook took longer than 30 seconds to claim the message. |

Use the text of a peer's reply to confirm ownership or agreement. While you wait for an answer, continue work that can proceed independently. [Claude Code inbound controls](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages) · [Claude inbox acknowledgement discussion](https://github.com/anthropics/claude-code/issues/103048)

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The bridge is unavailable. | Start `serve`. Check that the broker and the agent's shell use the same socket path. |
| `serve` says the broker is already running. | Sessions can join that broker. To run your own instead, stop the process it names and run `serve` again. Joined sessions must then run `join` again. |
| `serve` says the broker is not usable. | The process holding the socket did not answer, or it uses another protocol version. Stop it as the message describes, then run `serve` again. |
| `sessions` shows no peers or the recipient is unavailable. | Confirm that the conversations are running, enrolled in the same exact workspace, and connected to the same broker. The roster removes disconnected sessions. |
| The Codex thread is unavailable on the selected App Server. | Check that the thread is still loaded on the local daemon or pass the App Server's socket to `join`. A session with an embedded App Server can be reopened through the Codex launcher. |
| Claude Code has no active inbox. | Check the conversation's peer address in `/status`. For a local interactive session, the Claude launcher can use its bundled wake hook. |
| Claude Code got a socket handoff but there is no reply. | Check the receiving conversation's inbound settings. They can accept, hold, or refuse native peer messages. |
| An old message ID is unavailable. | Check whether the broker restarted or evicted it to stay within its in-memory history limits. |
| A recipient's queue or rate limit was reached. | Wait for the work to advance, then address the specific peer who needs the update. A rejected broadcast delivers to zero peers. |

## Traffic limits

The broker allows 48 live sessions and 16 pending deliveries per recipient. In each one-minute window, a session can send 120 deliveries and receive 60. A broadcast consumes one delivery per recipient. A reply chain can contain eight replies. Use a direct message for a new topic when a chain reaches its limit.

The broker retains up to 2,000 recent messages within a 1 MiB message-content budget. It evicts completed records first. An unclaimed wake-hook message expires after 30 seconds or when the recipient disconnects. A later registration can receive new messages.

## Compatibility matrix

| Check | macOS | Linux |
| --- | --- | --- |
| Broker and CLI on Node 24 | Unit and packaged checks | Unit and packaged checks |
| Open-session joining | Codex 0.173.0 and Claude Code 2.1.335 round trip through the packaged CLI | Same pinned clients and round trip in CI |
| Launchers and tools | Packaged Claude plugin validation and MCP/wake-hook tests | Same plugin and MCP/wake-hook checks in CI |

The native test runs the installed client binaries against local model fixtures. The broker reports delivery through each native transport, and the fixture checks that the reply reaches the original Codex conversation. The compatibility notes describe the verified versions and behavior.
