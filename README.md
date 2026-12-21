# openproject-agent

A pnpm monorepo that connects **OpenProject** to **Claude Code**:

| Package | What it is |
| --- | --- |
| [`@openproject-agent/core`](packages/core) | OpenProject API v3 client — typed errors, HAL→DTO mapping, pagination, retry/backoff, lockVersion handling. |
| [`@openproject-agent/mcp`](packages/mcp) | An MCP (stdio) server exposing OpenProject as tools Claude Code can call. |
| [`@openproject-agent/orchestrator`](packages/orchestrator) | A CLI that pulls work packages, runs **headless Claude Code** (`claude -p`) against each, and writes the result back as a comment + status change. |

The design goal is **guarded automation**: dry-run by default, protected status transitions
blocked, file access scoped to the target repo, and the API key kept out of logs and out of
the agent's environment. These are guardrails, not a sandbox: read the
[Security model](#security-model) before pointing the orchestrator at a real repository.
What changed in each version is in the [Changelog](#changelog).

> **Unofficial community project.** Not affiliated with, endorsed by, or sponsored by
> OpenProject GmbH or Anthropic PBC. OpenProject, Claude and Claude Code are trademarks of
> their respective owners.

---

## Prerequisites

- **Node.js 22.13+** (developed on 24)
- **pnpm** (`npm i -g pnpm`) — only to build from source
- **Claude Code CLI** (`claude`) available on your `PATH` — the orchestrator shells out to it.
- An **OpenProject** instance (tested with 14 and 18) and an **API key**.

## Install (no clone)

```bash
npm install -g openproject-agent
openproject-mcp --version
```

The package is self-contained: all dependencies are bundled into it, so npm fetches nothing
else. The same tarball is attached to every
[GitHub release](https://github.com/kkurt/openproject-mcp/releases), for machines that can
reach GitHub but not the npm registry (npm 12+ refuses URL installs unless you pass
`--allow-remote`):

```bash
npm install -g --allow-remote=root https://github.com/kkurt/openproject-mcp/releases/download/v0.4.9/openproject-agent-0.4.9.tgz
```

Either way, that puts two commands on your `PATH`: `openproject-mcp` (the MCP server) and
`openproject-agent` (the orchestrator). Register the server with the installed command
(macOS/Linux):

```bash
claude mcp add openproject -s user -e OPENPROJECT_URL=https://openproject.example.com -e OPENPROJECT_API_KEY=your-api-key -- openproject-mcp
```

On Windows, register `node.exe` and the server script by their absolute paths instead
([why](#use-the-mcp-server-with-claude-code)); `(Get-Command node).Source` and `npm root -g`
print where they are:

```powershell
claude mcp add openproject -s user -e OPENPROJECT_URL=https://openproject.example.com -e OPENPROJECT_API_KEY=your-api-key -- "C:/Program Files/nodejs/node.exe" C:/Users/me/AppData/Roaming/npm/node_modules/openproject-agent/dist/openproject-mcp.js
```

- The rest of [Use the MCP server with Claude Code](#use-the-mcp-server-with-claude-code)
  applies: wherever it says `<path>/packages/mcp/dist/bin.js`, use
  `<npm root -g>/openproject-agent/dist/openproject-mcp.js`. In a terminal, and in
  macOS/Linux registrations, the bare `openproject-mcp` works too (e.g.
  `openproject-mcp --doctor`).
- Run the orchestrator as `openproject-agent list`, `openproject-agent run ...` from a
  directory holding your `openproject-agent.config.json` and `.env`. Starting points ship in
  the package (`npm root -g` shows where): `examples/openproject-agent.config.json` and
  `.env.example`. Without a `templates/work-package.md` in that directory, the built-in
  template is used.
- Upgrade with `npm install -g openproject-agent@latest` (or a newer release URL); remove
  with `npm uninstall -g openproject-agent`.

### Without installing (npx)

`openproject-agent mcp` runs the same server as `openproject-mcp`, so npx can start it
straight from the npm registry (it downloads the package once and caches it):

```bash
claude mcp add openproject -s user -e OPENPROJECT_URL=https://openproject.example.com -e OPENPROJECT_API_KEY=your-api-key -- npx -y openproject-agent mcp
```

On native Windows, npx needs `cmd /c` in front (`-- cmd /c npx -y openproject-agent mcp`);
the absolute-path registration above is still the recommended form there. Arguments after `mcp`
go to the server (`npx -y openproject-agent mcp --doctor`), except `-h` and `-V`, which
`openproject-agent` answers itself (same version). To stay on one version until you choose to
upgrade, pin it: `npx -y openproject-agent@X.Y.Z mcp`.

## Install from source

```bash
pnpm install
pnpm build        # tsc --build across all packages
pnpm typecheck    # the build plus a type check of the tests
pnpm test         # vitest (mocked; no network)
pnpm lint         # eslint
```

## Get an OpenProject API key

In OpenProject: **My account → Access tokens → API → Generate**. The key is used as the
HTTP Basic **password** with the fixed username `apikey`
(`Authorization: Basic base64("apikey:" + KEY)`).

## Configure

1. Copy the env template and fill it in (never commit the real `.env`):

   ```bash
   cp .env.example .env
   # edit .env -> OPENPROJECT_URL, OPENPROJECT_API_KEY
   ```

2. Edit [`openproject-agent.config.json`](openproject-agent.config.json). Key fields:

   - `project` — your project id or identifier.
   - `targetRepo` — absolute path to the repo Claude Code should work in.
   - `filters` — which work packages to pull (`types`, `statuses`, `assignee: "me"`, ...).
   - `statusFlow` — `{ start, success, blocked }` status names the orchestrator advances to.
   - `protectedTransitions` — statuses that always require human approval (default `Closed`, `Rejected`;
     `[]` protects nothing).
   - `claude.allowedTools` / `disallowedTools` — the tools spawned Claude Code may use;
     built-in tools not listed in `allowedTools` are not available at all. The default scopes
     file tools to the target repo (`Read(./**)`, `Edit(./**)`, ...); a bare `Read` or `Edit`
     would allow every file your OS user can access. `claude.addDirs` widens the scope.
   - `claude.settingSources` — which Claude Code settings files (`user`, `project`, `local`)
     the agent loads; default `[]` (none). See [Security model](#security-model).
   - `claude.maxTurns` — turn cap (see note below).
   - `commentFooter` — Markdown appended to every result comment (defaults to an English
     "produced by an AI agent, must be reviewed by a human" note; `""` omits it).

   `apiKey` is written as `"env:OPENPROJECT_API_KEY"` and resolved from the environment; the
   raw key is never stored in the config file.

---

## Use the MCP server with Claude Code

Build first (`pnpm build`). Then register the stdio server — **prefer `-s user` scope**
(one registration, available in every project, immune to the Windows drive-letter-casing
pitfall described in Troubleshooting):

**Windows (PowerShell — single line):**

```powershell
claude mcp add openproject -s user -e OPENPROJECT_URL=https://openproject.example.com -e OPENPROJECT_API_KEY=your-api-key -- "C:/Program Files/nodejs/node.exe" C:/absolute/path/to/openproject-mcp/packages/mcp/dist/bin.js
```

Give `node.exe` by its absolute path (`(Get-Command node).Source` prints it), not a bare
`node`: Claude Code starts the server in the open project's folder, and on Windows a bare
command can resolve to a file in that folder instead of the program on your `PATH`.

**macOS/Linux (bash):**

```bash
claude mcp add openproject -s user \
  -e OPENPROJECT_URL=https://openproject.example.com \
  -e OPENPROJECT_API_KEY=your-api-key \
  -- node /absolute/path/to/openproject-mcp/packages/mcp/dist/bin.js
```

> ⚠️ **Start a NEW Claude Code session after registering.** MCP tools are snapshotted at
> session start — an already-open chat will never gain the `mcp__openproject__*` tools,
> even if `claude mcp list` says Connected.

**Both env vars are mandatory** (`OPENPROJECT_URL`, `OPENPROJECT_API_KEY`) — but if either
is missing from the registration, the server falls back to a `.env` file. If
`OPENPROJECT_ENV_FILE` is set, that file is the only one read. Otherwise the server tries the
package's `.env`, then this repo's `.env` (source checkouts only; with a release install, put
the vars in the registration or point `OPENPROJECT_ENV_FILE` at a file). The working
directory is never searched: Claude Code
starts the server in whatever project is open, and that project's `.env` must not be able to
redirect your API key. `OPENPROJECT_ENV_FILE` must be an absolute path (on Windows with the
drive letter, e.g. `C:/Users/me/openproject.env`); a missing
`OPENPROJECT_ENV_FILE`, or a `.env` that exists but cannot be read, stops the server with an
error instead of falling through to the next file. Set `OPENPROJECT_NO_ENV_FILE=1` to disable
the fallback. Optional env:
`OPENPROJECT_READONLY=true` (block all writes),
`OPENPROJECT_PROTECTED_TRANSITIONS=Closed,Rejected` (the default when unset; an empty value
protects nothing), and `OPENPROJECT_START_STATUS="In progress"`
(the status `start_work_package` moves a work package to).

Or add a project-scoped `.mcp.json` (checked into a repo Claude Code runs in). Use
`${VAR}` expansion so the key never lands in a committed file, and note the server must
also be approved via `enabledMcpjsonServers` in that repo's `.claude/settings.local.json`:

```json
{
  "mcpServers": {
    "openproject": {
      "command": "C:/Program Files/nodejs/node.exe",
      "args": ["C:/absolute/path/to/openproject-mcp/packages/mcp/dist/bin.js"],
      "env": {
        "OPENPROJECT_URL": "https://openproject.example.com",
        "OPENPROJECT_API_KEY": "${OPENPROJECT_API_KEY}",
        "OPENPROJECT_READONLY": "true"
      }
    }
  }
}
```

> Set the referenced variable once per machine (Windows: `setx OPENPROJECT_API_KEY "..."`,
> then open a **new** terminal). Never commit a literal key. Pick exactly ONE registration
> path (user scope **or** `.mcp.json`) — duplicate registrations across scopes make
> failures very hard to diagnose. When you remove a `.mcp.json` entry, also remove the
> stale name from `enabledMcpjsonServers`.

### Troubleshooting

**First step, always:** run the built-in self-test in a real terminal —

```powershell
node C:/absolute/path/to/openproject-mcp/packages/mcp/dist/bin.js --doctor
```

It prints which `OPENPROJECT_*` vars are set (masked), where `.env` was searched/loaded,
performs a live auth + project-listing round-trip, and ends with a one-line fix hint.

- **"Failed to connect"** — the server process crashed at startup. Almost always a missing
  `OPENPROJECT_URL`/`OPENPROJECT_API_KEY` in the registration env (and no `.env` found).
  `--doctor` shows exactly what is missing.
- **Tools missing in an open session** — tools load at session start; start a new session.
- **"The server at OPENPROJECT_URL answered with a redirect"** — `OPENPROJECT_URL` is not the
  address OpenProject is served at: typically `http://` where the server redirects to
  `https://`, or a missing sub-path. Set it to the address the message names. If it names a
  sign-in page instead, a proxy or single sign-on in front of OpenProject asks for a browser
  login: let `/api/v3` through it. Redirects are not followed on purpose: a followed redirect
  can turn a write into a read (the change is lost), and it drops the API key on another
  origin (another scheme, host or port, so `http://` to `https://` too).
- **`claude mcp list` says Connected but the session says "Server not found"** (Windows) —
  drive-letter casing split-brain: `~/.claude.json` can hold *two* project entries for the
  same folder (`C:/...` and `c:/...`), and the registration may have landed in the one your
  session doesn't use. Fix: register with `-s user` (project-independent), and remove the
  duplicates (`claude mcp remove openproject -s local` run from the affected project).
- **Verifying inside a session** — run `/mcp` in Claude Code to see connected servers and
  their tools.

### Tools exposed

**Read:** `list_projects`, `list_work_packages`, `get_work_package`, `get_next_work_package`,
`list_statuses`, `list_types`, `list_priorities`, `get_allowed_status_transitions`,
`list_assignees` (who can be assigned work packages in a project: id, name, type),
`list_sprints` (a project's sprints with status and dates; OpenProject 18 or later),
`list_versions` (the versions a project can use, its own and shared ones, with status and dates),
`list_time_entries` (time logged, newest first, by project, work package, user — `"me"`, an id, or a
name with `projectId` — and date range `spentAfter` / `spentBefore`; `hoursOnPage` sums the page),
`get_journal` (full change history incl. "Status changed from X to Y" lines),
`get_work_package_schema` (field types, required/writable, the allowed values of list fields, custom
fields; by `workPackageId`, or by `projectId` + `type` before creating),
`get_attachment` (images are returned as viewable image content; text files are inlined).

`list_work_packages` and `get_next_work_package` filter by type, status, priority, assignee
(`"me"`, `"none"` for unassigned, an id or an exact name), sprint and version (a name, an id, or
`"none"`), due date (`dueAfter` / `dueBefore`, inclusive `YYYY-MM-DD`; work packages without a due
date drop out), last update and text. Summaries include `dueDate`; e.g. overdue =
`{ "projectId": "my-project", "dueBefore": "<yesterday>" }`, the current sprint's open work =
`{ "projectId": "my-project", "sprint": "Sprint 12" }`. `get_work_package` shows the sprint and
version too.

**Boards:** `list_boards`, `get_board`, `list_board_column`, `get_next_board_card`
(boards are status-based Kanban boards; each column is a saved query).

**Write** (each supports a `dryRun` flag and honors global read-only mode):
`add_comment`, `update_work_package_status`, `start_work_package` (move a WP to the start
status, default "In progress" — call when you begin work), `create_work_package` (sprint, version
and custom fields too, e.g. a project's required ones; dryRun returns the validation errors
OpenProject would raise), `update_work_package` (edit subject, description — replace or append —
dates, estimate, % done, priority, assignee, accountable, parent, sprint, version and custom fields;
`null` clears a field; dryRun returns a before/after diff plus the validation errors OpenProject
would raise; pass `lockVersion` from `get_work_package` to have a concurrent edit reported instead
of overwritten),
`create_relation` (relate two work packages — blocks, precedes, follows, relates, partof, … read
from the first one's side, with `lag` for precedes/follows; dryRun reads both, says whether you may
add relations and lists those already between them; relations are never deleted),
`assign_work_package`, `log_time`.

Wherever a user is set (assignee, accountable), pass `"me"`, a numeric user id, or the exact name
of someone `list_assignees` returns for the work package's project (their login works too;
case-insensitive, never a partial match; a name several people share is refused with their ids).

Custom fields are keyed by `customField<N>` or display name, and list fields take option names
or ids (an array for multi-select):

```json
{ "workPackageId": 348, "customFields": { "Related": ["MetaSync", "MetaAddIn"] }, "dryRun": true }
```

Before creating, call `get_work_package_schema` with `{ "projectId": "my-project", "type": "Task" }`:
its `validationErrors` name the fields the project requires that have no default, and `allowedValues`
the values they accept. Then `create_work_package`:

```json
{ "projectId": "my-project", "type": "Task", "subject": "Add login audit", "customFields": { "Risk": "High" }, "dryRun": true }
```

Critical transitions in `protectedTransitions` are refused with a "human approval required"
error, and work-package deletion is never exposed.

---

## Use the orchestrator

```bash
# Show the queue without running anything
node packages/orchestrator/dist/cli.js list

# Dry run (DEFAULT): Claude Code runs, but OpenProject is NOT written
node packages/orchestrator/dist/cli.js run --wp 1234

# Really write results back to OpenProject
node packages/orchestrator/dist/cli.js run --write --yes --limit 3

# State summary / reset
node packages/orchestrator/dist/cli.js status
node packages/orchestrator/dist/cli.js reset
```

`run` flags: `--project <id>`, `--types bug,feature`, `--limit <n>`, `--wp <id>`,
`--board <name>`, `--column <name>`, `--dry-run` (default), `--write`, `--yes` (no per-WP
prompt), `--max-turns <n>`, `--verbose`, `--config <path>`, `--template <path>`.

### Board mode

Instead of `filters.statuses`, you can drive the queue from a **board column**. Add a
`board` block to the config (or pass `--board`/`--column`):

```json
"board": { "name": "Kanban", "sourceColumn": "New" }
```

The queue is pulled from that column via its saved query (preserving board order), then
still narrowed by `filters.types` / `filters.assignee` (`"me"` or `"none"` only: cards carry
just the assignee's name, and any other value is refused). Because these are status-based
boards, advancing a card across columns is just a status change — so `statusFlow` already
moves cards on the board. Board names are unique only within a project, so the board is
resolved within `config.project`.

**Per work package** the orchestrator: fetches full detail → renders
[`templates/work-package.md`](templates/work-package.md) → runs `claude -p --output-format
stream-json` in `targetRepo` (with this MCP server wired in via `--mcp-config`) → logs the
stream to `.openproject-agent/logs/wp-<id>.jsonl` → parses the agent's JSON result block →
in `--write` mode, posts a review comment and advances status per `statusFlow` → records
progress in `.openproject-agent/state.json`. Runs are **sequential** (concurrency 1) and
**resumable** (already-finished work packages are skipped).

---

## Security model

**Read this before running the orchestrator.** It feeds OpenProject content (subject,
description, assignee name, comments, relation titles, attachment names, and whatever the
agent later reads through attachments or the `openproject` tools) into an autonomous Claude
Code session that edits files in `targetRepo`. **Anyone who can write content the API key can
read — work packages, comments or attachments, including related work packages in other
projects — can try to steer that agent (prompt injection).** Assume they can run code on the
orchestrator host:

- The default `allowedTools` include `Edit`, `Write` and `Bash(npm test:*)`. `npm test` runs
  whatever the repo's test script and test files say, and the agent can edit both, so an
  allowed test command amounts to arbitrary code execution as your OS user.
- **Dry-run does not prevent this.** It only stops writes to OpenProject; the agent still
  edits files in `targetRepo` and runs its allowed commands.
- In `--write` mode every field of the agent's result block (`summary`, `changedFiles`,
  `openQuestions`, `testsRun`) — or up to 4000 characters of its final message when there is
  no result block — is posted as a comment everyone in the project can read. That is a
  possible channel for leaking file contents.
- All work packages in one run share the same `targetRepo` working tree, so changes a
  poisoned run leaves behind (e.g. to `CLAUDE.md` or tests) carry into the next run.

Recommended setup:

- Run the orchestrator in a disposable container, VM or devcontainer with no other
  credentials and restricted network egress, against a throwaway clone or worktree. Keep
  the API key out of files on that machine where you can (see below).
- Use a dedicated low-privilege OpenProject account whose API key can only see the target
  project.
- Make sure only trusted people can write the content that gets queued: a project where only
  trusted users may create, edit, comment on or attach to work packages, or a status/type in
  the workflow that only trusted roles can set. `filters.assignee` and board columns choose
  *which* work packages run, not *who* wrote their content.
- Keep `allowedTools` minimal and path-scoped, stay in dry-run until you trust the setup, and
  review the diff after each work package (e.g. `--limit 1` against a clean checkout) when
  the queue is not fully trusted.

What the orchestrator does to limit the blast radius:

- **Fenced input.** Work-package text embedded in the prompt is wrapped in
  `<untrusted-content>` tags, and the prompt tells the agent to treat those, attachments and
  `openproject` tool results as data. This lowers the risk of prompt injection; it does not
  remove it.
- **Only allowed tools exist, scoped to the repo.** Built-in tools not listed in
  `claude.allowedTools` are removed from the session (`--tools`), `disallowedTools` (default
  `Bash(git:*)`) are denied, and the default file-tool rules (`Read(./**)` etc.) refuse paths
  outside `targetRepo` and `claude.addDirs`. Commands run through an allowed `Bash` rule are
  not confined this way.
- **Isolated settings.** `claude.settingSources` defaults to `[]`, so nothing from your user,
  project or local Claude Code settings files applies to unattended runs: no hooks, plugins
  or allow-rules — but also no **deny rules**, sandbox or model settings, and the repo's
  `CLAUDE.md` is not auto-loaded (the default template tells the agent to read it). Put
  restrictions in `claude.disallowedTools`, which always applies. Adding a source (e.g.
  `["user"]` when your Claude Code auth comes from `apiKeyHelper` or `env` in a settings file)
  brings back that file's hooks, plugins and rules too. Never add `project` or `local` for an
  untrusted queue: the agent can edit those files inside `targetRepo`.
- **Read-only OpenProject access for the agent.** Its MCP server always runs with
  `OPENPROJECT_READONLY=true`; every OpenProject write is made by the orchestrator itself, and
  only in `--write` mode. `OPENPROJECT_*` variables (and any variable holding the key) are
  removed from the agent's environment, so commands it runs do not inherit the API key. Code
  running as your OS user can still read it from the files that hold it — the temporary MCP
  config file and your `.env` — hence the recommendations above.
- **Masking.** The API key is masked in the orchestrator's log output, in the
  `.openproject-agent/logs/wp-<id>.jsonl` transcripts and in posted comments. Only the exact
  key is caught: this stops accidental leaks, not a steered agent that encodes it.
  Transcripts otherwise contain repository content verbatim; treat them as sensitive.
- **Protected transitions** (default `Closed`, `Rejected`) are never performed automatically,
  by either the MCP server or the orchestrator.
- **No git.** The prompt forbids git and the runner denies `Bash(git:*)`. This keeps a
  well-behaved agent out of git; it is not a boundary against code run through another
  allowed command.
- **Unknown results** (no structured result block) are routed to human review, not
  auto-advanced.

### Note on `maxTurns`

Claude Code has **no `--max-turns` CLI flag** (verified against v2.1.186). The orchestrator
enforces `claude.maxTurns` itself by counting `assistant` turns in the `stream-json` output
and terminating the child process if it is exceeded; a wall-clock `timeoutMs` is a safety net.

---

## Project layout

```
packages/core/          OpenProject API client, DTOs, retry, errors
packages/mcp/           MCP stdio server (uses core)
packages/orchestrator/  CLI, prompt rendering, Claude runner, state store
templates/work-package.md
openproject-agent.config.json
scripts/                version sync and release packaging
.github/workflows/      CI (every push and pull request) and release workflows
```

## Testing

`pnpm test` runs the full suite with **msw**-mocked HTTP and an in-memory MCP client — no
live OpenProject or Claude Code process is needed. `pnpm build` (tsc), `pnpm typecheck` (the
packages and their tests) and `pnpm lint` must also pass. CI runs all four on Linux and Windows,
with Node 22.13 and 24, for every push to `main` and every pull request.

`pnpm test:integration` calls every MCP tool against a real OpenProject. The
[integration workflow](.github/workflows/integration.yml) runs it against OpenProject 14 and 18 in
Docker for every push to `main`, every pull request and once a week. The tests write only into that
throwaway container. The weekly run also fails once a newer OpenProject major is published, as a
reminder to add it. [CONTRIBUTING.md](CONTRIBUTING.md#tests) shows how to run it yourself.

## Releasing

All packages share one [semver](https://semver.org/) version; the root `package.json` is the
source of truth. To release:

```bash
npm version minor -m "chore(release): v%s"   # or patch / major; needs a clean working tree
git push --follow-tags
```

`npm version` copies the new version into every package, into what `--version` prints, into
`server.json` and into the README install URL (`scripts/sync-version.mjs`), then commits and
tags `vX.Y.Z`.
Keep npm lifecycle scripts enabled (no `--ignore-scripts`): that copy step is one of them, and
CI rejects a tag whose files are out of step (`node scripts/sync-version.mjs --check`).

The pushed tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml) in two
jobs. The first, with a read-only token, checks the tag against `package.json`, builds,
type-checks, tests, lints, bundles and smoke-tests the tarball. The second alone holds the
publishing rights (GitHub OIDC login, release write) and runs no dependency code: it checks that
the first job's tarball is this tag's package and version (and carries no `publishConfig`),
validates [`server.json`](server.json) (an outdated `$schema`, which publishing would refuse,
fails it), publishes the tarball to npm, creates the GitHub release with
the commits since the previous release as notes, and lists a stable release in the
[MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.kkurt/openproject-agent`
(`mcp-publisher` is pinned and its signature verified). A failed run can be re-run, the
publishing job on its own too: steps whose result is already out are skipped, and a GitHub
release left without its tarball or as a draft is completed.

For a release candidate, `npm version prerelease --preid rc -m "chore(release): v%s"` gives
`X.Y.Z-rc.N`: it is published under the npm `next` dist-tag (`npm install -g
openproject-agent@next`), marked as a prerelease on GitHub, and leaves the README install URL
on the last stable release. npm publishing uses
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) (GitHub OIDC, no stored npm
token), configured on npmjs.com for this repository and `release.yml`; a version that is
already on npm is not published again. `pnpm release:pack` runs the same bundling and smoke
test locally (output in `release/`).

Every change lists itself under **Unreleased** in the [Changelog](#changelog). Before running
`npm version`, rename that heading to the version you are releasing and today's date (e.g.
`### 0.2.0 — 2026-12-21`) and commit it.

## Changelog

What changed in each release, newest first. Changes merged but not released yet are under
**Unreleased**.

### 0.4.9 — 2026-12-22

**Fixed**
- `--doctor` blames the API key only when OpenProject itself rejects it. A 401 or 403 from something in
  front of OpenProject (a proxy, a firewall or a login page) is a failed connection, with its own hint.
- An error that comes back as a web page without a title now shows the start of the page's text.
- An error answer without a message from OpenProject now says so with its HTTP status, instead of only
  "OpenProject API error".

### 0.4.8 — 2026-12-22

**Fixed**
- `--doctor` no longer reports "All checks passed" when a server other than OpenProject answers with
  JSON, and explains an empty answer instead of printing "Cannot read properties of undefined". When a server
  answers with an unexpected status, it no longer points at the VPN or proxy: for a 429 it says to wait,
  for others such as a 400 to check the scheme and the host name in `OPENPROJECT_URL`.
- An error that comes back as a web page (from a proxy, or from another server at that address) is now
  one line with its status and title, in `--doctor` and in every tool, instead of the whole HTML page.

### 0.4.7 — 2026-12-22

**Changed**
- `--doctor` hints at the actual cause: a wrong address or missing sub-path when something other than
  the OpenProject API answers (404, or a page that is not JSON), and the OpenProject server itself on a
  5xx. It used to suggest checking the network for all of these.

**Fixed**
- A response that starts and then stops arriving, or breaks off, is now handled like any other network
  failure. Each attempt gives up after 30 seconds without data (it was about 5 minutes). A read is
  retried; a write is not, and its error says to check whether the change was applied. Attachment
  downloads are not retried, and a slow one that keeps arriving is not cut.

### 0.4.6 — 2026-12-22

**Added**
- CI runs every tool against real OpenProject 14 and 18 on each change and weekly.

**Fixed**
- `list_time_entries` with `workPackageId` works on OpenProject 16.0 and older. It failed there with
  "Multiple field constraints have been violated". The filter now comes from the work package itself,
  in the form that OpenProject version expects. When the work package cannot be found, or shows the
  user no time entries (for example because time tracking is off in its project), the tool now says
  so instead of querying time entries.

### 0.4.5 — 2026-12-21

**Fixed**
- `get_work_package` and `create_relation` (dry runs too) work again on OpenProject 15 and later.
  Since 0.4.3 they failed there with "answered with a redirect (HTTP 308)": OpenProject moved the
  list of a work package's relations, and 0.4.3 stopped following redirects. Relations are now read
  from where OpenProject moved them, page by page, so a work package with more than 20 relations
  lists all of them.

### 0.4.4 — 2026-12-21

**Security**
- Bundled dependencies updated: the MCP TypeScript SDK 1.29.0 → 1.32.3, zod 4.4.3 → 4.6.7 and
  fast-uri 3.1.3 → 3.1.9. As far as we can tell, none of their published advisories could be
  reached through this server: they concern the SDK's HTTP transports and OAuth client (this
  server speaks stdio), URL parsing it does not rely on, or oversized input from the local MCP
  client. The package now ships no dependency with a known advisory. Tool input schemas mean the
  same; a field that takes one of two simple types (a string or null, a string or a number) is now
  written as a `type` list, e.g. `"type": ["string", "null"]`, instead of `anyOf`, and invalid
  tool arguments get a shorter error.

**Fixed**
- A request that gets no response in time now says so, e.g.
  `Request timed out: no response within 30 s`, instead of `This operation was aborted`.
- An attachment download that fails on the network, while connecting or part-way through, names
  its cause, e.g. `fetch failed (ECONNREFUSED)` or `terminated (UND_ERR_SOCKET)`, instead of a
  bare `fetch failed` or `terminated`.
- `--doctor` says `auth FAILED` only when OpenProject rejects the API key (401/403); any other
  failure of the live check is `connection FAILED`. A redirect now gets a hint to change
  `OPENPROJECT_URL` instead of the VPN/proxy one.

### 0.4.3 — 2026-12-21

**Fixed**
- A redirect from the OpenProject URL is no longer followed. Following it turned a write into
  a read (a comment, new work package, time entry or relation on a 301/302; any write on a 303),
  so the change was lost but reported as done, and a redirect to another origin (`http://` to
  `https://` included) dropped the API key. Every API request now stops with an error that
  names where it was sent and, when it can tell, the `OPENPROJECT_URL` to set, e.g. the
  `https://` address for an `http://` one. Attachment downloads still follow redirects.
- An API request's network error names its cause instead of a bare `fetch failed`, e.g.
  `fetch failed (ECONNREFUSED)` when nothing listens at the URL or `fetch failed (ENOTFOUND)`
  for a host that cannot be resolved.

### 0.4.2 — 2026-12-21

**Fixed**
- A write (creating a work package, commenting, logging time, updating) that fails before it
  leaves your machine — the OpenProject host cannot be resolved, refuses the connection or does
  not answer the connect — is now retried like a read, and its error no longer says the change may
  have been applied. A write that may have reached OpenProject is still not sent again.

**Changed**
- Release workflow: publishing (npm, GitHub release, MCP Registry) runs in a job of its own, the
  only one with the publishing rights; it installs nothing and publishes the tarball the build job
  tested, after checking it is this tag's package and version. Building and testing run with a
  read-only token.

### 0.4.1 — 2026-12-21

**Fixed**
- `list_time_entries` refuses a name that matches a group or placeholder user instead of
  sending its id as a user.
- Orchestrator board mode: `filters.assignee: "none"` narrows to unassigned cards, and any
  value other than `"me"` / `"none"` is refused instead of silently ignored (a `--write` run
  would have processed everyone's cards).

**Changed**
- Release workflow: a re-run skips a version the MCP Registry already lists and completes a
  GitHub release left without its tarball or as a draft; an outdated `$schema` in
  `server.json` fails validation before anything is published.
- CI cancels superseded runs on pull requests only; every push to `main` keeps its run.
- `server.json` says that an empty `OPENPROJECT_PROTECTED_TRANSITIONS` protects nothing.

**Docs**
- `-h` / `-V` after `openproject-agent mcp` are answered by `openproject-agent` itself.

### 0.4.0 — 2026-12-21

**Added**
- `openproject-agent mcp` starts the MCP server (arguments go to it), so
  `npx -y openproject-agent mcp` runs it without installing anything.
- npm keywords, so the package shows up in npm searches for OpenProject and MCP.
- Listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as
  `io.github.kkurt/openproject-agent`; each stable release is published there.
- Sprints and versions: `list_sprints` (OpenProject 18 or later) and `list_versions`;
  `list_work_packages` / `get_next_work_package` filter by `sprint` and `version` (a name, an id,
  or `"none"`; a name several of them share, or an id the project does not have, is refused);
  `create_work_package` and `update_work_package` set them (`null` clears on update);
  `get_work_package` shows both.
- `create_relation`: relate two work packages (blocks, precedes/follows with `lag`, relates,
  partof, …); dryRun shows both work packages, whether you may add relations and the relations
  already between them, without writing.
- `list_time_entries`: time logged, newest first, filtered by project, work package, user and
  date range, with decimal hours and `hoursOnPage` (the sum of the returned page).

**Fixed**
- Relations read from the other end now show the reverse type: the work package that is blocked
  sees `blocked`, not `blocks` (`get_work_package` and the orchestrator prompt).
- User names: extra spaces, and the `i̇` that lower-casing `İ` elsewhere leaves behind, no longer
  break an exact match; `"Me"` and `"None"` work in any case.
- A key that may not read a project's assignee list gets an error saying the name lookup needs it
  (pass `"me"` or an id instead), not a bare 403.

**Changed**
- `update_work_package` diffs show the matched person's name for assignee and accountable, and an
  edit that names both reads the assignee list once; a listing that walks all pages looks names up
  once, not once per page.
- CI builds, type-checks (tests included), tests and lints every push to `main` and every pull
  request, on Linux and Windows with Node 22.13 and 24; releases type-check too.
- New `SECURITY.md` (report vulnerabilities privately through GitHub) and `CONTRIBUTING.md`.

### 0.3.0 — 2026-12-20

**Added**
- `list_assignees`: the users (and groups, where the instance allows them) that can be assigned
  work packages in a project, with id, name and type. E-mail addresses and logins are not listed
  (many instances use the e-mail address as the login).
- Assignee and accountable take a person's exact name or login besides `"me"` and ids, in
  `assign_work_package`, `create_work_package`, `update_work_package` and the `assignee` filter of
  `list_work_packages` / `get_next_work_package`. Case does not matter (Turkish I/ı/İ included); a
  partial name is not matched, and a name several people share is refused with their ids.
- `list_work_packages` / `get_next_work_package`: `dueAfter` / `dueBefore` (inclusive dates, e.g.
  overdue or due this week) and `assignee: "none"` (unassigned). Work package summaries (lists,
  board columns, the orchestrator queue) now include `dueDate` (a milestone's date for milestones).

**Fixed**
- `get_work_package` shows a milestone's date as its `dueDate`; it was always `null`, because
  OpenProject sends milestones a `date` instead.

### 0.2.2 — 2026-12-20

**Fixed**
- Writes (creating a work package, adding a comment, logging time, updating a work package) are
  no longer sent again after a server error (5xx) or a network failure, which could create
  duplicates or append the same text twice. The error now says the change may have been applied.
  Rate-limited writes (429) are still retried, and reads are retried as before.
- Orchestrator: when the result comment cannot be confirmed (server or network error), the run no
  longer stops. The work package's status is left alone, it is recorded as `needs_review` with the
  error, and the run goes on; the next run does not redo it and comment again.
- `get_attachment` sends the API key only to the OpenProject server, never to another host a
  download link points to.
- OpenProject served under a sub-path (e.g. `https://host/openproject`): attachment downloads,
  `downloadUrl`s and `get_work_package_schema` for users who may not edit the work package no
  longer repeat the sub-path (`/openproject/openproject/...`), which failed.

### 0.2.1 — 2026-12-20

**Changed**
- `get_work_package_schema`: `fields` lists the standard fields only; custom fields are only in
  `customFields`. Before, each custom field (with its allowed values) appeared in both lists.

**Fixed**
- `get_work_package_schema` no longer fails when the work package is edited at the same moment
  (OpenProject answered 409): it reads the work package again and retries once.
- `get_work_package_schema` and `create_work_package` reject an empty `projectId`.
- The schema of a new work package has an empty `id`, instead of a made-up one, when OpenProject
  does not name the project.

### 0.2.0 — 2026-12-20

**Added**
- `create_work_package` takes `customFields`, so a work package can be created in a project that
  requires a custom field (e.g. a required list field such as "Risk"). Fields are keyed by
  `customField<N>` or display name; list fields take option names or ids.
- `create_work_package` with `dryRun` asks OpenProject to validate the work package and returns
  its `validationErrors`, without creating anything.
- `get_work_package_schema` works before a work package exists: pass `projectId` + `type`. Its
  `validationErrors` name the required fields that have no default.
- `get_work_package_schema` lists the `allowedValues` of list fields (custom options, type,
  status, priority).

**Changed**
- `get_work_package_schema` with `workPackageId` reads the work package's edit form, where the
  allowed values are. If OpenProject refuses the user that form (403), it returns the schema
  without allowed values and says why in `note`.
- A rejected `create_work_package` returns OpenProject's per-field messages as a tool error.

### 0.1.2 — 2026-12-19

**Fixed (security)**
- The MCP server no longer reads a `.env` file from its working directory. Claude Code starts
  the server in the open project's folder, so a `.env` in a cloned repository could redirect the
  server (and the API key) to another URL.
- `OPENPROJECT_ENV_FILE` must be an absolute path (on Windows with a drive letter or a UNC
  share), and when it is set it is the only `.env` file read.
- A missing or unreadable `.env` file stops the server with a clear message instead of being
  skipped; `--doctor` reports it as a failed check.

**Upgrade note:** a release install that relied on a `.env` in the working directory must set
`OPENPROJECT_ENV_FILE` to that file's absolute path.

**Docs**
- On Windows, register `node.exe` and the server script by their absolute paths.

### 0.1.1 — 2026-12-15

**Fixed**
- The orchestrator reports prompt-template read errors other than "file not found" instead of
  silently using the built-in template.

**Changed**
- Requires Node.js 22.13 or later.
- Installing from a release URL with npm 12 needs `--allow-remote=root` (install commands updated).
- Release pipeline: GitHub Actions pinned to commit SHAs, versions checked before install,
  release candidates supported, npm package published with provenance.

### 0.1.0 — 2026-12-15

First release, installable without cloning (npm package `openproject-agent` or a GitHub release
tarball).

- **MCP server:** read tools (projects, work packages, details with comments/relations/attachments,
  journal, schema, statuses, types, priorities, allowed transitions, attachment content incl.
  images), board tools, and write tools (comment, status change with protected transitions,
  start, assign, create, update incl. custom fields with a form-validated `dryRun`, log time).
  Every write honors `dryRun` and the global read-only mode. `--doctor` self-test and `--version`.
- **Orchestrator:** runs headless Claude Code on each work package or board column and writes
  the result back as a comment and status change; hardened against prompt injection; uses the
  bundled MCP server and a built-in prompt template.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security vulnerabilities privately, as
[SECURITY.md](SECURITY.md) describes.

## License

[MIT](LICENSE) © 2026 Kürşat Kurt
