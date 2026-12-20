/** Read-only MCP tools. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ListWorkPackagesParams, SortBy } from '@openproject-agent/core';
import { z } from 'zod';
import { errorResult, imageResult, jsonResult, textResult, type ToolContext } from './context.js';

/** Heuristic: treat content with no NUL byte in its first 512 bytes as text. */
function isProbablyText(data: Buffer): boolean {
  const n = Math.min(data.length, 512);
  for (let i = 0; i < n; i++) if (data[i] === 0) return false;
  return true;
}

const sortItem = z.object({
  field: z.string().describe('Field to sort by, e.g. "priority", "id", "updatedAt".'),
  direction: z.enum(['asc', 'desc']),
});

/** Shared filter args reused by list_work_packages and get_next_work_package. */
const filterShape = {
  types: z.array(z.string()).optional().describe('Type names or ids, e.g. ["Bug","Feature"].'),
  statuses: z
    .array(z.string())
    .optional()
    .describe('Status names or ids. Special values "open"/"closed" supported. Default: open.'),
  assignee: z
    .string()
    .optional()
    .describe('"me", "none" (unassigned), a numeric user id, or an exact name or login (see list_assignees).'),
  priority: z.array(z.string()).optional().describe('Priority names or ids.'),
  sprint: z
    .string()
    .optional()
    .describe('"none" (in no sprint), or a sprint name or id (see list_sprints). Needs OpenProject 18 or later.'),
  version: z.string().optional().describe('"none" (no version), or a version name or id (see list_versions).'),
  updatedAfter: z.string().optional().describe('ISO timestamp; only WPs updated on/after it.'),
  dueAfter: z.iso
    .date()
    .optional()
    .describe('YYYY-MM-DD; only work packages due on or after it (inclusive). Work packages without a due date are left out.'),
  dueBefore: z.iso
    .date()
    .optional()
    .describe(
      'YYYY-MM-DD; only work packages due on or before it (inclusive). Work packages without a due date are ' +
        'left out. Overdue: yesterday\'s date (with the default open statuses).',
    ),
  search: z.string().optional().describe('Full-text search over subject/description.'),
};

function toParams(args: {
  types?: string[];
  statuses?: string[];
  assignee?: string;
  priority?: string[];
  sprint?: string;
  version?: string;
  updatedAfter?: string;
  dueAfter?: string;
  dueBefore?: string;
  search?: string;
  sortBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
}): ListWorkPackagesParams {
  const params: ListWorkPackagesParams = {};
  if (args.types) params.types = args.types;
  if (args.statuses) params.statuses = args.statuses;
  if (args.assignee) params.assignee = args.assignee;
  if (args.priority) params.priority = args.priority;
  if (args.sprint) params.sprint = args.sprint;
  if (args.version) params.version = args.version;
  if (args.updatedAfter) params.updatedAfter = args.updatedAfter;
  if (args.dueAfter) params.dueAfter = args.dueAfter;
  if (args.dueBefore) params.dueBefore = args.dueBefore;
  if (args.search) params.search = args.search;
  if (args.sortBy?.length) params.sortBy = args.sortBy.map((s) => [s.field, s.direction]) as SortBy;
  return params;
}

/** A range that ends before it starts matches nothing: say so instead of listing nothing. */
function rangeError(
  after: string | undefined,
  before: string | undefined,
  [afterName, beforeName]: [string, string],
): string | null {
  return after && before && after > before ? `${afterName} (${after}) is later than ${beforeName} (${before}).` : null;
}

function dueRangeError(args: { dueAfter?: string; dueBefore?: string }): string | null {
  return rangeError(args.dueAfter, args.dueBefore, ['dueAfter', 'dueBefore']);
}

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'List all OpenProject projects visible to the API user.' },
    async () => jsonResult(await ctx.client.listProjects()),
  );

  server.registerTool(
    'list_work_packages',
    {
      title: 'List work packages',
      description:
        'List work packages in a project with filtering and sorting. Returns compact summaries. ' +
        'Default sort: priority desc, then id asc. Default status filter: open. Sort by dueDate for deadlines.',
      inputSchema: {
        projectId: z.string().describe('Project id or identifier.'),
        ...filterShape,
        sortBy: z.array(sortItem).optional().describe('Sort order. Default: priority desc, id asc.'),
        limit: z.number().int().positive().max(200).optional().describe('Page size (default 50).'),
        offset: z.number().int().positive().optional().describe('1-based page offset (default 1).'),
      },
    },
    async (args) => {
      const rangeError = dueRangeError(args);
      if (rangeError) return errorResult(rangeError);
      const params = toParams(args);
      if (args.limit) params.pageSize = args.limit;
      if (args.offset) params.offset = args.offset;
      const page = await ctx.client.listWorkPackages(args.projectId, params);
      return jsonResult({
        total: page.total,
        count: page.count,
        offset: page.offset,
        pageSize: page.pageSize,
        workPackages: page.elements,
      });
    },
  );

  server.registerTool(
    'get_work_package',
    {
      title: 'Get work package',
      description:
        'Full detail for one work package: raw description, type/status/priority/assignee, custom fields, ' +
        'comments (activities), relations (parent/child/blocks/relates), and attachment list.',
      inputSchema: { id: z.number().int().positive().describe('Work package id.') },
    },
    async ({ id }) => jsonResult(await ctx.client.getWorkPackage(id)),
  );

  server.registerTool(
    'get_next_work_package',
    {
      title: 'Get next work package',
      description:
        'Return the next work package to work on (same filter + default ordering as list_work_packages), ' +
        'skipping any ids passed in excludeIds. Returns { next: null } when nothing remains.',
      inputSchema: {
        projectId: z.string().describe('Project id or identifier.'),
        ...filterShape,
        excludeIds: z.array(z.number().int()).optional().describe('Work package ids to skip (already processed).'),
      },
    },
    async (args) => {
      const rangeError = dueRangeError(args);
      if (rangeError) return errorResult(rangeError);
      const params = toParams(args);
      params.pageSize = 100;
      const page = await ctx.client.listWorkPackages(args.projectId, params);
      const exclude = new Set(args.excludeIds ?? []);
      const next = page.elements.find((wp) => !exclude.has(wp.id)) ?? null;
      return jsonResult({ next });
    },
  );

  server.registerTool(
    'list_time_entries',
    {
      title: 'List time entries',
      description:
        'Time logged, newest first: date, decimal hours, comment, user, work package, project, activity. ' +
        'Filter by project, work package, user and date range. hoursOnPage sums the hours of the returned page ' +
        'only (page through for a full total). Lists only the entries the API user may see.',
      inputSchema: {
        projectId: z.string().min(1).optional().describe('Project id or identifier.'),
        workPackageId: z.number().int().positive().optional().describe('Work package id.'),
        user: z
          .string()
          .min(1)
          .optional()
          .describe('"me", a numeric user id, or (with projectId) an exact name or login (see list_assignees).'),
        spentAfter: z.iso.date().optional().describe('YYYY-MM-DD; entries spent on or after it (inclusive).'),
        spentBefore: z.iso.date().optional().describe('YYYY-MM-DD; entries spent on or before it (inclusive).'),
        limit: z.number().int().positive().max(200).optional().describe('Page size (default 50).'),
        offset: z.number().int().positive().optional().describe('1-based page offset (default 1).'),
      },
    },
    async ({ limit, ...args }) => {
      const spentError = rangeError(args.spentAfter, args.spentBefore, ['spentAfter', 'spentBefore']);
      if (spentError) return errorResult(spentError);
      const page = await ctx.client.listTimeEntries({ ...args, ...(limit ? { pageSize: limit } : {}) });
      const hoursOnPage = page.elements.reduce((sum, entry) => sum + (entry.hours ?? 0), 0);
      return jsonResult({
        total: page.total,
        count: page.count,
        offset: page.offset,
        pageSize: page.pageSize,
        hoursOnPage: Math.round(hoursOnPage * 100) / 100,
        timeEntries: page.elements,
      });
    },
  );

  server.registerTool(
    'list_statuses',
    { title: 'List statuses', description: 'List all statuses defined in the instance.' },
    async () => jsonResult(await ctx.client.listStatuses()),
  );

  server.registerTool(
    'list_types',
    { title: 'List types', description: 'List all work package types (Bug, Feature, Task, ...).' },
    async () => jsonResult(await ctx.client.listTypes()),
  );

  server.registerTool(
    'list_assignees',
    {
      title: 'List assignees',
      description:
        'Users (and groups, where the instance allows them) that can be assigned work packages in a project: ' +
        'id, name, type. Pass an id or an exact name (a login works too) as assignee or accountable.',
      inputSchema: { projectId: z.string().min(1).describe('Project id or identifier.') },
    },
    async ({ projectId }) => jsonResult(await ctx.client.listAssignees(projectId)),
  );

  server.registerTool(
    'list_sprints',
    {
      title: 'List sprints',
      description:
        'Sprints of a project (OpenProject 18 or later): id, name, status (in_planning, active, completed), ' +
        'start and finish dates. Pass a name or id as sprint to filter, create or update work packages.',
      inputSchema: { projectId: z.string().min(1).describe('Project id or identifier.') },
    },
    async ({ projectId }) => jsonResult(await ctx.client.listSprints(projectId)),
  );

  server.registerTool(
    'list_versions',
    {
      title: 'List versions',
      description:
        "Versions (releases) available to a project, its own and those shared with it: id, name, status (open, " +
        'locked, closed), start and end dates. Pass a name or id as version to filter, create or update work packages.',
      inputSchema: { projectId: z.string().min(1).describe('Project id or identifier.') },
    },
    async ({ projectId }) => jsonResult(await ctx.client.listVersions(projectId)),
  );

  server.registerTool(
    'list_priorities',
    { title: 'List priorities', description: 'List all priorities.' },
    async () => jsonResult(await ctx.client.listPriorities()),
  );

  server.registerTool(
    'get_allowed_status_transitions',
    {
      title: 'Get allowed status transitions',
      description:
        'The status transitions OpenProject currently permits for a work package (discovered from its form). ' +
        'Use this instead of hard-coding status ids.',
      inputSchema: { workPackageId: z.number().int().positive().describe('Work package id.') },
    },
    async ({ workPackageId }) => jsonResult(await ctx.client.getAllowedStatusTransitions(workPackageId)),
  );

  server.registerTool(
    'get_journal',
    {
      title: 'Get work package journal',
      description:
        'Full change history (journal) of a work package: comments AND change entries with human-readable ' +
        'detail lines like "Status changed from New to In progress". Use get_work_package for current state.',
      inputSchema: { workPackageId: z.number().int().positive().describe('Work package id.') },
    },
    async ({ workPackageId }) => jsonResult(await ctx.client.getJournal(workPackageId)),
  );

  server.registerTool(
    'get_work_package_schema',
    {
      title: 'Get work package schema',
      description:
        'Field schema for a work package: standard fields in fields and custom fields (customField<N> keys with ' +
        'display names) in customFields, each with type, required/writable flags and, for list fields (custom ' +
        'options, type, status, priority), the allowedValues they accept. Pass workPackageId for an existing work package, or projectId ' +
        'and type before create_work_package: then validationErrors lists what an empty work package of that ' +
        'type lacks (required fields without a default, e.g. a required custom field) or a type the project ' +
        'rejects. Use before setting unusual fields.',
      inputSchema: {
        workPackageId: z.number().int().positive().optional().describe('Work package id.'),
        projectId: z.string().min(1).optional().describe('Project id or identifier (with type, for a new work package).'),
        type: z.string().optional().describe('Type name or id (with projectId, for a new work package).'),
      },
    },
    async ({ workPackageId, projectId, type }) => {
      if (workPackageId !== undefined && projectId === undefined && type === undefined) {
        return jsonResult(await ctx.client.getWorkPackageSchema(workPackageId));
      }
      if (workPackageId === undefined && projectId !== undefined && type !== undefined) {
        return jsonResult(await ctx.client.getNewWorkPackageSchema(projectId, type));
      }
      return errorResult('Pass either workPackageId, or projectId and type (for a work package that does not exist yet).');
    },
  );

  server.registerTool(
    'get_attachment',
    {
      title: 'Get attachment content',
      description:
        'Download a work-package attachment by id and return its content. Images are returned as viewable ' +
        'image content; text files (logs, .txt, .json, ...) are inlined; other binaries return a metadata note. ' +
        'Attachment ids come from get_work_package (attachments[].id).',
      inputSchema: {
        attachmentId: z.number().int().positive().describe('Attachment id.'),
        maxBytes: z
          .number()
          .int()
          .positive()
          .max(20_000_000)
          .optional()
          .describe('Max bytes to inline (default 5,000,000).'),
      },
    },
    async ({ attachmentId, maxBytes }) => {
      const att = await ctx.client.downloadAttachment(attachmentId);
      const limit = maxBytes ?? 5_000_000;
      if (att.data.length > limit) {
        return textResult(`Attachment "${att.fileName}" is ${att.data.length} bytes (> maxBytes ${limit}); not inlined.`);
      }
      const ct = att.contentType ?? '';
      if (ct.startsWith('image/')) {
        return imageResult(att.data.toString('base64'), ct, `Attachment "${att.fileName}" (${ct}, ${att.data.length} bytes):`);
      }
      if (/^text\/|^application\/(json|xml|.*\+xml|.*yaml|x-yaml|javascript|x-sh|csv)/.test(ct) || isProbablyText(att.data)) {
        return textResult(`Attachment "${att.fileName}" (${ct || 'text'}):\n\n${att.data.toString('utf8')}`);
      }
      return textResult(`Attachment "${att.fileName}" is ${ct || 'binary'} (${att.data.length} bytes) and cannot be inlined.`);
    },
  );
}
