# 0023 · Model and floor plan delivery: budgets, a checked cache, and a worker step that scans now and repacks later

- **Status:** Accepted (orchestrator, 2026-12-23). Revised the same day after the independent review and the re-review.
- **Amended by ADR 0026 (accepted 2026-12-24, "automation first"):** the worker step that scans and repacks an uploaded GLB file or a stored drawing is not built, because nothing is uploaded or stored. The budgets for what the browser loads stay.
- **Date:** 2026-12-23
- **Deciders:** the orchestrator (application decisions). Ahmed keeps the two hosting cost questions, Q406 and Q410.
- **Amends:** ADR 0018, decisions 7, 11 and 15 (what the worker does with a GLB file and a drawing, and how content is cached). `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.6, 9.6, 11.5, 12.4 and 14 (V-13).
- **Details:** `docs/proposals/phase2/06-model-loading-performance.md`.

## Context

- Ahmed, 2026-12-23: "we want also to make sure that the models will work and read fast and we will not find it slow in loading".
- Users are on office networks and on site tablets with 4G or 5G in the UAE. The hosting is Azure UAE North. The demo runs on a laptop.
- ADR 0018 gave three ways for a picture to reach a browser: an ArcGIS building scene layer (route A1), a GLB file an admin uploads (route B), and a PDF drawing per level.
- The plan had no numbers for speed, and three weak points:
  - **V-13.** The GLB content route also took its 10-minute ticket as a query value, in case the ArcGIS SDK could not send a header. The address then changed every 10 minutes, so the browser could not keep the file.
  - **"Nexus only checks."** The worker checked a GLB file's header, size and hash and served it as uploaded. A file of several hundred MB would have been sent as it was.
  - **A PDF drawn in the browser.** A dense construction sheet is drawn again by the user's device at every zoom step. How long that takes depends on a drawing we do not control.
- The plan also gave content a year-long `immutable` cache. A copy in a browser cache would then be handed out with no check: to a user whose access was removed, and to the next person on a shared tablet.
- Facts checked on 2026-12-23 (sources in `06` section 11; the first four were checked again by the reviewer):
  - The ArcGIS Maps SDK for JavaScript lists Draco and KTX2 / Basis among the glTF features it reads. It does not list meshopt.
  - An SDK request interceptor's `before` function may return the answer itself, so the request is never sent.
  - Azure Front Door does not cache an answer marked `private`. It does not cache a request with an `Authorization` header unless the answer carries `must-revalidate`, `public` or `s-maxage`.
  - Front Door's only listed metro in the UAE is Dubai, where the origin is.
  - A glTF model loaded directly has no levels of detail in the SDK.
- **Not found facts, to verify:** two things were read only through search-result summaries and are not relied on here: that the SDK reads Draco "since 4.34", and that a scene layer's Overview comes from the model's exterior shell elements (`06` sections 4.1 and 5.3).

## Decision

1. **Loading speed has budgets, and they are acceptance criteria.** `06` section 2 sets them at the 75th and 95th percentile for an office profile and a common site 4G profile, with a weak site profile that is reported and not gated. The headline numbers: a model is first visible within 3 s (office) and 6 s (site 4G); a floor plan within 1 s and 2.5 s once its tiles exist. The first picture of anything needs at most 3 MB.
   - The budgets cover the Autodesk viewer too (route D, ADR 0025). They are stated for the user, not for a technology. For route D they are measured in P2-41a and P2-41b (`06` section 4a).
   - Before the 12 January freeze only bytes, requests and "not changed" answers are gated. The time rows are first measured when the frontend's viewer exists, and are gated at the 75th percentile. The frame rate and memory rows for tablets are measured on a real tablet only.
2. **Before any library opens an uploaded GLB file, the worker scans its JSON part** and refuses a file over fixed limits (size, triangles, nodes, textures, texture sizes) or with a thing we do not serve (an outside address, a sparse accessor, more than one scene, a required extension the SDK does not read). P2-08 builds this as a check-only step with no new dependency. Until repacking exists, a file is served as uploaded, so the served limits (15 MB, 4 MB for a level file) apply to the upload.
3. **From P2-36b the worker repacks the file before it can be published:** clean, resize textures, an optional preview copy, Draco mesh compression, a size report. The uploaded file is then never served, and an upload may be up to 200 MB.
   - This amends "Nexus only checks" (ADR 0018, `05` section 7.2). It does **not** amend "Nexus makes no GLB files": the worker converts nothing from Revit, IFC or DWG.
   - The full file is never simplified. Only the preview is, and the viewer replaces it with the full file.
   - **Draco, not meshopt.** The SDK reads one and not the other.
   - **P2-36b is built when asked** (orchestrator, 2026-12-23), like P2-36c. It has no date. Until then route B stays as built by P2-07 to P2-09: a fallback for when the Autodesk viewer cannot be reached (ADR 0025), capped at 15 MB by decision 2.
4. **Repacking and drawing run in a child process with nothing to steal and nowhere to grow.** An allow-list of environment variables with nothing of ours (on Windows `SystemRoot` and a temporary path; never a database, storage or identity variable), a temporary folder and two file paths. The parent watches the child's real memory from outside and kills it over a limit; `06` section 5.8 names how it is read on each operating system. The attempt is counted before the start. The claim is renewed on a 60-second timer. We say "no credentials and no addresses followed", not "no network". The production target is a separate Container Apps job (a hosting decision, Q410).
5. **From P2-36c the worker draws each floor plan page once into WebP tiles.** A plan is `ready` when its tiles exist. The original PDF is still stored and can be opened or downloaded (`?download=1`). This does not conflict with ADR 0018 decision 13 ("no download route"): that decision is about source files (RVT, IFC, DWG), which Nexus still never holds or serves. A drawing PDF is a served file, not a source file. Until then a drawing is shown as the original PDF. This amends ADR 0018 decision 11.
   - **Scope (2026-12-23).** This decision, the PDF column of the headers table (`06` section 6.2) and the 30-second scope memo of decision 7 apply only to a project whose drawings are **not** in Forma. A drawing that is in Forma is shown from Autodesk (ADR 0025). For a project whose drawings are not in Forma, P2-32 (the stored PDF) returns together with P2-36c.
6. **A GLB file has a stable address with its version in it, and the ticket travels only in the `Authorization` header.** The content route takes no ticket as a query value. The viewer wrapper downloads the file and hands the bytes to the SDK through a request interceptor. This resolves V-13 and answers Q366.
7. **Content is cached but checked at every use.** Model files, plan tiles and plan PDFs answer with `Cache-Control: private, no-cache` and a strong ETag.
   - The browser keeps the bytes and asks before each use. The API checks the ticket or the scope first, then answers 304 with no body.
   - The ETag is made from the address alone (the version id and the path; the plan version, level, column and row). So a 304 makes no storage call.
   - **Served bytes under one address never change.** Any re-derivation (a re-render of tiles, a re-pack of a GLB file) changes the address: a render or pack revision is in the path, and so in the ETag.
   - Every 401, 403 and 404 carries `Cache-Control: no-store`.
   - `must-revalidate`, `public` and `s-maxage` are never sent.
   - A 30-second memo of "this user may read this plan" makes a dozen tile questions cost one scope query.
   - A call at sign-out answers `Clear-Site-Data: "cache"`.
   - **This rule and the sign-out clear do not cover route D.** The Autodesk viewer keeps its own cache on the device (OPFS), which our headers do not reach (ADR 0025).
8. **HTTP/2 from the browser to the ingress is required**, because asking before every use means many short requests.
9. **Content is never compressed per request.** A GLB file may have a stored Brotli copy when that saves at least 5%. A PDF and a tile are never compressed in transit. GLB files have no byte ranges. PDFs do.
10. **The browser's own HTTP cache is the cache.** No IndexedDB or Cache API until measurements ask for it, and then only with the same ask-first rule.
11. **No CDN and no Front Door for model content now.** It is a proposal for Ahmed (Q406), with the recommendation "no".
12. **Speed is measured.** A repeatable test with made-up files runs small on every push and in full on demand. The web app sends timing marks through the API, with no user data.

## Options considered

**How content is fetched and cached (V-13):**

| Option                                                                                   | Cache                                 | Security                                                                                           | Decision                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------ |
| Ticket in the address                                                                    | Lost every 10 minutes                 | The ticket reaches history, logs and proxies                                                       | Refused                  |
| A signed address that holds for a day                                                    | Lost every day                        | A longer-lived secret in an address                                                                | Refused                  |
| A cookie for the content path                                                            | Works                                 | The API has no cookies. It needs the web app and the API on one site, which is a hosting decision. | Refused                  |
| A link straight to Blob storage                                                          | Lost: the signature is in the address | Storage would need a public endpoint                                                               | Refused                  |
| An unguessable address with no check                                                     | Works                                 | Access can never be taken away                                                                     | Refused                  |
| A stable address, the ticket in a header, a year-long `immutable` cache                  | Works, with no request on a repeat    | A cached copy is handed out with no check                                                          | Refused after the review |
| **A stable address, the ticket in a header, `private, no-cache` and a 304 at every use** | **Works. The bytes travel once.**     | **Every use is checked. The ticket is never in an address.**                                       | **Chosen**               |

**Mesh compression:**

| Option    | Why not, or why                                             |
| --------- | ----------------------------------------------------------- |
| **Draco** | **Chosen.** Listed by the SDK. I3S uses it too.             |
| Meshopt   | Not listed by the SDK. A file that needs it would not load. |
| None      | A 150 MB upload would be served as 150 MB.                  |

**Floor plans:**

| Option                                    | Why not, or why                                                                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Tiles drawn once by the worker**        | **Chosen.** The cost for the user is the same for every sheet, and it fits the budget.                                        |
| PDF.js in the browser with range requests | Fast for light sheets. For a dense sheet the time cannot be bounded, because the device draws it at every zoom step.          |
| The browser's own PDF reader only         | No control over speed, and it differs per browser. Kept as "Open original", and it is the only way until the tiles are built. |

## Consequences

- **New work**, in `docs/sprints/P2.md`:
  - Before the 12 January freeze: the header-only ticket, the headers and the sign-out call in P2-09; the scan with check-only limits in P2-08; the test, stage 1, in P2-36a.
  - When asked: repacking (P2-36b). The plan tiles (P2-36c), with P2-32: only for a project whose drawings are not in Forma.
  - The lane keeps its one day of slack.
- **Before P2-36b a GLB upload is limited to 15 MB** (4 MB for a level file), and a shell over 3 MB has no preview, so it misses "first visible" on site 4G. The check report warns. P2-36b is built when asked, so these are the standing limits of route B.
- **Before P2-36c the floor plan budgets do not apply.** A drawing is the original PDF in the browser's own reader.
- **New worker dependencies come only with P2-36b and P2-36c**, all permissive: glTF Transform (MIT), `draco3dgltf` (Apache-2.0), `meshoptimizer` (MIT, the simplifier only), `sharp` (Apache-2.0, with LGPL libvips as a separate library), `pdfjs-dist` (Apache-2.0), `@napi-rs/canvas` (MIT). `mupdf` (AGPL-3.0) is not used. Each is pinned at the newest version that is at least 7 days old at install, with no exclusions, and the same for everything it pulls in.
- **The worker reads untrusted model and drawing files.** The scan, the child process rules and a security review of P2-36b and P2-36c are the answer.
- **Hosting items for Ahmed (Q410):** HTTP/2 at the ingress; about 2 GiB of memory and a processor core for repacking and drawing, proposed as their own Container Apps job; roughly 100 to 200 GB of Blob storage for plans at 500 sites.
- **Contract changes.** In this change: the cache header, the header-only ticket and `no-store` on errors in `openapi-phase2.yaml` and `05` sections 9.6 and 12.4. Left to the tasks: the zod schemas (P2-09), two reject codes (P2-08), the sign-out route (P2-09), the timing route (P2-36a), `preview` and `optimise_failed` (P2-36b), `tiles`, the tile route and `render_failed` (P2-36c).
- **Every use of a cached file costs one short request.** On site 4G that is about one round trip per view with HTTP/2. The warm budgets include it.
- **Removing access works at the next use**, and within 30 seconds for plans (the scope memo). The bytes of a file a person already loaded still sit in that browser's cache on disk until sign-out clears it or the browser drops it. Accepted: a model is project information.
- **Old plan tiles are purged** 7 days after a newer version. They are derived files that can be drawn again, not synced rows, so hard rule 8 is not touched.
- **Route A1 speed stays partly outside our hands.** Esri builds and serves the layer. We give publishing rules and viewer rules, and we measure. Seven facts are not verified until the first real layer exists (`06` section 4.3).
- **The Autodesk viewer (route D) is decided in ADR 0025** (proposed 2026-12-23). It makes route D the default, route A1 optional and route B the fallback. The budgets and the test hold for any route. The cache rule holds for what our API serves, not for route D.

## To reverse

- **Tiles only, if the full run shows the warm "zoom or pan step" row missing on site 4G:** change plan tiles to `Cache-Control: private, max-age=600`. Ten minutes with no question, then a question again. Removed access then takes up to ten minutes to reach tiles already loaded. Model files and PDFs do not change. The same switch is used if the ingress cannot serve HTTP/2.
- **Repacking:** the texture resize and the preview are settings and can be switched off. The size limits are settings too.
- **Tiles:** a viewer can ignore them and open the PDF.
- **Not to be reversed:** the header-only ticket, `no-store` on errors, and the ban on `must-revalidate`, `public` and `s-maxage`.
