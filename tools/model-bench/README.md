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

**Use an APS application made for the bench, not the one of the product.** The bench asks for write scopes and
uploads files; the product's application must never have done either. Delete the bench's application, or its secret,
when the decision is made.

`aps:prepare`, `aps:ifc-export`, `serve` and `bench` read `APS_CLIENT_ID` and `APS_CLIENT_SECRET` from the
environment of the command, **once**, and delete every `APS_*` variable from their own environment at that moment.
The browser of a run is started without them. They are never read from a file, printed, logged or written.

Set them in the terminal for one session (PowerShell). **Never type the secret as text on the command line:**
PowerShell keeps every line you type in a plain-text history file. `Read-Host` asks for it and nothing is kept:

```powershell
$env:APS_CLIENT_ID = Read-Host 'APS client id'
$env:APS_CLIENT_SECRET = Read-Host 'APS client secret'
```

Close that terminal when you are done. While `serve` runs with the credentials set, anything on this machine that
can reach `localhost` can ask it for a `viewables:read` token: **stop `serve` when you are not looking at the page.**

`src/lib/aps.ts` is the only code in the repository that may ask Autodesk for a write scope or start a
conversion (ADR 0025 decision 2, P2-41a). A conversion costs Autodesk tokens once the free tier is over.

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
web/          the bench page: main.ts (the shared controls), cut.ts (the floor cut rules of both routes),
              route-a.ts (Autodesk viewer), route-b.ts (That Open Components and Fragments)
test/         unit tests; fake-aps.ts is the fake Autodesk
```
