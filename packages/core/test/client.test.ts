import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { AuthError, ConflictError, NotFoundError, OpenProjectClient, UnprocessableError } from '@openproject-agent/core';
import {
  activityHal,
  editFormHal,
  formHal,
  groupHal,
  halCollection,
  priorityHal,
  relationHal,
  sprintHal,
  statusHal,
  timeEntryHal,
  typeHal,
  userHal,
  validationErrorHal,
  versionHal,
  workPackageHal,
} from './fixtures.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://op.test';
const makeClient = (): OpenProjectClient => new OpenProjectClient({ url: BASE, apiKey: 'secret', timeoutMs: 0 });

describe('pagination', () => {
  it('walks all pages, offset starting at 1', async () => {
    const page1 = Array.from({ length: 20 }, (_, i) => workPackageHal({ id: i + 1, subject: `WP ${i + 1}` }));
    const page2 = Array.from({ length: 5 }, (_, i) => workPackageHal({ id: i + 21, subject: `WP ${i + 21}` }));
    const seenOffsets: number[] = [];
    server.use(
      http.get(`${BASE}/api/v3/projects/:pid/work_packages`, ({ request }) => {
        const offset = Number(new URL(request.url).searchParams.get('offset'));
        seenOffsets.push(offset);
        return HttpResponse.json(
          offset === 1
            ? halCollection(page1, { total: 25, count: 20, pageSize: 20, offset: 1 })
            : halCollection(page2, { total: 25, count: 5, pageSize: 20, offset: 2 }),
        );
      }),
    );
    const all = await makeClient().listAllWorkPackages('demo', { statuses: ['open'] });
    expect(all).toHaveLength(25);
    expect(seenOffsets).toEqual([1, 2]);
  });
});

describe('assignees', () => {
  it('listAssignees maps users and groups without e-mail or login', async () => {
    server.use(
      http.get(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/available_assignees`, () =>
        HttpResponse.json(
          halCollection([
            userHal(5, 'Ayşe Demir', 'ademir'),
            // Many instances use the e-mail address as the login.
            userHal(9, 'Mert Kaya', 'mert.kaya@corp.example'),
            groupHal(15, 'Backend'),
          ]),
        ),
      ),
    );
    const result = await makeClient().listAssignees('veri-yonetisim-katalogu');
    expect(result).toEqual([
      { id: 5, name: 'Ayşe Demir', type: 'User' },
      { id: 9, name: 'Mert Kaya', type: 'User' },
      { id: 15, name: 'Backend', type: 'Group' },
    ]);
    expect(JSON.stringify(result)).not.toContain('@');
  });

  it('an e-mail login still resolves, though it is not listed', async () => {
    let patched: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/projects/3/available_assignees`, () =>
        HttpResponse.json(halCollection([userHal(9, 'Mert Kaya', 'mert.kaya@corp.example')])),
      ),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patched = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(workPackageHal());
      }),
    );
    await makeClient().assign(42, 'Mert.Kaya@corp.example');
    expect(patched['_links']).toEqual({ assignee: { href: '/api/v3/users/9' } });
  });
});

describe('assignee names', () => {
  const defaultAssignees = [
    userHal(5, 'Ayşe Demir', 'ademir'),
    userHal(6, 'Ali Veli', 'aveli'),
    userHal(7, 'Işıl İnce', 'iince'),
    groupHal(15, 'Backend'),
  ];

  /** WP 42 lives in project 3; records every PATCH body and every assignee-list read. */
  function serveAssign(assignees: unknown[] = defaultAssignees): { patches: Array<Record<string, unknown>>; lookups: number } {
    const state = { patches: [] as Array<Record<string, unknown>>, lookups: 0 };
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/projects/3/available_assignees`, () => {
        state.lookups += 1;
        return HttpResponse.json(halCollection(assignees));
      }),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        state.patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(workPackageHal());
      }),
    );
    return state;
  }

  const assigneeHref = (body: Record<string, unknown> | undefined): unknown =>
    (body?.['_links'] as Record<string, { href: unknown }> | undefined)?.['assignee']?.href;

  it("assign resolves an exact name in the work package's project", async () => {
    const state = serveAssign();
    await makeClient().assign(42, 'ayşe demir');
    expect(assigneeHref(state.patches[0])).toBe('/api/v3/users/5');
  });

  it('a login, Turkish I variants and a group name resolve', async () => {
    const state = serveAssign();
    const client = makeClient();
    await client.assign(42, 'aveli');
    await client.assign(42, 'işıl ince');
    await client.assign(42, 'backend');
    expect(state.patches.map(assigneeHref)).toEqual(['/api/v3/users/6', '/api/v3/users/7', '/api/v3/groups/15']);
  });

  it('a partial name is unknown', async () => {
    const state = serveAssign();
    const err = await makeClient().assign(42, 'Ayşe').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toBe(
      "Unknown assignee 'Ayşe' in project 3. Available: Ayşe Demir, Ali Veli, Işıl İnce, Backend. " +
        'Pass "me", a numeric user id, or an exact name or login.',
    );
    expect(state.patches).toHaveLength(0);
  });

  it('an ambiguous name lists the candidates', async () => {
    const state = serveAssign([userHal(6, 'Ali Veli', 'aveli'), userHal(8, 'Ali Veli', 'aliv')]);
    await expect(makeClient().assign(42, 'ali veli')).rejects.toThrow(
      "Assignee 'ali veli' matches several assignees in project 3: Ali Veli (id 6), Ali Veli (id 8). Pass the numeric id.",
    );
    expect(state.patches).toHaveLength(0);
  });

  it('the unknown-name error lists 20 names and counts the rest', async () => {
    serveAssign(Array.from({ length: 25 }, (_, i) => userHal(i + 1, `User ${i + 1}`, `user${i + 1}`)));
    const err = (await makeClient().assign(42, 'Nobody').catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('User 20, … (5 more)');
    expect(err.message).not.toContain('User 21');
  });

  it('"me" and numeric ids make no assignee lookup', async () => {
    const state = serveAssign();
    server.use(http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me', login: 'me' })));
    const client = makeClient();
    await client.assign(42, 'me');
    await client.assign(42, '12');
    expect(state.patches.map(assigneeHref)).toEqual(['/api/v3/users/9', '/api/v3/users/12']);
    expect(state.lookups).toBe(0);
  });

  it('createWorkPackage resolves the assignee in the target project', async () => {
    let posted: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task')]))),
      http.get(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/available_assignees`, () =>
        HttpResponse.json(halCollection(defaultAssignees)),
      ),
      http.post(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/work_packages`, async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(workPackageHal({ id: 301 }));
      }),
    );
    await makeClient().createWorkPackage('veri-yonetisim-katalogu', { type: 'Task', subject: 'S', assignee: 'Ayşe Demir' });
    expect(assigneeHref(posted)).toBe('/api/v3/users/5');
  });

  it('editWorkPackage resolves assignee and accountable names', async () => {
    const state = serveAssign();
    const res = await makeClient().editWorkPackage(42, { assignee: 'Ayşe Demir', responsible: 'aveli' });
    expect(state.patches[0]?.['_links']).toEqual({
      assignee: { href: '/api/v3/users/5' },
      responsible: { href: '/api/v3/users/6' },
    });
    expect(res.changes.assignee).toEqual({ from: 'Alice', to: 'Ayşe Demir' });
  });

  it('listWorkPackages turns an assignee name into an id filter', async () => {
    let filters = '';
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/available_assignees`, () => HttpResponse.json(halCollection(defaultAssignees))),
      http.get(`${BASE}/api/v3/projects/demo/work_packages`, ({ request }) => {
        filters = new URL(request.url).searchParams.get('filters') ?? '';
        return HttpResponse.json(halCollection([]));
      }),
    );
    await makeClient().listWorkPackages('demo', { assignee: 'Ayşe Demir' });
    expect(JSON.parse(filters) as unknown[]).toContainEqual({ assignee: { operator: '=', values: ['5'] } });
  });

  it('extra spaces, a lower-cased dotted I and the reserved words in any case are understood', async () => {
    const state = serveAssign();
    server.use(http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me Myself', login: 'me' })));
    const client = makeClient();
    await client.assign(42, '  Ayşe   Demir ');
    // 'İnce'.toLowerCase() gives i + U+0307 (combining dot above).
    await client.assign(42, 'işıl i\u0307nce');
    await client.assign(42, ' Me ');
    expect(state.patches.map(assigneeHref)).toEqual(['/api/v3/users/5', '/api/v3/users/7', '/api/v3/users/9']);
    expect(state.lookups).toBe(2);
  });

  it('"None" in any case filters unassigned work packages without a lookup', async () => {
    let filters = '';
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/work_packages`, ({ request }) => {
        filters = new URL(request.url).searchParams.get('filters') ?? '';
        return HttpResponse.json(halCollection([]));
      }),
    );
    await makeClient().listWorkPackages('demo', { assignee: 'None' });
    expect(JSON.parse(filters) as unknown[]).toContainEqual({ assignee: { operator: '!*', values: [] } });
  });

  it('an edit reads the assignee list once and its diff names the matched people', async () => {
    const state = serveAssign();
    server.use(http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me Myself', login: 'me' })));
    const client = makeClient();
    const res = await client.editWorkPackage(42, { assignee: 'ayşe demir', responsible: 'AVELI' });
    expect(state.lookups).toBe(1);
    expect(res.changes.assignee).toEqual({ from: 'Alice', to: 'Ayşe Demir' });
    expect(res.changes.responsible).toEqual({ from: null, to: 'Ali Veli' });
    expect((await client.editWorkPackage(42, { assignee: 'me' })).changes.assignee).toEqual({ from: 'Alice', to: 'Me Myself' });
  });

  it('listAllWorkPackages looks names up once for all pages', async () => {
    const counts = { assignees: 0, sprints: 0 };
    const offsets: number[] = [];
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/available_assignees`, () => {
        counts.assignees += 1;
        return HttpResponse.json(halCollection(defaultAssignees));
      }),
      http.get(`${BASE}/api/v3/projects/demo/sprints`, () => {
        counts.sprints += 1;
        return HttpResponse.json(halCollection([sprintHal(3, 'Sprint 11', 'active')]));
      }),
      http.get(`${BASE}/api/v3/projects/demo/work_packages`, ({ request }) => {
        const offset = Number(new URL(request.url).searchParams.get('offset'));
        offsets.push(offset);
        return HttpResponse.json(halCollection([workPackageHal({ id: 40 + offset })], { total: 2, count: 1, pageSize: 1, offset }));
      }),
    );
    const all = await makeClient().listAllWorkPackages('demo', { assignee: 'Ayşe Demir', sprint: 'Sprint 11', pageSize: 1 });
    expect(all.map((wp) => wp.id)).toEqual([41, 42]);
    expect(offsets).toEqual([1, 2]);
    expect(counts).toEqual({ assignees: 1, sprints: 1 });
  });

  it('a refused assignee list says the name lookup needs it', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/projects/3/available_assignees`, () =>
        HttpResponse.json(
          { _type: 'Error', errorIdentifier: 'urn:openproject-org:api:v3:errors:MissingPermission', message: 'You are not authorized to access this resource.' },
          { status: 403 },
        ),
      ),
    );
    const err = (await makeClient().assign(42, 'Ayşe Demir').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AuthError);
    expect(err.message).toBe(
      "Cannot look up 'Ayşe Demir' by name: OpenProject refused this user the assignee list of project 3 (403). " +
        'Pass "me" or a numeric user id instead.',
    );
    expect(err.cause).toBeInstanceOf(AuthError);
  });
});

describe('due-date and unassigned filters', () => {
  it('due-date bounds and "none" become filters', async () => {
    let filters = '';
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/work_packages`, ({ request }) => {
        filters = new URL(request.url).searchParams.get('filters') ?? '';
        return HttpResponse.json(halCollection([]));
      }),
    );
    // No /users/me or available_assignees handler: msw fails the test if either is requested.
    await makeClient().listWorkPackages('demo', { dueAfter: '2026-12-01', dueBefore: '2026-12-31', assignee: 'none' });
    const parsed = JSON.parse(filters) as unknown[];
    expect(parsed).toContainEqual({ dueDate: { operator: '<>d', values: ['2026-12-01', '2026-12-31'] } });
    expect(parsed).toContainEqual({ assignee: { operator: '!*', values: [] } });
  });
});

describe('name -> id resolution in filters', () => {
  it('resolves type and status names to ids', async () => {
    let filters = '';
    server.use(
      http.get(`${BASE}/api/v3/types`, () =>
        HttpResponse.json(halCollection([typeHal(1, 'Bug'), typeHal(7, 'Feature')])),
      ),
      http.get(`${BASE}/api/v3/statuses`, () =>
        HttpResponse.json(halCollection([statusHal(1, 'New'), statusHal(12, 'In progress')])),
      ),
      http.get(`${BASE}/api/v3/projects/:pid/work_packages`, ({ request }) => {
        filters = new URL(request.url).searchParams.get('filters') ?? '';
        return HttpResponse.json(halCollection([]));
      }),
    );
    await makeClient().listWorkPackages('demo', { types: ['Bug', 'Feature'], statuses: ['In progress'] });
    const parsed = JSON.parse(filters) as unknown[];
    expect(parsed).toContainEqual({ status: { operator: '=', values: ['12'] } });
    expect(parsed).toContainEqual({ type: { operator: '=', values: ['1', '7'] } });
  });
});

describe('updateWorkPackage lockVersion / 409', () => {
  it('re-fetches lockVersion and retries once on conflict', async () => {
    let getCount = 0;
    let patchCount = 0;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => {
        getCount += 1;
        return HttpResponse.json(workPackageHal({ lockVersion: getCount + 2 }));
      }),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patchCount += 1;
        const body = (await request.json()) as { lockVersion: number };
        if (patchCount === 1) {
          return HttpResponse.json({ _type: 'Error', message: 'lock outdated' }, { status: 409 });
        }
        return HttpResponse.json(workPackageHal({ subject: `patched@${body.lockVersion}` }));
      }),
    );
    const res = await makeClient().updateWorkPackage(42, { subject: 'x' });
    expect(patchCount).toBe(2);
    expect(getCount).toBe(2);
    expect(res.subject).toBe('patched@4');
  });
});

describe('editWorkPackage', () => {
  it('builds the PATCH body from friendly params and reports before/after changes', async () => {
    let patched: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/priorities`, () => HttpResponse.json(halCollection([priorityHal(8, 'High'), priorityHal(9, 'Immediate')]))),
      http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me', login: 'me' })),
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(
          workPackageHal({
            lockVersion: 5,
            estimatedTime: 'PT2H',
            _links: { responsible: { href: '/api/v3/users/1', title: 'Bob' } },
          }),
        ),
      ),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patched = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(workPackageHal({ subject: 'Login crash on Safari', lockVersion: 6 }));
      }),
    );
    const res = await makeClient().editWorkPackage(42, {
      subject: 'Login crash on Safari',
      description: 'New body',
      dueDate: '2026-11-01',
      startDate: null,
      estimatedHours: 1.5,
      percentageDone: 40,
      priority: 'Immediate',
      assignee: 'me',
      responsible: null,
      parentId: null,
    });
    expect(patched).toEqual({
      lockVersion: 5,
      subject: 'Login crash on Safari',
      description: { format: 'markdown', raw: 'New body' },
      startDate: null,
      dueDate: '2026-11-01',
      estimatedTime: 'PT1H30M',
      percentageDone: 40,
      _links: {
        priority: { href: '/api/v3/priorities/9' },
        assignee: { href: '/api/v3/users/9' },
        responsible: { href: null },
        parent: { href: null },
      },
    });
    expect(res.lockVersion).toBe(6);
    expect(res.workPackage.subject).toBe('Login crash on Safari');
    expect(res.changes).toEqual({
      subject: { from: 'Fix the login crash', to: 'Login crash on Safari' },
      description: { from: 'Steps to reproduce...', to: 'New body' },
      startDate: { from: null, to: null },
      dueDate: { from: null, to: '2026-11-01' },
      estimatedHours: { from: 2, to: 1.5 },
      percentageDone: { from: null, to: 40 },
      priority: { from: 'High', to: 'Immediate' },
      assignee: { from: 'Alice', to: 'Me' },
      responsible: { from: 'Bob', to: null },
      parentId: { from: 40, to: null },
    });
  });

  it('append mode re-merges against the fresh description when a 409 forces a retry', async () => {
    let getCount = 0;
    const patchedDescriptions: string[] = [];
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => {
        getCount += 1;
        const raw = getCount === 1 ? 'Original' : 'Original\n\nHuman edit';
        return HttpResponse.json(workPackageHal({ lockVersion: getCount, description: { format: 'markdown', raw } }));
      }),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        const body = (await request.json()) as { description: { raw: string } };
        patchedDescriptions.push(body.description.raw);
        if (patchedDescriptions.length === 1) {
          return HttpResponse.json({ _type: 'Error', message: 'lock outdated' }, { status: 409 });
        }
        return HttpResponse.json(workPackageHal({ lockVersion: 3 }));
      }),
    );
    const res = await makeClient().editWorkPackage(42, { description: '## Acceptance', descriptionMode: 'append' });
    expect(patchedDescriptions).toEqual(['Original\n\n## Acceptance', 'Original\n\nHuman edit\n\n## Acceptance']);
    expect(res.changes.description).toEqual({
      from: 'Original\n\nHuman edit',
      to: 'Original\n\nHuman edit\n\n## Acceptance',
    });
  });

  it('append to an empty description just sets the text', async () => {
    let patched: { description?: { raw: string } } = {};
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ description: { format: 'markdown', raw: '' } })),
      ),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patched = (await request.json()) as typeof patched;
        return HttpResponse.json(workPackageHal());
      }),
    );
    await makeClient().editWorkPackage(42, { description: 'First text', descriptionMode: 'append' });
    expect(patched.description?.raw).toBe('First text');
  });

  it('with a pinned lockVersion, refuses a stale edit without sending a PATCH', async () => {
    let patchCount = 0;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 7 }))),
      http.patch(`${BASE}/api/v3/work_packages/42`, () => {
        patchCount += 1;
        return HttpResponse.json(workPackageHal());
      }),
    );
    const err = await makeClient()
      .editWorkPackage(42, { description: 'Overwrite', lockVersion: 5 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toMatch(/lockVersion 5.*current: 7/);
    expect(patchCount).toBe(0);
  });

  it('with a pinned lockVersion, surfaces a PATCH 409 instead of retrying', async () => {
    let patchCount = 0;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 5 }))),
      http.patch(`${BASE}/api/v3/work_packages/42`, () => {
        patchCount += 1;
        return HttpResponse.json({ _type: 'Error', message: 'lock outdated' }, { status: 409 });
      }),
    );
    await expect(
      makeClient().editWorkPackage(42, { subject: 'x', lockVersion: 5 }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(patchCount).toBe(1);
  });

  it('previewWorkPackageEdit computes the diff and validates it via the form, without writing', async () => {
    let formBody: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 4 }))),
      http.post(`${BASE}/api/v3/work_packages/42/form`, async ({ request }) => {
        formBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(editFormHal({}));
      }),
    );
    const preview = await makeClient().previewWorkPackageEdit(42, { subject: 'Renamed' });
    expect(formBody).toEqual({ lockVersion: 4, subject: 'Renamed' });
    expect(preview).toEqual({
      workPackageId: 42,
      lockVersion: 4,
      changes: { subject: { from: 'Fix the login crash', to: 'Renamed' } },
      validationErrors: [],
    });
  });

  it('previewWorkPackageEdit flattens the form validation errors, including MultipleErrors', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json(
          editFormHal(
            {},
            {
              dueDate: validationErrorHal('dueDate', 'Finish date must be greater than or equal to the start date.'),
              subject: {
                _type: 'MultipleErrors',
                message: 'Multiple field constraints have been violated.',
                _embedded: {
                  errors: [validationErrorHal('subject', "Subject can't be blank."), validationErrorHal('subject', 'Subject is too short.')],
                },
              },
            },
          ),
        ),
      ),
    );
    const preview = await makeClient().previewWorkPackageEdit(42, { subject: '', startDate: '2026-12-10', dueDate: '2026-12-01' });
    expect(preview.validationErrors).toEqual([
      { field: 'dueDate', message: 'Finish date must be greater than or equal to the start date.' },
      { field: 'subject', message: "Subject can't be blank." },
      { field: 'subject', message: 'Subject is too short.' },
    ]);
  });
});

describe('editWorkPackage custom fields', () => {
  const schema = {
    subject: { type: 'String', name: 'Subject', writable: true },
    customField1: {
      type: '[]CustomOption',
      name: 'Related',
      writable: true,
      location: '_links',
      _links: {
        allowedValues: [
          { href: '/api/v3/custom_options/1', title: 'MetaAdmin' },
          { href: '/api/v3/custom_options/3', title: 'MetaSync' },
        ],
      },
    },
    customField2: { type: 'String', name: 'Müşteri Kodu', writable: true },
    customField3: { type: 'Formattable', name: 'Notes', writable: true },
    customField4: {
      type: 'CustomOption',
      name: 'Severity',
      writable: true,
      location: '_links',
      _links: { allowedValues: [{ href: '/api/v3/custom_options/7', title: 'Major' }] },
    },
    customField5: {
      type: 'User',
      name: 'Reviewer',
      writable: true,
      location: '_links',
      _links: { allowedValues: { href: '/api/v3/projects/3/available_assignees' } },
    },
    customField6: { type: 'Integer', name: 'Locked', writable: false },
    customField7: { type: 'CustomField::Hierarchy::Item', name: 'Area', writable: true, location: '_links' },
  };
  const current = workPackageHal({
    customField2: 'OLD-1',
    _links: {
      customField1: [{ href: '/api/v3/custom_options/1', title: 'MetaAdmin' }],
      customField4: { href: null },
    },
  });

  function serve(): { patches: Array<Record<string, unknown>>; formBodies: Array<Record<string, unknown>> } {
    const patches: Array<Record<string, unknown>> = [];
    const formBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me', login: 'me' })),
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(current)),
      http.post(`${BASE}/api/v3/work_packages/42/form`, async ({ request }) => {
        formBodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(editFormHal(schema));
      }),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(workPackageHal({ lockVersion: 4 }));
      }),
    );
    return { patches, formBodies };
  }

  it('resolves keys or display names, and option titles or ids, into properties and links', async () => {
    const { patches, formBodies } = serve();
    const res = await makeClient().editWorkPackage(42, {
      customFields: {
        Related: ['metasync', 1],
        customField2: 'ACME-7',
        notes: '**bold**',
        Severity: 7,
        Reviewer: 'me',
      },
    });
    expect(formBodies).toEqual([{ lockVersion: 3 }]);
    expect(patches).toEqual([
      {
        lockVersion: 3,
        customField2: 'ACME-7',
        customField3: { format: 'markdown', raw: '**bold**' },
        _links: {
          customField1: [{ href: '/api/v3/custom_options/3' }, { href: '/api/v3/custom_options/1' }],
          customField4: { href: '/api/v3/custom_options/7' },
          customField5: { href: '/api/v3/users/9' },
        },
      },
    ]);
    expect(res.changes).toEqual({
      customFields: {
        customField1: { name: 'Related', from: ['MetaAdmin'], to: ['MetaSync', 'MetaAdmin'] },
        customField2: { name: 'Müşteri Kodu', from: 'OLD-1', to: 'ACME-7' },
        customField3: { name: 'Notes', from: null, to: '**bold**' },
        customField4: { name: 'Severity', from: null, to: 'Major' },
        customField5: { name: 'Reviewer', from: null, to: 'me' },
      },
    });
  });

  it('null clears: multi-select to [], single link to href null, plain value to null', async () => {
    const { patches } = serve();
    await makeClient().editWorkPackage(42, { customFields: { Related: null, Severity: null, customField2: null } });
    expect(patches[0]).toEqual({
      lockVersion: 3,
      customField2: null,
      _links: { customField1: [], customField4: { href: null } },
    });
  });

  it('refuses unknown fields, disallowed options, read-only fields and extra values without a PATCH', async () => {
    const { patches } = serve();
    const client = makeClient();
    await expect(client.editWorkPackage(42, { customFields: { Nope: 1 } })).rejects.toThrow(
      /Unknown custom field 'Nope'.*Related \(customField1\)/,
    );
    await expect(client.editWorkPackage(42, { customFields: { Related: ['Bogus'] } })).rejects.toThrow(
      /'Bogus'.*Allowed: MetaAdmin, MetaSync/,
    );
    await expect(client.editWorkPackage(42, { customFields: { Locked: 1 } })).rejects.toBeInstanceOf(UnprocessableError);
    await expect(client.editWorkPackage(42, { customFields: { Severity: ['Major', 'Major'] } })).rejects.toThrow(
      /single value/,
    );
    // A link type without embedded options or a known endpoint: an id would not help either.
    await expect(client.editWorkPackage(42, { customFields: { Area: 5 } })).rejects.toThrow(/cannot set/);
    expect(patches).toHaveLength(0);
  });
});

describe('status transitions from the form', () => {
  it('discovers allowed transitions and sends the current lockVersion', async () => {
    let formBody: { lockVersion?: number } = {};
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 7 }))),
      http.post(`${BASE}/api/v3/work_packages/42/form`, async ({ request }) => {
        formBody = (await request.json()) as typeof formBody;
        return HttpResponse.json(
          formHal([
            { id: 12, name: 'In progress' },
            { id: 15, name: 'Developed' },
          ]),
        );
      }),
    );
    const allowed = await makeClient().getAllowedStatusTransitions(42);
    expect(allowed).toEqual([
      { id: 12, name: 'In progress' },
      { id: 15, name: 'Developed' },
    ]);
    // The form endpoint 409s without the current lockVersion.
    expect(formBody).toEqual({ lockVersion: 7 });
  });

  it('rejects a transition the form does not permit', async () => {
    server.use(
      http.get(`${BASE}/api/v3/statuses`, () =>
        HttpResponse.json(halCollection([statusHal(1, 'New'), statusHal(99, 'Closed')])),
      ),
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 3 }))),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json(formHal([{ id: 12, name: 'In progress' }])),
      ),
    );
    await expect(makeClient().updateStatus(42, 'Closed')).rejects.toBeInstanceOf(UnprocessableError);
  });

  it('PATCHes status when the transition is allowed', async () => {
    let patched: { lockVersion?: number; _links?: { status?: { href?: string } } } = {};
    server.use(
      http.get(`${BASE}/api/v3/statuses`, () =>
        HttpResponse.json(halCollection([statusHal(12, 'In progress')])),
      ),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json(formHal([{ id: 12, name: 'In progress' }])),
      ),
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ lockVersion: 4 }))),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patched = (await request.json()) as typeof patched;
        return HttpResponse.json(workPackageHal());
      }),
    );
    await makeClient().updateStatus(42, 'In progress');
    expect(patched._links?.status?.href).toBe('/api/v3/statuses/12');
    expect(patched.lockVersion).toBe(4);
  });
});

describe('form requests write nothing, so they are resent after a 5xx', () => {
  const calls: Array<[string, (c: OpenProjectClient) => Promise<unknown>]> = [
    ['getAllowedStatusTransitions', (c) => c.getAllowedStatusTransitions(42)],
    ['getWorkPackageSchema', (c) => c.getWorkPackageSchema(42)],
    ['previewWorkPackageEdit', (c) => c.previewWorkPackageEdit(42, { subject: 'Renamed' })],
    ['getNewWorkPackageSchema', (c) => c.getNewWorkPackageSchema('demo', 'Task')],
  ];

  it.each(calls)('%s', async (_name, call) => {
    let forms = 0;
    const form = (): Response => (++forms === 1 ? new HttpResponse('boom', { status: 503 }) : HttpResponse.json(editFormHal({})));
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { schema: { href: '/api/v3/work_packages/schemas/6-7' } } })),
      ),
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task')]))),
      http.post(`${BASE}/api/v3/work_packages/42/form`, form),
      http.post(`${BASE}/api/v3/projects/demo/work_packages/form`, form),
    );
    await call(new OpenProjectClient({ url: BASE, apiKey: 'secret', timeoutMs: 0, sleep: async () => {} }));
    expect(forms).toBe(2);
  });
});

describe('getWorkPackage assembly', () => {
  it('combines detail, comments (non-empty), relations, attachments', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/work_packages/42/activities`, () =>
        HttpResponse.json(halCollection([activityHal(10, 'first comment'), activityHal(11, '')])),
      ),
      http.get(`${BASE}/api/v3/relations`, () => HttpResponse.json(halCollection([]))),
      http.get(`${BASE}/api/v3/work_packages/42/attachments`, () => HttpResponse.json(halCollection([]))),
    );
    const wp = await makeClient().getWorkPackage(42);
    expect(wp.subject).toBe('Fix the login crash');
    expect(wp.description).toBe('Steps to reproduce...');
    expect(wp.comments).toHaveLength(1);
    expect(wp.comments[0]?.comment).toBe('first comment');
    expect(wp.relations).toContainEqual(expect.objectContaining({ type: 'parent', targetId: 40 }));
  });
});

describe('getRelations', () => {
  it('reads the relations collection with an involved filter, page by page', async () => {
    const seen: Array<{ filters: unknown; pageSize: string | null; offset: string | null }> = [];
    server.use(
      // OpenProject 15+ (measured on 18.0.2): the per-work-package list is deprecated and permanently moved.
      http.get(`${BASE}/api/v3/work_packages/42/relations`, () =>
        new HttpResponse(null, {
          status: 308,
          headers: { Location: '/api/v3/relations?filters=[{"involved":{"operator":"=","values":["42"]}}]' },
        }),
      ),
      http.get(`${BASE}/api/v3/relations`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        seen.push({ filters: JSON.parse(params.get('filters') ?? 'null'), pageSize: params.get('pageSize'), offset: params.get('offset') });
        const offset = Number(params.get('offset'));
        const page = offset === 1 ? [relationHal(7, 'blocks', 'blocked', 42, 50)] : [relationHal(8, 'relates', 'relates', 60, 42)];
        return HttpResponse.json(halCollection(page, { total: 2, count: 1, pageSize: 200, offset }));
      }),
    );
    const relations = await makeClient().getRelations(42);
    expect(relations.map((r) => [r.id, r.type, r.targetId])).toEqual([
      [7, 'blocks', 50],
      [8, 'relates', 60],
    ]);
    const filters = [{ involved: { operator: '=', values: ['42'] } }];
    expect(seen).toEqual([
      { filters, pageSize: '200', offset: '1' },
      { filters, pageSize: '200', offset: '2' },
    ]);
  });
});

describe('downloadAttachment', () => {
  it('fetches the attachment resource then its binary content', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    server.use(
      http.get(`${BASE}/api/v3/attachments/52`, () =>
        HttpResponse.json({
          _type: 'Attachment',
          id: 52,
          fileName: '1.png',
          contentType: 'image/png',
          fileSize: 7,
          _links: {
            self: { href: '/api/v3/attachments/52' },
            downloadLocation: { href: '/api/v3/attachments/52/content' },
          },
        }),
      ),
      http.get(`${BASE}/api/v3/attachments/52/content`, () =>
        new HttpResponse(png, { headers: { 'Content-Type': 'image/png' } }),
      ),
    );
    const att = await makeClient().downloadAttachment(52);
    expect(att).toMatchObject({ id: 52, fileName: '1.png', contentType: 'image/png', fileSize: 7 });
    expect(Buffer.isBuffer(att.data)).toBe(true);
    expect(att.data.length).toBe(7);
    expect(att.data[0]).toBe(0x89);
  });
});

describe('journal / schema / create', () => {
  it('getJournal maps change entries with detail lines and internal flag', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/287/activities`, () =>
        HttpResponse.json(
          halCollection([
            {
              _type: 'Activity',
              id: 629,
              version: 1,
              internal: false,
              createdAt: '2026-07-01T00:00:00Z',
              comment: { format: 'markdown', raw: '', html: '' },
              details: [
                { format: 'markdown', raw: 'Type set to Bug', html: '' },
                { format: 'markdown', raw: 'Status changed from New to Developed', html: '' },
              ],
              _links: { user: { href: '/api/v3/users/9', title: 'Kürşat' } },
            },
            {
              _type: 'Activity::Comment',
              id: 655,
              version: 2,
              internal: false,
              createdAt: '2026-07-13T21:30:00Z',
              comment: { format: 'markdown', raw: 'Kök neden analizi', html: '' },
              details: [],
              _links: { user: { href: '/api/v3/users/9' } },
            },
          ]),
        ),
      ),
    );
    const journal = await makeClient().getJournal(287);
    expect(journal).toHaveLength(2);
    expect(journal[0]).toMatchObject({
      id: 629,
      kind: 'change',
      author: 'Kürşat',
      authorId: 9,
      details: ['Type set to Bug', 'Status changed from New to Developed'],
      version: 1,
      internal: false,
    });
    expect(journal[1]).toMatchObject({ id: 655, kind: 'comment', comment: 'Kök neden analizi', authorId: 9 });
  });

  const riskField = {
    type: 'CustomOption',
    name: 'Risk',
    required: true,
    writable: true,
    location: '_links',
    _links: {
      allowedValues: [
        { href: '/api/v3/custom_options/5', title: 'Low' },
        { href: '/api/v3/custom_options/6', title: 'High' },
      ],
    },
  };
  const formSchema = {
    subject: { type: 'String', name: 'Subject', required: true, writable: true },
    customField2: riskField,
    customField4: { type: 'Integer', name: 'Return Count', required: false, writable: true },
    customField5: {
      type: 'User',
      name: 'Blocker Owner',
      required: false,
      writable: true,
      location: '_links',
      _links: { allowedValues: { href: '/api/v3/projects/9/available_assignees' } },
    },
  };
  const wpWithSchemaLink = (): Record<string, unknown> =>
    workPackageHal({ _links: { schema: { href: '/api/v3/work_packages/schemas/6-7' } } });
  const plainSchema = {
    _type: 'Schema',
    _links: { self: { href: '/api/v3/work_packages/schemas/6-7' } },
    subject: { type: 'String', name: 'Subject', required: true, writable: true },
    customField1: { type: 'String', name: 'Müşteri Kodu', required: false, writable: true },
  };

  it('getWorkPackageSchema reads the edit form and lists allowed values', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(wpWithSchemaLink())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () => HttpResponse.json(editFormHal(formSchema))),
    );
    const schema = await makeClient().getWorkPackageSchema(42);
    expect(schema.id).toBe('6-7');
    expect(schema.customFields).toContainEqual({
      key: 'customField2',
      name: 'Risk',
      type: 'CustomOption',
      required: true,
      writable: true,
      allowedValues: ['Low', 'High'],
    });
    expect(schema.fields.find((f) => f.key === 'subject')).not.toHaveProperty('allowedValues');
    expect(schema.customFields.find((f) => f.key === 'customField5')).not.toHaveProperty('allowedValues');
    expect(schema).not.toHaveProperty('note');
    expect(schema).not.toHaveProperty('validationErrors');
  });

  it('getWorkPackageSchema lists each custom field once, in customFields only', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(wpWithSchemaLink())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () => HttpResponse.json(editFormHal(formSchema))),
    );
    const schema = await makeClient().getWorkPackageSchema(42);
    expect(schema.fields.map((f) => f.key)).toEqual(['subject']);
    expect(schema.customFields.map((f) => f.key)).toEqual(['customField2', 'customField4', 'customField5']);
  });

  const conflict = (): Response =>
    HttpResponse.json(
      { _type: 'Error', message: 'Could not update the resource because of conflicting modifications.' },
      { status: 409 },
    );

  it('getWorkPackageSchema reads the work package again after a 409 and retries the form once', async () => {
    let reads = 0;
    let forms = 0;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => {
        reads++;
        return HttpResponse.json(wpWithSchemaLink());
      }),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () => (++forms === 1 ? conflict() : HttpResponse.json(editFormHal(formSchema)))),
    );
    const schema = await makeClient().getWorkPackageSchema(42);
    expect(schema.customFields.find((f) => f.key === 'customField2')?.allowedValues).toEqual(['Low', 'High']);
    expect(reads).toBe(2);
    expect(forms).toBe(2);
  });

  it('getWorkPackageSchema gives up after a second 409', async () => {
    let forms = 0;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(wpWithSchemaLink())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () => {
        forms++;
        return conflict();
      }),
    );
    await expect(makeClient().getWorkPackageSchema(42)).rejects.toBeInstanceOf(ConflictError);
    expect(forms).toBe(2);
  });

  it('getWorkPackageSchema falls back to the plain schema on 403', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(wpWithSchemaLink())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json({ _type: 'Error', message: 'You are not authorized to access this resource.' }, { status: 403 }),
      ),
      http.get(`${BASE}/api/v3/work_packages/schemas/6-7`, () => HttpResponse.json(plainSchema)),
    );
    const schema = await makeClient().getWorkPackageSchema(42);
    expect(schema.id).toBe('6-7');
    expect(schema.customFields).toEqual([
      { key: 'customField1', name: 'Müşteri Kodu', type: 'String', required: false, writable: true },
    ]);
    expect(schema.note).toBe(
      'Allowed values are not listed: OpenProject refused this user the edit form of the work package (403).',
    );
  });

  it('getWorkPackageSchema falls back to the plain schema on 403 under a sub-path', async () => {
    // OpenProject puts its sub-path in every href.
    const SUB = `${BASE}/openproject`;
    server.use(
      http.get(`${SUB}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { schema: { href: '/openproject/api/v3/work_packages/schemas/6-7' } } })),
      ),
      http.post(`${SUB}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json({ _type: 'Error', message: 'You are not authorized to access this resource.' }, { status: 403 }),
      ),
      http.get(`${SUB}/api/v3/work_packages/schemas/6-7`, () => HttpResponse.json(plainSchema)),
    );
    const schema = await new OpenProjectClient({ url: SUB, apiKey: 'secret', timeoutMs: 0 }).getWorkPackageSchema(42);
    expect(schema.id).toBe('6-7');
    expect(schema.note).toMatch(/\(403\)/);
  });

  it('getWorkPackageSchema does not fall back on 401', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(wpWithSchemaLink())),
      http.post(`${BASE}/api/v3/work_packages/42/form`, () =>
        HttpResponse.json({ _type: 'Error', message: 'You did not provide the correct credentials.' }, { status: 401 }),
      ),
    );
    await expect(makeClient().getWorkPackageSchema(42)).rejects.toBeInstanceOf(AuthError);
  });

  it('getNewWorkPackageSchema resolves the type and reads the create form', async () => {
    let posted: unknown;
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task'), typeHal(7, 'Feature')]))),
      http.post(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/work_packages/form`, async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({
          _type: 'Form',
          _embedded: {
            schema: formSchema,
            payload: { _links: { project: { href: '/api/v3/projects/9' }, type: { href: '/api/v3/types/1' } } },
            validationErrors: { customField2: validationErrorHal('customField2', "Risk can't be blank.") },
          },
        });
      }),
    );
    const schema = await makeClient().getNewWorkPackageSchema('veri-yonetisim-katalogu', 'Task');
    expect(posted).toEqual({ _links: { type: { href: '/api/v3/types/1' } } });
    expect(schema.id).toBe('9-1');
    expect(schema.customFields.find((f) => f.key === 'customField2')).toMatchObject({
      name: 'Risk',
      required: true,
      allowedValues: ['Low', 'High'],
    });
    // What an empty work package of this type lacks: required fields without a default, or a type the project rejects.
    expect(schema.validationErrors).toEqual([{ field: 'customField2', message: "Risk can't be blank." }]);
  });

  it('getNewWorkPackageSchema leaves the id empty when the form names no project', async () => {
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task')]))),
      http.post(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/work_packages/form`, () =>
        HttpResponse.json(editFormHal(formSchema)),
      ),
    );
    const schema = await makeClient().getNewWorkPackageSchema('veri-yonetisim-katalogu', 'Task');
    expect(schema.id).toBe('');
  });

  it('createWorkPackage resolves names and POSTs the right body', async () => {
    let posted: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Bug'), typeHal(7, 'Feature')]))),
      http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me', login: 'me' })),
      http.post(`${BASE}/api/v3/projects/demo/work_packages`, async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(workPackageHal({ id: 301, subject: 'Yeni istek' }));
      }),
    );
    const created = await makeClient().createWorkPackage('demo', {
      type: 'Feature',
      subject: 'Yeni istek',
      description: 'Detaylar...',
      assignee: 'me',
    });
    expect(created.id).toBe(301);
    expect(posted).toMatchObject({
      subject: 'Yeni istek',
      description: { format: 'markdown', raw: 'Detaylar...' },
      _links: { type: { href: '/api/v3/types/7' }, assignee: { href: '/api/v3/users/9' } },
    });
  });

  function serveCreate(validationErrors: Record<string, unknown> = {}): {
    formBodies: Array<Record<string, unknown>>;
    created: Array<Record<string, unknown>>;
  } {
    const formBodies: Array<Record<string, unknown>> = [];
    const created: Array<Record<string, unknown>> = [];
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task')]))),
      http.get(`${BASE}/api/v3/users/me`, () => HttpResponse.json({ _type: 'User', id: 9, name: 'Me', login: 'me' })),
      http.post(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/work_packages/form`, async ({ request }) => {
        formBodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(editFormHal(formSchema, validationErrors));
      }),
      http.post(`${BASE}/api/v3/projects/veri-yonetisim-katalogu/work_packages`, async ({ request }) => {
        created.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(workPackageHal({ id: 640, subject: 'Süreç 2.1' }));
      }),
    );
    return { formBodies, created };
  }

  it('createWorkPackage resolves custom fields against the create form', async () => {
    const { formBodies, created } = serveCreate();
    const wp = await makeClient().createWorkPackage('veri-yonetisim-katalogu', {
      type: 'Task',
      subject: 'Süreç 2.1',
      customFields: { Risk: 'High', customField4: 3, 'Blocker Owner': 'me' },
    });
    expect(wp.id).toBe(640);
    expect(formBodies[0]).toMatchObject({ subject: 'Süreç 2.1', _links: { type: { href: '/api/v3/types/1' } } });
    // The form only supplies the schema: it gets the base body, never the custom fields being resolved.
    expect(formBodies[0]).not.toHaveProperty(['_links', 'customField2']);
    expect(formBodies[0]).not.toHaveProperty('customField4');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      subject: 'Süreç 2.1',
      customField4: 3,
      _links: {
        type: { href: '/api/v3/types/1' },
        customField2: { href: '/api/v3/custom_options/6' },
        customField5: { href: '/api/v3/users/9' },
      },
    });
  });

  it('createWorkPackage rejects a disallowed option before creating', async () => {
    const { created } = serveCreate();
    await expect(
      makeClient().createWorkPackage('veri-yonetisim-katalogu', { type: 'Task', subject: 'X', customFields: { Risk: 'Medium' } }),
    ).rejects.toThrow("'Medium' is not an allowed value for custom field 'Risk'. Allowed: Low, High");
    expect(created).toHaveLength(0);
  });

  it('createWorkPackage with empty customFields sends no form request', async () => {
    const { formBodies, created } = serveCreate();
    await makeClient().createWorkPackage('veri-yonetisim-katalogu', { type: 'Task', subject: 'X', customFields: {} });
    expect(formBodies).toHaveLength(0);
    expect(created).toHaveLength(1);
  });

  it('previewWorkPackageCreate validates the full body without creating', async () => {
    const { formBodies, created } = serveCreate({
      customField2: validationErrorHal('customField2', "Risk can't be blank."),
    });
    const preview = await makeClient().previewWorkPackageCreate('veri-yonetisim-katalogu', { type: 'Task', subject: 'Süreç 2.1' });
    expect(preview).toEqual({
      customFields: {},
      validationErrors: [{ field: 'customField2', message: "Risk can't be blank." }],
    });
    expect(formBodies.at(-1)).toMatchObject({ subject: 'Süreç 2.1' });
    expect(created).toHaveLength(0);
  });

  it('previewWorkPackageCreate sends the resolved custom fields to the form', async () => {
    const { formBodies, created } = serveCreate();
    const preview = await makeClient().previewWorkPackageCreate('veri-yonetisim-katalogu', {
      type: 'Task',
      subject: 'Süreç 2.1',
      customFields: { Risk: 'High' },
    });
    expect(preview.customFields).toEqual({ customField2: { name: 'Risk', value: 'High' } });
    expect(formBodies.at(-1)).toMatchObject({ _links: { customField2: { href: '/api/v3/custom_options/6' } } });
    expect(created).toHaveLength(0);
  });
});

describe('boards', () => {
  const gridsResponse = halCollection([
    {
      _type: 'Grid',
      id: 18,
      name: 'Kanban',
      _links: { scope: { href: '/projects/demo/boards' } },
      widgets: [
        { identifier: 'work_package_query', startColumn: 1, options: { queryId: 55, filters: [{ status_id: { operator: '=', values: ['1'] } }] } },
        { identifier: 'work_package_query', startColumn: 2, options: { queryId: 56, filters: [{ status: { operator: '=', values: ['7'] } }] } },
      ],
    },
    { _type: 'Grid', id: 11, name: null, _links: { scope: { href: '/my/page' } }, widgets: [] },
  ]);
  const statusesResponse = halCollection([statusHal(1, 'New'), statusHal(7, 'In progress')]);

  it('lists boards with resolved columns, ignoring non-board grids', async () => {
    server.use(
      http.get(`${BASE}/api/v3/grids`, () => HttpResponse.json(gridsResponse)),
      http.get(`${BASE}/api/v3/statuses`, () => HttpResponse.json(statusesResponse)),
    );
    const boards = await makeClient().listBoards('demo');
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ id: 18, name: 'Kanban', projectIdentifier: 'demo' });
    expect(boards[0]?.columns).toEqual([
      { name: 'New', queryId: 55, statusId: 1, position: 1 },
      { name: 'In progress', queryId: 56, statusId: 7, position: 2 },
    ]);
  });

  it('getBoard throws NotFoundError for an unknown board name', async () => {
    server.use(
      http.get(`${BASE}/api/v3/grids`, () => HttpResponse.json(gridsResponse)),
      http.get(`${BASE}/api/v3/statuses`, () => HttpResponse.json(statusesResponse)),
    );
    await expect(makeClient().getBoard('Nope', 'demo')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('runs a board column via query_id scoped to the project', async () => {
    let queryId: string | null = null;
    let scopedProject: string | undefined;
    server.use(
      http.get(`${BASE}/api/v3/projects/:pid/work_packages`, ({ request, params }) => {
        queryId = new URL(request.url).searchParams.get('query_id');
        scopedProject = params.pid as string;
        return HttpResponse.json(halCollection([workPackageHal({ id: 287, subject: 'first' })], { total: 1 }));
      }),
    );
    const page = await makeClient().listBoardColumnWorkPackages('demo', 55);
    expect(queryId).toBe('55');
    expect(scopedProject).toBe('demo');
    expect(page.elements[0]?.id).toBe(287);
  });
});

describe('sprints and versions', () => {
  const sprints = [sprintHal(3, 'Sprint 11', 'active'), sprintHal(4, 'Sprint 12', 'in_planning')];
  const versions = [versionHal(7, 'v1.0', 'open'), versionHal(8, 'v2.0', 'locked')];
  const filtersOf = (url: string): unknown[] => JSON.parse(new URL(url).searchParams.get('filters') ?? '[]') as unknown[];

  it('lists the sprints and versions available in a project, walking pages', async () => {
    const offsets: number[] = [];
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/sprints`, ({ request }) => {
        const offset = Number(new URL(request.url).searchParams.get('offset'));
        offsets.push(offset);
        return HttpResponse.json(halCollection([sprints[offset - 1]], { total: 2, count: 1, pageSize: 1, offset }));
      }),
      http.get(`${BASE}/api/v3/projects/demo/versions`, () => HttpResponse.json(halCollection(versions))),
    );
    const client = makeClient();
    expect(await client.listSprints('demo')).toEqual([
      { id: 3, name: 'Sprint 11', status: 'active', startDate: '2026-12-14', finishDate: '2026-12-27' },
      { id: 4, name: 'Sprint 12', status: 'in_planning', startDate: '2026-12-14', finishDate: '2026-12-27' },
    ]);
    expect(offsets).toEqual([1, 2]);
    expect(await client.listVersions('demo')).toEqual([
      { id: 7, name: 'v1.0', status: 'open', startDate: null, endDate: '2027-01-31' },
      { id: 8, name: 'v2.0', status: 'locked', startDate: null, endDate: '2027-01-31' },
    ]);
  });

  it('a sprint or version name, an id and "none" become filters', async () => {
    const seen: unknown[][] = [];
    server.use(
      http.get(`${BASE}/api/v3/projects/demo/sprints`, () => HttpResponse.json(halCollection(sprints))),
      http.get(`${BASE}/api/v3/projects/demo/versions`, () => HttpResponse.json(halCollection(versions))),
      http.get(`${BASE}/api/v3/projects/demo/work_packages`, ({ request }) => {
        seen.push(filtersOf(request.url));
        return HttpResponse.json(halCollection([]));
      }),
    );
    const client = makeClient();
    await client.listWorkPackages('demo', { sprint: 'sprint 11', version: 'none' });
    await client.listWorkPackages('demo', { sprint: 'none', version: '8' });
    expect(seen[0]).toContainEqual({ sprint: { operator: '=', values: ['3'] } });
    expect(seen[0]).toContainEqual({ version: { operator: '!*', values: [] } });
    expect(seen[1]).toContainEqual({ sprint: { operator: '!*', values: [] } });
    expect(seen[1]).toContainEqual({ version: { operator: '=', values: ['8'] } });
  });

  it('an unknown sprint name lists the known ones', async () => {
    server.use(http.get(`${BASE}/api/v3/projects/demo/sprints`, () => HttpResponse.json(halCollection(sprints))));
    await expect(makeClient().listWorkPackages('demo', { sprint: 'Sprint 99' })).rejects.toThrow(
      "Unknown sprint: 'Sprint 99'. Known: Sprint 11 (id 3), Sprint 12 (id 4)",
    );
  });

  it('editWorkPackage plans into a sprint and a version by name, and null takes it out', async () => {
    const patches: Array<Record<string, unknown>> = [];
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { sprint: { href: '/api/v3/sprints/4', title: 'Sprint 12' }, version: { href: null } } })),
      ),
      http.get(`${BASE}/api/v3/projects/3/sprints`, () => HttpResponse.json(halCollection(sprints))),
      http.get(`${BASE}/api/v3/projects/3/versions`, () => HttpResponse.json(halCollection(versions))),
      http.patch(`${BASE}/api/v3/work_packages/42`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(workPackageHal());
      }),
    );
    const client = makeClient();
    const res = await client.editWorkPackage(42, { sprint: 'Sprint 11', version: 'V2.0' });
    expect(patches[0]?.['_links']).toEqual({ sprint: { href: '/api/v3/sprints/3' }, version: { href: '/api/v3/versions/8' } });
    expect(res.changes.sprint).toEqual({ from: 'Sprint 12', to: 'Sprint 11' });
    expect(res.changes.version).toEqual({ from: null, to: 'v2.0' });
    await client.editWorkPackage(42, { sprint: null });
    expect(patches[1]?.['_links']).toEqual({ sprint: { href: null } });
  });

  it('createWorkPackage plans the new work package into a sprint and a version', async () => {
    let posted: Record<string, unknown> = {};
    server.use(
      http.get(`${BASE}/api/v3/types`, () => HttpResponse.json(halCollection([typeHal(1, 'Task')]))),
      http.get(`${BASE}/api/v3/projects/demo/sprints`, () => HttpResponse.json(halCollection(sprints))),
      http.get(`${BASE}/api/v3/projects/demo/versions`, () => HttpResponse.json(halCollection(versions))),
      http.post(`${BASE}/api/v3/projects/demo/work_packages`, async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(workPackageHal({ id: 301 }));
      }),
    );
    await makeClient().createWorkPackage('demo', { type: 'Task', subject: 'S', sprint: 'Sprint 12', version: '7' });
    const links = posted['_links'] as Record<string, unknown>;
    expect(links['sprint']).toEqual({ href: '/api/v3/sprints/4' });
    expect(links['version']).toEqual({ href: '/api/v3/versions/7' });
  });

  it('a name shared by several versions is refused, listing their ids', async () => {
    const shared = [versionHal(7, 'Release 2.0', 'open'), versionHal(9, 'release 2.0', 'open')];
    server.use(http.get(`${BASE}/api/v3/projects/demo/versions`, () => HttpResponse.json(halCollection(shared))));
    await expect(makeClient().listWorkPackages('demo', { version: 'Release 2.0' })).rejects.toThrow(
      "Version 'Release 2.0' matches several versions of project demo: Release 2.0 (id 7), release 2.0 (id 9). " +
        'Pass the id of the one you mean.',
    );
  });

  it('an id is checked against the project list: unknown ids and an id that is also a name are refused', async () => {
    const numbered = [versionHal(2, 'Beta', 'open'), versionHal(5, '2', 'open')];
    server.use(http.get(`${BASE}/api/v3/projects/demo/versions`, () => HttpResponse.json(halCollection(numbered))));
    const client = makeClient();
    await expect(client.listWorkPackages('demo', { version: '99' })).rejects.toThrow(
      "Unknown version: '99'. Known: Beta (id 2), 2 (id 5)",
    );
    await expect(client.listWorkPackages('demo', { version: '2' })).rejects.toThrow(
      "Version '2' matches several versions of project demo: Beta (id 2), 2 (id 5).",
    );
  });

  it('an edit by id names the sprint and version in its diff', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/projects/3/sprints`, () => HttpResponse.json(halCollection(sprints))),
      http.get(`${BASE}/api/v3/projects/3/versions`, () => HttpResponse.json(halCollection(versions))),
      http.patch(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
    );
    const res = await makeClient().editWorkPackage(42, { sprint: '4', version: '7' });
    expect(res.changes.sprint).toEqual({ from: null, to: 'Sprint 12' });
    expect(res.changes.version).toEqual({ from: null, to: 'v1.0' });
  });
});

describe('relations', () => {
  it('createRelation posts the type, description, lag and target, and returns the relation from its side', async () => {
    let posted: Record<string, unknown> = {};
    server.use(
      http.post(`${BASE}/api/v3/work_packages/42/relations`, async ({ request }) => {
        posted = (await request.json()) as Record<string, unknown>;
        const created = { ...relationHal(501, 'precedes', 'follows', 42, 50), description: 'deploy first', lag: 2 };
        return HttpResponse.json(created, { status: 201 });
      }),
    );
    const relation = await makeClient().createRelation(42, {
      type: 'precedes',
      targetId: 50,
      description: 'deploy first',
      lag: 2,
    });
    expect(posted).toEqual({
      type: 'precedes',
      description: 'deploy first',
      lag: 2,
      _links: { to: { href: '/api/v3/work_packages/50' } },
    });
    expect(relation).toEqual({ id: 501, type: 'precedes', targetId: 50, targetSubject: 'WP 50', description: 'deploy first' });
  });

  it('refuses a self relation and a lag outside precedes/follows before sending anything', async () => {
    const client = makeClient();
    await expect(client.createRelation(42, { type: 'relates', targetId: 42 })).rejects.toThrow(
      'Work package 42 cannot be related to itself.',
    );
    await expect(client.createRelation(42, { type: 'blocks', targetId: 50, lag: 1 })).rejects.toThrow(
      'lag applies to precedes and follows relations only, not to blocks.',
    );
    await expect(client.previewRelation(42, { type: 'relates', targetId: 42 })).rejects.toThrow(UnprocessableError);
  });

  it('previewRelation reads both work packages, the addRelation link and the relations already between them', async () => {
    const addRelation = { href: '/api/v3/work_packages/42/relations', method: 'post' };
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ _links: { addRelation } }))),
      http.get(`${BASE}/api/v3/work_packages/50`, () => HttpResponse.json(workPackageHal({ id: 50, subject: 'Deploy' }))),
      http.get(`${BASE}/api/v3/relations`, () =>
        HttpResponse.json(halCollection([relationHal(7, 'blocks', 'blocked', 50, 42), relationHal(8, 'relates', 'relates', 42, 60)])),
      ),
    );
    const preview = await makeClient().previewRelation(42, { type: 'precedes', targetId: 50 });
    expect(preview).toMatchObject({
      workPackage: { id: 42, subject: 'Fix the login crash' },
      target: { id: 50, subject: 'Deploy' },
      type: 'precedes',
      description: null,
      lag: null,
      canAddRelation: true,
    });
    expect(preview.existing).toEqual([{ id: 7, type: 'blocked', targetId: 50, targetSubject: 'WP 50', description: null }]);
  });

  it('previewRelation says when the user may not add relations', async () => {
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/work_packages/50`, () => HttpResponse.json(workPackageHal({ id: 50 }))),
      http.get(`${BASE}/api/v3/relations`, () => HttpResponse.json(halCollection([]))),
    );
    expect((await makeClient().previewRelation(42, { type: 'relates', targetId: 50 })).canAddRelation).toBe(false);
  });
});

describe('time entries', () => {
  const ENTITY_FILTERS = [
    { entity_type: { operator: '=', values: ['WorkPackage'] } },
    { entity_id: { operator: '=', values: ['42'] } },
  ];
  /** A work package's timeEntries link as OpenProject builds it: the collection with that version's filter. */
  const timeEntriesLink = (filters: unknown[], subPath = '') => ({
    href: `${subPath}/api/v3/time_entries?filters=${encodeURIComponent(JSON.stringify(filters))}`,
  });
  const queryOf = (url: string) => {
    const params = new URL(url).searchParams;
    return {
      filters: JSON.parse(params.get('filters') ?? '[]') as unknown[],
      sortBy: JSON.parse(params.get('sortBy') ?? '[]') as unknown[],
      pageSize: params.get('pageSize'),
      offset: params.get('offset'),
    };
  };

  it('listTimeEntries filters by project, work package, user and spent-on range, newest first', async () => {
    const seen: Array<ReturnType<typeof queryOf>> = [];
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal({ _links: { timeEntries: timeEntriesLink(ENTITY_FILTERS) } }))),
      http.get(`${BASE}/api/v3/projects/demo`, () => HttpResponse.json({ _type: 'Project', id: 3, identifier: 'demo', name: 'Demo' })),
      http.get(`${BASE}/api/v3/time_entries`, ({ request }) => {
        seen.push(queryOf(request.url));
        return HttpResponse.json(halCollection([timeEntryHal(9)], { total: 1, count: 1, pageSize: 50, offset: 1 }));
      }),
    );
    const page = await makeClient().listTimeEntries({
      projectId: 'demo',
      workPackageId: 42,
      user: 'me',
      spentAfter: '2026-12-01',
      spentBefore: '2026-12-31',
    });
    expect(seen[0]).toEqual({
      filters: [
        { project_id: { operator: '=', values: ['3'] } },
        { entity_type: { operator: '=', values: ['WorkPackage'] } },
        { entity_id: { operator: '=', values: ['42'] } },
        { user_id: { operator: '=', values: ['me'] } },
        { spent_on: { operator: '<>d', values: ['2026-12-01', '2026-12-31'] } },
      ],
      sortBy: [
        ['spent_on', 'desc'],
        ['id', 'desc'],
      ],
      pageSize: '50',
      offset: '1',
    });
    expect(page).toEqual({
      total: 1,
      count: 1,
      pageSize: 50,
      offset: 1,
      elements: [
        {
          id: 9,
          spentOn: '2026-12-18',
          hours: 1.5,
          comment: 'Investigated the crash',
          user: 'Alice',
          userId: 5,
          workPackageId: 42,
          workPackageSubject: 'Fix the login crash',
          project: 'Demo Project',
          activity: 'Development',
        },
      ],
    });
  });

  it('listTimeEntries by work package takes the filter from its timeEntries link (OpenProject 14-16)', async () => {
    const seen: unknown[][] = [];
    const legacy = [{ work_package_id: { operator: '=', values: ['42'] } }];
    server.use(
      // OpenProject under a sub-path: only the link's filters are used, not its path.
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { timeEntries: timeEntriesLink(legacy, '/openproject') } })),
      ),
      http.get(`${BASE}/api/v3/time_entries`, ({ request }) => {
        seen.push(queryOf(request.url).filters);
        return HttpResponse.json(halCollection([]));
      }),
    );
    await makeClient().listTimeEntries({ workPackageId: 42 });
    expect(seen).toEqual([legacy]);
  });

  it('listTimeEntries by work package says when the work package shows no time entries', async () => {
    let listed = false;
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () => HttpResponse.json(workPackageHal())),
      http.get(`${BASE}/api/v3/time_entries`, () => {
        listed = true;
        return HttpResponse.json(halCollection([]));
      }),
    );
    const call = makeClient().listTimeEntries({ workPackageId: 42 });
    await expect(call).rejects.toBeInstanceOf(AuthError);
    await expect(call).rejects.toThrow(
      'Work package 42 shows this user no time entries: time tracking may be off in its project, or the user may not view time entries.',
    );
    expect(listed).toBe(false);
  });

  it('listTimeEntries by work package names the link when its filters are not JSON', async () => {
    const href = '/api/v3/time_entries?filters=%5Bnot-json';
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { timeEntries: { href } } })),
      ),
    );
    await expect(makeClient().listTimeEntries({ workPackageId: 42 })).rejects.toThrow(
      `Unexpected timeEntries link on work package 42: ${href}`,
    );
  });

  it('listTimeEntries by work package names the link when it carries no filter list', async () => {
    const href = '/api/v3/time_entries';
    server.use(
      http.get(`${BASE}/api/v3/work_packages/42`, () =>
        HttpResponse.json(workPackageHal({ _links: { timeEntries: { href } } })),
      ),
    );
    await expect(makeClient().listTimeEntries({ workPackageId: 42 })).rejects.toThrow(
      `Unexpected timeEntries link on work package 42: ${href}`,
    );
  });

  it("a numeric project needs no lookup, a range may be open, and a user name is found among the project's assignees", async () => {
    const seen: unknown[][] = [];
    server.use(
      http.get(`${BASE}/api/v3/projects/3/available_assignees`, () =>
        HttpResponse.json(halCollection([userHal(7, 'Ayşe Demir', 'ayse')])),
      ),
      http.get(`${BASE}/api/v3/time_entries`, ({ request }) => {
        seen.push(queryOf(request.url).filters);
        return HttpResponse.json(halCollection([]));
      }),
    );
    await makeClient().listTimeEntries({ projectId: 3, user: 'ayşe demir', spentAfter: '2026-12-01', pageSize: 20, offset: 2 });
    expect(seen[0]).toEqual([
      { project_id: { operator: '=', values: ['3'] } },
      { user_id: { operator: '=', values: ['7'] } },
      { spent_on: { operator: '<>d', values: ['2026-12-01', ''] } },
    ]);
  });

  it('a group or placeholder name is refused: time is logged by users', async () => {
    server.use(
      http.get(`${BASE}/api/v3/projects/3/available_assignees`, () =>
        HttpResponse.json(halCollection([userHal(7, 'Ayşe Demir', 'ayse'), groupHal(15, 'Backend')])),
      ),
    );
    await expect(makeClient().listTimeEntries({ projectId: 3, user: 'backend' })).rejects.toThrow(
      "'backend' matches Backend, which is a group or placeholder, not a user; time is logged by users. " +
        'Pass a user\'s name or id, or "me".',
    );
  });

  it('a user name without a project is refused before any request', async () => {
    await expect(makeClient().listTimeEntries({ user: 'Ayşe Demir' })).rejects.toThrow(
      "Pass projectId to look up user 'Ayşe Demir' by name, or pass \"me\" or a numeric user id.",
    );
  });
});
