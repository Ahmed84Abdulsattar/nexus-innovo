-- location_reviewed_categories (Q71, answered by Ahmed on 2026-12-01: "Hide until reviewed"; Q55).
--   * core.setting privacy.location_reviewed_category_ids: a JSON list of the DATOMS category ids (as kept in
--     core.asset.source_type_id) whose positions an admin has reviewed. A position is stored (worker) and shown
--     (API) only when the asset's category id is in this list AND not in privacy.location_withheld_category_ids.
--     A null category id, an id nobody has reviewed, a missing setting or an invalid one all mean hidden (fail
--     closed). Before this migration an empty withheld list showed every position, unknown categories included.
--     The rule lives in one function, isLocationShown (packages/shared/src/location-keys.ts); the API's SQL copy is
--     locationShownSql, and apps/api/test/location-rule-db.test.ts keeps the two in step.
--   * Seed: every DATOMS category id known today that is NOT withheld, so the known categories behave as before:
--       18  DG Set                 (fixtures/assets-list-page1.json and assets-list-legacy-22.json; docs/07 §3.2)
--       71  Fuel Tank              (both asset-list fixtures)
--       79  AC Sub-Meter           (both asset-list fixtures)
--       93  Solar Inverter         (both asset-list fixtures)
--       133 Construction Equipment (assets-list-page1.json, 2026-10-22)
--       135 Tower Crane            (assets-list-page1.json, 2026-10-22)
--     Not seeded: Car 67, Bus 132 and Truck 98 (withheld, migration 0004), and any category DATOMS adds later (an
--     admin reviews it first). docs/source/datoms-parameters.md names the four energy categories but gives no ids
--     other than DG Set (18). Note (Q55): the pickups inside Construction Equipment (133) are vehicles; they keep
--     their positions as before, until Innovo decides per asset or per category.
--   * Deploy-only, like the withheld list (packages/shared/src/settings.ts, DEPLOY_ONLY_SETTING_KEYS): the 0011
--     trigger core.guard_setting_write() already refuses every member of nexus_api any key outside the four
--     admin-editable numbers, so this key needs no change to the guard. Changing the list is a migration (or an
--     administrator) until an admin screen for reviewing new categories exists (backlog note in docs/06).
--   * Encoding guard (Q71 security review L2): the position-key rule (isLocationKey and its SQL copy locationKeySql)
--     treats any non-ASCII key as a position and relies on PostgreSQL seeing the same characters as JavaScript, which
--     holds for a UTF8 database. The migration refuses any other server encoding. It is a check here rather than at
--     API and worker boot because a database's encoding is fixed when it is created and can never change, so one
--     check when this rule's migration runs covers every later start, at no cost per boot; every environment runs
--     0013 (local, dev and prod all migrate). It does not cover a dump restored into a new non-UTF8 database without
--     running migrations: create a restore target with ENCODING 'UTF8'.
-- Self-contained: needs only core.setting (0001). Nothing else changes.

-- Up Migration
DO $$
BEGIN
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION 'Nexus needs a UTF8 database, but server_encoding is % (Q71 security review L2)',
      current_setting('server_encoding');
  END IF;
END $$;

INSERT INTO core.setting (key, value, description) VALUES
  ('privacy.location_reviewed_category_ids', '["18","71","79","93","133","135"]', 'DATOMS category ids (DG Set, Fuel Tank, AC Sub-Meter, Solar Inverter, Construction Equipment, Tower Crane) whose positions an admin has reviewed. A position is stored and shown only for a category in this list and not in privacy.location_withheld_category_ids; an unknown, unreviewed or missing category id, or an invalid list, hides it. Q71, Q55.')
ON CONFLICT (key) DO NOTHING;

UPDATE core.setting
   SET description = 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Applies on top of privacy.location_reviewed_category_ids: an empty list withholds nothing more, but a category still needs a review (Q71). Q55.'
 WHERE key = 'privacy.location_withheld_category_ids'
   AND description = 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Empty list = nothing withheld. Q55.';

-- Down Migration
UPDATE core.setting
   SET description = 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Empty list = nothing withheld. Q55.'
 WHERE key = 'privacy.location_withheld_category_ids'
   AND description = 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Applies on top of privacy.location_reviewed_category_ids: an empty list withholds nothing more, but a category still needs a review (Q71). Q55.';
DELETE FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids';
