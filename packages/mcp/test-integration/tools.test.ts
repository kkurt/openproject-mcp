/**
 * Integration tests: every MCP tool of the built server (packages/mcp/dist/bin.js) against a real,
 * throwaway OpenProject started by `node scripts/openproject-it.mjs start <major>`. They create and
 * change data, so they refuse any instance that is not on localhost. Not part of `pnpm test`; run
 * `pnpm build && pnpm test:integration` (see CONTRIBUTING.md).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Json = Record<string, unknown>;
interface Named {
  id: number;
  name: string;
}
interface Relation {
  type: string;
  targetId: number;
}

const REFUSAL =
  'Integration tests write to OpenProject: set OPENPROJECT_IT_URL to a disposable instance on localhost ' +
  '(see CONTRIBUTING.md)';
const SERVER = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
// Seed data of OpenProject's Docker image (14 and 18 alike).
const DEMO = 'demo-project';
const SCRUM = 'your-scrum-project';
const ADMIN = 'OpenProject Admin';

/** The instance under test, from OPENPROJECT_IT_*; never the OPENPROJECT_* a developer has configured. */
function target(): { url: string; apiKey: string; major: number } {
  const url = process.env.OPENPROJECT_IT_URL ?? '';
  const apiKey = process.env.OPENPROJECT_IT_API_KEY ?? '';
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  if (!['localhost', '127.0.0.1'].includes(host) || !apiKey) throw new Error(REFUSAL);
  const major = Number(process.env.OPENPROJECT_IT_VERSION);
  if (!Number.isInteger(major) || major <= 0) {
    throw new Error('Set OPENPROJECT_IT_VERSION to the major version of the OpenProject under test, e.g. 18.');
  }
  return { url: url.replace(/\/+$/, ''), apiKey, major };
}

let op: ReturnType<typeof target>;
let client: Client | undefined;
const called = new Set<string>();

async function call(name: string, args: Json = {}) {
  if (!client) throw new Error('No MCP client: beforeAll failed.');
  called.add(name);
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === 'text')?.text ?? '';
  return { isError: res.isError === true, text, json: <T>() => JSON.parse(text) as T };
}

/** Calls a tool that must succeed and returns its JSON result. */
async function ok<T = Json>(name: string, args: Json = {}): Promise<T> {
  const res = await call(name, args);
  expect(res.isError, `${name} failed: ${res.text}`).toBe(false);
  return res.json<T>();
}

let first = 0;
let second = 0;
let created = 0;

beforeAll(async () => {
  op = target();
  client = new Client({ name: 'integration-test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { OPENPROJECT_URL: op.url, OPENPROJECT_API_KEY: op.apiKey, OPENPROJECT_NO_ENV_FILE: '1' },
    }),
  );
});

afterAll(async () => {
  await client?.close();
});

describe('read tools', () => {
  it('list_projects, list_statuses, list_types and list_priorities return the seed data', async () => {
    const projects = await ok<Array<{ identifier: string }>>('list_projects');
    expect(projects.map((p) => p.identifier)).toEqual(expect.arrayContaining([DEMO, SCRUM]));
    const statuses = await ok<Named[]>('list_statuses');
    expect(statuses.map((s) => s.name)).toEqual(expect.arrayContaining(['New', 'In progress', 'Closed']));
    expect((await ok<Named[]>('list_types')).map((t) => t.name)).toContain('Task');
    expect((await ok<Named[]>('list_priorities')).map((p) => p.name)).toContain('Normal');
  });

  it('list_work_packages, get_work_package and get_next_work_package', async () => {
    const list = await ok<{ total: number; workPackages: Array<{ id: number }> }>('list_work_packages', { projectId: DEMO });
    expect(list.total).toBeGreaterThan(1);
    const ids = list.workPackages.map((w) => w.id);
    first = ids[0] ?? 0;
    second = ids[1] ?? 0;
    const wp = await ok<{ id: number; comments: unknown; relations: unknown; attachments: unknown }>('get_work_package', {
      id: first,
    });
    expect(wp.id).toBe(first);
    expect([wp.comments, wp.relations, wp.attachments].every(Array.isArray)).toBe(true);
    const next = await ok<{ next: { id: number } | null }>('get_next_work_package', { projectId: DEMO });
    expect(typeof next.next?.id).toBe('number');
  });

  it('get_work_package_schema for an existing and for a new work package', async () => {
    for (const args of [{ workPackageId: first }, { projectId: DEMO, type: 'Task' }]) {
      const schema = await ok<{ fields: Array<{ key: string }> }>('get_work_package_schema', args);
      expect(schema.fields.map((f) => f.key)).toContain('subject');
    }
  });

  it('get_allowed_status_transitions, get_journal, list_assignees and list_versions', async () => {
    expect((await ok<Named[]>('get_allowed_status_transitions', { workPackageId: first })).length).toBeGreaterThan(0);
    expect((await ok<unknown[]>('get_journal', { workPackageId: first })).length).toBeGreaterThan(0);
    expect((await ok<Named[]>('list_assignees', { projectId: DEMO })).map((a) => a.name)).toContain(ADMIN);
    expect(Array.isArray(await ok<unknown>('list_versions', { projectId: DEMO }))).toBe(true);
  });

  it('list_sprints works on OpenProject 18 and later only', async () => {
    const res = await call('list_sprints', { projectId: SCRUM });
    if (op.major >= 18) {
      expect(res.isError, res.text).toBe(false);
      expect(Array.isArray(res.json())).toBe(true);
    } else {
      // Only OpenProject's own 404 for the missing endpoint counts, not any failure.
      expect(res.isError).toBe(true);
      expect(res.text).toContain('The requested resource could not be found.');
    }
  });

  it('list_boards, get_board, list_board_column and get_next_board_card', async () => {
    const boards = await ok<Array<{ name: string; columns: Array<{ name: string }> }>>('list_boards', { projectId: DEMO });
    const board = boards.find((b) => b.columns.length > 0);
    expect(board, 'a seeded board with columns').toBeDefined();
    const boardName = board?.name ?? '';
    const columnName = board?.columns[0]?.name ?? '';
    expect((await ok<{ name: string }>('get_board', { projectId: DEMO, name: boardName })).name).toBe(boardName);
    const column = await ok<{ total: number }>('list_board_column', { projectId: DEMO, boardName, columnName });
    expect(column.total).toBeGreaterThan(0);
    const card = await ok<{ next: unknown }>('get_next_board_card', { projectId: DEMO, boardName, columnName });
    expect(card.next).not.toBeNull();
  });
});

describe('write tools', () => {
  it('create_work_package, add_comment, update_work_package, assign_work_package and start_work_package', async () => {
    const res = await ok<{ workPackage: { id: number } }>('create_work_package', {
      projectId: DEMO,
      type: 'Task',
      subject: 'Integration test',
    });
    created = res.workPackage.id;
    expect(created).toBeGreaterThan(0);
    expect(await ok('add_comment', { workPackageId: created, markdown: 'Integration comment.' })).toMatchObject({ ok: true });
    const edited = await ok<{ workPackage: { subject: string } }>('update_work_package', {
      workPackageId: created,
      subject: 'Integration test (edited)',
    });
    expect(edited.workPackage.subject).toBe('Integration test (edited)');
    const assigned = await ok<{ workPackage: { assignee: string } }>('assign_work_package', { workPackageId: created, assignee: 'me' });
    expect(assigned.workPackage.assignee).toBe(ADMIN);
    const started = await ok<{ workPackage: { status: string } }>('start_work_package', { workPackageId: created });
    expect(started.workPackage.status).toBe('In progress');
  });

  it('create_relation, read back from both work packages', async () => {
    const preview = await ok('create_relation', { workPackageId: created, type: 'relates', targetId: first, dryRun: true });
    expect(preview).toMatchObject({ canAddRelation: true, existing: [] });
    await ok('create_relation', { workPackageId: created, type: 'relates', targetId: first });
    // OpenProject keeps one relation per pair of work packages, so blocks goes to another one.
    await ok('create_relation', { workPackageId: created, type: 'blocks', targetId: second });
    const mine = await ok<{ relations: Relation[] }>('get_work_package', { id: created });
    expect(mine.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'relates', targetId: first }),
        expect.objectContaining({ type: 'blocks', targetId: second }),
      ]),
    );
    const theirs = await ok<{ relations: Relation[] }>('get_work_package', { id: second });
    expect(theirs.relations).toContainEqual(expect.objectContaining({ type: 'blocked', targetId: created }));
  });

  it('log_time, then list_time_entries by work package and by project', async () => {
    // Time on another work package too, so that an ignored work package filter shows up.
    await ok('log_time', { workPackageId: first, hours: 0.25, comment: 'Integration test.' });
    await ok('log_time', { workPackageId: created, hours: 0.5, comment: 'Integration test.' });
    expect(await ok('list_time_entries', { workPackageId: created })).toMatchObject({
      total: 1,
      hoursOnPage: 0.5,
      timeEntries: [{ workPackageId: created, hours: 0.5 }],
    });
    const inProject = await ok<{ timeEntries: Array<{ workPackageId: number }> }>('list_time_entries', { projectId: DEMO });
    expect(inProject.timeEntries.map((e) => e.workPackageId)).toEqual(expect.arrayContaining([first, created]));
    // Nothing is logged in the other project, so an ignored project filter shows up here.
    expect(await ok('list_time_entries', { projectId: SCRUM })).toMatchObject({ total: 0, timeEntries: [] });
  });

  it('list_time_entries says so when time tracking is off in the project', async () => {
    const { workPackages } = await ok<{ workPackages: Array<{ id: number }> }>('list_work_packages', { projectId: SCRUM });
    const id = workPackages[0]?.id;
    const res = await call('list_time_entries', { workPackageId: id });
    expect(res.isError, res.text).toBe(true);
    expect(res.text).toContain(`Work package ${id} shows this user no time entries`);
  });

  it('update_work_package_status refuses a protected transition', async () => {
    const res = await call('update_work_package_status', { workPackageId: created, status: 'Closed' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('PROTECTED');
  });

  it('get_attachment reads a file uploaded to the work package', async () => {
    const form = new FormData();
    form.append('metadata', JSON.stringify({ fileName: 'integration.txt' }));
    form.append('file', new Blob(['hello from the integration test\n'], { type: 'text/plain' }), 'integration.txt');
    const upload = await fetch(`${op.url}/api/v3/work_packages/${created}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`apikey:${op.apiKey}`).toString('base64')}` },
      body: form,
    });
    expect(upload.status).toBe(201);
    const { id } = (await upload.json()) as { id: number };
    const res = await call('get_attachment', { attachmentId: id });
    expect(res.isError, res.text).toBe(false);
    expect(res.text).toContain('hello from the integration test');
  });
});

describe('--doctor', () => {
  it('passes with the right API key, and blames a wrong one', () => {
    const doctor = (apiKey: string) => {
      const env = { ...process.env, OPENPROJECT_URL: op.url, OPENPROJECT_API_KEY: apiKey, OPENPROJECT_NO_ENV_FILE: '1' };
      const { status, stdout } = spawnSync(process.execPath, [SERVER, '--doctor'], { env, encoding: 'utf8', timeout: 30_000 });
      return { status, stdout };
    };
    const right = doctor(op.apiKey);
    expect(right.stdout).toContain('All checks passed');
    expect(right.status).toBe(0);
    const wrong = doctor('not-the-api-key');
    expect(wrong.stdout).toContain('✗ auth FAILED');
    expect(wrong.stdout).toContain('the API key is wrong or revoked');
    expect(wrong.status).toBe(2);
  });
});

describe('coverage', () => {
  it('called every tool the server lists', async () => {
    if (!client) throw new Error('No MCP client: beforeAll failed.');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).filter((name) => !called.has(name))).toEqual([]);
  });
});
