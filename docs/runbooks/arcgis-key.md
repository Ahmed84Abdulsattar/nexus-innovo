# Runbook: the ArcGIS API key

Who: a person with rights on Innovo's ArcGIS account (ArcGIS Location Platform or ArcGIS Online) and the right to run the ops container of the Azure environment (`docs/runbooks/azure-environment.md` sections 2 and 4.1; nobody has direct rights on the Key Vault). Related: `docs/09-map-arcgis.md` section 1, `docs/08-auth-and-access.md` section 6, `docs/04-tech-stack.md` (environment variables), open questions Q4 and Q23.

Rules that apply to every step:

- **Never** paste the key into chat, a PR, an issue, a log, a URL or a commit. Do not write it in this file.
- There is **one key per environment** (dev, prod). Do not reuse a key across environments.
- The key reaches the browser only as the response of `GET /v1/config` (signed-in users). It is not in the web build.

## 1. Create the key

1. Sign in to the ArcGIS portal that owns the account (Q4 decides which one).
2. Open Content, then New item, then Developer credentials, then API key credentials.
3. Name it `nexus-<environment>-<yyyy-mm>` (for example the environment and the month of creation).
4. Set the privileges to the minimum Nexus needs:
   - Location services: **Basemaps** (static basemap tiles).
   - Location services: **Elevation** (world elevation for 3D).
   - 3D content: only if the 3D buildings layer in `components/map/arcgis/settings.ts` needs it.
   - Nothing else. No geocoding, routing, storage or portal privileges.
5. Set the expiry to **90 days** from today.
6. Create the credential and copy the key straight into the next step. Do not keep it anywhere else.

## 2. Restrict it by referrer, and keep the privileges minimal
**The privileges are the real control.** A referrer restriction can be spoofed by anyone who calls ArcGIS directly with the key, so assume the key is public and give it only what Nexus needs (step 1.4).

1. Open the credential, then Referrers.
2. Add only the Nexus origins for that environment:
   - dev: the dev Static Web App host (`https://<dev-swa-host>/*`).
   - prod: the production host only.
   - **Environment keys never include `localhost`.** Developers use their own key limited to `http://localhost:5173/*` (section 4).
3. Save. Check that the list has no wildcard host (`*`) and no other site.
4. Set a **usage alert or a spending cap** on the credential (ArcGIS usage dashboard, then alerts or the credit limit), so a leaked key cannot run up cost unnoticed. Do this for every key, including developer keys.

## 3. Store it in Key Vault

Key Vault has no public endpoint, so the portal and a laptop cannot reach its secrets. **Never enable public network access on Key Vault or PostgreSQL to work around this.**

1. Open the ops container: `docs/runbooks/azure-environment.md` section 4.1 steps 3 to 6: open the ops container (it signs in as the `ops` managed identity, the only identity that may write these secrets), write the value, delete the container in the same Cloud Shell session. The secret `arcgis-api-key` already exists with a placeholder (created on the environment's first deploy).
2. Paste the key into the silent prompt of `azure-environment.md` 4.1 step 5, never into a file or a command line. Add `--expires <date 90 days ahead, e.g. 2027-03-14T00:00:00Z>` to the `az keyvault secret set` command. Delete the container.
3. Set `arcgisKeyConfigured = true` in the environment's parameter file (PR) and deploy, so the API gets `ARCGIS_API_KEY`. Confirm that only the API's managed identity can read it (`Key Vault Secrets User`; `azure-environment.md` check 7.4). The worker and the web app do not need it.
4. The API reads it as `ARCGIS_API_KEY` and serves it in `GET /v1/config`. Nothing else uses it.
5. Clear your clipboard.

## 4. Local development

1. Create a separate key for yourself with the same privileges, restricted to `http://localhost:5173/*` only.
2. Put it in your git-ignored `.env` as `ARCGIS_API_KEY`. `pnpm dev:local` passes it to the local API, which serves it in `GET /v1/config` like any environment. The web app has no other key path.
3. Without a key, or when you run the web app with the MSW mocks only (`pnpm --filter @nexus/web dev`), the map shows "Map key not configured" and the rest of the page works.
4. The old variable `VITE_DEV_ARCGIS_API_KEY` was removed in S1-11. `pnpm dev:local` still honours it (and prints a line asking you to rename it to `ARCGIS_API_KEY`); a production build fails if it has a value.

## 5. Rotate every 90 days

1. Calendar a reminder 14 days before the expiry on the Key Vault secret.
2. Create a **new** key (steps 1 and 2). Do not edit the old one.
3. Add the new key as a **new version** of `arcgis-api-key` from the ops container (section 3, steps 1 and 2).
4. Restart the API (new revision) so it reads the new version. Ask a signed-in user to reload the site; the browser gets the new key from `/v1/config`.
5. Check the map on the environment (2D, satellite, 3D) and the ArcGIS usage dashboard for errors on the new key.
6. Delete the old credential in ArcGIS. Disable the old Key Vault version (from the ops container, `docs/runbooks/runbook.md` section 7.6 step 4).
7. Record the rotation date (not the key) in the team's log.

## 6. If a key leaks

1. Delete the credential in ArcGIS now. The map stops until the new key is live.
2. Do steps 1 to 3 for a new key and restart the API.
3. Check the ArcGIS usage dashboard for requests you do not recognise.
4. If it was committed, tell the Nexus lead. Removing it from git history does not make it safe again; the old key must stay deleted.

## 7. Deploy note (S0-07)
The deploy job must build the web app with `pnpm --filter @nexus/web build`. That build runs the checks in `apps/web/plugins/checkDist.ts` (no key, no MSW, no sample data, no ArcGIS chunk on first load, source maps included) and refuses `NODE_ENV=development`, a `VITE_DEV_ARCGIS_API_KEY` value (removed variable) and any `VITE_` name outside the allow-list. A job that runs `vite build` directly gets the same checks, but the package script sets the Node heap size the ArcGIS bundle needs. `VITE_API_BASE_URL` must be an https URL.

## 8. Check it works

- **Run `pnpm keys:check arcgis` first**, with the key in your git-ignored `.env` (`runbook.md` section 12b): its format, then one style read of the 2D basemap with the Referer of the web app. A developer key restricted to `http://localhost:5173/*` passes it; an environment key passes it only with that environment's origin first in `CORS_ALLOWED_ORIGINS`.
- `GET /v1/config` as a signed-in user returns a non-empty `arcgis.apiKey` (do not paste the value anywhere).
- The Portfolio and project maps draw basemap tiles. In 3D, the elevation and buildings load.
- With `arcgisKeyConfigured = false` (no `ARCGIS_API_KEY`), the map shows "Map key not configured" and the project list still works. Do not delete the secret itself: the deployment needs it for the role assignment.
- A request from a site that is not in the referrer list is refused by ArcGIS.
