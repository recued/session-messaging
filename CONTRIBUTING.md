# Contributing

## Development

Use Node.js 22 or newer on macOS or Linux. From the project root, install the locked dependencies and run the tests.

```sh
npm ci
npm test
```

The tests run the command against fake clients in a temporary home folder. The fakes publish sessions, take messages, and write logs the way the real clients do. If a client changes its behavior, update `test/fixture.mjs` to match what the real one does.

Read the [architecture guide](docs/architecture.md) before changing routing or delivery. When changing a command, update the [usage guide](docs/usage.md) and add a focused regression test when existing coverage misses the behavior.

## Package checks

Run `npm run test:package` to build and install the tarball into a temporary npm prefix and check the installed CLI. `npm run test:package -- --native` also starts the Codex and Claude Code versions on your `PATH` with local model fixtures. They exchange messages, and each one has to show an open question again after a compaction. `who` has to find what each one wrote, and Claude has to see what the hook adds to `ListAgents`. [Release workflow](docs/releasing.md)

## Reports

For a bug report, include your operating system, the output of `doctor`, and the smallest sequence of commands that reproduces the issue. If the problem is delivery, include the state that `send` printed and describe what appeared in the receiver. Redact credentials and private conversation contents.

Contributions to this project are provided under the [MIT License](LICENSE).
