import { createDataIssueBodySchema, myDataIssueItemSchema, PROBLEM_CODES } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { ProblemJsonFilter } from '../src/common/http/problem-json.filter.js';
import { TooManyRequestsException } from '../src/common/rate-limit/rate-limit.js';
import {
  PARAMETER_NOT_AVAILABLE,
  RATE_LIMITED_MESSAGE,
  toMyItem,
} from '../src/modules/data-issues/data-issues.service.js';

/** DI-03 pieces that need no database: the coded 429, the "mine" item mapping, the strict body. */

function capture() {
  const sent: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  const reply = {
    status: () => reply,
    header: (name: string, value: string) => {
      (headers[sent.length] ??= {})[name] = value;
      return reply;
    },
    hasHeader: (name: string) => headers[sent.length]?.[name] !== undefined,
    send: (b: Record<string, unknown>) => (sent.push(b), reply),
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => reply, getRequest: () => ({ headers: {} }) }),
  };
  return { sent, headers, host };
}

describe('the per-user report limit answer (429)', () => {
  it('carries code data_issue_rate_limited, its own message and Retry-After', () => {
    expect(PROBLEM_CODES).toContain('data_issue_rate_limited');
    const { sent, headers, host } = capture();
    new ProblemJsonFilter().catch(
      new TooManyRequestsException(1234, {
        code: 'data_issue_rate_limited',
        message: RATE_LIMITED_MESSAGE,
      }),
      host as never,
    );
    expect(sent[0]).toMatchObject({
      status: 429,
      title: 'Too Many Requests',
      detail: RATE_LIMITED_MESSAGE,
      code: 'data_issue_rate_limited',
    });
    expect(headers[0]?.['retry-after']).toBe('1234');
  });

  it('the flood guards keep their answer without a code', () => {
    const { sent, headers, host } = capture();
    new ProblemJsonFilter().catch(new TooManyRequestsException(5), host as never);
    expect(sent[0]).toMatchObject({ status: 429, detail: 'Too many requests. Retry later.' });
    expect(sent[0]).not.toHaveProperty('code');
    expect(headers[0]?.['retry-after']).toBe('5');
  });
});

describe('toMyItem', () => {
  const row = {
    id: '11111111-0000-4000-8000-000000000001',
    reported_at: '2026-12-14T08:01:00.123456Z',
    project_id: '00000000-0000-4000-8000-00000000e001',
    project_name: 'P'.repeat(600),
    asset_id: '22222222-0000-4000-8000-000000000002',
    asset_name: 'DG 1',
    parameter_key: 'hz',
    parameter_display_name: null,
    data_from: new Date('2026-12-14T07:00:00Z'),
    data_to: null,
    context: 'device_card',
    description: 'Line one\nline two',
    status: 'resolved',
    resolved_at: new Date('2026-12-14T09:00:00Z'),
    resolution_note: 'Checked on site',
  };

  it('returns the row as stored, the key raw when the dictionary has no name, and no resolver', () => {
    const item = toMyItem(row);
    expect(myDataIssueItemSchema.parse(item)).toEqual(item);
    expect(item).toEqual({
      id: row.id,
      reportedAt: row.reported_at,
      project: { id: row.project_id, name: 'P'.repeat(500) },
      asset: { id: row.asset_id, name: 'DG 1' },
      parameter: { key: 'hz', displayName: null },
      dataFrom: '2026-12-14T07:00:00.000Z',
      dataTo: null,
      context: 'device_card',
      description: 'Line one\nline two',
      status: 'resolved',
      resolvedAt: '2026-12-14T09:00:00.000Z',
      resolutionNote: 'Checked on site',
    });
  });

  it('a project-only report has no asset and no parameter', () => {
    const item = toMyItem({
      ...row,
      asset_id: null,
      asset_name: null,
      parameter_key: null,
      status: 'open',
      resolved_at: null,
      resolution_note: null,
    });
    expect(item.asset).toBeNull();
    expect(item.parameter).toBeNull();
  });
});

describe('the create body is strict: server-set fields are refused', () => {
  const base = {
    projectId: '00000000-0000-4000-8000-00000000e001',
    context: 'project',
    description: 'Looks wrong',
  };
  it.each(['reportedBy', 'reported_by', 'resolvedBy', 'resolved_by', 'status', 'id', 'reportedAt'])(
    '%s',
    (key) => {
      expect(createDataIssueBodySchema.safeParse({ ...base, [key]: 'x' }).success).toBe(false);
    },
  );
  it('accepts the plain body and returns the cleaned text', () => {
    const parsed = createDataIssueBodySchema.parse({
      ...base,
      description: ' \u200BLooks\u202E wrong ',
    });
    expect(parsed.description).toBe('Looks wrong');
  });
  it('names the parameter refusal text once', () => {
    expect(PARAMETER_NOT_AVAILABLE).toBe('Parameter not available for this asset.');
  });
});
