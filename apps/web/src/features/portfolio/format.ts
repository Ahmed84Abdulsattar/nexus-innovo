/** A missing text value is "—" (never blank, never a guess). */
export const orDash = (value: string | null) => (value && value.trim() !== '' ? value : '—');

/** Where a project is, as the list and the map card show it: "District, Emirate", or "—". */
export function placeOf(project: { district: string | null; emirate: string | null }): string {
  const place = [project.district, project.emirate].filter(Boolean).join(', ');
  return place === '' ? '—' : place;
}
