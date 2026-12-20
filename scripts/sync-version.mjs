// Copy the root package.json version into every workspace package, the code-level VERSION,
// server.json (MCP Registry entry) and the README install command (a prerelease leaves the
// README on the stable release).
// Runs as the `version` lifecycle script of `npm version`, which then commits and tags vX.Y.Z.
// `--check` writes nothing and exits 1 if any of those files is out of step (used by CI).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const check = process.argv.includes('--check');

function main() {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
    throw new Error(`Root package.json has no valid semver version (got ${JSON.stringify(version)})`);
  }
  const stale = [];

  /** Replace `pattern` (first match, or all with the g flag) in `file`; no match is an error, not a skip. */
  function sync(file, pattern, replacement) {
    const before = readFileSync(file, 'utf8');
    if (before.search(pattern) === -1) throw new Error(`No version to update in ${relative(root, file)}`);
    const after = before.replace(pattern, replacement);
    if (after === before) return;
    stale.push(relative(root, file));
    if (check) return;
    writeFileSync(file, after);
    console.log(`synced ${relative(root, file)} -> ${version}`);
  }

  for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    sync(join(root, 'packages', entry.name, 'package.json'), /"version":\s*"[^"]*"/, `"version": "${version}"`);
  }
  sync(join(root, 'packages', 'core', 'src', 'version.ts'), /export const VERSION = '[^']*';/, `export const VERSION = '${version}';`);
  // The server's version and its npm package's version.
  sync(join(root, 'server.json'), /"version":\s*"[^"]*"/g, `"version": "${version}"`);
  if (version.includes('-')) {
    if (!check) console.log(`README.md keeps the stable install URL (${version} is a prerelease)`);
  } else {
    sync(
      join(root, 'README.md'),
      /releases\/download\/v[^/\s]+\/openproject-agent-[^\s)]+\.tgz/g,
      `releases/download/v${version}/openproject-agent-${version}.tgz`,
    );
  }

  if (check && stale.length > 0) {
    throw new Error(
      `out of step with package.json version ${version}: ${stale.join(', ')}. ` +
        'Release with `npm version` and lifecycle scripts enabled (no --ignore-scripts).',
    );
  }
  if (check) console.log(`all versions match ${version}`);
}

try {
  main();
} catch (err) {
  console.error(`sync-version: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
