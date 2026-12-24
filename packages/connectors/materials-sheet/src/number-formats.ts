/**
 * Which number formats show a number as a date. A workbook stores a date as a plain number (a day count); only
 * the format of the cell says it is a date. Nothing is formatted here: the answer is only yes or no.
 */

/** The built-in formats that are dates or times (ECMA-376 part 1, 18.8.30, with the regional ids). */
function isBuiltInDateFormat(id: number): boolean {
  return (
    (id >= 14 && id <= 22) ||
    (id >= 27 && id <= 36) ||
    (id >= 45 && id <= 47) ||
    (id >= 50 && id <= 58)
  );
}

/** True for a custom format code with a day, month, year, hour or second part. */
export function isDateFormatCode(code: string): boolean {
  const bare = code
    // Text in quotes, an escaped character, a padding or repeat character: never a date part.
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    // Elapsed time ([h], [mm], [ss]) is a time. Every other bracket is a colour, a condition or a locale.
    .replace(/\[(h+|m+|s+)\]/gi, 'h')
    .replace(/\[[^\]]*\]/g, '');
  if (/^general$/i.test(bare.trim())) return false;
  return /[dmyhs]/i.test(bare);
}

/** The custom formats of a workbook (`numFmts`), by id. */
export type CustomFormats = Map<number, string>;

export function isDateFormat(id: number, custom: CustomFormats): boolean {
  const code = custom.get(id);
  return code === undefined ? isBuiltInDateFormat(id) : isDateFormatCode(code);
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The serial number of 1970-01-01 in the 1900 date system. */
const UNIX_EPOCH_SERIAL = 25569;
/** How many days the 1904 date system starts after the 1900 one. */
const DATE_1904_SHIFT = 1462;

/**
 * A date serial as a `Date` whose UTC fields are the date and time as written in the sheet. An absurd serial
 * gives an Invalid Date. (Serials under 61 are one day off in the 1900 system, the well-known 1900 leap year
 * of spreadsheets; a materials list has no dates in early 1900.)
 */
export function serialToDate(serial: number, date1904: boolean): Date {
  return new Date(
    Math.round((serial - UNIX_EPOCH_SERIAL + (date1904 ? DATE_1904_SHIFT : 0)) * DAY_MS),
  );
}
