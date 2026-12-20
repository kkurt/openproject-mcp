// Build the self-contained release tarball release/openproject-agent-<version>.tgz:
// bundle both CLIs and every third-party dependency with esbuild, stage a package with
// no dependencies, `npm pack` it, then smoke-test the tarball from a clean install.
// Run through `pnpm release:pack`, which compiles the workspace first.
import { execSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version, engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// The MCP Registry checks that the npm package names the server it lists.
const { name: mcpName } = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
const releaseDir = join(root, 'release');
const stage = join(releaseDir, 'stage');
const REPO_URL = 'https://github.com/kkurt/openproject-mcp';

/** Bundle entry name -> compiled workspace entry. Names double as the installed bin names. */
const ENTRIES = {
  'openproject-mcp': 'packages/mcp/dist/bin.js',
  'openproject-agent': 'packages/orchestrator/dist/cli.js',
};

/** Repo file -> path inside the package. */
const EXTRA_FILES = {
  LICENSE: 'LICENSE',
  'README.md': 'README.md',
  '.env.example': '.env.example',
  'templates/work-package.md': 'templates/work-package.md',
  'openproject-agent.config.json': 'examples/openproject-agent.config.json',
};

function run(command, cwd) {
  return execSync(command, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

async function bundle() {
  for (const entry of Object.values(ENTRIES)) {
    if (!existsSync(join(root, entry))) throw new Error(`${entry} is missing; run \`pnpm build\` first`);
  }
  const result = await build({
    absWorkingDir: root,
    entryPoints: ENTRIES,
    outdir: join(stage, 'dist'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Shared code goes to chunks next to the entries: env.ts and prompt.ts locate the
    // package root as "<this file's dir>/..", so nothing may live in a subfolder of dist.
    splitting: true,
    chunkNames: '[name]-[hash]',
    // Bundled CommonJS dependencies call require(); ESM output has none unless we create it.
    banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
    legalComments: 'none', // license texts ship in THIRD_PARTY_LICENSES.txt instead
    metafile: true,
    logLevel: 'warning',
  });
  return result.metafile;
}

/** Directory of the npm package a bundled input file belongs to, or null for our own code. */
function packageDirOf(input) {
  const parts = input.split('/');
  const nm = parts.lastIndexOf('node_modules');
  if (nm === -1) return null;
  const nameLength = parts[nm + 1]?.startsWith('@') ? 2 : 1;
  return join(root, ...parts.slice(0, nm + 1 + nameLength));
}

function thirdPartyLicenses(metafile) {
  const dirs = [...new Set(Object.keys(metafile.inputs).map(packageDirOf).filter(Boolean))];
  const sections = dirs
    .map((dir) => {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const licenseFile = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
      const text = licenseFile
        ? readFileSync(join(dir, licenseFile), 'utf8').trim()
        : `(The package ships no license file. Its package.json declares: ${pkg.license ?? 'no license'}.)`;
      return { id: `${pkg.name}@${pkg.version}`, license: pkg.license ?? 'UNKNOWN', text };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const rule = '='.repeat(72);
  return [
    `openproject-agent ${version} bundles the following third-party packages.`,
    'Their license texts follow.',
    '',
    ...sections.map((s) => `${rule}\n${s.id} (${s.license})\n${rule}\n${s.text}\n`),
  ].join('\n');
}

function writePackage(metafile) {
  for (const [from, to] of Object.entries(EXTRA_FILES)) {
    mkdirSync(dirname(join(stage, to)), { recursive: true });
    cpSync(join(root, from), join(stage, to));
  }
  writeFileSync(join(stage, 'THIRD_PARTY_LICENSES.txt'), thirdPartyLicenses(metafile));
  const pkg = {
    name: 'openproject-agent',
    version,
    mcpName,
    description: 'OpenProject MCP server for Claude Code, plus a CLI that runs headless Claude Code against work packages.',
    keywords: ['openproject', 'mcp', 'mcp-server', 'model-context-protocol', 'claude', 'claude-code', 'ai-agent', 'project-management', 'work-packages'],
    license: 'MIT',
    type: 'module',
    engines,
    bin: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, `dist/${name}.js`])),
    repository: { type: 'git', url: `git+${REPO_URL}.git` },
    homepage: `${REPO_URL}#readme`,
  };
  writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
}

function pack() {
  const output = JSON.parse(run(`npm pack --json --pack-destination "${releaseDir}"`, stage));
  // npm <= 11 prints an array of results; npm 12 an object keyed by package name.
  const [info] = Array.isArray(output) ? output : Object.values(output);
  const files = info.files.map((f) => f.path);
  const required = [...Object.values(EXTRA_FILES), 'THIRD_PARTY_LICENSES.txt', 'package.json', ...Object.keys(ENTRIES).map((n) => `dist/${n}.js`)];
  const missing = required.filter((f) => !files.includes(f));
  if (missing.length > 0) throw new Error(`Tarball is missing: ${missing.join(', ')}`);
  return { tarball: join(releaseDir, info.filename), size: info.size, fileCount: files.length };
}

/**
 * initialize, tools/list and one tools/call against the installed MCP server over stdio.
 * The call targets a closed port, so it must come back as a tool error: that runs the
 * bundled argument validation, API client, fetch and error mapping without a server.
 * Resolves only after the server has exited (it exits when its stdin closes).
 * `args` follow the script, e.g. ['mcp'] to go through `openproject-agent mcp`.
 */
export function mcpHandshake(serverPath, args = []) {
  return new Promise((resolvePromise, reject) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENPROJECT_URL: 'http://127.0.0.1:9', OPENPROJECT_API_KEY: 'smoke', OPENPROJECT_NO_ENV_FILE: '1' };
    const child = spawn(process.execPath, [serverPath, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let serverVersion;
    let tools;
    let result; // complete once the last reply is in; handed back when the server has exited
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`MCP handshake timed out. Server stderr:\n${stderr}`)), 30000);
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', fail);
    child.on('exit', (code) => {
      if (code !== 0) return fail(new Error(`MCP server exited with ${code}. stderr:\n${stderr}`));
      if (!result) return fail(new Error(`MCP server exited before the handshake finished. stderr:\n${stderr}`));
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    });
    child.stdout.on('data', (d) => {
      stdout += d;
      let nl;
      while (!settled && (nl = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, nl);
        stdout = stdout.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          return fail(new Error(`MCP server wrote a non-JSON line to stdout, which is reserved for the protocol: ${line.slice(0, 200)}`, { cause: err }));
        }
        if (msg.error) {
          return fail(new Error(`MCP error: ${JSON.stringify(msg.error)}`));
        } else if (msg.id === 1) {
          serverVersion = msg.result.serverInfo.version;
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list' });
        } else if (msg.id === 2) {
          tools = msg.result.tools.map((t) => t.name);
          send({ id: 3, method: 'tools/call', params: { name: 'list_statuses', arguments: {} } });
        } else if (msg.id === 3) {
          const text = msg.result.content?.[0]?.text ?? '';
          if (msg.result.isError !== true || !text) {
            return fail(new Error(`list_statuses against a closed port should fail as a tool error, got ${JSON.stringify(msg.result)}`));
          }
          result = { serverVersion, tools, callError: text };
          child.stdin.end(); // the server exits once its client goes away
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'release-smoke', version } },
    });
  });
}

async function smokeTest(tarball) {
  const prefix = mkdtempSync(join(os.tmpdir(), 'op-release-smoke-'));
  try {
    // A global install into a throwaway prefix, so the bins run through npm's shims as they
    // do on a user's PATH (bin mapping, shebang, executable bit).
    run(`npm install -g --no-audit --no-fund --prefix "${prefix}" "${tarball}"`, prefix);
    const windows = process.platform === 'win32';
    const binDir = windows ? prefix : join(prefix, 'bin');
    const installed = join(prefix, ...(windows ? [] : ['lib']), 'node_modules', 'openproject-agent');
    for (const name of Object.keys(ENTRIES)) {
      const printed = run(`"${join(binDir, windows ? `${name}.cmd` : name)}" --version`, prefix).trim();
      if (printed !== version) throw new Error(`${name} --version printed '${printed}', expected '${version}'`);
    }
    const bundled = await mcpHandshake(join(installed, 'dist', 'openproject-mcp.js'));
    if (bundled.serverVersion !== version) {
      throw new Error(`MCP serverInfo.version is '${bundled.serverVersion}', expected '${version}'`);
    }
    // `openproject-agent mcp` is what `npx openproject-agent mcp` and the MCP Registry run.
    const viaAgent = await mcpHandshake(join(installed, 'dist', 'openproject-agent.js'), ['mcp']);
    if (viaAgent.serverVersion !== version || viaAgent.tools.join() !== bundled.tools.join()) {
      throw new Error(`openproject-agent mcp served version '${viaAgent.serverVersion}' with ${viaAgent.tools.length} tools, expected '${version}' with ${bundled.tools.length}`);
    }
    // Bundling must not lose or add tools: compare with the unbundled workspace build.
    const unbundled = await mcpHandshake(join(root, ENTRIES['openproject-mcp']));
    const lost = unbundled.tools.filter((t) => !bundled.tools.includes(t));
    const added = bundled.tools.filter((t) => !unbundled.tools.includes(t));
    if (unbundled.tools.length === 0 || lost.length > 0 || added.length > 0) {
      throw new Error(`Bundled MCP tools differ from the workspace build (missing: ${lost.join(', ') || '-'}; extra: ${added.join(', ') || '-'})`);
    }
    console.log(`smoke: tools/call list_statuses -> tool error as expected: ${bundled.callError.split('\n')[0].slice(0, 120)}`);
    return bundled.tools.length;
  } finally {
    try {
      rmSync(prefix, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      // Reported, but never in place of the smoke test's own error: a leftover temp dir is not a release defect.
      console.warn(`pack-release: could not remove ${prefix}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function main() {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const metafile = await bundle();
  writePackage(metafile);
  const { tarball, size, fileCount } = pack();
  const toolCount = await smokeTest(resolve(tarball));
  console.log(`${relative(root, tarball)}: ${(size / 1024).toFixed(0)} KiB, ${fileCount} files; smoke test passed (${toolCount} MCP tools)`);
}

// Run when executed (`node scripts/pack-release.mjs`), not when imported to exercise a part.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`pack-release: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
