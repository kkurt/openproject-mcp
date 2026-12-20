/** HAL+JSON fixtures shared across core tests. */

export function halCollection<T>(
  elements: T[],
  opts: { total?: number; count?: number; pageSize?: number; offset?: number } = {},
): Record<string, unknown> {
  return {
    _type: 'Collection',
    total: opts.total ?? elements.length,
    count: opts.count ?? elements.length,
    pageSize: opts.pageSize ?? elements.length,
    offset: opts.offset ?? 1,
    _embedded: { elements },
  };
}

export function workPackageHal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { _links: linkOverrides, ...rest } = overrides as { _links?: Record<string, unknown> };
  return {
    _type: 'WorkPackage',
    id: 42,
    subject: 'Fix the login crash',
    description: { format: 'markdown', raw: 'Steps to reproduce...', html: '<p>Steps</p>' },
    lockVersion: 3,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-02T00:00:00Z',
    startDate: null,
    dueDate: null,
    estimatedTime: null,
    percentageDone: null,
    _links: {
      self: { href: '/api/v3/work_packages/42' },
      type: { href: '/api/v3/types/1', title: 'Bug' },
      status: { href: '/api/v3/statuses/1', title: 'New' },
      priority: { href: '/api/v3/priorities/8', title: 'High' },
      assignee: { href: '/api/v3/users/5', title: 'Alice' },
      author: { href: '/api/v3/users/1', title: 'Bob' },
      project: { href: '/api/v3/projects/3', title: 'Demo Project' },
      parent: { href: '/api/v3/work_packages/40', title: 'Epic: Auth' },
      ...linkOverrides,
    },
    ...rest,
  };
}

export function statusHal(id: number, name: string, isClosed = false): Record<string, unknown> {
  return {
    _type: 'Status',
    id,
    name,
    isClosed,
    _links: { self: { href: `/api/v3/statuses/${id}`, title: name } },
  };
}

export function typeHal(id: number, name: string): Record<string, unknown> {
  return { _type: 'Type', id, name, _links: { self: { href: `/api/v3/types/${id}`, title: name } } };
}

export function priorityHal(id: number, name: string): Record<string, unknown> {
  return { _type: 'Priority', id, name, _links: { self: { href: `/api/v3/priorities/${id}`, title: name } } };
}

export function activityHal(id: number, raw: string, user = 'Alice'): Record<string, unknown> {
  return {
    _type: 'Activity::Comment',
    id,
    comment: { format: 'markdown', raw, html: `<p>${raw}</p>` },
    createdAt: '2024-01-03T00:00:00Z',
    _links: { user: { href: '/api/v3/users/5', title: user } },
  };
}

/** A user as `available_assignees` returns it (e-mail included, as OpenProject sends it). */
export function userHal(id: number, name: string, login: string): Record<string, unknown> {
  return {
    _type: 'User',
    id,
    name,
    login,
    email: `${login}@example.test`,
    _links: { self: { href: `/api/v3/users/${id}`, title: name } },
  };
}

/** A group as `available_assignees` returns it (no login). */
export function groupHal(id: number, name: string): Record<string, unknown> {
  return { _type: 'Group', id, name, _links: { self: { href: `/api/v3/groups/${id}`, title: name } } };
}

/** A work-package form whose schema carries the given fields (only forms embed allowedValues). */
export function editFormHal(
  schema: Record<string, unknown>,
  validationErrors: Record<string, unknown> = {},
): Record<string, unknown> {
  return { _type: 'Form', _embedded: { schema, payload: {}, validationErrors } };
}

/** A form validation error as OpenProject reports it per attribute. */
export function validationErrorHal(attribute: string, message: string): Record<string, unknown> {
  return {
    _type: 'Error',
    errorIdentifier: 'urn:openproject-org:api:v3:errors:PropertyConstraintViolation',
    message,
    _embedded: { details: { attribute } },
  };
}

/** A form response whose status schema exposes the given allowed transitions. */
export function formHal(allowed: Array<{ id: number; name: string }>): Record<string, unknown> {
  return {
    _type: 'Form',
    _embedded: {
      schema: {
        status: {
          type: 'Status',
          _embedded: {
            allowedValues: allowed.map((s) => statusHal(s.id, s.name)),
          },
        },
      },
      payload: {},
      validationErrors: {},
    },
  };
}

/** A sprint as `/projects/{id}/sprints` returns it; its status is a URN link. */
export function sprintHal(id: number, name: string, status: string): Record<string, unknown> {
  return {
    _type: 'Sprint',
    id,
    name,
    startDate: '2026-12-14',
    finishDate: '2026-12-27',
    _links: {
      self: { href: `/api/v3/sprints/${id}`, title: name },
      status: { href: `urn:openproject-org:api:v3:sprints:status:${status}`, title: status },
      definingWorkspace: { href: '/api/v3/projects/3', title: 'Demo Project' },
    },
  };
}

/** A version as `/projects/{id}/versions` returns it. */
export function versionHal(id: number, name: string, status: string): Record<string, unknown> {
  return {
    _type: 'Version',
    id,
    name,
    status,
    sharing: 'none',
    startDate: null,
    endDate: '2027-01-31',
    _links: { self: { href: `/api/v3/versions/${id}`, title: name }, definingProject: { href: '/api/v3/projects/3' } },
  };
}

/** A relation as OpenProject returns it: `type` reads from the `from` side, `reverseType` from the `to` side. */
export function relationHal(id: number, type: string, reverseType: string, fromId: number, toId: number): Record<string, unknown> {
  return {
    _type: 'Relation',
    id,
    name: type,
    type,
    reverseType,
    description: null,
    _links: {
      self: { href: `/api/v3/relations/${id}` },
      from: { href: `/api/v3/work_packages/${fromId}`, title: `WP ${fromId}` },
      to: { href: `/api/v3/work_packages/${toId}`, title: `WP ${toId}` },
    },
  };
}

/** A time entry as `/time_entries` returns it on OpenProject 18 (the work package is the `entity`). */
export function timeEntryHal(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { _links: linkOverrides, ...rest } = overrides as { _links?: Record<string, unknown> };
  return {
    _type: 'TimeEntry',
    id,
    comment: { format: 'plain', raw: 'Investigated the crash', html: '<p>Investigated the crash</p>' },
    spentOn: '2026-12-18',
    hours: 'PT1H30M',
    ongoing: false,
    _links: {
      self: { href: `/api/v3/time_entries/${id}` },
      project: { href: '/api/v3/projects/3', title: 'Demo Project' },
      entity: { href: '/api/v3/work_packages/42', title: 'Fix the login crash' },
      user: { href: '/api/v3/users/5', title: 'Alice' },
      activity: { href: '/api/v3/time_entries/activities/1', title: 'Development' },
      ...linkOverrides,
    },
    ...rest,
  };
}
