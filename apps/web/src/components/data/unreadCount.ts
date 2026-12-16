/** The badge text: none at 0, the count up to 99, "99+" when the API says the count is capped. */
export function badgeText(count: number, capped: boolean): string | null {
  if (count <= 0 && !capped) return null;
  return capped || count > 99 ? '99+' : String(count);
}

/** The same count in words: "no", "3" or "more than 99". */
export function countWords(count: number, capped: boolean): string {
  return badgeText(count, capped) === null
    ? 'no'
    : capped || count > 99
      ? 'more than 99'
      : String(count);
}
