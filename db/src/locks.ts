/**
 * Advisory lock key for work that changes the server's roles and role memberships (db/roles.sql, the migrate
 * bootstrap, db/seeds/dev-login-roles.sql). Those are shared by every database on the server, and two sessions
 * changing one role at once can fail. Holders: the test-database template builds (`./testing.ts`) and the set-up of
 * the real-API e2e runs (`apps/web/e2e-api/run-database.ts`).
 *
 * PostgreSQL advisory locks belong to one database: the lock only serialises sessions connected to the SAME database.
 * Every holder therefore takes it on a connection to the `postgres` maintenance database (the documented
 * TEST_DATABASE_ADMIN_URL locally and in CI). It is not a lock on the whole server.
 */
export const SERVER_ROLE_LOCK = 7_241_865_325_823_966n;
