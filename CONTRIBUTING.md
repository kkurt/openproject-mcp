# Contributing

Thanks for helping. Bug reports, fixes and features are all welcome. For a larger change,
open an issue first so the approach can be agreed before you write the code.

To report a security vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an
issue.

## Set up

You need Node.js 22.13 or later and pnpm (the version is pinned in `package.json`;
`corepack enable` picks it up).

```bash
pnpm install
pnpm build
```

## Checks

Each pull request must pass these checks; CI runs them on Linux and Windows:

```bash
pnpm build       # compile all packages
pnpm typecheck   # the build plus a type check of the tests
pnpm test        # vitest
pnpm lint        # eslint
```

## Tests

- Unit tests never reach the network. HTTP is mocked with msw, and an unhandled request fails
  the test. Shared HAL fixtures live in `packages/core/test/fixtures.ts`.
- Integration tests (`packages/*/test-integration/`) call every MCP tool against a real
  OpenProject and write to it, so they refuse any URL but `localhost` or `127.0.0.1`. CI runs
  them against OpenProject 14 and 18. To run them yourself you need Docker and a POSIX shell
  (Git Bash or WSL on Windows):

  ```bash
  node scripts/openproject-it.mjs start 18   # boots OpenProject on localhost:8080 (a few minutes),
                                             # then prints three export lines: run them
  pnpm build
  pnpm test:integration
  node scripts/openproject-it.mjs stop       # removes the container and everything in it
  ```
- Write the test first and watch it fail, then make it pass.
- If you try a change against a real OpenProject, stick to reads (and side-effect-free form
  requests). Never commit `.env`, API keys or data from your instance.

## Changes

- Every user-visible change gets a line under **Unreleased** in the README's
  [Changelog](README.md#changelog).
- Update the README when a tool, a parameter or a setting changes.
- Use [Conventional Commits](https://www.conventionalcommits.org/) and keep each commit to
  one logical change, e.g. `feat(mcp): list time entries`, `fix(core): ...`, `docs: ...`,
  `ci: ...`.
- Open pull requests against `main` and say what changes and why.

Releases are cut by the maintainer (see [Releasing](README.md#releasing)).

## License

Contributions are licensed under the project's [MIT license](LICENSE).
