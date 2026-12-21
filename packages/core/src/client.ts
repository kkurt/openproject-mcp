/**
 * High-level OpenProject API v3 client. Returns compact DTOs, resolves friendly
 * names (types/statuses/priorities) to ids, handles pagination and the
 * lockVersion/409 update dance, and discovers allowed status transitions from
 * the work-package form.
 */
import { HttpClient, type HttpClientOptions } from './http.js';
import { buildCustomFieldPatch } from './custom-fields.js';
import {
  AuthError,
  ConflictError,
  NotFoundError,
  NotOpenProjectError,
  OpenProjectError,
  UnprocessableError,
} from './errors.js';
import {
  assigneeIdFilter,
  closedStatusFilter,
  dueDateBetweenFilter,
  noAssigneeFilter,
  noSprintFilter,
  noVersionFilter,
  openStatusFilter,
  priorityIdFilter,
  searchFilter,
  serializeFilters,
  serializeSortBy,
  sprintIdFilter,
  statusIdFilter,
  typeIdFilter,
  updatedAfterFilter,
  versionIdFilter,
  type Filter,
  type SortBy,
} from './filters.js';
import * as map from './map.js';
import type {
  ActivityDTO,
  AssigneeDTO,
  AttachmentDTO,
  BoardColumnDTO,
  BoardDTO,
  CommentDTO,
  CreateWorkPackageParams,
  EditableWorkPackageFields,
  HalCollection,
  HalResource,
  PriorityDTO,
  ProjectDTO,
  RelationDTO,
  SprintDTO,
  StatusDTO,
  StatusTransitionDTO,
  TimeEntryCollectionResult,
  TypeDTO,
  UpdateWorkPackageParams,
  UserDTO,
  VersionDTO,
  WorkPackageChanges,
  WorkPackageCollectionResult,
  WorkPackageCreatePreview,
  WorkPackageDetailDTO,
  WorkPackageEditPreview,
  WorkPackageEditResult,
  WorkPackageSchemaDTO,
  WorkPackageSummaryDTO,
} from './types.js';

export interface ListWorkPackagesParams {
  /** Type names or ids (e.g. ["Bug","Feature"] or ["1","7"]). */
  types?: string[];
  /** Status names or ids; the special values "open" / "closed" are honored. Default: open. */
  statuses?: string[];
  /**
   * "me", "none" (unassigned), a numeric user id, or an exact name or login of one of the project's
   * available assignees.
   */
  assignee?: string;
  /** Priority names or ids. */
  priority?: string[];
  /** "none" (in no sprint), or the name or id of one of the project's sprints. */
  sprint?: string;
  /** "none" (no version), or the name or id of one of the project's versions. */
  version?: string;
  /** ISO timestamp; only work packages updated on/after it. */
  updatedAfter?: string;
  /** YYYY-MM-DD; only work packages due on/after it. Work packages without a due date are left out. */
  dueAfter?: string;
  /** YYYY-MM-DD; only work packages due on/before it. Work packages without a due date are left out. */
  dueBefore?: string;
  /** Full-text search. */
  search?: string;
  /** Sort pairs. Default: priority desc, then id asc. */
  sortBy?: SortBy;
  pageSize?: number;
  /** 1-based page offset (OpenProject convention). Default 1. */
  offset?: number;
}

/** Relation types, each read from the work package's side: "10 blocks 20", "10 is partof 20". */
export const RELATION_TYPES = [
  'relates',
  'duplicates',
  'duplicated',
  'blocks',
  'blocked',
  'precedes',
  'follows',
  'includes',
  'partof',
  'requires',
  'required',
] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

export interface CreateRelationParams {
  /** How the work package relates to the target, read from its side. */
  type: RelationType;
  /** The other work package's id. */
  targetId: number;
  description?: string;
  /** Working days between the two; precedes and follows only. */
  lag?: number;
}

/** What creating a relation would do, read with GETs only: OpenProject has no relation form to validate against. */
export interface RelationCreatePreview {
  workPackage: WorkPackageSummaryDTO;
  target: WorkPackageSummaryDTO;
  type: RelationType;
  description: string | null;
  lag: number | null;
  /** False when OpenProject does not offer this user to add relations to the work package. */
  canAddRelation: boolean;
  /** Relations already between the two, read from the work package's side. */
  existing: RelationDTO[];
}

/** Refuse what OpenProject would reject or ignore before anything is sent. */
function assertRelationValid(id: number, params: CreateRelationParams): void {
  if (params.targetId === id) throw new UnprocessableError(`Work package ${id} cannot be related to itself.`, 422);
  if (params.lag !== undefined && params.type !== 'precedes' && params.type !== 'follows') {
    throw new UnprocessableError(`lag applies to precedes and follows relations only, not to ${params.type}.`, 422);
  }
}

export interface ListTimeEntriesParams {
  /** Project id or identifier. */
  projectId?: string | number;
  workPackageId?: number;
  /** "me", a numeric user id, or (with projectId) an exact name or login of one of the project's assignees. */
  user?: string;
  /** YYYY-MM-DD; entries spent on or after it. */
  spentAfter?: string;
  /** YYYY-MM-DD; entries spent on or before it. */
  spentBefore?: string;
  pageSize?: number;
  /** 1-based page offset. Default 1. */
  offset?: number;
}

const TIME_ENTRY_SORT: SortBy = [
  ['spent_on', 'desc'],
  ['id', 'desc'],
];

const DEFAULT_SORT: SortBy = [
  ['priority', 'desc'],
  ['id', 'asc'],
];

function isNumericId(value: string): boolean {
  return /^\d+$/.test(value);
}

/** Convert decimal hours to an ISO-8601 duration (e.g. 1.5 -> "PT1H30M"). */
export function hoursToIso8601(hours: number): string {
  const totalMinutes = Math.max(0, Math.round(hours * 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  let out = 'PT';
  if (h) out += `${h}H`;
  if (m) out += `${m}M`;
  return out === 'PT' ? 'PT0H' : out;
}

const SCHEMA_WITHOUT_OPTIONS_NOTE =
  'Allowed values are not listed: OpenProject refused this user the edit form of the work package (403).';

/** A form endpoint validates a body without saving it, so a failed form request may be resent. */
const FORM_REQUEST = { idempotent: true };

/** The schema a form embeds (with allowed values for list fields). */
function formSchemaOf(form: HalResource): HalResource {
  return (form._embedded?.['schema'] ?? {}) as HalResource;
}

/** How many names an unknown-assignee error lists before it only counts the rest. */
const ASSIGNEE_NAMES_SHOWN = 20;

/**
 * Fold a person's name for an exact match: NFC, trimmed, single spaces, Turkish İ/I/ı as i, lower case,
 * and the i + U+0307 that lower-casing İ elsewhere leaves behind as i.
 */
function foldName(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .replace(/i\u0307/g, 'i');
}

/** The reserved words "me" and "none", in any case and with stray spaces. */
function isWord(value: string, word: 'me' | 'none'): boolean {
  return value.trim().toLowerCase() === word;
}

/** Who a user reference resolved to: the name is the matched person's, or the id as given. */
interface ResolvedUser {
  id: number;
  href: string;
  name: string;
}

/** The numeric id of the project a work package belongs to. */
function projectIdOf(id: number | string, wp: HalResource): number {
  const projectId = map.idFromHref(map.linkHref(wp, 'project'));
  if (projectId === null) throw new NotFoundError(`Work package ${id} has no project link`, 404);
  return projectId;
}

function lockVersionOf(wp: HalResource): number {
  return typeof wp['lockVersion'] === 'number' ? wp['lockVersion'] : 0;
}

/** Refuse an edit based on a read that someone else's change has since superseded. */
function assertLockVersionFresh(id: number | string, expected: number, current: number): void {
  if (expected !== current) {
    throw new ConflictError(
      `Work package ${id} was modified after lockVersion ${expected} was read (current: ${current}). ` +
        'Re-read it and re-apply the change.',
      409,
    );
  }
}

/** Pull the status id out of a board widget's query filters, if it is status-based. */
function extractStatusId(filters: unknown): number | null {
  if (!Array.isArray(filters)) return null;
  for (const f of filters) {
    if (f && typeof f === 'object') {
      const spec = (f as Record<string, { values?: unknown[] } | undefined>).status_id ??
        (f as Record<string, { values?: unknown[] } | undefined>).status;
      const raw = spec?.values?.[0];
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export class OpenProjectClient {
  readonly http: HttpClient;
  readonly baseUrl: string;

  private statusCache: StatusDTO[] | undefined;
  private typeCache: TypeDTO[] | undefined;
  private priorityCache: PriorityDTO[] | undefined;
  private currentUserCache: UserDTO | undefined;

  constructor(options: HttpClientOptions | { http: HttpClient }) {
    this.http = 'http' in options ? options.http : new HttpClient(options);
    this.baseUrl = this.http.baseUrl;
  }

  // --- reference data (cached) ---------------------------------------------

  async listProjects(): Promise<ProjectDTO[]> {
    const col = await this.http.get<HalCollection>('/projects', { query: { pageSize: 200 } });
    return (col._embedded?.elements ?? []).map((e) => map.mapProject(e, this.baseUrl));
  }

  async getProject(idOrIdentifier: string | number): Promise<ProjectDTO> {
    const hal = await this.http.get<HalResource>(`/projects/${encodeURIComponent(String(idOrIdentifier))}`);
    return map.mapProject(hal, this.baseUrl);
  }

  async listStatuses(): Promise<StatusDTO[]> {
    if (!this.statusCache) {
      const col = await this.http.get<HalCollection>('/statuses', { query: { pageSize: 200 } });
      this.statusCache = (col._embedded?.elements ?? []).map(map.mapStatus);
    }
    return this.statusCache;
  }

  async listTypes(): Promise<TypeDTO[]> {
    if (!this.typeCache) {
      const col = await this.http.get<HalCollection>('/types', { query: { pageSize: 200 } });
      this.typeCache = (col._embedded?.elements ?? []).map(map.mapType);
    }
    return this.typeCache;
  }

  async listPriorities(): Promise<PriorityDTO[]> {
    if (!this.priorityCache) {
      const col = await this.http.get<HalCollection>('/priorities', { query: { pageSize: 200 } });
      this.priorityCache = (col._embedded?.elements ?? []).map(map.mapPriority);
    }
    return this.priorityCache;
  }

  async getCurrentUser(): Promise<UserDTO> {
    if (!this.currentUserCache) {
      const hal = await this.http.get<HalResource | undefined>('/users/me');
      if (hal?._type !== 'User') {
        throw new NotOpenProjectError('The server at OPENPROJECT_URL did not return an OpenProject user for /api/v3/users/me', 0);
      }
      this.currentUserCache = map.mapUser(hal);
    }
    return this.currentUserCache;
  }

  // --- assignees -----------------------------------------------------------

  /** Who can be assigned work packages in a project (users, and groups/placeholders where allowed). */
  async listAssignees(projectId: string | number): Promise<AssigneeDTO[]> {
    return (await this.availableAssignees(projectId)).map(map.mapAssignee);
  }

  /** The raw `available_assignees` collection (unpaginated: OpenProject ignores pageSize there). */
  private async availableAssignees(projectId: string | number): Promise<HalResource[]> {
    const col = await this.http.get<HalCollection>(
      `/projects/${encodeURIComponent(String(projectId))}/available_assignees`,
    );
    return col._embedded?.elements ?? [];
  }

  // --- sprints and versions -----------------------------------------------

  /** The sprints a project can plan work packages into (OpenProject 18+). */
  async listSprints(projectId: string | number): Promise<SprintDTO[]> {
    return (await this.allElements(`/projects/${encodeURIComponent(String(projectId))}/sprints`)).map(map.mapSprint);
  }

  /** The versions available to a project: its own and those shared with it. */
  async listVersions(projectId: string | number): Promise<VersionDTO[]> {
    return (await this.allElements(`/projects/${encodeURIComponent(String(projectId))}/versions`)).map(map.mapVersion);
  }

  /** Every element of a collection, page by page; `query` is sent with each page (e.g. filters). */
  private async allElements(path: string, query: Record<string, string> = {}): Promise<HalResource[]> {
    const all: HalResource[] = [];
    for (let offset = 1; ; offset += 1) {
      const col = await this.http.get<HalCollection>(path, { query: { ...query, pageSize: 200, offset } });
      const page = col._embedded?.elements ?? [];
      all.push(...page);
      if (page.length === 0 || all.length >= col.total) return all;
    }
  }

  // --- boards (OpenProject stores boards as grids) -------------------------

  /** List boards. Optionally restrict to one project (by identifier). */
  async listBoards(projectId?: string | number): Promise<BoardDTO[]> {
    const [col, statuses] = await Promise.all([
      this.http.get<HalCollection>('/grids', { query: { pageSize: 200 } }),
      this.listStatuses(),
    ]);
    const statusName = (id: number | null): string | null =>
      id == null ? null : (statuses.find((s) => s.id === id)?.name ?? null);

    const boards: BoardDTO[] = [];
    for (const grid of col._embedded?.elements ?? []) {
      const scopeLink = grid._links?.['scope'];
      const scope = (Array.isArray(scopeLink) ? scopeLink[0] : scopeLink)?.href ?? '';
      if (!/\/boards\/?$/.test(scope)) continue; // only board grids

      const identifier = /\/projects\/([^/]+)\/boards\/?$/.exec(scope)?.[1] ?? null;
      if (projectId != null && identifier !== String(projectId)) continue;

      const widgets = (Array.isArray(grid['widgets']) ? grid['widgets'] : []) as Array<Record<string, unknown>>;
      const columns: BoardColumnDTO[] = widgets
        .filter((w) => w['identifier'] === 'work_package_query')
        .sort((a, b) => Number(a['startColumn'] ?? 0) - Number(b['startColumn'] ?? 0))
        .map((w, i) => {
          const opts = (w['options'] ?? {}) as Record<string, unknown>;
          const queryId = Number(opts['queryId'] ?? opts['query_id']);
          const statusId = extractStatusId(opts['filters']);
          return { name: statusName(statusId) ?? `Column ${i + 1}`, queryId, statusId, position: i + 1 };
        })
        .filter((c) => Number.isFinite(c.queryId));

      boards.push({ id: grid.id ?? 0, name: String(grid['name'] ?? ''), projectIdentifier: identifier, columns });
    }
    return boards;
  }

  /** Find a board by name within a project (throws if none or ambiguous). */
  async getBoard(name: string, projectId: string | number): Promise<BoardDTO> {
    const boards = await this.listBoards(projectId);
    const matches = boards.filter((b) => b.name.toLowerCase() === name.toLowerCase());
    if (matches.length === 0) {
      throw new NotFoundError(
        `No board named '${name}' in project '${projectId}'. Available: ${boards.map((b) => b.name).join(', ') || '(none)'}`,
        404,
      );
    }
    if (matches.length > 1) {
      throw new OpenProjectError(`Multiple boards named '${name}' in project '${projectId}'; rename to disambiguate.`, 409);
    }
    return matches[0]!;
  }

  /** Cards in a board column, via its saved query scoped to the project (preserves board order). */
  async listBoardColumnWorkPackages(
    projectId: string | number,
    queryId: number,
    params: { pageSize?: number; offset?: number } = {},
  ): Promise<WorkPackageCollectionResult> {
    const query = { query_id: queryId, pageSize: params.pageSize ?? 50, offset: params.offset ?? 1 };
    const col = await this.http.get<HalCollection>(
      `/projects/${encodeURIComponent(String(projectId))}/work_packages`,
      { query },
    );
    return {
      elements: (col._embedded?.elements ?? []).map((e) => map.mapWorkPackageSummary(e, this.baseUrl)),
      total: col.total,
      count: col.count,
      pageSize: col.pageSize,
      offset: col.offset,
    };
  }

  async listAllBoardColumnWorkPackages(
    projectId: string | number,
    queryId: number,
  ): Promise<WorkPackageSummaryDTO[]> {
    const pageSize = 100;
    const all: WorkPackageSummaryDTO[] = [];
    let offset = 1;
    for (;;) {
      const page = await this.listBoardColumnWorkPackages(projectId, queryId, { pageSize, offset });
      all.push(...page.elements);
      if (page.elements.length === 0 || all.length >= page.total) break;
      offset += 1;
    }
    return all;
  }

  // --- name -> id resolution -----------------------------------------------

  private resolve(items: Array<{ id: number; name: string }>, value: string, kind: string): number {
    if (isNumericId(value)) return Number(value);
    const found = items.find((i) => i.name.toLowerCase() === value.toLowerCase());
    if (!found) {
      throw new NotFoundError(
        `Unknown ${kind}: '${value}'. Known: ${items.map((i) => i.name).join(', ') || '(none)'}`,
        404,
      );
    }
    return found.id;
  }

  /**
   * A sprint or version of the project by name (any case) or id, always checked against the project's list:
   * shared sprints and versions need not have unique names, and a name may look like an id, so more than one
   * match is refused rather than guessed.
   */
  private async resolveSprintOrVersion(
    kind: 'sprint' | 'version',
    value: string,
    projectId: string | number,
  ): Promise<{ id: number; name: string }> {
    const items = kind === 'sprint' ? await this.listSprints(projectId) : await this.listVersions(projectId);
    const wanted = value.trim();
    const matches = items.filter(
      (i) => i.name.trim().toLowerCase() === wanted.toLowerCase() || (isNumericId(wanted) && i.id === Number(wanted)),
    );
    const listed = (list: Array<{ id: number; name: string }>): string =>
      list.map((i) => `${i.name} (id ${i.id})`).join(', ');
    if (matches.length === 1) return { id: matches[0]!.id, name: matches[0]!.name };
    if (matches.length > 1) {
      const label = kind === 'sprint' ? 'Sprint' : 'Version';
      throw new NotFoundError(
        `${label} '${value}' matches several ${kind}s of project ${projectId}: ${listed(matches)}. ` +
          'Pass the id of the one you mean.',
        404,
      );
    }
    throw new NotFoundError(`Unknown ${kind}: '${value}'. Known: ${listed(items) || '(none)'}`, 404);
  }

  /** Resolves users against a project's assignee list read at most once, however many names there are. */
  private assigneeResolver(projectId: string | number): (value: string) => Promise<ResolvedUser> {
    let assignees: Promise<HalResource[]> | undefined;
    return (value) => this.resolveAssignee(value, projectId, () => (assignees ??= this.availableAssignees(projectId)));
  }

  private async resolveTypeIds(values: string[]): Promise<string[]> {
    const types = await this.listTypes();
    return values.map((v) => String(this.resolve(types, v, 'type')));
  }

  private async resolveStatusIds(values: string[]): Promise<string[]> {
    const statuses = await this.listStatuses();
    return values.map((v) => String(this.resolve(statuses, v, 'status')));
  }

  private async resolvePriorityIds(values: string[]): Promise<string[]> {
    const priorities = await this.listPriorities();
    return values.map((v) => String(this.resolve(priorities, v, 'priority')));
  }

  private async resolveStatusId(value: string | number): Promise<number> {
    const asString = String(value);
    if (isNumericId(asString)) return Number(asString);
    const statuses = await this.listStatuses();
    return this.resolve(statuses, asString, 'status');
  }

  private async resolveAssigneeId(value: string): Promise<number> {
    if (isWord(value, 'me')) return (await this.getCurrentUser()).id;
    if (isNumericId(value)) return Number(value);
    throw new NotFoundError(`Cannot resolve user '${value}'. Pass a numeric user id or 'me'.`, 404);
  }

  /**
   * "me", a numeric user id, or an exact name or login (case-insensitive, never partial) among the
   * project's available assignees. A name resolves to the match's own href, so a group keeps
   * `/api/v3/groups/<id>`. No match, or more than one, is an error listing the candidates.
   */
  private async resolveAssignee(
    value: string,
    projectId: string | number,
    loadAssignees: () => Promise<HalResource[]> = () => this.availableAssignees(projectId),
  ): Promise<ResolvedUser> {
    if (isWord(value, 'me')) {
      const me = await this.getCurrentUser();
      return { id: me.id, href: `/api/v3/users/${me.id}`, name: me.name };
    }
    if (isNumericId(value)) return { id: Number(value), href: `/api/v3/users/${value}`, name: value };
    let assignees: HalResource[];
    try {
      assignees = await loadAssignees();
    } catch (err) {
      if (!(err instanceof AuthError && err.status === 403)) throw err;
      throw new AuthError(
        `Cannot look up '${value}' by name: OpenProject refused this user the assignee list of project ` +
          `${projectId} (403). Pass "me" or a numeric user id instead.`,
        403,
        { cause: err },
      );
    }
    const people = assignees.map((hal) => {
      const dto = map.mapAssignee(hal);
      // The login is matched but never listed (it is often the e-mail address).
      const login = typeof hal['login'] === 'string' ? hal['login'] : null;
      return { dto, login, href: map.linkHref(hal, 'self') ?? `/api/v3/users/${dto.id}` };
    });
    const wanted = foldName(value);
    const matches = people.filter(
      ({ dto, login }) => foldName(dto.name) === wanted || (login !== null && foldName(login) === wanted),
    );
    if (matches.length === 1) return { id: matches[0]!.dto.id, href: matches[0]!.href, name: matches[0]!.dto.name };
    if (matches.length > 1) {
      const listed = matches.map(({ dto }) => `${dto.name} (id ${dto.id})`).join(', ');
      throw new NotFoundError(
        `Assignee '${value}' matches several assignees in project ${projectId}: ${listed}. Pass the numeric id.`,
        404,
      );
    }
    const names = people.map(({ dto }) => dto.name);
    const shown = names.slice(0, ASSIGNEE_NAMES_SHOWN).join(', ') || '(none)';
    const rest = names.length > ASSIGNEE_NAMES_SHOWN ? `, … (${names.length - ASSIGNEE_NAMES_SHOWN} more)` : '';
    throw new NotFoundError(
      `Unknown assignee '${value}' in project ${projectId}. Available: ${shown}${rest}. ` +
        'Pass "me", a numeric user id, or an exact name or login.',
      404,
    );
  }

  // --- work packages -------------------------------------------------------

  private async buildFilters(projectId: string | number, params: ListWorkPackagesParams): Promise<Filter[]> {
    const filters: Filter[] = [];

    const statuses = params.statuses ?? [];
    const lowered = statuses.map((s) => s.toLowerCase());
    if (statuses.length === 0 || lowered.includes('open')) {
      filters.push(openStatusFilter());
    } else if (lowered.includes('closed')) {
      filters.push(closedStatusFilter());
    } else {
      filters.push(statusIdFilter(await this.resolveStatusIds(statuses)));
    }

    if (params.types?.length) filters.push(typeIdFilter(await this.resolveTypeIds(params.types)));
    if (params.priority?.length) filters.push(priorityIdFilter(await this.resolvePriorityIds(params.priority)));
    if (params.assignee !== undefined && isWord(params.assignee, 'none')) {
      filters.push(noAssigneeFilter());
    } else if (params.assignee) {
      filters.push(assigneeIdFilter([String((await this.resolveAssignee(params.assignee, projectId)).id)]));
    }
    if (params.sprint !== undefined && isWord(params.sprint, 'none')) {
      filters.push(noSprintFilter());
    } else if (params.sprint) {
      const sprint = await this.resolveSprintOrVersion('sprint', params.sprint, projectId);
      filters.push(sprintIdFilter([String(sprint.id)]));
    }
    if (params.version !== undefined && isWord(params.version, 'none')) {
      filters.push(noVersionFilter());
    } else if (params.version) {
      const version = await this.resolveSprintOrVersion('version', params.version, projectId);
      filters.push(versionIdFilter([String(version.id)]));
    }
    if (params.updatedAfter) filters.push(updatedAfterFilter(params.updatedAfter));
    if (params.dueAfter || params.dueBefore) {
      filters.push(dueDateBetweenFilter(params.dueAfter ?? '', params.dueBefore ?? ''));
    }
    if (params.search) filters.push(searchFilter(params.search));

    return filters;
  }

  async listWorkPackages(
    projectId: string | number,
    params: ListWorkPackagesParams = {},
  ): Promise<WorkPackageCollectionResult> {
    return this.workPackagePage(projectId, await this.buildFilters(projectId, params), params);
  }

  /** One page of a project's work packages, for filters already built. */
  private async workPackagePage(
    projectId: string | number,
    filters: Filter[],
    params: ListWorkPackagesParams,
  ): Promise<WorkPackageCollectionResult> {
    const query = {
      filters: serializeFilters(filters),
      sortBy: serializeSortBy(params.sortBy ?? DEFAULT_SORT),
      pageSize: params.pageSize ?? 50,
      offset: params.offset ?? 1,
    };
    const col = await this.http.get<HalCollection>(
      `/projects/${encodeURIComponent(String(projectId))}/work_packages`,
      { query },
    );
    return {
      elements: (col._embedded?.elements ?? []).map((e) => map.mapWorkPackageSummary(e, this.baseUrl)),
      total: col.total,
      count: col.count,
      pageSize: col.pageSize,
      offset: col.offset,
    };
  }

  /** Fetch every matching work package by walking pages (offset starts at 1). */
  async listAllWorkPackages(
    projectId: string | number,
    params: ListWorkPackagesParams = {},
  ): Promise<WorkPackageSummaryDTO[]> {
    const pageSize = params.pageSize ?? 100;
    const all: WorkPackageSummaryDTO[] = [];
    let offset = params.offset ?? 1;
    // Built once, so names (assignee, sprint, ...) are looked up once rather than per page.
    const filters = await this.buildFilters(projectId, params);
    for (;;) {
      const page = await this.workPackagePage(projectId, filters, { ...params, pageSize, offset });
      all.push(...page.elements);
      if (page.elements.length === 0 || all.length >= page.total) break;
      offset += 1;
    }
    return all;
  }

  async getWorkPackage(id: number | string): Promise<WorkPackageDetailDTO> {
    const [wp, comments, relations, attachments] = await Promise.all([
      this.http.get<HalResource>(`/work_packages/${id}`),
      this.getActivities(id),
      this.getRelations(id),
      this.getAttachments(id),
    ]);
    return map.mapWorkPackageDetail(wp, { comments, relations, attachments }, this.baseUrl);
  }

  async getActivities(id: number | string): Promise<CommentDTO[]> {
    const col = await this.http.get<HalCollection>(`/work_packages/${id}/activities`);
    return (col._embedded?.elements ?? [])
      .map(map.mapComment)
      .filter((c) => c.comment.trim().length > 0);
  }

  /** Full journal: every activity including pure change entries (status changes etc.). */
  async getJournal(id: number | string): Promise<ActivityDTO[]> {
    const col = await this.http.get<HalCollection>(`/work_packages/${id}/activities`);
    return (col._embedded?.elements ?? []).map(map.mapActivity);
  }

  /**
   * Field schema for a work package (types, required/writable flags, custom fields), read from its
   * edit form because only forms list allowed values. A user refused the form gets the plain schema.
   */
  async getWorkPackageSchema(id: number | string): Promise<WorkPackageSchemaDTO> {
    const wp = await this.http.get<HalResource>(`/work_packages/${id}`);
    const schemaLink = wp._links?.['schema'];
    const href = (Array.isArray(schemaLink) ? schemaLink[0] : schemaLink)?.href;
    if (!href) throw new NotFoundError(`Work package ${id} exposes no schema link`, 404);
    let formSchema: HalResource;
    try {
      formSchema = await this.freshEditFormSchema(id, wp);
    } catch (err) {
      // A view-only user may read the schema but not open the edit form; anything else is a real failure.
      if (!(err instanceof AuthError && err.status === 403)) throw err;
      const schema = await this.http.getByHref<HalResource>(href);
      return { ...map.mapWorkPackageSchema(schema), note: SCHEMA_WITHOUT_OPTIONS_NOTE };
    }
    return map.mapWorkPackageSchema(formSchema, href);
  }

  /** Field schema for a work package not created yet, from the project's create form (lists allowed values). */
  async getNewWorkPackageSchema(projectId: string | number, type: string): Promise<WorkPackageSchemaDTO> {
    const typeId = (await this.resolveTypeIds([type]))[0];
    const form = await this.createForm(projectId, { _links: { type: { href: `/api/v3/types/${typeId}` } } });
    const payloadProject = (form._embedded?.['payload'] as HalResource | undefined)?._links?.['project'];
    const projectNumber = map.idFromHref(Array.isArray(payloadProject) ? payloadProject[0]?.href : payloadProject?.href);
    // Schema ids use the numeric project id; without it the id stays empty rather than made up.
    const schemaHref = projectNumber === null ? undefined : `/api/v3/work_packages/schemas/${projectNumber}-${typeId}`;
    return {
      ...map.mapWorkPackageSchema(formSchemaOf(form), schemaHref),
      validationErrors: map.mapValidationErrors(form),
    };
  }

  /**
   * The relations a work package is at either end of. Read from the relations collection: since
   * OpenProject 15 the per-work-package list answers 308 (deprecated), and the collection is paged.
   */
  async getRelations(id: number | string): Promise<RelationDTO[]> {
    const filters = serializeFilters([{ involved: { operator: '=', values: [String(id)] } }]);
    return (await this.allElements('/relations', { filters })).map((e) => map.mapRelation(e, Number(id)));
  }

  async getAttachments(id: number | string): Promise<AttachmentDTO[]> {
    const col = await this.http.get<HalCollection>(`/work_packages/${id}/attachments`);
    return (col._embedded?.elements ?? []).map((e) => map.mapAttachment(e, this.baseUrl));
  }

  /** Fetch an attachment's binary content (so an agent can view images / read text files). */
  async downloadAttachment(attachmentId: number | string): Promise<{
    id: number;
    fileName: string;
    contentType: string | null;
    fileSize: number | null;
    data: Buffer;
  }> {
    const att = await this.http.get<HalResource>(`/attachments/${attachmentId}`);
    const dto = map.mapAttachment(att, this.baseUrl);
    const links = att._links ?? {};
    const dl = (links['downloadLocation'] ?? links['staticDownloadLocation']) as { href?: string | null } | undefined;
    if (!dl?.href) {
      throw new NotFoundError(`Attachment ${attachmentId} has no download location`, 404);
    }
    const bin = await this.http.getBinaryByHref(dl.href);
    return {
      id: dto.id,
      fileName: dto.fileName,
      contentType: dto.contentType ?? bin.contentType,
      fileSize: dto.fileSize,
      data: bin.data,
    };
  }

  /** Discover the status transitions OpenProject currently permits for this WP (from its form). */
  async getAllowedStatusTransitions(id: number | string): Promise<StatusTransitionDTO[]> {
    // The form endpoint requires the current lockVersion in the body; omitting it
    // yields a 409 "conflicting modifications" (verified against a live instance).
    const lockVersion = await this.currentLockVersion(id);
    const form = await this.http.post<HalResource>(`/work_packages/${id}/form`, { lockVersion }, FORM_REQUEST);
    const schema = (form._embedded as Record<string, unknown> | undefined)?.['schema'] as
      | Record<string, unknown>
      | undefined;
    const status = schema?.['status'] as HalResource | undefined;
    if (!status) return [];

    const embeddedAllowed = (status._embedded as Record<string, unknown> | undefined)?.['allowedValues'];
    if (Array.isArray(embeddedAllowed)) {
      return embeddedAllowed.map((s) => {
        const mapped = map.mapStatus(s as HalResource);
        return { id: mapped.id, name: mapped.name };
      });
    }

    const linkAllowed = status._links?.['allowedValues'];
    if (Array.isArray(linkAllowed)) {
      return linkAllowed.map((l) => ({ id: map.idFromHref(l.href) ?? 0, name: l.title ?? '' }));
    }
    return [];
  }

  // --- writes --------------------------------------------------------------

  async addComment(id: number | string, markdown: string): Promise<CommentDTO> {
    const res = await this.http.post<HalResource>(`/work_packages/${id}/activities`, {
      comment: { raw: markdown },
    });
    return map.mapComment(res);
  }

  private async currentLockVersion(id: number | string): Promise<number> {
    return lockVersionOf(await this.http.get<HalResource>(`/work_packages/${id}`));
  }

  /**
   * Read the work package, build a PATCH body from that read, and send it with
   * the read's lockVersion. On a 409 the read-build-write runs once more, so a
   * body derived from current values (e.g. an appended description) is rebuilt
   * from fresh data. With `expectedLockVersion` the caller's own read is the
   * baseline: a newer version, or a 409, is surfaced as a ConflictError instead.
   */
  private async patchFromCurrent(
    id: number | string,
    build: (current: HalResource) => Promise<Record<string, unknown>>,
    expectedLockVersion?: number,
  ): Promise<HalResource> {
    const attempt = async (): Promise<HalResource> => {
      const current = await this.http.get<HalResource>(`/work_packages/${id}`);
      const lockVersion = lockVersionOf(current);
      if (expectedLockVersion !== undefined) assertLockVersionFresh(id, expectedLockVersion, lockVersion);
      const body = await build(current);
      return this.http.patch<HalResource>(`/work_packages/${id}`, { lockVersion, ...body });
    };
    try {
      return await attempt();
    } catch (err) {
      if (err instanceof ConflictError && expectedLockVersion === undefined) return attempt();
      throw err;
    }
  }

  /**
   * PATCH a work package, injecting a fresh lockVersion. On a 409 conflict the
   * lockVersion is re-fetched and the PATCH is retried exactly once.
   */
  async updateWorkPackage(
    id: number | string,
    patch: Record<string, unknown>,
  ): Promise<WorkPackageSummaryDTO> {
    return map.mapWorkPackageSummary(await this.patchFromCurrent(id, async () => patch), this.baseUrl);
  }

  /** The edit form's schema: unlike the plain schema endpoint, it embeds allowedValues for list fields. */
  private async editFormSchema(id: number | string, current: HalResource): Promise<HalResource> {
    const form = await this.http.post<HalResource>(
      `/work_packages/${id}/form`,
      { lockVersion: lockVersionOf(current) },
      FORM_REQUEST,
    );
    return formSchemaOf(form);
  }

  /** The edit form answers 409 when the work package changed since `current` was read: read it again, once. */
  private async freshEditFormSchema(id: number | string, current: HalResource): Promise<HalResource> {
    try {
      return await this.editFormSchema(id, current);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      return this.editFormSchema(id, await this.http.get<HalResource>(`/work_packages/${id}`));
    }
  }

  /** A project's create form: validates a new work package body without saving it, and embeds allowed values. */
  private createForm(projectId: string | number, body: Record<string, unknown>): Promise<HalResource> {
    return this.http.post<HalResource>(
      `/projects/${encodeURIComponent(String(projectId))}/work_packages/form`,
      body,
      FORM_REQUEST,
    );
  }

  /** Translate edit params into a PATCH body plus the before/after of every touched field. */
  private async buildEdit(
    id: number | string,
    current: HalResource,
    params: UpdateWorkPackageParams,
  ): Promise<{ body: Record<string, unknown>; changes: WorkPackageChanges }> {
    const before = map.mapEditableFields(current);
    const body: Record<string, unknown> = {};
    const links: Record<string, { href: string | null } | Array<{ href: string }>> = {};
    const changes: WorkPackageChanges = {};
    const change = <K extends keyof EditableWorkPackageFields>(key: K, to: EditableWorkPackageFields[K]): void => {
      // TS cannot relate a write through a generic key of a mapped type; the cast is sound.
      changes[key] = { from: before[key], to } as WorkPackageChanges[K];
    };
    let resolveUser: ((value: string) => Promise<ResolvedUser>) | undefined;
    const user = async (value: string | null): Promise<ResolvedUser | null> => {
      if (value === null) return null;
      resolveUser ??= this.assigneeResolver(projectIdOf(id, current));
      return resolveUser(value);
    };
    const plan = async (kind: 'sprint' | 'version', value: string | null): Promise<void> => {
      const target = value === null ? null : await this.resolveSprintOrVersion(kind, value, projectIdOf(id, current));
      links[kind] = { href: target ? `/api/v3/${kind}s/${target.id}` : null };
      change(kind, target?.name ?? null);
    };

    if (params.subject !== undefined) {
      body['subject'] = params.subject;
      change('subject', params.subject);
    }
    if (params.description !== undefined) {
      const text =
        params.descriptionMode === 'append' && before.description.trim()
          ? `${before.description.trimEnd()}\n\n${params.description}`
          : params.description;
      body['description'] = { format: 'markdown', raw: text };
      change('description', text);
    }
    if (params.startDate !== undefined) {
      body['startDate'] = params.startDate;
      change('startDate', params.startDate);
    }
    if (params.dueDate !== undefined) {
      body['dueDate'] = params.dueDate;
      change('dueDate', params.dueDate);
    }
    if (params.estimatedHours !== undefined) {
      body['estimatedTime'] = params.estimatedHours === null ? null : hoursToIso8601(params.estimatedHours);
      change('estimatedHours', params.estimatedHours);
    }
    if (params.percentageDone !== undefined) {
      body['percentageDone'] = params.percentageDone;
      change('percentageDone', params.percentageDone);
    }
    if (params.priority !== undefined) {
      const priorities = await this.listPriorities();
      const priorityId = this.resolve(priorities, params.priority, 'priority');
      links['priority'] = { href: `/api/v3/priorities/${priorityId}` };
      change('priority', priorities.find((p) => p.id === priorityId)?.name ?? params.priority);
    }
    for (const key of ['assignee', 'responsible'] as const) {
      if (params[key] === undefined) continue;
      const person = await user(params[key]);
      links[key] = { href: person?.href ?? null };
      change(key, person?.name ?? null);
    }
    if (params.parentId !== undefined) {
      links['parent'] = { href: params.parentId === null ? null : `/api/v3/work_packages/${params.parentId}` };
      change('parentId', params.parentId);
    }
    if (params.sprint !== undefined) await plan('sprint', params.sprint);
    if (params.version !== undefined) await plan('version', params.version);
    if (params.customFields && Object.keys(params.customFields).length > 0) {
      const custom = await buildCustomFieldPatch(await this.editFormSchema(id, current), current, params.customFields, {
        resolveUserId: (value) => this.resolveAssigneeId(value),
      });
      Object.assign(body, custom.props);
      Object.assign(links, custom.links);
      changes.customFields = custom.changes;
    }
    if (Object.keys(links).length > 0) body['_links'] = links;
    return { body, changes };
  }

  /**
   * Edit work-package fields; omitted fields are left as-is. Status is not
   * editable here on purpose: updateStatus checks the allowed transitions.
   */
  async editWorkPackage(id: number | string, params: UpdateWorkPackageParams): Promise<WorkPackageEditResult> {
    let changes: WorkPackageChanges = {};
    const updated = await this.patchFromCurrent(
      id,
      async (current) => {
        const edit = await this.buildEdit(id, current, params);
        changes = edit.changes;
        return edit.body;
      },
      params.lockVersion,
    );
    return { workPackage: map.mapWorkPackageSummary(updated, this.baseUrl), changes, lockVersion: lockVersionOf(updated) };
  }

  /**
   * The before/after an edit would produce, plus what OpenProject would reject,
   * without writing: the form endpoint validates a body but does not save it.
   */
  async previewWorkPackageEdit(id: number | string, params: UpdateWorkPackageParams): Promise<WorkPackageEditPreview> {
    const current = await this.http.get<HalResource>(`/work_packages/${id}`);
    const lockVersion = lockVersionOf(current);
    if (params.lockVersion !== undefined) assertLockVersionFresh(id, params.lockVersion, lockVersion);
    const { body, changes } = await this.buildEdit(id, current, params);
    const form = await this.http.post<HalResource>(`/work_packages/${id}/form`, { lockVersion, ...body }, FORM_REQUEST);
    return { workPackageId: Number(id), lockVersion, changes, validationErrors: map.mapValidationErrors(form) };
  }

  /** Change status by name or id; verifies the transition is permitted first. */
  async updateStatus(id: number | string, statusNameOrId: string | number): Promise<WorkPackageSummaryDTO> {
    const statusId = await this.resolveStatusId(statusNameOrId);
    const allowed = await this.getAllowedStatusTransitions(id);
    if (allowed.length > 0 && !allowed.some((s) => s.id === statusId)) {
      throw new UnprocessableError(
        `Status transition to '${statusNameOrId}' (id ${statusId}) is not permitted for work package ${id}. ` +
          `Allowed: ${allowed.map((s) => s.name).join(', ') || '(none)'}`,
        422,
      );
    }
    return this.updateWorkPackage(id, { _links: { status: { href: `/api/v3/statuses/${statusId}` } } });
  }

  /** Assign by "me", user id, or exact name/login; a name is looked up in the work package's own project. */
  async assign(id: number | string, assignee: string): Promise<WorkPackageSummaryDTO> {
    const updated = await this.patchFromCurrent(id, async (current) => ({
      _links: { assignee: { href: (await this.resolveAssignee(assignee, projectIdOf(id, current))).href } },
    }));
    return map.mapWorkPackageSummary(updated, this.baseUrl);
  }

  /**
   * Translate create params into a POST body. Resolves type/priority/sprint/version names and "me"; custom fields
   * are resolved against the project's create form, which lists the allowed options.
   */
  private async buildCreate(
    projectId: string | number,
    params: CreateWorkPackageParams,
  ): Promise<{ body: Record<string, unknown>; customFields: WorkPackageCreatePreview['customFields'] }> {
    const typeId = (await this.resolveTypeIds([params.type]))[0];
    const links: Record<string, { href: string | null } | Array<{ href: string }>> = {
      type: { href: `/api/v3/types/${typeId}` },
    };
    if (params.assignee) {
      links['assignee'] = { href: (await this.resolveAssignee(params.assignee, projectId)).href };
    }
    if (params.priority) {
      links['priority'] = { href: `/api/v3/priorities/${(await this.resolvePriorityIds([params.priority]))[0]}` };
    }
    if (params.parentId != null) {
      links['parent'] = { href: `/api/v3/work_packages/${params.parentId}` };
    }
    for (const kind of ['sprint', 'version'] as const) {
      const value = params[kind];
      if (value) {
        links[kind] = { href: `/api/v3/${kind}s/${(await this.resolveSprintOrVersion(kind, value, projectId)).id}` };
      }
    }
    const body: Record<string, unknown> = { subject: params.subject };
    if (params.description) body['description'] = { format: 'markdown', raw: params.description };
    const customFields: WorkPackageCreatePreview['customFields'] = {};
    if (params.customFields && Object.keys(params.customFields).length > 0) {
      // The form only supplies the schema to resolve against: it gets the body without the custom fields.
      const form = await this.createForm(projectId, { ...body, _links: { ...links } });
      const custom = await buildCustomFieldPatch(formSchemaOf(form), {}, params.customFields, {
        resolveUserId: (value) => this.resolveAssigneeId(value),
      });
      Object.assign(body, custom.props);
      Object.assign(links, custom.links);
      for (const [key, change] of Object.entries(custom.changes)) customFields[key] = { name: change.name, value: change.to };
    }
    body['_links'] = links;
    return { body, customFields };
  }

  /** Create a work package in a project (see buildCreate for how params are resolved). */
  async createWorkPackage(
    projectId: string | number,
    params: CreateWorkPackageParams,
  ): Promise<WorkPackageSummaryDTO> {
    const { body } = await this.buildCreate(projectId, params);
    const created = await this.http.post<HalResource>(
      `/projects/${encodeURIComponent(String(projectId))}/work_packages`,
      body,
    );
    return map.mapWorkPackageSummary(created, this.baseUrl);
  }

  /**
   * The resolved custom fields plus what OpenProject would reject, without creating anything:
   * the create form validates a body but does not save it.
   */
  async previewWorkPackageCreate(
    projectId: string | number,
    params: CreateWorkPackageParams,
  ): Promise<WorkPackageCreatePreview> {
    const { body, customFields } = await this.buildCreate(projectId, params);
    const form = await this.createForm(projectId, body);
    return { customFields, validationErrors: map.mapValidationErrors(form) };
  }

  /** Relate a work package to another; the type reads from its side (`blocks`: id blocks targetId). */
  async createRelation(id: number, params: CreateRelationParams): Promise<RelationDTO> {
    assertRelationValid(id, params);
    const body: Record<string, unknown> = { type: params.type };
    if (params.description) body['description'] = params.description;
    if (params.lag !== undefined) body['lag'] = params.lag;
    body['_links'] = { to: { href: `/api/v3/work_packages/${params.targetId}` } };
    const created = await this.http.post<HalResource>(`/work_packages/${id}/relations`, body);
    return map.mapRelation(created, id);
  }

  /** Both work packages, whether this user may relate them, and the relations already between them. */
  async previewRelation(id: number, params: CreateRelationParams): Promise<RelationCreatePreview> {
    assertRelationValid(id, params);
    const [wp, target, relations] = await Promise.all([
      this.http.get<HalResource>(`/work_packages/${id}`),
      this.http.get<HalResource>(`/work_packages/${params.targetId}`),
      this.getRelations(id),
    ]);
    return {
      workPackage: map.mapWorkPackageSummary(wp, this.baseUrl),
      target: map.mapWorkPackageSummary(target, this.baseUrl),
      type: params.type,
      description: params.description ?? null,
      lag: params.lag ?? null,
      canAddRelation: map.linkHref(wp, 'addRelation') !== null,
      existing: relations.filter((r) => r.targetId === params.targetId),
    };
  }

  /** Time entries this user may see, newest first. */
  async listTimeEntries(params: ListTimeEntriesParams = {}): Promise<TimeEntryCollectionResult> {
    const query = {
      filters: serializeFilters(await this.buildTimeEntryFilters(params)),
      sortBy: serializeSortBy(TIME_ENTRY_SORT),
      pageSize: params.pageSize ?? 50,
      offset: params.offset ?? 1,
    };
    const col = await this.http.get<HalCollection>('/time_entries', { query });
    return {
      elements: (col._embedded?.elements ?? []).map(map.mapTimeEntry),
      total: col.total,
      count: col.count,
      pageSize: col.pageSize,
      offset: col.offset,
    };
  }

  private async buildTimeEntryFilters(params: ListTimeEntriesParams): Promise<Filter[]> {
    const filters: Filter[] = [];
    if (params.projectId !== undefined) {
      // The filter takes the numeric project id only: an identifier is a 400.
      const projectId = isNumericId(String(params.projectId))
        ? String(params.projectId)
        : String((await this.getProject(params.projectId)).id);
      filters.push({ project_id: { operator: '=', values: [projectId] } });
    }
    if (params.workPackageId !== undefined) {
      filters.push(...(await this.workPackageTimeEntryFilters(params.workPackageId)));
    }
    if (params.user) {
      filters.push({ user_id: { operator: '=', values: [await this.timeEntryUserId(params.user, params.projectId)] } });
    }
    if (params.spentAfter || params.spentBefore) {
      filters.push({ spent_on: { operator: '<>d', values: [params.spentAfter ?? '', params.spentBefore ?? ''] } });
    }
    return filters;
  }

  /**
   * The filter for one work package's time entries, taken from its own timeEntries link, because the
   * form depends on the OpenProject version: work_package_id up to 16.0, entity_type + entity_id later.
   */
  private async workPackageTimeEntryFilters(id: number): Promise<Filter[]> {
    const wp = await this.http.get<HalResource>(`/work_packages/${id}`);
    const href = map.linkHref(wp, 'timeEntries');
    if (!href) {
      throw new AuthError(
        `Work package ${id} shows this user no time entries: time tracking may be off in its project, ` +
          'or the user may not view time entries.',
        403,
      );
    }
    const unexpected = `Unexpected timeEntries link on work package ${id}: ${href}`;
    let filters: unknown;
    try {
      filters = JSON.parse(new URL(href, 'http://link.invalid').searchParams.get('filters') ?? 'null');
    } catch (err) {
      throw new Error(unexpected, { cause: err });
    }
    if (!Array.isArray(filters)) throw new Error(unexpected);
    return filters as Filter[];
  }

  /** "me" and ids go to the filter as they are; a name is looked up among the project's assignees. */
  private async timeEntryUserId(user: string, projectId: string | number | undefined): Promise<string> {
    if (isWord(user, 'me')) return 'me';
    if (isNumericId(user)) return user;
    if (projectId === undefined) {
      throw new UnprocessableError(
        `Pass projectId to look up user '${user}' by name, or pass "me" or a numeric user id.`,
        422,
      );
    }
    const person = await this.resolveAssignee(user, projectId);
    // Groups and placeholder users can be assignees, but only users log time.
    if (!/\/users\/\d+$/.test(person.href)) {
      throw new UnprocessableError(
        `'${user}' matches ${person.name}, which is a group or placeholder, not a user; time is logged by users. ` +
          'Pass a user\'s name or id, or "me".',
        422,
      );
    }
    return String(person.id);
  }

  /** Log time against a work package (optional feature; /time_entries). */
  async logTime(id: number | string, hours: number, comment?: string): Promise<void> {
    const body: Record<string, unknown> = {
      hours: hoursToIso8601(hours),
      spentOn: new Date().toISOString().slice(0, 10),
      _links: { workPackage: { href: `/api/v3/work_packages/${id}` } },
    };
    if (comment) body['comment'] = { raw: comment };
    await this.http.post('/time_entries', body);
  }
}
