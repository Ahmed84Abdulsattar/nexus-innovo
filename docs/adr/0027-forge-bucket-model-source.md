# 0027 · Models uploaded to Forge buckets: a second model source, and the one conversion order

- **Status:** Accepted (orchestrator, 2026-12-30, from Ahmed; built in P2-OSS)
- **Date:** 2026-12-30
- **Deciders:** Ahmed (the route), the orchestrator (the design, Q840 to Q849)
- **Depends on:** ADR 0025 (models are streamed from Autodesk), ADR 0026 (automation first, Nexus records nothing of its own).
- **Amends:**
  - ADR 0025 decision 2 ("Nexus starts no conversion; the worker keeps `data:read`"): **for the Forge bucket source only**, the worker may order the conversion of a bucket file, with the scopes `data:read data:write`. Forma is unchanged: Nexus orders nothing there.
  - ADR 0026 (Q493 stays as it is for Forma).
  - `docs/07b-other-sources.md` section 8.1: the package's one write-like call is in `src/oss/translate-job.ts`.

## Context

Ahmed, 2026-12-30: "build it as we will upload it on forge to be always ready to be read then we will extract it." Innovo will upload Revit models to Autodesk Platform Services object storage (OSS, "Forge buckets") as well as, or before, Forma. A model in a bucket is NOT converted for the viewer by itself: someone has to order a Model Derivative job. Without an order the file can never be shown, and ADR 0026 says no admin does anything by hand.

## Decision

1. **A second model source, `autodesk_oss`** ("Autodesk Forge buckets", migration `0041_autodesk_oss_source`). It lives in `packages/connectors/autodesk-forma/src/oss/` (Q840): it shares the sign-in client, the transport (budget, bounded reads and tries), the manifest, level data, outline and download reads, and the shape reader, with no copy. All Autodesk knowledge stays in one package (ADR 0025 decision 6).
2. **The buckets are configured, never discovered:** `AUTODESK_OSS_BUCKETS`, a comma list of bucket keys (names only). None set: the source is not built and its job is not registered. The bucket pages are "App only", so the bucket reads use a two-legged token of the same APS application (Q841).
3. **The key names the project and the building** (Q842; the one-page guide is `docs/runbooks/how-to-name-uploads.md`): `<job number>/<building name>/<file>.rvt`, or `<job number>/<file>.rvt` when the file name is the building. The job number is matched exactly as for Forma (Q490, `validJobNumber`). A key that does not fit, two models in one building folder, and a bucket that cannot be read are lines of the run's `notShown[]` with a fixed reason. Nothing is guessed.
4. **A version is the object's content:** the key with its sha1, size and last change (`<objectId>#<sha1>`, numbered by its last change; Q844). A changed object is a new version; the old one is retired by the miss rule, never deleted. A removed object's file is retired the same way (hard rule 8).
5. **The one write-like call of phase 2: the conversion order** (Q845, Q846). The worker's `model-translate` step runs before `levels-plans`. For the newest version of each tracked bucket file of a linked project it orders ONE SVF2 job (2D and 3D views) when no copy exists, replaces the copy of a changed object (`x-ads-force`), and orders a failed one again at most once a day. A failure or a refusal is a `translation_failed` line with Autodesk's own status (`sourceState`). Orders are counted in the run's `calls`, never sent twice in a day for one version, at most 25 per run. `levels-plans` reads a bucket version only once the step has seen its conversion finished, in a later run than the order.
6. **Scopes:** `data:read data:write` for the order only (the job page names them; `data:create` is not needed), with the two-legged grant only. The worker's sign-in client allows exactly that set (`jobScopes`); the API's client never does. Every other call keeps `data:read`.
7. **Nexus never writes, moves or deletes a bucket object.** The job POST is the only non-GET besides the token exchange. `packages/connectors/autodesk-forma/test/no-write.test.ts` holds that only `src/oss/translate-job.ts` names the job address, `data:write` and `x-ads-force`, and only it calls the transport's one POST; the worker's database test (`apps/worker/test/p2-oss-db.test.ts`) checks every request of several runs.
8. **Viewer tokens:** the route and the choices of ADR 0025 decision 7 are reused. The viewer's urn of a bucket version is the object's own id. `two_legged_one_file` scopes the token to that raw object id (`data:read:urn:adsk.objects:os.object:<bucket>/<key>`), and works for a bucket the application owns. `service_account_viewables` on a bucket file is not verified (Q847).
9. **The same pipeline:** link, track, `model-translate`, `levels-plans`, `model-sync` (the building named from the key), `shape-fill` behind `AUTODESK_SHAPE_READER_ENABLED`, through `createBimSourceSyncSteps`. A second `bim-source-sync` instance (`bim-source-sync-oss`) runs it; its rows carry `autodesk_oss`; `core.source_system.enabled` of `autodesk_oss` is its kill switch (Q717). The project list and the walks of linked projects run at every run for this source (`readEveryRun`): a bucket list is one request per 100 objects (Q843).

## Consequences

- An upload under a job number is shown without any step in Nexus: found at the next run, ordered, ready one or two runs later.
- A conversion is metered by Autodesk (cloud credits or flex tokens). Ahmed accepted the cost for a light load (2026-12-23). The count of orders per day is the count of new uploads, plus at most one retry a day per failed file.
- The worker now holds a token that can write data of the APS application, for the order only. It is bounded by the scope check of the sign-in client, by the tests above, and by Key Vault (Q848).
- An object written again keeps its id: Nexus sees it as a new version and replaces the converted copy, so the earlier content cannot be viewed after that. Old versions stay in the catalogue as retired rows (Q849).
