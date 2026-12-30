export interface DeleteGrant {
  role: string;
  table: string;
  privilege: 'DELETE' | 'TRUNCATE';
}

/** Every (role, table, privilege) of `db/roles.sql` with privilege DELETE or TRUNCATE, sorted. Throws on a grant it cannot read. */
export function deleteGrants(sql: string): DeleteGrant[];

/** The tables some role may remove rows of: the tables that hold no synced rows (Q743). */
export function deletableTables(sql: string): Set<string>;
