# Model route bake-off (P2-60)

- **Status:** the harness is built, reviewed (PR #25) and reworked after the review (section 2.1). Route B is measured in CI. **Route A is built and not yet run** (no APS credentials existed). **No decision yet:** the decision run is Ahmed's, on his laptop, with both routes, **followed by a required look on a real phone or tablet** (section 8).
- **Date:** 2026-12-28 (reworked the same day after the review; the independent re-check's fixes and new CI numbers on 2026-12-29, section 2.2)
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

- `convert`: IFC to `model.frag`, `storeys.json` and `convert.json` (time, peak memory, sizes, SHA-256). **It runs in Node**, not in a browser: `IfcImporter` supports it. **The same file gives the same bytes:** the importer would give each conversion a random model id, so the bench makes the id from the SHA-256 of the IFC file; a test converts a file twice and compares the hashes. **The model's version is the SHA-256 of the Fragments file**, not the time it was written, so a cached copy in a browser can be kept for good and is never an older conversion.
- **In production, this conversion is a job process of its own, one per model version, never code inside the poll worker.** A conversion holds the whole file and several times its size in memory for seconds to minutes (section 6.1). The worker's 60 second DATOMS poll and its leader lock must not wait for that or die with it. The bench does the same: one `convert` command, one process, one file.
- `aps:prepare`: a 2-legged token, a transient bucket, the upload, **one** SVF2 conversion, the manifest poll; it prints only the URN. A file that Autodesk has already converted is not uploaded or converted again. This is the only code in the repository with an Autodesk write scope (ADR 0025 decision 2; P2-41a allows a dev-only script).
- `aps:ifc-export`: the RVT to IFC spike of section 7. Built and tested against a fake Autodesk; **not run**.
- A local token route for the viewer (`/api/aps/token`, scope `viewables:read` only), on 127.0.0.1, refused for any other host name or another site's page.

### 2.1 What the review changed

The review of PR #25 found the first version fair enough to integrate and not fair enough to decide on. All of its points were done before any decision run counts.

**So the measurement is the same for both routes:**

| | Before | Now |
|---|---|---|
| First geometry, drawn, the cut | Each viewer's own signal | **Read from the screen** by the runner, the same code for both (section 3.1). The viewers' signals are kept beside it. |
| Bytes | Counted by DevTools on the page, which misses what workers load | **Counted at the proxy, per host**, for both routes and both profiles |
| The laptop's network | None: route B's files came from the same machine at no cost | **Shaped: 50 Mbit/s down, 20 up, 25 ms** |
| The bench's own server | Plain HTTP | **HTTPS and HTTP/2**, as Autodesk's hosts, with a certificate made at start and never written |
| The floor cut that counts | With a 600 ms lift animation, which the two viewers do differently | **No animation (clip and hide)**. The cut with the lift is a second number. |
| Which floor | Each route's own default | **`--floor`, the same storey on both** |
| Order of the runs | All runs of one route, then the other | **The routes take turns**; a new browser for every cold run; compression and the token done before the first run; **10 runs** |
| Memory | The JavaScript heap | Also the **buffers** (where geometry lives) and the **renderer and GPU processes** |
| Quality settings | Each viewer's defaults | **Set alike where the viewers allow it**, and written into every result; progressive drawing off while the orbit is counted |
| How Autodesk converts the IFC | Autodesk's default (`legacy`) | **Named and recorded** (`v4`, the one Autodesk recommends; `--conversion-method`) |
| CPU slowdown of workers | Not looked at | **Tried and checked with a busy loop. Chromium refuses it** (section 4, note 7). The real-device look is now a required step. |

**So route B fails loudly instead of showing a wrong picture:** the height offset of the scene is checked against the lowest storey's own geometry; a floor cut that lifted nothing where the file has elements above is an error; a storey whose `Elevation` and placement disagree is listed at conversion (tested on a millimetre file); the lift checks that it fades no material of the building itself.

**So route A's one-time step survives a real building:** signed upload addresses are asked for 25 parts at a time (files over 500 MB); every call has a time limit; a token that ended is asked for again on 401; a conversion after a failed one is forced (`x-ads-force`); the viewer code reads a box's size and centre in the old three.js that Autodesk ships; a token that cannot be had ends the load with an error instead of waiting for ever.

**So the bench cannot leak or spread:** the APS credentials are read once and removed from the process's environment, and the browser is started without them; `tools` is in `.dockerignore`; **the bench is outside the pnpm workspace, with its own lockfile**, so no install of the product resolves it; a test fails if anything in `apps/` or `packages/` imports the bench or if its name appears anywhere in `apps/`, `packages/`, `db/`, `infra/`, a Dockerfile or another workflow; the measurement job in CI runs only for pull requests of this repository.

### 2.2 What the independent re-check changed (2026-12-29)

The re-check of PR #25 found one measurement artefact and three unfairnesses, all fixed before any number of section 6 was taken again:

| Finding | Before | Now |
|---|---|---|
| **H1, the phone layout moved the viewer** | At 412 px the floor list sits above the viewer. When it was filled in after the load, it grew, the viewer area shrank and moved, the canvas was drawn again, and the runner still read the old place: the mid phone's "drawn" landed 64 to 486 ms after "floors-ready" for that reason alone. | A measured run fixes the rows of the floor list and the properties, so the viewer area never moves. The page logs every size of the viewer area; **a run in which it changed after the runner read it is left out of the medians and counted in the report.** The CI smoke check has a mid-phone cold run for this. |
| **H2, route A framed late** | Route A set its camera after `GEOMETRY_LOADED`, route B before its first tile. | Route A frames from the model's box when `loadDocumentNode` resolves, before the geometry streams, and loads the model with `preserveView`, so the viewer sets no camera of its own. **A run in which it still had to frame again after the load is left out of the medians and counted**, like a moved viewer area, and the CI smoke check fails on it (re-check 2, L1; Q559 item 14). |
| **M1, the origin's distance** | Route B's files came from the laptop with only the profile's delay; route A's crossed the real internet to Autodesk on top of it. | Route B's origin gets **20 ms more round trip** at the proxy (`--origin-rtt`, an estimate of Azure UAE North, Q550), and a session that runs route A records the real round trip and download rate to Autodesk. Section 4, note 11. |
| **L4, the recording's cost** | The report said it cost both routes the same. | It does not: the report now gives the frames recorded per second of every run (section 4, note 12). |

Also: the bench's workflow keeps no token after checkout, audits the bench's lockfile (high and critical advisories fail) and runs the bench's own lint; the proxy stops a closed connection from taking from the shared budget and empties its rate limits between runs.

## 3. The method

For each model × route × profile, `bench` does **10 cold runs and 10 warm runs** and reports the **median and the 95th percentile** (with ten runs, the 95th percentile is the slowest run).

- **Cold:** a **new browser** for every run: nothing is cached anywhere (HTTP cache, compiled code, the viewer's own storage, the GPU's shader cache), as on a first visit.
- **Warm:** one browser, one context per route; a first load fills the caches and is not counted; then ten loads.
- **The routes take turns:** run 1 is A then B, run 2 is B then A, and so on. A machine that warms up or gets busy during a session hurts both alike.
- **Before the first run:** the server compresses its text files, and the viewer token is asked for. No measured run pays for either.
- **Profiles:**
  - **laptop:** the CPU as it is; the network at **50 Mbit/s down, 20 up, 25 ms round trip**; 1366 × 768;
  - **mid phone:** the page's main thread 4× slower (DevTools CPU throttling); the network at 9 Mbit/s down, 3 up, 150 ms round trip; 412 × 915, with the page's layout fixed so the viewer area never moves (2.2, H1).
- **The origin is not this machine in the product.** Route B's files come from the bench's server on the laptop; the proxy adds **20 ms of round trip** to every connection to it, on top of the profile (`--origin-rtt`). Section 4, note 11.
- **The network is a local proxy, for every profile.** DevTools throttling does not cover a page's workers, and the Autodesk viewer downloads in workers and over a WebSocket. Through the proxy, every byte of both routes passes one shared rate limit and the same delay, **and is counted there, per host**.
- **The bench's server speaks HTTPS and HTTP/2**, with a certificate it makes in memory when it starts. The browser of a run is told to trust that one key. Route B pays for TLS and gets one multiplexed connection, as route A does.

**One run:** open the page while the browser's frames are recorded; wait until the viewer says the model is loaded and the picture has stopped changing; read the screen times, the bytes at the proxy and the memory; cut the floor with no animation and time it from the screen; show all; cut again with the lift (the second number); show all; turn the camera once around the model in 5 s.

### 3.1 The pixel check

The runner records the browser's own frames of the page (the DevTools screencast, about 30 frames a second, 480 pixels on the long side) and reads the pixels of the viewer area. Both viewers and the empty page use the same background colour.

- **First geometry:** the first frame in which **more than 2 % of the viewer area is not the background**.
- **Drawn:** the last frame that still changed. After it the picture stayed the same for the settle time (1 s on the laptop, 2 s on the mid phone).
- **The floor cut:** from the click to the last frame that changed after it.

A frame of a page that has not painted yet (white) is not counted, and the frame count and every oddity (no empty frame seen before the model, a picture that never settled) are written into the result. Times from the screen are good to about 33 ms, one recorded frame. Two things keep the recording honest, and both were found the hard way in CI:

- **A heartbeat.** The browser only makes a frame when the page changed, and a viewer that draws once and then rests can leave the recorder without the final picture. During a run, two pixels in the corner of the header (outside the viewer area) change 20 times a second, so there is always a next frame.
- **A flush.** When a viewer draws a heavy picture without a pause (seen in software drawing, on the larger samples, after a floor cut), the browser holds the recorded frames back. They are not lost and they keep their own times: they arrive when a screenshot is asked for. So when the newest frame is older than 0.4 s, the runner asks for a screenshot. "Quiet" is judged by the frames' own times only: a frame that arrives late proves nothing about now. The result says how often this happened. The CI check runs on a small and a larger sample for this reason.

### 3.2 The metrics

| Metric | How it is taken |
|---|---|
| **Time to first geometry** | From the screen (3.1), in ms from the start of the navigation. Second opinion: the viewer's own mark. |
| **Time to model drawn** | From the screen (3.1). Second opinion: the viewer's "loaded" (route B: the model is idle and its tile count has not changed for 12 frames; route A: `GEOMETRY_LOADED_EVENT` and a complete frame). |
| **Floor-cut latency** | From the screen (3.1), **with no animation**: the storeys above are hidden, the cut plane is set, the camera goes above the floor. Second opinion: the viewer's own signal. Second number: the same cut with the 600 ms lift, and its "viewer work" without those 600 ms. |
| **Bytes transferred** | At the proxy, until the model was drawn: all hosts, down and up, as they crossed the link (TLS and HTTP framing included). The result lists the bytes per host. Second opinion: what DevTools saw on the page, split into model and viewer code. |
| **Memory after load** | After a forced garbage collection: the JavaScript heap and the buffers (ArrayBuffers) of the page and of its workers; and the resident memory of the browser's renderer processes and of its GPU process, as the operating system reports it. |
| **FPS** | Frames drawn during a scripted 5 s orbit, and the 95th percentile frame time. Every counted frame is a complete picture: route A's progressive drawing is off for the orbit. |
| **Conversion (route B only)** | The `IfcImporter` call in Node: time, peak resident memory, IFC size in, Fragments size out, SHA-256. |

**Route B is served the way a deployed page would be:** built and minified, text compressed with Brotli, hashed files and the versioned model address cached for good, over HTTPS and HTTP/2. The Fragments file is already compressed by the importer.

## 4. Fairness notes

1. **The same IFC file feeds both routes.** For route A, Autodesk converts that IFC to SVF2, **with the IFC loader named**: `v4` unless `--conversion-method` says otherwise. Autodesk's own default is `legacy` (its Navisworks loader) and it recommends `v4`; the loaders give different trees, names and geometry, so the bench never leaves it to the default, and the result says which one made the model. Each loader gets its own URN. Which loader is right to compare is Q562.
2. **That is not what the product would do for route A.** In the product, Forma converts the **Revit** model. That result can differ in size, and it has level data, which a conversion from IFC has not. **A native Revit to SVF2 run is added when Forma access exists (Q357):** `aps:prepare --urn <Forma URN> --id <id>` and the same `bench` (Q555). For such a URN the result says the loader is not known.
3. **The region matters for route A.** The bench converts in the US region unless `--region EMEA` is given. Run it in the region of Innovo's Forma hub (Q550).
4. **Route A's one-time conversion is Autodesk's time and is not a Nexus cost**; it is printed by `aps:prepare` but is not in the table. Route B's conversion is our job's time and memory, so it is. What route B needs before that conversion can run at all is section 7.
5. **The floor cut is the same rule for both** (`cut.ts`, Q551), **and the cut that counts has no animation**, so both viewers do the same thing: hide the storeys above, set one cut plane, move the camera. The lift is a second number, because the viewers cannot do it alike: the Autodesk viewer cannot fade single elements, so route A lifts and hides while route B lifts and fades (Q552).
6. **First geometry, drawn and the cut are read from the screen by one piece of code** (section 3.1). Each viewer's own signal is kept as a second opinion. Where the two disagree, the screen is right: a signal can fire before the frame is shown.
7. **The mid phone profile slows only the page's main thread, and this is now a measured fact, not a guess.** The runner asks Chromium to slow each worker as well and checks the result with a busy loop, the same arithmetic timed on the page and in a worker, with and without the slowdown. In CI (Chromium 156) the page ran 4.2× slower and **the worker 1.0× slower: Chromium answers "Operation is only supported for pages, not workers".** Every result file carries this check, and the report says in bold when the workers were not slowed. Both viewers do much of their work in workers, so the phone numbers flatter whichever does more there. **This is why a look at both routes on a real phone or tablet is a required step (section 8, step 7), not an option** (Q554, Q563).
8. **FPS in a headless browser or in CI is drawn in software.** It compares only within one machine and one run. On the laptop, use `--headed` so the real GPU draws; the result file records the WebGL renderer, so a software run cannot be mistaken for a GPU run.
9. **The quality settings are set alike where the viewers allow it, and written into every result:** the same background, antialiasing on, device pixel ratio 1, no shadows (route A: no ambient shadows, no ground shadow or reflection), no edge lines, no ghosting, and no "optimize navigation" in route A (it would drop quality while the camera moves). **What is left:** the antialiasing is not the same technique (route B: the GPU's multisampling; route A: the viewer's own pass after the frame), and route A draws progressively during the load, as a person would have it. For the orbit, progressive drawing is off.
10. **Route B's viewer code is counted as it is today:** all of `@thatopen/components`, of which the page uses a small part. A product viewer built on `@thatopen/fragments` and three.js alone would send less code. Route A's viewer code is whatever Autodesk sends.
11. **Both routes cross the same shaped link and are counted at the same place**, on the laptop too (before the review, route B's files came from the same machine with no link at all). **But they do not start from the same distance, and the bench can only narrow that, not remove it.** Route A's bytes come from Autodesk over the real internet and then cross the profile's link: they pay the real distance to Autodesk's region (Q550) on top of the profile. Route B's bytes come from the laptop: they pay the profile plus **20 ms of round trip that the proxy adds to the local origin** (`--origin-rtt`), standing in for Nexus served from Azure UAE North. **20 ms is an estimate** until a round trip from a site to UAE North is measured (Q550); a different number is one flag. So that the reader can see the difference on the day, every session that runs route A also measures, straight from the laptop and unshaped, the TCP round trip to each Autodesk host the runs used and the download rate of the viewer script, and writes both into the result ("the real link to Autodesk"). **The download rate is a lower bound**: it is one download, held back by TCP slow start. **When it is below a profile's download speed, or the real round trip is more than 1.5 times the profile's, the result says in bold that route A was limited by the real link and that its times are pessimistic for that profile.** A route A that is slow because Autodesk's region is far is slow for Innovo's users too, so this is not corrected for, only stated.
12. **Recording the frames does not cost both routes the same.** The browser makes a frame only when the page changed, and the recorder encodes every frame it makes: a viewer that draws more frames (route A's progressive drawing, or a viewer that redraws on every tile) gives the recorder more work while it loads, on the same CPU the viewer uses. So every run reports **the frames recorded per second**, and the two routes' numbers say how unequal the cost was. The recording is off while the orbit's frames are counted.
13. **What the numbers do not show** is section 7: what route B needs beside speed.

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

> **Every number in this section is from CI, drawn in software WebGL (SwiftShader), and indicative only.** The runner has no GPU and is a shared cloud machine: the times compare only with other rows of the same run, never with a laptop, a phone or an earlier run. They prove the harness. The decision is made on Ahmed's laptop with the real GPU (section 8).

**Route B only, with the method of section 3 and the fixes of the re-check (section 2.2)**, from the CI job `model-bench / measure`, started by hand (`workflow_dispatch`) on 2026-12-29 at 10:21 UTC, commit `735a2b7` (run 52499673280): AMD EPYC 7763, 4 cores, 16 GB, Linux, Node v22.24.0, Chromium 156.0.8078.4 headless, **WebGL in software (`SwiftShader`)**. The local origin had **20 ms more round trip** than the profile (section 4, note 11). 60 runs (5 cold and 5 warm per case, not the 10 of a decision run); none failed, **none was left out for a moved viewer area** (H1), and every one has all its screen numbers. (The smoke job of that workflow run failed on a naming rule of the guard, fixed in `1a70c6b` with no change to what is measured; the measure job itself passed.)

**These numbers do not compare with the table this section held before** (2026-12-29, 07:46 UTC, commit `7ae985c`): that run was on another CPU (Intel Xeon 6975P-C), route B's origin had no extra round trip, and its mid-phone "drawn" times were late because of the layout shift H1. They are no longer here.

### 6.1 The one-time conversion (IFC to Fragments, `IfcImporter` in Node, one process per model)

| Model | IFC in | Fragments out | Out / in | Conversion | Floor list | Peak memory | Version (SHA-256, first 16) |
|---|---|---|---|---|---|---|---|
| `duplex-a` | 2.27 MB | 243 kB | 10.4 % | 1037 ms | 41 ms | 250.55 MB | `325b33079106c56d` |
| `clinic-architectural` | 12.40 MB | 1.45 MB | 11.7 % | 3376 ms | 127 ms | 338.23 MB | `0333e49720f1161b` |
| `clinic-plumbing` | 53.25 MB | 5.39 MB | 10.1 % | 9870 ms | 561 ms | 727.03 MB | `30465c736469b1ca` |

The version hashes are the same as in the two CI runs before, on other machines: the conversion is deterministic. The conversion times are this machine's (CI, indicative).

### 6.2 Opening and using the model (median / slowest of 5 runs; CI, software WebGL, indicative)

| Model | Profile | Cache | **First geometry** (screen) | **Model drawn** (screen) | **Floor cut** (screen, no animation) | **Bytes down** (proxy) | Cut with the lift, viewer work | Orbit FPS (software) | Frames recorded per second |
|---|---|---|---|---|---|---|---|---|---|
| `duplex-a` | laptop | cold | 1441 / 1630 ms | 1474 / 1680 ms | 186 / 328 ms | 853 kB | 618 / 786 ms | 23.8 | 14.6 |
| `duplex-a` | laptop | warm | 801 / 828 ms | 872 / 1995 ms | 203 / 276 ms | 0 kB | 578 / 798 ms | 23.7 | 14.7 |
| `duplex-a` | mid-phone | cold | 3240 / 3256 ms | 3356 / 3373 ms | 212 / 275 ms | 853 kB | 609 / 672 ms | 30.3 | 18.5 |
| `duplex-a` | mid-phone | warm | 1496 / 1616 ms | 1612 / 1674 ms | 206 / 235 ms | 0 kB | 561 / 615 ms | 29.8 | 18.3 |
| `clinic-architectural` | laptop | cold | 1880 / 1902 ms | 2242 / 2297 ms | 1067 / 1229 ms | 2.05 MB | 1106 / 1225 ms | 10.2 | 9.1 |
| `clinic-architectural` | laptop | warm | 1450 / 1504 ms | 1520 / 1553 ms | 827 / 914 ms | 0 kB | 1119 / 1482 ms | 9.9 | 7.9 |
| `clinic-architectural` | mid-phone | cold | 4786 / 4804 ms | 5066 / 5075 ms | 1062 / 1372 ms | 2.05 MB | 1096 / 1296 ms | 9.4 | 10.0 |
| `clinic-architectural` | mid-phone | warm | 1893 / 1914 ms | 2176 / 2281 ms | 939 / 980 ms | 0 kB | 1106 / 1266 ms | 9.5 | 8.5 |
| `clinic-plumbing` | laptop | cold | 3125 / 3215 ms | 3255 / 3275 ms | 899 / 1138 ms | 6.00 MB | 1325 / 1340 ms | 10.7 | 8.6 |
| `clinic-plumbing` | laptop | warm | 1693 / 1700 ms | 1834 / 1893 ms | 968 / 1152 ms | 0 kB | 1243 / 1331 ms | 10.8 | 7.9 |
| `clinic-plumbing` | mid-phone | cold | 9035 / 9079 ms | 9151 / 9213 ms | 1302 / 1508 ms | 6.00 MB | 1640 / 1707 ms | 6.4 | 9.1 |
| `clinic-plumbing` | mid-phone | warm | 2431 / 2556 ms | 2506 / 2656 ms | 1188 / 1208 ms | 0 kB | 1653 / 2412 ms | 6.9 | 6.6 |

The floor that was cut: `duplex-a`: Level 1 (number 1); `clinic-architectural`: First Floor (number 1); `clinic-plumbing`: Level 1 (number 1). Sizes are in binary units (1 MB = 1,048,576 bytes). The bytes are everything that crossed the link: the model, the viewer code (480 kB), the page, and the TLS and HTTP framing. A warm run's 0 kB is measured (about 0.4 kB of revalidation): the model and the code came from the browser's cache. One warm `duplex-a` laptop run drew late (1995 ms, 1.2 s after the viewer's "loaded"): the slowest of five, and the only such run.

### 6.3 Memory after load (cold runs, median; CI, software WebGL, indicative)

| Model | Profile | Renderer processes | GPU process | JS heap, page | Buffers, page | JS heap, workers | Buffers, workers |
|---|---|---|---|---|---|---|---|
| `duplex-a` | laptop | 157.73 MB | 195.62 MB | 8.03 MB | 2.77 MB | 3.36 MB | 1.82 MB |
| `duplex-a` | mid-phone | 159.39 MB | 140.50 MB | 8.18 MB | 2.77 MB | 3.35 MB | 1.82 MB |
| `clinic-architectural` | laptop | 183.61 MB | 203.88 MB | 8.22 MB | 3.73 MB | 7.94 MB | 9.16 MB |
| `clinic-architectural` | mid-phone | 183.16 MB | 146.58 MB | 8.33 MB | 3.45 MB | 7.85 MB | 8.70 MB |
| `clinic-plumbing` | laptop | 221.88 MB | 200.24 MB | 7.99 MB | 2.80 MB | 15.48 MB | 22.35 MB |
| `clinic-plumbing` | mid-phone | 223.07 MB | 135.57 MB | 8.00 MB | 2.80 MB | 15.48 MB | 22.35 MB |

### 6.4 The screen against the viewer's own signals (medians; CI, software WebGL, indicative)

| Model | Profile | Cache | First geometry: screen / viewer | Drawn: screen / viewer "loaded" | Cut: screen / viewer |
|---|---|---|---|---|---|
| `duplex-a` | laptop | cold | 1441 / 1434 ms | 1474 / 1457 ms | 186 / 280 ms |
| `duplex-a` | laptop | warm | 801 / 781 ms | 872 / 829 ms | 203 / 244 ms |
| `duplex-a` | mid-phone | cold | 3240 / 3235 ms | 3356 / 3340 ms | 212 / 324 ms |
| `duplex-a` | mid-phone | warm | 1496 / 1491 ms | 1612 / 1596 ms | 206 / 263 ms |
| `clinic-architectural` | laptop | cold | 1880 / 1864 ms | 2242 / 2226 ms | 1067 / 656 ms |
| `clinic-architectural` | laptop | warm | 1450 / 1496 ms | 1520 / 1504 ms | 827 / 767 ms |
| `clinic-architectural` | mid-phone | cold | 4786 / 4780 ms | 5066 / 5038 ms | 1062 / 646 ms |
| `clinic-architectural` | mid-phone | warm | 1893 / 1874 ms | 2176 / 2160 ms | 939 / 640 ms |
| `clinic-plumbing` | laptop | cold | 3125 / 3112 ms | 3255 / 3222 ms | 899 / 450 ms |
| `clinic-plumbing` | laptop | warm | 1693 / 1686 ms | 1834 / 1813 ms | 968 / 510 ms |
| `clinic-plumbing` | mid-phone | cold | 9035 / 9035 ms | 9151 / 9135 ms | 1302 / 662 ms |
| `clinic-plumbing` | mid-phone | warm | 2431 / 2429 ms | 2506 / 2490 ms | 1188 / 656 ms |

In every one of the 60 runs, "drawn" on the screen came 17 to 67 ms (one to four recorded frames) after the viewer's "loaded", with the one warm run of 6.2 as the exception, and **before** "floors-ready" (by 0.064 to 1.048 s): the floor list is read after the picture is finished.

### 6.5 What these numbers say, and what they do not

- **They are route B alone, from CI, drawn in software. Nothing here compares the routes**, and nothing here says how fast a laptop or a phone is. Route A has no number yet.
- **The earlier reading of this section is withdrawn.** It said that the picture was finished "later than the viewer says loaded, by up to 0.8 s on the phone profile", and that a comparison on the viewers' own signals would have favoured whichever viewer reports earlier. **That gap was the layout shift H1**: the floor list grew after the load, the viewer area moved, the canvas was drawn again, and the runner read a stale area. With the layout fixed, the screen's "drawn" comes 17 to 67 ms (one to four recorded frames) after route B's own "loaded" (6.4), on both profiles, and before "floors-ready" by 0.064 to 1.048 s. So for route B the viewer's signal and the screen agree; whether route A's do is for its first run to show. The screen stays the measure for both, because it is the only one that is the same code for both.
- **The floor cut is a different matter, and it stands.** On the two clinic samples the cut is on the screen 0.06 to 0.65 s after route B says it is done (6.4). The cut happens after the page has settled, so H1 did not touch it. A cut timed by the viewers' own signals would favour whichever viewer reports earlier.
- **The CPU slowdown check:** the page ran 4.19× slower, a worker 1.03×. Chromium refused to slow the worker. So the mid phone rows flatter a viewer that works in workers (section 4, note 7).
- **The Fragments file is about a tenth of the IFC** (10 to 12 %), and it holds the geometry and the properties.
- **The conversion is short and needs little memory at these sizes:** 10 s and 727 MB for the 53 MB file, on a 4-core CI machine. How this scales to a tower of several hundred MB is not measured.
- **On the slow link the download is most of the time to open.** 6.0 MB at 9 Mbit/s is about 5.6 s of the 9.0 s for `clinic-plumbing`. From the cache the same model shows in 2.4 s.
- **Nothing appears while the file downloads.** The page fetches the whole Fragments file before it shows anything. A streaming viewer may show a first picture earlier on a slow link; that is what the decision run must compare (Q557 puts first geometry second for this reason).
- **The floor cut with no animation takes 0.2 to 1.3 s on the screen here**, and the cut with the lift costs 0.6 to 1.7 s of viewer work on top of its 600 ms animation. In CI all of this is bound by software drawing (6 to 11 frames a second on the larger samples): **these cut times and every frame rate here say nothing about a real GPU.**
- **The recording took 7 to 19 frames a second** while route B loaded (the last column of 6.2). Route A's number on the same machine says how unequal the recording's cost is between the two (section 4, note 12).
- **Memory:** the model's data lives in the viewer's workers (3 to 15 MB of JS heap and 2 to 22 MB of buffers), not in the page (8 MB of heap, constant). The renderer processes hold 158 to 223 MB in all. The GPU process number is software drawing's and means nothing for a real GPU.
- **The recording needed the flush of section 3.1 in every one of the 60 runs.** In software drawing the browser regularly holds frames back; the frames' own times are used, so the numbers stand, but a first run on a real GPU should confirm that the note "held recorded frames back" becomes rare there.

### 6.6 Route A

Not measured. `aps:prepare` and `aps:ifc-export` pass their tests against a fake Autodesk (the token and its re-issue, the bucket, the paged signed upload, one job, the forced retry, the manifest, the regions, the time limits, the download, no secret in any error). The viewer page has never met Autodesk (Q559).

## 7. Decision inputs beside the timings

The timings say which route opens faster. They do not say what each route needs to exist. **Route A needs nothing new:** Forma converts the Revit model by itself, Nexus stores no model, and ADR 0025 and ADR 0026 stand as written. **Route B needs all of the following**, and it is part of the decision.

### 7.1 Route B's production path: the worker asks Autodesk for an IFC of every model version (Q558, option b)

This is the review's recommendation, and the only way that keeps ADR 0026's rule that no person does work per model. The other two ways are worse: (a) the BIM team exports an IFC by hand with every publish, which is the manual work ADR 0026 removed; (c) a Revit add-in or an Autodesk automation on the BIM team's machines, which is software Nexus does not own on machines it does not run.

**The path, per model version:**

1. The worker learns of a new Revit file version (the webhook or the periodic check, as today).
2. It asks Autodesk's Model Derivative service for an **IFC derivative** of that version: one job.
3. It waits for the job and downloads the IFC file.
4. **A conversion job of its own process** (never code inside the poll worker, section 2) converts the IFC to Fragments and reads the floor list.
5. The Fragments file and the floor list go to Blob storage under the content hash; the model's version row points to them.
6. The API serves them to signed-in users. The browser needs no Autodesk token for the model.

**What it costs:**

| | Route B on this path | Route A |
|---|---|---|
| **Money** | One Model Derivative job per model version. Q493 records about 4.50 US dollars for a job charged as a complex conversion, with 20 a month free; **how an IFC export of a file that already has a viewable is charged is not verified.** Plus Blob storage and outbound traffic, which are small (below). | Nothing: Forma has converted the model already. |
| **Time until a new version shows** | The export job, the download, our conversion. **The export time is not known**: it is what the spike measures (7.3). Our conversion took 0.7 to 7 s for 2 to 53 MB in CI (6.1). | When Forma's own viewable is finished. |
| **Autodesk scope** | The worker's APS application needs **`data:write`** beside `data:read`: starting a job is a write. Today the connector refuses every write scope. The token stays in the worker and never reaches a browser. | `data:read` and `viewables:read` only. |
| **Storage** | Nexus stores and serves model bytes: about a tenth of the IFC per version (6.1: 0.2 to 5.4 MB for the samples), in Blob storage, kept per version. Old versions need a retention rule. | Nexus stores no model bytes. |
| **2D plans** | **A gap.** ADR 0025 uses the Autodesk viewer for the 2D sheets as well. Fragments shows the 3D model only. With route B the sheets either stay in the Autodesk viewer (so the product ships and maintains two viewers) or need their own answer. | The same viewer shows both. |
| **Our own code** | A product viewer (floor cut, picking, properties, later equipment in the model), the conversion job, the content route, and the upgrades of That Open's libraries and `web-ifc`. | Autodesk's viewer and its upgrades. |
| **When Autodesk cannot be reached** | A model that was converted before is still shown: it is in our storage. Only new versions wait. | No model: the fallback of ADR 0026 (the map's building shapes and "Model unavailable"). |
| **What can differ from the Revit model** | The model passes through two conversions (Revit to IFC at Autodesk, IFC to Fragments here). What an IFC export keeps of storeys, materials and properties depends on the export settings; the spike reports the storeys (7.3). | One conversion, by the owner of the format. |

### 7.2 The ADR changes route B would need

Choosing route B is a new ADR that amends two accepted ones. Nothing in this task changes them.

| ADR | What it says now | What route B needs |
|---|---|---|
| **ADR 0025, decision 1** | A model is an `aps_viewable`: Nexus shows what Autodesk has, and stores no model bytes. | A stored model kind: the Fragments file and the floor list in Blob storage, served by the API. |
| **ADR 0025, decision 2** | Nexus starts no conversion and holds no `data:write` scope. | The worker starts one IFC export job per model version, with `data:write`, and Nexus runs its own conversion. |
| **ADR 0026, decision 5** | "Models come only from Autodesk (route D, ADR 0025)": the worker checks that Forma's viewable is finished and makes it current; the stored-file route and its content route left the plan. | The source stays Autodesk and nobody publishes, so the automation rule holds. But "show Forma's viewable" becomes "export, convert, store and serve", and the content route comes back. |

Also touched if route B is chosen: Q493 (the same question of a paid job per version, asked there for the building outline: one export could serve both), the cost approval for the jobs, and the retention of stored versions.

### 7.3 The spike that answers the unknowns: `aps:ifc-export`

**Not run, and it must not be run until Ahmed has the APS keys and a real building in Forma.** It starts one paid job at Autodesk, so it refuses to start without `--confirm`. It has only ever talked to the tests' fake Autodesk.

```powershell
pnpm --dir tools/model-bench aps:ifc-export --urn <rvt version urn> --id tower-a-export --confirm
```

It asks for one IFC derivative of the Revit file version, waits, downloads the IFC to `models/downloads/<id>/` and prints: **the export time, the size of the IFC, the storeys in it** (names and heights), and the storeys whose height and placement disagree. `--region EMEA` and `--export-setting <name>` (a Revit IFC export setup) are optional. The job is never forced, so the viewable Forma made stays. The IFC it downloads can go straight into `convert` and `bench`, which gives the real pair for the decision: route A on Forma's own viewable, route B on Autodesk's IFC export of the same version.

It needs the APS application to be allowed into the Autodesk account (a custom integration, Q357) and a write scope, so run it with the bench's own APS application, not the product's.

**To check on that first run** (in Q559's list): whether the export adds anything a Forma user would see on the file; how the job is charged; whether the storeys of the Revit model arrive as `IfcBuildingStorey` with the right heights.

## 8. The decision run (Ahmed, on the laptop)

Close other heavy programs first: the bench refuses to start with less than 3 GB of free memory. All commands from the repository root, in PowerShell.

**The results of a real Innovo building are never committed and never uploaded: this repository is public.** They stay in `tools/model-bench/out/results/`, which is git-ignored, on the laptop. Send the `.md` file to whoever reads it; do not paste it into a pull request or an issue.

**Once:**

```powershell
pnpm --dir tools/model-bench install
pnpm --dir tools/model-bench exec playwright install chromium
```

The bench is a project of its own, outside the Nexus workspace: it has its own lockfile, and the product's `pnpm install` does not install it.

**1. The model.** A real Innovo building as an IFC export (best), or the samples:

```powershell
pnpm --dir tools/model-bench models:fetch
pnpm --dir tools/model-bench convert clinic-architectural
# a real building:
pnpm --dir tools/model-bench convert "C:\path\to\Building.ifc" --id tower-a
```

`convert` prints "CHECK THIS STOREY" when a storey's height and placement disagree in the file; a floor cut of that storey may be at the wrong height on one route.

**2. Route A, once per model.** **Use an APS application made for the bench, not the product's:** the bench needs write scopes and uploads files, and the product's application must never have had either. Its values go into the terminal session only, never into a file, **and never as text on the command line: PowerShell (PSReadLine) saves every typed line in a plain-text history file.** `Read-Host` asks for the value and nothing is saved:

```powershell
$env:APS_CLIENT_ID = Read-Host 'APS client id'
$env:APS_CLIENT_SECRET = Read-Host 'APS client secret'
pnpm --dir tools/model-bench aps:prepare clinic-architectural
pnpm --dir tools/model-bench aps:prepare "C:\path\to\Building.ifc" --id tower-a
```

This uploads the file to a transient bucket of the APS application (Autodesk deletes the file after 24 hours) and starts one SVF2 conversion per file, with the IFC loader `v4`. Add `--region EMEA` if Innovo's hub is in Europe (Q550). For a model that is already in Forma: `aps:prepare --urn <urn> --id tower-a-forma`.

**3. Look at both** (the same terminal, so the credentials are there): `pnpm --dir tools/model-bench serve`, then https://localhost:8790. The browser warns about the certificate, because the server makes its own at every start: choose "Advanced", then "Proceed to localhost". Check that both routes show the building, cut a floor and show properties. **Route A has never run against Autodesk (Q559): if it fails here, stop and send the message on the page; the run below does not count until it works.** **Stop `serve` with Ctrl+C when you have looked:** while it runs, it hands a view-only Autodesk token to any program on this laptop that asks.

**4. Measure:**

```powershell
pnpm --dir tools/model-bench bench --headed --label decision --floor 1
```

It takes both routes, both profiles, 10 cold and 10 warm runs for every converted model, and writes `tools/model-bench/out/results/decision.md` and `.json`. `--headed` opens a browser window so the laptop's GPU draws the frames; do not use the laptop while it runs. `--models tower-a` limits it to one model. **`--floor` names the storey to cut, by its name or its number in the floor list (0 is the lowest): give it, so both routes cut the same storey.** The result says in bold if they did not.

**5. Read it** with the order of Q557: model drawn on the mid phone, cold; first geometry on the mid phone, cold; the floor cut (no animation); bytes at the proxy; then the laptop numbers. The bold rows are the ones read from the screen and at the proxy. Check the line about the CPU slowdown and the section "Route A, how Autodesk made the model". Then section 7: what route B needs outside the numbers.

**6. Route A on Forma's own model,** when Forma access exists (Q555), and route B on Autodesk's IFC export of the same version (section 7.3).

**7. Required before the decision counts: both routes on a real phone or tablet.** The mid phone profile cannot slow the viewers' workers (section 4, note 7), so its numbers are not the last word on a phone. On a mid-range Android phone or tablet on the site's 4G:

- connect it by USB, open `chrome://inspect` on the laptop, and forward the phone's port 8790 to `localhost:8790` (the bench listens on the laptop only);
- run `serve`, open `https://localhost:8790` in the phone's Chrome and accept the certificate warning;
- open the real building on each route, cut the same floor, and note for each: seconds to the first picture, seconds until it is whole, whether the cut is smooth, whether the page survives (a tab that reloads has run out of memory).

**A route that is clearly worse here, or that does not open the building, loses, whatever the table says.** A browser does not cache a page it opened through a certificate warning, so a second visit by hand is not a warm run; the warm numbers come from `bench`.

## 9. Open questions

Q550 (region), Q551 (the cut height), Q552 (no fade in route A), Q553 (first geometry, now read from the screen), Q554 (the phone profile: workers cannot be slowed, the real device is required), Q555 (IFC against Revit for route A), Q556 (the samples), Q557 (what "faster" means), Q558 (route B's production path and what it needs), Q559 (route A is not verified: the list for its first run), Q562 (which IFC loader Autodesk should use), Q563 (which phone or tablet stands for "a site device"). All in `docs/open-questions.md`.
