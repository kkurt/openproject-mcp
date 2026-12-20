import { describe, expect, it } from 'vitest';
import {
  idFromHref,
  iso8601ToHours,
  mapAttachment,
  mapComment,
  mapRelation,
  mapTimeEntry,
  mapWorkPackageDetail,
  mapWorkPackageSummary,
} from '@openproject-agent/core';
import { activityHal, workPackageHal } from './fixtures.js';

const BASE = 'https://op.test';

describe('idFromHref', () => {
  it('extracts trailing numeric ids', () => {
    expect(idFromHref('/api/v3/statuses/7')).toBe(7);
    expect(idFromHref('/api/v3/work_packages/42')).toBe(42);
    expect(idFromHref('/api/v3/attachments/5/content')).toBe(5);
    expect(idFromHref(null)).toBeNull();
    expect(idFromHref('/api/v3/statuses/none')).toBeNull();
  });
});

describe('iso8601ToHours', () => {
  it('converts ISO-8601 durations to decimal hours', () => {
    expect(iso8601ToHours('PT8H')).toBe(8);
    expect(iso8601ToHours('PT1H30M')).toBe(1.5);
    expect(iso8601ToHours('PT45M')).toBe(0.75);
    expect(iso8601ToHours('P1DT2H')).toBe(26);
    expect(iso8601ToHours('PT0.5H')).toBe(0.5);
  });

  it('returns null for missing or unparseable values', () => {
    expect(iso8601ToHours(null)).toBeNull();
    expect(iso8601ToHours(undefined)).toBeNull();
    expect(iso8601ToHours('')).toBeNull();
    expect(iso8601ToHours('P')).toBeNull();
    expect(iso8601ToHours('8 hours')).toBeNull();
    expect(iso8601ToHours(8)).toBeNull();
  });
});

describe('mapWorkPackageSummary dueDate', () => {
  it('mapWorkPackageSummary carries dueDate', () => {
    expect(mapWorkPackageSummary(workPackageHal({ dueDate: '2026-12-31' }), BASE).dueDate).toBe('2026-12-31');
    expect(mapWorkPackageSummary(workPackageHal(), BASE).dueDate).toBeNull();
  });

  it("a milestone's date is its dueDate in summaries and detail", () => {
    // Milestones have no startDate/dueDate in the API, only `date`.
    const milestone = workPackageHal({ startDate: undefined, dueDate: undefined, date: '2026-12-31' });
    expect(mapWorkPackageSummary(milestone, BASE).dueDate).toBe('2026-12-31');
    const detail = mapWorkPackageDetail(milestone, { comments: [], relations: [], attachments: [] }, BASE);
    expect(detail.dueDate).toBe('2026-12-31');
  });
});

describe('mapWorkPackageSummary', () => {
  it('flattens link titles and builds the web url', () => {
    const dto = mapWorkPackageSummary(workPackageHal(), BASE);
    expect(dto).toMatchObject({
      id: 42,
      type: 'Bug',
      subject: 'Fix the login crash',
      status: 'New',
      priority: 'High',
      assignee: 'Alice',
      updatedAt: '2024-01-02T00:00:00Z',
      url: 'https://op.test/work_packages/42',
    });
  });

  it('handles a missing assignee', () => {
    const hal = workPackageHal({ _links: { assignee: { href: null } } });
    expect(mapWorkPackageSummary(hal, BASE).assignee).toBeNull();
  });
});

describe('mapWorkPackageDetail', () => {
  it('extracts raw description, lockVersion, custom fields, and parent relation', () => {
    const hal = workPackageHal({ customField1: { format: 'plain', raw: 'CF value' } });
    const detail = mapWorkPackageDetail(
      hal,
      { comments: [mapComment(activityHal(10, 'a note'))], relations: [], attachments: [] },
      BASE,
    );
    expect(detail.description).toBe('Steps to reproduce...');
    expect(detail.lockVersion).toBe(3);
    expect(detail.project).toEqual({ id: 3, name: 'Demo Project' });
    expect(detail.customFields).toEqual({ customField1: 'CF value' });
    expect(detail.estimatedHours).toBeNull();
    expect(detail.percentageDone).toBeNull();
    expect(detail.comments).toHaveLength(1);
    // Parent from _links.parent becomes a synthetic relation.
    expect(detail.relations).toContainEqual({
      id: 0,
      type: 'parent',
      targetId: 40,
      targetSubject: 'Epic: Auth',
      description: null,
    });
  });

  it('maps multi-select custom field links to their titles', () => {
    const hal = workPackageHal({
      _links: {
        customField1: [
          { href: '/api/v3/custom_options/1', title: 'MetaAdmin' },
          { href: '/api/v3/custom_options/3', title: 'MetaSync' },
        ],
        customField2: [],
      },
    });
    const detail = mapWorkPackageDetail(hal, { comments: [], relations: [], attachments: [] }, BASE);
    expect(detail.customFields).toEqual({ customField1: ['MetaAdmin', 'MetaSync'], customField2: [] });
  });

  it('reads the estimate from estimatedTime (ISO-8601) and percentageDone', () => {
    const hal = workPackageHal({ estimatedTime: 'PT2H30M', percentageDone: 60 });
    const detail = mapWorkPackageDetail(hal, { comments: [], relations: [], attachments: [] }, BASE);
    expect(detail.estimatedHours).toBe(2.5);
    expect(detail.percentageDone).toBe(60);
  });
});

describe('mapRelation', () => {
  it('picks the far side of the relation relative to the current work package', () => {
    const relationHal = {
      _type: 'Relation',
      id: 99,
      type: 'blocks',
      description: 'blocks deploy',
      _links: {
        from: { href: '/api/v3/work_packages/42', title: 'This one' },
        to: { href: '/api/v3/work_packages/50', title: 'Other one' },
      },
    };
    expect(mapRelation(relationHal, 42)).toEqual({
      id: 99,
      type: 'blocks',
      targetId: 50,
      targetSubject: 'Other one',
      description: 'blocks deploy',
    });
  });
});

describe('mapAttachment', () => {
  it('absolutizes the download url', () => {
    const attHal = {
      _type: 'Attachment',
      id: 5,
      fileName: 'log.txt',
      fileSize: 128,
      contentType: 'text/plain',
      _links: { downloadLocation: { href: '/api/v3/attachments/5/content' } },
    };
    expect(mapAttachment(attHal, BASE)).toEqual({
      id: 5,
      fileName: 'log.txt',
      fileSize: 128,
      contentType: 'text/plain',
      downloadUrl: 'https://op.test/api/v3/attachments/5/content',
    });
  });

  it('does not repeat the sub-path of an OpenProject served under one', () => {
    // OpenProject puts its sub-path in every href.
    const attHal = { id: 5, _links: { downloadLocation: { href: '/openproject/api/v3/attachments/5/content' } } };
    expect(mapAttachment(attHal, 'https://op.test/openproject').downloadUrl).toBe(
      'https://op.test/openproject/api/v3/attachments/5/content',
    );
  });
});

describe('mapWorkPackageDetail sprint and version', () => {
  it('names the sprint and version, null when there is none', () => {
    const parts = { comments: [], relations: [], attachments: [] };
    const planned = workPackageHal({
      _links: { sprint: { href: '/api/v3/sprints/3', title: 'Sprint 11' }, version: { href: '/api/v3/versions/7', title: 'v1.0' } },
    });
    expect(mapWorkPackageDetail(planned, parts, BASE)).toMatchObject({ sprint: 'Sprint 11', version: 'v1.0' });
    expect(mapWorkPackageDetail(workPackageHal(), parts, BASE)).toMatchObject({ sprint: null, version: null });
  });
});

describe('mapRelation direction', () => {
  it('reads the type from the current work package: the to side gets reverseType', () => {
    const relationHal = {
      _type: 'Relation',
      id: 99,
      type: 'blocks',
      reverseType: 'blocked',
      description: null,
      _links: {
        from: { href: '/api/v3/work_packages/42', title: 'This one' },
        to: { href: '/api/v3/work_packages/50', title: 'Other one' },
      },
    };
    expect(mapRelation(relationHal, 50)).toEqual({
      id: 99,
      type: 'blocked',
      targetId: 42,
      targetSubject: 'This one',
      description: null,
    });
    expect(mapRelation(relationHal, 42).type).toBe('blocks');
  });
});

describe('mapTimeEntry', () => {
  it('reads the work package from the older workPackage link, and an ongoing timer has no hours', () => {
    const hal = {
      _type: 'TimeEntry',
      id: 4,
      comment: { format: 'plain', raw: '' },
      spentOn: '2026-12-19',
      hours: null,
      ongoing: true,
      _links: {
        workPackage: { href: '/api/v3/work_packages/77', title: 'Old style' },
        user: { href: '/api/v3/users/5', title: 'Alice' },
      },
    };
    expect(mapTimeEntry(hal)).toEqual({
      id: 4,
      spentOn: '2026-12-19',
      hours: null,
      comment: null,
      user: 'Alice',
      userId: 5,
      workPackageId: 77,
      workPackageSubject: 'Old style',
      project: null,
      activity: null,
    });
  });
});
