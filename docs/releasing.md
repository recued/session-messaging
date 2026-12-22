# Releasing

The checks workflow runs the unit tests on every supported Node.js version. On macOS and Linux it installs the npm tarball and runs an exchange between real Codex and Claude Code sessions, with local model fixtures. It does this with the oldest supported and the current client versions, and twice a week with the newest ones. If the scheduled run fails, a client has changed something this tool relies on. When you raise a version in `checks.yml`, update the [requirements](usage.md#requirements) too.

The package check can also produce a tested tarball locally.

```sh
npm ci
npm test
npm run test:package -- --native --output /tmp/session-messaging-release.tgz
```

Update the package version, lockfile, and [changelog](../CHANGELOG.md) together. Tag the verified commit as `v<package-version>`. The publish workflow repeats the checks and publishes the tarball that the Linux job tested. A version such as `0.4.0-beta.1` gets the `beta` dist-tag, and any other version gets `latest`.

Configure the npm package to trust the GitHub repository `recued/session-messaging` and workflow `publish.yml`. Dispatch **Publish** against the version tag after the publisher is configured. npm's trusted publishing supports provenance for a public repository and public package. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

For a new npm package, use an authenticated npm maintainer account to complete the initial registry setup. The account must have publishing access to the package name before it can configure its trusted publisher.
