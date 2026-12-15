import { z } from 'zod';
import { DATA_ISSUE_SETTING_RANGES } from '../settings.js';
import { historyTimeSchema } from './history.js';

// ---- Data issue reports (ADR 0016; Q64, Q95; plan docs/sprints/Q64-data-issue.md; migration 0021) ----
// A report is a note written by a signed-in user about data they saw. It is NOT a DATOMS event: it lives in
// events.data_issue, never in events.event, is never counted by GET /v1/events/unread-count, and changes no data.
// The description and the resolution note are user free text: cleaned here (dataIssueTextSchema), rendered as text
// only, and never logged, audited or put in a URL.
//
// A property that can be null is written as a union with a bounded type wherever it sits below the top level of a
// response, so it renders as `anyOf` in OpenAPI (apps/api common/http/dto.ts).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);

/** Longest description and resolution note, in characters (Unicode code points, like PostgreSQL char_length). */
export const DATA_ISSUE_TEXT_MAX_CHARS = 1_000;
/** Most lines in a description or note (newlines are kept). */
export const DATA_ISSUE_TEXT_MAX_LINES = 20;
/**
 * Raw text longer than this many UTF-16 code units per allowed character is refused before cleaning, so cleaning never
 * works on a huge body (1,000 characters: 4,000 code units).
 */
export const DATA_ISSUE_TEXT_RAW_FACTOR = 4;
/** Longest parameter key (the bulk key rule of docs/07 section 4 item 14; CHECK in migration 0021). */
export const DATA_ISSUE_PARAMETER_KEY_MAX_CHARS = 128;
/** `dataFrom` and `dataTo` of a report are at most this far apart. */
export const DATA_ISSUE_DATA_RANGE_MAX_DAYS = 400;
/** A report's `dataFrom` / `dataTo` may be at most this far in the future (clock skew). */
export const DATA_ISSUE_FUTURE_SLACK_MS = 10 * 60 * 1000;
/** Window of the list queries (`from` / `to` on `reportedAt`). */
export const DATA_ISSUE_MAX_RANGE_DAYS = 400;
export const DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS = 90;
export const DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS = 30;
/** Page size of both lists: default 50, at most 100. */
export const DATA_ISSUE_DEFAULT_LIMIT = 50;
export const DATA_ISSUE_MAX_LIMIT = 100;
/** The unread count stops here (`capped: true`). */
export const DATA_ISSUE_UNREAD_COUNT_CAP = 100;
/** `POST /v1/data-issues/read` with `ids`: 1 to this many. */
export const DATA_ISSUE_MARK_READ_MAX_IDS = 200;
/** `POST /v1/data-issues/read` with `all: true` marks at most this many per call (`more` says if any are left). */
export const DATA_ISSUE_MARK_ALL_MAX = 1_000;

/**
 * Characters removed from user text: the docs/07 section 4 item 13 set (the same list as UNSAFE_CLASS in
 * packages/datoms-client/src/mapping.ts), EXCEPT the line feed U+000A, which a description keeps.
 * - C0 controls U+0000-U+0009 and U+000B-U+001F, DEL U+007F and the C1 controls U+0080-U+009F;
 * - U+00AD, U+034F, U+061C, U+115F, U+1160, U+17B4, U+17B5, U+180B-U+180F, U+200B-U+200F, U+2028, U+2029,
 *   U+202A-U+202E (bidi embeddings and overrides), U+2060-U+206F (incl. the bidi isolates), U+3164, U+FE00-U+FE0F,
 *   U+FEFF, U+FFA0, U+FFF0-U+FFFB;
 * - the plane-14 block U+E0000-U+E0FFF (tag characters, variation selectors), U+1D173-U+1D17A, U+1BCA0-U+1BCA3 and
 *   U+13430-U+1343F, as surrogate pairs.
 */
const USER_TEXT_UNSAFE_CLASS =
  '[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]|[\uDB40-\uDB43][\uDC00-\uDFFF]|\uD834[\uDD73-\uDD7A]|\uD82F[\uDCA0-\uDCA3]|\uD80D[\uDC30-\uDC3F]';
const LONE_SURROGATE = '[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]';
// The class lists combining marks (U+034F, the variation selectors) on purpose, one code unit at a time: they are what
// it removes, so the "misleading character class" warning does not apply.
// eslint-disable-next-line no-misleading-character-class
const USER_TEXT_UNSAFE_G = new RegExp(USER_TEXT_UNSAFE_CLASS, 'g');
const LONE_SURROGATE_G = new RegExp(LONE_SURROGATE, 'g');
// eslint-disable-next-line no-misleading-character-class
const KEY_UNSAFE = new RegExp(`${USER_TEXT_UNSAFE_CLASS}|${LONE_SURROGATE}|\n`);

/**
 * Cleans a description or resolution note (plan DI-02 "Shared" item 4):
 *   1. a lone UTF-16 surrogate becomes U+FFFD (first, so stripping can never join two halves into a new character);
 *   2. CR LF and a lone CR become LF; a tab becomes one space (so "12.5<TAB>13.0" does not read "12.513.0");
 *   3. the unsafe characters above are removed (line feeds are kept), then every other format character
 *      (Unicode category Cf, for example U+0600 Arabic number sign or U+110BD Kaithi number sign; DI-02 security
 *      review L3);
 *   4. a run of combining marks is cut to its first three ("Zalgo" text cannot pile marks over other lines; L3);
 *   5. NFC normalisation (after stripping, so a removed joiner cannot leave a decomposed pair behind);
 *   6. trimmed.
 * The result may be empty; the schema refuses that (422). The database CHECKs (migration 0021) refuse a subset of
 * what is removed here, so any cleaned text is accepted there.
 *
 * Rendering (DI-05, DI-06): show the description and the note as text inside `<bdi>` (or `dir="auto"` with
 * `unicode-bidi: isolate`), with `overflow-wrap: anywhere`, `white-space: pre-line` and the row clipped, so user text
 * can never reorder or overflow the text around it.
 */
export function cleanDataIssueText(raw: string): string {
  return (
    raw
      .replace(LONE_SURROGATE_G, '\uFFFD')
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      .replace(USER_TEXT_UNSAFE_G, '')
      .replace(/\p{Cf}/gu, '')
      // NFC first: composing can lengthen a mark run (U+0344 → U+0308 U+0301), so cap after it, then compose
      // again (that only shortens runs), so cleaning twice gives the same text.
      .normalize('NFC')
      .replace(/(\p{M}{3})\p{M}+/gu, '$1')
      .normalize('NFC')
      .trim()
  );
}

/** Length in Unicode code points: what PostgreSQL's char_length counts and what the dialog's live count shows. */
export function dataIssueTextLength(text: string): number {
  return Array.from(text).length;
}

/** Lines of a cleaned text (an empty text has one). */
export function dataIssueTextLines(text: string): number {
  return text.split('\n').length;
}

/**
 * A description or resolution note: cleaned (cleanDataIssueText), then 1 to `max` characters (code points) and at
 * most DATA_ISSUE_TEXT_MAX_LINES lines. Empty after cleaning, too long or too many lines → 422. The parsed value is the
 * cleaned text; store that, never the raw input.
 */
export const dataIssueTextSchema = (max: number = DATA_ISSUE_TEXT_MAX_CHARS) =>
  z
    .string()
    .refine((v) => v.length <= DATA_ISSUE_TEXT_RAW_FACTOR * max, {
      message: `Must be at most ${max} characters.`,
      abort: true,
    })
    .overwrite(cleanDataIssueText)
    .min(1, { message: 'Must not be empty.' })
    .refine((v) => dataIssueTextLength(v) <= max, { message: `Must be at most ${max} characters.` })
    .refine((v) => dataIssueTextLines(v) <= DATA_ISSUE_TEXT_MAX_LINES, {
      message: `Must be at most ${DATA_ISSUE_TEXT_MAX_LINES} lines.`,
    })
    .describe(
      `Plain text, 1 to ${max} characters and at most ${DATA_ISSUE_TEXT_MAX_LINES} lines after cleaning (control, ` +
        'bidi, invisible and tag characters are removed; line breaks are kept). Do not include personal information.',
    );

/**
 * Where a report was sent from. UI vocabulary, not DATOMS data (hard rule 3 does not apply). The database only checks
 * the shape (^[a-z_]{1,32}$), so a new place is a change here, not a migration. The headers of Box 2 and Box 3 send
 * `equipment_box` and `energy_box` since Q152; older reports from them carry `project`.
 */
export const DATA_ISSUE_CONTEXTS = [
  'device_card',
  'asset_panel',
  'equipment',
  'energy',
  'project',
  'explorer',
  'equipment_box',
  'energy_box',
] as const;
export const dataIssueContextSchema = z.enum(DATA_ISSUE_CONTEXTS);
export type DataIssueContext = z.infer<typeof dataIssueContextSchema>;

export const DATA_ISSUE_STATUSES = ['open', 'resolved'] as const;
export const dataIssueStatusSchema = z.enum(DATA_ISSUE_STATUSES);
export type DataIssueStatus = z.infer<typeof dataIssueStatusSchema>;

/**
 * A parameter key exactly as the source names it (not trimmed: matched as stored): 1 to 128 characters with no
 * control, bidi, invisible or tag character and no lone surrogate (docs/07 section 4 item 14).
 */
export const dataIssueParameterKeySchema = z
  .string()
  .min(1)
  .max(DATA_ISSUE_PARAMETER_KEY_MAX_CHARS)
  .refine((v) => !KEY_UNSAFE.test(v), {
    message: 'Must not contain control or invisible characters.',
  });

const DAY_MS = 24 * 60 * 60 * 1000;

/** A reading time or chart bound of a report: 2000-01-01 to now + 10 minutes. */
const dataIssueTimeSchema = historyTimeSchema.refine(
  (v) => Date.parse(v) <= Date.now() + DATA_ISSUE_FUTURE_SLACK_MS,
  { message: 'Must not be in the future.' },
);

// ---- DI-03: POST /v1/data-issues ----

/**
 * Body of POST /v1/data-issues (`data_issue.report`). `reportedBy` is never in the body: it comes from the token.
 * `parameterKey` needs `assetId`; `dataTo` needs `dataFrom`, is later than it, and at most 400 days after it.
 */
export const createDataIssueBodySchema = z
  .strictObject({
    projectId: z.uuid(),
    assetId: z.uuid().optional(),
    parameterKey: dataIssueParameterKeySchema.optional(),
    dataFrom: dataIssueTimeSchema
      .optional()
      .describe('The reading time, or the start of the chart range the reporter looked at.'),
    dataTo: dataIssueTimeSchema.optional().describe('The end of the chart range.'),
    context: dataIssueContextSchema,
    description: dataIssueTextSchema(),
  })
  .refine((v) => v.parameterKey === undefined || v.assetId !== undefined, {
    message: '`parameterKey` needs `assetId`.',
    path: ['parameterKey'],
  })
  .refine((v) => v.dataTo === undefined || v.dataFrom !== undefined, {
    message: '`dataTo` needs `dataFrom`.',
    path: ['dataTo'],
  })
  .refine(
    (v) =>
      v.dataTo === undefined ||
      v.dataFrom === undefined ||
      (Date.parse(v.dataTo) > Date.parse(v.dataFrom) &&
        Date.parse(v.dataTo) - Date.parse(v.dataFrom) <= DATA_ISSUE_DATA_RANGE_MAX_DAYS * DAY_MS),
    {
      message: `\`dataTo\` must be after \`dataFrom\` and at most ${DATA_ISSUE_DATA_RANGE_MAX_DAYS} days after it.`,
      path: ['dataTo'],
    },
  );
export type CreateDataIssueBody = z.infer<typeof createDataIssueBodySchema>;

/** 201 (stored) or 200 (the same report sent again within 60 s: the existing one). */
export const createDataIssueResponseSchema = z.object({
  id: z.uuid(),
  reportedAt: z.iso.datetime(),
  status: dataIssueStatusSchema,
});
export type CreateDataIssueResponse = z.infer<typeof createDataIssueResponseSchema>;

// ---- DI-03: GET /v1/data-issues/mine ----

const cursorSchema = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe(
    'Opaque; copy `nextCursor` from the last page. It only marks a position, it is not a security boundary: the ' +
      "caller's scope (and, for `mine`, the reporter) is checked again on every request. A cursor made for other filters or " +
      'another window is 422.',
  );

const limitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(DATA_ISSUE_MAX_LIMIT)
  .default(DATA_ISSUE_DEFAULT_LIMIT);

/**
 * Query of GET /v1/data-issues/mine: the caller's own reports, newest first. Strict: an unknown key is 422 (DI-04
 * security review I1, like the recipients' list).
 */
export const myDataIssuesQuerySchema = z.strictObject({
  from: historyTimeSchema
    .optional()
    .describe(
      `Start of the window on \`reportedAt\` (inclusive). Default: ${DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS} days before \`to\`; at most ${DATA_ISSUE_MAX_RANGE_DAYS} days.`,
    ),
  to: historyTimeSchema.optional().describe('End of the window (exclusive). Default: now.'),
  limit: limitSchema,
  cursor: cursorSchema,
});
export type MyDataIssuesQuery = z.infer<typeof myDataIssuesQuerySchema>;

/** Stored text is at most 1,000 code points, which is at most 2,000 UTF-16 code units. */
const storedText = z.string().max(2 * DATA_ISSUE_TEXT_MAX_CHARS);
const nameText = z.string().max(500);

/**
 * One of the caller's own reports. The resolver's identity is never returned to the reporter: only the status, the
 * time and the note. `parameter.displayName` comes from the asset's own source type (ADR 0011); null = show the key.
 */
export const myDataIssueItemSchema = z.object({
  id: z.uuid(),
  reportedAt: z.iso.datetime(),
  project: z.object({ id: z.uuid(), name: nameText }),
  asset: orNull(z.object({ id: z.uuid(), name: nameText })),
  parameter: orNull(
    z.object({
      key: z.string().max(DATA_ISSUE_PARAMETER_KEY_MAX_CHARS * 2),
      displayName: orNull(nameText),
    }),
  ),
  dataFrom: orNull(z.iso.datetime()),
  dataTo: orNull(z.iso.datetime()),
  /** As stored (any `^[a-z_]{1,32}$` text; the UI words the known DATA_ISSUE_CONTEXTS and shows others raw). */
  context: z.string().max(32),
  description: storedText,
  status: dataIssueStatusSchema,
  resolvedAt: orNull(z.iso.datetime()),
  resolutionNote: orNull(storedText),
});
export type MyDataIssueItem = z.infer<typeof myDataIssueItemSchema>;

export const myDataIssuePageSchema = z.object({
  items: z.array(myDataIssueItemSchema),
  nextCursor: z.string().nullable(),
  window: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
});
export type MyDataIssuePage = z.infer<typeof myDataIssuePageSchema>;

// ---- DI-04: GET /v1/data-issues (recipients) ----

/** Query of GET /v1/data-issues (`data_issue.read`). An out-of-scope `projectId` is 404. Newest first. */
export const dataIssueListQuerySchema = z.strictObject({
  projectId: z.uuid().optional(),
  assetId: z.uuid().optional(),
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  unread: z
    .enum(['true', 'false'])
    .optional()
    .describe('`true`: only reports the caller has not read.'),
  from: historyTimeSchema
    .optional()
    .describe(
      `Start of the window on \`reportedAt\` (inclusive). Default: ${DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS} days before \`to\`, or with \`unread=true\` the unread window (\`data_issue.unread_window_days\`, the \`windowDays\` of the unread count); at most ${DATA_ISSUE_MAX_RANGE_DAYS} days.`,
    ),
  to: historyTimeSchema.optional().describe('End of the window (exclusive). Default: now.'),
  limit: limitSchema,
  cursor: cursorSchema,
});
export type DataIssueListQuery = z.infer<typeof dataIssueListQuerySchema>;

const personSchema = z.object({ id: z.uuid(), displayName: orNull(nameText) });

/**
 * One report for a recipient: the "mine" item plus the reporter, the resolver and the caller's read state. The asset
 * is returned as stored by id (its name is the source's current name); `project` is the one stored with the report,
 * never the asset's current project (ADR 0012 rule).
 */
export const dataIssueItemSchema = myDataIssueItemSchema.extend({
  asset: orNull(z.object({ id: z.uuid(), name: nameText, externalId: z.string().max(200) })),
  reporter: personSchema,
  resolvedBy: orNull(personSchema),
  read: z.boolean(),
});
export type DataIssueItem = z.infer<typeof dataIssueItemSchema>;

export const dataIssuePageSchema = z.object({
  items: z.array(dataIssueItemSchema),
  nextCursor: z.string().nullable(),
  window: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
});
export type DataIssuePage = z.infer<typeof dataIssuePageSchema>;

// ---- DI-04: GET /v1/data-issues/unread-count ----

export const dataIssueUnreadCountQuerySchema = z.strictObject({
  projectId: z.uuid().optional().describe('Count one project only (404 when it is not in scope).'),
});
export type DataIssueUnreadCountQuery = z.infer<typeof dataIssueUnreadCountQuerySchema>;

const UNREAD_WINDOW_RANGE = DATA_ISSUE_SETTING_RANGES['data_issue.unread_window_days'];

/**
 * Open reports in the caller's scope, within `data_issue.unread_window_days`, not sent by the caller and not read by
 * them. Never added to the DATOMS events count (Q88, Q95). `windowDays` is the window this count used (Q121, as the
 * events count, Q113), also the default window of the list with `unread=true`.
 */
export const dataIssueUnreadCountSchema = z.object({
  count: z.number().int().min(0).max(DATA_ISSUE_UNREAD_COUNT_CAP),
  capped: z.boolean(),
  windowDays: z
    .number()
    .int()
    .min(UNREAD_WINDOW_RANGE.min)
    .max(UNREAD_WINDOW_RANGE.max)
    .describe(
      'The unread window the count covers, in days (`data_issue.unread_window_days`, 1 to 365, default 30).',
    ),
});
export type DataIssueUnreadCount = z.infer<typeof dataIssueUnreadCountSchema>;

// ---- DI-04: POST /v1/data-issues/read ----

/**
 * Body of POST /v1/data-issues/read: `{ ids }` (1 to 200; ids the caller cannot see are ignored silently) or
 * `{ all: true, projectId? }` (the visible, open, unread reports in the unread window, at most 1,000 per call).
 */
export const markDataIssuesReadBodySchema = z
  .strictObject({
    ids: z.array(z.uuid()).min(1).max(DATA_ISSUE_MARK_READ_MAX_IDS).optional(),
    all: z.literal(true).optional(),
    projectId: z.uuid().optional(),
  })
  .refine((v) => (v.ids === undefined) !== (v.all === undefined), {
    message: 'Send either `ids` or `all: true`.',
  })
  .refine((v) => v.ids === undefined || v.projectId === undefined, {
    message: '`projectId` goes with `all: true` only.',
  });
export type MarkDataIssuesReadBody = z.infer<typeof markDataIssuesReadBodySchema>;

/** `marked`: rows newly marked read by this call; `more`: `all` stopped at its limit and more are left. */
export const markDataIssuesReadResponseSchema = z.object({
  marked: z.number().int().min(0).max(DATA_ISSUE_MARK_ALL_MAX),
  more: z.boolean(),
});
export type MarkDataIssuesReadResponse = z.infer<typeof markDataIssuesReadResponseSchema>;

// ---- DI-04: PATCH /v1/data-issues/{id} ----

/**
 * Body of PATCH /v1/data-issues/{id} (`data_issue.resolve`): `{ status: 'resolved', note? }` (resolve, with an
 * optional note, cleaned like a description) or `{ status: 'open' }` (open again). Strict: any other key, such as
 * `resolvedBy` or `reportedBy`, is 422 (the resolver is the caller from the token), and so is a note with `open`.
 * One object, not a union, so the API's DTO class can extend it (DI-04).
 */
export const updateDataIssueBodySchema = z
  .strictObject({
    status: dataIssueStatusSchema,
    note: dataIssueTextSchema()
      .optional()
      .describe(
        'Only with `status: "resolved"`. ' +
          'Plain text, 1 to 1,000 characters and at most 20 lines after cleaning. Do not include personal information.',
      ),
  })
  .refine((v) => v.status === 'resolved' || v.note === undefined, {
    message: '`note` goes with `status: "resolved"` only.',
    path: ['note'],
  });
export type UpdateDataIssueBody = z.infer<typeof updateDataIssueBodySchema>;

/** The report after the change (or unchanged, for a same-status no-op). */
export const updateDataIssueResponseSchema = dataIssueItemSchema;
export type UpdateDataIssueResponse = z.infer<typeof updateDataIssueResponseSchema>;

// ---- Audit details (DI-02 security review L4) ----
// The description and the note are user free text and never go into audit.log (ADR 0016 section 5). These schemas are
// strict: DI-03 and DI-04 parse the details with them before audit.record, so an extra key (a description, a note,
// anything else) throws instead of being written.

/** `details` of the audit action `data_issue.reported` (target: the data_issue id). */
export const dataIssueReportedAuditDetailsSchema = z.strictObject({
  projectId: z.uuid(),
  assetId: z.uuid().nullable(),
  parameterKey: z
    .string()
    .min(1)
    .refine((v) => dataIssueTextLength(v) <= DATA_ISSUE_PARAMETER_KEY_MAX_CHARS, {
      message: `Must be at most ${DATA_ISSUE_PARAMETER_KEY_MAX_CHARS} characters.`,
    })
    .nullable(),
  context: z.string().regex(/^[a-z_]{1,32}$/),
});
export type DataIssueReportedAuditDetails = z.infer<typeof dataIssueReportedAuditDetailsSchema>;

/** `details` of the audit action `data_issue.status_changed`: the statuses and the note's length, never the note. */
export const dataIssueStatusChangedAuditDetailsSchema = z.strictObject({
  projectId: z.uuid(),
  before: dataIssueStatusSchema,
  after: dataIssueStatusSchema,
  noteLength: z.number().int().min(0).max(DATA_ISSUE_TEXT_MAX_CHARS),
});
export type DataIssueStatusChangedAuditDetails = z.infer<
  typeof dataIssueStatusChangedAuditDetailsSchema
>;
