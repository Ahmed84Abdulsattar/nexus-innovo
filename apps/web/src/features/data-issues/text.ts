import {
  cleanDataIssueText,
  DATA_ISSUE_TEXT_MAX_CHARS,
  DATA_ISSUE_TEXT_RAW_FACTOR,
  dataIssueTextLength,
  dataIssueTextSchema,
} from '@nexus/shared';

/** The rules of a description and of a resolution note: the API's own (`@nexus/shared`). */
export const textSchema = dataIssueTextSchema();

/** The first problem of a typed text, in the API's own words; undefined when the API would take it. */
export const textProblem = (text: string): string | undefined =>
  textSchema.safeParse(text).error?.issues[0]?.message;

/**
 * Characters as the API stores and counts them (cleaned, NFC, code points). Null for a text so long that the API
 * refuses it before cleaning; it is not cleaned here either.
 */
export const storedLength = (text: string): number | null =>
  text.length > DATA_ISSUE_TEXT_RAW_FACTOR * DATA_ISSUE_TEXT_MAX_CHARS
    ? null
    : dataIssueTextLength(cleanDataIssueText(text));
