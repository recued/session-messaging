# Releasing

The checks workflow runs the unit suite and installs an npm tarball on macOS and Linux. It validates the bundled Claude Code plugin and runs a Codex-to-Claude round trip with pinned native binaries and local model fixtures. The package check can also produce a tested tarball locally.

```sh
npm ci
npm test
npm run test:package -- --native --output /tmp/session-messaging-release.tgz
```

Update the package version, lockfile, Claude plugin version, and [changelog](../CHANGELOG.md) together. Tag the verified commit as `v<package-version>`. The npm release workflow downloads the tarball tested by the Linux job and publishes it with the `beta` dist-tag.

Configure the npm package to trust the GitHub repository `recued/session-messaging` and workflow `publish.yml`. Dispatch **Publish beta** against the version tag after the publisher is configured. npm's trusted publishing supports provenance for a public repository and public package. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

For a new npm package, use an authenticated npm maintainer account to complete the initial registry setup. The account must have publishing access to the package name before it can configure its trusted publisher.
