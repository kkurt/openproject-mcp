/**
 * HAL+JSON -> compact DTO mappers. Each mapper strips `_links`/`_embedded` noise
 * and resolves link titles / hrefs into flat fields.
 */
import type {
  ActivityDTO,
  AssigneeDTO,
  AttachmentDTO,
  CommentDTO,
  EditableWorkPackageFields,
  Formattable,
  HalLink,
  HalResource,
  PriorityDTO,
  ProjectDTO,
  RelationDTO,
  SchemaFieldDTO,
  SprintDTO,
  StatusDTO,
  TimeEntryDTO,
  TypeDTO,
  UserDTO,
  ValidationErrorDTO,
  VersionDTO,
  WorkPackageDetailDTO,
  WorkPackageSchemaDTO,
  WorkPackageSummaryDTO,
} from './types.js';
import { resolveHref } from './http.js';

// --- link helpers -----------------------------------------------------------

function singleLink(res: HalResource, key: string): HalLink | undefined {
  const link = res._links?.[key];
  if (Array.isArray(link)) return link[0];
  return link ?? undefined;
}

function linkTitle(res: HalResource, key: string): string | null {
  return singleLink(res, key)?.title ?? null;
}

export function linkHref(res: HalResource, key: string): string | null {
  return singleLink(res, key)?.href ?? null;
}

/** Extract the trailing numeric id from a HAL href like `/api/v3/statuses/7`. */
export function idFromHref(href: string | null | undefined): number | null {
  if (!href) return null;
  const match = /\/(\d+)(?:\/[^/]*)?\/?$/.exec(href);
  return match ? Number(match[1]) : null;
}

function absolutize(baseUrl: string, href: string | null): string | null {
  return href ? resolveHref(baseUrl, href) : null;
}

function raw(value: unknown): string | null {
  if (value && typeof value === 'object' && 'raw' in (value as object)) {
    return (value as Formattable).raw ?? null;
  }
  return null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const ISO_DURATION =
  /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/** Convert an ISO-8601 duration (e.g. "PT1H30M", "P1DT2H") to decimal hours; a day counts as 24h. */
export function iso8601ToHours(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DURATION.exec(value);
  if (!match || match.slice(1).every((part) => part === undefined)) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return Math.round((days * 24 + hours + minutes / 60 + seconds / 3600) * 10_000) / 10_000;
}

export function workPackageWebUrl(baseUrl: string, id: number): string {
  return `${baseUrl}/work_packages/${id}`;
}

// --- resource mappers -------------------------------------------------------

export function mapProject(hal: HalResource, baseUrl: string): ProjectDTO {
  const id = hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0;
  return {
    id,
    identifier: str(hal['identifier']) ?? '',
    name: str(hal['name']) ?? '',
    active: typeof hal['active'] === 'boolean' ? (hal['active'] as boolean) : null,
    description: raw(hal['description']),
    url: `${baseUrl}/projects/${str(hal['identifier']) ?? id}`,
  };
}

export function mapWorkPackageSummary(hal: HalResource, baseUrl: string): WorkPackageSummaryDTO {
  const id = hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0;
  return {
    id,
    type: linkTitle(hal, 'type'),
    subject: str(hal['subject']) ?? '',
    status: linkTitle(hal, 'status'),
    priority: linkTitle(hal, 'priority'),
    assignee: linkTitle(hal, 'assignee'),
    updatedAt: str(hal['updatedAt']),
    // Milestones have no dueDate in the API, only `date`.
    dueDate: str(hal['dueDate']) ?? str(hal['date']),
    url: workPackageWebUrl(baseUrl, id),
  };
}

export function mapEditableFields(hal: HalResource): EditableWorkPackageFields {
  return {
    subject: str(hal['subject']) ?? '',
    description: raw(hal['description']) ?? '',
    startDate: str(hal['startDate']),
    dueDate: str(hal['dueDate']),
    estimatedHours: iso8601ToHours(hal['estimatedTime']),
    percentageDone: num(hal['percentageDone']),
    priority: linkTitle(hal, 'priority'),
    assignee: linkTitle(hal, 'assignee'),
    responsible: linkTitle(hal, 'responsible'),
    parentId: idFromHref(linkHref(hal, 'parent')),
    sprint: linkTitle(hal, 'sprint'),
    version: linkTitle(hal, 'version'),
  };
}

export function mapComment(hal: HalResource): CommentDTO {
  return {
    id: hal.id ?? 0,
    author: linkTitle(hal, 'user'),
    comment: raw(hal['comment']) ?? '',
    createdAt: str(hal['createdAt']),
  };
}

export function mapActivity(hal: HalResource): ActivityDTO {
  const comment = raw(hal['comment']) ?? '';
  const details = Array.isArray(hal['details'])
    ? (hal['details'] as unknown[]).map((d) => raw(d) ?? '').filter(Boolean)
    : [];
  return {
    id: hal.id ?? 0,
    kind: comment.trim() ? 'comment' : 'change',
    author: linkTitle(hal, 'user'),
    authorId: idFromHref(linkHref(hal, 'user')),
    comment,
    details,
    version: num(hal['version']),
    internal: typeof hal['internal'] === 'boolean' ? (hal['internal'] as boolean) : null,
    createdAt: str(hal['createdAt']),
  };
}

/**
 * Map a raw schema resource into compact field lists (skips meta keys): standard fields in
 * `fields`, custom fields in `customFields`, each field once. A form's schema has no self link,
 * so its href can be passed in.
 */
export function mapWorkPackageSchema(hal: HalResource, schemaHref?: string): WorkPackageSchemaDTO {
  const id = schemaIdFromHref(schemaHref ?? linkHref(hal, 'self'));
  const fields: SchemaFieldDTO[] = [];
  const customFields: SchemaFieldDTO[] = [];
  for (const [key, value] of Object.entries(hal)) {
    if (key.startsWith('_') || !value || typeof value !== 'object') continue;
    const v = value as HalResource;
    if (typeof v['type'] !== 'string') continue;
    const field: SchemaFieldDTO = {
      key,
      name: str(v['name']) ?? key,
      type: v['type'],
      required: v['required'] === true,
      writable: v['writable'] === true,
    };
    // Only forms embed the values as a list; users/versions get a link to a search instead.
    const allowed = v._links?.['allowedValues'];
    if (Array.isArray(allowed) && allowed.length > 0) field.allowedValues = allowed.flatMap((a) => a.title ?? a.href ?? []);
    (/^customField\d+$/.test(key) ? customFields : fields).push(field);
  }
  return { id, fields, customFields };
}

/** Extract "6-7" from /api/v3/work_packages/schemas/6-7 (ids there are not purely numeric). */
function schemaIdFromHref(href: string | null): string {
  if (!href) return '';
  const match = /\/schemas\/([^/]+)\/?$/.exec(href);
  return match?.[1] ?? '';
}

/**
 * A relation seen from the current work package. OpenProject's `type` reads from the `from` side
 * ("from blocks to"), so on the `to` side the `reverseType` ("blocked") is the one that holds.
 */
export function mapRelation(hal: HalResource, currentWorkPackageId: number): RelationDTO {
  const fromHref = linkHref(hal, 'from');
  const fromId = idFromHref(fromHref);
  const isFrom = fromId === currentWorkPackageId;
  const other = singleLink(hal, isFrom ? 'to' : 'from');
  const type = str(hal['type']);
  return {
    id: hal.id ?? 0,
    type: (isFrom ? type : (str(hal['reverseType']) ?? type)) ?? 'relates',
    targetId: idFromHref(other?.href),
    targetSubject: other?.title ?? null,
    description: str(hal['description']),
  };
}

export function mapAttachment(hal: HalResource, baseUrl: string): AttachmentDTO {
  const download = linkHref(hal, 'downloadLocation') ?? linkHref(hal, 'staticDownloadLocation');
  return {
    id: hal.id ?? 0,
    fileName: str(hal['fileName']) ?? '',
    fileSize: num(hal['fileSize']),
    contentType: str(hal['contentType']),
    downloadUrl: absolutize(baseUrl, download),
  };
}

export function mapStatus(hal: HalResource): StatusDTO {
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    name: str(hal['name']) ?? '',
    isClosed: typeof hal['isClosed'] === 'boolean' ? (hal['isClosed'] as boolean) : null,
  };
}

export function mapType(hal: HalResource): TypeDTO {
  return { id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0, name: str(hal['name']) ?? '' };
}

export function mapPriority(hal: HalResource): PriorityDTO {
  return { id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0, name: str(hal['name']) ?? '' };
}

export function mapUser(hal: HalResource): UserDTO {
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    name: str(hal['name']) ?? '',
    login: str(hal['login']),
    email: str(hal['email']),
  };
}

export function mapAssignee(hal: HalResource): AssigneeDTO {
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    name: str(hal['name']) ?? '',
    type: str(hal['_type']) ?? 'User',
  };
}

/** A sprint; its status link is a URN such as `urn:openproject-org:api:v3:sprints:status:active`. */
export function mapSprint(hal: HalResource): SprintDTO {
  const status = linkHref(hal, 'status');
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    name: str(hal['name']) ?? '',
    status: status ? (status.split(':').pop() ?? null) : null,
    startDate: str(hal['startDate']),
    finishDate: str(hal['finishDate']),
  };
}

export function mapVersion(hal: HalResource): VersionDTO {
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    name: str(hal['name']) ?? '',
    status: str(hal['status']),
    startDate: str(hal['startDate']),
    endDate: str(hal['endDate']),
  };
}

/** A time entry; OpenProject 18 links the work package as `entity`, older versions as `workPackage`. */
export function mapTimeEntry(hal: HalResource): TimeEntryDTO {
  const entity = linkHref(hal, 'entity');
  const wpKey = entity && /\/work_packages\/\d+$/.test(entity) ? 'entity' : 'workPackage';
  return {
    id: hal.id ?? idFromHref(linkHref(hal, 'self')) ?? 0,
    spentOn: str(hal['spentOn']),
    hours: iso8601ToHours(hal['hours']),
    comment: raw(hal['comment']) || null,
    user: linkTitle(hal, 'user'),
    userId: idFromHref(linkHref(hal, 'user')),
    workPackageId: idFromHref(linkHref(hal, wpKey)),
    workPackageSubject: linkTitle(hal, wpKey),
    project: linkTitle(hal, 'project'),
    activity: linkTitle(hal, 'activity'),
  };
}

// --- work package detail assembly ------------------------------------------

/** Custom field values keyed by `customField<N>`; link fields map to titles (an array for multi-select). */
export function collectCustomFields(hal: HalResource): Record<string, unknown> {
  const custom: Record<string, unknown> = {};
  const re = /^customField\d+$/;
  for (const [key, value] of Object.entries(hal)) {
    if (re.test(key)) custom[key] = raw(value) ?? value;
  }
  if (hal._links) {
    for (const [key, value] of Object.entries(hal._links)) {
      if (!re.test(key) || !value) continue;
      custom[key] = Array.isArray(value) ? value.map((l) => l.title ?? l.href) : (value.title ?? value.href);
    }
  }
  return custom;
}

/** Flatten a form's `validationErrors` (one Error or MultipleErrors per attribute) to one entry per message. */
export function mapValidationErrors(form: HalResource): ValidationErrorDTO[] {
  const byField = (form._embedded?.['validationErrors'] ?? {}) as Record<string, HalResource>;
  const out: ValidationErrorDTO[] = [];
  for (const [field, error] of Object.entries(byField)) {
    const nested = error._embedded?.['errors'];
    for (const e of Array.isArray(nested) ? (nested as HalResource[]) : [error]) {
      out.push({ field, message: str(e['message']) ?? 'Invalid value' });
    }
  }
  return out;
}

function parentChildRelations(hal: HalResource): RelationDTO[] {
  const relations: RelationDTO[] = [];
  const parent = singleLink(hal, 'parent');
  if (parent?.href) {
    relations.push({
      id: 0,
      type: 'parent',
      targetId: idFromHref(parent.href),
      targetSubject: parent.title ?? null,
      description: null,
    });
  }
  const children = hal._links?.['children'];
  if (Array.isArray(children)) {
    for (const child of children) {
      relations.push({
        id: 0,
        type: 'child',
        targetId: idFromHref(child.href),
        targetSubject: child.title ?? null,
        description: null,
      });
    }
  }
  return relations;
}

export interface WorkPackageDetailParts {
  comments: CommentDTO[];
  relations: RelationDTO[];
  attachments: AttachmentDTO[];
}

export function mapWorkPackageDetail(
  hal: HalResource,
  parts: WorkPackageDetailParts,
  baseUrl: string,
): WorkPackageDetailDTO {
  const summary = mapWorkPackageSummary(hal, baseUrl);
  const projectHref = linkHref(hal, 'project');
  return {
    ...summary,
    description: raw(hal['description']),
    project: projectHref
      ? { id: idFromHref(projectHref), name: linkTitle(hal, 'project') }
      : null,
    author: linkTitle(hal, 'author'),
    createdAt: str(hal['createdAt']),
    startDate: str(hal['startDate']),
    estimatedHours: iso8601ToHours(hal['estimatedTime']),
    percentageDone: num(hal['percentageDone']),
    sprint: linkTitle(hal, 'sprint'),
    version: linkTitle(hal, 'version'),
    lockVersion: num(hal['lockVersion']) ?? 0,
    customFields: collectCustomFields(hal),
    comments: parts.comments,
    relations: [...parentChildRelations(hal), ...parts.relations],
    attachments: parts.attachments,
  };
}
