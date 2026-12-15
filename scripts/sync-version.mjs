// Copy the root package.json version into every workspace package and the code-level VERSION.
// Runs as the `version` lifecycle script of `npm version`, which then commits and tags vX.Y.Z.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
  throw new Error(`Root package.json has no valid semver version (got ${JSON.stringify(version)})`);
}

/** Replace the first match of `pattern` in `file`; a file without a match is an error, not a skip. */
function sync(file, pattern, replacement) {
  const before = readFileSync(file, 'utf8');
  if (!pattern.test(before)) throw new Error(`No version to update in ${relative(root, file)}`);
  const after = before.replace(pattern, replacement);
  if (after === before) return;
  writeFileSync(file, after);
  console.log(`synced ${relative(root, file)} -> ${version}`);
}

for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  sync(join(root, 'packages', entry.name, 'package.json'), /"version":\s*"[^"]*"/, `"version": "${version}"`);
}
sync(join(root, 'packages', 'core', 'src', 'version.ts'), /export const VERSION = '[^']*';/, `export const VERSION = '${version}';`);
