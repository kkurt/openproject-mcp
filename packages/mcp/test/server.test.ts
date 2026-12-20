import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { UnprocessableError, errorFromResponse, type OpenProjectClient } from '@openproject-agent/core';
import { PassThrough } from 'node:stream';
import { createServer, exitWhenStdinCloses } from '@openproject-agent/mcp';

const summary = {
  id: 42,
  type: 'Bug',
  subject: 'Fix the login crash',
  status: 'New',
  priority: 'High',
  assignee: 'Alice',
  updatedAt: '2024-01-02T00:00:00Z',
  dueDate: null,
  url: 'https://op.test/work_packages/42',
};

const detail = {
  ...summary,
  description: 'Steps to reproduce',
  project: { id: 3, name: 'Demo' },
  author: 'Bob',
  createdAt: null,
  startDate: null,
  dueDate: null,
  estimatedHours: null,
  percentageDone: null,
  lockVersion: 3,
  customFields: {},
  comments: [],
  relations: [],
  attachments: [],
};

function makeMockClient(overrides: Record<string, unknown> = {}) {
  return {
    listProjects: vi.fn(async () => [
      { id: 3, identifier: 'demo', name: 'Demo', active: true, description: null, url: 'https://op.test/projects/demo' },
    ]),
    listWorkPackages: vi.fn(async () => ({ total: 1, count: 1, pageSize: 50, offset: 1, elements: [summary] })),
    getWorkPackage: vi.fn(async () => detail),
    listStatuses: vi.fn(async () => [
      { id: 12, name: 'In progress', isClosed: false },
      { id: 99, name: 'Closed', isClosed: true },
    ]),
    listTypes: vi.fn(async () => [{ id: 1, name: 'Bug' }]),
    listAssignees: vi.fn(async () => [{ id: 5, name: 'Ayşe Demir', type: 'User' }]),
    listPriorities: vi.fn(async () => [{ id: 8, name: 'High' }]),
    listSprints: vi.fn(async () => [
      { id: 3, name: 'Sprint 11', status: 'active', startDate: '2026-12-14', finishDate: '2026-12-27' },
    ]),
    listVersions: vi.fn(async () => [{ id: 7, name: 'v1.0', status: 'open', startDate: null, endDate: '2027-01-31' }]),
    getAllowedStatusTransitions: vi.fn(async () => [{ id: 12, name: 'In progress' }]),
    addComment: vi.fn(async () => ({ id: 100, author: 'Me', comment: 'noted', createdAt: null })),
    updateStatus: vi.fn(async () => summary),
    assign: vi.fn(async () => summary),
    logTime: vi.fn(async () => undefined),
    downloadAttachment: vi.fn(async () => ({
      id: 52,
      fileName: '1.png',
      contentType: 'image/png',
      fileSize: 7,
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    })),
    listBoards: vi.fn(async () => [
      { id: 18, name: 'Kanban', projectIdentifier: 'demo', columns: [{ name: 'New', queryId: 55, statusId: 1, position: 1 }] },
    ]),
    getBoard: vi.fn(async () => ({
      id: 18,
      name: 'Kanban',
      projectIdentifier: 'demo',
      columns: [{ name: 'New', queryId: 55, statusId: 1, position: 1 }],
    })),
    listBoardColumnWorkPackages: vi.fn(async () => ({ total: 1, count: 1, pageSize: 50, offset: 1, elements: [summary] })),
    getJournal: vi.fn(async () => [
      { id: 629, kind: 'change', author: 'K', authorId: 9, comment: '', details: ['Status changed from New to Developed'], version: 1, internal: false, createdAt: null },
    ]),
    getWorkPackageSchema: vi.fn(async () => ({
      id: '6-7',
      fields: [{ key: 'subject', name: 'Subject', type: 'String', required: true, writable: true }],
      customFields: [],
    })),
    getNewWorkPackageSchema: vi.fn(async () => ({
      id: '9-1',
      fields: [],
      customFields: [
        { key: 'customField2', name: 'Risk', type: 'CustomOption', required: true, writable: true, allowedValues: ['Low', 'High'] },
      ],
    })),
    createWorkPackage: vi.fn(async () => summary),
    previewWorkPackageCreate: vi.fn(async () => ({
      customFields: {},
      validationErrors: [{ field: 'customField2', message: "Risk can't be blank." }],
    })),
    previewWorkPackageEdit: vi.fn(async () => ({
      workPackageId: 42,
      lockVersion: 3,
      changes: { subject: { from: 'Fix the login crash', to: 'Renamed' } },
      validationErrors: [],
    })),
    editWorkPackage: vi.fn(async () => ({
      workPackage: summary,
      changes: { subject: { from: 'Fix the login crash', to: 'Renamed' } },
      lockVersion: 4,
    })),
    createRelation: vi.fn(async () => ({ id: 501, type: 'blocks', targetId: 50, targetSubject: 'Deploy', description: null })),
    previewRelation: vi.fn(async () => ({
      workPackage: summary,
      target: { ...summary, id: 50, subject: 'Deploy' },
      type: 'blocks',
      description: null,
      lag: null,
      canAddRelation: true,
      existing: [],
    })),
    listTimeEntries: vi.fn(async () => ({
      total: 3,
      count: 2,
      pageSize: 2,
      offset: 1,
      elements: [
        { id: 9, spentOn: '2026-12-18', hours: 1.5, comment: null, user: 'Alice', userId: 5, workPackageId: 42, workPackageSubject: 'Fix', project: 'Demo', activity: null },
        { id: 8, spentOn: '2026-12-17', hours: 2.25, comment: null, user: 'Alice', userId: 5, workPackageId: 42, workPackageSubject: 'Fix', project: 'Demo', activity: null },
      ],
    })),
    ...overrides,
  };
}

type MockClient = ReturnType<typeof makeMockClient>;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function harness(
  opts: { readOnly?: boolean; protectedTransitions?: string[]; client?: Record<string, unknown> } = {},
): Promise<{ mcpClient: Client; mock: MockClient }> {
  const mock = makeMockClient(opts.client);
  const server = createServer({
    client: mock as unknown as OpenProjectClient,
    readOnly: opts.readOnly ?? false,
    protectedTransitions: opts.protectedTransitions ?? ['Closed', 'Rejected'],
    startStatus: 'In progress',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  cleanups.push(async () => {
    await mcpClient.close();
    await server.close();
  });
  return { mcpClient, mock };
}

async function call(mcpClient: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await mcpClient.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  const text = content.find((c) => c.type === 'text')?.text ?? '';
  return { isError: res.isError === true, text, content, json: () => JSON.parse(text) as Record<string, unknown> };
}

describe('tool registration', () => {
  it('registers every read and write tool with a valid JSON input schema', async () => {
    const { mcpClient } = await harness();
    const { tools } = await mcpClient.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'add_comment',
        'assign_work_package',
        'create_relation',
        'create_work_package',
        'get_allowed_status_transitions',
        'get_attachment',
        'get_board',
        'get_journal',
        'get_next_board_card',
        'get_next_work_package',
        'get_work_package',
        'get_work_package_schema',
        'list_assignees',
        'list_board_column',
        'list_boards',
        'list_priorities',
        'list_projects',
        'list_sprints',
        'list_statuses',
        'list_time_entries',
        'list_types',
        'list_versions',
        'list_work_packages',
        'log_time',
        'start_work_package',
        'update_work_package',
        'update_work_package_status',
      ].sort(),
    );
    // zod -> JSON schema conversion actually happened.
    const listWp = tools.find((t) => t.name === 'list_work_packages');
    expect(listWp?.inputSchema?.properties).toHaveProperty('projectId');
    expect(listWp?.inputSchema?.properties).toHaveProperty('statuses');
  });
});

describe('exitWhenStdinCloses', () => {
  it('exits with code 0 only once stdin closes', async () => {
    const stdin = new PassThrough();
    const exit = vi.fn();
    exitWhenStdinCloses(stdin, exit);
    stdin.resume();

    stdin.write('still connected');
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).not.toHaveBeenCalled();

    stdin.end();
    await new Promise((resolve) => stdin.once('close', resolve));
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});

describe('read tools return compact DTOs', () => {
  it('list_projects', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'list_projects');
    expect(json()).toEqual([
      { id: 3, identifier: 'demo', name: 'Demo', active: true, description: null, url: 'https://op.test/projects/demo' },
    ]);
  });

  it('list_work_packages wraps summaries with paging info', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'list_work_packages', { projectId: 'demo', types: ['Bug'] });
    expect(json()).toMatchObject({ total: 1, workPackages: [summary] });
    expect(mock.listWorkPackages).toHaveBeenCalledWith('demo', expect.objectContaining({ types: ['Bug'] }));
  });

  it('get_work_package returns full detail', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'get_work_package', { id: 42 });
    expect(json()).toMatchObject({ id: 42, description: 'Steps to reproduce', lockVersion: 3 });
  });

  it('list_work_packages passes due-date bounds and assignee none', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'list_work_packages', {
      projectId: 'demo',
      dueAfter: '2026-12-01',
      dueBefore: '2026-12-31',
      assignee: 'none',
    });
    expect(res.isError).toBe(false);
    expect(mock.listWorkPackages).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({ dueAfter: '2026-12-01', dueBefore: '2026-12-31', assignee: 'none' }),
    );
  });

  it('get_next_work_package passes due-date bounds too', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'get_next_work_package', { projectId: 'demo', dueBefore: '2026-12-19' });
    expect(res.isError).toBe(false);
    expect(mock.listWorkPackages).toHaveBeenCalledWith('demo', expect.objectContaining({ dueBefore: '2026-12-19' }));
  });

  it('list_work_packages rejects dueAfter later than dueBefore', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'list_work_packages', {
      projectId: 'demo',
      dueAfter: '2026-12-31',
      dueBefore: '2026-12-01',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toBe('dueAfter (2026-12-31) is later than dueBefore (2026-12-01).');
    expect(mock.listWorkPackages).not.toHaveBeenCalled();
  });

  it('get_next_work_package rejects dueAfter later than dueBefore', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'get_next_work_package', {
      projectId: 'demo',
      dueAfter: '2026-12-31',
      dueBefore: '2026-12-01',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toBe('dueAfter (2026-12-31) is later than dueBefore (2026-12-01).');
    expect(mock.listWorkPackages).not.toHaveBeenCalled();
  });

  it('list_work_packages rejects a malformed date', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'list_work_packages', { projectId: 'demo', dueBefore: '19.12.2026' });
    expect(res.isError).toBe(true);
    expect(mock.listWorkPackages).not.toHaveBeenCalled();
  });

  it("list_assignees returns the project's assignees", async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'list_assignees', { projectId: 'demo' });
    expect(json()).toEqual([{ id: 5, name: 'Ayşe Demir', type: 'User' }]);
    expect(mock.listAssignees).toHaveBeenCalledWith('demo');
  });

  it('list_assignees rejects an empty projectId', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'list_assignees', { projectId: '' });
    expect(res.isError).toBe(true);
    expect(mock.listAssignees).not.toHaveBeenCalled();
  });

  it("list_sprints and list_versions return the project's sprints and versions", async () => {
    const { mcpClient, mock } = await harness();
    const sprints = await call(mcpClient, 'list_sprints', { projectId: 'demo' });
    expect(sprints.json()).toEqual([
      { id: 3, name: 'Sprint 11', status: 'active', startDate: '2026-12-14', finishDate: '2026-12-27' },
    ]);
    expect(mock.listSprints).toHaveBeenCalledWith('demo');
    const versions = await call(mcpClient, 'list_versions', { projectId: 'demo' });
    expect(versions.json()).toEqual([{ id: 7, name: 'v1.0', status: 'open', startDate: null, endDate: '2027-01-31' }]);
    expect(mock.listVersions).toHaveBeenCalledWith('demo');
    expect((await call(mcpClient, 'list_sprints', { projectId: '' })).isError).toBe(true);
  });

  it('list_work_packages and get_next_work_package pass the sprint and version filters', async () => {
    const { mcpClient, mock } = await harness();
    await call(mcpClient, 'list_work_packages', { projectId: 'demo', sprint: 'Sprint 11', version: 'none' });
    expect(mock.listWorkPackages).toHaveBeenLastCalledWith(
      'demo',
      expect.objectContaining({ sprint: 'Sprint 11', version: 'none' }),
    );
    await call(mcpClient, 'get_next_work_package', { projectId: 'demo', sprint: '3' });
    expect(mock.listWorkPackages).toHaveBeenLastCalledWith('demo', expect.objectContaining({ sprint: '3' }));
  });
});

describe('write tools: dryRun and read-only', () => {
  it('add_comment dryRun previews without writing', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'add_comment', { workPackageId: 42, markdown: 'hello', dryRun: true });
    expect(json()).toMatchObject({ dryRun: true, action: 'add_comment', markdown: 'hello' });
    expect(mock.addComment).not.toHaveBeenCalled();
  });

  it('add_comment actually writes when not dryRun', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'add_comment', { workPackageId: 42, markdown: 'hello' });
    expect(json()).toMatchObject({ ok: true });
    expect(mock.addComment).toHaveBeenCalledWith(42, 'hello');
  });

  it('read-only mode refuses a real write', async () => {
    const { mcpClient, mock } = await harness({ readOnly: true });
    const { isError, text } = await call(mcpClient, 'add_comment', { workPackageId: 42, markdown: 'hello' });
    expect(isError).toBe(true);
    expect(text).toMatch(/read-only/i);
    expect(mock.addComment).not.toHaveBeenCalled();
  });
});

describe('status transition safety', () => {
  it('refuses a protected transition (Closed) even outside dryRun', async () => {
    const { mcpClient, mock } = await harness();
    const { isError, text } = await call(mcpClient, 'update_work_package_status', { workPackageId: 42, status: 'Closed' });
    expect(isError).toBe(true);
    expect(text).toMatch(/PROTECTED/);
    expect(mock.updateStatus).not.toHaveBeenCalled();
  });

  it('refuses a transition the form does not allow', async () => {
    const { mcpClient, mock } = await harness({
      client: { getAllowedStatusTransitions: vi.fn(async () => [{ id: 15, name: 'Developed' }]) },
    });
    const { isError, text } = await call(mcpClient, 'update_work_package_status', { workPackageId: 42, status: 'In progress' });
    expect(isError).toBe(true);
    expect(text).toMatch(/not allowed/);
    expect(mock.updateStatus).not.toHaveBeenCalled();
  });

  it('performs an allowed, non-protected transition', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'update_work_package_status', { workPackageId: 42, status: 'In progress' });
    expect(json()).toMatchObject({ ok: true });
    expect(mock.updateStatus).toHaveBeenCalledWith(42, 'In progress');
  });

  it('get_allowed_status_transitions surfaces the form values', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'get_allowed_status_transitions', { workPackageId: 42 });
    expect(json()).toEqual([{ id: 12, name: 'In progress' }]);
  });

  it('start_work_package moves the WP to the configured start status', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'start_work_package', { workPackageId: 42 });
    expect(json()).toMatchObject({ ok: true });
    expect(mock.updateStatus).toHaveBeenCalledWith(42, 'In progress');
  });

  it('start_work_package dryRun previews without writing', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'start_work_package', { workPackageId: 42, dryRun: true });
    expect(json()).toMatchObject({ dryRun: true, wouldTransitionTo: 'In progress' });
    expect(mock.updateStatus).not.toHaveBeenCalled();
  });
});

describe('get_attachment', () => {
  it('returns an image as a viewable image content block', async () => {
    const { mcpClient } = await harness();
    const { content } = await call(mcpClient, 'get_attachment', { attachmentId: 52 });
    const image = content.find((c) => c.type === 'image');
    expect(image?.mimeType).toBe('image/png');
    expect(typeof image?.data).toBe('string');
  });

  it('inlines a text attachment', async () => {
    const { mcpClient } = await harness({
      client: {
        downloadAttachment: vi.fn(async () => ({
          id: 9,
          fileName: 'error.log',
          contentType: 'text/plain',
          fileSize: 5,
          data: Buffer.from('boom!'),
        })),
      },
    });
    const { text } = await call(mcpClient, 'get_attachment', { attachmentId: 9 });
    expect(text).toContain('error.log');
    expect(text).toContain('boom!');
  });

  it('does not inline an oversized attachment', async () => {
    const { mcpClient } = await harness({
      client: {
        downloadAttachment: vi.fn(async () => ({
          id: 9,
          fileName: 'big.bin',
          contentType: 'application/octet-stream',
          fileSize: 100,
          data: Buffer.alloc(100),
        })),
      },
    });
    const { text } = await call(mcpClient, 'get_attachment', { attachmentId: 9, maxBytes: 10 });
    expect(text).toMatch(/not inlined/);
  });
});

describe('journal / schema / create tools', () => {
  it('get_journal returns change entries with detail lines', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'get_journal', { workPackageId: 287 });
    expect(json()).toMatchObject([{ id: 629, kind: 'change', details: ['Status changed from New to Developed'] }]);
  });

  it('get_work_package_schema returns the compact schema', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'get_work_package_schema', { workPackageId: 42 });
    expect(json()).toMatchObject({ id: '6-7', fields: [{ key: 'subject' }] });
  });

  it('get_work_package_schema with projectId and type reads the new work package schema', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'get_work_package_schema', { projectId: 'demo', type: 'Task' });
    expect(json()).toMatchObject({ id: '9-1', customFields: [{ key: 'customField2', allowedValues: ['Low', 'High'] }] });
    expect(mock.getNewWorkPackageSchema).toHaveBeenCalledWith('demo', 'Task');
    expect(mock.getWorkPackageSchema).not.toHaveBeenCalled();
  });

  it('get_work_package_schema needs either workPackageId or projectId and type', async () => {
    const { mcpClient, mock } = await harness();
    for (const args of [{}, { projectId: 'demo' }, { workPackageId: 42, projectId: 'demo', type: 'Task' }]) {
      const { isError, text } = await call(mcpClient, 'get_work_package_schema', args);
      expect(isError).toBe(true);
      expect(text).toBe('Pass either workPackageId, or projectId and type (for a work package that does not exist yet).');
    }
    expect(mock.getWorkPackageSchema).not.toHaveBeenCalled();
    expect(mock.getNewWorkPackageSchema).not.toHaveBeenCalled();
  });

  it('get_work_package_schema and create_work_package reject an empty projectId', async () => {
    const { mcpClient, mock } = await harness();
    const schema = await call(mcpClient, 'get_work_package_schema', { projectId: '', type: 'Task' });
    expect(schema.isError).toBe(true);
    const create = await call(mcpClient, 'create_work_package', { projectId: '', type: 'Task', subject: 'X' });
    expect(create.isError).toBe(true);
    expect(mock.getNewWorkPackageSchema).not.toHaveBeenCalled();
    expect(mock.createWorkPackage).not.toHaveBeenCalled();
  });

  it('create_work_package dryRun previews without writing', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'create_work_package', {
      projectId: 'demo',
      type: 'Feature',
      subject: 'Yeni istek',
      dryRun: true,
    });
    expect(mock.previewWorkPackageCreate).toHaveBeenCalledWith('demo', { type: 'Feature', subject: 'Yeni istek' });
    expect(json()).toMatchObject({
      dryRun: true,
      action: 'create_work_package',
      subject: 'Yeni istek',
      validationErrors: [{ field: 'customField2' }],
    });
    expect(mock.createWorkPackage).not.toHaveBeenCalled();
  });

  it('create_work_package writes when allowed and refuses in read-only', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'create_work_package', { projectId: 'demo', type: 'Bug', subject: 'X' });
    expect(json()).toMatchObject({ ok: true });
    expect(mock.createWorkPackage).toHaveBeenCalledWith('demo', expect.objectContaining({ type: 'Bug', subject: 'X' }));

    const ro = await harness({ readOnly: true });
    const res = await call(ro.mcpClient, 'create_work_package', { projectId: 'demo', type: 'Bug', subject: 'X' });
    expect(res.isError).toBe(true);
    expect(ro.mock.createWorkPackage).not.toHaveBeenCalled();
    const preview = await call(ro.mcpClient, 'create_work_package', { projectId: 'demo', type: 'Bug', subject: 'X', dryRun: true });
    expect(preview.isError).toBe(false);
    expect(ro.mock.previewWorkPackageCreate).toHaveBeenCalledWith('demo', { type: 'Bug', subject: 'X' });
  });

  it('create_work_package passes custom fields through', async () => {
    const { mcpClient, mock } = await harness();
    await call(mcpClient, 'create_work_package', {
      projectId: 'demo',
      type: 'Task',
      subject: 'X',
      customFields: { Risk: 'High' },
    });
    expect(mock.createWorkPackage).toHaveBeenCalledWith('demo', expect.objectContaining({ customFields: { Risk: 'High' } }));
  });

  it('create_work_package passes the sprint and version through', async () => {
    const { mcpClient, mock } = await harness();
    await call(mcpClient, 'create_work_package', {
      projectId: 'demo',
      type: 'Task',
      subject: 'X',
      sprint: 'Sprint 11',
      version: 'v1.0',
    });
    expect(mock.createWorkPackage).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({ sprint: 'Sprint 11', version: 'v1.0' }),
    );
  });

  it('create_work_package reports a rejected create readably', async () => {
    const { mcpClient } = await harness({
      client: {
        createWorkPackage: vi.fn(async () => {
          throw new UnprocessableError('Multiple field constraints have been violated.', 422, {
            details: [{ message: "Risk can't be blank." }, { message: "Subject can't be blank." }],
          });
        }),
      },
    });
    const { isError, text } = await call(mcpClient, 'create_work_package', { projectId: 'demo', type: 'Task', subject: 'X' });
    expect(isError).toBe(true);
    expect(text).toContain("Risk can't be blank.");
    expect(text).toContain("Subject can't be blank.");
  });

  it('shows a failed write note once, without repeating the server message as a detail', async () => {
    const { mcpClient } = await harness({
      client: {
        createWorkPackage: vi.fn(async () => {
          throw errorFromResponse(
            500,
            { _type: 'Error', errorIdentifier: 'urn:openproject-org:api:v3:errors:InternalServerError', message: 'An internal error has occured.' },
            { note: 'Check before retrying.' },
          );
        }),
      },
    });
    const { isError, text } = await call(mcpClient, 'create_work_package', { projectId: 'demo', type: 'Task', subject: 'X' });
    expect(isError).toBe(true);
    expect(text).toBe('An internal error has occured. Check before retrying.');
  });
});

describe('update_work_package', () => {
  it('dryRun returns the before/after diff without writing', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'update_work_package', { workPackageId: 42, subject: 'Renamed', dryRun: true });
    expect(json()).toMatchObject({
      dryRun: true,
      action: 'update_work_package',
      lockVersion: 3,
      changes: { subject: { from: 'Fix the login crash', to: 'Renamed' } },
    });
    expect(mock.previewWorkPackageEdit).toHaveBeenCalledWith(42, { subject: 'Renamed' });
    expect(mock.editWorkPackage).not.toHaveBeenCalled();
  });

  it('writes the given fields, passing null clears and lockVersion through', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'update_work_package', {
      workPackageId: 42,
      description: '## Acceptance',
      descriptionMode: 'append',
      dueDate: null,
      assignee: null,
      lockVersion: 3,
    });
    expect(json()).toMatchObject({ ok: true, lockVersion: 4, workPackage: { id: 42 } });
    expect(mock.editWorkPackage).toHaveBeenCalledWith(42, {
      description: '## Acceptance',
      descriptionMode: 'append',
      dueDate: null,
      assignee: null,
      lockVersion: 3,
    });
  });

  it('moves a work package into a sprint and clears its version', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'update_work_package', { workPackageId: 42, sprint: 'Sprint 11', version: null });
    expect(res.isError).toBe(false);
    expect(mock.editWorkPackage).toHaveBeenCalledWith(42, { sprint: 'Sprint 11', version: null });
  });

  it('refuses an update with no fields', async () => {
    const { mcpClient, mock } = await harness();
    const { isError, text } = await call(mcpClient, 'update_work_package', { workPackageId: 42, lockVersion: 3 });
    expect(isError).toBe(true);
    expect(text).toMatch(/nothing to update/i);
    const empty = await call(mcpClient, 'update_work_package', { workPackageId: 42, customFields: {} });
    expect(empty.isError).toBe(true);
    expect(mock.editWorkPackage).not.toHaveBeenCalled();
  });

  it('passes custom fields through and reports the form validation errors on dryRun', async () => {
    const { mcpClient, mock } = await harness({
      client: {
        previewWorkPackageEdit: vi.fn(async () => ({
          workPackageId: 42,
          lockVersion: 3,
          changes: { customFields: { customField1: { name: 'Related', from: [], to: ['MetaSync'] } } },
          validationErrors: [{ field: 'dueDate', message: 'Finish date must be greater than or equal to the start date.' }],
        })),
      },
    });
    const { json } = await call(mcpClient, 'update_work_package', {
      workPackageId: 42,
      customFields: { Related: ['MetaSync'] },
      dryRun: true,
    });
    expect(mock.previewWorkPackageEdit).toHaveBeenCalledWith(42, { customFields: { Related: ['MetaSync'] } });
    expect(json()).toMatchObject({
      dryRun: true,
      changes: { customFields: { customField1: { to: ['MetaSync'] } } },
      validationErrors: [{ field: 'dueDate' }],
    });
  });

  it('includes per-field details of a 422 in the error text', async () => {
    const { mcpClient } = await harness({
      client: {
        editWorkPackage: vi.fn(async () => {
          throw new UnprocessableError('Multiple field constraints have been violated.', 422, {
            details: [{ message: "Subject can't be blank." }, { message: 'Duration must be greater than 0.' }],
          });
        }),
      },
    });
    const { isError, text } = await call(mcpClient, 'update_work_package', { workPackageId: 42, subject: 'x' });
    expect(isError).toBe(true);
    expect(text).toContain('Multiple field constraints have been violated.');
    expect(text).toContain("Subject can't be blank.");
    expect(text).toContain('Duration must be greater than 0.');
  });

  it('read-only mode refuses a real update but still previews', async () => {
    const { mcpClient, mock } = await harness({ readOnly: true });
    const res = await call(mcpClient, 'update_work_package', { workPackageId: 42, subject: 'Renamed' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/read-only/i);
    expect(mock.editWorkPackage).not.toHaveBeenCalled();

    const preview = await call(mcpClient, 'update_work_package', { workPackageId: 42, subject: 'Renamed', dryRun: true });
    expect(preview.isError).toBe(false);
  });

  it('rejects malformed dates and out-of-range percentages', async () => {
    const { mcpClient, mock } = await harness();
    const badDate = await call(mcpClient, 'update_work_package', { workPackageId: 42, dueDate: '01.11.2026' });
    expect(badDate.isError).toBe(true);
    const badPct = await call(mcpClient, 'update_work_package', { workPackageId: 42, percentageDone: 120 });
    expect(badPct.isError).toBe(true);
    expect(mock.editWorkPackage).not.toHaveBeenCalled();
  });

  it('elides long description text in the reported changes', async () => {
    const long = `${'a'.repeat(1000)}TAIL`;
    const { mcpClient } = await harness({
      client: {
        editWorkPackage: vi.fn(async () => ({
          workPackage: summary,
          changes: { description: { from: 'short', to: long } },
          lockVersion: 4,
        })),
      },
    });
    const { json } = await call(mcpClient, 'update_work_package', { workPackageId: 42, description: long });
    const changes = json()['changes'] as { description: { from: string; to: string } };
    expect(changes.description.from).toBe('short');
    expect(changes.description.to.length).toBeLessThan(long.length);
    expect(changes.description.to.startsWith('aaa')).toBe(true);
    expect(changes.description.to.endsWith('TAIL')).toBe(true);
    expect(changes.description.to).toMatch(/chars omitted/);
  });
});

describe('board tools', () => {
  it('list_boards returns boards with columns', async () => {
    const { mcpClient } = await harness();
    const { json } = await call(mcpClient, 'list_boards', {});
    expect(json()).toMatchObject([{ name: 'Kanban', columns: [{ name: 'New', queryId: 55 }] }]);
  });

  it('list_board_column returns the column cards via its queryId', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'list_board_column', {
      projectId: 'demo',
      boardName: 'Kanban',
      columnName: 'New',
    });
    expect(json()).toMatchObject({ board: 'Kanban', column: 'New', workPackages: [summary] });
    expect(mock.listBoardColumnWorkPackages).toHaveBeenCalledWith('demo', 55, expect.anything());
  });

  it('list_board_column errors for an unknown column', async () => {
    const { mcpClient } = await harness();
    const { isError, text } = await call(mcpClient, 'list_board_column', {
      projectId: 'demo',
      boardName: 'Kanban',
      columnName: 'Nope',
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/no column/i);
  });
});

describe('create_relation', () => {
  it('dryRun previews without writing; read-only refuses the write', async () => {
    const { mcpClient, mock } = await harness();
    const preview = await call(mcpClient, 'create_relation', { workPackageId: 42, type: 'blocks', targetId: 50, dryRun: true });
    expect(preview.json()).toMatchObject({ dryRun: true, action: 'create_relation', canAddRelation: true, existing: [] });
    expect(mock.previewRelation).toHaveBeenCalledWith(42, { type: 'blocks', targetId: 50 });
    expect(mock.createRelation).not.toHaveBeenCalled();

    const ro = await harness({ readOnly: true });
    const res = await call(ro.mcpClient, 'create_relation', { workPackageId: 42, type: 'blocks', targetId: 50 });
    expect(res.isError).toBe(true);
    expect(ro.mock.createRelation).not.toHaveBeenCalled();
  });

  it('writes the relation with its description and lag', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'create_relation', {
      workPackageId: 42,
      type: 'precedes',
      targetId: 50,
      description: 'deploy first',
      lag: 2,
    });
    expect(json()).toMatchObject({ ok: true, relation: { id: 501 } });
    expect(mock.createRelation).toHaveBeenCalledWith(42, { type: 'precedes', targetId: 50, description: 'deploy first', lag: 2 });
  });

  it('reports a refused relation readably and rejects an unknown type', async () => {
    const refuse = vi.fn(async () => {
      throw new UnprocessableError('Work package 42 cannot be related to itself.', 422);
    });
    const { mcpClient } = await harness({ client: { createRelation: refuse } });
    const res = await call(mcpClient, 'create_relation', { workPackageId: 42, type: 'relates', targetId: 42 });
    expect(res.isError).toBe(true);
    expect(res.text).toBe('Work package 42 cannot be related to itself.');
    const bad = await call(mcpClient, 'create_relation', { workPackageId: 42, type: 'parent', targetId: 50 });
    expect(bad.isError).toBe(true);
    expect(refuse).toHaveBeenCalledTimes(1);
  });
});

describe('list_time_entries', () => {
  it('passes the filters and paging, and sums the hours on the page', async () => {
    const { mcpClient, mock } = await harness();
    const { json } = await call(mcpClient, 'list_time_entries', {
      projectId: 'demo',
      workPackageId: 42,
      user: 'me',
      spentAfter: '2026-12-01',
      spentBefore: '2026-12-31',
      limit: 2,
      offset: 1,
    });
    expect(json()).toMatchObject({ total: 3, count: 2, offset: 1, pageSize: 2, hoursOnPage: 3.75 });
    expect((json()['timeEntries'] as unknown[]).length).toBe(2);
    expect(mock.listTimeEntries).toHaveBeenCalledWith({
      projectId: 'demo',
      workPackageId: 42,
      user: 'me',
      spentAfter: '2026-12-01',
      spentBefore: '2026-12-31',
      pageSize: 2,
      offset: 1,
    });
  });

  it('rejects spentAfter later than spentBefore and a malformed date', async () => {
    const { mcpClient, mock } = await harness();
    const res = await call(mcpClient, 'list_time_entries', { spentAfter: '2026-12-31', spentBefore: '2026-12-01' });
    expect(res.isError).toBe(true);
    expect(res.text).toBe('spentAfter (2026-12-31) is later than spentBefore (2026-12-01).');
    expect((await call(mcpClient, 'list_time_entries', { spentAfter: '31.12.2026' })).isError).toBe(true);
    expect(mock.listTimeEntries).not.toHaveBeenCalled();
  });
});
