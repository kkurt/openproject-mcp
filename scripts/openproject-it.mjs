// Start or stop a throwaway OpenProject for the integration tests (`pnpm test:integration`).
//
//   node scripts/openproject-it.mjs start <major>   e.g. 18
//   node scripts/openproject-it.mjs stop
//
// start pulls openproject/openproject:<major>, runs it on localhost:8080, waits until it is healthy,
// then one `rails runner` (as the image's user `app`) creates an API token for the seeded admin and
// enables time tracking (the `costs` module) on demo-project. In GitHub Actions it writes
// OPENPROJECT_IT_URL, OPENPROJECT_IT_API_KEY (masked) and OPENPROJECT_IT_VERSION to $GITHUB_ENV;
// elsewhere it prints them as export lines. Everything it creates lives and dies with the container.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CONTAINER = 'openproject-it';
const PORT = 8080;
const BASE_URL = `http://localhost:${PORT}`;
const HEALTH_TIMEOUT_S = 900;
const SETUP_RUBY = `
user = User.find_by!(login: "admin")
token = Token::API.new(user: user)
token.token_name = "integration" if token.respond_to?(:token_name=)
token.save!
project = Project.find_by!(identifier: "demo-project")
project.enabled_module_names |= ["costs"]
project.save!
puts "OPENPROJECT_IT_TOKEN=#{token.plain_value}"
`;

/** Run docker; `capture` returns stdout/stderr instead of streaming them. Throws if docker cannot start. */
function docker(args, { capture = false } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (result.error) throw new Error(`docker ${args[0]} could not run: ${result.error.message}`);
  return result;
}

function containerExists() {
  const result = docker(['ps', '-aq', '--filter', `name=^${CONTAINER}$`], { capture: true });
  if (result.status !== 0) throw new Error(`docker ps failed: ${result.stderr.trim()}`);
  return result.stdout.trim() !== '';
}

function removeContainer() {
  // --volumes: the image declares its database and assets as volumes, which rm keeps otherwise.
  const result = docker(['rm', '--force', '--volumes', CONTAINER], { capture: true });
  if (result.status !== 0) throw new Error(`docker rm failed: ${result.stderr.trim()}`);
}

function printLogTail() {
  console.error(`--- last 150 lines of the ${CONTAINER} log:`);
  docker(['logs', '--tail', '150', CONTAINER]);
}

async function waitUntilHealthy(startedAt) {
  let last = 'no answer yet';
  for (;;) {
    try {
      const res = await fetch(`${BASE_URL}/health_checks/default`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      // Expected while the container boots (connection refused or reset); kept for the timeout message.
      last = err instanceof Error ? (err.cause?.code ?? err.message) : String(err);
    }
    if ((Date.now() - startedAt) / 1000 > HEALTH_TIMEOUT_S) {
      throw new Error(`OpenProject not healthy after ${HEALTH_TIMEOUT_S} s (last: ${last})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

function createTokenAndEnableModules() {
  const dir = mkdtempSync(join(tmpdir(), 'openproject-it-'));
  try {
    const file = join(dir, 'setup.rb');
    writeFileSync(file, SETUP_RUBY);
    const copy = docker(['cp', file, `${CONTAINER}:/tmp/openproject-it.rb`], { capture: true });
    if (copy.status !== 0) throw new Error(`docker cp failed: ${copy.stderr.trim()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const run = docker(
    ['exec', '-u', 'app', CONTAINER, 'bash', '-c', 'cd /app && bundle exec rails runner /tmp/openproject-it.rb'],
    { capture: true },
  );
  if (run.status !== 0) {
    throw new Error(`rails runner failed (exit ${run.status}):\n${run.stderr.split('\n').slice(-40).join('\n')}`);
  }
  const token = /^OPENPROJECT_IT_TOKEN=(\S+)$/m.exec(run.stdout)?.[1];
  if (!token) throw new Error(`rails runner printed no token:\n${run.stderr.split('\n').slice(-40).join('\n')}`);
  return token;
}

function publish(token, major) {
  const vars = { OPENPROJECT_IT_URL: BASE_URL, OPENPROJECT_IT_API_KEY: token, OPENPROJECT_IT_VERSION: major };
  if (process.env.GITHUB_ENV) {
    console.log(`::add-mask::${token}`);
    appendFileSync(process.env.GITHUB_ENV, Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(''));
    console.log('OPENPROJECT_IT_URL, OPENPROJECT_IT_API_KEY and OPENPROJECT_IT_VERSION written to $GITHUB_ENV');
  } else {
    for (const [k, v] of Object.entries(vars)) console.log(`export ${k}=${v}`);
  }
}

async function start(major) {
  if (!/^\d+$/.test(major ?? '')) throw new Error('Usage: node scripts/openproject-it.mjs start <major>, e.g. 18');
  const image = `openproject/openproject:${major}`;
  const t0 = Date.now();
  if (docker(['pull', '--quiet', image]).status !== 0) throw new Error(`docker pull failed for ${image}`);
  const t1 = Date.now();
  if (containerExists()) removeContainer();
  const run = docker([
    // Loopback only: the instance keeps the seeded admin/admin login.
    'run', '-d', '--name', CONTAINER, '-p', `127.0.0.1:${PORT}:80`,
    '-e', `SECRET_KEY_BASE=${randomBytes(64).toString('hex')}`,
    '-e', `OPENPROJECT_HOST__NAME=localhost:${PORT}`,
    '-e', 'OPENPROJECT_HTTPS=false',
    '-e', 'OPENPROJECT_DEFAULT__LANGUAGE=en',
    '-e', 'OPENPROJECT_SEED__ADMIN__USER__PASSWORD__RESET=false',
    image,
  ], { capture: true });
  if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr.trim()}`);
  try {
    await waitUntilHealthy(t1);
    const t2 = Date.now();
    const token = createTokenAndEnableModules();
    const s = (a, b) => Math.round((b - a) / 1000);
    console.log(`OpenProject ${major}: pull ${s(t0, t1)} s, boot ${s(t1, t2)} s, token and modules ${s(t2, Date.now())} s`);
    publish(token, major);
  } catch (err) {
    printLogTail();
    throw err;
  }
}

function stop() {
  if (!containerExists()) {
    console.log(`No ${CONTAINER} container.`);
    return;
  }
  removeContainer();
  console.log(`Removed ${CONTAINER}.`);
}

const [command, major] = process.argv.slice(2);
try {
  if (command === 'start') await start(major);
  else if (command === 'stop') stop();
  else throw new Error('Usage: node scripts/openproject-it.mjs start <major> | stop');
} catch (err) {
  console.error(`openproject-it: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
