# Model route bake-off (P2-60)

- **Status:** the harness is built and route B is measured in CI. **Route A is built and not yet run** (no APS credentials existed). **No decision yet:** the decision run is Ahmed's, on his laptop, with both routes (section 7).
- **Date:** 2026-12-28
- **Why:** Ahmed, 2026-12-28: "we will implement the two ways of showing models and will test them and the faster one will be chosen."
- **Code:** `tools/model-bench/` (`@nexus/model-bench`), a developer tool that is never deployed. Its commands are in `tools/model-bench/README.md`.
- **Decisions in force until the run is read:** ADR 0025 (the Autodesk viewer) and ADR 0026 (automation first). This document changes neither.

## 1. The two routes

| | Route A | Route B |
|---|---|---|
| What the browser shows | SVF2, made by Autodesk from the model, streamed from Autodesk | A Fragments file, made once by us from an IFC file, served by us |
| Viewer | Autodesk viewer 7, loaded from Autodesk's address | Our own, built with That Open Engine (`@thatopen/components` 3.6.1, `@thatopen/fragments` 3.6.2, `web-ifc` 0.0.81, three.js r187) |
| One-time step | Autodesk converts (in the product: Forma does it by itself, with no call from Nexus) | `IfcImporter` converts the IFC, in Node |
| Model bytes | Stay at Autodesk | Stored and served by Nexus |
| Needs for every model version | Nothing | An IFC export of the model (Q558) |

What the product needs from either: a building that opens fast on a laptop and on a mid-range phone or tablet; a floor list from the model's storeys; a floor cut (pick a floor, everything above lifts away and fades, the floor is seen from above); a click on an element for its properties.

## 2. What was built

One bench page, two viewers, the same controls (`tools/model-bench/web/`):

- **the floor list**, from the model's storeys, with each storey's elevation in metres and its element count, as the file reports them;
- **the floor cut with lift-out**; **"Show all"**; **a click for properties**;
- three `performance.mark`s from each viewer: `bench:geometry-first-visible`, `bench:model-loaded`, `bench:floor-cut-done`.

**Route B** (`route-b.ts`): the storeys and their elements come from the Classifier (`byIfcBuildingStorey`); the cut is one clipping plane; the storeys above are lifted and faded as a temporary second model (`getSubsetBuffer`), because a Fragments model moves as a whole. Properties come from `getItemsData` with the element's property sets.

**Route A** (`route-a.ts`): the floor list is the same `storeys.json` when the bench converted the model from an IFC, and the cut is a cut plane at the same height. A conversion from IFC carries no Autodesk level data, so `Autodesk.AEC.LevelsExtension` finds no levels in it; for a URN that has level data (a Revit model in Forma) the page takes the levels from that extension instead. The storeys above are lifted by moving their fragments and then hidden.

**The pipelines:**

- `convert`: IFC to `model.frag`, `storeys.json` and `convert.json` (time, peak memory, sizes). **It runs in Node**, not in a browser: `IfcImporter` supports it.
- `aps:prepare`: a 2-legged token, a transient bucket, the upload, **one** SVF2 conversion, the manifest poll; it prints only the URN. A file that Autodesk has already converted is not uploaded or converted again. This is the only code in the repository with an Autodesk write scope (ADR 0025 decision 2; P2-41a allows a dev-only script). A unit test checks that the write scopes are in that one file and that nothing deployed depends on the bench.
- A local token route for the viewer (`/api/aps/token`, scope `viewables:read` only), on 127.0.0.1, refused for any other host name or another site's page.

## 3. The method

For each model × route × profile, `bench` does **5 cold runs and 5 warm runs** and reports the **median and the 95th percentile** (with five runs, the 95th percentile is the slowest run).

- **Cold:** a new browser context for every run: an empty HTTP cache and empty storage, as on a first visit.
- **Warm:** one context; a first load fills the caches and is not counted; then five loads.
- **Profiles:**
  - **laptop:** no throttle, 1366 × 768;
  - **mid phone:** the page's main thread 4× slower (DevTools CPU throttling), the network at 9 Mbit/s down, 3 Mbit/s up and 150 ms round trip, 412 × 915.
- **The slow network is a local proxy, not DevTools throttling.** DevTools throttling does not cover a page's workers, and the Autodesk viewer downloads in workers and over a WebSocket. Through the proxy, every byte of both routes passes one shared rate limit and the same delay.

**One run:** open the page; wait for the viewer to say the model is loaded; read the marks, the bytes and the heap; cut the bench floor (the fullest storey that has a storey above it); show all; turn the camera once around the model in 5 s.

| Metric | How it is taken |
|---|---|
| Time to first visible geometry | The viewer's mark, in ms from the start of the navigation. Route B: the first Fragments tile is in the scene, plus two frames. Route A: the first of the viewer's signals, plus two frames (Q553). |
| Time to model loaded | Route B: the model is idle and its tile count has not changed for 12 frames (the time is the start of that quiet period). Route A: `GEOMETRY_LOADED_EVENT` and a complete frame. |
| Floor-cut latency | From the click to the cut on screen. It includes the lift animation (600 ms, the same for both); "viewer work" is the same without those 600 ms. |
| Bytes transferred | Every request until "model loaded", as sent (compressed), from the DevTools protocol, WebSocket frames included. Split into **model** (route B: `model.frag` and `storeys.json`; route A: everything Autodesk serves that is not the viewer) and **viewer code**. |
| JS heap after load | After a forced garbage collection: the page, and the page's workers (each worker is asked through the DevTools protocol; both viewers keep most of a model in workers). GPU memory and memory outside the JS heap are not in it. |
| FPS | Frames drawn during a scripted 5 s orbit, and the 95th percentile frame time. |
| Conversion (route B only) | The `IfcImporter` call in Node: time, peak resident memory, IFC size in, Fragments size out. |

**Route B is served the way a deployed page would be:** built and minified, text compressed with Brotli, hashed files and the versioned model address cached for good. The Fragments file is already compressed by the importer.

## 4. Fairness notes

1. **The same IFC file feeds both routes.** For route A, Autodesk converts that IFC to SVF2.
2. **That is not what the product would do for route A.** In the product, Forma converts the **Revit** model. That result can differ in size, and it has level data, which a conversion from IFC has not. **A native Revit to SVF2 run is added when Forma access exists (Q357):** `aps:prepare --urn <Forma URN> --id <id>` and the same `bench` (Q555).
3. **The region matters for route A.** The bench converts in the US region unless `--region EMEA` is given. Run it in the region of Innovo's Forma hub (Q550).
4. **Route A's one-time conversion is Autodesk's time and is not a Nexus cost**; it is printed by `aps:prepare` but is not in the table. Route B's conversion is our worker's time and memory, so it is.
5. **The floor cut is the same rule for both** (one function, `cut.ts`, Q551), with one difference that cannot be removed: the Autodesk viewer cannot fade single elements, so route A lifts and hides (Q552).
6. **"First geometry" is each viewer's own signal** (Q553). Both add two frames.
7. **The mid phone profile slows only the main thread.** Workers run at full speed in both routes (Q554). A real phone is slower than this profile.
8. **FPS in a headless browser or in CI is drawn in software.** It compares only within one machine and one run. On the laptop, use `--headed` so the real GPU draws; the result file records the WebGL renderer, so a software run cannot be mistaken for a GPU run.
9. **Route B's viewer code is counted as it is today:** all of `@thatopen/components`, of which the page uses a small part. A product viewer built on `@thatopen/fragments` and three.js alone would send less code. Route A's viewer code is whatever Autodesk sends.
10. **Route A opens with a token call to Autodesk** behind the bench's token route; the first cold run pays it, and later runs reuse the token, as the product's cached token would (P2-38).
11. **What the numbers do not show:** route B needs an IFC for every model version, storage for the model, and a conversion job; route A needs none of them. The 2D floor plans of ADR 0025 exist only in route A. These are in Q558 and belong in the decision next to the times.

## 5. The sample models and their licences

Checked on 2026-12-28. Each file is pinned to a commit and a SHA-256 (`tools/model-bench/src/lib/samples.ts`); a download that differs is refused. No model file is committed.

| Id | File | Size | What it is | Licence | Credit |
|---|---|---|---|---|---|
| `duplex-a` | `Duplex_A_20110907.ifc` | 2.38 MB | A two-storey duplex with a foundation and a roof level (4 storeys), architecture. IFC2x3. The CI smoke model. | CC BY 4.0 | BSI (2020) "Duplex Apartment Test Files," buildingSMART International |
| `clinic-architectural` | `Clinic_Architectural.ifc` | 13.0 MB | A two-storey clinic, a real building with its information redacted, architecture. IFC2x3. | CC BY 4.0 | BSI (2020) "Medical-Dental Test Files," buildingSMART International |
| `clinic-plumbing` | `Clinic_Plumbing.ifc` | 55.8 MB | The same clinic, the plumbing model. The large file. IFC2x3. | CC BY 4.0 | BSI (2020) "Medical-Dental Test Files," buildingSMART International |

Source: `github.com/buildingsmart-community/Community-Sample-Test-Files`, folders "Duplex Apartment" and "Medical-Dental Clinic", whose READMEs give the licence and the credit line.

**Looked at and not used:** the Schependomlaan data set (about 50 MB, a whole apartment block): its README allows "scientific and academic purposes" only. That Open's tutorial files and the IfcOpenShell test files: their repositories have a code licence (MIT, LGPL) and say nothing about the models.

**So the only sample over 50 MB is pipes, not a building's architecture, and no sample is a tower.** The samples prove the harness. The decision needs a real Innovo building (Q556). Any local IFC works: every command takes a path. Ahmed's small test file `Project1.ifc` (23 kB, 2 storeys) converts and opens.

## 6. The numbers so far

Route B only, from the CI job `model-bench / measure` of 2026-12-28 (run 2026-12-28 06:05 UTC): Intel(R) Xeon(R) 6975P-C, 4 cores, 15 GB, Linux, Node v22.24.0, Chromium 156.0.8078.4 headless. **WebGL was drawn in software** (`SwiftShader`), because the runner has no GPU. 60 runs, none failed.

### 6.1 The one-time conversion (IFC to Fragments, `IfcImporter` in Node, one process per model)

| Model | IFC in | Fragments out | Out / in | Conversion | Floor list | Peak memory |
|---|---|---|---|---|---|---|
| `duplex-a` | 2.27 MB | 243 kB | 10.4 % | 716 ms | 28 ms | 249.04 MB |
| `clinic-architectural` | 12.40 MB | 1.45 MB | 11.7 % | 2224 ms | 101 ms | 345.84 MB |
| `clinic-plumbing` | 53.25 MB | 5.39 MB | 10.1 % | 7076 ms | 401 ms | 680.04 MB |

### 6.2 Opening and using the model (median / 95th percentile of 5 runs)

| Model | Profile | Cache | First geometry | Model loaded | Floor cut, viewer work | Bytes, model | Bytes, viewer code | JS heap, page | JS heap, workers | Orbit FPS (software) |
|---|---|---|---|---|---|---|---|---|---|---|
| `duplex-a` | laptop | cold | 429 ms / 660 ms | 548 ms / 745 ms | 1272 ms / 1322 ms | 244 kB | 480 kB | 8.31 MB | 3.34 MB | 28.1 / 28.4 |
| `duplex-a` | laptop | warm | 428 ms / 443 ms | 554 ms / 570 ms | 1291 ms / 1338 ms | 0 kB | 0 kB | 8.30 MB | 3.34 MB | 27.9 / 28.6 |
| `duplex-a` | mid-phone | cold | 2014 ms / 2021 ms | 2091 ms / 2098 ms | 548 ms / 607 ms | 244 kB | 480 kB | 8.20 MB | 3.34 MB | 32.0 / 32.2 |
| `duplex-a` | mid-phone | warm | 890 ms / 952 ms | 972 ms / 1017 ms | 553 ms / 559 ms | 0 kB | 0 kB | 8.20 MB | 3.34 MB | 31.9 / 32.2 |
| `clinic-architectural` | laptop | cold | 621 ms / 652 ms | 713 ms / 734 ms | 974 ms / 1030 ms | 1.46 MB | 480 kB | 8.30 MB | 7.94 MB | 9.9 / 10.4 |
| `clinic-architectural` | laptop | warm | 611 ms / 642 ms | 692 ms / 711 ms | 853 ms / 997 ms | 0 kB | 0 kB | 8.31 MB | 7.94 MB | 9.9 / 10.4 |
| `clinic-architectural` | mid-phone | cold | 3258 ms / 3299 ms | 3359 ms / 3402 ms | 1168 ms / 1224 ms | 1.46 MB | 480 kB | 8.31 MB | 7.88 MB | 9.7 / 9.8 |
| `clinic-architectural` | mid-phone | warm | 1004 ms / 1046 ms | 1142 ms / 1190 ms | 1204 ms / 1320 ms | 0 kB | 0 kB | 8.32 MB | 7.87 MB | 9.6 / 9.9 |
| `clinic-plumbing` | laptop | cold | 900 ms / 930 ms | 923 ms / 938 ms | 1151 ms / 1225 ms | 5.40 MB | 480 kB | 7.91 MB | 15.87 MB | 9.0 / 9.4 |
| `clinic-plumbing` | laptop | warm | 892 ms / 918 ms | 917 ms / 936 ms | 1152 ms / 1293 ms | 0 kB | 0 kB | 7.92 MB | 15.86 MB | 9.1 / 9.4 |
| `clinic-plumbing` | mid-phone | cold | 7264 ms / 7346 ms | 7364 ms / 7398 ms | 1244 ms / 1347 ms | 5.40 MB | 480 kB | 7.89 MB | 15.50 MB | 9.3 / 9.6 |
| `clinic-plumbing` | mid-phone | warm | 1366 ms / 1401 ms | 1390 ms / 1412 ms | 1198 ms / 1248 ms | 0 kB | 0 kB | 7.89 MB | 15.49 MB | 9.4 / 9.6 |

The floor that was cut: `duplex-a`: storey 1, 80 elements lifted; `clinic-architectural`: storey 1, 673 elements lifted; `clinic-plumbing`: storey 1, 1397 elements lifted.

Sizes are in binary units (1 MB = 1,048,576 bytes). A warm run's 0 kB is measured: the model and the code came from the browser's cache.

### 6.3 What these numbers say, and what they do not

- **They are route B alone. Nothing here compares the routes.** Route A has no number yet.
- **The Fragments file is about a tenth of the IFC** (10 to 12 %), and it holds the geometry and the properties.
- **The conversion is short and needs little memory at these sizes:** 7 s and 680 MB for the 53 MB file, on a 4-core CI machine. Memory grows more slowly than the file. How this scales to a tower of several hundred MB is not measured.
- **On the slow network the download is nearly the whole time to open.** 5.4 MB at 9 Mbit/s is about 5 s of the 7.4 s for `clinic-plumbing`; the 480 kB of viewer code is about half a second of every cold load. From the cache, the same model opens in 1.4 s.
- **First geometry and "loaded" are close together.** The page fetches the whole Fragments file before it shows anything, so nothing appears while it downloads. A streaming viewer may show a first picture earlier on a slow link; that is exactly what the decision run must compare (Q557 puts first geometry second for this reason).
- **The floor cut costs about 0.5 to 1.3 s of viewer work on top of the 600 ms lift,** most of it making and showing the temporary model that is lifted. Without the lift (`--anim 0`) the cut is only a clipping plane and a visibility change. In CI this work is bound by software drawing, which is why the smaller phone viewport is sometimes faster than the "laptop": **these cut times and every frame rate here say nothing about a real GPU.**
- **Memory:** the model lives in the viewer's workers (3 to 16 MB of JS heap here), not in the page (8 MB, constant). GPU memory is not measured.
- **The "loaded" mark is not early:** the number of drawn tiles is the same at "loaded" and after the storeys were read, in all 60 runs.

### 6.4 Route A

Not measured. `aps:prepare` passes its tests against a fake Autodesk (the token, the bucket, the signed upload, one job, the manifest, the regions, no secret in any error). The viewer page has never met Autodesk (Q559).

## 7. The decision run (Ahmed, on the laptop)

Close other heavy programs first: the bench refuses to start with less than 3 GB of free memory. All commands from the repository root, in PowerShell.

**Once:**

```powershell
pnpm install
pnpm --filter @nexus/model-bench exec playwright install chromium
```

**1. The model.** A real Innovo building as an IFC export (best), or the samples:

```powershell
pnpm --filter @nexus/model-bench models:fetch
pnpm --filter @nexus/model-bench convert clinic-architectural
# a real building:
pnpm --filter @nexus/model-bench convert "C:\path\to\Building.ifc" --id tower-a
```

**2. Route A, once per model.** The APS application's values go into the terminal session only, never into a file:

```powershell
$env:APS_CLIENT_ID = '<client id>'; $env:APS_CLIENT_SECRET = '<client secret>'
pnpm --filter @nexus/model-bench aps:prepare clinic-architectural
pnpm --filter @nexus/model-bench aps:prepare "C:\path\to\Building.ifc" --id tower-a
```

This uploads the file to a transient bucket of the APS application (Autodesk deletes the file after 24 hours) and starts one SVF2 conversion per file. Add `--region EMEA` if Innovo's hub is in Europe (Q550). For a model that is already in Forma: `aps:prepare --urn <urn> --id tower-a-forma`.

**3. Look at both** (the same terminal, so the credentials are there): `pnpm --filter @nexus/model-bench serve`, then http://localhost:8790. Check that both routes show the building, cut a floor and show properties. **Route A has never run against Autodesk (Q559): if it fails here, stop and send the message on the page; the run below does not count until it works.**

**4. Measure:**

```powershell
pnpm --filter @nexus/model-bench bench --headed --label decision
```

It takes both routes, both profiles, 5 cold and 5 warm runs for every converted model, and writes `tools/model-bench/out/results/decision.md` and `.json`. `--headed` opens a browser window so the laptop's GPU draws the frames; do not use the laptop while it runs. `--models tower-a` limits it to one model.

**5. Read it** with the order of Q557: model loaded on the mid phone, cold; first geometry on the mid phone, cold; the floor cut; bytes; then the laptop numbers. Then Q558: what route B costs outside the numbers.

**6. Before the final word:** one look at both routes on a real phone or tablet (Q554), and route A again on the Forma URN of the same building when Forma access exists (Q555).

## 8. Open questions

Q550 (region), Q551 (the cut height), Q552 (no fade in route A), Q553 (first geometry), Q554 (the phone profile), Q555 (IFC against Revit for route A), Q556 (the samples), Q557 (what "faster" means), Q558 (what route B needs: an IFC per version, storage, a conversion job), Q559 (route A is not verified). All in `docs/open-questions.md`.
