# Security policy

## Supported versions

Only the latest release gets security fixes. Upgrade with
`npm install -g openproject-agent@latest`.

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue: on GitHub, open the
repository's **Security** tab and choose **Report a vulnerability**. Include the version
(`openproject-mcp --version`), what an attacker can do, and the steps to reproduce it.

You will get a reply on the advisory. A fix ships as a patch release, and the Changelog
credits you unless you would rather stay unnamed.

## Scope

In scope:

- **The API key**: it must reach only the configured OpenProject origin and never appear
  in logs, tool results, comments or the orchestrator's agent environment.
- **Write safety**: read-only mode, `dryRun` and protected transitions must hold. A write
  that gets past them is a vulnerability.
- **The orchestrator's sandbox**: the tool allow-list, settings sources and environment
  stripping described in the README's [Security model](README.md#security-model).
- **Untrusted content**: work package text, comments and attachments that make an agent act
  outside what the configuration allows (prompt injection).
- **The release**: the npm package and the GitHub release tarball (built in CI and
  published with provenance).

Out of scope: vulnerabilities in OpenProject or Claude Code themselves. Report those to
their projects.
