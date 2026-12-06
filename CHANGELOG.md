# Changelog

## 0.2.0-beta.1

- Expire unclaimed wake-hook deliveries after 30 seconds or when their recipient leaves.
- Limit socket frames, pending deliveries, message volume, and reply-chain depth. When a broadcast hits a recipient limit, the broker reports the block before delivering to any peer.
- Add `doctor` for checking the broker, workspace, installed clients, and current session registration.
- Update `ws` to 8.23.1.
- Add clean-install and native round-trip checks for the packaged CLI.

## 0.1.0

- Add local workspace messaging for Codex and Claude Code with exact session addresses, private replies, and live session titles.
- Support joining open sessions and launching either client with messaging MCP tools.
