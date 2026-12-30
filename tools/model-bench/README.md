# @nexus/model-bench · the model route bake-off (P2-60)

A developer tool. It shows one building two ways and measures both the same way, so the faster route can be
chosen (Ahmed, 2026-12-28). It is never deployed and is in no image.

- **Route A:** the Autodesk viewer streams the SVF2 that Autodesk made from the model.
- **Route B:** the IFC file is converted once into That Open **Fragments**, and our own viewer shows it.

The method, the fairness notes and the numbers: `docs/proposals/phase2/model-route-bakeoff.md`.

## Commands

**The bench is a project of its own, outside the Nexus pnpm workspace**, with its own `pnpm-lock.yaml` and `pnpm-workspace.yaml` (the same 7-day release-age rule). Install it once with `pnpm --dir tools/model-bench install`; the product's `pnpm install` does not touch it, and the product's `pnpm typecheck` and `pnpm test` do not run it (its own workflow does). `pnpm lint` and `pnpm format:check` at the root do cover its files. The bench also has its own lint, `pnpm --dir tools/model-bench lint` (`eslint.bench.config.js`, passed with `-c`: it is not named `eslint.config.js`, so the root's lint never picks it up), and its workflow runs that lint and `pnpm --dir tools/model-bench audit --audit-level=high` (high and critical advisories fail). Two moderate advisories are accepted: minimatch 10 under typescript-eslint, lint only (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4), accepted at the root too.

All from the repository root. `<model>` is a sample id (`duplex-a`, `clinic-architectural`, `clinic-plumbing`)
or a path to any `.ifc` file.

| Command                                                                       | What it does                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --dir tools/model-bench models:fetch [id …]`                            | Downloads the public samples into `models/` (git-ignored). Size and SHA-256 are checked.                                                                                                                                         |
| `pnpm --dir tools/model-bench convert <model>`                                | Route B, once: IFC to `out/models/<id>/model.frag` and `storeys.json`. Prints time, memory, sizes and the version (the SHA-256 of the result). The same file always gives the same bytes.                                        |
| `pnpm --dir tools/model-bench aps:prepare <model>`                            | Route A, once: uploads the IFC to Autodesk and starts one SVF2 conversion. Prints the URN. `--conversion-method legacy\|modern\|v3\|v4` names the IFC loader (default `v4`); it is written into the results.                     |
| `pnpm --dir tools/model-bench aps:prepare --urn <urn> --id <id>`              | Route A on a model that exists already (a Forma file version). Nothing is uploaded.                                                                                                                                              |
| `pnpm --dir tools/model-bench aps:ifc-export --urn <urn> --id <id> --confirm` | **The RVT to IFC spike (Q558). Do not run it before there are keys and a real building.** Asks Autodesk for one IFC export of a Revit file version, downloads it, and prints the time, the size and the storeys.                 |
| `pnpm --dir tools/model-bench serve`                                          | The bench page on https://localhost:8790, to look at both routes. Stop it (Ctrl+C) when you are not using it.                                                                                                                    |
| `pnpm --dir tools/model-bench bench [options]`                                | The measurement. Writes `out/results/<label>.json` and `.md`.                                                                                                                                                                    |
| `pnpm --dir tools/model-bench smoke <model>`                                  | The CI check of route B: convert, open through the proxy and over HTTPS (laptop cold and warm, one mid-phone cold run), check the marks, the pixel check, that the viewer area never moved, the byte count and the CPU slowdown. |

`bench` options: `--models a,b` · `--routes a,b` · `--profiles laptop,mid-phone` · `--runs 10` · `--floor <name or number>`
(the storey to cut, the same on both routes: give it whenever both routes are measured) · `--anim 600` (the lift of
the second, secondary cut; `0` leaves it out) · `--headed` (a visible window: the real GPU) · `--software` (CI) ·
`--label name` · `--urn <urn>` · `--origin-rtt <ms>` (the extra round trip of route B's origin, default 20: see below).

## How a run is measured

The same code measures both routes (`src/lib/runner.ts`):

- **From the screen** (`pixels.ts`): the browser's own frames of the viewer area are recorded. _First geometry_ is
  the first frame with more than 2 % of the area not the background colour; _drawn_ is the last frame that still
  changed; _the floor cut_ is the last frame that changed after the click. The viewers' own signals are kept beside
  these, as a second opinion.
- **At the proxy** (`proxy.ts`): every profile goes through a local proxy that shapes the link and counts the bytes
  per host, for both routes alike. Laptop: 50 / 20 Mbit/s, 25 ms. Mid phone: 9 / 3 Mbit/s, 150 ms.
  It connects only to this machine (any port), to Autodesk (`autodesk.com` and its subdomains) and to the
  sample host (`media.githubusercontent.com`) on port 443, and answers 403 to anything else, saying the refused
  host once on the console (`isAllowedProxyTarget`). A signed-cookie download (`aps:ifc-export`) goes only to
  Autodesk's CDN host, `cdn.derivative.autodesk.com`, over https on the default port (`SIGNED_DOWNLOAD_HOSTS`).
- **The distance to the origin** (`proxy.ts`, `link.ts`): route B's files come from this machine, so the proxy
  gives them `--origin-rtt` more round trip (default 20 ms, an estimate of Nexus in Azure UAE North until a
  round trip from a site is measured, Q550). Route A comes from Autodesk over the real internet and pays that
  distance on top of the profile; a session that runs route A measures it (the TCP round trip to each Autodesk
  host it used and one download of the viewer script, unshaped; the rate is a lower bound) and writes it into
  the result, with a bold line for a profile the real link could not give.
- **The viewer area never moves** (`main.ts`, `style.css`): a measured run fixes the page's layout, and the page
  logs every place and size of the viewer area. A run in which it changed after the runner read it, or in which
  route A had to frame the camera again after the load, is left out of the medians and counted in the report.
- **Flags** (`src/lib/args.ts`): every command reads `--name value` the same way, and a flag whose value would be
  the next flag (`--id --confirm`) is refused.
- **Over HTTPS** (`cert.ts`, `server.ts`): the bench server speaks HTTPS and HTTP/2 like Autodesk's hosts, with a
  certificate made in memory at start. It is never written to a file.
- **The routes take turns**, each cold run is a new browser, the text files are compressed and the token is asked
  for before the first run, and a case gets 10 cold and 10 warm runs.
- **The CPU slowdown** of the mid phone profile is set on the page. Chromium does not slow workers: the run checks
  this with a busy loop and writes the answer into the result. So the phone numbers are not the last word, and
  **a look at both routes on a real phone or tablet is a required step of the decision** (the report, section 7).

## Route A needs an APS application

**Two pairs of names (Q820, Q821).** The bench reads the product's application pair first, `AUTODESK_CLIENT_ID` and
`AUTODESK_CLIENT_SECRET` (the names the worker and the API read, so the keys are set once), and the bench's own pair,
`APS_CLIENT_ID` and `APS_CLIENT_SECRET`, otherwise. The two pairs are never mixed.

- **Reads** (`serve`, `bench`, `spike:find`, `spike:measure`, `spike:page`) take either pair. A client of the
  product's pair is read-only: it refuses any scope but `data:read`, `bucket:read`, `viewables:read` and a one-file
  `data:read:<urn>` before anything is sent.
- **Writes** (`aps:prepare`, `aps:ifc-export`, `spike:prepare`) take **the bench's own pair only**: they upload and
  convert, and the product's application must never have done either. Use an APS application made for the bench for
  them, and delete it, or its secret, when the decision is made.
- The service account (the other three `AUTODESK_*` names of `docs/runbooks/activation-when-keys-arrive.md`, 1.1) is
  read only by the Nexus connector's own sign-in client, in the spike's Forma route, with read scopes only.

Every command reads them from the environment, **once**, and deletes every `APS_*` and `AUTODESK_*` variable from its
own environment at that moment. The browser of a run is started without them. They are never read from a file,
printed, logged or written.

Set them in the terminal for one session (PowerShell). **Never type the secret as text on the command line:**
PowerShell keeps every line you type in a plain-text history file. `Read-Host` asks for it and nothing is kept:

```powershell
$env:AUTODESK_CLIENT_ID = Read-Host 'APS client id'
$env:AUTODESK_CLIENT_SECRET = Read-Host 'APS client secret'
# or, for a command that writes, the bench's own application:
$env:APS_CLIENT_ID = Read-Host 'bench APS client id'
$env:APS_CLIENT_SECRET = Read-Host 'bench APS client secret'
```

Close that terminal when you are done. While `serve` runs with the credentials set, anything on this machine that
can reach `localhost` can ask it for a `viewables:read` token: **stop `serve` when you are not looking at the page.**

`src/lib/aps.ts` is the only code in the repository that may ask Autodesk for a write scope or start a
conversion (ADR 0025 decision 2, P2-41a). A conversion costs Autodesk tokens once the free tier is over.

## Day one with the APS keys: the spike

The spike P2-41a (and the read checks of P2-41b) is built in advance (P2-41a-PREP), so on the day it is a few
commands. **Read-only on Innovo's models:** `spike:find`, `spike:measure` and `spike:page` send only GET requests and
the token exchange (`src/spike/recorder.ts` refuses anything else before it is sent), and ask for read scopes only.
Everything they write goes to `out/spike/` on this machine (git-ignored): a real Innovo model's findings are never
committed and never uploaded. They read a model through the Nexus connector's own code
(`packages/connectors/autodesk-forma`: the manifest, `AECModelData.json`, the `.svf` pack's `metadata.json`,
`placeAutodeskBox`, the shape reader), on any URN.

`<label>` names the files of one model (lower case, digits, dashes), for example `tower-a`. In order:

| Step | Command (from the repository root)                                              | Time         | What it gives                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `pnpm --dir tools/model-bench install` and `pnpm --dir tools/model-bench build` | 2 to 5 min   | The bench, its page and the spike's commands (`.cli-build/spike/`).                                                                                                                                             |
| 1    | Set `AUTODESK_CLIENT_ID` and `AUTODESK_CLIENT_SECRET` (above, with `Read-Host`) | 1 min        | The application's pair. For the Forma route, also the service account's three names (1.1 of the activation runbook).                                                                                            |
| 2    | `pnpm --dir tools/model-bench spike:find`                                       | under 1 min  | **The bucket route (the main one):** the buckets of the application (both regions), their objects (names, sizes) and the translation state of each. Nothing is picked.                                          |
| 3    | `pnpm --dir tools/model-bench spike:find --label <label> [--pick <object key>]` | under 1 min  | Picks a model (default: the best translated one, an SVF output first, then a Revit file, then the largest) and another one for the token pass test, and writes `out/spike/<label>.target.json`. Prints the URN. |
| 4    | `pnpm --dir tools/model-bench spike:measure --label <label>`                    | 1 to 3 min   | Everything without a viewer (below): `out/spike/<label>.json` and `.md`, and the raw files in `out/spike/<label>/raw/`.                                                                                         |
| 5    | `pnpm --dir tools/model-bench spike:page --label <label>`                       | 15 to 30 min | A visible Chromium, viewer `7.*` then viewer `8.*` (the person does the checks of each, then presses "Save results").                                                                                           |
| 6    | `pnpm --dir tools/model-bench spike:report --label <label> [--label <label> …]` | seconds      | `out/spike/<label>.report.md` (`<a>+<b>.report.md` for several models): one verdict per item and model, combined, ready to paste into Q681, Q761, Q762 and the acceptance of P2-41a.                            |

**The Forma route (the second one), when the account is invited to a hub (1.3 of the activation runbook):**
`spike:find --forma` lists the hubs and projects the account can see (names, regions, and the job number as the
connector reads it today: Q600); `spike:find --project "<project name>" --label <label>` picks the newest Revit
version of that project. Then steps 4 to 6 the same. With the service account set, its token reads (P2-41b: the
invite works, the token choices on a Forma URN, `AECModelData.json` of a Forma URN, the time to the first picture).

**The upload route, only if there is no translated model to read:** `spike:prepare <path to a .rvt> --label <label>`
uploads a local Revit file to the spike's own bucket (Autodesk deletes it after 30 days), starts one translation
(`--format svf`, the default: the shape reader needs its `.svf` pack) and waits for it (5 to 30 min), then steps 4 to 6. It takes the bench's own pair only (Q821). **Not a model of Innovo's:** a sample Ahmed provides, or Autodesk's
public sample once Ahmed approves the download. Nothing downloads a file by itself: the path is a local one.

A URN from elsewhere: `spike:measure --urn <urn> --label <label> [--region EMEA] [--other-urn <urn>]`.

**What `spike:measure` checks** (each PASS, FAIL or UNKNOWN, with its evidence): Q432 (`AECModelData.json` of this
URN), Q502 (its manifest role), Q505 (an SVF pack with `metadata.json`), S1 to S10 of `shape-transform.ts` (as far as
the file goes: the world up vector, `refPointTransform`, `refPointLMV`, `angleToTrueNorth`, the box, the levels and
their elevations, and `AECModelData.json` against `metadata.json`), P2-40 (what ties a 2D view to a level), Q501,
Q506 (rooms, and whether any property could hold a boundary, by the metadata reads that start no job), Q527 (the
requests of each read) and the browser token choices of ADR 0025 decision 7 (this model 200, another model refused,
the source file's download address refused and never followed). S6: add `--location-unset` on a model whose Revit
location was never set, and `--revit-default "<lon>,<lat>;…"` with the coordinates of Revit's own Location dialog
(its `<Default>` and its UAE cities): the report lists them for `UNSET_POSITIONS_LL84`, as suggestions. S6 passes
only on a model measured with `--location-unset` whose placement the connector refuses as unset (`unset_location`
or `no_position`): add the signatures, then measure that model again.

**What the page checks** (`web/spike.html`): floor isolation by our level list through
`Autodesk.AEC.LevelsExtension` (matched by guid, each floor's height against its elevation: S7, Q503), the flip to
each sheet and plan view, S10(a) (each box corner less the viewer's global offset through the public `lmvToLonLat`,
against `placeAutodeskBox`: within 1 m), S10(b) (our outline on ArcGIS's World Imagery tiles, a person's verdict), the
time to the first picture (06 section 2.3), the viewer's own token refresh margin, the hosts it contacts and its
WebSockets (with a Report-Only content security policy: Q438) and the requests of one opening (Q527). The viewer
script comes from Autodesk at run time at the version in `src/spike/page-server.ts` (`VIEWER_VERSIONS`; `--pinned`
and `--preview` change it for one run); a version that does not load saves a minimal result (no viewer, the errors)
and the run moves on. The viewer opens the SVF output when the model has one (the output the shape reader reads),
else SVF2; `--format` changes it. The token route answers only with the run's random nonce, in the page's address.
When no token choice passed `spike:measure`, `spike:page` needs `--choice`. The page's proxy allows one more host than the bake-off's, the tiles
(`SPIKE_BASEMAP_HOST`); TV-8, the frontend's own ArcGIS SDK test, is not part of the bench.

**What switches the shape reader on (Q764):** `AUTODESK_SHAPE_READER_ENABLED` is set to true only when the report
gives PASS for every S item, S1 to S10, over real georeferenced Innovo models, and a FAIL on none. S10(a) tests only
the path a model takes, so the report counts it per path: S2 (the matrix) passes only on a model with a
`refPointTransform`, S3 (the angle) only on one without a matrix and with `|angleToTrueNorth| > 0.01`, and S6 only
on an unset model (above). One model rarely covers all three: measure and open each, then give them together,
`spike:report --label tower-a --label tower-b --label unset-sample`. The report names what is still missing. Any FAIL
changes `shape-transform.ts` (the report's "Suggested changes"), and the reader stays off. Q527 and the token margin
are MEASURED: numbers for the record, not a pass.

**What goes to the frontend:** the report's last line, a real dev URN and its region (the address of a model, not a
secret: the token is served by the API), and the token choice that passed.

## Rules

- No model file, and nothing made from one, is committed: `models/` and `out/` are git-ignored.
- **The results of a real Innovo building are never committed and never uploaded.** This repository is public.
  They stay in `out/results/` on the machine that measured them. Only the numbers of the public samples are in
  the report.
- A downloaded file is untrusted data. It is only read as bytes, in its own folder.
- The server listens on 127.0.0.1 only. The port is 8790 (`BENCH_PORT` changes it). Never 3000, 5173 or 5671 to 5673.
- CI runs route B only and has no secret. The measurement job runs only for pull requests of this repository.
- The bench is in no image (`tools` is in `.dockerignore`) and nothing in `apps/` or `packages/` imports it. A test
  checks both.
- In production, route B's conversion would be **a job process of its own**, one per model version, never code
  inside the poll worker (`src/lib/convert.ts`).

## Layout

```
src/lib/      samples (with licences), ifc-index (the floor list and the storey height check), convert,
              aps (route A's one-time step and the IFC export), cert (the server's certificate), server,
              proxy (the link of a run, and its byte count), link (the real link to Autodesk), pixels (what is
              on the screen), runner, stats, report
src/cli/      one file per command
src/spike/    the spike P2-41a: find, measure, findings, report, the page's server routes (cli/: its commands;
              shared/: what the page and Node both use)
web/          the bench page: main.ts (the shared controls), cut.ts (the floor cut rules of both routes),
              route-a.ts (Autodesk viewer), route-b.ts (That Open Components and Fragments); spike.html and
              src/spike/ (the spike page)
test/         unit tests; fake-aps.ts is the fake Autodesk; spike/ runs the spike on the connector's own fake
```
