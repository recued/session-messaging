# Contributing

## Development

Use Node.js 24 or newer on a system with Unix domain sockets. From the project root, install the locked dependencies and run the tests.

```sh
npm ci
npm test
```

The automated tests use disposable local sockets and fixtures. They cover workspace routing, exact addressing, private replies, title updates, MCP calls, and the join and disconnect lifecycle. To check a native adapter change, use separate test conversations and a test broker, and report the client versions exercised.

Read the [architecture guide](docs/architecture.md) before changing routing or delivery. When changing a command or tool, update the [usage guide](docs/usage.md) and add a focused regression test when existing coverage misses the behavior.

## Package checks

Run `npm run test:package` to build and install the tarball into a temporary npm prefix and check the installed CLI. To validate the packaged plugin and run a round trip using the installed native clients, run `npm run test:package -- --native`. The smoke test starts its own broker and local model fixtures. [Release workflow](docs/releasing.md)

## Reports

For a bug report, include your operating system, Node and client versions, whether each session used `join` or a launcher, and the smallest sequence of commands that reproduces the issue. If the problem is delivery, include the handoff state and describe what appeared in the receiver. Redact credentials and private conversation contents.

Contributions to this project are provided under the [MIT License](LICENSE).
