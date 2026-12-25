# Changelog

## Unreleased

- Search a log while its client is writing to it. `status` and the other commands that read logs could end with `The value of "size" is out of range`.

## 0.4.1

- End quietly when a reader such as `head` closes the output early. It used to print a Node.js error.
- Explain in the README what this tool adds to Claude Code's own messages, and how well `who` finds the right session.

## 0.4.0

The list of sessions does not show which one to ask. `who` finds the one that worked on a file, a commit, or a topic.

### Before you update

- 0.3.0 was not published. If you use 0.2.0-beta.1, its list below applies to you too.
- If you use the hook of 0.3.0, run `session-messaging hooks install` after the update. Claude Code gets a second one, and `doctor` tells you while it is missing.

### Changes

- Add `who`. It reads from the conversation logs which open sessions worked on something and when, and prints the command that asks the first one.
- When Claude looks at its own list of sessions, add the open Codex sessions and how to find the right one.
- Stay silent when the hook runs in a shell that has the environment of both clients. It used to print an error.

## 0.3.0

Sessions no longer connect to a broker, so nothing has to be started or joined again after a computer restart.

### Before you update

- `serve`, `join`, and `leave` do nothing any more. Stop a broker that is still running.
- The `codex` and `claude` launchers, the MCP tools, and the Claude Code plugin are removed. Open the clients as usual and use the shell commands.
- Codex 0.157.0 and Claude Code 2.1.248 are the oldest versions that work.
- Every open session can receive messages, including sessions that never joined. In Claude Code, set `crossSessionInbound` to `refuse` to turn this off.
- `broadcast` skips idle sessions and names them. Add `--wake` to include them.
- Commands print text. Use `sessions --json` for JSON.
- Projects replace workspaces. A Git repository and its worktrees are one project, and `config.json` can name a parent folder.
- The limits on messages per minute are removed, because nothing counts messages between commands. The limits on message length and reply chains stay.

### Changes

- List every open Codex and Claude Code session with its state, folder, and title.
- Report whether Claude Code delivered a message or holds it for approval. It used to be `unknown`.
- Deliver to closed Codex sessions, which read the message when they are opened again.
- Add `--ask` and `inbox` for questions that stay open until they are answered.
- Add `hooks install`, which shows open questions again after a compaction or a restart.
- Quote the original message in a reply.
- Accept short session IDs.
- Accept text that starts with a dash, and read text from standard input with `-`.
- Cut a title that is longer than 120 characters. It used to fail.
- Say when the sandbox of a client blocks a command, and [document the settings](docs/usage.md#permissions-and-sandboxes) that allow it.
- Run on Node.js 22 and newer. It used to need 24.
- Check the package against the newest Codex and Claude Code versions twice a week.

## 0.2.0-beta.1

- Expire unclaimed wake-hook deliveries after 30 seconds or when their recipient leaves.
- Limit socket frames, pending deliveries, message volume, and reply-chain depth. When a broadcast hits a recipient limit, the broker reports the block before delivering to any peer.
- Add `doctor` for checking the broker, workspace, installed clients, and current session registration.
- Update `ws` to 8.23.1.
- Add clean-install and native round-trip checks for the packaged CLI.

## 0.1.0

- Add local workspace messaging for Codex and Claude Code with exact session addresses, private replies, and live session titles.
- Support joining open sessions and launching either client with messaging MCP tools.
