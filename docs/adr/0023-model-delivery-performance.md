# 0023 · Model and floor plan delivery: budgets, a repacking step in the worker, and a ticket that never sits in an address

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** Ahmed
- **Amends:** ADR 0018, decisions 7, 11 and 15 (what the worker does with a GLB file and a drawing, and how a GLB file is fetched). `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.6, 9.6, 11.5, 12.4 and 14 (V-13).
- **Details:** `docs/proposals/phase2/06-model-loading-performance.md`.

## Context

- Ahmed, 2026-12-23: "we want also to make sure that the models will work and read fast and we will not find it slow in loading".
- Users are on office networks and on site tablets with 4G or 5G in the UAE. The hosting is Azure UAE North. The demo runs on a laptop.
- ADR 0018 gave three ways for a picture to reach a browser: an ArcGIS building scene layer (route A1), a GLB file an admin uploads (route B), and a PDF drawing per level.
- The plan had no numbers for speed, and three weak points:
  - **V-13.** The GLB content route also took its 10-minute ticket as a query value, in case the ArcGIS SDK could not send a header. The address then changed every 10 minutes, so the browser could not keep the file.
  - **"Nexus only checks."** The worker checked a GLB file's header, size and hash and served it as uploaded. A file of several hundred MB would have been sent as it was.
  - **A PDF drawn in the browser.** A dense construction sheet is drawn again by the user's device at every zoom step. How long that takes depends on a drawing we do not control.
- Facts found on 2026-12-23 (sources in `06` section 11):
  - The ArcGIS Maps SDK for JavaScript lists Draco and KTX2 / Basis among the glTF features it reads. It does not list meshopt.
  - A glTF model loaded directly has no levels of detail in the SDK.
  - An SDK request interceptor may return the answer itself, so the request is never sent.
  - Azure Front Door does not cache an answer marked `private`, or a request with an `Authorization` header. Its only listed metro in the UAE is Dubai, where the origin is.

## Decision

1. **Loading speed has budgets, and they are acceptance criteria.** `06` section 2 sets them at the 75th and 95th percentile for two fixed profiles (office broadband, and a slow site 4G profile on a mid-range tablet). The headline numbers: a model is first visible within 3 s (office) and 6 s (site); a floor plan within 1 s and 2.5 s. The first picture of anything needs at most 3 MB.
2. **The worker repacks an uploaded GLB file before it can be published.** The `bim-check` job cleans the file, resizes its textures, compresses its meshes with Draco, and may add a small preview copy. It refuses a file over fixed limits and writes a size report into `check_report`. The uploaded file is never served.
   - This amends "Nexus only checks" (ADR 0018, `05` section 7.2). It does **not** amend "Nexus makes no GLB files": the worker still converts nothing from Revit, IFC or DWG.
   - The full file is never simplified. Only the preview is, and the viewer replaces it with the full file.
   - The pipeline runs in a child process with memory and time limits and no network.
3. **Draco, not meshopt.** The SDK reads one and not the other.
4. **The worker draws each floor plan page once into WebP tiles.** A plan is `ready` when its tiles exist. The original PDF is still stored and can be opened or downloaded. This amends ADR 0018 decision 11 ("Nexus shows it in a drawing panel"): the panel shows tiles, and the PDF is the original behind them.
5. **A GLB file has a stable address with its version in it, and the ticket travels only in the `Authorization` header.** The viewer wrapper downloads the file itself and hands the bytes to the SDK. The content route no longer takes a ticket as a query value. This resolves V-13 and answers Q366.
6. **Content answers are `private, immutable`, with a strong ETag, byte ranges and a known length.** A GLB file may have a stored Brotli copy when that saves at least 5%. A PDF and a tile are never compressed in transit. Nothing is compressed per request.
7. **The browser's own HTTP cache is the cache.** No IndexedDB or Cache API until measurements ask for it.
8. **No CDN and no Front Door for model content now.** It is a proposal for Ahmed (Q406), with the recommendation "no".
9. **Speed is measured.** A repeatable test with made-up files runs small in CI and in full on demand. The web app sends timing marks through the API, with no user data.

## Options considered

**How a GLB file is fetched (V-13):**

| Option                                                              | Cache                                 | Security                                                                                           | Decision   |
| ------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------- |
| Ticket in the address                                               | Lost every 10 minutes                 | The ticket reaches history, logs and proxies                                                       | Refused    |
| A signed address that holds for a day                               | Lost every day                        | A longer-lived secret in an address                                                                | Refused    |
| A cookie for the content path                                       | Works                                 | The API has no cookies. It needs the web app and the API on one site, which is a hosting decision. | Refused    |
| A link straight to Blob storage                                     | Lost: the signature is in the address | Storage would need a public endpoint                                                               | Refused    |
| An unguessable address with no check                                | Works                                 | Access can never be taken away                                                                     | Refused    |
| **A stable address, the ticket in a header, the wrapper downloads** | **Works**                             | **The ticket is never in an address. Every server request is checked.**                            | **Chosen** |

**Mesh compression:**

| Option    | Why not, or why                                             |
| --------- | ----------------------------------------------------------- |
| **Draco** | **Chosen.** Listed by the SDK. I3S uses it too.             |
| Meshopt   | Not listed by the SDK. A file that needs it would not load. |
| None      | A 150 MB upload would be served as 150 MB.                  |

**Floor plans:**

| Option                                    | Why not, or why                                                                                                      |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Tiles drawn once by the worker**        | **Chosen.** The cost for the user is the same for every sheet, and it fits the budget.                               |
| PDF.js in the browser with range requests | Fast for light sheets. For a dense sheet the time cannot be bounded, because the device draws it at every zoom step. |
| The browser's own PDF reader only         | No control over speed, and it differs per browser. Kept as "Open original".                                          |

## Consequences

- **New work:** task P2-36 in `docs/sprints/P2.md`, in three parts. Two are before the 12 January freeze (measurement, the GLB pipeline). The plan tiles start on 18 January, or earlier if Forma access arrives.
- **The lane's last day of slack is used.** If anything slips, P2-29 moves after the demo first, as the plan already says.
- **New worker dependencies**, all permissive: glTF Transform (MIT), `draco3dgltf` (Apache-2.0), `meshoptimizer` (MIT, the simplifier only), `sharp` (Apache-2.0, with LGPL libvips as a separate library), `pdfjs-dist` (Apache-2.0), `@napi-rs/canvas` (MIT). `mupdf` (AGPL-3.0) is not used.
- **The worker now reads untrusted model and drawing files with real parsers.** The child process, the limits and a security review of P2-36 are the answer.
- **The worker needs about 2 GiB of memory for a 200 MB upload.** A hosting item for Ahmed (Q410).
- **Contract changes**, made by P2-36: three model reject codes (`unsupported_feature`, `too_complex`, `optimise_failed`), one plan reject code (`render_failed`), `sizeBytes` and `preview` on a model part, `tiles` on a floor plan, a tile route, `POST /v1/client-timings`, and the query ticket removed.
- **`bim.max_file_bytes` goes from 500 MB to 200 MB.** A larger model is a building and goes through route A1.
- **A file already in a browser's cache stays there** after access is removed, until the browser drops it. Every new download is still checked. On a shared tablet with one browser profile, a second person with developer tools could read it. Accepted: a model is project information, and a shared profile also shares the sign-in.
- **Route A1 speed stays partly outside our hands.** Esri builds and serves the layer. We give publishing rules and viewer rules, and we measure. Seven facts are not verified until the first real layer exists (`06` section 4.3).
- **To reverse:** the texture resize and the preview are settings and can be switched off. The size limits are settings too. A viewer can ignore the tiles and show the PDF. The header-only ticket should not be reversed.
